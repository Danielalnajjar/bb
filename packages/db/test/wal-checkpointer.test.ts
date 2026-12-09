import Database from "better-sqlite3";
import { execFileSync } from "node:child_process";
import {
  closeSync,
  existsSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readSync,
  rmSync,
  statSync,
  unlinkSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createConnection } from "../src/connection.js";
import {
  startWalCheckpointer,
  type WalCheckpointLogger,
} from "../src/wal-checkpointer.js";

const PAGE_SIZE = 512;

interface CheckpointRow {
  busy: number;
  log: number;
  checkpointed: number;
}

class CapturingLogger implements WalCheckpointLogger {
  readonly infos: string[] = [];
  readonly warnings: string[] = [];
  info(_fields: object, message: string): void {
    this.infos.push(message);
  }
  warn(_fields: object, message: string): void {
    this.warnings.push(message);
  }
}

async function withDatabase(
  run: (db: ReturnType<typeof createConnection>, path: string) => Promise<void>,
): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "bb-wal-checkpointer-"));
  const path = join(dir, "bb.db");
  const setup = new Database(path);
  setup.pragma(`page_size = ${PAGE_SIZE}`);
  setup.pragma("journal_mode = WAL");
  setup.exec("CREATE TABLE blobs (id INTEGER PRIMARY KEY, body BLOB NOT NULL)");
  setup.close();
  const db = createConnection(path);
  try {
    await run(db, path);
  } finally {
    if (db.$client.open) db.$client.close();
    rmSync(dir, { force: true, recursive: true });
  }
}

function walFileFrames(path: string): number {
  return (statSync(`${path}-wal`).size - 32) / (PAGE_SIZE + 24);
}

function walRestartCount(path: string): number {
  const header = Buffer.alloc(16);
  const fd = openSync(`${path}-wal`, "r");
  try {
    readSync(fd, header, 0, header.length, 0);
  } finally {
    closeSync(fd);
  }
  return header.readUInt32BE(12);
}

const SQLITE_SHM_DMS_OFFSET = 128n;

function linuxDeviceNumbers(dev: bigint): { major: bigint; minor: bigint } {
  return {
    major: ((dev >> 8n) & 0xfffn) | ((dev >> 32n) & ~0xfffn),
    minor: (dev & 0xffn) | ((dev >> 12n) & ~0xffn),
  };
}

// SQLite holds a shared POSIX lock on byte 128 of *-shm (the DMS lock) for as
// long as any connection in the process maps it. Losing it lets another
// process truncate *-shm under this process's live mapping.
function holdsShmDmsLock(path: string): boolean {
  const shm = statSync(`${path}-shm`, { bigint: true });
  const { major, minor } = linuxDeviceNumbers(shm.dev);
  for (const line of readFileSync("/proc/locks", "utf8").split("\n")) {
    const fields = line.trim().split(/\s+/);
    if (fields[1] === "->") continue;
    const [, kind, , access, pid, device, start, end] = fields;
    if (kind !== "POSIX" || access !== "READ") continue;
    if (Number(pid) !== process.pid) continue;
    const [lockMajor, lockMinor, lockInode] = device?.split(":") ?? [];
    if (
      lockMajor === undefined ||
      lockMinor === undefined ||
      lockInode === undefined
    ) {
      continue;
    }
    if (
      BigInt(`0x${lockMajor}`) === major &&
      BigInt(`0x${lockMinor}`) === minor &&
      BigInt(lockInode) === shm.ino &&
      start !== undefined &&
      end !== undefined &&
      BigInt(start) === SQLITE_SHM_DMS_OFFSET &&
      BigInt(end) === SQLITE_SHM_DMS_OFFSET
    ) {
      return true;
    }
  }
  return false;
}

const betterSqlitePath = createRequire(import.meta.url).resolve(
  "better-sqlite3",
);

describe("startWalCheckpointer", () => {
  it("keeps the WAL bounded under back-to-back writes that never checkpoint inline", async () => {
    await withDatabase(async (db, path) => {
      const logger = new CapturingLogger();
      const checkpointer = startWalCheckpointer({ logger });
      try {
        checkpointer.attach(db.$client);
        await checkpointer.checkpoint(db.$client);
        expect(db.$client.pragma("wal_autocheckpoint", { simple: true })).toBe(
          0,
        );
        const insert = db.$client.prepare(
          `INSERT INTO blobs (body) VALUES (randomblob(${PAGE_SIZE / 2}))`,
        );
        const writeBatch = db.$client.transaction(() => {
          for (let row = 0; row < 32; row += 1) insert.run();
        });
        writeBatch();
        const restartsBefore = walRestartCount(path);
        const deadline = performance.now() + 10_000;
        while (
          walRestartCount(path) - restartsBefore < 3 &&
          performance.now() < deadline
        ) {
          writeBatch();
          await new Promise<void>((resolve) => setImmediate(resolve));
        }

        expect(walRestartCount(path) - restartsBefore).toBeGreaterThanOrEqual(
          3,
        );
        expect(logger.warnings).toEqual([]);
      } finally {
        await checkpointer.stop();
      }
    });
  });

  it("leaves a WAL alone until it holds a thousand frames the database lacks", async () => {
    await withDatabase(async (db, path) => {
      const checkpointer = startWalCheckpointer({
        logger: new CapturingLogger(),
      });
      try {
        checkpointer.attach(db.$client);
        await checkpointer.checkpoint(db.$client);
        const insert = db.$client.prepare(
          `INSERT INTO blobs (body) VALUES (randomblob(${PAGE_SIZE / 2}))`,
        );
        insert.run();
        const restartsBefore = walRestartCount(path);
        for (let commit = 0; commit < 20; commit += 1) {
          insert.run();
          await new Promise<void>((resolve) => setTimeout(resolve, 25));
        }
        expect(walRestartCount(path)).toBe(restartsBefore);

        const deadline = performance.now() + 10_000;
        while (
          walRestartCount(path) === restartsBefore &&
          performance.now() < deadline
        ) {
          insert.run();
          await new Promise<void>((resolve) => setImmediate(resolve));
        }
        expect(walRestartCount(path)).toBeGreaterThan(restartsBefore);
      } finally {
        await checkpointer.stop();
      }
    });
  });

  it("waits out a reader that pins the WAL instead of asking the main thread to checkpoint", async () => {
    await withDatabase(async (db, path) => {
      const logger = new CapturingLogger();
      const checkpointer = startWalCheckpointer({ logger });
      const reader = new Database(path, { readonly: true });
      try {
        checkpointer.attach(db.$client);
        await checkpointer.checkpoint(db.$client);
        const insert = db.$client.prepare(
          `INSERT INTO blobs (body) VALUES (randomblob(${PAGE_SIZE / 2}))`,
        );
        const writeBatch = db.$client.transaction(() => {
          for (let row = 0; row < 32; row += 1) insert.run();
        });
        writeBatch();
        reader.exec("BEGIN");
        reader.prepare("SELECT count(*) FROM blobs").get();
        const pinnedUntil = performance.now() + 10_000;
        while (
          walFileFrames(path) <= 32_768 &&
          performance.now() < pinnedUntil
        ) {
          writeBatch();
          await new Promise<void>((resolve) => setImmediate(resolve));
        }
        await new Promise<void>((resolve) => setTimeout(resolve, 250));
        let pinned: CheckpointRow | undefined;
        const busyUntil = performance.now() + 5_000;
        for (;;) {
          [pinned] = db.$client.pragma(
            "wal_checkpoint(PASSIVE)",
          ) as CheckpointRow[];
          if (pinned?.busy !== 1 || performance.now() > busyUntil) break;
          await new Promise<void>((resolve) => setTimeout(resolve, 5));
        }
        expect(pinned?.log).toBeGreaterThan(32_768);
        expect(pinned?.checkpointed).toBeLessThan(pinned?.log ?? 0);

        expect(logger.infos).not.toContain(
          "Sustained writes outpaced the WAL checkpoint worker; checkpointed the WAL tail between tasks",
        );

        reader.exec("COMMIT");
        const restartsBefore = walRestartCount(path);
        const deadline = performance.now() + 10_000;
        while (
          walRestartCount(path) === restartsBefore &&
          performance.now() < deadline
        ) {
          writeBatch();
          await new Promise<void>((resolve) => setTimeout(resolve, 5));
        }
        expect(walRestartCount(path)).toBeGreaterThan(restartsBefore);
      } finally {
        if (reader.inTransaction) reader.exec("COMMIT");
        reader.close();
        await checkpointer.stop();
      }
    });
  });

  it("checkpoints the remaining WAL on stop and hands checkpoints back to commits", async () => {
    await withDatabase(async (db) => {
      const checkpointer = startWalCheckpointer({
        logger: new CapturingLogger(),
      });
      checkpointer.attach(db.$client);
      await checkpointer.checkpoint(db.$client);
      const insert = db.$client.prepare(
        "INSERT INTO blobs (body) VALUES (randomblob(400))",
      );
      for (let row = 0; row < 200; row += 1) insert.run();

      await checkpointer.stop();

      expect(db.$client.pragma("wal_autocheckpoint", { simple: true })).toBe(
        1000,
      );
      const [result] = db.$client.pragma(
        "wal_checkpoint(PASSIVE)",
      ) as CheckpointRow[];
      expect(result?.log).toBeGreaterThan(0);
      expect(result?.checkpointed).toBe(result?.log);
    });
  });

  it("releases the database files once detach resolves", async () => {
    await withDatabase(async (db, path) => {
      const checkpointer = startWalCheckpointer({
        logger: new CapturingLogger(),
      });
      try {
        checkpointer.attach(db.$client);
        await checkpointer.checkpoint(db.$client);
        db.$client
          .prepare("INSERT INTO blobs (body) VALUES (randomblob(400))")
          .run();
        db.$client.close();
        expect(existsSync(`${path}-wal`)).toBe(true);

        await checkpointer.detach(db.$client);

        expect(existsSync(`${path}-wal`)).toBe(false);
      } finally {
        await checkpointer.stop();
      }
    });
  });

  it.skipIf(process.platform === "win32")(
    "leaves commits checkpointing when the worker cannot open the database",
    async () => {
      await withDatabase(async (db, path) => {
        unlinkSync(path);
        const logger = new CapturingLogger();
        const checkpointer = startWalCheckpointer({ logger });
        try {
          checkpointer.attach(db.$client);

          await checkpointer.checkpoint(db.$client);

          expect(logger.warnings).toEqual([
            "WAL checkpoint worker dropped a database; its commits checkpoint the WAL",
          ]);
          expect(
            db.$client.pragma("wal_autocheckpoint", { simple: true }),
          ).toBe(1000);
        } finally {
          await checkpointer.stop();
        }
      });
    },
  );

  it.skipIf(process.platform !== "linux")(
    "preserves POSIX WAL_DMS_LOCK on detach while the database remains open",
    async () => {
      await withDatabase(async (db, path) => {
        const checkpointer = startWalCheckpointer({
          logger: new CapturingLogger(),
        });
        try {
          db.$client
            .prepare("INSERT INTO blobs (body) VALUES (randomblob(400))")
            .run();
          expect(holdsShmDmsLock(path)).toBe(true);
          checkpointer.attach(db.$client);
          await checkpointer.checkpoint(db.$client);
          // Give the worker's idle poll a chance to touch *-shm.
          await new Promise<void>((resolve) => setTimeout(resolve, 250));

          await checkpointer.detach(db.$client);

          expect(db.$client.open).toBe(true);
          expect(holdsShmDmsLock(path)).toBe(true);
        } finally {
          await checkpointer.stop();
        }
      });
    },
  );

  it.skipIf(process.platform !== "linux")(
    "keeps POSIX WAL_DMS_LOCK and -shm intact across blue-green reload and external read-only open",
    async () => {
      const dir = mkdtempSync(join(tmpdir(), "bb-wal-checkpointer-"));
      const path = join(dir, "bb.db");
      const setup = new Database(path);
      setup.pragma("page_size = 4096");
      setup.pragma("journal_mode = WAL");
      setup.exec(
        "CREATE TABLE blobs (id INTEGER PRIMARY KEY, body BLOB NOT NULL)",
      );
      setup.close();
      const checkpointer = startWalCheckpointer({
        logger: new CapturingLogger(),
      });
      const oldDb = createConnection(path);
      let newDb: ReturnType<typeof createConnection> | null = null;
      try {
        checkpointer.attach(oldDb.$client);
        await checkpointer.checkpoint(oldDb.$client);
        // One transaction of more than 4,096 frames grows *-shm past its
        // first 32 KiB region.
        const insert = oldDb.$client.prepare(
          "INSERT INTO blobs (body) VALUES (randomblob(3000))",
        );
        oldDb.$client.transaction(() => {
          for (let row = 0; row < 4_500; row += 1) insert.run();
        })();
        expect(statSync(`${path}-shm`).size).toBeGreaterThanOrEqual(65_536);

        newDb = createConnection(path);
        checkpointer.attach(newDb.$client);
        await checkpointer.detach(oldDb.$client);
        oldDb.$client.close();

        expect(holdsShmDmsLock(path)).toBe(true);
        expect(statSync(`${path}-shm`).size).toBeGreaterThanOrEqual(65_536);

        const externalCount = execFileSync(
          process.execPath,
          [
            "-e",
            `const Database = require(process.argv[1]);
             const db = new Database(process.argv[2], { readonly: true });
             process.stdout.write(String(db.prepare("SELECT count(*) AS n FROM blobs").get().n));
             db.close();`,
            betterSqlitePath,
            path,
          ],
          { encoding: "utf8" },
        );
        expect(Number(externalCount)).toBe(4_500);
        expect(statSync(`${path}-shm`).size).toBeGreaterThanOrEqual(65_536);

        const newInsert = newDb.$client.prepare(
          "INSERT INTO blobs (body) VALUES (randomblob(3000))",
        );
        for (let row = 0; row < 100; row += 1) newInsert.run();
        expect(
          newDb.$client.prepare("SELECT count(*) AS n FROM blobs").get(),
        ).toEqual({ n: 4_600 });
        expect(holdsShmDmsLock(path)).toBe(true);
      } finally {
        await checkpointer.stop();
        if (oldDb.$client.open) oldDb.$client.close();
        if (newDb?.$client.open) newDb.$client.close();
        rmSync(dir, { force: true, recursive: true });
      }
    },
  );
});
