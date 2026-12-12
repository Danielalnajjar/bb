import {
  requestQueuedMachineReadiness,
  requestQueuedMessageDispatch,
} from "./queued-message-dispatch.js";
import {
  cancelPreparingMachinePause,
  isMachineWaitingForExecution,
} from "../machines/lifecycle.js";
import {
  deleteClaimedQueuedThreadMessageBatchInTransaction,
  getEnvironment,
  getAppSettings,
  hasLiveQueuedRetry,
  isAppUpdateSendHoldSet,
  type EnvironmentRow,
  getThread,
  isThreadQueueAutoSendPaused,
  listRunningThreads,
  type ClaimedQueuedThreadMessageRow,
  type RunningThreadRow,
  FORK_HISTORY_COPY_MARK,
} from "@bb/db";
import {
  createStandaloneBuiltinCompactCommandInput,
  promptInputSchema,
  type PromptInput,
  type QueuedMessagePayload,
  type QueuedMessageDeliveryMode,
  type QueuedMessageSystemNotice,
  type QueuedMessageWaitingOn,
  type ResolvedThreadExecutionOptions,
  startedOnBehalfOfSchema,
  type StartedOnBehalfOf,
  type Thread,
  type ThreadCreateOrigin,
  type ThreadQueuedMessage,
} from "@bb/domain";
import type { SendMessageRequest } from "@bb/server-contract";
import type {
  MessageDispatchHookContext,
  PluginDispatchEnvironmentIntent,
} from "@get-bb/plugin-sdk";
import {
  providerHold,
  PROVIDER_RECHECK_MS,
  type AutomationScope,
  type AutomationWork,
} from "./provider-admission.js";
import { requiresProviderAdmission } from "@bb/host-daemon-contract";
import { z } from "zod";
import { ApiError } from "../../errors.js";
import type { LoggedPendingInteractionWorkSessionDeps } from "../../types.js";
import { requirePublicProject } from "../lib/entity-lookup.js";
import {
  goneThreadEnvironmentDetails,
  throwThreadNotWritable,
} from "../lib/lifecycle-api-errors.js";
import { resolvePromptAttachmentReferences } from "../projects/attachments.js";
import {
  dispatchEnvironmentAndHost,
  dispatchExecutionSources,
  dispatchWaitReasonForPass,
  hasMessageDispatchHooks,
  noteDispatchRequeued,
  runMessageDispatchHookPass,
  type DispatchAttemptKind,
} from "./dispatch-hooks.js";
import {
  createQueuedMessageAutoSendPausedError,
  createQueuedMessageClaimLostError,
  recordQueuedMessageWait,
  settleQueueRowDispatched,
  type QueuedDispatchMessage,
} from "./queue-waits.js";
import { runThreadLifecycleInTransaction } from "./lifecycle/run.js";
import {
  isServerPlacedProvider,
  isServerPlacedProviderSteerable,
  sendServerPlacedThreadMessage,
} from "./server-placed-thread.js";
import { buildExecutionOptions } from "./thread-commands.js";
import {
  getActiveTurnId,
  isActiveTurnMainRunIdle,
  isManualCompactionActive,
} from "./thread-events.js";
import { requireThreadCommandEnvironment } from "./thread-command-environment.js";
import { assertThreadHostAcceptsWork } from "./thread-host-admission.js";
import {
  requestThreadProvision,
  scheduleThreadProvisioningAdvance,
} from "./thread-provisioning.js";
import {
  threadForkDescriptorSchema,
  threadProvisionEnvironmentIntentSchema,
} from "./thread-startup-store.js";
import {
  readThreadProvisionContext,
  readThreadStartupContextOfKind,
} from "./thread-startup-store.js";
import {
  buildThreadStatusChangeMetadata,
  toLazyThreadResponseFromThread,
} from "./thread-runtime-display.js";
import { toThreadQueuedMessage } from "./thread-queued-messages.js";
import { isPreStartThreadStatus } from "./thread-status.js";
import { queueInputForStartingTurn } from "./thread-turn-starting.js";
import {
  ensureThreadIsWritable,
  formatAgentThreadInput,
  resolveMessageSenderThreadId,
  sendThreadMessage,
  type SendThreadMessageTransactionPreflight,
  type ThreadHistoryReplacement,
} from "./thread-send.js";
import {
  resolveDispatchAuthor,
  type DispatchAuthor,
} from "./dispatch-author.js";
import type { TurnRequestRetryMarker } from "./thread-events.js";
import { restoreInterruptedThreadStartupRequest } from "./thread-provisioning.js";
import { markTurnTraceSpan } from "../system/turn-trace.js";

export const pendingThreadStartContextSchema = z.object({
  environmentIntent: threadProvisionEnvironmentIntentSchema,
  fork: threadForkDescriptorSchema.nullable(),
  historyCopy: z.literal(FORK_HISTORY_COPY_MARK).optional(),
  providerInput: z.array(promptInputSchema).optional(),
  startedOnBehalfOf: startedOnBehalfOfSchema.nullable(),
  titleProvided: z.boolean(),
});
export type PendingThreadStartContext = z.infer<
  typeof pendingThreadStartContextSchema
>;

export function readPendingThreadStartContext(
  deps: Pick<LoggedPendingInteractionWorkSessionDeps, "db">,
  threadId: string,
): PendingThreadStartContext | null {
  return readThreadStartupContextOfKind(
    deps.db,
    threadId,
    "pending",
    pendingThreadStartContextSchema,
  );
}

export function hostIdForEnvironmentIntent(
  deps: Pick<LoggedPendingInteractionWorkSessionDeps, "db">,
  intent: PendingThreadStartContext["environmentIntent"],
): string | null {
  if (intent.type === "reuse") {
    return getEnvironment(deps.db, intent.environmentId)?.hostId ?? null;
  }
  return intent.machine.type === "existing" ? intent.machine.hostId : null;
}

function toPluginEnvironmentIntent(
  intent: PendingThreadStartContext["environmentIntent"],
): PluginDispatchEnvironmentIntent {
  switch (intent.type) {
    case "reuse":
      return { kind: "environment", environmentId: intent.environmentId };
    case "provider":
      return {
        kind: "provider",
        environmentProviderId: intent.environmentProviderId,
        machine: intent.machine,
        inputs: intent.inputs,
      };
  }
}

function intendedThreadIntent(
  deps: Pick<LoggedPendingInteractionWorkSessionDeps, "db">,
  threadId: string,
): PendingThreadStartContext["environmentIntent"] | null {
  return (
    readThreadProvisionContext(deps.db, threadId)?.request.environmentIntent ??
    readPendingThreadStartContext(deps, threadId)?.environmentIntent ??
    null
  );
}

export function intendedThreadEnvironmentIntent(
  deps: Pick<LoggedPendingInteractionWorkSessionDeps, "db">,
  thread: Pick<Thread, "id" | "environmentId">,
): PluginDispatchEnvironmentIntent | null {
  if (thread.environmentId !== null) {
    return { kind: "environment", environmentId: thread.environmentId };
  }
  const intent = intendedThreadIntent(deps, thread.id);
  return intent === null ? null : toPluginEnvironmentIntent(intent);
}

export function intendedThreadHostId(
  deps: Pick<LoggedPendingInteractionWorkSessionDeps, "db">,
  threadId: string,
): string | null {
  const intent = intendedThreadIntent(deps, threadId);
  return intent === null ? null : hostIdForEnvironmentIntent(deps, intent);
}

export function threadTargetHostId(
  deps: Pick<LoggedPendingInteractionWorkSessionDeps, "db">,
  thread: Pick<Thread, "id" | "environmentId">,
): string | null {
  return thread.environmentId !== null
    ? (getEnvironment(deps.db, thread.environmentId)?.hostId ?? null)
    : intendedThreadHostId(deps, thread.id);
}

export function listRunningThreadsWithIntendedHosts(
  deps: Pick<LoggedPendingInteractionWorkSessionDeps, "db">,
): RunningThreadRow[] {
  return listRunningThreads(deps.db).map((row) =>
    row.hostId !== null
      ? row
      : { ...row, hostId: intendedThreadHostId(deps, row.id) },
  );
}

export type DispatchAttemptSource =
  | {
      kind: "inline";
      beforePersistInTransaction?: SendThreadMessageTransactionPreflight;
    }
  | {
      kind: "drain";
      claimed: ClaimedQueuedThreadMessageRow[];
      respectManualStopPause: boolean;
      sendNow: boolean;
    }
  | {
      kind: "operation";
      environment: EnvironmentRow;
      beforeAppendInTransaction?: SendThreadMessageTransactionPreflight;
      historyReplacement?: ThreadHistoryReplacement;
    };

export interface DispatchAttemptArgs {
  thread: Thread;
  payload: SendMessageRequest & { inputGroups?: PromptInput[][] };
  source: DispatchAttemptSource;
  startContext?: PendingThreadStartContext;
  queuePayload: QueuedMessagePayload;
  pluginSubmission: MessageDispatchHookContext["experimental_submission"];
  systemNotice: QueuedMessageSystemNotice | null;
  retryOf?: TurnRequestRetryMarker;
  origin: ThreadCreateOrigin | null;
  originPluginId: string | null;
  senderUserId: string | null;
  startedOnBehalfOf: StartedOnBehalfOf | null;
  executionDefaults?: Parameters<typeof buildExecutionOptions>[2];
  trigger: "auto-dispatch" | "user";
}

export type DispatchAttemptOutcome =
  | { kind: "dispatched"; messageSequence: number | null }
  | { kind: "queued"; entry: ThreadQueuedMessage };

export function resolveDispatchAttemptKind(
  thread: Thread,
  mode: SendMessageRequest["mode"],
): DispatchAttemptKind {
  if (thread.status !== "active") return "start-turn";
  return mode === "steer" ||
    mode === "steer-if-active" ||
    mode === "steer-if-supported" ||
    mode === "auto"
    ? "join-turn"
    : "start-turn";
}

export function attemptDispatch(
  deps: LoggedPendingInteractionWorkSessionDeps,
  args: DispatchAttemptArgs,
): Promise<DispatchAttemptOutcome> {
  return runDispatchAttempt(deps, args, {
    deliveryMode: deliveryModeForSendMode(args.payload.mode),
    reattempted: false,
    scope: {},
  });
}

function deliveryModeForSendMode(
  mode: SendMessageRequest["mode"],
): QueuedMessageDeliveryMode {
  if (mode === "queue-if-active" || mode === "start") return "queue";
  return mode === "steer-if-supported" ? "steer-if-supported" : "steer";
}

async function runOperationDispatch(
  deps: LoggedPendingInteractionWorkSessionDeps,
  args: DispatchAttemptArgs,
  source: Extract<DispatchAttemptSource, { kind: "operation" }>,
): Promise<DispatchAttemptOutcome> {
  const messageSequence = await sendThreadMessage(deps, {
    environment: source.environment,
    originPluginId: args.originPluginId,
    payload: args.payload,
    senderUserId: args.senderUserId,
    thread: args.thread,
    trigger: args.trigger,
    ...(source.beforeAppendInTransaction !== undefined
      ? { beforeAppendInTransaction: source.beforeAppendInTransaction }
      : {}),
    ...(source.historyReplacement !== undefined
      ? { historyReplacement: source.historyReplacement }
      : {}),
  });
  return { kind: "dispatched", messageSequence };
}

interface DispatchAttemptRun {
  deliveryMode: QueuedMessageDeliveryMode;
  reattempted: boolean;
  scope: AutomationScope;
}

async function runDispatchAttempt(
  deps: LoggedPendingInteractionWorkSessionDeps,
  args: DispatchAttemptArgs,
  run: DispatchAttemptRun,
): Promise<DispatchAttemptOutcome> {
  const { thread } = args;
  let { payload } = args;
  if (args.source.kind === "operation") {
    return runOperationDispatch(deps, args, args.source);
  }
  ensureThreadIsWritable(thread, true);
  if (
    thread.status === "pending" &&
    readPendingThreadStartContext(deps, thread.id)?.historyCopy !== undefined
  ) {
    throw new ApiError(
      409,
      "fork_history_copying",
      "This fork is still copying its history; send the message again once it finishes",
    );
  }
  assertThreadHostAcceptsWork(deps.db, thread);
  await deps.providerRegistry.whenProviderRegistered(thread.providerId);
  if (
    args.source.kind !== "drain" &&
    thread.environmentId === null &&
    deps.providerRegistry.get(thread.providerId) === null
  ) {
    throw new ApiError(
      409,
      "invalid_request",
      `This thread's provider "${thread.providerId}" is not running on this bb server, so the thread can be read but not continued. The plugin that provides it is off, not installed, or behind an experiment that is off.`,
    );
  }
  if (
    payload.mode === "queue-if-active" &&
    isActiveTurnMainRunIdle(deps, thread)
  ) {
    payload = {
      ...payload,
      mode: args.source.kind === "drain" ? "auto" : "steer-if-active",
    };
    args = { ...args, payload };
  }
  if (args.trigger === "user" && args.source.kind === "inline") {
    const input = await resolvePromptAttachmentReferences({
      db: deps.db,
      dataDir: deps.config.dataDir,
      input: payload.input,
      projectId: thread.projectId,
      hostId: threadTargetHostId(deps, thread),
    });
    payload = { ...payload, input };
    args = { ...args, payload };
  }
  const senderThreadId = resolveMessageSenderThreadId(deps, {
    ...(payload.senderThreadId !== undefined
      ? { senderThreadId: payload.senderThreadId }
      : {}),
    targetThread: thread,
  });

  const systemNotice = args.systemNotice;
  const interruptedStartupRequest =
    systemNotice === null &&
    (thread.status === "error" || thread.status === "idle") &&
    thread.environmentId === null
      ? await restoreInterruptedThreadStartupRequest(deps, thread.id)
      : null;
  const firstDispatch =
    systemNotice === null &&
    (thread.status === "pending" || interruptedStartupRequest !== null);
  const retryStartContext: PendingThreadStartContext | null =
    interruptedStartupRequest === null
      ? null
      : {
          environmentIntent: interruptedStartupRequest.environmentIntent,
          fork: interruptedStartupRequest.fork,
          startedOnBehalfOf: args.startedOnBehalfOf,
          titleProvided: interruptedStartupRequest.titleProvided,
        };
  const author = resolveDispatchAuthor({
    retrying: args.retryOf !== undefined,
    systemNotice: systemNotice !== null,
    senderThreadId,
    startedOnBehalfOf: args.startedOnBehalfOf,
  });
  const claimed = args.source.kind === "drain" ? args.source.claimed : null;
  const sendNow = args.source.kind === "drain" && args.source.sendNow;
  const beforePersist =
    args.source.kind === "inline"
      ? args.source.beforePersistInTransaction
      : undefined;
  const beforeDispatch =
    args.source.kind === "drain"
      ? consumeClaimedRows(
          args.source.claimed,
          thread.id,
          args.source.respectManualStopPause,
        )
      : beforePersist;
  const beforeAppendInTransaction: SendThreadMessageTransactionPreflight = ({
    tx,
  }) => {
    if (getThread(tx, thread.id)?.status !== thread.status) {
      throw new DispatchThreadStatusChangedError();
    }
    beforeDispatch?.({ tx });
  };
  const attempt = resolveDispatchAttemptKind(thread, payload.mode);
  const serverPlaced = isServerPlacedProvider(deps, thread.providerId);
  const heldUntilTurnEnds =
    serverPlaced && !isServerPlacedProviderSteerable(deps, thread.providerId);

  const execution = await buildExecutionOptions(
    deps,
    payload,
    args.executionDefaults ?? { threadId: thread.id },
  );
  const executionInputSources =
    claimed?.[0]?.executionInputSources ?? payload.executionInputSources ?? {};
  const { compactFirst: _compactFirst, ...messagePayload } = payload;
  const resolvedPayload = resolveExecutionIntoPayload(
    messagePayload,
    execution,
  );
  const { scope } = run;
  const queuedMessage: QueuedDispatchMessage = {
    scope,
    ...(beforePersist ? { beforePersistInTransaction: beforePersist } : {}),
    input: payload.input,
    execution,
    senderThreadId,
    origin: args.origin,
    originPluginId: args.originPluginId,
    senderUserId: args.senderUserId,
    requestedBy: args.startedOnBehalfOf,
    payload: args.queuePayload,
    systemNotice,
    deliveryMode: run.deliveryMode,
    executionInputSources,
    compactFirst: payload.compactFirst === true,
  };

  const retriesGoFirst = getAppSettings(deps.db).resumeThreadsAfterRestart;
  const waitOn = (
    waitingOn: QueuedMessageWaitingOn,
    recheckAt: number | null = null,
  ): DispatchAttemptOutcome => {
    const entry = recordQueuedMessageWait(deps, {
      thread,
      message: {
        ...queuedMessage,
        compactFirst: payload.compactFirst === true,
      },
      placement:
        retriesGoFirst && args.queuePayload.kind === "retry" ? "front" : "back",
      waitingOn,
      sendAt:
        waitingOn.kind === "time"
          ? (payload.sendAt ?? null)
          : futureSendAt(payload.sendAt, sendNow),
      recheckAt,
      claimed,
      preserveSchedule: !sendNow,
    });
    if (entry === null) {
      return { kind: "dispatched", messageSequence: null };
    }
    return { kind: "queued", entry };
  };

  if (
    requiresProviderAdmission(thread.providerId, execution.model) ||
    args.originPluginId === "automations" ||
    claimed?.some((row) => row.originPluginId === "automations") ||
    args.retryOf
  ) {
    const reason = await providerHold(
      deps.db,
      thread.id,
      thread.providerId,
      execution.model,
      {
        scope,
        submission:
          args.pluginSubmission?.pluginId === "automations"
            ? args.pluginSubmission.data
            : undefined,
        claimed,
        originPluginId: args.originPluginId,
        retryOf: args.retryOf?.requestId,
      },
    );
    if (reason !== null) {
      if (claimed) noteDispatchRequeued(thread.id, "crew");
      return waitOn(
        { kind: "plugin", pluginId: "crew", reason },
        Date.now() + PROVIDER_RECHECK_MS,
      );
    }
  }

  const admitted: { value: PendingThreadAdmission | null } = {
    value: null,
  };
  const continued: {
    outcome: DispatchAttemptOutcome | null;
    reattemptThread: Thread | null;
  } = {
    outcome: null,
    reattemptThread: null,
  };

  const continueThroughCoreWaits = async (): Promise<void> => {
    const sendAt = payload.sendAt ?? null;
    if (!sendNow && sendAt !== null && sendAt > Date.now()) {
      continued.outcome = waitOn({ kind: "time" });
      return;
    }

    if (isAppUpdateSendHoldSet(deps.db)) {
      continued.outcome = waitOn({ kind: "app-update" });
      return;
    }

    if (
      claimed !== null &&
      !sendNow &&
      args.queuePayload.kind !== "retry" &&
      retriesGoFirst &&
      hasLiveQueuedRetry(deps.db, thread.id)
    ) {
      continued.outcome = waitOn({ kind: "thread-busy" });
      return;
    }

    if (thread.status === "stopping") {
      continued.outcome = waitOn({ kind: "stopping" });
      return;
    }

    const currentThread = getThread(deps.db, thread.id);
    if (currentThread === null) {
      throw new ApiError(404, "thread_not_found", "Thread not found");
    }
    if (
      currentThread.status !== thread.status ||
      currentThread.environmentId !== thread.environmentId ||
      currentThread.archivedAt !== thread.archivedAt ||
      currentThread.deletedAt !== thread.deletedAt
    ) {
      continued.reattemptThread = currentThread;
      return;
    }

    if (
      systemNotice !== null &&
      thread.environmentId === null &&
      !serverPlaced
    ) {
      continued.outcome = waitOn({ kind: "provisioning" });
      return;
    }

    if (thread.status === "active" && payload.mode === "start") {
      throwThreadNotWritable(
        thread,
        "already_active",
        "Thread is already active",
      );
    }

    const { environment: dispatchEnvironment, host: dispatchHost } =
      dispatchEnvironmentAndHost(deps, thread.environmentId);
    if (
      dispatchHost !== null &&
      isMachineWaitingForExecution(deps, dispatchHost.id)
    ) {
      cancelPreparingMachinePause(deps, dispatchHost.id);
      continued.outcome = waitOn({
        kind: "host-offline",
        hostName: dispatchHost.name,
      });
      requestQueuedMachineReadiness(deps, dispatchHost.id);
      return;
    }

    if (
      thread.status === "active" &&
      (heldUntilTurnEnds ||
        attempt === "start-turn" ||
        (run.deliveryMode === "queue" &&
          !isActiveTurnMainRunIdle(deps, currentThread)))
    ) {
      continued.outcome = waitOn({ kind: "thread-busy" });
      return;
    }

    if (
      dispatchEnvironment !== null &&
      goneThreadEnvironmentDetails(dispatchEnvironment) === null &&
      dispatchHost !== null &&
      !deps.hub.hasDaemonForHost(dispatchHost.id)
    ) {
      continued.outcome = waitOn({
        kind: "host-offline",
        hostName: dispatchHost.name,
      });
      return;
    }

    if (payload.mode !== "start" && isManualCompactionActive(deps, thread)) {
      continued.outcome = waitOn({ kind: "thread-busy" });
      return;
    }
    if (
      currentThread.status === "active" &&
      resolveDispatchAttemptKind(currentThread, payload.mode) === "join-turn" &&
      getActiveTurnId(deps, thread.id) === null
    ) {
      const outcome = queueInputForStartingTurn(deps, {
        claimed,
        preserveSchedule: !sendNow,
        input: queuedMessage,
        threadId: thread.id,
      });
      if (outcome.kind === "queued" || outcome.kind === "dispatched") {
        continued.outcome = outcome;
        return;
      }
      if (outcome.kind === "retry") {
        continued.reattemptThread = outcome.thread;
        return;
      }
    }
    if (!firstDispatch && isPreStartThreadStatus(thread.status)) {
      continued.outcome = waitOn({ kind: "provisioning" });
      return;
    }
    if (
      payload.mode !== "start" &&
      deps.pendingInteractions.hasTurnBoundPendingThreadInteraction(thread.id)
    ) {
      continued.outcome = waitOn({ kind: "interaction" });
      return;
    }

    if (payload.compactFirst === true) {
      await compactThreadContext(deps, thread, args.senderUserId);
      const { compactFirst: _compacted, ...request } = payload;
      payload = request;
      args = { ...args, payload };
      continued.outcome = waitOn({ kind: "thread-busy" });
      requestQueuedMessageDispatch(deps, {
        kind: "thread-ready",
        threadId: thread.id,
      });
      return;
    }

    if (firstDispatch && !serverPlaced) {
      admitted.value = await admitPendingThread(deps, {
        automationWork: scope.work,
        author,
        beforeDispatch,
        claimed,
        originPluginId: args.originPluginId,
        payload:
          senderThreadId === null
            ? resolvedPayload
            : {
                ...resolvedPayload,
                input: formatAgentThreadInput({
                  input: resolvedPayload.input,
                  senderThreadId,
                }),
              },
        retryOf: args.retryOf,
        senderUserId: args.senderUserId,
        startContext: args.startContext ?? retryStartContext,
        thread,
      });
      if (admitted.value === null) {
        const current = getThread(deps.db, thread.id);
        continued.reattemptThread = current;
      }
    }
  };

  if (!sendNow && hasMessageDispatchHooks()) {
    const outcome = await runMessageDispatchHookPass(deps, {
      thread,
      threadResponse: toLazyThreadResponseFromThread(deps, { thread }),
      project: requirePublicProject(deps.db, thread.projectId),
      environmentId: thread.environmentId,
      intendedHostId:
        thread.environmentId !== null
          ? null
          : intendedThreadHostId(deps, thread.id),
      environmentIntent: intendedThreadEnvironmentIntent(deps, thread),
      input: payload.input,
      requestedExecution: {
        providerId: thread.providerId,
        model: execution.model,
        reasoningLevel: execution.reasoningLevel,
        serviceTier: execution.serviceTier,
        permissionMode: execution.permissionMode,
      },
      executionSources: dispatchExecutionSources(executionInputSources),
      attempt,
      initiator: author.initiator,
      senderThreadId: author.senderThreadId,
      origin: args.origin,
      originPluginId: args.originPluginId,
      startedOnBehalfOf: args.startedOnBehalfOf,
      parentThreadId: thread.parentThreadId,
      queuedMessages: claimed?.map(toThreadQueuedMessage) ?? [],
      pluginSubmission: args.pluginSubmission,
      continueAfterHooks: continueThroughCoreWaits,
    });
    if (outcome.kind === "wait") {
      if (claimed !== null) {
        noteDispatchRequeued(thread.id, outcome.waiter.pluginId);
      }
      return waitOn(
        {
          kind: "plugin",
          pluginId: outcome.waiter.pluginId,
          reason: dispatchWaitReasonForPass(outcome),
        },
        outcome.waiter.recheckAt,
      );
    }
  } else {
    await continueThroughCoreWaits();
  }

  if (continued.outcome !== null) {
    return continued.outcome;
  }
  if (continued.reattemptThread !== null) {
    return reattemptDispatchForThreadChange(
      deps,
      args,
      continued.reattemptThread,
      run,
      waitOn,
    );
  }

  if (serverPlaced) {
    const input =
      senderThreadId === null
        ? resolvedPayload.input
        : formatAgentThreadInput({
            input: resolvedPayload.input,
            senderThreadId,
          });
    const steeredTurnId =
      attempt === "join-turn" ? getActiveTurnId(deps, thread.id) : null;
    if (attempt === "join-turn" && steeredTurnId === null) {
      return reattemptDispatchForThreadChange(
        deps,
        args,
        getThread(deps.db, thread.id),
        run,
        waitOn,
      );
    }
    let messageSequence: number;
    try {
      messageSequence = sendServerPlacedThreadMessage(deps, {
        automationWork: scope.work,
        author,
        beforeAppendInTransaction,
        execution,
        input,
        originPluginId: args.originPluginId,
        ...(args.retryOf !== undefined ? { retryOf: args.retryOf } : {}),
        senderUserId: args.senderUserId,
        steer:
          steeredTurnId === null
            ? null
            : {
                expectedTurnId: steeredTurnId,
                mode:
                  payload.mode === "auto" ||
                  payload.mode === "steer-if-supported"
                    ? "auto"
                    : "steer",
              },
        systemNotice,
        thread,
      });
    } catch (error) {
      if (!(error instanceof DispatchThreadStatusChangedError)) {
        throw error;
      }
      return reattemptDispatchForThreadChange(
        deps,
        args,
        getThread(deps.db, thread.id),
        run,
        waitOn,
      );
    }
    if (claimed !== null) {
      settleQueueRowDispatched({ rows: claimed });
    }
    return { kind: "dispatched", messageSequence };
  }

  if (firstDispatch) {
    const admission = admitted.value;
    if (admission === null) {
      const current = getThread(deps.db, thread.id);
      return reattemptDispatchForThreadChange(deps, args, current, run, waitOn);
    }
    await launchAdmittedThread(deps, admission);
    return { kind: "dispatched", messageSequence: admission.messageSequence };
  }

  markTurnTraceSpan("dispatch.checkpoint.done");
  const environment = await requireThreadCommandEnvironment(deps, { thread });
  let messageSequence: number | null;
  try {
    messageSequence = await sendThreadMessage(deps, {
      environment,
      automationWork: scope.work,
      originPluginId: args.originPluginId,
      payload: resolvedPayload,
      senderUserId: args.senderUserId,
      thread,
      trigger: args.trigger,
      ...(systemNotice !== null ? { systemNotice } : {}),
      ...(args.retryOf !== undefined ? { retryOf: args.retryOf } : {}),
      beforeAppendInTransaction,
    });
  } catch (error) {
    if (!(error instanceof DispatchThreadStatusChangedError)) {
      throw error;
    }
    return reattemptDispatchForThreadChange(
      deps,
      args,
      getThread(deps.db, thread.id),
      run,
      waitOn,
    );
  }
  if (claimed !== null) {
    settleQueueRowDispatched({ rows: claimed });
  }
  return { kind: "dispatched", messageSequence };
}

class DispatchThreadStatusChangedError extends Error {}

function futureSendAt(
  sendAt: number | undefined,
  sendNow: boolean,
): number | null {
  return !sendNow && sendAt !== undefined && sendAt > Date.now()
    ? sendAt
    : null;
}

async function reattemptDispatchForThreadChange(
  deps: LoggedPendingInteractionWorkSessionDeps,
  args: DispatchAttemptArgs,
  thread: Thread | null,
  run: DispatchAttemptRun,
  waitOn: (waitingOn: QueuedMessageWaitingOn) => DispatchAttemptOutcome,
): Promise<DispatchAttemptOutcome> {
  if (thread === null) {
    throw new ApiError(404, "thread_not_found", "Thread not found");
  }
  if (run.reattempted) {
    ensureThreadIsWritable(thread, true);
    const outcome = waitOn({ kind: "thread-busy" });
    deps.logger.info(
      {
        queuedMessageId: outcome.kind === "queued" ? outcome.entry.id : null,
        status: thread.status,
        threadId: thread.id,
      },
      "Queued a message whose thread changed twice under its dispatch attempt",
    );
    requestQueuedMessageDispatch(deps, {
      kind: "thread-ready",
      threadId: thread.id,
    });
    return outcome;
  }
  return runDispatchAttempt(
    deps,
    { ...args, thread },
    { ...run, reattempted: true },
  );
}

function consumeClaimedRows(
  claimed: readonly ClaimedQueuedThreadMessageRow[],
  threadId: string,
  respectManualStopPause: boolean,
): SendThreadMessageTransactionPreflight {
  return ({ tx }) => {
    if (respectManualStopPause && isThreadQueueAutoSendPaused(tx, threadId)) {
      throw createQueuedMessageAutoSendPausedError();
    }
    const consumed = deleteClaimedQueuedThreadMessageBatchInTransaction(tx, {
      queuedMessages: claimed,
    });
    if (!consumed) {
      throw createQueuedMessageClaimLostError();
    }
  };
}

interface AdmitPendingThreadArgs {
  automationWork: AutomationWork | undefined;
  author: DispatchAuthor;
  beforeDispatch: SendThreadMessageTransactionPreflight | undefined;
  claimed: ClaimedQueuedThreadMessageRow[] | null;
  originPluginId: string | null;
  payload: SendMessageRequest & { inputGroups?: PromptInput[][] };
  retryOf: TurnRequestRetryMarker | undefined;
  senderUserId: string | null;
  startContext: PendingThreadStartContext | null;
  thread: Thread;
}

interface PendingThreadAdmission {
  claimedRows: readonly ClaimedQueuedThreadMessageRow[];
  messageSequence: number;
  startingThread: Thread;
}

class PendingThreadAdmissionLost extends Error {
  constructor() {
    super("The thread left pending under the attempt");
    this.name = "PendingThreadAdmissionLost";
  }
}

async function admitPendingThread(
  deps: LoggedPendingInteractionWorkSessionDeps,
  args: AdmitPendingThreadArgs,
): Promise<PendingThreadAdmission | null> {
  const startContext =
    args.startContext ?? readPendingThreadStartContext(deps, args.thread.id);
  if (startContext === null) {
    if (getThread(deps.db, args.thread.id)?.status !== "pending") {
      return null;
    }
    throw new ApiError(
      500,
      "internal_error",
      `Thread ${args.thread.id} is pending but has no start context to dispatch`,
    );
  }
  const execution = await buildExecutionOptions(deps, args.payload, {
    threadId: args.thread.id,
  });
  const claimedRows = args.claimed ?? [];
  let admitted: {
    messageSequence: number;
    startingThread: NonNullable<ReturnType<typeof getThread>>;
  };
  try {
    admitted = deps.db.transaction(
      (tx) => {
        args.beforeDispatch?.({ tx });
        const prepared = runThreadLifecycleInTransaction(
          { db: tx, hub: deps.hub, logger: deps.logger },
          args.thread.id,
          { type: "provisioning.started" },
        );
        if (prepared.refusal !== null) {
          throw new PendingThreadAdmissionLost();
        }
        const starting = getThread(tx, args.thread.id);
        if (starting === null) throw new PendingThreadAdmissionLost();
        const { messageSequence } = requestThreadProvision(deps, {
          automationWork: args.automationWork,
          author: args.author,
          thread: starting,
          environmentIntent: startContext.environmentIntent,
          execution,
          fork: startContext.fork,
          input: args.payload.input,
          originPluginId: args.originPluginId,
          ...(startContext.providerInput === undefined
            ? {}
            : { providerInput: startContext.providerInput }),
          ...(args.retryOf !== undefined ? { retryOf: args.retryOf } : {}),
          senderUserId: args.senderUserId,
          startedOnBehalfOf: startContext.startedOnBehalfOf,
          titleProvided: startContext.titleProvided,
        });
        return { messageSequence, startingThread: starting };
      },
      { behavior: "immediate" },
    );
  } catch (error) {
    if (!(error instanceof PendingThreadAdmissionLost)) {
      throw error;
    }
    deps.logger.warn(
      { threadId: args.thread.id, status: args.thread.status },
      "A cleared first dispatch could not move its thread out of pending",
    );
    return null;
  }
  const { messageSequence, startingThread } = admitted;
  deps.hub.notifyThread(
    startingThread.id,
    ["status-changed"],
    buildThreadStatusChangeMetadata(deps, startingThread),
  );
  return {
    claimedRows,
    messageSequence,
    startingThread,
  };
}

async function launchAdmittedThread(
  deps: LoggedPendingInteractionWorkSessionDeps,
  admission: PendingThreadAdmission,
): Promise<void> {
  const { claimedRows, startingThread } = admission;
  settleQueueRowDispatched({ rows: claimedRows });
  scheduleThreadProvisioningAdvance(deps, startingThread.id);
}

function resolveExecutionIntoPayload(
  payload: SendMessageRequest & { inputGroups?: PromptInput[][] },
  execution: ResolvedThreadExecutionOptions,
): SendMessageRequest & { inputGroups?: PromptInput[][] } {
  return {
    ...payload,
    model: execution.model,
    reasoningLevel: execution.reasoningLevel,
    serviceTier: execution.serviceTier,
    permissionMode: execution.permissionMode,
    executionInputSources: {
      ...(payload.executionInputSources ?? {}),
      model: "explicit",
      reasoningLevel: "explicit",
      serviceTier: "explicit",
      permissionMode: "explicit",
    },
  };
}

export function assertThreadCanCompact(
  deps: Pick<LoggedPendingInteractionWorkSessionDeps, "providerRegistry">,
  thread: Thread,
): void {
  ensureThreadIsWritable(thread);
  if (!deps.providerRegistry.supportsManualCompaction(thread.providerId)) {
    throw new ApiError(
      409,
      "invalid_request",
      `Provider "${thread.providerId}" does not support manual context compaction`,
    );
  }
  if (thread.status !== "idle" && thread.status !== "error") {
    throw new ApiError(
      409,
      "invalid_request",
      "Context can only be compacted while the thread is idle or errored",
    );
  }
}

export async function compactThreadContext(
  deps: LoggedPendingInteractionWorkSessionDeps,
  thread: Thread,
  senderUserId: string | null,
): Promise<void> {
  assertThreadCanCompact(deps, thread);
  if (isServerPlacedProvider(deps, thread.providerId)) {
    const input = createStandaloneBuiltinCompactCommandInput();
    sendServerPlacedThreadMessage(deps, {
      author: { initiator: "user", senderThreadId: null },
      beforeAppendInTransaction: ({ tx }) => {
        if (getThread(tx, thread.id)?.status !== thread.status) {
          throw new ApiError(
            409,
            "invalid_request",
            "Context can only be compacted while the thread is idle or errored",
          );
        }
      },
      execution: await buildExecutionOptions(deps, {}, { threadId: thread.id }),
      input,
      originPluginId: null,
      senderUserId,
      steer: null,
      systemNotice: null,
      thread,
    });
    return;
  }
  const environment = await requireThreadCommandEnvironment(deps, { thread });
  await attemptDispatch(deps, {
    thread,
    payload: {
      input: createStandaloneBuiltinCompactCommandInput(),
      mode: "start",
    },
    source: { kind: "operation", environment },
    queuePayload: { kind: "inline" },
    pluginSubmission: null,
    systemNotice: null,
    origin: null,
    originPluginId: null,
    senderUserId,
    startedOnBehalfOf: null,
    trigger: "user",
  });
}
