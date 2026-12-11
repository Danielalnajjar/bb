import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { threadId } from "node:worker_threads";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createConnection, type DbConnection } from "../src/connection.js";
import {
  createDbReadPool,
  DbReadPoolUnavailableError,
  DbReadTaskError,
  type DbReadPool,
  type DbReadPoolOptions,
  type DbReadWorkerExit,
} from "../src/read-pool.js";
import { createReadPoolTestHandlers } from "./fixtures/read-pool-handlers.js";

const workerUrl = new URL("./fixtures/read-pool-worker.ts", import.meta.url);
const brokenWorkerUrl = new URL(
  "./fixtures/read-pool-broken-worker.ts",
  import.meta.url,
);
const envGatedWorkerUrl = new URL(
  "./fixtures/read-pool-env-gated-worker.ts",
  import.meta.url,
);
const slowWorkerUrl = new URL(
  "./fixtures/read-pool-slow-worker.ts",
  import.meta.url,
);

function wait(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function caught(task: Promise<string>): Promise<unknown> {
  return task.catch((error: unknown) => error);
}
const execArgv = ["--conditions=source"];

function seed(db: DbConnection): void {
  db.$client.exec(
    "CREATE TABLE items (id INTEGER PRIMARY KEY, value TEXT NOT NULL)",
  );
  db.$client
    .prepare("INSERT INTO items (value) VALUES (?), (?)")
    .run("first", "second");
}

describe("createDbReadPool", () => {
  let dir: string;
  let writer: DbConnection;
  const pools: DbReadPool[] = [];

  function open(overrides: Partial<DbReadPoolOptions> = {}): DbReadPool {
    const pool = createDbReadPool({
      createHandlers: createReadPoolTestHandlers,
      databasePath: join(dir, "bb.db"),
      db: writer,
      execArgv,
      size: 2,
      workerUrl,
      ...overrides,
    });
    pools.push(pool);
    return pool;
  }

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "bb-read-pool-"));
    writer = createConnection(join(dir, "bb.db"));
    seed(writer);
  });

  afterEach(async () => {
    await Promise.all(pools.splice(0).map((pool) => pool.close()));
    writer.$client.close();
    rmSync(dir, { force: true, recursive: true });
  });

  it("returns each task's JSON from a worker, including raw JSON", async () => {
    const pool = open();
    expect(await pool.run("items", {}, { affinityKey: "a" })).toBe(
      JSON.stringify([
        { id: 1, value: "first" },
        { id: 2, value: "second" },
      ]),
    );
    expect(await pool.run("raw", {}, { affinityKey: "a" })).toBe(
      '{"raw":true}',
    );
  });

  it("reads rows the writer commits after the worker started", async () => {
    const pool = open();
    await pool.run("items", {}, { affinityKey: "a" });
    writer.$client.prepare("INSERT INTO items (value) VALUES ('third')").run();
    expect(
      JSON.parse(await pool.run("items", {}, { affinityKey: "a" })),
    ).toHaveLength(3);
  });

  it("opens the worker's connection read-only", async () => {
    const pool = open();
    await expect(
      pool.run("write", {}, { affinityKey: "a" }),
    ).rejects.toMatchObject({ message: expect.stringMatching(/readonly/) });
  });

  it("keeps one key on one worker and runs its posts and runs in order", async () => {
    const pool = open({ size: 4 });
    const first = await pool.run("threadId", {}, { affinityKey: "thread-1" });
    for (let index = 0; index < 50; index += 1) {
      pool.post(
        "append",
        { value: String(index) },
        { affinityKey: "thread-1" },
      );
    }
    expect(
      JSON.parse(await pool.run("appended", {}, { affinityKey: "thread-1" })),
    ).toEqual(Array.from({ length: 50 }, (_, index) => String(index)));
    expect(await pool.run("threadId", {}, { affinityKey: "thread-1" })).toBe(
      first,
    );
  });

  it("rethrows a handler's error with its status, code and body", async () => {
    const pool = open();
    const error = await pool
      .run("fail", {}, { affinityKey: "a" })
      .catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(DbReadTaskError);
    expect(error).toMatchObject({
      name: "StatusError",
      message: "Item not found",
      status: 404,
      code: "item_not_found",
      body: { code: "item_not_found", message: "Item not found" },
    });
  });

  it("reports a failed post through onPostError", async () => {
    const failures: Array<{ task: string; error: DbReadTaskError }> = [];
    const pool = open({
      onPostError: (task, error) => failures.push({ task, error }),
    });
    pool.post("fail", {}, { affinityKey: "a" });
    await pool.run("items", {}, { affinityKey: "a" });
    expect(failures).toEqual([
      { task: "fail", error: expect.objectContaining({ status: 404 }) },
    ]);
  });

  it("delivers notifications before the task's result", async () => {
    const events: unknown[] = [];
    const pool = open({
      onNotify: (event, payload) => events.push({ event, payload }),
    });
    const json = await pool.run("notify", { value: "x" }, { affinityKey: "a" });
    expect(events).toEqual([{ event: "noticed", payload: { value: "x" } }]);
    expect(JSON.parse(json)).toEqual({ notified: "x" });
  });

  it("rejects a crashed worker's tasks and refuses new ones, never running them inline, until it restarts", async () => {
    const exits: Array<{ message: string; exit: DbReadWorkerExit }> = [];
    const pool = open({
      onWorkerExit: (error, exit) =>
        exits.push({ message: error.message, exit }),
      size: 1,
    });
    const before = await pool.run("threadId", {}, { affinityKey: "a" });
    pool.post("append", { value: "lost" }, { affinityKey: "a" });
    await expect(
      pool.run("crash", {}, { affinityKey: "a" }),
    ).rejects.toMatchObject({
      constructor: DbReadPoolUnavailableError,
      message: expect.stringMatching(/exited with code 3/),
      reason: "worker-exited",
    });
    await expect(
      pool.run("threadId", {}, { affinityKey: "a" }),
    ).rejects.toMatchObject({
      constructor: DbReadPoolUnavailableError,
      reason: "restarting",
    });
    pool.post("append", { value: "refused" }, { affinityKey: "a" });
    await wait(1_100);
    const after = await pool.run("threadId", {}, { affinityKey: "a" });
    expect(after).not.toBe(String(threadId));
    expect(after).not.toBe(before);
    expect(
      JSON.parse(await pool.run("appended", {}, { affinityKey: "a" })),
    ).toEqual([]);
    expect(exits).toEqual([
      {
        message: expect.stringMatching(/exited with code 3/),
        exit: { retryInMs: 1_000, started: true },
      },
    ]);
  });

  it("keeps refusing a crashed worker's reads when another worker then fails to start", async () => {
    const exits: DbReadWorkerExit[] = [];
    const pool = open({
      onWorkerExit: (_error, exit) => exits.push(exit),
      workerUrl: envGatedWorkerUrl,
    });
    try {
      await pool.run("threadId", {}, { affinityKey: "a" });
      await expect(
        pool.run("crash", {}, { affinityKey: "a" }),
      ).rejects.toMatchObject({ reason: "worker-exited" });
      vi.spyOn(performance, "now").mockReturnValue(performance.now());
      process.env.BB_READ_POOL_TEST_FAIL_START = "1";
      expect(await pool.run("threadId", {}, { affinityKey: "b" })).toBe(
        String(threadId),
      );
      await expect(
        pool.run("threadId", {}, { affinityKey: "a" }),
      ).rejects.toMatchObject({
        constructor: DbReadPoolUnavailableError,
        reason: "restarting",
      });
      expect(exits).toEqual([
        { retryInMs: 1_000, started: true },
        { retryInMs: 1_000, started: false },
      ]);
    } finally {
      vi.restoreAllMocks();
      delete process.env.BB_READ_POOL_TEST_FAIL_START;
    }
  });

  it("finishes a backlog longer than the deadline on the same worker", async () => {
    const exits: unknown[] = [];
    const pool = open({
      onWorkerExit: (_error, exit) => exits.push(exit),
      size: 1,
      taskDeadlineMs: 5_000,
    });
    const before = await pool.run("threadId", {}, { affinityKey: "a" });
    const backlog = Array.from({ length: 4 }, () =>
      pool.run("sleep", { ms: 2_000 }, { affinityKey: "a" }),
    );
    pool.post("append", { value: "after" }, { affinityKey: "a" });
    expect(await Promise.all(backlog)).toEqual([
      "null",
      "null",
      "null",
      "null",
    ]);
    expect(
      JSON.parse(await pool.run("appended", {}, { affinityKey: "a" })),
    ).toEqual(["after"]);
    expect(await pool.run("threadId", {}, { affinityKey: "a" })).toBe(before);
    expect(exits).toEqual([]);
  });

  it("rejects tasks after close", async () => {
    const pool = open();
    await pool.run("items", {}, { affinityKey: "a" });
    await pool.close();
    await expect(pool.run("items", {}, { affinityKey: "a" })).rejects.toThrow(
      /closed/,
    );
  });

  it("rejects a closing pool's pending tasks as unavailable", async () => {
    const pool = open({ size: 1 });
    await pool.run("items", {}, { affinityKey: "a" });
    const slow = caught(pool.run("sleep", { ms: 500 }, { affinityKey: "a" }));
    const queued = caught(pool.run("items", {}, { affinityKey: "a" }));
    await pool.close();
    for (const error of await Promise.all([slow, queued])) {
      expect(error).toMatchObject({
        constructor: DbReadPoolUnavailableError,
        reason: "closed",
      });
    }
  });

  it("stops a task past its deadline, fails its worker's other tasks and starts a new worker after backing off", async () => {
    const pool = open({ size: 1, taskDeadlineMs: 5_000 });
    const before = await pool.run("threadId", {}, { affinityKey: "a" });
    const [slow, queued] = await Promise.all([
      caught(pool.run("sleep", { ms: 60_000 }, { affinityKey: "a" })),
      caught(pool.run("items", {}, { affinityKey: "a" })),
    ]);
    expect(slow).toMatchObject({
      constructor: DbReadPoolUnavailableError,
      reason: "deadline",
    });
    expect(queued).toMatchObject({
      constructor: DbReadPoolUnavailableError,
      reason: "worker-exited",
    });
    expect(
      await caught(pool.run("sleep", { ms: 60_000 }, { affinityKey: "a" })),
    ).toMatchObject({ reason: "restarting" });
    await wait(1_100);
    const after = await pool.run("threadId", {}, { affinityKey: "a" });
    expect(after).not.toBe(String(threadId));
    expect(after).not.toBe(before);
  });

  it("refuses a run once a worker has 32 waiting, and drops a waiting run whose caller aborted", async () => {
    const pool = open({ size: 1 });
    await pool.run("items", {}, { affinityKey: "a" });
    await expect(
      pool.run("items", {}, { affinityKey: "a", signal: AbortSignal.abort() }),
    ).rejects.toMatchObject({ reason: "aborted" });
    const busy = pool.run("sleep", { ms: 500 }, { affinityKey: "a" });
    const controller = new AbortController();
    const aborted = caught(
      pool.run(
        "append",
        { value: "aborted" },
        { affinityKey: "a", signal: controller.signal },
      ),
    );
    const waiting = Array.from({ length: 31 }, () =>
      pool.run("items", {}, { affinityKey: "a" }),
    );
    pool.post("append", { value: "posted" }, { affinityKey: "a" });
    expect(
      await caught(pool.run("items", {}, { affinityKey: "a" })),
    ).toMatchObject({
      constructor: DbReadPoolUnavailableError,
      reason: "busy",
    });
    controller.abort();
    expect(await aborted).toMatchObject({
      constructor: DbReadPoolUnavailableError,
      reason: "aborted",
    });
    waiting.push(pool.run("items", {}, { affinityKey: "a" }));
    expect(await busy).toBe("null");
    expect(await Promise.all(waiting)).toHaveLength(32);
    expect(
      JSON.parse(await pool.run("appended", {}, { affinityKey: "a" })),
    ).toEqual(["posted"]);
  });

  it(
    "gives the first task its whole deadline after a slow worker start",
    {
      timeout: 30_000,
    },
    async () => {
      const exits: unknown[] = [];
      const pool = open({
        onWorkerExit: (_error, exit) => exits.push(exit),
        size: 1,
        taskDeadlineMs: 8_000,
        workerUrl: slowWorkerUrl,
      });
      expect(await pool.run("sleep", { ms: 5_500 }, { affinityKey: "a" })).toBe(
        "null",
      );
      expect(await pool.run("threadId", {}, { affinityKey: "a" })).not.toBe(
        String(threadId),
      );
      expect(exits).toEqual([]);
    },
  );

  it("reports a worker that cannot be constructed and serves inline while it backs off", async () => {
    const failures: Array<{ message: string; exit: DbReadWorkerExit }> = [];
    const pool = open({
      execArgv: ["--not-a-node-option"],
      onWorkerExit: (error, exit) =>
        failures.push({ message: error.message, exit }),
      size: 1,
    });
    expect(await pool.run("threadId", {}, { affinityKey: "a" })).toBe(
      String(threadId),
    );
    pool.post("append", { value: "inline" }, { affinityKey: "a" });
    expect(
      JSON.parse(await pool.run("appended", {}, { affinityKey: "a" })),
    ).toEqual(["inline"]);
    expect(failures).toEqual([
      {
        message: expect.stringMatching(/invalid execArgv/),
        exit: { retryInMs: 1_000, started: false },
      },
    ]);
  });

  it("serves tasks inline and reports the exit when its worker cannot start", async () => {
    const failures: Array<{ message: string; exit: DbReadWorkerExit }> = [];
    const pool = open({
      onWorkerExit: (error, exit) =>
        failures.push({ message: error.message, exit }),
      size: 1,
      workerUrl: brokenWorkerUrl,
    });
    const first = pool.run("threadId", {}, { affinityKey: "a" });
    pool.post("append", { value: "kept" }, { affinityKey: "a" });
    expect(await first).toBe(String(threadId));
    expect(
      JSON.parse(await pool.run("appended", {}, { affinityKey: "b" })),
    ).toEqual(["kept"]);
    expect(await pool.run("items", {}, { affinityKey: "a" })).toBe(
      JSON.stringify([
        { id: 1, value: "first" },
        { id: 2, value: "second" },
      ]),
    );
    expect(failures).toEqual([
      {
        message: expect.stringMatching(/failed to load/),
        exit: { retryInMs: 1_000, started: false },
      },
    ]);
  });

  it("runs the same handler table inline at size 0", async () => {
    const memory = createConnection(":memory:");
    seed(memory);
    const events: unknown[] = [];
    const pool = open({
      databasePath: ":memory:",
      db: memory,
      onNotify: (event, payload) => events.push({ event, payload }),
      size: 0,
    });
    expect(await pool.run("items", {}, { affinityKey: "a" })).toBe(
      JSON.stringify([
        { id: 1, value: "first" },
        { id: 2, value: "second" },
      ]),
    );
    expect(await pool.run("threadId", {}, { affinityKey: "a" })).toBe(
      String(threadId),
    );
    await expect(
      pool.run("fail", {}, { affinityKey: "a" }),
    ).rejects.toMatchObject({
      constructor: DbReadTaskError,
      status: 404,
      code: "item_not_found",
    });
    await pool.run("notify", { value: "y" }, { affinityKey: "a" });
    expect(events).toEqual([{ event: "noticed", payload: { value: "y" } }]);
    memory.$client.close();
  });
});
