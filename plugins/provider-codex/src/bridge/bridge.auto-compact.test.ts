import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { experimental_createBridgeJsonRpcTestHarness as createBridgeJsonRpcTestHarness } from "@get-bb/plugin-sdk/provider-bridge/testing";
import { z } from "zod";
import {
  experimental_killAllChildrenForTests,
  experimental_providerBridge,
  handleLine,
} from "./bridge.js";
import {
  FULL_ACCESS_SESSION_OPTIONS,
  stubFakeCodexAppServer,
} from "./fake-codex-app-server-harness.js";

const STANDARD_CATALOG = {
  data: [{ id: "gpt-6-astra", model: "gpt-6-astra", isDefault: true }],
};

let harness: ReturnType<typeof createBridgeJsonRpcTestHarness>;
let workspaceDir: string;
let requestLogPath: string;
let nextRequestId = 1;
let turnCount = 0;
const startedThreadIds: string[] = [];

function useScript(script: Record<string, unknown>): void {
  const scriptPath = join(workspaceDir, "script.json");
  writeFileSync(scriptPath, JSON.stringify({ requestLogPath, ...script }));
  stubFakeCodexAppServer(scriptPath);
}

function constructionLimits(): [string, unknown][] {
  return readFileSync(requestLogPath, "utf8")
    .split("\n")
    .filter((line) => line.length > 0)
    .map(
      (line) =>
        JSON.parse(line) as { method: string; params: Record<string, unknown> },
    )
    .filter((entry) =>
      ["thread/start", "thread/resume", "thread/fork"].includes(entry.method),
    )
    .map((entry) => {
      const config = z
        .object({ config: z.record(z.string(), z.unknown()).optional() })
        .parse(entry.params).config;
      return [entry.method, config?.["model_auto_compact_token_limit"]];
    });
}

function publishedOptionValues(threadId: string): unknown[] {
  return harness.messages.flatMap((message) => {
    const params = message.params as
      | {
          threadId?: string;
          deltas?: {
            kind: string;
            extensionKind?: string;
            payload?: { options?: { id: string; value: unknown }[] };
          }[];
        }
      | undefined;
    if (params?.threadId !== threadId) {
      return [];
    }
    return (params.deltas ?? [])
      .filter(
        (delta) =>
          delta.kind === "extension.state" &&
          delta.extensionKind === "bb/session-options",
      )
      .map((delta) =>
        Object.fromEntries(
          (delta.payload?.options ?? []).map((option) => [
            option.id,
            option.value,
          ]),
        ),
      );
  });
}

async function request(
  method: string,
  params: Parameters<typeof harness.sendRequest>[2],
) {
  const id = nextRequestId;
  nextRequestId += 1;
  harness.sendRequest(id, method, params);
  const response = await harness.waitForResponse(id);
  expect(response.error).toBeUndefined();
  return response.result;
}

function options(sessionOptions?: Record<string, string | boolean>) {
  return {
    ...FULL_ACCESS_SESSION_OPTIONS,
    model: "gpt-6-astra",
    ...(sessionOptions === undefined ? {} : { sessionOptions }),
  };
}

async function startThread(
  threadId: string,
  sessionOptions?: Record<string, string | boolean>,
): Promise<string> {
  startedThreadIds.push(threadId);
  const result = await request("thread/start", {
    threadId,
    cwd: workspaceDir,
    instructionMode: "append",
    options: options(sessionOptions),
  });
  return z.object({ providerThreadId: z.string() }).parse(result)
    .providerThreadId;
}

async function startTurn(
  threadId: string,
  providerThreadId: string,
  sessionOptions?: Record<string, string | boolean>,
): Promise<void> {
  await request("turn/start", {
    threadId,
    providerThreadId,
    clientRequestId: `creq_cmpactxyz${"23456789"[turnCount++ % 8]}`,
    input: [{ type: "text", text: "say hello", mentions: [] }],
    options: options(sessionOptions),
  });
}

async function release(threadId: string, providerThreadId: string) {
  await request("thread/stop", {
    threadId,
    providerThreadId,
    intent: "release",
    activeTurnId: null,
  });
}

async function waitForPublished(threadId: string, count: number) {
  await vi.waitFor(() => {
    expect(publishedOptionValues(threadId).length).toBeGreaterThanOrEqual(
      count,
    );
  });
}

beforeEach(() => {
  workspaceDir = mkdtempSync(join(tmpdir(), "bb-codex-compact-ws-"));
  requestLogPath = join(workspaceDir, "requests.jsonl");
  harness = createBridgeJsonRpcTestHarness(handleLine);
  useScript({ modelList: STANDARD_CATALOG });
});

afterEach(async () => {
  for (const threadId of startedThreadIds.splice(0)) {
    const cleanupId = nextRequestId;
    nextRequestId += 1;
    harness.sendRequest(cleanupId, "thread/stop", {
      threadId,
      providerThreadId: "compact-cleanup",
      intent: "release",
      activeTurnId: null,
    });
    await harness.waitForResponse(cleanupId).catch(() => undefined);
  }
  experimental_killAllChildrenForTests();
  harness.restore();
  vi.unstubAllEnvs();
  rmSync(workspaceDir, { recursive: true, force: true });
});

it("keeps a thread's limit after bb stops sending the settled choice, across a release and resume", async () => {
  const threadId = "thr_compact_kept";
  const providerThreadId = await startThread(threadId, {
    autoCompactTokenLimit: "200000",
  });
  await waitForPublished(threadId, 1);
  await startTurn(threadId, providerThreadId);
  await release(threadId, providerThreadId);
  await request("thread/resume", {
    threadId,
    providerThreadId,
    cwd: workspaceDir,
    instructionMode: "append",
    options: options(),
  });

  expect(constructionLimits()).toEqual([
    ["thread/start", 200_000],
    ["thread/resume", 200_000],
  ]);
  expect(publishedOptionValues(threadId)[0]).toEqual({
    autoCompactTokenLimit: "200000",
  });
}, 30_000);

it("rebuilds the session when a turn changes the limit, and the default clears it", async () => {
  const threadId = "thr_compact_changed";
  const providerThreadId = await startThread(threadId, {
    autoCompactTokenLimit: "200000",
  });
  await startTurn(threadId, providerThreadId, {
    autoCompactTokenLimit: "300000",
  });
  await startTurn(threadId, providerThreadId, {
    autoCompactTokenLimit: "default",
  });
  await startTurn(threadId, providerThreadId);
  await vi.waitFor(() => {
    expect(publishedOptionValues(threadId).at(-1)).toEqual({
      autoCompactTokenLimit: "default",
    });
  });

  expect(constructionLimits()).toEqual([
    ["thread/start", 200_000],
    ["thread/resume", 300_000],
    ["thread/resume", undefined],
  ]);
}, 30_000);

it("leaves a thread with no choice on Codex's default and reports the default", async () => {
  const threadId = "thr_compact_none";
  const providerThreadId = await startThread(threadId);
  await startTurn(threadId, providerThreadId);
  await waitForPublished(threadId, 1);

  expect(constructionLimits()).toEqual([["thread/start", undefined]]);
  expect(publishedOptionValues(threadId)).toEqual([
    { autoCompactTokenLimit: "default" },
  ]);
}, 30_000);

it("keeps a thread's limit across a bridge restart", async () => {
  const dataDir = join(workspaceDir, "bridge-data");
  experimental_providerBridge.start?.({
    pluginId: "provider-codex",
    dataDir,
    tempDir: join(workspaceDir, "bridge-temp"),
  });
  const threadId = "thr_compact_restart";
  const providerThreadId = await startThread(threadId, {
    autoCompactTokenLimit: "200000",
  });
  await waitForPublished(threadId, 1);
  await release(threadId, providerThreadId);
  experimental_killAllChildrenForTests();
  harness.restore();

  vi.resetModules();
  const restarted = await import("./bridge.js");
  harness = createBridgeJsonRpcTestHarness(restarted.handleLine);
  restarted.experimental_providerBridge.start?.({
    pluginId: "provider-codex",
    dataDir,
    tempDir: join(workspaceDir, "bridge-temp"),
  });
  try {
    await request("thread/resume", {
      threadId,
      providerThreadId,
      cwd: workspaceDir,
      instructionMode: "append",
      options: options(),
    });
    await waitForPublished(threadId, 1);

    expect(constructionLimits()).toEqual([
      ["thread/start", 200_000],
      ["thread/resume", 200_000],
    ]);
    expect(publishedOptionValues(threadId)).toEqual([
      { autoCompactTokenLimit: "200000" },
    ]);
  } finally {
    await release(threadId, providerThreadId);
    restarted.experimental_killAllChildrenForTests();
    experimental_providerBridge.start?.({
      pluginId: "provider-codex",
      dataDir: "",
      tempDir: "",
    });
  }
}, 30_000);

it("reads a limit another bridge process saved instead of a value it saw earlier", async () => {
  const dataDir = join(workspaceDir, "bridge-data");
  const context = {
    pluginId: "provider-codex",
    dataDir,
    tempDir: join(workspaceDir, "bridge-temp"),
  };
  experimental_providerBridge.start?.(context);
  const threadId = "thr_compact_two_bridges";
  try {
    const providerThreadId = await startThread(threadId, {
      autoCompactTokenLimit: "200000",
    });
    await release(threadId, providerThreadId);
    experimental_killAllChildrenForTests();
    harness.restore();

    vi.resetModules();
    const other = await import("./bridge.js");
    harness = createBridgeJsonRpcTestHarness(other.handleLine);
    other.experimental_providerBridge.start?.(context);
    await request("thread/resume", {
      threadId,
      providerThreadId,
      cwd: workspaceDir,
      instructionMode: "append",
      options: options({ autoCompactTokenLimit: "300000" }),
    });
    await release(threadId, providerThreadId);
    other.experimental_killAllChildrenForTests();
    harness.restore();

    harness = createBridgeJsonRpcTestHarness(handleLine);
    await request("thread/resume", {
      threadId,
      providerThreadId,
      cwd: workspaceDir,
      instructionMode: "append",
      options: options(),
    });
    await waitForPublished(threadId, 1);

    expect(constructionLimits()).toEqual([
      ["thread/start", 200_000],
      ["thread/resume", 300_000],
      ["thread/resume", 300_000],
    ]);
    expect(publishedOptionValues(threadId)).toEqual([
      { autoCompactTokenLimit: "300000" },
    ]);
  } finally {
    experimental_providerBridge.start?.({
      pluginId: "provider-codex",
      dataDir: "",
      tempDir: "",
    });
  }
}, 30_000);
