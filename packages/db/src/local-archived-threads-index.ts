import type { DbConnection } from "./connection.js";

export interface LocalArchivedThreadsIndexLogger {
  warn(fields: { code: string }, message: string): void;
}

const ARCHIVED_THREADS_INDEX_NAME = "local_bb_threads_archived_order_idx";

export function initializeLocalArchivedThreadsIndex(
  db: DbConnection,
  logger?: LocalArchivedThreadsIndexLogger,
): void {
  try {
    const findIndex = db.$client.prepare(`
      SELECT 1 FROM sqlite_master
      WHERE type = 'index' AND tbl_name = 'threads'
        AND name = '${ARCHIVED_THREADS_INDEX_NAME}'
    `);
    if (findIndex.get() === undefined) {
      db.$client
        .transaction(() => {
          db.$client.exec(`
            CREATE INDEX IF NOT EXISTS ${ARCHIVED_THREADS_INDEX_NAME}
            ON threads (archived_at DESC, id DESC)
            WHERE deleted_at IS NULL AND archived_at IS NOT NULL
          `);
        })
        .immediate();
    }
  } catch (error) {
    const code =
      error instanceof Error &&
      "code" in error &&
      typeof error.code === "string"
        ? error.code
        : "UNKNOWN";
    logger?.warn?.(
      { code },
      "Local archived-threads order index unavailable; using default thread index",
    );
  }
}
