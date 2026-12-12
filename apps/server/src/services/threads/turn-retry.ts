import {
  getFirstUnclaimedQueuedRetry,
  getLastStoredTurnRequestEvent,
  getThreadFailureKind,
  hasQueuedRetryOfTurnRequest,
  updateQueuedThreadMessage,
  type QueuedThreadMessageRow,
} from "@bb/db";
import { permissionModeSchema } from "@bb/domain";
import type {
  ClientTurnRequestId,
  PermissionMode,
  PromptInput,
  Thread,
} from "@bb/domain";
import type {
  RetryTurnRequest,
  RetryTurnResponse,
  SendMessageRequest,
  ThreadFailedTurn,
} from "@bb/server-contract";
import { ApiError } from "../../errors.js";
import type { LoggedPendingInteractionWorkSessionDeps } from "../../types.js";
import { emitPluginMessageQueued } from "../plugins/plugin-thread-events.js";
import { isProviderSwitchHistory } from "./provider-switch-history.js";
import { attemptDispatch } from "./dispatch-attempt.js";
import { toThreadQueuedMessage } from "./thread-queued-messages.js";
import {
  loadFailedTurn,
  retryChain,
  wasFailedTurnInputAccepted,
  type FailedTurnRecord,
} from "./turn-failed.js";

type TurnRetryDeps = LoggedPendingInteractionWorkSessionDeps;

function hasQueuedRetryFor(
  deps: Pick<TurnRetryDeps, "db">,
  args: { threadId: string; originalRequestId: string },
): boolean {
  return hasQueuedRetryOfTurnRequest(deps.db, {
    threadId: args.threadId,
    retryOfTurnRequestId: args.originalRequestId,
  });
}

type FailedTurnLookup =
  | { kind: "found"; failed: FailedTurnRecord }
  | { kind: "none"; message: string };

function findFailedTurn(
  deps: Pick<TurnRetryDeps, "db">,
  thread: Thread,
): FailedTurnLookup {
  if (thread.status !== "error") {
    return {
      kind: "none",
      message: `Thread ${thread.id} has no failed turn to retry: it is ${thread.status}.`,
    };
  }
  if (thread.archivedAt !== null || thread.deletedAt !== null) {
    return {
      kind: "none",
      message: `Thread ${thread.id} is archived or deleted, so there is nothing to retry.`,
    };
  }
  if (getThreadFailureKind(deps.db, thread.id) === "provisioning") {
    return {
      kind: "none",
      message: `Thread ${thread.id} failed while setting up its environment, not in a turn, so there is no turn to retry.`,
    };
  }
  const failed = loadFailedTurn(deps.db, thread.id);
  if (failed === null) {
    return {
      kind: "none",
      message: `Thread ${thread.id} failed before it dispatched a turn, so there is nothing to retry.`,
    };
  }
  return { kind: "found", failed };
}

export function loadThreadFailedTurn(
  deps: Pick<TurnRetryDeps, "db">,
  thread: Thread,
): ThreadFailedTurn | null {
  const found = findFailedTurn(deps, thread);
  if (found.kind === "none") {
    return null;
  }
  const { failed } = found;
  return {
    turnRequestId: failed.request.requestId,
    inputAccepted: wasFailedTurnInputAccepted(deps.db, {
      threadId: thread.id,
      failed,
    }),
    retryQueued: hasQueuedRetryFor(deps, {
      threadId: thread.id,
      originalRequestId: retryChain(failed.request).originalRequestId,
    }),
  };
}

function requireFailedTurn(
  deps: Pick<TurnRetryDeps, "db">,
  args: { thread: Thread; turnRequestId: ClientTurnRequestId | null },
) {
  const { thread } = args;
  const found = findFailedTurn(deps, thread);
  if (found.kind === "none") {
    throw new ApiError(409, "no_failed_turn", found.message);
  }
  const { failed } = found;
  if (
    args.turnRequestId !== null &&
    args.turnRequestId !== failed.request.requestId
  ) {
    throw new ApiError(
      409,
      "no_failed_turn",
      `Turn ${args.turnRequestId} is not the failed turn on thread ${thread.id}; its most recent turn is ${failed.request.requestId}.`,
    );
  }
  return failed;
}

export interface RetryFailedTurnArgs {
  thread: Thread;
  request: RetryTurnRequest;
}

const CONTINUE_ACCEPTED_TURN_TEXT = "Please continue.";

function retryInput(
  deps: Pick<TurnRetryDeps, "db">,
  args: { continuation: string; threadId: string; failed: FailedTurnRecord },
): { input: PromptInput[]; inputGroups?: PromptInput[][] } {
  if (wasFailedTurnInputAccepted(deps.db, args)) {
    return {
      input: [
        {
          type: "text",
          text: args.continuation,
          mentions: [],
          visibility: "agent-only",
        },
      ],
    };
  }
  const agentOnly = (block: PromptInput): PromptInput => ({
    ...block,
    visibility: "agent-only",
  });
  const { input, inputGroups: groups } = args.failed.request;
  const offset = isProviderSwitchHistory(input[0]) ? 1 : 0;
  return {
    input: input.slice(offset).map(agentOnly),
    ...(groups === undefined
      ? {}
      : {
          inputGroups: groups.map((group, index) =>
            group.slice(index === 0 ? offset : 0).map(agentOnly),
          ),
        }),
  };
}

function retryExecution(failed: FailedTurnRecord): {
  model: string;
  reasoningLevel: SendMessageRequest["reasoningLevel"];
  serviceTier: SendMessageRequest["serviceTier"];
  permissionMode?: PermissionMode;
} {
  const { execution } = failed.request;
  const permissionMode = permissionModeSchema.safeParse(
    execution.permissionMode,
  ).data;
  return {
    model: execution.model,
    reasoningLevel: execution.reasoningLevel,
    serviceTier: execution.serviceTier,
    ...(permissionMode === undefined ? {} : { permissionMode }),
  };
}

function moveWaitingRetry(
  deps: Pick<TurnRetryDeps, "db" | "hub">,
  args: { waiting: QueuedThreadMessageRow; sendAt: number },
): QueuedThreadMessageRow | null {
  const { waiting, sendAt } = args;
  if (waiting.state !== "scheduled" || waiting.sendAt === sendAt) {
    return waiting;
  }
  const result = updateQueuedThreadMessage(deps.db, deps.hub, {
    content: null,
    execution: null,
    reschedule: { sendAt },
    expectedUpdatedAt: waiting.updatedAt,
    id: waiting.id,
    threadId: waiting.threadId,
  });
  if (result.kind !== "updated") {
    return null;
  }
  emitPluginMessageQueued(toThreadQueuedMessage(result.queuedMessage));
  return result.queuedMessage;
}

function joinWaitingRetry(
  deps: TurnRetryDeps,
  args: { thread: Thread; sendAt: number },
): RetryTurnResponse | null {
  const waiting = getFirstUnclaimedQueuedRetry(deps.db, args.thread.id);
  if (waiting === null) {
    return null;
  }
  const moved = moveWaitingRetry(deps, { waiting, sendAt: args.sendAt });
  if (moved === null) {
    return null;
  }
  const entry = toThreadQueuedMessage(moved);
  if (entry.payload.kind !== "retry") {
    return null;
  }
  return {
    ok: true,
    delivery: "queued",
    turnRequestId: entry.payload.retryOfTurnRequestId,
    attempt: entry.payload.attempt,
    queuedMessageId: entry.id,
    waitingOn: entry.waitingOn ?? { kind: "thread-busy" },
    sendAt: entry.sendAt,
  };
}

const retriesInFlight = new Set<string>();

export async function retryFailedTurn(
  deps: TurnRetryDeps,
  args: RetryFailedTurnArgs,
): Promise<RetryTurnResponse> {
  const failed = requireFailedTurn(deps, {
    thread: args.thread,
    turnRequestId: args.request.turnRequestId,
  });
  return dispatchRetry(deps, {
    ...args,
    continuation: CONTINUE_ACCEPTED_TURN_TEXT,
    failed,
  });
}

export async function retryTurnAfterRestart(
  deps: TurnRetryDeps,
  args: RetryFailedTurnArgs & { continuation: string },
): Promise<RetryTurnResponse> {
  if (args.thread.status === "idle") {
    const latest = loadFailedTurn(deps.db, args.thread.id);
    if (latest === null) {
      throw new ApiError(
        409,
        "no_failed_turn",
        `Thread ${args.thread.id} has no turn to resume.`,
      );
    }
    return dispatchRetry(deps, { ...args, failed: latest });
  }
  return dispatchRetry(deps, {
    ...args,
    failed: requireFailedTurn(deps, {
      thread: args.thread,
      turnRequestId: args.request.turnRequestId,
    }),
  });
}

async function dispatchRetry(
  deps: TurnRetryDeps,
  args: RetryFailedTurnArgs & {
    continuation: string;
    failed: FailedTurnRecord;
  },
): Promise<RetryTurnResponse> {
  const { continuation, failed, request, thread } = args;
  const chain = retryChain(failed.request);
  const originalRequestId = chain.originalRequestId;
  const inFlightKey = `${thread.id}:${originalRequestId}`;
  if (
    retriesInFlight.has(inFlightKey) ||
    hasQueuedRetryFor(deps, { threadId: thread.id, originalRequestId })
  ) {
    throw new ApiError(
      409,
      "retry_already_queued",
      `Turn ${originalRequestId} already has a retry waiting on thread ${thread.id}.`,
    );
  }
  if (
    request.sendAt !== null &&
    wasFailedTurnInputAccepted(deps.db, { threadId: thread.id, failed })
  ) {
    const joined = joinWaitingRetry(deps, {
      thread,
      sendAt: request.sendAt,
    });
    if (joined !== null) {
      return joined;
    }
  }
  retriesInFlight.add(inFlightKey);
  try {
    const attempt = chain.attemptNumber + 1;
    const outcome = await attemptDispatch(deps, {
      thread,
      payload: {
        mode: "queue-if-active",
        ...retryInput(deps, { continuation, threadId: thread.id, failed }),
        ...retryExecution(failed),
        ...(request.sendAt === null ? {} : { sendAt: request.sendAt }),
      },
      source: {
        kind: "inline",
        beforePersistInTransaction: ({ tx }) => {
          const latest = getLastStoredTurnRequestEvent(tx, thread.id);
          if (latest?.sequence !== failed.requestSequence) {
            throw new ApiError(
              409,
              "no_failed_turn",
              `Turn ${failed.request.requestId} is no longer current on thread ${thread.id}.`,
            );
          }
        },
      },
      queuePayload: {
        kind: "retry",
        retryOfTurnRequestId: originalRequestId,
        attempt,
        reason: request.reason,
      },
      pluginSubmission: null,
      systemNotice: null,
      retryOf: { requestId: originalRequestId, attempt },
      origin: null,
      originPluginId: null,
      senderUserId: failed.request.senderUserId ?? null,
      startedOnBehalfOf: null,
      trigger: "user",
    });
    if (outcome.kind === "dispatched") {
      return {
        ok: true,
        delivery: "sent",
        turnRequestId: originalRequestId,
        attempt,
      };
    }
    return {
      ok: true,
      delivery: "queued",
      turnRequestId: originalRequestId,
      attempt,
      queuedMessageId: outcome.entry.id,
      waitingOn: outcome.entry.waitingOn ?? { kind: "thread-busy" },
      sendAt: outcome.entry.sendAt,
    };
  } finally {
    retriesInFlight.delete(inFlightKey);
  }
}
