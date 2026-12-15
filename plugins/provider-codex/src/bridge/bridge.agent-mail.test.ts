import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { PromptInput } from "@get-bb/plugin-sdk/provider-bridge";
import { experimental_createBridgeJsonRpcTestHarness as createBridgeJsonRpcTestHarness } from "@get-bb/plugin-sdk/provider-bridge/testing";
import { z } from "zod";
import { handleLine } from "./bridge.js";
import {
  FULL_ACCESS_SESSION_OPTIONS,
  stubFakeCodexAppServer,
} from "./fake-codex-app-server-harness.js";

const THREAD_ID = "thr_agent_mail_1";
const BRIDGE_ERROR = -32000;
const REPORT =
  "[bb message from thread:thr_child_1]\n\nTests pass on 4 of 4 shards.";
const NOTICE =
  "[bb notice from crew:card]\nCrew card w-1 (shards) reported ## Status: DONE";

let harness: ReturnType<typeof createBridgeJsonRpcTestHarness>;
let workspaceDir: string;
let requestLogPath: string;
let providerThreadId: string;

beforeEach(() => {
  workspaceDir = mkdtempSync(join(tmpdir(), "bb-codex-agent-mail-ws-"));
  harness = createBridgeJsonRpcTestHarness(handleLine);
});

afterEach(async () => {
  const cleanupId = 994_002;
  harness.sendRequest(cleanupId, "thread/stop", {
    threadId: THREAD_ID,
    providerThreadId: "agent-mail-cleanup",
    intent: "release",
    activeTurnId: null,
  });
  await harness.waitForResponse(cleanupId).catch(() => undefined);
  harness.restore();
  vi.unstubAllEnvs();
  rmSync(workspaceDir, { recursive: true, force: true });
});

async function startSession(
  script: Record<string, unknown> = {},
): Promise<void> {
  requestLogPath = join(workspaceDir, "requests.jsonl");
  const scriptPath = join(workspaceDir, "script.json");
  writeFileSync(scriptPath, JSON.stringify({ requestLogPath, ...script }));
  stubFakeCodexAppServer(scriptPath);
  harness.sendRequest(1, "thread/start", {
    threadId: THREAD_ID,
    cwd: workspaceDir,
    instructionMode: "append",
    options: { ...FULL_ACCESS_SESSION_OPTIONS },
  });
  providerThreadId = z
    .object({ providerThreadId: z.string() })
    .parse((await harness.waitForResponse(1)).result).providerThreadId;
}

function sendTurn(args: {
  id: number;
  method: "turn/start" | "turn/steer";
  input: unknown[];
  clientRequestId: string;
  expectedTurnId?: string;
  envVars?: Record<string, string>;
}) {
  harness.sendRequest(args.id, args.method, {
    threadId: THREAD_ID,
    providerThreadId,
    clientRequestId: args.clientRequestId,
    input: args.input as PromptInput[],
    options: {
      ...FULL_ACCESS_SESSION_OPTIONS,
      ...(args.envVars !== undefined ? { envVars: args.envVars } : {}),
    },
    ...(args.expectedTurnId !== undefined
      ? { expectedTurnId: args.expectedTurnId }
      : {}),
  });
}

interface LoggedRequest {
  method: string;
  params: Record<string, unknown>;
}

function codexRequests(...methods: string[]): LoggedRequest[] {
  return readFileSync(requestLogPath, "utf8")
    .split("\n")
    .filter((line) => line.length > 0)
    .map((line) => JSON.parse(line) as LoggedRequest)
    .filter((request) => methods.includes(request.method));
}

const requestId = (n: number) => `creq_aaaaaaaaa${n}`;

const text = (value: string) => ({ type: "text", text: value, mentions: [] });

const wake = (sender: string) => [
  {
    type: "text",
    text: `New message from ${sender}; it is in the agent message above.`,
    text_elements: [],
  },
];

it("files a message from another thread as agent mail and starts the turn with a one-line prompt", async () => {
  await startSession();
  sendTurn({
    id: 2,
    method: "turn/start",
    input: [text(REPORT)],
    clientRequestId: requestId(2),
  });
  expect((await harness.waitForResponse(2)).error).toBeUndefined();

  const sent = codexRequests("thread/inject_items", "turn/start");
  expect(sent.map((request) => request.method)).toEqual([
    "thread/inject_items",
    "turn/start",
  ]);
  expect(sent[0]?.params).toEqual({
    threadId: providerThreadId,
    items: [
      {
        type: "agent_message",
        author: "/root/thr_child_1",
        recipient: "/root",
        content: [
          {
            type: "input_text",
            text: `Message Type: MESSAGE\nTask name: /root\nSender: /root/thr_child_1\nPayload:\n${REPORT}`,
          },
        ],
      },
    ],
  });
  expect(sent[1]?.params.input).toEqual(wake("thr_child_1"));
}, 30_000);

it("files a Crew notice steered into a running turn as agent mail", async () => {
  await startSession();
  sendTurn({
    id: 2,
    method: "turn/start",
    input: [text("/wait-for-interrupt")],
    clientRequestId: requestId(3),
  });
  expect((await harness.waitForResponse(2)).error).toBeUndefined();
  sendTurn({
    id: 3,
    method: "turn/steer",
    input: [text(NOTICE)],
    clientRequestId: requestId(4),
    expectedTurnId: "turn-fx-1",
  });
  expect((await harness.waitForResponse(3)).error).toBeUndefined();

  const sent = codexRequests("thread/inject_items", "turn/steer");
  expect(sent.map((request) => request.method)).toEqual([
    "thread/inject_items",
    "turn/steer",
  ]);
  expect(JSON.stringify(sent[0]?.params.items)).toContain(
    '"author":"/root/crew_card"',
  );
  expect(sent[1]?.params.input).toEqual(wake("crew_card"));
}, 30_000);

it("keeps typed text as a user message", async () => {
  await startSession();
  sendTurn({
    id: 2,
    method: "turn/start",
    input: [text("please look at the failing shard")],
    clientRequestId: requestId(5),
  });
  expect((await harness.waitForResponse(2)).error).toBeUndefined();

  expect(codexRequests("thread/inject_items")).toEqual([]);
  expect(codexRequests("turn/start")[0]?.params.input).toEqual([
    {
      type: "text",
      text: "please look at the failing shard",
      text_elements: [],
    },
  ]);
}, 30_000);

it("keeps the image with the turn and files only the labelled text", async () => {
  await startSession();
  sendTurn({
    id: 2,
    method: "turn/start",
    input: [text(REPORT), { type: "image", url: "https://example.com/a.png" }],
    clientRequestId: requestId(6),
  });
  expect((await harness.waitForResponse(2)).error).toBeUndefined();

  expect(codexRequests("thread/inject_items")).toHaveLength(1);
  expect(codexRequests("turn/start")[0]?.params.input).toEqual([
    ...wake("thr_child_1"),
    { type: "image", url: "https://example.com/a.png" },
  ]);
}, 30_000);

it("files a stale steer once when it comes back as a new turn", async () => {
  await startSession({
    steerError: { code: -32600, message: "no active turn to steer" },
  });
  sendTurn({
    id: 2,
    method: "turn/steer",
    input: [text(REPORT)],
    clientRequestId: requestId(7),
    expectedTurnId: "turn-fx-gone",
  });
  await harness.waitForResponse(2);
  sendTurn({
    id: 3,
    method: "turn/start",
    input: [text(REPORT)],
    clientRequestId: requestId(7),
  });
  expect((await harness.waitForResponse(3)).error).toBeUndefined();

  expect(codexRequests("thread/inject_items")).toHaveLength(1);
  expect(codexRequests("turn/start")[0]?.params.input).toEqual(
    wake("thr_child_1"),
  );
}, 30_000);

it("fails the turn visibly when Codex refuses the agent mail", async () => {
  await startSession({
    injectError: { code: -32601, message: "Unknown method" },
  });
  sendTurn({
    id: 2,
    method: "turn/start",
    input: [text(REPORT)],
    clientRequestId: requestId(8),
  });
  expect((await harness.waitForResponse(2)).error).toEqual({
    code: BRIDGE_ERROR,
    message: "Unknown method",
  });
  expect(codexRequests("turn/start")).toEqual([]);
}, 30_000);
