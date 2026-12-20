import { randomUUID } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type {
  SDKMessage,
  SDKUserMessage,
} from "@anthropic-ai/claude-agent-sdk";
import type { JsonValue } from "@get-bb/plugin-sdk/provider-bridge";
import { experimental_createBridgeJsonRpcTestHarness as createBridgeJsonRpcTestHarness } from "@get-bb/plugin-sdk/provider-bridge/testing";
import type { BridgeJsonRpcOutputMessage } from "@get-bb/plugin-sdk/provider-bridge/testing";

const { sessionQueryMock, forkQueryMock, mcpConfig } = vi.hoisted(() => ({
  sessionQueryMock: vi.fn(),
  forkQueryMock: vi.fn(),
  mcpConfig: { managed: false },
}));

vi.mock("../managed-mcp-config.js", () => ({
  strictMcpConfigUnlessManaged: () =>
    mcpConfig.managed ? {} : { strictMcpConfig: true as const },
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

function init(
  sessionId: string,
  apiKeySource = "none",
  model = "claude-opus-5-5",
): SDKMessage {
  return {
    type: "system",
    subtype: "init",
    apiKeySource,
    claude_code_version: "2.1.322",
    cwd: "/tmp/worktree",
    tools: [],
    mcp_servers: [],
    model,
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

function options(model?: string): JsonValue {
  return {
    permissionMode: "accept-edits",
    permissionScope: "workspace",
    approvalReviewer: "user",
    permissionEscalation: "ask",
    instructions: "test",
    ...(model !== undefined ? { model } : {}),
    providerOptions: { workflowsEnabled: false },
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
    options: options(),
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
    options: options(args.model),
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
  mcpConfig.managed = false;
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
  it("answers a sample with one isolated, unsaved, tool-free fork and leaves the live session alone", async () => {
    const bridge = createBridgeJsonRpcTestHarness(handleLine);
    const threadId = "thread-isolated";
    const providerThreadId = await startThread(bridge, threadId);
    const turn = await runTurn(bridge, {
      threadId,
      providerThreadId,
      model: "claude-opus-5-5",
    });
    expect(turn.call.options).not.toHaveProperty("promptSuggestions");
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
      permissionMode: "default",
      strictMcpConfig: true,
      settings: expect.objectContaining({ disableAllHooks: true }),
      hooks: {
        PreToolUse: [expect.objectContaining({ onFailure: "block" })],
      },
    });
    expect(call.options).not.toHaveProperty("sessionId");
    expect(call.options).not.toHaveProperty("allowDangerouslySkipPermissions");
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
    expect(suggestionQueries[0]!.close).toHaveBeenCalled();
    expect(sessionCalls).toHaveLength(1);
    expect(turn.query.close).not.toHaveBeenCalled();
    expect(turn.query.interrupt).not.toHaveBeenCalled();
    expect(turn.query.applyFlagSettings).not.toHaveBeenCalled();
  });

  it("forks again for each later turn, with no session restart in between", async () => {
    const bridge = createBridgeJsonRpcTestHarness(handleLine);
    const threadId = "thread-each-turn";
    const providerThreadId = await startThread(bridge, threadId);
    const first = await runTurn(bridge, { threadId, providerThreadId });
    completeTurn(first.query, providerThreadId, "turn-a");
    await settle(bridge);
    const one = sample(bridge, {
      threadId,
      providerThreadId,
      turnId: "turn-a",
    });
    await vi.waitFor(() => expect(suggestionQueries).toHaveLength(1));
    suggestionQueries[0]!.emit(result(providerThreadId, "first"));
    await expect(one).resolves.toMatchObject({ result: { text: "first" } });

    const second = await runTurn(bridge, { threadId, providerThreadId });
    second.query.emit(assistant(providerThreadId, "turn-b"));
    second.query.emit(result(providerThreadId));
    await settle(bridge);
    const two = sample(bridge, {
      threadId,
      providerThreadId,
      turnId: "turn-b",
    });
    await vi.waitFor(() => expect(suggestionQueries).toHaveLength(2));
    suggestionQueries[1]!.emit(result(providerThreadId, "second"));
    await expect(two).resolves.toMatchObject({
      result: { sourceTurnId: "turn-b", text: "second" },
    });
    expect(sessionCalls).toHaveLength(1);
  });

  it("fails the sample when the fork tries a tool, and denies the tool", async () => {
    const bridge = createBridgeJsonRpcTestHarness(handleLine);
    const threadId = "thread-tool";
    const providerThreadId = await startThread(bridge, threadId);
    const turn = await runTurn(bridge, { threadId, providerThreadId });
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

  it("answers stale for an older turn, and busy while a turn is open", async () => {
    const bridge = createBridgeJsonRpcTestHarness(handleLine);
    const threadId = "thread-stale";
    const providerThreadId = await startThread(bridge, threadId);
    const first = await runTurn(bridge, { threadId, providerThreadId });
    completeTurn(first.query, providerThreadId, "turn-a");
    await settle(bridge);

    const second = await runTurn(bridge, { threadId, providerThreadId });
    second.query.emit(assistant(providerThreadId, "turn-b"));
    await settle(bridge);
    const busy = await sample(bridge, {
      threadId,
      providerThreadId,
      turnId: "turn-a",
    });
    expect(errorMessage(busy)).toMatch(/^busy:/u);

    second.query.emit(result(providerThreadId));
    await settle(bridge);
    const stale = await sample(bridge, {
      threadId,
      providerThreadId,
      turnId: "turn-a",
    });
    expect(errorMessage(stale)).toMatch(/^stale:/u);
    expect(suggestionQueries).toHaveLength(0);
  });

  it("never returns a fork's answer once a newer turn has started", async () => {
    const bridge = createBridgeJsonRpcTestHarness(handleLine);
    const threadId = "thread-late";
    const providerThreadId = await startThread(bridge, threadId);
    const first = await runTurn(bridge, { threadId, providerThreadId });
    completeTurn(first.query, providerThreadId, "turn-a");
    await settle(bridge);

    const pending = sample(bridge, {
      threadId,
      providerThreadId,
      turnId: "turn-a",
    });
    await vi.waitFor(() => expect(suggestionQueries).toHaveLength(1));
    await runTurn(bridge, { threadId, providerThreadId });
    suggestionQueries[0]!.emit(result(providerThreadId, "too late"));
    const answer = await pending;
    expect(answer.result).toBeUndefined();
    expect(errorMessage(answer)).toMatch(/^canceled:/u);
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
      label: "an overage rate-limit window",
      apiKeySource: "none",
      limit: { status: "allowed", rateLimitType: "overage" },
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
      label: "a rejected rate limit",
      apiKeySource: "none",
      limit: { status: "rejected" },
      model: undefined,
      reason: "rate-limit-rejected",
    },
    {
      label: "a Fable model",
      apiKeySource: "none",
      limit: { status: "allowed" },
      model: "claude-fable-5-2",
      reason: "fable-model",
    },
  ])(
    "refuses $label without a model call",
    async ({ apiKeySource, limit, model, reason }) => {
      const bridge = createBridgeJsonRpcTestHarness(handleLine);
      const threadId = `thread-refuse-${reason}-${apiKeySource}-${String(limit.rateLimitType)}`;
      const providerThreadId = await startThread(bridge, threadId);
      const turn = await runTurn(bridge, {
        threadId,
        providerThreadId,
        ...(model !== undefined ? { model } : {}),
      });
      completeTurn(turn.query, providerThreadId, "turn-a", limit, apiKeySource);
      await settle(bridge);
      const refused = await sample(bridge, {
        threadId,
        providerThreadId,
        turnId: "turn-a",
      });
      expect(errorMessage(refused)).toBe(`usage: ${reason}`);
      expect(suggestionQueries).toHaveLength(0);
    },
  );

  it("refuses before any rate-limit information has arrived", async () => {
    const bridge = createBridgeJsonRpcTestHarness(handleLine);
    const threadId = "thread-refuse-unknown-limits";
    const providerThreadId = await startThread(bridge, threadId);
    const turn = await runTurn(bridge, { threadId, providerThreadId });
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
    expect(suggestionQueries).toHaveLength(0);
  });
it("refuses when the session's init reports a Fable model, whatever the configured model", async () => {
    const bridge = createBridgeJsonRpcTestHarness(handleLine);
    const threadId = "thread-refuse-observed-fable";
    const providerThreadId = await startThread(bridge, threadId);
    const turn = await runTurn(bridge, {
      threadId,
      providerThreadId,
      model: "opus",
    });
    turn.query.emit(init(providerThreadId, "none", "claude-fable-5-2"));
    turn.query.emit(rateLimit(providerThreadId));
    turn.query.emit(assistant(providerThreadId, "turn-a"));
    turn.query.emit(result(providerThreadId));
    await settle(bridge);
    const refused = await sample(bridge, {
      threadId,
      providerThreadId,
      turnId: "turn-a",
    });
    expect(errorMessage(refused)).toBe("usage: fable-model");
    expect(suggestionQueries).toHaveLength(0);
  });

  it("refuses when managed MCP configuration rules out an isolated fork", async () => {
    mcpConfig.managed = true;
    const bridge = createBridgeJsonRpcTestHarness(handleLine);
    const threadId = "thread-refuse-managed-mcp";
    const providerThreadId = await startThread(bridge, threadId);
    const turn = await runTurn(bridge, { threadId, providerThreadId });
    completeTurn(turn.query, providerThreadId, "turn-a");
    await settle(bridge);
    const refused = await sample(bridge, {
      threadId,
      providerThreadId,
      turnId: "turn-a",
    });
    expect(errorMessage(refused)).toBe("usage: mcp-not-isolated");
    expect(suggestionQueries).toHaveLength(0);
  });

  it("keeps the source open through a task-notification result before the human response", async () => {
    const bridge = createBridgeJsonRpcTestHarness(handleLine);
    const threadId = "thread-task-notification";
    const providerThreadId = await startThread(bridge, threadId);
    const turn = await runTurn(bridge, { threadId, providerThreadId });
    turn.query.emit(init(providerThreadId));
    turn.query.emit(rateLimit(providerThreadId));
    turn.query.emit({
      ...result(providerThreadId, ""),
      origin: { kind: "task-notification" },
    } as SDKMessage);
    turn.query.emit(assistant(providerThreadId, "turn-a"));
    turn.query.emit(result(providerThreadId));
    await settle(bridge);
    const pending = sample(bridge, {
      threadId,
      providerThreadId,
      turnId: "turn-a",
    });
    await vi.waitFor(() => expect(suggestionQueries).toHaveLength(1));
    suggestionQueries[0]!.emit(result(providerThreadId, "ship it"));
    await expect(pending).resolves.toMatchObject({
      result: { sourceTurnId: "turn-a", text: "ship it" },
    });
  });

  it("cancels a fork when the live stream ends, and a new session starts with no usage evidence", async () => {
    const bridge = createBridgeJsonRpcTestHarness(handleLine);
    const threadId = "thread-stream-ended";
    const providerThreadId = await startThread(bridge, threadId);
    const turn = await runTurn(bridge, { threadId, providerThreadId });
    completeTurn(turn.query, providerThreadId, "turn-a");
    await settle(bridge);

    const pending = sample(bridge, {
      threadId,
      providerThreadId,
      turnId: "turn-a",
    });
    await vi.waitFor(() => expect(suggestionQueries).toHaveLength(1));
    (turn.query.close as () => void)();
    await settle(bridge);
    suggestionQueries[0]!.emit(result(providerThreadId, "too late"));
    const answer = await pending;
    expect(answer.result).toBeUndefined();
    expect(errorMessage(answer)).toMatch(/^canceled:/u);

    const id = nextRequestId;
    nextRequestId += 1;
    bridge.sendRequest(id, "turn/start", {
      threadId,
      providerThreadId,
      clientRequestId: "creq_bcdefghjkm",
      input: [{ type: "text", text: "next step" }],
      options: options(),
    });
    await vi.waitFor(() => expect(sessionQueries).toHaveLength(2));
    const call = sessionCalls[1]!;
    if (typeof call.prompt !== "string") {
      await call.prompt[Symbol.asyncIterator]().next();
    }
    await bridge.waitForResponse(id);
    const replacement = sessionQueries[1]!;
    replacement.emit(assistant(providerThreadId, "turn-b"));
    replacement.emit(result(providerThreadId));
    await settle(bridge);
    const refused = await sample(bridge, {
      threadId,
      providerThreadId,
      turnId: "turn-b",
    });
    expect(errorMessage(refused)).toBe("usage: model-unknown");
    expect(suggestionQueries).toHaveLength(1);
  });
it("skips a task-notification result in the fork and answers with the prompt's own result", async () => {
    const bridge = createBridgeJsonRpcTestHarness(handleLine);
    const threadId = "thread-fork-task-notification";
    const providerThreadId = await startThread(bridge, threadId);
    const turn = await runTurn(bridge, { threadId, providerThreadId });
    completeTurn(turn.query, providerThreadId, "turn-a");
    await settle(bridge);
    const pending = sample(bridge, {
      threadId,
      providerThreadId,
      turnId: "turn-a",
    });
    await vi.waitFor(() => expect(suggestionQueries).toHaveLength(1));
    suggestionQueries[0]!.emit({
      ...result(providerThreadId, "background task finished"),
      origin: { kind: "task-notification" },
    } as SDKMessage);
    suggestionQueries[0]!.emit(result(providerThreadId, "open the PR"));
    await expect(pending).resolves.toMatchObject({
      result: { sourceTurnId: "turn-a", text: "open the PR" },
    });
  });

  it("refuses while a changed environment waits for the session rebuild", async () => {
    const bridge = createBridgeJsonRpcTestHarness(handleLine);
    const threadId = "thread-env-changed";
    const providerThreadId = await startThread(bridge, threadId);
    const turn = await runTurn(bridge, { threadId, providerThreadId });
    completeTurn(turn.query, providerThreadId, "turn-a");
    await settle(bridge);

    const applyFlagSettings = turn.query.applyFlagSettings as ReturnType<
      typeof vi.fn
    >;
    applyFlagSettings.mockRejectedValueOnce(new Error("settings refused"));
    const failed = await request(bridge, "turn/start", {
      threadId,
      providerThreadId,
      clientRequestId: "creq_cdefghjkmn",
      input: [{ type: "text", text: "next step" }],
      options: options(),
      additionalWorkspaceWriteRoots: ["/tmp/other-root"],
      config: { envVars: { ANTHROPIC_API_KEY: "test-placeholder" } },
    });
    expect(failed.error).toBeDefined();
    expect(sessionQueries).toHaveLength(1);

    const refused = await sample(bridge, {
      threadId,
      providerThreadId,
      turnId: "turn-a",
    });
    expect(errorMessage(refused)).toBe("usage: session-changing");
    expect(suggestionQueries).toHaveLength(0);
  });
});
