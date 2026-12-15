import type { DbConnection } from "../connection.js";
import type { StoredEventRow } from "./events.js";

const MAX_THREADS = 64;
const MAX_ROWS_PER_THREAD = 128;
const MAX_ROW_DATA_CHARS = 64_000;
export const APPENDED_EVENT_ROWS_MAX_TOTAL_DATA_CHARS = 8_000_000;

interface ThreadAppendedRows {
  dataChars: number;
  rows: Map<string, StoredEventRow>;
}

interface AppendedRowsCache {
  dataChars: number;
  threads: Map<string, ThreadAppendedRows>;
}

const appendedRows = new WeakMap<DbConnection, AppendedRowsCache>();

function deleteThreadRows(cache: AppendedRowsCache, threadId: string): void {
  const bucket = cache.threads.get(threadId);
  if (bucket === undefined) return;
  cache.threads.delete(threadId);
  cache.dataChars -= bucket.dataChars;
}

export function readAppendedEventRowsCacheSize(db: DbConnection): {
  dataChars: number;
  threadCount: number;
} {
  const cache = appendedRows.get(db);
  if (cache === undefined) {
    return { dataChars: 0, threadCount: 0 };
  }
  return { dataChars: cache.dataChars, threadCount: cache.threads.size };
}

export function rememberAppendedEventRow(
  db: DbConnection,
  row: StoredEventRow,
): void {
  let cache = appendedRows.get(db);
  if (cache === undefined) {
    cache = { dataChars: 0, threads: new Map() };
    appendedRows.set(db, cache);
  }
  let bucket = cache.threads.get(row.threadId);
  if (bucket === undefined) {
    bucket = { dataChars: 0, rows: new Map() };
  } else {
    cache.threads.delete(row.threadId);
  }
  cache.threads.set(row.threadId, bucket);
  if (row.data.length <= MAX_ROW_DATA_CHARS) {
    const previous = bucket.rows.get(row.id);
    if (previous !== undefined) {
      bucket.dataChars -= previous.data.length;
      cache.dataChars -= previous.data.length;
      bucket.rows.delete(row.id);
    }
    bucket.rows.set(row.id, row);
    bucket.dataChars += row.data.length;
    cache.dataChars += row.data.length;
  }
  while (bucket.rows.size > MAX_ROWS_PER_THREAD) {
    const oldestId = bucket.rows.keys().next().value!;
    const oldest = bucket.rows.get(oldestId)!;
    bucket.rows.delete(oldestId);
    bucket.dataChars -= oldest.data.length;
    cache.dataChars -= oldest.data.length;
  }
  while (
    cache.threads.size > MAX_THREADS ||
    cache.dataChars > APPENDED_EVENT_ROWS_MAX_TOTAL_DATA_CHARS
  ) {
    const oldestThreadId = cache.threads.keys().next().value;
    if (oldestThreadId === undefined) break;
    deleteThreadRows(cache, oldestThreadId);
  }
}

export function findAppendedEventRows(
  db: DbConnection,
  threadId: string,
  ids: readonly string[],
): StoredEventRow[] | null {
  const rows = appendedRows.get(db)?.threads.get(threadId)?.rows;
  if (rows === undefined) return null;
  const found: StoredEventRow[] = [];
  for (const id of ids) {
    const row = rows.get(id);
    if (row === undefined) return null;
    found.push(row);
  }
  return found;
}
