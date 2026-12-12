import {
  saveQueuedAutomationScope,
  type AutomationScope,
} from "./provider-admission.js";
import {
  moveQueuedThreadMessageToFrontInTransaction,
  clearQueuedThreadMessageWaitingOn,
  createQueuedThreadMessageInTransaction,
  getThread,
  requeueClaimedQueuedThreadMessages,
  type ClaimedQueuedThreadMessageRow,
  type DbConnection,
  type DbNotifier,
  type DbQueryConnection,
  type QueuedThreadMessageRow,
} from "@bb/db";
import type {
  PromptInput,
  QueuedMessageDeliveryMode,
  QueuedMessagePayload,
  QueuedMessageSystemNotice,
  QueuedMessageWaitingOn,
  ResolvedThreadExecutionOptions,
  StartedOnBehalfOf,
  Thread,
  ThreadCreateOrigin,
  ThreadQueuedMessage,
} from "@bb/domain";
import { ApiError } from "../../errors.js";
import {
  emitPluginMessageDispatched,
  emitPluginMessageQueued,
} from "../plugins/plugin-thread-events.js";
import { toThreadQueuedMessage } from "./thread-queued-messages.js";
import { assertThreadHostAcceptsWork } from "./thread-host-admission.js";
import {
  ensureDispatchProvider,
  ensureThreadQueueIsWritable,
  type SendThreadMessageTransactionPreflight,
} from "./thread-send.js";

type QueueWaitDeps = { db: DbQueryConnection; hub: DbNotifier };

export const QUEUED_MESSAGE_CLAIM_LOST_CODE = "queued_message_claim_lost";
export const QUEUED_MESSAGE_AUTO_SEND_PAUSED_CODE =
  "queued_message_auto_send_paused";

export function createQueuedMessageClaimLostError(): ApiError {
  return new ApiError(
    409,
    QUEUED_MESSAGE_CLAIM_LOST_CODE,
    "Queued message claim expired before it could be sent",
  );
}

export function createQueuedMessageAutoSendPausedError(): ApiError {
  return new ApiError(
    409,
    QUEUED_MESSAGE_AUTO_SEND_PAUSED_CODE,
    "Queued message auto-send was paused by a manual stop",
  );
}

export interface SettleQueueRowArgs {
  rows: readonly QueuedThreadMessageRow[];
}

export interface QueuedDispatchMessage {
  scope?: AutomationScope;
  beforePersistInTransaction?: SendThreadMessageTransactionPreflight;
  input: PromptInput[];
  execution: ResolvedThreadExecutionOptions;
  senderThreadId: string | null;
  origin: ThreadCreateOrigin | null;
  originPluginId: string | null;
  senderUserId: string | null;
  requestedBy: StartedOnBehalfOf | null;
  payload: QueuedMessagePayload;
  systemNotice: QueuedMessageSystemNotice | null;
  deliveryMode: QueuedMessageDeliveryMode;
  executionInputSources: QueuedThreadMessageRow["executionInputSources"];
  compactFirst: boolean;
}

export interface RecordQueuedMessageWaitArgs {
  thread: Thread;
  message: QueuedDispatchMessage;
  placement: "back" | "front";
  waitingOn: QueuedMessageWaitingOn;
  sendAt: number | null;
  recheckAt: number | null;
  claimed: readonly ClaimedQueuedThreadMessageRow[] | null;
  preserveSchedule: boolean;
}

export function recordQueuedMessageWait(
  deps: QueueWaitDeps,
  args: RecordQueuedMessageWaitArgs,
): ThreadQueuedMessage | null {
  const claimed = args.claimed ?? [];
  const leadClaim = claimed[0];
  let rows: QueuedThreadMessageRow[];

  if (leadClaim === undefined) {
    const queued = deps.db.transaction(
      (tx) => {
        const currentThread = getThread(tx, args.thread.id);
        if (!currentThread) {
          throw new ApiError(404, "thread_not_found", "Thread not found");
        }
        ensureDispatchProvider(args.thread, currentThread);
        ensureThreadQueueIsWritable(currentThread);
        args.message.beforePersistInTransaction?.({ tx });
        assertThreadHostAcceptsWork(tx, args.thread);
        const created = createQueuedThreadMessageInTransaction(tx, {
          threadId: args.thread.id,
          content: args.message.input,
          senderThreadId: args.message.senderThreadId,
          senderUserId: args.message.senderUserId,
          origin: args.message.origin,
          originPluginId: args.message.originPluginId,
          requestedBy: args.message.requestedBy,
          model: args.message.execution.model,
          reasoningLevel: args.message.execution.reasoningLevel,
          permissionMode: args.message.execution.permissionMode,
          serviceTier: args.message.execution.serviceTier,
          waitingOn: args.waitingOn,
          sendAt: args.sendAt,
          ...(args.recheckAt === null ? {} : { recheckAt: args.recheckAt }),
          payload: args.message.payload,
          systemNotice: args.message.systemNotice,
          deliveryMode: args.message.deliveryMode,
          executionInputSources: args.message.executionInputSources,
          compactFirst: args.message.compactFirst,
        });
        if (args.message.scope?.work)
          saveQueuedAutomationScope(
            tx,
            args.thread.id,
            [created.id],
            args.message.scope.work,
          );
        return args.placement === "front"
          ? moveQueuedThreadMessageToFrontInTransaction(tx, created)
          : created;
      },
      { behavior: "immediate" },
    );
    rows = [queued];
  } else {
    rows = requeueClaimedQueuedThreadMessages(deps.db, deps.hub, {
      claims: claimed.map((claim) => ({
        id: claim.id,
        claimToken: claim.claimToken,
      })),
      threadId: args.thread.id,
      waitingOn: args.waitingOn,
      preserveSchedule: args.preserveSchedule,
      recheckAt: args.recheckAt,
      compactFirstDone: !args.message.compactFirst,
    });
  }

  const entries = rows.map(toThreadQueuedMessage);
  const entry = entries[0];
  if (entry === undefined) {
    return null;
  }
  for (const queued of entries) emitPluginMessageQueued(queued);
  deps.hub.notifyThread(args.thread.id, ["queue-changed"]);
  return entry;
}

export function settleQueueRowDispatched(args: SettleQueueRowArgs): void {
  for (const row of args.rows) {
    emitPluginMessageDispatched(toThreadQueuedMessage(row));
  }
}

export function clearQueuedMessageWait(
  deps: { db: DbConnection; hub: DbNotifier },
  args: { queuedMessageId: string; threadId: string },
): QueuedThreadMessageRow | null {
  return clearQueuedThreadMessageWaitingOn(deps.db, deps.hub, {
    id: args.queuedMessageId,
    threadId: args.threadId,
  });
}
