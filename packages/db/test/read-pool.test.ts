import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { threadId } from "node:worker_threads";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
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

  it("rejects a crashed worker's tasks, reports the exit and runs inline while it backs off", async () => {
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
    expect(await pool.run("threadId", {}, { affinityKey: "a" })).toBe(
      String(threadId),
    );
    expect(before).not.toBe(String(threadId));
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
    const caught = (task: Promise<string>) =>
      task.catch((error: unknown) => error);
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

  it("stops a task past its deadline and fails its worker's other tasks", async () => {
    const pool = open({ size: 1, taskDeadlineMs: 5_000 });
    const before = await pool.run("threadId", {}, { affinityKey: "a" });
    const caught = (task: Promise<string>) =>
      task.catch((error: unknown) => error);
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
    expect(await pool.run("threadId", {}, { affinityKey: "a" })).not.toBe(
      before,
    );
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
