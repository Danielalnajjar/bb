import type { query, SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import { describe, expect, it, vi } from "vitest";
import {
  buildPromptSuggestionOptions,
  observeClaudeUsage,
  promptSuggestionRefusal,
  PromptSuggestionRequestError,
  requestClaudePromptSuggestion,
  UNOBSERVED_USAGE,
  type ClaudeUsageObservation,
} from "./prompt-suggestion.js";

const allowed: ClaudeUsageObservation = {
  apiKeySource: "none",
  model: "claude-opus-5-5",
  rateLimit: { status: "allowed" },
};

describe("promptSuggestionRefusal", () => {
  it("allows a subscription session within its plan limits", () => {
    expect(
      promptSuggestionRefusal(allowed, "claude-opus-5-5", true),
    ).toBeNull();
    expect(promptSuggestionRefusal(allowed, null, true)).toBeNull();
  });

  it("allows a warning while the limiting window is under 90% used", () => {
    const warning: ClaudeUsageObservation = {
      ...allowed,
      rateLimit: {
        status: "allowed_warning",
        rateLimitType: "seven_day",
        utilization: 0.89,
        overageStatus: "rejected",
      },
    };
    expect(promptSuggestionRefusal(warning, null, true)).toBeNull();
  });

  it.each([
    {
      label: "no observed model",
      observation: { ...allowed, model: null },
      model: "claude-opus-5-5",
      reason: "model-unknown",
    },
    {
      label: "a configured Fable model",
      observation: allowed,
      model: "claude-fable-5-2",
      reason: "fable-model",
    },
    {
      label: "an observed Fable model behind a configured alias",
      observation: { ...allowed, model: "claude-fable-5-2" },
      model: "opus",
      reason: "fable-model",
    },
    {
      label: "MCP configuration that cannot be isolated",
      observation: allowed,
      model: "claude-opus-5-5",
      mcpIsolated: false,
      reason: "mcp-not-isolated",
    },
    {
      label: "an unknown auth source",
      observation: { ...allowed, apiKeySource: null },
      model: "claude-opus-5-5",
      reason: "auth-unknown",
    },
    {
      label: "an environment API key",
      observation: { ...allowed, apiKeySource: "ANTHROPIC_API_KEY" },
      model: "claude-opus-5-5",
      reason: "api-key",
    },
    {
      label: "an API key helper",
      observation: { ...allowed, apiKeySource: "apiKeyHelper" },
      model: "claude-opus-5-5",
      reason: "api-key",
    },
    {
      label: "missing rate-limit info",
      observation: { ...allowed, rateLimit: null },
      model: "claude-opus-5-5",
      reason: "rate-limit-unknown",
    },
    {
      label: "a warning without utilization",
      observation: { ...allowed, rateLimit: { status: "allowed_warning" } },
      model: "claude-opus-5-5",
      reason: "rate-limit-warning-utilization-unknown",
    },
    {
      label: "a warning with negative utilization",
      observation: {
        ...allowed,
        rateLimit: { status: "allowed_warning", utilization: -1 },
      },
      model: "claude-opus-5-5",
      reason: "rate-limit-warning-utilization-unknown",
    },
    {
      label: "an unrecognized rate-limit status",
      observation: { ...allowed, rateLimit: { status: "throttled now" } },
      model: "claude-opus-5-5",
      reason: "rate-limit-status-unknown",
    },
    {
      label: "a warning at 90% utilization",
      observation: {
        ...allowed,
        rateLimit: { status: "allowed_warning", utilization: 0.9 },
      },
      model: "claude-opus-5-5",
      reason: "rate-limit-warning-at-90%",
    },
    {
      label: "a warning while overage is in use",
      observation: {
        ...allowed,
        rateLimit: {
          status: "allowed_warning",
          utilization: 0.5,
          isUsingOverage: true,
        },
      },
      model: "claude-opus-5-5",
      reason: "overage-in-use",
    },
    {
      label: "a rejected rate limit",
      observation: { ...allowed, rateLimit: { status: "rejected" } },
      model: "claude-opus-5-5",
      reason: "rate-limit-rejected",
    },
    {
      label: "isUsingOverage",
      observation: {
        ...allowed,
        rateLimit: { status: "allowed", isUsingOverage: true },
      },
      model: "claude-opus-5-5",
      reason: "overage-in-use",
    },
    {
      label: "overageInUse",
      observation: {
        ...allowed,
        rateLimit: { status: "allowed", overageInUse: true },
      },
      model: "claude-opus-5-5",
      reason: "overage-in-use",
    },
    {
      label: "an overage rate-limit window",
      observation: {
        ...allowed,
        rateLimit: { status: "allowed", rateLimitType: "overage" },
      },
      model: "claude-opus-5-5",
      reason: "overage-in-use",
    },
  ])("refuses $label", ({ observation, model, mcpIsolated, reason }) => {
    expect(
      promptSuggestionRefusal(observation, model, mcpIsolated ?? true),
    ).toBe(reason);
  });
});

describe("observeClaudeUsage", () => {
  it("reads the auth source and model from init and keeps the latest rate limit", () => {
    const afterInit = observeClaudeUsage(UNOBSERVED_USAGE, {
      type: "system",
      subtype: "init",
      apiKeySource: "none",
      model: "claude-opus-5-5",
    } as unknown as SDKMessage);
    const afterFirst = observeClaudeUsage(afterInit, {
      type: "rate_limit_event",
      rate_limit_info: { status: "allowed" },
    } as unknown as SDKMessage);
    const afterSecond = observeClaudeUsage(afterFirst, {
      type: "rate_limit_event",
      rate_limit_info: { status: "allowed", isUsingOverage: true },
    } as unknown as SDKMessage);
    expect(afterSecond).toMatchObject({
      apiKeySource: "none",
      model: "claude-opus-5-5",
      rateLimit: { status: "allowed", isUsingOverage: true },
    });
    expect(promptSuggestionRefusal(afterSecond, "claude-opus-5-5", true)).toBe(
      "overage-in-use",
    );
  });

  it("clears an earlier allowed state when a usage message cannot be read", () => {
    const allowedState = observeClaudeUsage(
      observeClaudeUsage(UNOBSERVED_USAGE, {
        type: "system",
        subtype: "init",
        apiKeySource: "none",
        model: "claude-opus-5-5",
      } as unknown as SDKMessage),
      {
        type: "rate_limit_event",
        rate_limit_info: { status: "allowed" },
      } as unknown as SDKMessage,
    );
    const badLimit = observeClaudeUsage(allowedState, {
      type: "rate_limit_event",
      rate_limit_info: { isUsingOverage: true },
    } as unknown as SDKMessage);
    expect(badLimit.rateLimit).toBeNull();
    expect(promptSuggestionRefusal(badLimit, null, true)).toBe(
      "rate-limit-unknown",
    );
    const badInit = observeClaudeUsage(allowedState, {
      type: "system",
      subtype: "init",
    } as unknown as SDKMessage);
    expect(badInit).toMatchObject({ apiKeySource: null, model: null });
    for (const blank of ["", "   "]) {
      const blankModel = observeClaudeUsage(allowedState, {
        type: "system",
        subtype: "init",
        apiKeySource: "none",
        model: blank,
      } as unknown as SDKMessage);
      expect(blankModel.model).toBeNull();
      expect(promptSuggestionRefusal(blankModel, null, true)).toBe(
        "model-unknown",
      );
    }
    expect(promptSuggestionRefusal(badInit, "claude-opus-5-5", true)).toBe(
      "model-unknown",
    );
  });
});

describe("buildPromptSuggestionOptions", () => {
  it("never inherits bypass, loads plugins without their MCP servers and blocks on hook failure", () => {
    const options = buildPromptSuggestionOptions({
      sessionOptions: {
        cwd: "/tmp/worktree",
        systemPrompt: { type: "preset", preset: "claude_code" },
        allowBypassPermissions: true,
        permissionMode: "bypassPermissions",
        plugins: [{ type: "local", path: "/tmp/plugin" }],
      },
      providerSessionId: "session-1",
      model: "claude-opus-5-5",
      dynamicTools: [],
      abortController: new AbortController(),
      onToolAttempt: () => {},
    });
    expect(options).toMatchObject({
      permissionMode: "default",
      strictMcpConfig: true,
      plugins: [{ type: "local", path: "/tmp/plugin", skipMcpDiscovery: true }],
      hooks: { PreToolUse: [expect.objectContaining({ onFailure: "block" })] },
    });
    expect(options).not.toHaveProperty("allowDangerouslySkipPermissions");
  });
});

describe("requestClaudePromptSuggestion", () => {
  function hangingQuery() {
    const close = vi.fn();
    const runQuery = vi.fn(() => ({
      close,
      [Symbol.asyncIterator]: () => ({
        next: () => new Promise<IteratorResult<SDKMessage>>(() => {}),
      }),
    })) as unknown as typeof query;
    return { runQuery, close };
  }

  it("times out, closes the isolated session and reports timeout", async () => {
    const { runQuery, close } = hangingQuery();
    const pending = requestClaudePromptSuggestion({
      sessionOptions: {
        cwd: "/tmp/worktree",
        systemPrompt: { type: "preset", preset: "claude_code" },
        allowBypassPermissions: false,
      },
      providerSessionId: "session-1",
      model: "claude-opus-5-5",
      dynamicTools: [],
      prompt: "Predict the next message.",
      signal: new AbortController().signal,
      timeoutMs: 5,
      runQuery,
    });
    await expect(pending).rejects.toBeInstanceOf(PromptSuggestionRequestError);
    await expect(pending).rejects.toMatchObject({ code: "timeout" });
    expect(close).toHaveBeenCalled();
  });

  it("cleans up when the SDK throws while starting the fork", async () => {
    const runQuery = vi.fn(() => {
      throw new Error("spawn failed");
    }) as unknown as typeof query;
    const controller = new AbortController();
    const removeSpy = vi.spyOn(controller.signal, "removeEventListener");
    vi.useFakeTimers();
    try {
      await expect(
        requestClaudePromptSuggestion({
          sessionOptions: {
            cwd: "/tmp/worktree",
            systemPrompt: { type: "preset", preset: "claude_code" },
            allowBypassPermissions: false,
          },
          providerSessionId: "session-1",
          model: "claude-opus-5-5",
          dynamicTools: [],
          prompt: "Predict the next message.",
          signal: controller.signal,
          runQuery,
        }),
      ).rejects.toThrow("spawn failed");
      expect(vi.getTimerCount()).toBe(0);
      expect(removeSpy).toHaveBeenCalledWith("abort", expect.any(Function));
    } finally {
      vi.useRealTimers();
    }
  });

  it("returns null without an error when the caller cancels", async () => {
    const { runQuery, close } = hangingQuery();
    const controller = new AbortController();
    const pending = requestClaudePromptSuggestion({
      sessionOptions: {
        cwd: "/tmp/worktree",
        systemPrompt: { type: "preset", preset: "claude_code" },
        allowBypassPermissions: false,
      },
      providerSessionId: "session-1",
      model: "claude-opus-5-5",
      dynamicTools: [],
      prompt: "Predict the next message.",
      signal: controller.signal,
      runQuery,
    });
    controller.abort();
    await expect(pending).resolves.toBeNull();
    expect(close).toHaveBeenCalled();
  });
});
