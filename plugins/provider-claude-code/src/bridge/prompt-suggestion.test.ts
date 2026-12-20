import type { query, SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import { describe, expect, it, vi } from "vitest";
import {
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
    expect(promptSuggestionRefusal(allowed, "claude-opus-5-5")).toBeNull();
  });

  it.each([
    {
      label: "an unknown model",
      observation: allowed,
      model: null,
      reason: "model-unknown",
    },
    {
      label: "a Fable model",
      observation: allowed,
      model: "claude-fable-5-2",
      reason: "fable-model",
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
      label: "a near-limit warning",
      observation: { ...allowed, rateLimit: { status: "allowed_warning" } },
      model: "claude-opus-5-5",
      reason: "rate-limit-allowed_warning",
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
  ])("refuses $label", ({ observation, model, reason }) => {
    expect(promptSuggestionRefusal(observation, model)).toBe(reason);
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
    expect(promptSuggestionRefusal(afterSecond, "claude-opus-5-5")).toBe(
      "overage-in-use",
    );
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
