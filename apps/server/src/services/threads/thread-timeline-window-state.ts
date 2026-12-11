import {
  MAX_INLINE_OUTPUT_CHARS,
  adoptThreadEventRewriteGenerations,
  getAppSettings,
  getLatestThreadSequence,
  getThread,
  getThreadEventRewriteGeneration,
  rawJson,
  type DbConnection,
  type RawJson,
  type ThreadEventRewriteGenerations,
} from "@bb/db";
import type {
  CompletedTurnDisplay,
  Thread,
  ThreadTimelineSubscriptionTarget,
} from "@bb/domain";
import {
  computeThreadTimelineDelta,
  type ThreadTimelineDeltaResponse,
  type ThreadTimelineResponse,
} from "@bb/server-contract";
import type { ThreadTimelineSubscriberBaseline } from "../../ws/hub.js";
import { requirePublicThread } from "../lib/entity-lookup.js";
import type { ThreadHeadStateOptions } from "./thread-head-state.js";
import {
  buildThreadTimelineWithProfile,
  resolveThreadTimelineSurface,
} from "./timeline.js";
import {
  createSlowThreadTimelineBuildLogger,
  type ThreadTimelineBuildLogSink,
} from "./timeline-build-log.js";
import {
  buildThreadTimelineCacheKey,
  buildThreadTimelineCacheRevision,
  createThreadTimelineWindowCache,
} from "./timeline-cache.js";
import { forgetTimelineGroupingContexts } from "./timeline-context-order.js";
import type { ThreadTimelinePageRequest } from "./timeline-pagination.js";
import { forgetTimelineProjectionFolds } from "./timeline-projection-fold.js";
import { forgetLatestTimelineSelections } from "./timeline-selection-memo.js";
import {
  createTimelineServedWindowsCache,
  TIMELINE_SERVED_WINDOWS_MAX_BYTES,
} from "./timeline-served-windows-cache.js";
import { reuseUnchangedTimelineWindowParts } from "./timeline-window-reuse.js";
import { timelineRowHash, timelineWindowTag } from "./timeline-window-tag.js";

export interface ThreadTimelineWindowRequest {
  deferContent: boolean;
  includeNestedRows: boolean;
  page: ThreadTimelinePageRequest;
}

export interface ThreadTimelineWindowContext {
  defaultCompletedTurnDisplay: CompletedTurnDisplay;
  eventBudget: number;
  generations: ThreadEventRewriteGenerations;
  headState: ThreadHeadStateOptions;
  providerDisplayName: string | undefined;
  subscriberTags: readonly string[];
}

export interface ThreadDisplaySettings {
  completedTurnDisplay: CompletedTurnDisplay;
  includeClearedContextHistory: boolean;
  includeDiagnosticOperations: boolean;
  summarizeShellCommands: boolean;
}

export function readThreadDisplaySettings(
  db: DbConnection,
  thread: Thread,
  defaultCompletedTurnDisplay: CompletedTurnDisplay,
): ThreadDisplaySettings {
  const settings = getAppSettings(db);
  return {
    completedTurnDisplay:
      settings.providerCompletedTurnDisplay[thread.providerId] ??
      defaultCompletedTurnDisplay,
    includeClearedContextHistory: settings.keepHistoryAfterContextClear,
    includeDiagnosticOperations: settings.showDiagnosticEvents,
    summarizeShellCommands: settings.summarizeShellCommands,
  };
}

/** The worker reads the thread row itself, in the same snapshot as its events. */
export interface ThreadTimelineReadTask {
  afterTag: string | undefined;
  context: ThreadTimelineWindowContext;
  request: ThreadTimelineWindowRequest;
  threadId: string;
}

export interface ThreadTimelinePushTarget {
  baselines: ThreadTimelineSubscriberBaseline[];
  legacyPushed: boolean;
  segmentLimit: number;
  target: ThreadTimelineSubscriptionTarget;
  watchId: string;
}

export interface ThreadTimelinePushTask {
  context: ThreadTimelineWindowContext;
  targets: ThreadTimelinePushTarget[];
  threadId: string;
}

export interface ThreadTimelinePushGroup {
  maxSeq: number;
  payload: string;
  subscriberIndexes: number[];
  tag: string;
  withDelta: boolean;
}

export interface ThreadTimelinePushResult {
  targets: Array<{ groups: ThreadTimelinePushGroup[] }>;
}

export interface ThreadTimelineReleaseTask {
  tag: string;
  threadId: string;
}

export interface ThreadTimelineUnwatchTask {
  watchId: string;
}

export interface ThreadTimelineServedWindow {
  previous: ThreadTimelineResponse | undefined;
  response: ThreadTimelineResponse;
}

export interface ThreadTimelineHistoryChangedTask {
  rewritten: boolean;
  threadId: string;
}

interface ThreadTimelineWindowState {
  forgetThread(threadId: string): void;
  historyChanged(
    db: DbConnection,
    task: ThreadTimelineHistoryChangedTask,
  ): void;
  push(
    db: DbConnection,
    task: ThreadTimelinePushTask,
  ): ThreadTimelinePushResult;
  read(
    db: DbConnection,
    task: ThreadTimelineReadTask,
  ): RawJson | ThreadTimelineDeltaResponse;
  /** The window `read` serves, before serialization. */
  readWindow(
    db: DbConnection,
    task: ThreadTimelineReadTask,
  ): ThreadTimelineServedWindow;
  release(task: ThreadTimelineReleaseTask): void;
  unwatch(task: ThreadTimelineUnwatchTask): void;
}

interface PushGroup {
  baseline: ThreadTimelineResponse | undefined;
  subscriberIndexes: number[];
}

function latestWindowKey(
  request: ThreadTimelineWindowRequest,
  segmentLimit: number,
): string {
  return [segmentLimit, request.deferContent, request.includeNestedRows].join(
    "|",
  );
}

export function createThreadTimelineWindowState(options: {
  cacheDivisor: number;
  logger: ThreadTimelineBuildLogSink;
}): ThreadTimelineWindowState {
  const timelineCache = createThreadTimelineWindowCache(options.cacheDivisor);
  let taskSubscriberTags: {
    tags: ReadonlySet<string>;
    threadId: string;
  } | null = null;
  const servedWindows = createTimelineServedWindowsCache({
    maxBytes: TIMELINE_SERVED_WINDOWS_MAX_BYTES / options.cacheDivisor,
    subscriberTags: (threadId) =>
      taskSubscriberTags?.threadId === threadId
        ? taskSubscriberTags.tags
        : new Set(),
  });
  const lastPushedByWatchId = new Map<
    string,
    { response: ThreadTimelineResponse; threadId: string }
  >();
  const windowJson = new WeakMap<ThreadTimelineResponse, string>();
  const slowTimelineBuildLogger = createSlowThreadTimelineBuildLogger({
    logger: options.logger,
  });

  function jsonOf(response: ThreadTimelineResponse): string {
    const cached = windowJson.get(response);
    if (cached !== undefined) {
      return cached;
    }
    const json = JSON.stringify(response);
    windowJson.set(response, json);
    return json;
  }

  function withThreadState<T>(
    thread: Thread,
    context: ThreadTimelineWindowContext,
    run: () => T,
  ): T {
    adoptThreadEventRewriteGenerations(thread.id, context.generations);
    taskSubscriberTags = {
      tags: new Set(context.subscriberTags),
      threadId: thread.id,
    };
    try {
      return run();
    } finally {
      taskSubscriberTags = null;
    }
  }

  function buildWindow(
    db: DbConnection,
    thread: Thread,
    request: ThreadTimelineWindowRequest,
    context: ThreadTimelineWindowContext,
  ): ThreadTimelineResponse {
    const maxSeq = getLatestThreadSequence(db, { threadId: thread.id });
    const surfaceOptions = {
      ...context.headState,
      ...readThreadDisplaySettings(
        db,
        thread,
        context.defaultCompletedTurnDisplay,
      ),
      deferContent: request.deferContent,
      includeNestedRows: request.includeNestedRows,
      maxInlineOutputChars: MAX_INLINE_OUTPUT_CHARS,
      providerDisplayName: context.providerDisplayName,
    };
    return timelineCache.getOrBuild({
      threadId: thread.id,
      slot: buildThreadTimelineCacheKey({
        threadId: thread.id,
        page: request.page,
        deferContent: request.deferContent,
        includeNestedRows: request.includeNestedRows,
      }),
      revision: buildThreadTimelineCacheRevision({
        maxSeq,
        page: request.page,
        rewriteGeneration: getThreadEventRewriteGeneration(thread.id),
        status: thread.status,
        surface: resolveThreadTimelineSurface(db, thread, surfaceOptions)
          .cacheKey,
      }),
      build: (previous) => {
        const {
          cost,
          expiresAt,
          profile,
          response: built,
        } = buildThreadTimelineWithProfile(db, thread, {
          ...surfaceOptions,
          eventBudget: context.eventBudget,
          maxSeq,
          page: request.page,
        });
        slowTimelineBuildLogger.log({ cost, profile, threadId: thread.id });
        const window = reuseUnchangedTimelineWindowParts(built, previous);
        return {
          expiresAt,
          value: { ...window, tag: timelineWindowTag(window) },
        };
      },
    });
  }

  function signalPayload(
    target: ThreadTimelineSubscriptionTarget,
    response: ThreadTimelineResponse,
    baseline: ThreadTimelineResponse | undefined,
  ): Omit<ThreadTimelinePushGroup, "subscriberIndexes"> {
    if (baseline === undefined) {
      return {
        maxSeq: response.maxSeq,
        payload: `{"type":"thread-timeline","target":${JSON.stringify(target)},"afterSequence":null,"timeline":${jsonOf(response)}}`,
        tag: response.tag,
        withDelta: false,
      };
    }
    const timeline = computeThreadTimelineDelta(
      baseline,
      response,
      timelineRowHash,
    );
    return {
      maxSeq: timeline.maxSeq,
      payload: JSON.stringify({
        type: "thread-timeline",
        target,
        afterSequence: null,
        timeline,
      }),
      tag: timeline.tag,
      withDelta: true,
    };
  }

  function pushTarget(
    db: DbConnection,
    thread: Thread,
    pushed: ThreadTimelinePushTarget,
    context: ThreadTimelineWindowContext,
  ): { groups: ThreadTimelinePushGroup[] } {
    const request: ThreadTimelineWindowRequest = {
      deferContent: pushed.target.deferContent,
      includeNestedRows: false,
      page: { kind: "latest", segmentLimit: pushed.segmentLimit },
    };
    const windowKey = latestWindowKey(request, pushed.segmentLimit);
    const response = buildWindow(db, thread, request, context);
    const hasLegacySubscribers = pushed.baselines.some(
      (baseline) => baseline.kind === "legacy",
    );
    const legacyBaseline = hasLegacySubscribers
      ? (lastPushedByWatchId.get(pushed.watchId)?.response ??
        (pushed.legacyPushed
          ? undefined
          : servedWindows.latest(thread.id, windowKey)))
      : undefined;
    if (hasLegacySubscribers) {
      lastPushedByWatchId.set(pushed.watchId, {
        response,
        threadId: thread.id,
      });
    }
    const groups = new Map<string | null, PushGroup>();
    pushed.baselines.forEach((subscriberBaseline, index) => {
      const baseline =
        subscriberBaseline.kind === "tag"
          ? servedWindows.get(thread.id, subscriberBaseline.tag)
          : legacyBaseline;
      if (baseline?.tag === response.tag) {
        return;
      }
      const groupKey = baseline?.tag ?? null;
      const group = groups.get(groupKey) ?? { baseline, subscriberIndexes: [] };
      group.subscriberIndexes.push(index);
      groups.set(groupKey, group);
    });
    if (groups.size === 0) {
      return { groups: [] };
    }
    const built = [...groups.values()].map(
      ({ baseline, subscriberIndexes }) => ({
        ...signalPayload(pushed.target, response, baseline),
        subscriberIndexes,
      }),
    );
    servedWindows.recordPushed(thread.id, windowKey, response);
    return { groups: built };
  }

  function readWindow(
    db: DbConnection,
    { afterTag, context, request, threadId }: ThreadTimelineReadTask,
  ): ThreadTimelineServedWindow {
    const thread = requirePublicThread(db, threadId);
    return withThreadState(thread, context, () => {
      const response = buildWindow(db, thread, request, context);
      const previous =
        afterTag === undefined
          ? undefined
          : servedWindows.get(thread.id, afterTag);
      if (request.page.kind === "latest") {
        servedWindows.recordRead(
          thread.id,
          latestWindowKey(request, request.page.segmentLimit),
          response,
          afterTag,
        );
      }
      return { previous, response };
    });
  }

  return {
    read(db, task) {
      const { previous, response } = readWindow(db, task);
      return previous === undefined
        ? rawJson(jsonOf(response))
        : computeThreadTimelineDelta(previous, response, timelineRowHash);
    },
    readWindow,
    push(db, { context, targets, threadId }) {
      const thread = getThread(db, threadId);
      if (thread === null || thread.deletedAt !== null) {
        return { targets: targets.map(() => ({ groups: [] })) };
      }
      const watched = new Set(targets.map(({ watchId }) => watchId));
      for (const [watchId, pushed] of lastPushedByWatchId) {
        if (pushed.threadId === thread.id && !watched.has(watchId)) {
          lastPushedByWatchId.delete(watchId);
        }
      }
      return withThreadState(thread, context, () => ({
        targets: targets.map((pushed) =>
          pushTarget(db, thread, pushed, context),
        ),
      }));
    },
    release({ tag, threadId }) {
      servedWindows.release(threadId, tag);
    },
    unwatch({ watchId }) {
      lastPushedByWatchId.delete(watchId);
    },
    forgetThread(threadId) {
      servedWindows.invalidateThread(threadId);
      timelineCache.invalidateThread(threadId);
      for (const [watchId, pushed] of lastPushedByWatchId) {
        if (pushed.threadId === threadId) {
          lastPushedByWatchId.delete(watchId);
        }
      }
    },
    historyChanged(db, { rewritten, threadId }) {
      if (rewritten) {
        forgetTimelineGroupingContexts(db, threadId);
      }
      forgetLatestTimelineSelections(db, threadId);
      forgetTimelineProjectionFolds(db, threadId);
      timelineCache.invalidateThread(threadId);
    },
  };
}
