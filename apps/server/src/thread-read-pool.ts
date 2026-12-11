import { availableParallelism } from "node:os";
import {
  createDbReadPool,
  getDatabaseDataVersion,
  getThreadEventRewriteGeneration,
  upsertThreadConversationOutlineRecord,
  type DbConnection,
  type DbReadPool,
} from "@bb/db";
import {
  createThreadReadHandlers,
  THREAD_LIST_READ_TASK,
  THREAD_OUTLINE_MATERIALIZE_NOTICE,
  THREAD_SEARCH_READ_TASK,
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

// List and search share one worker of their own, so a slow search never
// delays a thread's timeline reads and pushes.
const THREAD_LIST_TASKS: ReadonlySet<string> = new Set([
  THREAD_LIST_READ_TASK,
  THREAD_SEARCH_READ_TASK,
]);
// The list worker holds no timeline windows and needs only part of the cache budget.
const THREAD_LIST_CACHE_DIVISOR = 4;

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
      notice.rewriteGeneration ||
    getDatabaseDataVersion(db) !== notice.writerDataVersion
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
  const threadPool = createPool(args, args.size, args.size);
  const listPool = createPool(
    args,
    Math.min(1, args.size),
    THREAD_LIST_CACHE_DIVISOR,
  );
  const poolFor = (task: string) =>
    THREAD_LIST_TASKS.has(task) ? listPool : threadPool;
  return {
    run: (task, taskArgs, options) =>
      poolFor(task).run(task, taskArgs, options),
    post: (task, taskArgs, options) => {
      poolFor(task).post(task, taskArgs, options);
    },
    async close() {
      await Promise.all([threadPool.close(), listPool.close()]);
    },
  };
}

function createPool(
  args: {
    databasePath: string;
    db: DbConnection;
    logger: ServerLogger;
  },
  size: number,
  cacheDivisor: number,
): DbReadPool {
  return createDbReadPool({
    cacheDivisor,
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
    onWorkerExit(error, { retryInMs, started }) {
      args.logger.error(
        { error: error.message, retryInMs, started },
        retryInMs === null
          ? "DB read worker stopped; starting another on the next read"
          : started
            ? "DB read worker stopped; refusing its thread reads until it restarts"
            : "DB read worker could not start; serving thread reads on the main thread until it restarts",
      );
    },
    size,
    workerUrl: threadReadWorkerUrl,
  });
}
