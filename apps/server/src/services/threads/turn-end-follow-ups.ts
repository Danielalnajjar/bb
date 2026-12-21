import {
  getLatestStoredThreadInterruptedDataBetweenSequences,
  getLatestStoredTurnCompletedSequence,
  getStoredTurnStartedSequence,
  getThread,
  hasStoredManualStopInterruptionAfterSequence,
  hasStoredThreadCommandFailureSystemErrorForTurn,
  isStoredTurnContextCompactionOnly,
  isTurnAimedAtByEarlierStop,
  type DbTransaction,
} from "@bb/db";
import {
  systemThreadInterruptedEventDataSchema,
  type ChildThreadOutcome,
  type HeldTurnCompletionStatus,
  type ResolvedThreadExecutionOptions,
  type ThreadEventTurnStatus,
} from "@bb/domain";
import type {
  AppDeps,
  LoggedPendingInteractionWorkSessionDeps,
} from "../../types.js";
import {
  announceChildThreadTurnNotificationWrite,
  buildChildThreadTurnNotificationItem,
  queueChildThreadTurnNotificationBestEffort,
  writeChildThreadTurnNotificationInTransaction,
  type ChildThreadTurnNotificationBatchItem,
  type QueueChildThreadTurnNotificationArgs,
} from "./child-thread-notifications.js";
import type { CoalescedNoticeWrite } from "./coalesced-system-notices.js";
import { NotificationBuffer } from "../lib/notification-buffer.js";
import {
  runThreadLifecycleInTransaction,
  type ThreadLifecycleOutcome,
} from "./lifecycle/run.js";
import { buildExecutionOptions } from "./thread-commands.js";
import { isParentNotifiableChildThread } from "./thread-parent.js";
import {
  continueAfterEnvironmentDirectoryUpdate,
  findEnvironmentDirectoryContinuation,
  type EnvironmentDirectoryContinuation,
} from "./environment-directory-continuation.js";
import {
  runQueuedMessageDispatch,
  type QueuedMessageDispatchWake,
} from "./queued-message-dispatch.js";
import {
  isCommandTimeoutError,
  runtimeErrorLogFields,
} from "../lib/error-log-fields.js";
import { samplePromptSuggestionAtTurnEnd } from "./prompt-suggestions.js";

interface TurnKey {
  threadId: string;
  turnId: string;
}

interface AddParentTurnNotificationFollowUpArgs {
  failedParentNotificationThreadIds: Set<string>;
  followUps: TurnEndFollowUp[] | ParentTurnNotificationFollowUp[];
  thread: NonNullable<ReturnType<typeof getThread>>;
  turnStatus: ThreadEventTurnStatus;
  turnId: string | null;
  interruption?: ChildThreadOutcome["interruption"];
}

export interface ParentTurnNotificationFollowUp {
  kind: "parent-turn-notification";
  childThreadId: string;
  projectId: string;
  parentThreadId: string;
  title: string | null;
  turnStatus: ThreadEventTurnStatus;
  turnId: string | null;
  interruption?: ChildThreadOutcome["interruption"];
}

interface QueuedMessageDispatchFollowUp {
  kind: "queued-message-dispatch";
  wake: Extract<
    QueuedMessageDispatchWake,
    { kind: "thread-ready" } | { kind: "turn-started" }
  >;
}

interface EnvironmentDirectoryContinuationFollowUp {
  kind: "environment-directory-continuation";
  continuation: EnvironmentDirectoryContinuation;
  parentNotification: ParentTurnNotificationFollowUp | null;
  threadId: string;
}

interface PromptSuggestionFollowUp {
  kind: "prompt-suggestion";
  threadId: string;
}

export type TurnEndFollowUp =
  | EnvironmentDirectoryContinuationFollowUp
  | ParentTurnNotificationFollowUp
  | PromptSuggestionFollowUp
  | QueuedMessageDispatchFollowUp;

function wasTurnManuallyStopped(
  deps: Pick<AppDeps, "db">,
  args: TurnKey,
): boolean {
  const turnStartedSequence = getStoredTurnStartedSequence(deps.db, args);
  if (turnStartedSequence === null) return false;
  return hasStoredManualStopInterruptionAfterSequence(deps.db, {
    afterSequence: turnStartedSequence,
    threadId: args.threadId,
  });
}

function getTurnInterruption(
  deps: Pick<AppDeps, "db">,
  args: TurnKey,
): ChildThreadOutcome["interruption"] {
  const turnStartedSequence = getStoredTurnStartedSequence(deps.db, args);
  if (turnStartedSequence === null) {
    return undefined;
  }
  const turnCompletedSequence = getLatestStoredTurnCompletedSequence(
    deps.db,
    args,
  );
  if (turnCompletedSequence === null) return undefined;
  const interruption = getLatestStoredThreadInterruptedDataBetweenSequences(
    deps.db,
    {
      afterSequence: turnStartedSequence,
      beforeSequence: turnCompletedSequence,
      threadId: args.threadId,
    },
  );
  return interruption
    ? systemThreadInterruptedEventDataSchema.parse(JSON.parse(interruption))
    : undefined;
}

export function addParentTurnNotificationFollowUp(
  args: AddParentTurnNotificationFollowUpArgs,
): void {
  if (!isParentNotifiableChildThread(args.thread, args.turnStatus)) {
    return;
  }
  if (args.turnStatus === "failed") {
    if (args.failedParentNotificationThreadIds.has(args.thread.id)) {
      return;
    }
    args.failedParentNotificationThreadIds.add(args.thread.id);
  }
  args.followUps.push({
    kind: "parent-turn-notification",
    childThreadId: args.thread.id,
    projectId: args.thread.projectId,
    parentThreadId: args.thread.parentThreadId,
    title: args.thread.title,
    turnStatus: args.turnStatus,
    turnId: args.turnId,
    ...(args.interruption ? { interruption: args.interruption } : {}),
  });
}

function parentTurnNotificationArgs(
  followUp: ParentTurnNotificationFollowUp,
): QueueChildThreadTurnNotificationArgs {
  return {
    childThread: {
      id: followUp.childThreadId,
      projectId: followUp.projectId,
      title: followUp.title,
    },
    parentThreadId: followUp.parentThreadId,
    turnStatus: followUp.turnStatus,
    turnId: followUp.turnId,
    ...(followUp.interruption ? { interruption: followUp.interruption } : {}),
  };
}

export async function executeTurnEndFollowUpBestEffort(
  deps: LoggedPendingInteractionWorkSessionDeps,
  followUp: TurnEndFollowUp,
): Promise<void> {
  try {
    switch (followUp.kind) {
      case "parent-turn-notification":
        await queueChildThreadTurnNotificationBestEffort(
          deps,
          parentTurnNotificationArgs(followUp),
        );
        return;
      case "queued-message-dispatch":
        await runQueuedMessageDispatch(deps, followUp.wake);
        return;
      case "prompt-suggestion":
        await samplePromptSuggestionAtTurnEnd(deps, followUp.threadId);
        return;
      case "environment-directory-continuation": {
        await runQueuedMessageDispatch(deps, {
          kind: "thread-ready",
          threadId: followUp.threadId,
        });
        let continued = false;
        try {
          continued = await continueAfterEnvironmentDirectoryUpdate(deps, {
            ...followUp.continuation,
            threadId: followUp.threadId,
          });
        } finally {
          if (!continued && followUp.parentNotification) {
            await executeTurnEndFollowUpBestEffort(
              deps,
              followUp.parentNotification,
            );
          }
        }
        return;
      }
    }
  } catch (error) {
    if (isCommandTimeoutError(error)) {
      deps.logger.warn(
        {
          followUp,
          ...runtimeErrorLogFields(deps.config, error),
        },
        "Event follow-up deferred by host timeout",
      );
      return;
    }
    deps.logger.error(
      {
        err: error,
        followUp,
      },
      "Failed to run event follow-up",
    );
  }
}

type TurnEndThread = NonNullable<ReturnType<typeof getThread>>;

export interface TurnEndPlan {
  continuation: EnvironmentDirectoryContinuation | null;
  parentNotifications: ParentTurnNotificationFollowUp[];
}

export function planTurnEnd(
  deps: Pick<AppDeps, "db">,
  args: {
    aimedAtByStop: boolean;
    failedParentNotificationThreadIds: Set<string>;
    status: HeldTurnCompletionStatus;
    thread: TurnEndThread;
    turnId: string;
  },
): TurnEndPlan {
  const { thread, turnId } = args;
  if (args.aimedAtByStop) {
    return { continuation: null, parentNotifications: [] };
  }
  const continuation =
    args.status === "completed" &&
    !wasTurnManuallyStopped(deps, { threadId: thread.id, turnId })
      ? findEnvironmentDirectoryContinuation(deps, {
          threadId: thread.id,
          turnId,
        })
      : null;
  const parentNotifications: ParentTurnNotificationFollowUp[] = [];
  if (isParentNotifiableChildThread(thread, args.status)) {
    const alreadyHandledByCommandFailure =
      args.status === "failed" &&
      hasStoredThreadCommandFailureSystemErrorForTurn(deps.db, {
        threadId: thread.id,
        turnId,
      });
    const interruption =
      args.status === "interrupted"
        ? getTurnInterruption(deps, { threadId: thread.id, turnId })
        : undefined;
    const manuallyStopped =
      interruption?.reason === "manual-stop" ||
      (args.status === "interrupted" &&
        wasTurnManuallyStopped(deps, { threadId: thread.id, turnId }));
    const compactionOnly =
      args.status === "completed" &&
      isStoredTurnContextCompactionOnly(deps.db, {
        threadId: thread.id,
        turnId,
      });
    if (
      !alreadyHandledByCommandFailure &&
      !manuallyStopped &&
      !compactionOnly
    ) {
      addParentTurnNotificationFollowUp({
        failedParentNotificationThreadIds:
          args.failedParentNotificationThreadIds,
        followUps: parentNotifications,
        thread,
        turnStatus: args.status,
        turnId,
        ...(interruption ? { interruption } : {}),
      });
    }
  }
  return { continuation, parentNotifications };
}

export function idleFollowUpForTurnEnd(
  plan: TurnEndPlan,
  args: { status: HeldTurnCompletionStatus; threadId: string },
): TurnEndFollowUp | null {
  if (args.status !== "completed") return null;
  if (plan.continuation !== null) {
    return {
      kind: "environment-directory-continuation",
      continuation: plan.continuation,
      parentNotification: plan.parentNotifications[0] ?? null,
      threadId: args.threadId,
    };
  }
  return {
    kind: "queued-message-dispatch",
    wake: { kind: "thread-ready", threadId: args.threadId },
  };
}

interface CompleteRootTurnArgs {
  aimedAtByStop: boolean;
  failedParentNotificationThreadIds: Set<string>;
  status: HeldTurnCompletionStatus;
  thread: TurnEndThread;
  turnId: string;
}

export interface ParentNoticeWrite {
  parentThreadId: string;
  write: CoalescedNoticeWrite;
}

interface ParentNoticeDraft {
  execution: ResolvedThreadExecutionOptions;
  item: ChildThreadTurnNotificationBatchItem;
}

async function draftParentNotice(
  deps: LoggedPendingInteractionWorkSessionDeps,
  args: CompleteRootTurnArgs,
): Promise<ParentNoticeDraft | null> {
  const { status, thread, turnId } = args;
  if (!isParentNotifiableChildThread(thread, status)) return null;
  const parent = getThread(deps.db, thread.parentThreadId);
  if (
    parent === null ||
    parent.archivedAt !== null ||
    parent.deletedAt !== null
  ) {
    return null;
  }
  try {
    const execution = await buildExecutionOptions(
      deps,
      {},
      { threadId: parent.id },
    );
    const item = buildChildThreadTurnNotificationItem(deps.db, {
      childThread: {
        id: thread.id,
        projectId: thread.projectId,
        title: thread.title,
      },
      parentThreadId: parent.id,
      turnStatus: status,
      turnId,
    });
    return { execution, item };
  } catch {
    return null;
  }
}

function writeParentNoticeInSavepoint(
  deps: LoggedPendingInteractionWorkSessionDeps,
  tx: DbTransaction,
  followUp: ParentTurnNotificationFollowUp,
  draft: ParentNoticeDraft,
): CoalescedNoticeWrite | null {
  try {
    return tx.transaction((savepoint) =>
      writeChildThreadTurnNotificationInTransaction(savepoint, {
        execution: draft.execution,
        item: followUp.interruption
          ? { ...draft.item, interruption: followUp.interruption }
          : draft.item,
        parentThreadId: followUp.parentThreadId,
      }),
    );
  } catch (error) {
    if (!deps.db.$client.inTransaction) throw error;
    deps.logger.error(
      {
        childThreadId: followUp.childThreadId,
        parentThreadId: followUp.parentThreadId,
        turnStatus: followUp.turnStatus,
        err: error,
      },
      "Failed to write parent child turn notification",
    );
    return null;
  }
}

export async function completeRootTurn(
  deps: LoggedPendingInteractionWorkSessionDeps,
  args: CompleteRootTurnArgs,
): Promise<{
  outcome: ThreadLifecycleOutcome;
  followUps: TurnEndFollowUp[];
  parentNoticeWrites: ParentNoticeWrite[];
}> {
  const { status, thread, turnId } = args;
  const draft = await draftParentNotice(deps, args);
  const notifications = new NotificationBuffer();
  const completed = deps.db.transaction(
    (tx) => {
      const outcome = runThreadLifecycleInTransaction(
        { ...deps, db: tx, hub: notifications },
        thread.id,
        { type: "turn.completed", turnId, status },
      );
      const followUps: TurnEndFollowUp[] = [];
      const writes: ParentNoticeWrite[] = [];
      const ended = outcome.effects.find(
        (effect) => effect.kind === "turn-ended",
      );
      if (ended === undefined || ended.kind !== "turn-ended") {
        return { outcome, followUps, writes };
      }
      const plan = planTurnEnd(deps, {
        aimedAtByStop: args.aimedAtByStop,
        failedParentNotificationThreadIds:
          args.failedParentNotificationThreadIds,
        status,
        thread,
        turnId,
      });
      const idle =
        ended.disposition === "applied" && outcome.thread?.status === "idle";
      if (
        plan.continuation === null ||
        !(idle || ended.disposition === "held")
      ) {
        for (const notification of plan.parentNotifications) {
          const write =
            draft === null
              ? null
              : writeParentNoticeInSavepoint(deps, tx, notification, draft);
          if (write === null) {
            followUps.push(notification);
          } else {
            writes.push({ parentThreadId: notification.parentThreadId, write });
          }
        }
      }
      const idleFollowUp = idle
        ? idleFollowUpForTurnEnd(plan, { status, threadId: thread.id })
        : null;
      if (idleFollowUp !== null) {
        followUps.push(idleFollowUp);
      }
      return { outcome, followUps, writes };
    },
    { behavior: "immediate" },
  );
  notifications.flushInto(deps.hub);
  return {
    outcome: completed.outcome,
    followUps: completed.followUps,
    parentNoticeWrites: completed.writes,
  };
}

export function announceParentNoticeWrites(
  deps: LoggedPendingInteractionWorkSessionDeps,
  writes: readonly ParentNoticeWrite[],
): void {
  for (const { parentThreadId, write } of writes) {
    announceChildThreadTurnNotificationWrite(deps, parentThreadId, write);
  }
}

export async function runReleasedTurnFollowUps(
  deps: LoggedPendingInteractionWorkSessionDeps,
  args: {
    status: HeldTurnCompletionStatus;
    threadId: string;
    turnId: string;
  },
): Promise<void> {
  const thread = getThread(deps.db, args.threadId);
  if (thread === null) return;
  const plan = planTurnEnd(deps, {
    aimedAtByStop: isTurnAimedAtByEarlierStop(deps.db, {
      threadId: args.threadId,
      turnId: args.turnId,
    }),
    failedParentNotificationThreadIds: new Set(),
    status: args.status,
    thread,
    turnId: args.turnId,
  });
  const followUp = idleFollowUpForTurnEnd(plan, args);
  if (followUp !== null) {
    await executeTurnEndFollowUpBestEffort(deps, followUp);
  }
  if (args.status === "completed") {
    await executeTurnEndFollowUpBestEffort(deps, {
      kind: "prompt-suggestion",
      threadId: args.threadId,
    });
  }
}
