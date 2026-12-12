import { eq } from "drizzle-orm";
import type { DbConnection, DbQueryConnection } from "../connection.js";
import { threadConversationOutlines } from "../schema.js";

const generationsByThreadId = new Map<string, number>();
const timelineOrderingGenerationsByThreadId = new Map<string, number>();
let rewriteEpoch = new Int32Array(
  new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT),
);
let followsWriter = false;
let snapshotMatchesWriter = true;
let nextUnmatchedVersion = -1;
let adoptedWriterVersion: { dataVersion: number; id: number } | null = null;
let adoptedRewriteEpoch = 0;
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

export interface WriterSnapshotVersion {
  dataVersion: number;
  rewriteEpoch: number;
}

export function readThreadEventRewriteEpoch(): number {
  return Atomics.load(rewriteEpoch, 0);
}

export function readWriterSnapshotVersion(
  db: DbConnection,
): WriterSnapshotVersion {
  return {
    dataVersion: getDatabaseDataVersion(db),
    rewriteEpoch: readThreadEventRewriteEpoch(),
  };
}

export function threadEventRewriteEpochBuffer(): SharedArrayBuffer {
  return rewriteEpoch.buffer as SharedArrayBuffer;
}

export function followWriterThreadEventRewriteEpoch(
  buffer: SharedArrayBuffer,
): void {
  rewriteEpoch = new Int32Array(buffer);
  followsWriter = true;
}

export function adoptWriterSnapshotVersion(
  db: DbConnection,
  version: WriterSnapshotVersion,
): void {
  snapshotMatchesWriter =
    Atomics.load(rewriteEpoch, 0) === version.rewriteEpoch;
  adoptedRewriteEpoch = version.rewriteEpoch;
  let id: number;
  if (!snapshotMatchesWriter) {
    id = nextUnmatchedVersion;
    nextUnmatchedVersion -= 1;
  } else if (adoptedWriterVersion?.dataVersion === version.dataVersion) {
    id = adoptedWriterVersion.id;
  } else {
    id = Math.max(0, adoptedWriterVersion?.id ?? 0) + 1;
    adoptedWriterVersion = { dataVersion: version.dataVersion, id };
  }
  adoptedDataVersions.set(db.$client, id);
}

export function getFollowedThreadEventRewriteEpoch(): number {
  return followsWriter ? adoptedRewriteEpoch : 0;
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
