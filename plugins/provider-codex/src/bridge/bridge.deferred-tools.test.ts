import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { experimental_createBridgeJsonRpcTestHarness as createBridgeJsonRpcTestHarness } from "@get-bb/plugin-sdk/provider-bridge/testing";
import { z } from "zod";
import { experimental_killAllChildrenForTests, handleLine } from "./bridge.js";
import {
  FULL_ACCESS_SESSION_OPTIONS,
  stubFakeCodexAppServer,
} from "./fake-codex-app-server-harness.js";

const inputSchema = { type: "object", properties: {} };
const LISTED_TOOL = {
  name: "update_environment_directory",
  description: "Move",
  inputSchema,
  alwaysListed: true,
};
const DEFERRABLE_TOOL = {
  name: "ios_sim_tap",
  description: "Tap",
  inputSchema,
};
const DYNAMIC_TOOLS = [LISTED_TOOL, DEFERRABLE_TOOL];
const CATALOG = {
  data: [{ id: "gpt-6-astra", model: "gpt-6-astra", isDefault: true }],
};

let harness: ReturnType<typeof createBridgeJsonRpcTestHarness>;
let workspace: string;
let requestLogPath: string;
let responseLogPath: string;
let nextRequestId = 1;
const startedThreadIds: string[] = [];

function useScript(script: Record<string, unknown>): void {
  const scriptPath = join(workspace, "script.json");
  writeFileSync(
    scriptPath,
    JSON.stringify({ requestLogPath, responseLogPath, ...script }),
  );
  stubFakeCodexAppServer(scriptPath);
}

function threadStartTools(): unknown {
  return readFileSync(requestLogPath, "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as { method: string; params: unknown })
    .filter((request) => request.method === "thread/start")
    .map(
      (request) =>
        z.object({ dynamicTools: z.unknown() }).parse(request.params)
          .dynamicTools,
    )
    .at(-1);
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

async function startThread(
  threadId: string,
  options: { model: string; envVars: Record<string, string> },
): Promise<string> {
  startedThreadIds.push(threadId);
  const result = await request("thread/start", {
    threadId,
    cwd: workspace,
    instructionMode: "append",
    options: { ...FULL_ACCESS_SESSION_OPTIONS, ...options },
    dynamicTools: DYNAMIC_TOOLS,
  });
  return z.object({ providerThreadId: z.string() }).parse(result)
    .providerThreadId;
}

beforeEach(() => {
  workspace = mkdtempSync(join(tmpdir(), "bb-codex-deferred-"));
  requestLogPath = join(workspace, "requests.jsonl");
  responseLogPath = join(workspace, "responses.jsonl");
  harness = createBridgeJsonRpcTestHarness(handleLine);
});

afterEach(async () => {
  for (const threadId of startedThreadIds.splice(0)) {
    const cleanupId = nextRequestId;
    nextRequestId += 1;
    harness.sendRequest(cleanupId, "thread/stop", {
      threadId,
      providerThreadId: "deferred-cleanup",
      intent: "release",
      activeTurnId: null,
    });
    await harness.waitForResponse(cleanupId).catch(() => undefined);
  }
  experimental_killAllChildrenForTests();
  harness.restore();
  vi.unstubAllEnvs();
  rmSync(workspace, { recursive: true, force: true });
});

it("defers tools that are not always listed for a catalog model and routes their namespaced calls by bare name", async () => {
  const envVars = { BB_TEST_CASE: "deferred" };
  useScript({
    initializeResult: { userAgent: "codex_cli_rs/0.170.0" },
    modelList: CATALOG,
    turns: [
      [
        {
          method: "turn/started",
          params: {
            threadId: "codex-thread",
            turn: { id: "turn-1", status: "inProgress" },
          },
        },
        {
          kind: "request",
          method: "item/tool/call",
          params: {
            threadId: "codex-thread",
            turnId: "turn-1",
            callId: "call-1",
            namespace: "bb_tools",
            tool: "ios_sim_tap",
            arguments: { x: 1, y: 2 },
          },
        },
        {
          method: "turn/completed",
          params: {
            threadId: "codex-thread",
            turn: { id: "turn-1", status: "completed" },
          },
        },
      ],
    ],
  });
  await request("model/list", { envVars });
  const threadId = "thr_deferred_tools";
  const providerThreadId = await startThread(threadId, {
    model: "gpt-6-astra",
    envVars,
  });

  expect(threadStartTools()).toEqual([
    {
      type: "function",
      name: "update_environment_directory",
      description: "Move",
      inputSchema,
    },
    {
      type: "namespace",
      name: "bb_tools",
      description: expect.any(String),
      tools: [
        {
          type: "function",
          name: "ios_sim_tap",
          description: "Tap",
          inputSchema,
          deferLoading: true,
        },
      ],
    },
  ]);

  const turnId = nextRequestId;
  nextRequestId += 1;
  harness.sendRequest(turnId, "turn/start", {
    threadId,
    providerThreadId,
    input: [{ type: "text", text: "Tap", mentions: [] }],
    clientRequestId: "creq_d3f3rr3d2z",
    options: { ...FULL_ACCESS_SESSION_OPTIONS, model: "gpt-6-astra", envVars },
  });
  await vi.waitFor(() => {
    expect(
      harness.messages.some((message) => message.method === "item/tool/call"),
    ).toBe(true);
  });
  const call = harness.messages.find(
    (message) => message.method === "item/tool/call",
  );
  expect(call?.params).toMatchObject({
    threadId,
    callId: "call-1",
    tool: "ios_sim_tap",
    arguments: { x: 1, y: 2 },
  });
  handleLine(
    JSON.stringify({
      jsonrpc: "2.0",
      id: call?.id,
      result: {
        contentItems: [{ type: "inputText", text: "tapped" }],
        success: true,
      },
    }),
  );
  await harness.waitForResponse(turnId);
  await vi.waitFor(() => {
    expect(readFileSync(responseLogPath, "utf8").trim()).not.toBe("");
  });
  expect(
    JSON.parse(readFileSync(responseLogPath, "utf8").trim()),
  ).toMatchObject({
    result: {
      contentItems: [{ type: "inputText", text: "tapped" }],
      success: true,
    },
  });
}, 30_000);

it.each([
  {
    name: "older Codex",
    userAgent: "codex_cli_rs/0.169.0",
    model: "gpt-6-astra",
    listed: true,
  },
  {
    name: "a model outside the catalog",
    userAgent: "codex_cli_rs/0.170.0",
    model: "local-oss",
    listed: true,
  },
  {
    name: "no catalog read yet",
    userAgent: "codex_cli_rs/0.170.0",
    model: "gpt-6-astra",
    listed: false,
  },
])(
  "keeps every tool listed for $name",
  async ({ name, userAgent, model, listed }) => {
    const envVars = { BB_TEST_CASE: name };
    useScript({ initializeResult: { userAgent }, modelList: CATALOG });
    if (listed) {
      await request("model/list", { envVars });
    }
    await startThread(`thr_flat_${name.replaceAll(" ", "_")}`, {
      model,
      envVars,
    });

    expect(threadStartTools()).toEqual(
      DYNAMIC_TOOLS.map(({ name: toolName, description }) => ({
        type: "function",
        name: toolName,
        description,
        inputSchema,
      })),
    );
  },
  30_000,
);
