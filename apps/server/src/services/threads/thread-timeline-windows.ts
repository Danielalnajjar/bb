import { performance } from "node:perf_hooks";
import {
  DbReadPoolUnavailableError,
  getThread,
  readThreadEventRewriteGenerations,
} from "@bb/db";
import {
  DEFAULT_COMPLETED_TURN_DISPLAY,
  type AppSettings,
  type CompletedTurnDisplay,
  type Thread,
  type ThreadTimelineSubscriptionTarget,
} from "@bb/domain";
import type { AppDeps } from "../../types.js";
import { observeTimelinePushTrace } from "../system/turn-trace.js";
import { resolveThreadHeadStateOptions } from "./thread-head-state.js";
import { runThreadRead } from "./thread-reads.js";
import type {
  ThreadTimelinePushResult,
  ThreadTimelinePushTarget,
  ThreadTimelinePushTask,
  ThreadTimelineReadTask,
  ThreadTimelineUnwatchTask,
  ThreadTimelineWindowContext,
  ThreadTimelineWindowRequest,
} from "./thread-timeline-window-state.js";
import {
  THREAD_TIMELINE_DEFAULT_SEGMENT_LIMIT,
  THREAD_TIMELINE_SEGMENT_LIMIT_MAX,
} from "./timeline.js";
import type { ThreadTimelineSubscriber } from "../../ws/hub.js";

type ThreadTimelineWindowDeps = Pick<
  AppDeps,
  "config" | "db" | "hub" | "logger" | "providerRegistry" | "readPool"
>;

const MAX_PUSH_PAUSE_MS = 1_000;
// A push its worker lost is retried after 1, 2, 4, 8 and 16 s, then dropped
// until the thread's next change.
const MAX_PUSH_RETRIES = 5;

interface ThreadPushSchedule {
  /** Pushes in a row that their worker lost. */
  failures: number;
  inFlight: boolean;
  nextAllowedAt: number;
  rerun: boolean;
  timer: ReturnType<typeof setTimeout> | null;
}

interface ResolvedPushTarget extends Omit<
  ThreadTimelinePushTarget,
  "legacyPushed"
> {
  subscribers: ThreadTimelineSubscriber[];
}

export interface ThreadTimelineWindows {
  read(
    thread: Thread,
    request: ThreadTimelineWindowRequest,
    afterTag: string | undefined,
    signal?: AbortSignal,
  ): Promise<string>;
}

export function resolveThreadProviderDisplayName(
  deps: Pick<AppDeps, "providerRegistry">,
  providerId: string,
): string | undefined {
  return deps.providerRegistry.get(providerId)?.info.displayName;
}

export function resolveThreadDefaultCompletedTurnDisplay(
  deps: Pick<AppDeps, "providerRegistry">,
  providerId: string,
): CompletedTurnDisplay {
  return (
    deps.providerRegistry.get(providerId)?.info.completedTurnDisplay ??
    DEFAULT_COMPLETED_TURN_DISPLAY
  );
}

export function resolveThreadCompletedTurnDisplay(
  deps: Pick<AppDeps, "providerRegistry">,
  settings: AppSettings,
  providerId: string,
): CompletedTurnDisplay {
  return (
    settings.providerCompletedTurnDisplay[providerId] ??
    resolveThreadDefaultCompletedTurnDisplay(deps, providerId)
  );
}

export function resolveThreadTimelineWindowContext(
  deps: Omit<ThreadTimelineWindowDeps, "readPool">,
  thread: Thread,
): ThreadTimelineWindowContext {
  return {
    defaultCompletedTurnDisplay: resolveThreadDefaultCompletedTurnDisplay(
      deps,
      thread.providerId,
    ),
    eventBudget: deps.config.featureFlags.timelineWindowEventBudget,
    generations: readThreadEventRewriteGenerations(thread.id),
    headState: resolveThreadHeadStateOptions(deps, thread.providerId),
    providerDisplayName: resolveThreadProviderDisplayName(
      deps,
      thread.providerId,
    ),
    subscriberTags: [...deps.hub.listThreadTimelineTags(thread.id)],
  };
}

export function createThreadTimelineWindows(
  deps: ThreadTimelineWindowDeps,
): ThreadTimelineWindows {
  const pushSchedulesByThreadId = new Map<string, ThreadPushSchedule>();
  const watchIds = new WeakMap<ThreadTimelineSubscriptionTarget, string>();
  const legacyPushedWatchIds = new Set<string>();
  let nextWatchId = 0;

  function watchIdOf(target: ThreadTimelineSubscriptionTarget): string {
    const known = watchIds.get(target);
    if (known !== undefined) {
      return known;
    }
    nextWatchId += 1;
    const watchId = String(nextWatchId);
    watchIds.set(target, watchId);
    return watchId;
  }

  function isThreadWatched(threadId: string): boolean {
    return deps.hub
      .listWatchedTargets("thread-timeline")
      .some((target) => target.threadId === threadId);
  }

  function resolvePushTargets(threadId: string): ResolvedPushTarget[] {
    return deps.hub
      .listWatchedTargets("thread-timeline")
      .filter((target) => target.threadId === threadId)
      .flatMap((target) => {
        const segmentLimit =
          target.segmentLimit ?? THREAD_TIMELINE_DEFAULT_SEGMENT_LIMIT;
        if (segmentLimit > THREAD_TIMELINE_SEGMENT_LIMIT_MAX) {
          return [];
        }
        const subscribers = deps.hub
          .listThreadTimelineSubscribers(target)
          .filter(({ baseline }) => baseline.kind !== "pending");
        return subscribers.length === 0
          ? []
          : [
              {
                baselines: subscribers.map(({ baseline }) => baseline),
                segmentLimit,
                subscribers,
                target,
                watchId: watchIdOf(target),
              },
            ];
      });
  }

  async function pushThread(
    threadId: string,
    schedule: ThreadPushSchedule,
  ): Promise<void> {
    const targets = resolvePushTargets(threadId);
    if (targets.length === 0) {
      return;
    }
    const thread = getThread(deps.db, threadId);
    if (thread === null || thread.deletedAt !== null) {
      return;
    }
    const startedAt = performance.now();
    const task: ThreadTimelinePushTask = {
      context: resolveThreadTimelineWindowContext(deps, thread),
      targets: targets.map(({ baselines, segmentLimit, target, watchId }) => ({
        baselines,
        legacyPushed: legacyPushedWatchIds.has(watchId),
        segmentLimit,
        target,
        watchId,
      })),
      threadId,
    };
    for (const { baselines, watchId } of targets) {
      if (baselines.some((baseline) => baseline.kind === "legacy")) {
        legacyPushedWatchIds.add(watchId);
      }
    }
    const result: ThreadTimelinePushResult = JSON.parse(
      await deps.readPool.run("timeline.push", task, { affinityKey: threadId }),
    );
    if (pushSchedulesByThreadId.get(threadId) !== schedule) {
      return;
    }
    const builtAt = performance.now();
    result.targets.forEach(({ groups }, targetIndex) => {
      const pushed = targets[targetIndex];
      if (pushed === undefined) {
        return;
      }
      for (const group of groups) {
        const bytes = deps.hub.sendSerializedThreadTimelineSignal(
          group.subscriberIndexes.flatMap((index) => {
            const subscriber = pushed.subscribers[index];
            return subscriber === undefined ? [] : [subscriber];
          }),
          { payload: group.payload, tag: group.tag, target: pushed.target },
        );
        resetUndeliveredLegacyBaseline(pushed, group.subscriberIndexes);
        observeTimelinePushTrace(deps, {
          builtAt,
          bytes,
          maxSeq: group.maxSeq,
          sentAt: performance.now(),
          startedAt,
          threadId,
          withDelta: group.withDelta,
        });
      }
    });
  }

  function resetUndeliveredLegacyBaseline(
    pushed: ResolvedPushTarget,
    subscriberIndexes: readonly number[],
  ): void {
    const legacy = new Set(
      deps.hub
        .listThreadTimelineSubscribers(pushed.target)
        .flatMap(({ baseline, socket }) =>
          baseline.kind === "legacy" ? [socket] : [],
        ),
    );
    const skipped = subscriberIndexes.some((index) => {
      const subscriber = pushed.subscribers[index];
      return (
        subscriber?.baseline.kind === "legacy" &&
        !legacy.has(subscriber.socket)
      );
    });
    if (skipped) {
      deps.readPool.post(
        "timeline.unwatch",
        { watchId: pushed.watchId } satisfies ThreadTimelineUnwatchTask,
        { affinityKey: pushed.target.threadId },
      );
    }
  }

  async function runScheduledPush(
    threadId: string,
    schedule: ThreadPushSchedule,
  ): Promise<void> {
    schedule.timer = null;
    schedule.inFlight = true;
    const startedAt = performance.now();
    let lost = false;
    try {
      await pushThread(threadId, schedule);
      schedule.failures = 0;
    } catch (error) {
      lost =
        error instanceof DbReadPoolUnavailableError &&
        error.reason !== "closed";
      deps.logger.warn(
        {
          threadId,
          error: error instanceof Error ? error.message : String(error),
        },
        "Failed to push thread timeline",
      );
    }
    const finishedAt = performance.now();
    schedule.inFlight = false;
    let pauseMs = Math.min(MAX_PUSH_PAUSE_MS, finishedAt - startedAt);
    if (lost) {
      schedule.failures += 1;
      pauseMs = MAX_PUSH_PAUSE_MS * 2 ** Math.min(schedule.failures - 1, 4);
      schedule.rerun ||= schedule.failures <= MAX_PUSH_RETRIES;
    }
    schedule.nextAllowedAt = finishedAt + pauseMs;
    if (schedule.rerun && pushSchedulesByThreadId.get(threadId) === schedule) {
      schedule.rerun = false;
      armPush(threadId, schedule);
      return;
    }
    dropIdlePushSchedule(threadId);
  }

  function schedulePush(threadId: string): void {
    const schedule = pushSchedulesByThreadId.get(threadId) ?? {
      failures: 0,
      inFlight: false,
      nextAllowedAt: 0,
      rerun: false,
      timer: null,
    };
    pushSchedulesByThreadId.set(threadId, schedule);
    schedule.failures = 0;
    armPush(threadId, schedule);
  }

  function armPush(threadId: string, schedule: ThreadPushSchedule): void {
    if (schedule.inFlight) {
      schedule.rerun = true;
      return;
    }
    if (schedule.timer !== null) {
      return;
    }
    schedule.timer = setTimeout(
      () => void runScheduledPush(threadId, schedule),
      Math.max(0, schedule.nextAllowedAt - performance.now()),
    );
  }

  function dropPushSchedule(threadId: string): void {
    const schedule = pushSchedulesByThreadId.get(threadId);
    if (schedule?.timer) {
      clearTimeout(schedule.timer);
    }
    pushSchedulesByThreadId.delete(threadId);
  }

  function dropIdlePushSchedule(threadId: string): void {
    const schedule = pushSchedulesByThreadId.get(threadId);
    if (
      schedule !== undefined &&
      schedule.timer === null &&
      !schedule.inFlight &&
      !isThreadWatched(threadId)
    ) {
      pushSchedulesByThreadId.delete(threadId);
    }
  }

  deps.hub.onWatchedTargets(["thread-timeline"], ({ stopped }) => {
    for (const target of stopped) {
      dropIdlePushSchedule(target.threadId);
      const watchId = watchIds.get(target);
      if (watchId === undefined) {
        continue;
      }
      watchIds.delete(target);
      legacyPushedWatchIds.delete(watchId);
      deps.readPool.post(
        "timeline.unwatch",
        { watchId } satisfies ThreadTimelineUnwatchTask,
        { affinityKey: target.threadId },
      );
    }
  });

  deps.hub.onThreadTimelineTag((target, tag) => {
    deps.readPool.post(
      "timeline.release",
      { tag, threadId: target.threadId },
      { affinityKey: target.threadId },
    );
    schedulePush(target.threadId);
  });

  deps.hub.onChangedMessage((message) => {
    if (message.entity !== "thread") {
      return;
    }
    if (message.changes.includes("thread-deleted")) {
      deps.readPool.post(
        "timeline.forget-thread",
        { threadId: message.id },
        { affinityKey: message.id },
      );
      dropPushSchedule(message.id);
      return;
    }
    if (
      message.changes.includes("events-appended") &&
      isThreadWatched(message.id)
    ) {
      schedulePush(message.id);
    }
    const rewritten = message.changes.includes("history-rewritten");
    if (!rewritten && !message.changes.includes("history-compacted")) {
      return;
    }
    deps.readPool.post(
      "timeline.history-changed",
      { rewritten, threadId: message.id },
      { affinityKey: message.id },
    );
  });

  return {
    read(thread, request, afterTag, signal) {
      const task: ThreadTimelineReadTask = {
        afterTag,
        context: resolveThreadTimelineWindowContext(deps, thread),
        request,
        threadId: thread.id,
      };
      return runThreadRead(deps, "timeline.read", task, {
        affinityKey: thread.id,
        signal,
      });
    },
  };
}
