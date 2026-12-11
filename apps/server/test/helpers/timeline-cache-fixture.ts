import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  threadScope,
  turnScope,
  type Thread,
  type ThreadEventItemType,
  type ThreadEventType,
} from "@bb/domain";
import {
  createConnection,
  createProject,
  createThread,
  getLatestThreadSequence,
  insertEvents,
  noopNotifier,
  upsertHost,
  type DbConnection,
  getOwnerUserId,
} from "@bb/db";
import { createMigratedConnection } from "@bb/db/testing";

export type Random = () => number;

export interface TestThread {
  coldDb: DbConnection;
  databasePath: string;
  db: DbConnection;
  projectId: string;
  thread: Thread;
}

export interface RowSpec {
  data?: Record<string, unknown>;
  itemId?: string | null;
  itemKind?: ThreadEventItemType | null;
  parentToolCallId?: string | null;
  providerThreadId?: string | null;
  turnId?: string | null;
  type: ThreadEventType;
}

export const PROVIDER_THREAD_ID = "provider-memo";

let migratedImage: Buffer | null = null;

function readMigratedImage(): Buffer {
  if (migratedImage === null) {
    const db = createMigratedConnection();
    migratedImage = db.$client.serialize();
    db.$client.close();
  }
  return migratedImage;
}

function openTestThread(): { close(): void; testThread: TestThread } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bb-timeline-cache-"));
  const file = path.join(dir, "bb.db");
  fs.writeFileSync(file, readMigratedImage());
  const db = createConnection(file);
  const coldDb = createConnection(file);
  const close = () => {
    coldDb.$client.close();
    db.$client.close();
    fs.rmSync(dir, { force: true, recursive: true });
  };
  try {
    const host = upsertHost(db, noopNotifier, { name: "timeline-cache-host" });
    const { project } = createProject(db, noopNotifier, {
      name: "timeline-cache-project",
      source: { type: "local_path", hostId: host.id, path: "/tmp/memo" },
    });
    const thread = createThread(db, noopNotifier, {
      createdByUserId: getOwnerUserId(db),
      projectId: project.id,
      providerId: "codex",
      status: "active",
    });
    return {
      close,
      testThread: {
        coldDb,
        databasePath: file,
        db,
        projectId: project.id,
        thread,
      },
    };
  } catch (error) {
    close();
    throw error;
  }
}

export function withTestThread(run: (testThread: TestThread) => void): void {
  const opened = openTestThread();
  try {
    run(opened.testThread);
  } finally {
    opened.close();
  }
}

export async function withAsyncTestThread(
  run: (testThread: TestThread) => Promise<void>,
): Promise<void> {
  const opened = openTestThread();
  try {
    await run(opened.testThread);
  } finally {
    opened.close();
  }
}

export function appendRows(
  testThread: Pick<TestThread, "db" | "thread">,
  specs: readonly RowSpec[],
): number {
  const threadId = testThread.thread.id;
  const start = getLatestThreadSequence(testThread.db, { threadId });
  insertEvents(
    testThread.db,
    noopNotifier,
    specs.map((spec, index) => {
      const sequence = start + index + 1;
      const turnId = spec.turnId ?? null;
      return {
        createdAt: 1_800_000_000_000 + sequence * 1_000,
        data: JSON.stringify(spec.data ?? {}),
        itemId: spec.itemId ?? null,
        itemKind: spec.itemKind ?? null,
        parentToolCallId: spec.parentToolCallId ?? null,
        providerThreadId:
          spec.providerThreadId === undefined
            ? turnId === null
              ? null
              : PROVIDER_THREAD_ID
            : spec.providerThreadId,
        scope: turnId === null ? threadScope() : turnScope(turnId),
        sequence,
        threadId,
        type: spec.type,
      };
    }),
  );
  return start + specs.length;
}

export function createRandom(seed: number): Random {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let value = state;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 4_294_967_296;
  };
}

export function randomInteger(
  random: Random,
  min: number,
  max: number,
): number {
  return min + Math.floor(random() * (max - min + 1));
}

export function pick<T>(random: Random, values: readonly T[]): T {
  const value = values[Math.floor(random() * values.length)];
  if (value === undefined) {
    throw new Error("Expected a non-empty choice list");
  }
  return value;
}
