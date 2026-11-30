import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { experimental_createBridgeJsonRpcTestHarness as createBridgeJsonRpcTestHarness } from "@get-bb/plugin-sdk/provider-bridge/testing";
import { handleLine } from "./bridge.js";
import {
  FULL_ACCESS_SESSION_OPTIONS,
  stubFakeCodexAppServer,
} from "./fake-codex-app-server-harness.js";

afterEach(() => vi.unstubAllEnvs());

const inputSchema = { type: "object", properties: {} };

it("starts Codex with deferred plugin tools and routes their namespaced calls by bare name", async () => {
  const workspace = mkdtempSync(join(tmpdir(), "bb-codex-deferred-"));
  const scriptPath = join(workspace, "script.json");
  const requestLogPath = join(workspace, "requests.jsonl");
  const responseLogPath = join(workspace, "responses.jsonl");
  const threadId = "thr_deferred_tools";
  writeFileSync(
    scriptPath,
    JSON.stringify({
      requestLogPath,
      responseLogPath,
      initializeResult: { userAgent: "codex_cli_rs/0.170.0" },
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
              namespace: "ios_sim",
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
    }),
  );
  stubFakeCodexAppServer(scriptPath);
  const bridge = createBridgeJsonRpcTestHarness(handleLine);
  try {
    bridge.sendRequest(1, "thread/start", {
      threadId,
      cwd: workspace,
      instructionMode: "append",
      options: FULL_ACCESS_SESSION_OPTIONS,
      dynamicTools: [
        { name: "crew_context", description: "Crew", inputSchema },
        { name: "ios_sim_tap", description: "Tap", inputSchema },
      ],
    });
    const start = await bridge.waitForResponse(1);
    const providerThreadId = (start.result as { providerThreadId: string })
      .providerThreadId;
    const threadStart = readFileSync(requestLogPath, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { method: string; params: unknown })
      .find((request) => request.method === "thread/start");
    expect(threadStart?.params).toMatchObject({
      dynamicTools: [
        { type: "function", name: "crew_context" },
        {
          type: "namespace",
          name: "ios_sim",
          tools: [
            { type: "function", name: "ios_sim_tap", deferLoading: true },
          ],
        },
      ],
    });

    bridge.sendRequest(2, "turn/start", {
      threadId,
      providerThreadId,
      input: [{ type: "text", text: "Tap", mentions: [] }],
      clientRequestId: "creq_d3f3rr3d2z",
      options: FULL_ACCESS_SESSION_OPTIONS,
    });
    await vi.waitFor(() => {
      expect(
        bridge.messages.some((message) => message.method === "item/tool/call"),
      ).toBe(true);
    });
    const call = bridge.messages.find(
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
    await bridge.waitForResponse(2);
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
  } finally {
    bridge.sendRequest(999, "thread/stop", {
      threadId,
      providerThreadId: "codex-thread",
      intent: "release",
      activeTurnId: null,
    });
    await bridge.waitForResponse(999).catch(() => undefined);
    bridge.restore();
    rmSync(workspace, { recursive: true, force: true });
  }
}, 30_000);
