import {
  resumeEventProjectionFold,
  type EventProjectionFold,
  type ThreadEventWithMeta,
} from "@bb/thread-view";
import {
  getDatabaseDataVersion,
  getThreadEventRewriteGeneration,
  type DbConnection,
  type StoredEventRow,
} from "@bb/db";

interface KeptTimelineProjectionFold {
  dataChars: number;
  dataVersion: number;
  fold: EventProjectionFold;
  generation: number;
  rows: readonly StoredEventRow[];
  threadId: string;
}

interface TimelineProjectionFoldCache {
  dataChars: number;
  entries: Map<string, KeptTimelineProjectionFold>;
}

export interface TimelineProjectionFoldArgs {
  decodedRows: readonly ThreadEventWithMeta[];
  key: string;
  rows: readonly StoredEventRow[];
  start: () => EventProjectionFold;
  threadId: string;
}

const TIMELINE_PROJECTION_FOLD_MAX_ENTRIES = 16;
export const TIMELINE_PROJECTION_FOLD_MAX_DATA_CHARS = 16_000_000;
export const TIMELINE_PROJECTION_FOLD_MAX_ENTRY_DATA_CHARS = 4_000_000;

const keptFolds = new WeakMap<DbConnection, TimelineProjectionFoldCache>();

function dataCharsOfRows(rows: readonly StoredEventRow[]): number {
  let total = 0;
  for (const row of rows) {
    total += row.data.length;
  }
  return total;
}

function startsWithRows(
  rows: readonly StoredEventRow[],
  prefix: readonly StoredEventRow[],
): boolean {
  if (prefix.length > rows.length) return false;
  for (let index = 0; index < prefix.length; index += 1) {
    if (rows[index] !== prefix[index]) return false;
  }
  return true;
}

function deleteFoldEntry(
  cache: TimelineProjectionFoldCache,
  key: string,
): KeptTimelineProjectionFold | undefined {
  const entry = cache.entries.get(key);
  if (entry === undefined) return undefined;
  cache.entries.delete(key);
  cache.dataChars -= entry.dataChars;
  return entry;
}

export function clearTimelineProjectionFolds(db: DbConnection): void {
  keptFolds.delete(db);
}

export function readTimelineProjectionFoldSize(db: DbConnection): {
  dataChars: number;
  entryCount: number;
} {
  const cache = keptFolds.get(db);
  if (cache === undefined) {
    return { dataChars: 0, entryCount: 0 };
  }
  return { dataChars: cache.dataChars, entryCount: cache.entries.size };
}

export function forgetTimelineProjectionFolds(
  db: DbConnection,
  threadId: string,
): void {
  const cache = keptFolds.get(db);
  if (cache === undefined) return;
  for (const [key, kept] of cache.entries) {
    if (kept.threadId === threadId) deleteFoldEntry(cache, key);
  }
}

export function keepTimelineProjectionFold(
  db: DbConnection,
  stats: { foldedEventCount: number },
  args: TimelineProjectionFoldArgs,
): EventProjectionFold {
  let cache = keptFolds.get(db);
  if (cache === undefined) {
    cache = { dataChars: 0, entries: new Map() };
    keptFolds.set(db, cache);
  }
  const generation = getThreadEventRewriteGeneration(args.threadId);
  const dataVersion = getDatabaseDataVersion(db);
  const kept = deleteFoldEntry(cache, args.key);
  const resumed =
    kept !== undefined &&
    kept.generation === generation &&
    kept.dataVersion === dataVersion &&
    startsWithRows(args.rows, kept.rows) &&
    resumeEventProjectionFold(
      kept.fold,
      args.decodedRows.slice(kept.rows.length),
    );
  const fold = resumed ? kept.fold : args.start();
  stats.foldedEventCount = resumed
    ? args.rows.length - kept.rows.length
    : fold.events.length;
  const dataChars = dataCharsOfRows(args.rows);
  if (dataChars <= TIMELINE_PROJECTION_FOLD_MAX_ENTRY_DATA_CHARS) {
    cache.entries.set(args.key, {
      dataChars,
      dataVersion,
      fold,
      generation,
      rows: args.rows,
      threadId: args.threadId,
    });
    cache.dataChars += dataChars;
    while (
      cache.entries.size > TIMELINE_PROJECTION_FOLD_MAX_ENTRIES ||
      cache.dataChars > TIMELINE_PROJECTION_FOLD_MAX_DATA_CHARS
    ) {
      const oldest = cache.entries.keys().next().value;
      if (oldest === undefined) break;
      deleteFoldEntry(cache, oldest);
    }
  }
  return fold;
}
