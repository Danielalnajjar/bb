import { availableParallelism } from "node:os";
import {
  createDbReadPool,
  getThreadEventRewriteGeneration,
  upsertThreadConversationOutlineRecord,
  type DbConnection,
  type DbReadPool,
} from "@bb/db";
import {
  createThreadReadHandlers,
  THREAD_OUTLINE_MATERIALIZE_NOTICE,
  THREAD_READ_LOG_NOTICE,
  type ThreadOutlineMaterializeNotice,
  type ThreadReadLogNotice,
} from "./services/threads/thread-read-tasks.js";
import type { ServerLogger } from "./types.js";

const runsFromSource = import.meta.url.endsWith(".ts");

const threadReadWorkerUrl = new URL(
  runsFromSource ? "./thread-read-worker.ts" : "./thread-read-worker.js",
  import.meta.url,
);

export function threadReadPoolSize(): number {
  return Math.max(1, Math.min(4, availableParallelism() - 2));
}

function materializeConversationOutline(
  db: DbConnection,
  logger: ServerLogger,
  notice: ThreadOutlineMaterializeNotice,
): void {
  if (
    getThreadEventRewriteGeneration(notice.threadId) !==
    notice.rewriteGeneration
  ) {
    return;
  }
  try {
    upsertThreadConversationOutlineRecord(db, {
      itemsJson: notice.itemsJson,
      projectionKey: notice.projectionKey,
      threadId: notice.threadId,
    });
  } catch (error) {
    logger.warn(
      {
        threadId: notice.threadId,
        error: error instanceof Error ? error.message : String(error),
      },
      "Failed to store conversation outline",
    );
  }
}

export function createThreadReadPool(args: {
  databasePath: string;
  db: DbConnection;
  logger: ServerLogger;
  size: number;
}): DbReadPool {
  return createDbReadPool({
    createHandlers: createThreadReadHandlers,
    databasePath: args.databasePath,
    db: args.db,
    execArgv: runsFromSource ? ["--conditions=source"] : [],
    onNotify(event, payload) {
      switch (event) {
        case THREAD_READ_LOG_NOTICE: {
          const notice = payload as ThreadReadLogNotice;
          args.logger.info(notice.fields, notice.message);
          return;
        }
        case THREAD_OUTLINE_MATERIALIZE_NOTICE:
          materializeConversationOutline(
            args.db,
            args.logger,
            payload as ThreadOutlineMaterializeNotice,
          );
          return;
      }
    },
    onPostError(task, error) {
      args.logger.warn(
        { task, error: error.message },
        "Thread read task failed",
      );
    },
    onWorkerStartFailure(error, retryInMs) {
      args.logger.error(
        { error: error.message, retryInMs },
        "DB read worker failed to start; serving thread reads on the main thread",
      );
    },
    size: args.size,
    workerUrl: threadReadWorkerUrl,
  });
}
