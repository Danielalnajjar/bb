import { eq } from "drizzle-orm";
import type { DbConnection, DbQueryConnection } from "../connection.js";
import { threadConversationOutlines } from "../schema.js";

const generationsByThreadId = new Map<string, number>();
const timelineOrderingGenerationsByThreadId = new Map<string, number>();
// Counts generation bumps for every thread. The writer shares it with the read
// workers, which compare it with the count a task carried to learn whether a
// rewrite began between queueing the task and opening its snapshot.
let rewriteEpoch = new Int32Array(
  new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT),
);
let followsWriter = false;
let snapshotMatchesWriter = true;
let nextUnmatchedVersion = -1;
let adoptedWriterVersion: (WriterSnapshotVersion & { id: number }) | null =
  null;
const adoptedDataVersions = new WeakMap<object, number>();

export function getThreadEventRewriteGeneration(threadId: string): number {
  return generationsByThreadId.get(threadId) ?? 0;
}

export function bumpThreadEventRewriteGeneration(
  db: DbQueryConnection,
  threadId: string,
): void {
  db.delete(threadConversationOutlines)
    .where(eq(threadConversationOutlines.threadId, threadId))
    .run();
  generationsByThreadId.set(
    threadId,
    getThreadEventRewriteGeneration(threadId) + 1,
  );
  Atomics.add(rewriteEpoch, 0, 1);
}

export function getThreadTimelineOrderingGeneration(threadId: string): number {
  return timelineOrderingGenerationsByThreadId.get(threadId) ?? 0;
}

export function bumpThreadTimelineOrderingGeneration(threadId: string): void {
  timelineOrderingGenerationsByThreadId.set(
    threadId,
    getThreadTimelineOrderingGeneration(threadId) + 1,
  );
  Atomics.add(rewriteEpoch, 0, 1);
}

export interface ThreadEventRewriteGenerations {
  rewrite: number;
  timelineOrdering: number;
}

export function readThreadEventRewriteGenerations(
  threadId: string,
): ThreadEventRewriteGenerations {
  return {
    rewrite: getThreadEventRewriteGeneration(threadId),
    timelineOrdering: getThreadTimelineOrderingGeneration(threadId),
  };
}

export function adoptThreadEventRewriteGenerations(
  threadId: string,
  generations: ThreadEventRewriteGenerations,
): void {
  if (!followsWriter) {
    return;
  }
  if (!snapshotMatchesWriter) {
    const unmatched = nextUnmatchedVersion;
    nextUnmatchedVersion -= 1;
    generationsByThreadId.set(threadId, unmatched);
    timelineOrderingGenerationsByThreadId.set(threadId, unmatched);
    return;
  }
  generationsByThreadId.set(threadId, generations.rewrite);
  timelineOrderingGenerationsByThreadId.set(
    threadId,
    generations.timelineOrdering,
  );
}

export function forgetThreadEventRewriteGenerations(): void {
  generationsByThreadId.clear();
  timelineOrderingGenerationsByThreadId.clear();
}

/** What a read worker needs from the writer to key its caches like the writer. */
export interface WriterSnapshotVersion {
  dataVersion: number;
  rewriteEpoch: number;
}

export function readWriterSnapshotVersion(
  db: DbConnection,
): WriterSnapshotVersion {
  return {
    dataVersion: getDatabaseDataVersion(db),
    rewriteEpoch: Atomics.load(rewriteEpoch, 0),
  };
}

export function threadEventRewriteEpochBuffer(): SharedArrayBuffer {
  return rewriteEpoch.buffer as SharedArrayBuffer;
}

/** Makes this read worker take its generations from the writer's tasks. */
export function followWriterThreadEventRewriteEpoch(
  buffer: SharedArrayBuffer,
): void {
  rewriteEpoch = new Int32Array(buffer);
  followsWriter = true;
}

/**
 * A read-only connection's own data_version moves on every writer commit, so a
 * read worker keys its caches on the writer's instead. Call it after the task's
 * snapshot is open: when a rewrite began after the task was queued, the
 * snapshot may hold rows the task's versions predate, so the connection gets a
 * version no cache holds.
 */
export function adoptWriterSnapshotVersion(
  db: DbConnection,
  version: WriterSnapshotVersion,
): void {
  snapshotMatchesWriter =
    Atomics.load(rewriteEpoch, 0) === version.rewriteEpoch;
  let id: number;
  if (!snapshotMatchesWriter) {
    id = nextUnmatchedVersion;
    nextUnmatchedVersion -= 1;
  } else if (
    adoptedWriterVersion !== null &&
    adoptedWriterVersion.dataVersion === version.dataVersion &&
    adoptedWriterVersion.rewriteEpoch === version.rewriteEpoch
  ) {
    id = adoptedWriterVersion.id;
  } else {
    id = Math.max(0, adoptedWriterVersion?.id ?? 0) + 1;
    adoptedWriterVersion = { ...version, id };
  }
  adoptedDataVersions.set(db.$client, id);
}

export function getDatabaseDataVersion(db: DbConnection): number {
  const adopted = adoptedDataVersions.get(db.$client);
  if (adopted !== undefined) {
    return adopted;
  }
  const version: unknown = db.$client.pragma("data_version", { simple: true });
  if (typeof version !== "number") {
    throw new Error("PRAGMA data_version did not return a number");
  }
  return version;
}
