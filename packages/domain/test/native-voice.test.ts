import { describe, expect, it } from "vitest";
import { attachesOriginalRecording, isGemini4Model } from "../src/index.js";

describe("isGemini4Model", () => {
  it.each([
    "gemini-4-neon",
    "gemini-4-carbon",
    "gemini-4-hydrogen",
    "gemini-4-argon",
    "gemini-4-neon-high",
    "gemini-4-hydrogen-xhigh",
    "gemini-pro-orchestrator",
    "gemini-pro-orchestrator-neon",
    "gemini-pro-orchestrator-argon",
  ])("accepts %s", (model) => {
    expect(isGemini4Model(model)).toBe(true);
  });

  it.each([
    undefined,
    "",
    "default",
    "gemini-3.8-flash",
    "gemini-3.8-flash-high",
    "gemini-4",
    "gemini-4-",
    "gemini-4-neon-turbo",
    "gemini-pro-orchestrator-neon-high",
    "claude-opus-5-5-high",
    "claude-sonnet-5-5",
    "gpt-oss-120b-medium",
    "xgemini-4-neon",
  ])("rejects %s", (model) => {
    expect(isGemini4Model(model)).toBe(false);
  });
});

describe("attachesOriginalRecording", () => {
  it.each([
    ["codex", "gpt-6.3-astra", true],
    ["codex", "gpt-6-astra", false],
    ["codex", "gemini-4-neon", false],
    ["acp-antigravity", "gemini-4-neon", true],
    ["acp-antigravity", "gemini-pro-orchestrator", true],
    ["acp-antigravity", "gemini-3.8-flash", false],
    ["acp-antigravity", "claude-opus-5-5", false],
    ["acp-antigravity", "gpt-6.3-astra", false],
    ["acp-antigravity", undefined, false],
    ["acp-gemini", "gemini-4-neon", false],
    ["claude-code", "gemini-4-neon", false],
    [undefined, "gemini-4-neon", false],
  ] as const)("%s + %s -> %s", (provider, model, expected) => {
    expect(attachesOriginalRecording({ provider, model })).toBe(expected);
  });
});
