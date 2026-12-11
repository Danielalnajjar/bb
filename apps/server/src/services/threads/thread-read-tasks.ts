import {
  adoptThreadEventRewriteGenerations,
  getDatabaseDataVersion,
  getLatestStoredConversationOutlineSequence,
  getLatestThreadSequence,
  listThreadsWithPendingInteractionState,
  searchThreadsWithPendingInteractionState,
  type DbConnection,
  type DbReadHandlerBudget,
  type DbReadHandlerContext,
  type DbReadHandlers,
  type ListThreadsOptions,
  type ThreadEventRewriteGenerations,
  type ThreadSearchResultGroup,
} from "@bb/db";
import type { CompletedTurnDisplay, Thread } from "@bb/domain";
import type {
  ThreadConversationOutlineItem,
  ThreadConversationOutlineResponse,
  ThreadSearchResponse,
} from "@bb/server-contract";
import { requirePublicThread } from "../lib/entity-lookup.js";
import { createThreadDerivedCache } from "./thread-derived-cache.js";
import {
  threadListDisplayDeps,
  toThreadListEntryResponses,
  type ThreadListDisplayState,
} from "./thread-runtime-display.js";
import {
  createThreadTimelineWindowState,
  readThreadDisplaySettings,
  type ThreadTimelineHistoryChangedTask,
  type ThreadTimelinePushTask,
  type ThreadTimelineReadTask,
  type ThreadTimelineReleaseTask,
  type ThreadTimelineUnwatchTask,
} from "./thread-timeline-window-state.js";
import {
  buildThreadConversationOutlineProjectionKey,
  getThreadMessage,
  loadThreadConversationOutline,
  type ThreadConversationOutlineMaterialization,
} from "./timeline.js";

export const THREAD_LIST_READ_TASK = "threads.list";
export const THREAD_SEARCH_READ_TASK = "threads.search";
export const THREAD_READ_LOG_NOTICE = "log";
export const THREAD_OUTLINE_MATERIALIZE_NOTICE =
  "conversation-outline.materialize";

export interface ThreadReadLogNotice {
  fields: object;
  message: string;
}

export interface ThreadOutlineMaterializeNotice extends ThreadConversationOutlineMaterialization {
  rewriteGeneration: number;
  writerDataVersion: number;
}

export interface ThreadConversationRowsContext {
  defaultCompletedTurnDisplay: CompletedTurnDisplay;
  generations: ThreadEventRewriteGenerations;
  providerDisplayName: string | undefined;
}

/** The worker reads the thread row itself, in the same snapshot as its events. */
export interface ThreadConversationOutlineReadTask {
  context: ThreadConversationRowsContext;
  role: ThreadConversationOutlineItem["role"] | undefined;
  threadId: string;
}

export interface ThreadMessageReadTask {
  after: number;
  before: number;
  context: ThreadConversationRowsContext;
  seq: number;
  threadId: string;
}

export interface ThreadListReadTask {
  display: ThreadListDisplayState;
  options: ListThreadsOptions;
}

export interface ThreadSearchReadTask {
  display: ThreadListDisplayState;
  limitPerGroup: number;
  query: string;
}

function conversationRowsOptions(
  db: DbConnection,
  thread: Thread,
  context: ThreadConversationRowsContext,
) {
  adoptThreadEventRewriteGenerations(thread.id, context.generations);
  const display = readThreadDisplaySettings(
    db,
    thread,
    context.defaultCompletedTurnDisplay,
  );
  return {
    completedTurnDisplay: display.completedTurnDisplay,
    includeClearedContextHistory: display.includeClearedContextHistory,
    maxSeq: getLatestThreadSequence(db, { threadId: thread.id }),
    ...(context.providerDisplayName === undefined
      ? {}
      : { providerDisplayName: context.providerDisplayName }),
  };
}

function buildThreadSearchGroupResponse(
  deps: ReturnType<typeof threadListDisplayDeps>,
  group: ThreadSearchResultGroup,
): ThreadSearchResponse["active"] {
  const threadEntriesById = new Map(
    toThreadListEntryResponses(deps, {
      threads: group.results.map((result) => result.thread),
    }).map((thread) => [thread.id, thread]),
  );
  return {
    total: group.total,
    totalCapped: group.totalCapped,
    results: group.results.flatMap((result) => {
      const thread = threadEntriesById.get(result.thread.id);
      return thread === undefined ? [] : [{ thread, matches: result.matches }];
    }),
  };
}

const CONVERSATION_OUTLINE_CACHE_ENTRIES = 128;

export function createThreadReadHandlers(
  budget: DbReadHandlerBudget,
): DbReadHandlers {
  const conversationOutlineCache = createThreadDerivedCache<
    ThreadConversationOutlineResponse["items"]
  >({
    maxEntries: Math.ceil(
      CONVERSATION_OUTLINE_CACHE_ENTRIES / budget.cacheDivisor,
    ),
    bytes: null,
  });
  let timelineWindowState: ReturnType<
    typeof createThreadTimelineWindowState
  > | null = null;
  const timelineWindows = (context: DbReadHandlerContext) => {
    timelineWindowState ??= createThreadTimelineWindowState({
      cacheDivisor: budget.cacheDivisor,
      logger: {
        info: (fields, message) =>
          context.notify(THREAD_READ_LOG_NOTICE, {
            fields,
            message,
          } satisfies ThreadReadLogNotice),
      },
    });
    return timelineWindowState;
  };

  return {
    "timeline.read": (db, task: ThreadTimelineReadTask, context) =>
      timelineWindows(context).read(db, task),
    "timeline.push": (db, task: ThreadTimelinePushTask, context) =>
      timelineWindows(context).push(db, task),
    "timeline.release": (_db, task: ThreadTimelineReleaseTask, context) => {
      timelineWindows(context).release(task);
      return null;
    },
    "timeline.unwatch": (_db, task: ThreadTimelineUnwatchTask, context) => {
      timelineWindows(context).unwatch(task);
      return null;
    },
    "timeline.forget-thread": (_db, task: { threadId: string }, context) => {
      timelineWindows(context).forgetThread(task.threadId);
      return null;
    },
    "timeline.history-changed": (
      db,
      task: ThreadTimelineHistoryChangedTask,
      context,
    ) => {
      timelineWindows(context).historyChanged(db, task);
      return null;
    },
    "conversation-outline.read": (
      db,
      { context, role, threadId }: ThreadConversationOutlineReadTask,
      handlerContext,
    ) => {
      const thread = requirePublicThread(db, threadId);
      const options = conversationRowsOptions(db, thread, context);
      const outlineSequence = getLatestStoredConversationOutlineSequence(db, {
        threadId: thread.id,
      });
      const items = conversationOutlineCache.getOrBuild({
        slot: thread.id,
        threadId: thread.id,
        revision: JSON.stringify([
          getDatabaseDataVersion(db),
          buildThreadConversationOutlineProjectionKey(
            thread,
            outlineSequence,
            options,
          ),
        ]),
        build: () => ({
          expiresAt: null,
          value: loadThreadConversationOutline(db, thread, {
            ...options,
            materialize: (record) =>
              handlerContext.notify(THREAD_OUTLINE_MATERIALIZE_NOTICE, {
                ...record,
                rewriteGeneration: context.generations.rewrite,
                writerDataVersion: handlerContext.writer.dataVersion,
              } satisfies ThreadOutlineMaterializeNotice),
            outlineSequence,
          }).items,
        }),
      });
      return {
        items:
          role === undefined
            ? items
            : items.filter((item) => item.role === role),
        maxSeq: options.maxSeq,
      } satisfies ThreadConversationOutlineResponse;
    },
    "message.read": (db, task: ThreadMessageReadTask) => {
      const thread = requirePublicThread(db, task.threadId);
      return getThreadMessage(db, thread, {
        ...conversationRowsOptions(db, thread, task.context),
        after: task.after,
        before: task.before,
        seq: task.seq,
      });
    },
    [THREAD_LIST_READ_TASK]: (db, task: ThreadListReadTask) =>
      toThreadListEntryResponses(threadListDisplayDeps(db, task.display), {
        threads: listThreadsWithPendingInteractionState(db, task.options),
      }),
    [THREAD_SEARCH_READ_TASK]: (db, task: ThreadSearchReadTask) => {
      const deps = threadListDisplayDeps(db, task.display);
      const results = searchThreadsWithPendingInteractionState(db, {
        limitPerGroup: task.limitPerGroup,
        query: task.query,
      });
      return {
        active: buildThreadSearchGroupResponse(deps, results.active),
        archived: buildThreadSearchGroupResponse(deps, results.archived),
      } satisfies ThreadSearchResponse;
    },
  };
}
