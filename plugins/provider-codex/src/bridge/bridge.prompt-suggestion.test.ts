import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { experimental_createBridgeJsonRpcTestHarness as createBridgeJsonRpcTestHarness } from "@get-bb/plugin-sdk/provider-bridge/testing";
import { z } from "zod";
import { handleLine } from "./bridge.js";
import {
  FULL_ACCESS_SESSION_OPTIONS,
  stubFakeCodexAppServer,
} from "./fake-codex-app-server-harness.js";

const THREAD_ID = "thr_prompt_suggestion_sample";
const PROMPT = "Predict the next message.";

let harness: ReturnType<typeof createBridgeJsonRpcTestHarness>;
let workspaceDir: string;
let requestLogPath: string;
let providerThreadId: string;

beforeEach(() => {
  workspaceDir = mkdtempSync(join(tmpdir(), "bb-codex-sample-ws-"));
  requestLogPath = join(workspaceDir, "requests.ndjson");
  harness = createBridgeJsonRpcTestHarness(handleLine);
});

afterEach(async () => {
  harness.sendRequest(995_001, "thread/stop", {
    threadId: THREAD_ID,
    providerThreadId,
    intent: "release",
    activeTurnId: null,
  });
  await harness.waitForResponse(995_001).catch(() => undefined);
  harness.restore();
  vi.unstubAllEnvs();
  rmSync(workspaceDir, { recursive: true, force: true });
});

function usage({
  usedPercent = 33,
  balance = "4723.4490850000",
  ...overrides
}: Record<string, unknown> = {}) {
  return {
    result: {
      rateLimits: {
        limitId: "codex",
        primary: { usedPercent, windowDurationMins: 10080 },
        secondary: null,
        credits: { hasCredits: true, unlimited: false, balance },
        planType: "pro",
        rateLimitReachedType: null,
        spendControlReached: false,
        ...overrides,
      },
      rateLimitsByLimitId: { codex: { primary: { usedPercent } } },
      ordinaryUsageAllowed: null,
    },
  };
}

function startFakeCodex(script: Record<string, unknown> = {}): void {
  const scriptPath = join(workspaceDir, "script.json");
  writeFileSync(
    scriptPath,
    JSON.stringify({ requestLogPath, rateLimitReads: [usage()], ...script }),
  );
  stubFakeCodexAppServer(scriptPath);
}

function loggedMethods(): string[] {
  return readFileSync(requestLogPath, "utf8")
    .trim()
    .split("\n")
    .map(
      (line) => z.object({ method: z.string() }).parse(JSON.parse(line)).method,
    );
}

function turnBoundaries(): string[] {
  return harness.messages
    .filter((message) => message.method === "thread/delta")
    .flatMap((message) => {
      const parsed = z
        .object({ deltas: z.array(z.unknown()) })
        .safeParse(message.params);
      return parsed.success ? parsed.data.deltas : [];
    })
    .flatMap((delta) => {
      const parsed = z
        .object({
          kind: z.literal("turn.boundary"),
          providerTurnId: z.string(),
        })
        .safeParse(delta);
      return parsed.success ? [parsed.data.providerTurnId] : [];
    });
}

async function waitFor(check: () => boolean, label: string): Promise<void> {
  const deadline = Date.now() + 15_000;
  while (!check()) {
    if (Date.now() > deadline)
      throw new Error(`Timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

async function startThread(
  options: typeof FULL_ACCESS_SESSION_OPTIONS & {
    envVars?: Record<string, string>;
  } = FULL_ACCESS_SESSION_OPTIONS,
): Promise<void> {
  harness.sendRequest(1, "thread/start", {
    threadId: THREAD_ID,
    cwd: workspaceDir,
    instructionMode: "append",
    options: { ...options },
  });
  providerThreadId = z
    .object({ providerThreadId: z.string() })
    .parse((await harness.waitForResponse(1)).result).providerThreadId;
}

async function completeTurn(
  id: number,
  text = "rename the config loader",
): Promise<string> {
  const before = turnBoundaries().length;
  harness.sendRequest(id, "turn/start", {
    threadId: THREAD_ID,
    providerThreadId,
    clientRequestId: `creq_qqqqqqqqq${"abcdefghijk"[id]}`,
    input: [{ type: "text", text, mentions: [] }],
    options: { ...FULL_ACCESS_SESSION_OPTIONS },
  });
  expect((await harness.waitForResponse(id)).error).toBeUndefined();
  await waitFor(() => turnBoundaries().length > before, "turn boundary");
  return turnBoundaries().at(-1)!;
}

function sample(
  id: number,
  expectedProviderTurnId: string,
  threadId = THREAD_ID,
) {
  harness.sendRequest(id, "thread/promptSuggestion/sample", {
    threadId,
    providerThreadId: providerThreadId ?? "codex-missing",
    expectedProviderTurnId,
    prompt: PROMPT,
  });
}

it("samples the thread's own live Codex session for the latest finished turn", async () => {
  startFakeCodex({ sampleText: "now run the tests" });
  await startThread();
  const turnId = await completeTurn(2);

  sample(3, turnId);
  const response = await harness.waitForResponse(3);
  expect(response.result).toMatchObject({
    sourceTurnId: turnId,
    text: "now run the tests",
    inputTokens: 1200,
    cachedInputTokens: 1100,
    outputTokens: 12,
  });
  const requests = readFileSync(requestLogPath, "utf8")
    .trim()
    .split("\n")
    .map((line): unknown => JSON.parse(line));
  const sampleRequest = requests.find(
    (request) =>
      z.object({ method: z.literal("thread/sample") }).safeParse(request)
        .success,
  );
  expect(sampleRequest).toEqual({
    method: "thread/sample",
    params: {
      threadId: providerThreadId,
      expectedTurnId: turnId,
      prompt: PROMPT,
      turnTrigger: "automation",
      effort: "low",
    },
  });
  expect(
    loggedMethods().filter((method) => method === "thread/start"),
  ).toHaveLength(1);
  expect(loggedMethods().indexOf("account/rateLimits/read")).toBeLessThan(
    loggedMethods().indexOf("thread/sample"),
  );
}, 30_000);

it.each([
  ["usage at the cap", usage({ usedPercent: 90 })],
  ["a reached limit", usage({ rateLimitReachedType: "rate_limit_reached" })],
  ["reached spend control", usage({ spendControlReached: true })],
  [
    "refused ordinary usage",
    { result: { ...usage().result, ordinaryUsageAllowed: false } },
  ],
  [
    "no plan windows",
    {
      result: {
        ...usage().result,
        rateLimits: { credits: usage().result.rateLimits.credits },
        rateLimitsByLimitId: null,
      },
    },
  ],
  ["an unreadable usage", { error: true }],
  ["missing credits", usage({ credits: null })],
  ["a credits balance it cannot read", usage({ balance: null })],
  ["a credits balance that is not a number", usage({ balance: "" })],
  ["a credits balance with stray text", usage({ balance: "4723.44 USD" })],
  [
    "malformed credits under a named limit",
    {
      result: {
        ...usage().result,
        rateLimitsByLimitId: {
          codex: {
            primary: { usedPercent: 33 },
            credits: { hasCredits: true, unlimited: false, balance: "invalid" },
          },
        },
      },
    },
  ],
  [
    "unlimited credits under a named limit",
    {
      result: {
        ...usage().result,
        rateLimitsByLimitId: {
          codex: {
            primary: { usedPercent: 33 },
            credits: { hasCredits: true, unlimited: true, balance: null },
          },
        },
      },
    },
  ],
  [
    "a malformed balance on an account without credits",
    usage({ credits: { hasCredits: false, unlimited: false, balance: "n/a" } }),
  ],
  [
    "unlimited credits",
    usage({ credits: { hasCredits: true, unlimited: true, balance: null } }),
  ],
])(
  "refuses to sample on %s and sends no sample",
  async (_label, read) => {
    startFakeCodex({ sampleText: "x", rateLimitReads: [read] });
    await startThread();
    const turnId = await completeTurn(2);

    sample(3, turnId);
    expect((await harness.waitForResponse(3)).error?.message).toMatch(
      /^usage:/u,
    );
    expect(loggedMethods()).toContain("account/rateLimits/read");
    expect(loggedMethods()).not.toContain("thread/sample");
  },
  30_000,
);

it("stops sampling on a connection once its credits balance moves", async () => {
  startFakeCodex({
    sampleText: "now run the tests",
    rateLimitReads: [usage(), usage({ balance: "4720.0000000000" }), usage()],
  });
  await startThread();
  const first = await completeTurn(2);
  sample(3, first);
  expect((await harness.waitForResponse(3)).error).toBeUndefined();

  const second = await completeTurn(4, "and the lint");
  sample(5, second);
  expect((await harness.waitForResponse(5)).error?.message).toMatch(
    /^usage: credits balance changed/u,
  );
  const third = await completeTurn(6, "and the docs");
  sample(7, third);
  expect((await harness.waitForResponse(7)).error?.message).toMatch(/^usage:/u);
  expect(
    loggedMethods().filter((method) => method === "thread/sample"),
  ).toHaveLength(1);
}, 30_000);

it("samples an account without credits", async () => {
  startFakeCodex({
    sampleText: "now run the tests",
    rateLimitReads: [
      usage({
        credits: { hasCredits: false, unlimited: false, balance: null },
      }),
    ],
  });
  await startThread();
  const turnId = await completeTurn(2);
  sample(3, turnId);
  expect((await harness.waitForResponse(3)).error).toBeUndefined();
}, 30_000);

it("samples while plan usage is under the 90% cap", async () => {
  startFakeCodex({
    sampleText: "now run the tests",
    rateLimitReads: [usage({ usedPercent: 89 })],
  });
  await startThread();
  const turnId = await completeTurn(2);
  sample(3, turnId);
  expect((await harness.waitForResponse(3)).error).toBeUndefined();
}, 30_000);

it("keeps the first read's credits even when that read refuses", async () => {
  startFakeCodex({
    sampleText: "now run the tests",
    rateLimitReads: [
      usage({ usedPercent: 90 }),
      usage({ usedPercent: 70, balance: "4720.0000000000" }),
      usage(),
    ],
  });
  await startThread();
  const first = await completeTurn(2);
  sample(3, first);
  expect((await harness.waitForResponse(3)).error?.message).toMatch(
    /^usage: plan usage at or above the cap/u,
  );
  const second = await completeTurn(4, "and the lint");
  sample(5, second);
  expect((await harness.waitForResponse(5)).error?.message).toMatch(
    /^usage: credits balance changed/u,
  );
  const third = await completeTurn(6, "and the docs");
  sample(7, third);
  expect((await harness.waitForResponse(7)).error?.message).toMatch(
    /^usage: credits balance changed/u,
  );
  expect(loggedMethods()).not.toContain("thread/sample");
}, 30_000);

it("latches a moved balance even when that read's plan windows are malformed", async () => {
  startFakeCodex({
    sampleText: "now run the tests",
    rateLimitReads: [
      usage(),
      usage({ balance: "4720.0000000000", primary: { usedPercent: null } }),
      usage(),
    ],
  });
  await startThread();
  const first = await completeTurn(2);
  sample(3, first);
  expect((await harness.waitForResponse(3)).error).toBeUndefined();
  const second = await completeTurn(4, "and the lint");
  sample(5, second);
  expect((await harness.waitForResponse(5)).error?.message).toMatch(
    /^usage: credits balance changed/u,
  );
  const third = await completeTurn(6, "and the docs");
  sample(7, third);
  expect((await harness.waitForResponse(7)).error?.message).toMatch(
    /^usage: credits balance changed/u,
  );
  expect(
    loggedMethods().filter((method) => method === "thread/sample"),
  ).toHaveLength(1);
}, 30_000);

it("refuses a pooled session, whose usage this host cannot read", async () => {
  startFakeCodex({ sampleText: "x" });
  await startThread({
    ...FULL_ACCESS_SESSION_OPTIONS,
    envVars: {
      CODEX_OPENAI_BASE_URL: "http://127.0.0.1:9/v1",
      CODEX_POOL_AUTH_TOKEN: "pool-token-for-test",
    },
  });
  const turnId = await completeTurn(2);
  sample(3, turnId);
  expect((await harness.waitForResponse(3)).error?.message).toMatch(
    /^usage: pooled account/u,
  );
  expect(loggedMethods()).not.toContain("account/rateLimits/read");
  expect(loggedMethods()).not.toContain("thread/sample");
}, 30_000);

it("refuses without a live session and never starts one", async () => {
  startFakeCodex({ sampleText: "x" });
  providerThreadId = "codex-not-loaded";
  sample(2, "turn-fx-1", "thr_never_started");
  const response = await harness.waitForResponse(2);
  expect(response.error?.message).toMatch(/^no-session:/u);
  expect(() => readFileSync(requestLogPath, "utf8")).toThrow();
}, 30_000);

it("reports a stale source turn and a busy session", async () => {
  startFakeCodex({ sampleText: "x" });
  await startThread();
  await completeTurn(2);

  sample(3, "turn-fx-older");
  expect((await harness.waitForResponse(3)).error?.message).toMatch(/^stale:/u);

  harness.sendRequest(4, "turn/start", {
    threadId: THREAD_ID,
    providerThreadId,
    clientRequestId: "creq_bbbbbbbbbb",
    input: [{ type: "text", text: "/wait-for-interrupt", mentions: [] }],
    options: { ...FULL_ACCESS_SESSION_OPTIONS },
  });
  await harness.waitForResponse(4);
  sample(5, "turn-fx-1");
  expect((await harness.waitForResponse(5)).error?.message).toMatch(/^busy:/u);
}, 30_000);

it("cancels a pending sample when the owner starts the next turn, without delaying it", async () => {
  startFakeCodex({ sampleText: "late guess", sampleDelayMs: 3_000 });
  await startThread();
  const turnId = await completeTurn(2);

  sample(3, turnId);
  await waitFor(() => loggedMethods().includes("thread/sample"), "sample sent");
  const startedAt = Date.now();
  const nextTurn = completeTurn(4, "actually, use the env var");
  await nextTurn;
  expect(Date.now() - startedAt).toBeLessThan(1_500);

  const sampleResponse = await harness.waitForResponse(3);
  expect(sampleResponse.error?.message).toMatch(/^canceled:/u);
  expect(sampleResponse.result).toBeUndefined();
  const methods = loggedMethods();
  expect(methods.indexOf("thread/sample/cancel")).toBeGreaterThan(
    methods.indexOf("thread/sample"),
  );
  expect(methods.indexOf("thread/sample/cancel")).toBeLessThan(
    methods.lastIndexOf("turn/start"),
  );
}, 30_000);

it("answers canceled at once and frees the slot when the provider ignores the cancel", async () => {
  startFakeCodex({
    sampleText: "late guess",
    sampleDelayMs: 4_000,
    sampleIgnoreCancel: true,
  });
  await startThread();
  const turnId = await completeTurn(2);

  sample(3, turnId);
  await waitFor(() => loggedMethods().includes("thread/sample"), "sample sent");
  const nextTurnId = await completeTurn(4, "actually, use the env var");
  const canceledAt = Date.now();
  const canceled = await harness.waitForResponse(3);
  expect(Date.now() - canceledAt).toBeLessThan(1_000);
  expect(canceled.error?.message).toMatch(/^canceled:/u);
  expect(canceled.result).toBeUndefined();

  sample(5, nextTurnId);
  await waitFor(
    () =>
      loggedMethods().filter((method) => method === "thread/sample").length ===
      2,
    "second sample sent",
  );
  const second = await harness.waitForResponse(5);
  expect(second.error).toBeUndefined();
  expect(second.result).toMatchObject({
    sourceTurnId: nextTurnId,
    text: "late guess",
  });
  expect(harness.messages.filter((message) => message.id === 3)).toHaveLength(
    1,
  );
}, 30_000);

it("refuses a sample that arrives while the next turn is starting", async () => {
  startFakeCodex({ sampleText: "slipped in" });
  await startThread();
  const turnId = await completeTurn(2);

  harness.sendRequest(3, "turn/start", {
    threadId: THREAD_ID,
    providerThreadId,
    clientRequestId: "creq_cccccccccc",
    input: [{ type: "text", text: "next owner turn", mentions: [] }],
    options: { ...FULL_ACCESS_SESSION_OPTIONS },
  });
  sample(4, turnId);
  expect((await harness.waitForResponse(4)).error?.message).toMatch(/^busy:/u);
  expect((await harness.waitForResponse(3)).error).toBeUndefined();
  expect(loggedMethods()).not.toContain("thread/sample");
}, 30_000);
