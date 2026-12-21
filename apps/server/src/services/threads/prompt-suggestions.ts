import {
  getLatestCompletedThreadContextClearSequence,
  getLatestStoredThreadEventOfTypes,
  getThread,
  getThreadPluginMetadata,
  hasClaimedQueuedThreadMessages,
  listPendingInteractionsByThread,
  listQueuedThreadMessages,
  patchThreadPluginMetadata,
  type DbConnection,
} from "@bb/db";
import {
  turnRequestEventDataSchema,
  type TurnRequestEventData,
} from "@bb/domain";
import {
  promptSuggestionModeSchema,
  type PromptSuggestionEventRequest,
  type PromptSuggestionIneligibleReason,
  type PromptSuggestionMode,
  type PromptSuggestionSampleRequest,
  type PromptSuggestionState,
} from "@bb/server-contract";
import { z } from "zod";
import { ApiError } from "../../errors.js";
import type {
  AppDeps,
  LoggedPendingInteractionWorkSessionDeps,
} from "../../types.js";
import { runLiveHostCommand } from "../hosts/live-command.js";
import { waitForReconnectingDaemon } from "../hosts/online-rpc.js";
import { requirePublicThread } from "../lib/entity-lookup.js";
import {
  isMachineText,
  offerablePromptSuggestion,
  PROMPT_SUGGESTION_PROMPT,
} from "./prompt-suggestion-text.js";
import { requireThreadHostCommandEnvironment } from "./thread-command-environment.js";

type ThreadRow = NonNullable<ReturnType<typeof getThread>>;

/** The composer plugin owns the per-thread mode in its metadata namespace. */
export const PROMPT_SUGGESTION_PLUGIN_ID = "bb--composer";
const MODE_KEY = "promptSuggestionMode";
export const FOLLOWS_KEY = "promptSuggestionFollows";
/**
 * Owner-facing Codex threads suggest automatically until the owner picks
 * Button or Off for that thread. Spend stays on the included plan: the Codex
 * bridge refuses a sample unless its usage read shows included headroom.
 */
const DEFAULT_MODE: PromptSuggestionMode = "automatic";
// Outlasts the bridge's own budget: a 10 s usage read, then a 30 s sample.
const SAMPLE_COMMAND_TIMEOUT_MS = 45_000;
const MAX_ENTRIES = 256;

export interface PromptSuggestionEligibility {
  eligible: boolean;
  reason: PromptSuggestionIneligibleReason | null;
  sourceTurnId: string | null;
  expectedProviderTurnId: string | null;
  lastOwnerText: string | null;
}

const ineligible = (
  reason: PromptSuggestionIneligibleReason,
): PromptSuggestionEligibility => ({
  eligible: false,
  reason,
  sourceTurnId: null,
  expectedProviderTurnId: null,
  lastOwnerText: null,
});

const SUGGESTION_PROVIDERS: ReadonlySet<string> = new Set([
  "codex",
  "claude-code",
]);

interface CompletedSource {
  sourceTurnId: string;
  expectedProviderTurnId: string;
  request: TurnRequestEventData;
}

const acceptedDataSchema = z.object({ clientRequestId: z.string().min(1) });
const completedDataSchema = z.object({
  status: z.literal("completed"),
  providerCheckpointId: z.string().min(1),
});

/**
 * The owner-visible turn a suggestion would follow: the latest accepted input
 * matches the latest request, and the latest turn-shaping event is that
 * turn's successful completion.
 */
function latestCompletedSource(
  db: DbConnection,
  threadId: string,
): CompletedSource | null {
  const accepted = getLatestStoredThreadEventOfTypes(db, {
    threadId,
    types: ["turn/input/accepted"],
    afterSequence: -1,
  });
  if (!accepted?.turnId) return null;
  const requested = getLatestStoredThreadEventOfTypes(db, {
    threadId,
    types: ["client/turn/requested"],
    afterSequence: -1,
  });
  if (!requested) return null;
  const acceptedData = acceptedDataSchema.safeParse(JSON.parse(accepted.data));
  const request = turnRequestEventDataSchema.safeParse(
    JSON.parse(requested.data),
  );
  if (
    !acceptedData.success ||
    !request.success ||
    request.data.requestId !== acceptedData.data.clientRequestId
  ) {
    return null;
  }
  const latest = getLatestStoredThreadEventOfTypes(db, {
    threadId,
    types: [
      "client/turn/requested",
      "turn/completed",
      "thread/context/cleared",
      "thread/compacted",
    ],
    afterSequence: accepted.sequence,
  });
  if (
    !latest ||
    latest.type !== "turn/completed" ||
    latest.turnId !== accepted.turnId
  ) {
    return null;
  }
  // A context clear after the turn finished leaves nothing to follow.
  const cleared = getLatestCompletedThreadContextClearSequence(db, {
    threadId,
    afterSequence: latest.sequence,
  });
  if (cleared !== null) return null;
  const completed = completedDataSchema.safeParse(JSON.parse(latest.data));
  if (!completed.success) return null;
  return {
    sourceTurnId: accepted.turnId,
    expectedProviderTurnId: completed.data.providerCheckpointId,
    request: request.data,
  };
}

function firstText(request: TurnRequestEventData): string | null {
  for (const input of request.input) {
    if (input.type === "text") return input.text;
  }
  return null;
}

/**
 * Only a direct, visible owner send to an existing thread counts; captains are
 * top-level threads. A thread's first turn never counts: an agent, a plugin or
 * a fork can create a thread with input that reads as the owner's.
 */
function isOwnerRequest(request: TurnRequestEventData): boolean {
  const text = firstText(request);
  return (
    request.source === "tell" &&
    request.initiator === "user" &&
    request.senderThreadId === null &&
    request.originPluginId === undefined &&
    request.systemMessageKind === undefined &&
    (text === null || !isMachineText(text))
  );
}

export function promptSuggestionEligibility(
  db: DbConnection,
  thread: ThreadRow,
): PromptSuggestionEligibility {
  if (!SUGGESTION_PROVIDERS.has(thread.providerId)) {
    return ineligible("provider");
  }
  // An owner's fork is his conversation too; only his later sends to it
  // count, so a fork's source and origin kind do not exclude it.
  if (
    thread.parentThreadId !== null ||
    thread.lifecycleOwnerThreadId !== null ||
    thread.originPluginId !== null ||
    thread.visibility !== "visible" ||
    thread.archivedAt !== null ||
    thread.deletedAt !== null
  ) {
    return ineligible("thread");
  }
  if (thread.status !== "idle") return ineligible("busy");
  if (
    listPendingInteractionsByThread(db, {
      threadId: thread.id,
      statuses: ["pending", "resolving"],
    }).length > 0
  ) {
    return ineligible("pending-interaction");
  }
  // A claimed row is a queued message the drain is already dispatching; the
  // queue listing hides it, so check it separately.
  if (
    listQueuedThreadMessages(db, thread.id).length > 0 ||
    hasClaimedQueuedThreadMessages(db, thread.id)
  ) {
    return ineligible("queued");
  }
  const source = latestCompletedSource(db, thread.id);
  if (source === null) return ineligible("no-completed-turn");
  const ownerTurn = isOwnerRequest(source.request);
  if (!ownerTurn && !followsAnyTurn(db, thread.id)) {
    return ineligible("not-owner-turn");
  }
  return {
    eligible: true,
    reason: null,
    sourceTurnId: source.sourceTurnId,
    expectedProviderTurnId: source.expectedProviderTurnId,
    lastOwnerText: ownerTurn ? firstText(source.request) : null,
  };
}

function followsAnyTurn(db: DbConnection, threadId: string): boolean {
  return (
    getThreadPluginMetadata(db, threadId, PROMPT_SUGGESTION_PLUGIN_ID).metadata[
      FOLLOWS_KEY
    ] === "any-turn"
  );
}

export function patchesPromptSuggestionFollows(patch: {
  pluginId: string;
  set?: Record<string, unknown>;
  remove?: readonly string[];
}): boolean {
  return (
    patch.pluginId === PROMPT_SUGGESTION_PLUGIN_ID &&
    (Object.hasOwn(patch.set ?? {}, FOLLOWS_KEY) ||
      (patch.remove ?? []).includes(FOLLOWS_KEY))
  );
}

/** A plugin-metadata patch that would set or clear a thread's suggestion mode. */
export function patchesPromptSuggestionMode(patch: {
  pluginId: string;
  set?: Record<string, unknown>;
  remove?: readonly string[];
}): boolean {
  return (
    patch.pluginId === PROMPT_SUGGESTION_PLUGIN_ID &&
    (Object.hasOwn(patch.set ?? {}, MODE_KEY) ||
      (patch.remove ?? []).includes(MODE_KEY))
  );
}

export function readPromptSuggestionMode(
  db: DbConnection,
  threadId: string,
): PromptSuggestionMode {
  const stored = getThreadPluginMetadata(
    db,
    threadId,
    PROMPT_SUGGESTION_PLUGIN_ID,
  ).metadata[MODE_KEY];
  const parsed = promptSuggestionModeSchema.safeParse(stored);
  return parsed.success ? parsed.data : DEFAULT_MODE;
}

// --- In-memory suggestions: never persisted, never logged -----------------

interface SuggestionEntry {
  sourceTurnId: string;
  /** The environment whose session answered; a moved thread drops it. */
  environmentId: string | null;
  status: "pending" | "ready" | "empty" | "failed";
  text: string | null;
  promise: Promise<void> | null;
}

const entriesByDb = new WeakMap<DbConnection, Map<string, SuggestionEntry>>();

function entries(db: DbConnection): Map<string, SuggestionEntry> {
  let map = entriesByDb.get(db);
  if (map === undefined) {
    map = new Map();
    entriesByDb.set(db, map);
  }
  return map;
}

function rememberEntry(
  db: DbConnection,
  threadId: string,
  entry: SuggestionEntry,
): void {
  const map = entries(db);
  map.delete(threadId);
  map.set(threadId, entry);
  while (map.size > MAX_ENTRIES) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

function currentEntry(
  db: DbConnection,
  thread: ThreadRow,
  sourceTurnId: string | null,
): SuggestionEntry | null {
  const entry = entries(db).get(thread.id);
  if (entry === undefined || sourceTurnId === null) return null;
  return entry.sourceTurnId === sourceTurnId &&
    entry.environmentId === thread.environmentId
    ? entry
    : null;
}

// --- Metrics: numbers only, never suggestion or draft text ------------------

type MetricsDeps = Pick<AppDeps, "logger">;

interface MetricsLine {
  threadId: string;
  sourceTurnId: string | null;
  event: string;
  trigger?: string;
  mode?: PromptSuggestionMode;
  outcome?: string;
  reason?: string | null;
  detail?: string;
  latencyMs?: number;
  inputTokens?: number;
  cachedInputTokens?: number;
  outputTokens?: number;
  textLength?: number;
  reader?: string;
  insertedLength?: number;
  sentLength?: number;
  editDistance?: number;
}

function writeMetrics(deps: MetricsDeps, line: MetricsLine): void {
  deps.logger.info({ promptSuggestion: line }, "Prompt suggestion");
}

// --- Routes' service functions ----------------------------------------------

function stateFor(db: DbConnection, thread: ThreadRow): PromptSuggestionState {
  const mode = readPromptSuggestionMode(db, thread.id);
  const eligibility = promptSuggestionEligibility(db, thread);
  const entry = currentEntry(db, thread, eligibility.sourceTurnId);
  const visible = eligibility.eligible && mode !== "off";
  return {
    mode,
    eligible: eligibility.eligible,
    reason: eligibility.reason,
    sourceTurnId: eligibility.sourceTurnId,
    status: visible && entry !== null ? entry.status : "none",
    text: visible && entry?.status === "ready" ? entry.text : null,
  };
}

export function getPromptSuggestionState(
  deps: Pick<AppDeps, "db" | "logger">,
  threadId: string,
  reader: string,
): PromptSuggestionState {
  const state = stateFor(deps.db, requirePublicThread(deps.db, threadId));
  noteStateRead(deps, threadId, reader, state);
  return state;
}

const readsByDb = new WeakMap<DbConnection, Map<string, string>>();

function noteStateRead(
  deps: Pick<AppDeps, "db" | "logger">,
  threadId: string,
  reader: string,
  state: PromptSuggestionState,
): void {
  let reads = readsByDb.get(deps.db);
  if (reads === undefined) {
    reads = new Map();
    readsByDb.set(deps.db, reads);
  }
  const outcome = state.eligible ? state.status : "ineligible";
  const key = `${threadId}|${reader}`;
  const told = `${state.sourceTurnId}|${state.mode}|${outcome}|${state.reason}`;
  if (reads.get(key) === told) return;
  reads.delete(key);
  reads.set(key, told);
  while (reads.size > MAX_ENTRIES) {
    const oldest = reads.keys().next().value;
    if (oldest === undefined) break;
    reads.delete(oldest);
  }
  writeMetrics(deps, {
    threadId,
    sourceTurnId: state.sourceTurnId,
    event: "state",
    mode: state.mode,
    outcome,
    reason: state.reason,
    reader,
  });
}

export function setPromptSuggestionMode(
  deps: Pick<AppDeps, "db">,
  threadId: string,
  mode: PromptSuggestionMode,
): PromptSuggestionState {
  const thread = requirePublicThread(deps.db, threadId);
  if (!SUGGESTION_PROVIDERS.has(thread.providerId)) {
    throw new ApiError(
      409,
      "prompt_suggestion_ineligible",
      "Suggestions are Codex and Claude Code only",
      {
        details: { reason: "provider" },
      },
    );
  }
  const result = patchThreadPluginMetadata(deps.db, {
    threadId,
    pluginId: PROMPT_SUGGESTION_PLUGIN_ID,
    set: { [MODE_KEY]: mode },
    remove: [],
  });
  if (!result.ok) {
    throw new ApiError(
      409,
      "invalid_request",
      "Could not store the suggestion mode",
    );
  }
  return stateFor(deps.db, thread);
}

const BRIDGE_ERROR_CODE_PATTERN =
  /\b(no-session|busy|stale|not-loaded|canceled|unsupported|timeout|provider|usage):/u;

const NO_SESSION_PATTERN =
  /no live provider session|unknown_thread_runtime|No provider runtime/u;
const MAX_FAILURE_DETAIL_LENGTH = 160;

function failureDetail(error: unknown): string | null {
  const message = error instanceof Error ? error.message : String(error);
  const match = BRIDGE_ERROR_CODE_PATTERN.exec(message);
  const detail =
    match !== null
      ? message.slice(match.index + match[0].length).trim()
      : NO_SESSION_PATTERN.test(message)
        ? message.trim()
        : "";
  return detail.length > 0 ? detail.slice(0, MAX_FAILURE_DETAIL_LENGTH) : null;
}

function failureReason(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  const code = BRIDGE_ERROR_CODE_PATTERN.exec(message)?.[1];
  if (code !== undefined) return code;
  if (NO_SESSION_PATTERN.test(message)) return "no-session";
  if (error instanceof ApiError) return error.body.code;
  return "error";
}

/**
 * The owner's current mode still allows a result for this trigger: an
 * automatic sample needs Automatic, a button sample Button or Automatic.
 */
function modeAllows(
  mode: PromptSuggestionMode,
  trigger: PromptSuggestionSampleRequest["trigger"],
): boolean {
  return trigger === "automatic" ? mode === "automatic" : mode !== "off";
}

export async function samplePromptSuggestion(
  deps: LoggedPendingInteractionWorkSessionDeps,
  threadId: string,
  request: PromptSuggestionSampleRequest,
): Promise<PromptSuggestionState> {
  const thread = requirePublicThread(deps.db, threadId);
  const mode = readPromptSuggestionMode(deps.db, threadId);
  const eligibility = promptSuggestionEligibility(deps.db, thread);
  if (!eligibility.eligible) {
    writeMetrics(deps, {
      threadId,
      sourceTurnId: request.sourceTurnId,
      event: "refused",
      trigger: request.trigger,
      mode,
      reason: eligibility.reason,
    });
    throw new ApiError(
      409,
      "prompt_suggestion_ineligible",
      "This thread cannot get a suggestion now",
      { details: { reason: eligibility.reason } },
    );
  }
  if (!modeAllows(mode, request.trigger)) {
    writeMetrics(deps, {
      threadId,
      sourceTurnId: request.sourceTurnId,
      event: "refused",
      trigger: request.trigger,
      mode,
      reason: "mode",
    });
    throw new ApiError(
      409,
      "prompt_suggestion_mode",
      `Suggestions are ${mode} for this thread`,
    );
  }
  if (
    eligibility.sourceTurnId !== request.sourceTurnId ||
    eligibility.expectedProviderTurnId === null
  ) {
    throw new ApiError(
      409,
      "prompt_suggestion_stale",
      "A newer turn replaced this suggestion's source",
    );
  }
  const existing = currentEntry(deps.db, thread, eligibility.sourceTurnId);
  // A failed sample stays failed for Automatic; the owner's Suggest may retry it.
  const retry =
    existing?.status === "failed" &&
    existing.promise === null &&
    request.trigger === "button";
  if (existing !== null && !retry) {
    if (existing.promise !== null) await existing.promise;
    return stateFor(deps.db, requirePublicThread(deps.db, threadId));
  }
  const entry: SuggestionEntry = {
    sourceTurnId: request.sourceTurnId,
    environmentId: thread.environmentId,
    status: "pending",
    text: null,
    promise: null,
  };
  rememberEntry(deps.db, threadId, entry);
  entry.promise = runSample(deps, {
    thread,
    entry,
    mode,
    trigger: request.trigger,
    expectedProviderTurnId: eligibility.expectedProviderTurnId,
    lastOwnerText: eligibility.lastOwnerText,
  });
  await entry.promise;
  return stateFor(deps.db, requirePublicThread(deps.db, threadId));
}

export async function samplePromptSuggestionAtTurnEnd(
  deps: LoggedPendingInteractionWorkSessionDeps,
  threadId: string,
): Promise<void> {
  const thread = getThread(deps.db, threadId);
  if (
    thread === null ||
    !followsAnyTurn(deps.db, threadId) ||
    readPromptSuggestionMode(deps.db, threadId) !== "automatic"
  ) {
    return;
  }
  const eligibility = promptSuggestionEligibility(deps.db, thread);
  if (!eligibility.eligible || eligibility.sourceTurnId === null) return;
  await samplePromptSuggestion(deps, threadId, {
    trigger: "automatic",
    sourceTurnId: eligibility.sourceTurnId,
  });
}

class PromptSuggestionDroppedError extends Error {}

/**
 * The entry still answers the thread's latest owner turn, in the environment
 * it started in, in a mode that wants it.
 */
function isStillCurrent(
  db: DbConnection,
  threadId: string,
  entry: SuggestionEntry,
  trigger: PromptSuggestionSampleRequest["trigger"],
): boolean {
  const thread = requirePublicThread(db, threadId);
  const eligibility = promptSuggestionEligibility(db, thread);
  return (
    eligibility.eligible &&
    eligibility.sourceTurnId === entry.sourceTurnId &&
    thread.environmentId === entry.environmentId &&
    modeAllows(readPromptSuggestionMode(db, threadId), trigger)
  );
}

/** Forget this entry only; a newer turn's entry for the thread stays. */
function forgetEntry(
  db: DbConnection,
  threadId: string,
  entry: SuggestionEntry,
): void {
  const map = entries(db);
  if (map.get(threadId) === entry) map.delete(threadId);
}

async function runSample(
  deps: LoggedPendingInteractionWorkSessionDeps,
  args: {
    thread: ThreadRow;
    entry: SuggestionEntry;
    mode: PromptSuggestionMode;
    trigger: PromptSuggestionSampleRequest["trigger"];
    expectedProviderTurnId: string;
    lastOwnerText: string | null;
  },
): Promise<void> {
  const { thread, entry } = args;
  const startedAt = Date.now();
  const base = {
    threadId: thread.id,
    sourceTurnId: entry.sourceTurnId,
    event: "sample",
    trigger: args.trigger,
    mode: args.mode,
  };
  try {
    const environment = requireThreadHostCommandEnvironment({
      db: deps.db,
      thread,
    });
    // The live-command path can wait for a reconnecting daemon; do that wait
    // first so the owner's mode and the source turn are rechecked right
    // before provider work starts.
    await waitForReconnectingDaemon(deps, environment.hostId);
    if (
      !deps.hub.hasDaemonForHost(environment.hostId) ||
      !isStillCurrent(deps.db, thread.id, entry, args.trigger)
    ) {
      throw new PromptSuggestionDroppedError();
    }
    const result = await runLiveHostCommand(deps, {
      command: {
        type: "thread.prompt_suggestion.sample",
        environmentId: environment.id,
        threadId: thread.id,
        expectedProviderTurnId: args.expectedProviderTurnId,
        prompt: PROMPT_SUGGESTION_PROMPT,
      },
      hostId: environment.hostId,
      timeoutMs: SAMPLE_COMMAND_TIMEOUT_MS,
    });
    const offered = offerablePromptSuggestion(result.text, args.lastOwnerText);
    const stillCurrent = isStillCurrent(
      deps.db,
      thread.id,
      entry,
      args.trigger,
    );
    entry.status = offered === null ? "empty" : "ready";
    entry.text = offered;
    if (!stillCurrent) forgetEntry(deps.db, thread.id, entry);
    writeMetrics(deps, {
      ...base,
      outcome: stillCurrent
        ? offered === null
          ? "empty"
          : "ready"
        : "dropped",
      latencyMs: Date.now() - startedAt,
      inputTokens: result.inputTokens,
      cachedInputTokens: result.cachedInputTokens,
      outputTokens: result.outputTokens,
      textLength: offered?.length ?? 0,
    });
  } catch (error) {
    entry.status = "failed";
    entry.text = null;
    const dropped = error instanceof PromptSuggestionDroppedError;
    if (dropped) forgetEntry(deps.db, thread.id, entry);
    const detail = dropped ? null : failureDetail(error);
    writeMetrics(deps, {
      ...base,
      outcome: dropped ? "dropped" : "failed",
      ...(dropped
        ? { reason: "before-dispatch" }
        : { reason: failureReason(error) }),
      ...(detail === null ? {} : { detail }),
      latencyMs: Date.now() - startedAt,
    });
  } finally {
    entry.promise = null;
  }
}

export function recordPromptSuggestionEvent(
  deps: Pick<AppDeps, "db" | "logger">,
  threadId: string,
  reader: string,
  event: PromptSuggestionEventRequest,
): void {
  const thread = requirePublicThread(deps.db, threadId);
  if (event.kind === "unavailable") {
    writeMetrics(deps, {
      threadId: thread.id,
      sourceTurnId: null,
      event: event.kind,
      reason: "app-runtime-predates-suggestions",
      reader,
    });
    return;
  }
  writeMetrics(deps, {
    threadId: thread.id,
    sourceTurnId: event.sourceTurnId,
    event: event.kind,
    reader,
    mode: readPromptSuggestionMode(deps.db, thread.id),
    ...(event.insertedLength !== undefined
      ? { insertedLength: event.insertedLength }
      : {}),
    ...(event.sentLength !== undefined ? { sentLength: event.sentLength } : {}),
    ...(event.editDistance !== undefined
      ? { editDistance: event.editDistance }
      : {}),
  });
}
