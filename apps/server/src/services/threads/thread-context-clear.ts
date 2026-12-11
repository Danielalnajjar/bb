import {
  createEventId,
  getThread,
  getActivePendingInteractionForThread,
  getActiveStoredTurnId,
  hasClaimedQueuedThreadMessages,
  listOpenBackgroundTaskItemRowsForThread,
  readThreadRunState,
  updateThread,
  type DbConnection,
  type DbTransaction,
  type UpdateThreadInput,
} from "@bb/db";
import type { UpdateThreadRequest } from "@bb/server-contract";
import { NotificationBuffer } from "../lib/notification-buffer.js";
import { callHostOnlineRpcForWork } from "../hosts/online-rpc.js";
import { LIVE_DAEMON_COMMAND_TIMEOUT_MS } from "../hosts/live-command.js";
import { requireThreadHostCommandEnvironment } from "./thread-command-environment.js";
import { buildThreadStopCommand } from "./thread-commands.js";
import { isSelectableProvider } from "./project-execution-defaults.js";
import {
  loadThreadProviderModels,
  resolveThreadExecutionOverrideUpdate,
} from "./thread-execution-override.js";
import { requirePublicThread } from "../lib/entity-lookup.js";
import {
  THREAD_CONTEXT_CLEAR_OPERATION,
  THREAD_CONTEXT_CLEARED_DETAIL,
  threadScope,
  type Environment,
  type Thread,
} from "@bb/domain";
import { ApiError } from "../../errors.js";
import type { LoggedPendingInteractionWorkSessionDeps } from "../../types.js";
import { withThreadContextClearGuard } from "./thread-context-mutation-guard.js";
import {
  appendThreadEvent,
  switchedAutoPermissionMode,
} from "./thread-events.js";
import { stopThreadForCurrentState } from "./thread-lifecycle.js";
import { buildThreadStatusChangeMetadata } from "./thread-runtime-display.js";
import { requestQueuedMessageDispatch } from "./queued-message-dispatch.js";

export async function clearThreadContext(
  deps: LoggedPendingInteractionWorkSessionDeps,
  args: {
    beforeCommitInTransaction?: (args: { tx: DbTransaction }) => void;
    environment: Pick<Environment, "hostId" | "id">;
    thread: Thread;
  },
): Promise<void> {
  await withThreadContextClearGuard(args.thread.id, async () => {
    const thread = getThread(deps.db, args.thread.id);
    if (!thread) {
      throw new ApiError(404, "invalid_request", "Thread not found");
    }
    if (thread.archivedAt !== null || thread.deletedAt !== null) {
      throw new ApiError(409, "invalid_request", "Thread is not writable");
    }
    if (thread.status !== "idle" && thread.status !== "error") {
      throw new ApiError(
        409,
        "invalid_request",
        "Context can only be cleared when the thread is idle or failed",
      );
    }
    if (
      deps.pendingInteractions.hasTurnBoundPendingThreadInteraction(thread.id)
    ) {
      throw new ApiError(
        409,
        "awaiting_user_interaction",
        "Resolve the pending interaction before clearing context",
      );
    }

    await stopThreadForCurrentState(deps, thread, args.environment);
    const releasedThread = getThread(deps.db, thread.id);
    if (
      !releasedThread ||
      (releasedThread.status !== "idle" && releasedThread.status !== "error")
    ) {
      throw new ApiError(
        409,
        "invalid_request",
        "Thread became active while clearing context",
      );
    }

    appendContextClear(deps, releasedThread, args.beforeCommitInTransaction);
  });
  requestQueuedMessageDispatch(deps, {
    kind: "thread-ready",
    threadId: args.thread.id,
  });
}

function appendContextClear(
  deps: LoggedPendingInteractionWorkSessionDeps,
  thread: Thread,
  beforeAppend?: (args: { tx: DbTransaction }) => void,
  providerId?: string,
) {
  appendThreadEvent(
    deps,
    {
      threadId: thread.id,
      environmentId: thread.environmentId,
      type: "system/operation",
      scope: threadScope(),
      data: {
        operation: THREAD_CONTEXT_CLEAR_OPERATION,
        operationId: createEventId(),
        status: "completed",
        message: THREAD_CONTEXT_CLEARED_DETAIL,
        ...(providerId === undefined
          ? {}
          : {
              metadata: { previousProviderId: thread.providerId, providerId },
            }),
      },
    },
    beforeAppend,
  );
  const updated = requirePublicThread(deps.db, thread.id);
  deps.hub.notifyThread(
    thread.id,
    ["history-rewritten", "status-changed"],
    buildThreadStatusChangeMetadata(deps, updated),
  );
  return updated;
}

function assertSwitchable(
  db: DbConnection | DbTransaction,
  thread: Thread,
  registry: LoggedPendingInteractionWorkSessionDeps["providerRegistry"],
  providerId: string,
) {
  const current = getThread(db, thread.id);
  const run = readThreadRunState(db, thread.id);
  if (
    !current ||
    current.archivedAt !== null ||
    current.deletedAt !== null ||
    current.providerId !== thread.providerId ||
    current.environmentId !== thread.environmentId ||
    current.status !== "idle" ||
    getActiveStoredTurnId(db, thread.id) !== null ||
    hasClaimedQueuedThreadMessages(db, thread.id) ||
    listOpenBackgroundTaskItemRowsForThread(db, { threadId: thread.id })
      .length > 0 ||
    run.requests.length ||
    run.heldCompletion ||
    run.stop
  ) {
    throw new ApiError(
      409,
      "invalid_request",
      "Only an idle thread without live work can switch providers",
    );
  }
  if (!isSelectableProvider(registry, providerId)) {
    throw new ApiError(
      400,
      "invalid_request",
      `Provider "${providerId}" is not registered or enabled`,
    );
  }
  if (getActivePendingInteractionForThread(db, thread.id)) {
    throw new ApiError(
      409,
      "awaiting_user_interaction",
      "Resolve the pending interaction before switching providers",
    );
  }
}

export async function switchThreadProvider(
  deps: LoggedPendingInteractionWorkSessionDeps,
  thread: Thread,
  patch: UpdateThreadRequest & { providerId: string },
  metadata: UpdateThreadInput,
) {
  const { providerId } = patch;
  const updated = await withThreadContextClearGuard(thread.id, async () => {
    assertSwitchable(deps.db, thread, deps.providerRegistry, providerId);
    if (patch.sessionOptions && Object.keys(patch.sessionOptions).length) {
      throw new ApiError(
        400,
        "invalid_request",
        "Set session options after the new provider has reported them",
      );
    }
    const environment = requireThreadHostCommandEnvironment({
      db: deps.db,
      thread,
    });
    const models = await loadThreadProviderModels(
      deps,
      { ...thread, providerId },
      patch.model ?? null,
    );
    const model =
      patch.model == null
        ? (models.find((m) => m.isDefault) ?? models[0])
        : models.find((m) => m.model === patch.model);
    if (!model)
      throw new ApiError(
        400,
        "invalid_request",
        `No matching model in the ${providerId} catalog`,
      );
    const reasoningLevel = patch.reasoningLevel ?? model.defaultReasoningEffort;
    resolveThreadExecutionOverrideUpdate(deps.providerRegistry, {
      providerId,
      models,
      fallbackModel: model.model,
      existing: { modelOverride: null, reasoningLevelOverride: null },
      patch: {
        model: model.model,
        reasoningLevel,
      },
    });
    assertSwitchable(deps.db, thread, deps.providerRegistry, providerId);
    const released = await callHostOnlineRpcForWork(deps, {
      command: buildThreadStopCommand({
        threadId: thread.id,
        hostId: environment.hostId,
        environmentId: environment.id,
        aimedAt: null,
        intent: "release",
      }),
      hostId: environment.hostId,
      timeoutMs: LIVE_DAEMON_COMMAND_TIMEOUT_MS,
    });
    if (released.activeTurnRetained)
      throw new ApiError(
        409,
        "invalid_request",
        "The provider still has an active turn",
      );
    const notifications = new NotificationBuffer();
    const result = appendContextClear(
      deps,
      thread,
      ({ tx }) => {
        assertSwitchable(tx, thread, deps.providerRegistry, providerId);
        updateThread(tx, notifications, thread.id, {
          ...metadata,
          provider: {
            providerId,
            modelOverride: model.model,
            reasoningLevelOverride: reasoningLevel,
            queuedAutoMode: switchedAutoPermissionMode(
              deps.providerRegistry,
              providerId,
            ),
          },
        });
      },
      providerId,
    );
    notifications.flushInto(deps.hub);
    return result;
  });
  requestQueuedMessageDispatch(deps, {
    kind: "thread-ready",
    threadId: thread.id,
  });
  return updated;
}
