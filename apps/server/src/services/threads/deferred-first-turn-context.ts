import {
  findStoredEventRow,
  getLastStoredTurnRequestEvent,
  getThread,
  getLatestCompletedThreadContextClearSequence,
  getLatestProviderSwitchSequence,
} from "@bb/db";
import type { DbQueryConnection } from "@bb/db";
import {
  isStandaloneBuiltinCompactCommand,
  type ClientTurnRequestId,
  type PromptInput,
} from "@bb/domain";
import {
  isProviderSwitchHistory,
  providerSwitchHistory,
} from "./provider-switch-history.js";
import { ApiError } from "../../errors.js";
import { parseStoredTurnRequestEvent } from "./thread-events.js";

export interface DeferredFirstTurnContext {
  input: PromptInput[];
  sequence: number;
}

export interface PromptWithGroups {
  input: PromptInput[];
  inputGroups?: PromptInput[][];
}

export interface GroupedPrompt {
  input: PromptInput[];
  inputGroups: PromptInput[][];
}

export function getLeadingAgentOnlyInput(input: PromptInput[]): PromptInput[] {
  const visibleInputIndex = input.findIndex(
    (item) => item.visibility !== "agent-only",
  );
  return input.slice(
    0,
    visibleInputIndex === -1 ? input.length : visibleInputIndex,
  );
}

export function resolveDeferredFirstTurnContext(
  db: DbQueryConnection,
  threadId: string,
  retryOf?: ClientTurnRequestId,
): DeferredFirstTurnContext | null {
  const source = deferredSource(db, threadId, retryOf);
  if (!source || source.input !== undefined) return source;
  const { sequence, afterSequence } = source;
  return {
    sequence,
    input: [
      {
        type: "text",
        mentions: [],
        visibility: "agent-only",
        text: providerSwitchHistory(db, threadId, afterSequence, sequence),
      },
    ],
  };
}

function deferredSource(
  db: DbQueryConnection,
  threadId: string,
  retryOf?: ClientTurnRequestId,
) {
  let row = getLastStoredTurnRequestEvent(db, threadId, {
    kind: "original-input",
  });
  let request =
    row?.type === "client/turn/requested"
      ? parseStoredTurnRequestEvent(row)
      : null;
  while (row && request && isStandaloneBuiltinCompactCommand(request.input)) {
    row = getLastStoredTurnRequestEvent(db, threadId, {
      kind: "original-input",
      beforeSequence: row.sequence,
    });
    request =
      row?.type === "client/turn/requested"
        ? parseStoredTurnRequestEvent(row)
        : null;
  }
  const boundary = getLatestCompletedThreadContextClearSequence(db, {
    threadId,
    afterSequence: row?.sequence ?? 0,
  });
  if (boundary !== null) {
    if (
      retryOf !== undefined ||
      getLatestProviderSwitchSequence(db, threadId, boundary - 1) !== boundary
    )
      return null;
    const afterSequence =
      getLatestCompletedThreadContextClearSequence(db, {
        threadId,
        atOrBeforeSequence: boundary,
        scope: "history",
      }) ?? 0;
    return { sequence: boundary, afterSequence };
  }
  if (!row || !request) {
    return null;
  }
  const history = request.input[0];
  if (history && isProviderSwitchHistory(history)) {
    if (
      (retryOf !== undefined
        ? request.requestId !== retryOf
        : getThread(db, threadId)?.status !== "error") ||
      findStoredEventRow(db, {
        threadId,
        afterSequence: row.sequence,
        type: "turn/input/accepted",
      })
    )
      return null;
    return { input: [history], sequence: row.sequence };
  }
  if (retryOf !== undefined) return null;
  const isSeedRequest =
    request.source === "spawn" &&
    request.request.method === "thread/start" &&
    request.initiator === "agent" &&
    request.senderThreadId !== null &&
    request.target.kind === "thread-start";
  const isUndeliveredRetry =
    request.source === "tell" &&
    request.request.method === "turn/start" &&
    request.target.kind === "new-turn" &&
    getThread(db, threadId)?.status === "error";
  const leadingInput = getLeadingAgentOnlyInput(request.input);
  const context = leadingInput.length > 0 ? [...leadingInput] : null;
  if (
    context === null ||
    (!isSeedRequest && !isUndeliveredRetry) ||
    findStoredEventRow(db, {
      afterSequence: row.sequence,
      threadId,
      type: "turn/started",
    }) !== null
  ) {
    return null;
  }
  return { input: context, sequence: row.sequence };
}

export function prependDeferredFirstTurnContext(
  prompt: GroupedPrompt,
  context: DeferredFirstTurnContext | null,
): GroupedPrompt;
export function prependDeferredFirstTurnContext(
  prompt: PromptWithGroups,
  context: DeferredFirstTurnContext | null,
): PromptWithGroups;
export function prependDeferredFirstTurnContext(
  prompt: PromptWithGroups,
  context: DeferredFirstTurnContext | null,
): PromptWithGroups {
  if (!context) {
    return prompt;
  }
  return {
    input: [...context.input, ...prompt.input],
    ...(prompt.inputGroups !== undefined
      ? {
          inputGroups: [
            [...context.input, ...prompt.inputGroups[0]!],
            ...prompt.inputGroups.slice(1),
          ],
        }
      : {}),
  };
}

export function requireDeferredFirstTurnContextCurrent(
  db: DbQueryConnection,
  args: { sequence: number; threadId: string; retryOf?: ClientTurnRequestId },
): void {
  const current = deferredSource(db, args.threadId, args.retryOf);
  if (current?.sequence === args.sequence) {
    return;
  }
  throw new ApiError(
    409,
    "invalid_request",
    "Thread already accepted its first real turn",
  );
}
