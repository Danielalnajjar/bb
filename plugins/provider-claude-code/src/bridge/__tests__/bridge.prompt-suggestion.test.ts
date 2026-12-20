import { randomUUID } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type {
  SDKMessage,
  SDKUserMessage,
} from "@anthropic-ai/claude-agent-sdk";
import type { JsonValue } from "@get-bb/plugin-sdk/provider-bridge";
import { experimental_createBridgeJsonRpcTestHarness as createBridgeJsonRpcTestHarness } from "@get-bb/plugin-sdk/provider-bridge/testing";
import type { BridgeJsonRpcOutputMessage } from "@get-bb/plugin-sdk/provider-bridge/testing";

const { sessionQueryMock, forkQueryMock } = vi.hoisted(() => ({
  sessionQueryMock: vi.fn(),
  forkQueryMock: vi.fn(),
}));

vi.mock("@anthropic-ai/claude-agent-sdk", () => ({
  query: (args: { options?: { forkSession?: boolean } }) =>
    args.options?.forkSession === true
      ? forkQueryMock(args)
      : sessionQueryMock(args),
  createSdkMcpServer: vi.fn(() => ({})),
  tool: vi.fn((_name, _desc, _schema, handler) => handler),
}));

import { handleLine } from "../bridge.js";

type Harness = ReturnType<typeof createBridgeJsonRpcTestHarness>;

interface QueryCall {
  prompt: AsyncIterable<SDKUserMessage> | string;
  options: Record<string, unknown>;
}

interface ControlledQuery {
  emit(message: SDKMessage): void;
  close: ReturnType<typeof vi.fn>;
  [key: string]: unknown;
  [Symbol.asyncIterator](): AsyncIterator<SDKMessage>;
}

function createControlledQuery(): ControlledQuery {
  const pending: IteratorResult<SDKMessage>[] = [];
  let wake: ((result: IteratorResult<SDKMessage>) => void) | undefined;
  const push = (result: IteratorResult<SDKMessage>): void => {
    if (wake) {
      const resolve = wake;
      wake = undefined;
      resolve(result);
      return;
    }
    pending.push(result);
  };
  return {
    emit: (message) => push({ value: message, done: false }),
    close: vi.fn(() => push({ value: undefined, done: true })),
    initializationResult: vi
      .fn()
      .mockResolvedValue({ account: {}, models: [] }),
    applyFlagSettings: vi.fn().mockResolvedValue(undefined),
    setModel: vi.fn().mockResolvedValue(undefined),
    setPermissionMode: vi.fn().mockResolvedValue(undefined),
    supportedCommands: vi.fn().mockResolvedValue([]),
    mcpServerStatus: vi.fn().mockResolvedValue([]),
    getContextUsage: vi.fn().mockResolvedValue(null),
    interrupt: vi.fn().mockResolvedValue(undefined),
    stopTask: vi.fn().mockResolvedValue(undefined),
    [Symbol.asyncIterator]: () => ({
      next: () => {
        const next = pending.shift();
        if (next) return Promise.resolve(next);
        return new Promise((resolve) => {
          wake = resolve;
        });
      },
      return: async () => ({ value: undefined, done: true }),
    }),
  };
}

const sessionCalls: QueryCall[] = [];
const sessionQueries: ControlledQuery[] = [];
const suggestionCalls: QueryCall[] = [];
const suggestionQueries: ControlledQuery[] = [];

function usage() {
  return {
    cache_creation: {
      ephemeral_1h_input_tokens: 0,
      ephemeral_5m_input_tokens: 0,
    },
    cache_creation_input_tokens: 10,
    cache_read_input_tokens: 4000,
    fallback_credit: null,
    inference_geo: "",
    input_tokens: 200,
    iterations: [],
    output_tokens: 7,
    output_tokens_details: { thinking_tokens: 0 },
    server_tool_use: { web_fetch_requests: 0, web_search_requests: 0 },
    service_tier: "standard",
    speed: "standard",
  };
}

function init(sessionId: string, apiKeySource = "none"): SDKMessage {
  return {
    type: "system",
    subtype: "init",
    apiKeySource,
    claude_code_version: "2.1.322",
    cwd: "/tmp/worktree",
    tools: [],
    mcp_servers: [],
    model: "claude-opus-5-5",
    permissionMode: "default",
    slash_commands: [],
    output_style: "default",
    skills: [],
    plugins: [],
    uuid: randomUUID(),
    session_id: sessionId,
  } as SDKMessage;
}

function rateLimit(
  sessionId: string,
  info: Record<string, unknown> = { status: "allowed" },
): SDKMessage {
  return {
    type: "rate_limit_event",
    rate_limit_info: info,
    uuid: randomUUID(),
    session_id: sessionId,
  } as SDKMessage;
}

function assistant(sessionId: string, uuid: string): SDKMessage {
  return {
    type: "assistant",
    message: {
      id: `message-${uuid}`,
      type: "message",
      role: "assistant",
      container: null,
      content: [{ type: "text", text: "done", citations: null }],
      context_management: null,
      diagnostics: null,
      model: "claude-opus-5-5",
      stop_details: null,
      stop_reason: "end_turn",
      stop_sequence: null,
      usage: usage(),
    },
    parent_tool_use_id: null,
    uuid,
    session_id: sessionId,
  } as SDKMessage;
}

function result(sessionId: string, text = "ok"): SDKMessage {
  return {
    type: "result",
    subtype: "success",
    duration_ms: 1,
    duration_api_ms: 1,
    is_error: false,
    num_turns: 1,
    result: text,
    stop_reason: "end_turn",
    total_cost_usd: 0,
    usage: usage(),
    modelUsage: {},
    permission_denials: [],
    uuid: randomUUID(),
    session_id: sessionId,
  } as SDKMessage;
}

function nativeSuggestion(sessionId: string, suggestion: string): SDKMessage {
  return {
    type: "prompt_suggestion",
    suggestion,
    uuid: randomUUID(),
    session_id: sessionId,
  } as SDKMessage;
}

function options(promptSuggestions: boolean, model?: string): JsonValue {
  return {
    permissionMode: "accept-edits",
    permissionScope: "workspace",
    approvalReviewer: "user",
    permissionEscalation: "ask",
    instructions: "test",
    ...(model !== undefined ? { model } : {}),
    providerOptions: {
      workflowsEnabled: false,
      ...(promptSuggestions ? { promptSuggestions: true } : {}),
    },
  };
}

let nextRequestId = 1;

async function request(
  bridge: Harness,
  method: string,
  params: Record<string, JsonValue>,
): Promise<BridgeJsonRpcOutputMessage> {
  const id = nextRequestId;
  nextRequestId += 1;
  bridge.sendRequest(id, method, params);
  return bridge.waitForResponse(id);
}

async function startThread(bridge: Harness, threadId: string): Promise<string> {
  const response = await request(bridge, "thread/start", {
    cwd: "/tmp/worktree",
    instructionMode: "append",
    options: options(false),
    threadId,
  });
  const value = response.result;
  if (
    typeof value !== "object" ||
    value === null ||
    Array.isArray(value) ||
    typeof value.providerThreadId !== "string"
  ) {
    throw new Error("Expected a provider thread id");
  }
  return value.providerThreadId;
}

async function runTurn(
  bridge: Harness,
  args: {
    threadId: string;
    providerThreadId: string;
    armed: boolean;
    model?: string;
  },
): Promise<{ query: ControlledQuery; call: QueryCall }> {
  const id = nextRequestId;
  nextRequestId += 1;
  bridge.sendRequest(id, "turn/start", {
    threadId: args.threadId,
    providerThreadId: args.providerThreadId,
    clientRequestId: "creq_abcdefghjk",
    input: [{ type: "text", text: "next step" }],
    options: options(args.armed, args.model),
  });
  await vi.waitFor(() => expect(sessionQueries.length).toBeGreaterThan(0));
  const call = sessionCalls.at(-1)!;
  const query = sessionQueries.at(-1)!;
  if (typeof call.prompt !== "string") {
    await call.prompt[Symbol.asyncIterator]().next();
  }
  await bridge.waitForResponse(id);
  return { query, call };
}

function completeTurn(
  query: ControlledQuery,
  providerThreadId: string,
  turnId: string,
  limit: Record<string, unknown> = { status: "allowed" },
  apiKeySource = "none",
): void {
  query.emit(init(providerThreadId, apiKeySource));
  query.emit(rateLimit(providerThreadId, limit));
  query.emit(assistant(providerThreadId, turnId));
  query.emit(result(providerThreadId));
}

function sample(
  bridge: Harness,
  args: { threadId: string; providerThreadId: string; turnId: string },
): Promise<BridgeJsonRpcOutputMessage> {
  return request(bridge, "thread/promptSuggestion/sample", {
    threadId: args.threadId,
    providerThreadId: args.providerThreadId,
    expectedProviderTurnId: args.turnId,
    prompt: "Predict the human user's next message.",
  });
}

function errorMessage(message: BridgeJsonRpcOutputMessage): string {
  const error = message.error;
  return typeof error === "object" && error !== null && "message" in error
    ? String(error.message)
    : "";
}

async function settle(bridge: Harness): Promise<void> {
  await bridge.flushWork();
  await new Promise((resolve) => setTimeout(resolve, 0));
}

beforeEach(() => {
  vi.clearAllMocks();
  sessionCalls.length = 0;
  sessionQueries.length = 0;
  suggestionCalls.length = 0;
  suggestionQueries.length = 0;
  sessionQueryMock.mockImplementation((args: QueryCall) => {
    const query = createControlledQuery();
    sessionCalls.push(args);
    sessionQueries.push(query);
    return query;
  });
  forkQueryMock.mockImplementation((args: QueryCall) => {
    const query = createControlledQuery();
    if (args.options.maxTurns === 1) {
      suggestionCalls.push(args);
      suggestionQueries.push(query);
    }
    return query;
  });
});

describe("Claude Code next-message suggestions", () => {
  it("arms native suggestions only for a requested turn, then returns that turn's own suggestion without a model call", async () => {
    const bridge = createBridgeJsonRpcTestHarness(handleLine);
    const threadId = "thread-native-capture";
    const providerThreadId = await startThread(bridge, threadId);

    const first = await runTurn(bridge, {
      threadId,
      providerThreadId,
      armed: true,
    });
    expect(first.call.options.promptSuggestions).toBe(false);
    completeTurn(first.query, providerThreadId, "turn-a");
    await settle(bridge);

    const second = await runTurn(bridge, {
      threadId,
      providerThreadId,
      armed: true,
    });
    expect(sessionCalls).toHaveLength(2);
    expect(second.call.options).toMatchObject({
      promptSuggestions: true,
      resume: providerThreadId,
    });
    second.query.emit(assistant(providerThreadId, "turn-b"));
    second.query.emit(result(providerThreadId));
    second.query.emit(nativeSuggestion(providerThreadId, "now run the tests"));
    await settle(bridge);

    const answer = await sample(bridge, {
      threadId,
      providerThreadId,
      turnId: "turn-b",
    });
    expect(answer.result).toMatchObject({
      sourceTurnId: "turn-b",
      text: "now run the tests",
      inputTokens: 0,
      cachedInputTokens: 0,
      outputTokens: 0,
    });
    expect(suggestionCalls).toHaveLength(0);
  });

  it("waits a bounded time for the native suggestion and answers once it lands", async () => {
    const bridge = createBridgeJsonRpcTestHarness(handleLine);
    const threadId = "thread-native-wait";
    const providerThreadId = await startThread(bridge, threadId);
    const first = await runTurn(bridge, {
      threadId,
      providerThreadId,
      armed: true,
    });
    completeTurn(first.query, providerThreadId, "turn-a");
    await settle(bridge);
    const second = await runTurn(bridge, {
      threadId,
      providerThreadId,
      armed: true,
    });
    second.query.emit(assistant(providerThreadId, "turn-b"));
    second.query.emit(result(providerThreadId));
    await settle(bridge);

    const pending = sample(bridge, {
      threadId,
      providerThreadId,
      turnId: "turn-b",
    });
    await settle(bridge);
    second.query.emit(nativeSuggestion(providerThreadId, "ship it"));
    await expect(pending).resolves.toMatchObject({
      result: { sourceTurnId: "turn-b", text: "ship it" },
    });
    expect(suggestionCalls).toHaveLength(0);
  });

  it("turns native suggestions off before a non-owner turn runs and drops a stray suggestion", async () => {
    const bridge = createBridgeJsonRpcTestHarness(handleLine);
    const threadId = "thread-native-non-owner";
    const providerThreadId = await startThread(bridge, threadId);
    const first = await runTurn(bridge, {
      threadId,
      providerThreadId,
      armed: true,
    });
    completeTurn(first.query, providerThreadId, "turn-a");
    await settle(bridge);
    const owner = await runTurn(bridge, {
      threadId,
      providerThreadId,
      armed: true,
    });
    expect(owner.call.options.promptSuggestions).toBe(true);
    owner.query.emit(assistant(providerThreadId, "turn-b"));
    owner.query.emit(result(providerThreadId));
    await settle(bridge);

    const worker = await runTurn(bridge, {
      threadId,
      providerThreadId,
      armed: false,
    });
    expect(sessionCalls).toHaveLength(3);
    expect(worker.call.options.promptSuggestions).toBe(false);
    worker.query.emit(assistant(providerThreadId, "turn-c"));
    worker.query.emit(result(providerThreadId));
    worker.query.emit(nativeSuggestion(providerThreadId, "should never show"));
    await settle(bridge);

    const stale = await sample(bridge, {
      threadId,
      providerThreadId,
      turnId: "turn-b",
    });
    expect(errorMessage(stale)).toMatch(/^stale:/u);
  });

  it("answers a stale turn with stale and never returns a suggestion that landed after a newer turn started", async () => {
    const bridge = createBridgeJsonRpcTestHarness(handleLine);
    const threadId = "thread-native-stale";
    const providerThreadId = await startThread(bridge, threadId);
    const first = await runTurn(bridge, {
      threadId,
      providerThreadId,
      armed: true,
    });
    completeTurn(first.query, providerThreadId, "turn-a");
    await settle(bridge);
    const second = await runTurn(bridge, {
      threadId,
      providerThreadId,
      armed: true,
    });
    second.query.emit(assistant(providerThreadId, "turn-b"));
    second.query.emit(result(providerThreadId));
    await settle(bridge);

    const pending = sample(bridge, {
      threadId,
      providerThreadId,
      turnId: "turn-b",
    });
    await settle(bridge);
    await runTurn(bridge, { threadId, providerThreadId, armed: true });
    second.query.emit(nativeSuggestion(providerThreadId, "too late"));
    const answer = await pending;
    expect(answer.result).toMatchObject({ text: null });

    const old = await sample(bridge, {
      threadId,
      providerThreadId,
      turnId: "turn-a",
    });
    expect(errorMessage(old)).toMatch(/^(stale|busy):/u);
  });

  it.each([
    {
      label: "an API key session",
      apiKeySource: "ANTHROPIC_API_KEY",
      limit: { status: "allowed" },
      model: undefined,
      reason: "api-key",
    },
    {
      label: "extra usage in use",
      apiKeySource: "none",
      limit: { status: "allowed", isUsingOverage: true },
      model: undefined,
      reason: "overage-in-use",
    },
    {
      label: "a near-limit warning",
      apiKeySource: "none",
      limit: { status: "allowed_warning" },
      model: undefined,
      reason: "rate-limit-allowed_warning",
    },
    {
      label: "a Fable model",
      apiKeySource: "none",
      limit: { status: "allowed" },
      model: "claude-fable-5-2",
      reason: "fable-model",
    },
  ])(
    "keeps native suggestions off and refuses Button for $label",
    async ({ apiKeySource, limit, model, reason }) => {
      const bridge = createBridgeJsonRpcTestHarness(handleLine);
      const threadId = `thread-refuse-${reason}`;
      const providerThreadId = await startThread(bridge, threadId);
      const first = await runTurn(bridge, {
        threadId,
        providerThreadId,
        armed: true,
        ...(model !== undefined ? { model } : {}),
      });
      completeTurn(
        first.query,
        providerThreadId,
        "turn-a",
        limit,
        apiKeySource,
      );
      await settle(bridge);

      const owner = await runTurn(bridge, {
        threadId,
        providerThreadId,
        armed: true,
        ...(model !== undefined ? { model } : {}),
      });
      expect(sessionCalls).toHaveLength(1);
      expect(owner.call.options.promptSuggestions).toBe(false);
      owner.query.emit(assistant(providerThreadId, "turn-b"));
      owner.query.emit(result(providerThreadId));
      await settle(bridge);

      const buttonTurn = await runTurn(bridge, {
        threadId,
        providerThreadId,
        armed: false,
        ...(model !== undefined ? { model } : {}),
      });
      buttonTurn.query.emit(assistant(providerThreadId, "turn-c"));
      buttonTurn.query.emit(result(providerThreadId));
      await settle(bridge);
      const refused = await sample(bridge, {
        threadId,
        providerThreadId,
        turnId: "turn-c",
      });
      expect(errorMessage(refused)).toBe(`usage: ${reason}`);
      expect(suggestionCalls).toHaveLength(0);
    },
  );

  it("refuses Button before any rate-limit information has arrived", async () => {
    const bridge = createBridgeJsonRpcTestHarness(handleLine);
    const threadId = "thread-refuse-unknown-limits";
    const providerThreadId = await startThread(bridge, threadId);
    const turn = await runTurn(bridge, {
      threadId,
      providerThreadId,
      armed: false,
    });
    turn.query.emit(init(providerThreadId));
    turn.query.emit(assistant(providerThreadId, "turn-a"));
    turn.query.emit(result(providerThreadId));
    await settle(bridge);
    const refused = await sample(bridge, {
      threadId,
      providerThreadId,
      turnId: "turn-a",
    });
    expect(errorMessage(refused)).toBe("usage: rate-limit-unknown");
    expect(suggestionCalls).toHaveLength(0);
  });

  it("answers Button with one isolated, unsaved, tool-free request on the session's model", async () => {
    const bridge = createBridgeJsonRpcTestHarness(handleLine);
    const threadId = "thread-button";
    const providerThreadId = await startThread(bridge, threadId);
    const turn = await runTurn(bridge, {
      threadId,
      providerThreadId,
      armed: false,
      model: "claude-opus-5-5",
    });
    completeTurn(turn.query, providerThreadId, "turn-a");
    await settle(bridge);

    const pending = sample(bridge, {
      threadId,
      providerThreadId,
      turnId: "turn-a",
    });
    await vi.waitFor(() => expect(suggestionQueries).toHaveLength(1));
    const call = suggestionCalls[0]!;
    expect(call.prompt).toBe("Predict the human user's next message.");
    expect(call.options).toMatchObject({
      resume: providerThreadId,
      forkSession: true,
      persistSession: false,
      promptSuggestions: false,
      maxTurns: 1,
      model: "claude-opus-5-5",
      settings: expect.objectContaining({ disableAllHooks: true }),
    });
    expect(call.options.canUseTool).toEqual(expect.any(Function));
    suggestionQueries[0]!.emit(result(providerThreadId, "run the tests"));
    await expect(pending).resolves.toMatchObject({
      result: {
        sourceTurnId: "turn-a",
        text: "run the tests",
        inputTokens: 4210,
        cachedInputTokens: 4000,
        outputTokens: 7,
      },
    });
    expect(sessionCalls).toHaveLength(1);
  });

  it("fails Button when the isolated request tries a tool, and denies the tool", async () => {
    const bridge = createBridgeJsonRpcTestHarness(handleLine);
    const threadId = "thread-button-tool";
    const providerThreadId = await startThread(bridge, threadId);
    const turn = await runTurn(bridge, {
      threadId,
      providerThreadId,
      armed: false,
    });
    completeTurn(turn.query, providerThreadId, "turn-a");
    await settle(bridge);

    const pending = sample(bridge, {
      threadId,
      providerThreadId,
      turnId: "turn-a",
    });
    await vi.waitFor(() => expect(suggestionQueries).toHaveLength(1));
    const canUseTool = suggestionCalls[0]!.options.canUseTool as (
      name: string,
      input: Record<string, unknown>,
    ) => Promise<{ behavior: string }>;
    await expect(canUseTool("Bash", { command: "ls" })).resolves.toMatchObject({
      behavior: "deny",
    });
    suggestionQueries[0]!.emit(result(providerThreadId, "run the tests"));
    expect(errorMessage(await pending)).toMatch(/^provider:/u);
    expect(suggestionQueries[0]!.close).toHaveBeenCalled();
  });
});
