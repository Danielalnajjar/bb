import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { createPendingInteraction } from "@bb/db";
import {
  encodeClientTurnRequestIdNumber,
  threadScope,
  turnScope,
} from "@bb/domain";
import { describe, expect, it } from "vitest";
import { registerHostRpcResponder } from "../helpers/host-rpc.js";
import { readJson } from "../helpers/json.js";
import {
  seedEvent,
  seedQueuedMessage,
  seedThread,
  seedThreadFixture,
} from "../helpers/seed.js";
import { withTestHarness, type TestAppHarness } from "../helpers/test-app.js";

const PROVIDER_THREAD_ID = "codex-thread-1";

interface OwnerTurn {
  text?: string;
  initiator?: "user" | "agent" | "system";
  senderThreadId?: string | null;
  originPluginId?: string;
  systemMessageKind?: "child-completed";
  status?: "completed" | "failed";
}

/** One request → accepted → completed turn, as the stored events record it. */
function seedTurn(
  harness: TestAppHarness,
  args: { threadId: string; environmentId: string; index: number } & OwnerTurn,
): string {
  const turnId = `turn-${args.index}`;
  const requestId = encodeClientTurnRequestIdNumber({ value: args.index });
  const base = args.index * 10;
  seedEvent(harness.deps, {
    threadId: args.threadId,
    environmentId: args.environmentId,
    providerThreadId: PROVIDER_THREAD_ID,
    sequence: base + 1,
    type: "client/turn/requested",
    scope: threadScope(),
    data: {
      direction: "outbound",
      requestId,
      input: [{ type: "text", text: args.text ?? "rename the loader" }],
      target: { kind: "new-turn" },
      execution: {
        model: "gpt-5",
        serviceTier: "default",
        reasoningLevel: "medium",
        permissionMode: "full",
        source: "client/turn/requested",
      },
      initiator: args.initiator ?? "user",
      senderThreadId: args.senderThreadId ?? null,
      ...(args.originPluginId ? { originPluginId: args.originPluginId } : {}),
      ...(args.systemMessageKind
        ? { systemMessageKind: args.systemMessageKind }
        : {}),
      request: { method: "turn/start", params: {} },
      source: "tell",
    },
  });
  seedEvent(harness.deps, {
    threadId: args.threadId,
    environmentId: args.environmentId,
    providerThreadId: PROVIDER_THREAD_ID,
    sequence: base + 2,
    type: "turn/input/accepted",
    scope: turnScope(turnId),
    data: {
      providerThreadId: PROVIDER_THREAD_ID,
      clientRequestId: requestId,
    },
  });
  seedEvent(harness.deps, {
    threadId: args.threadId,
    environmentId: args.environmentId,
    providerThreadId: PROVIDER_THREAD_ID,
    sequence: base + 3,
    type: "turn/completed",
    scope: turnScope(turnId),
    data: {
      providerThreadId: PROVIDER_THREAD_ID,
      status: args.status ?? "completed",
      providerCheckpointId: `codex-${turnId}`,
    },
  });
  return turnId;
}

function seedOwnerThread(
  harness: TestAppHarness,
  thread: Parameters<typeof seedThreadFixture>[1]["thread"] = {},
  turn: OwnerTurn = {},
) {
  const fixture = seedThreadFixture(harness, { thread });
  const sourceTurnId = seedTurn(harness, {
    threadId: fixture.thread.id,
    environmentId: fixture.environment.id,
    index: 1,
    ...turn,
  });
  return { ...fixture, sourceTurnId };
}

function api(
  harness: TestAppHarness,
  threadId: string,
  suffix = "",
  body?: unknown,
): Promise<Response> {
  return Promise.resolve(
    harness.app.request(
      `/api/v1/threads/${threadId}/experimental/prompt-suggestion${suffix}`,
      body === undefined
        ? {}
        : {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(body),
          },
    ),
  );
}

function sampleResult(text: string | null, sourceTurnId = "codex-turn-1") {
  return {
    sourceTurnId,
    text,
    inputTokens: 4200,
    cachedInputTokens: 4000,
    outputTokens: 9,
    latencyMs: 812,
  };
}

async function readMetrics(harness: TestAppHarness): Promise<string> {
  return readFile(
    join(harness.deps.config.dataDir, "prompt-suggestion-trial.jsonl"),
    "utf8",
  ).catch(() => "");
}

describe("experimental prompt suggestions", () => {
  it("reports an eligible owner turn with Button as the default mode", async () => {
    await withTestHarness(async (harness) => {
      const { thread, sourceTurnId } = seedOwnerThread(harness);
      const response = await api(harness, thread.id);
      expect(response.status).toBe(200);
      await expect(readJson(response)).resolves.toEqual({
        mode: "button",
        eligible: true,
        reason: null,
        sourceTurnId,
        status: "none",
        text: null,
      });
    });
  });

  it("samples the live session once per source turn and serves the offer", async () => {
    await withTestHarness(async (harness) => {
      const { thread, environment, host, session, sourceTurnId } =
        seedOwnerThread(harness);
      const responder = registerHostRpcResponder(harness, {
        hostId: host.id,
        sessionId: session.id,
        handle: ({ command }) => {
          expect(command).toEqual({
            type: "thread.prompt_suggestion.sample",
            environmentId: environment.id,
            threadId: thread.id,
            expectedProviderTurnId: "codex-turn-1",
            prompt: expect.stringContaining("Predict the human user's next message"),
          });
          return { ok: true, result: sampleResult("now add a test for it") };
        },
      });
      await api(harness, thread.id, "/mode", { mode: "automatic" });

      const first = await api(harness, thread.id, "/sample", {
        trigger: "automatic",
        sourceTurnId,
      });
      expect(first.status).toBe(200);
      await expect(readJson(first)).resolves.toMatchObject({
        mode: "automatic",
        status: "ready",
        text: "now add a test for it",
      });
      const again = await api(harness, thread.id, "/sample", {
        trigger: "button",
        sourceTurnId,
      });
      await expect(readJson(again)).resolves.toMatchObject({ status: "ready" });
      await expect(readJson(await api(harness, thread.id))).resolves.toMatchObject({
        text: "now add a test for it",
      });
      expect(responder.requests).toHaveLength(1);

      const metrics = await readMetrics(harness);
      expect(metrics).not.toContain("now add a test for it");
      const sample = metrics
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as Record<string, unknown>)
        .find((line) => line.event === "sample");
      expect(sample).toMatchObject({
        event: "sample",
        outcome: "ready",
        trigger: "automatic",
        inputTokens: 4200,
        cachedInputTokens: 4000,
        outputTokens: 9,
        textLength: "now add a test for it".length,
      });
      expect(sample).toHaveProperty("provider");
      expect(sample).not.toHaveProperty("text");
    });
  });

  it.each([
    { mode: "button" as const, trigger: "automatic" as const },
    { mode: "off" as const, trigger: "automatic" as const },
    { mode: "off" as const, trigger: "button" as const },
  ])(
    "refuses a $trigger trigger in $mode mode without contacting the host",
    async ({ mode, trigger }) => {
      await withTestHarness(async (harness) => {
        const { thread, host, session, sourceTurnId } = seedOwnerThread(harness);
        const responder = registerHostRpcResponder(harness, {
          hostId: host.id,
          sessionId: session.id,
          handle: () => ({ ok: true, result: sampleResult("x") }),
        });
        await api(harness, thread.id, "/mode", { mode });
        const response = await api(harness, thread.id, "/sample", {
          trigger,
          sourceTurnId,
        });
        expect(response.status).toBe(409);
        await expect(readJson(response)).resolves.toMatchObject({
          code: "prompt_suggestion_mode",
        });
        expect(responder.requests).toHaveLength(0);
      });
    },
  );

  type Case = {
    label: string;
    reason: string;
    setup: (harness: TestAppHarness) => { threadId: string; sourceTurnId: string };
  };
  const cases: Case[] = [
    {
      label: "a worker's message (thread tell)",
      reason: "not-owner-turn",
      setup: (harness) => {
        const { thread: worker, project } = seedThreadFixture(harness);
        const { thread, sourceTurnId } = seedOwnerThread(
          harness,
          {},
          { initiator: "agent", senderThreadId: worker.id },
        );
        void project;
        return { threadId: thread.id, sourceTurnId };
      },
    },
    {
      label: "a BB notice",
      reason: "not-owner-turn",
      setup: (harness) => {
        const { thread, sourceTurnId } = seedOwnerThread(
          harness,
          {},
          { initiator: "system", systemMessageKind: "child-completed" },
        );
        return { threadId: thread.id, sourceTurnId };
      },
    },
    {
      label: "a plugin or automation send",
      reason: "not-owner-turn",
      setup: (harness) => {
        const { thread, sourceTurnId } = seedOwnerThread(
          harness,
          {},
          { originPluginId: "scheduled-send" },
        );
        return { threadId: thread.id, sourceTurnId };
      },
    },
    {
      label: "machine text sent as the owner",
      reason: "not-owner-turn",
      setup: (harness) => {
        const { thread, sourceTurnId } = seedOwnerThread(
          harness,
          {},
          { text: "[bb automation due:nightly] Check status" },
        );
        return { threadId: thread.id, sourceTurnId };
      },
    },
    {
      label: "a pending approval",
      reason: "pending-interaction",
      setup: (harness) => {
        const { thread, sourceTurnId } = seedOwnerThread(harness);
        createPendingInteraction(harness.deps.db, {
          payload: "{}",
          providerId: "codex",
          providerRequestId: "approval-1",
          providerThreadId: PROVIDER_THREAD_ID,
          threadId: thread.id,
          turnId: sourceTurnId,
        });
        return { threadId: thread.id, sourceTurnId };
      },
    },
    {
      label: "a pending plugin question",
      reason: "pending-interaction",
      setup: (harness) => {
        const { thread, sourceTurnId } = seedOwnerThread(harness);
        createPendingInteraction(harness.deps.db, {
          payload: "{}",
          originKind: "plugin",
          pluginId: "ask-owner",
          rendererId: "question",
          threadId: thread.id,
          turnId: null,
        });
        return { threadId: thread.id, sourceTurnId };
      },
    },
    {
      label: "a queued message",
      reason: "queued",
      setup: (harness) => {
        const { thread, sourceTurnId } = seedOwnerThread(harness);
        seedQueuedMessage(harness.deps, {
          threadId: thread.id,
          content: [{ type: "text", text: "next thing" }],
        });
        return { threadId: thread.id, sourceTurnId };
      },
    },
    {
      label: "a busy thread",
      reason: "busy",
      setup: (harness) => {
        const { thread, sourceTurnId } = seedOwnerThread(harness, {
          status: "active",
        });
        return { threadId: thread.id, sourceTurnId };
      },
    },
    {
      label: "a failed last turn",
      reason: "no-completed-turn",
      setup: (harness) => {
        const { thread, sourceTurnId } = seedOwnerThread(
          harness,
          {},
          { status: "failed" },
        );
        return { threadId: thread.id, sourceTurnId };
      },
    },
    {
      label: "a non-Codex thread",
      reason: "provider",
      setup: (harness) => {
        const { thread, sourceTurnId } = seedOwnerThread(harness, {
          providerId: "claude-code",
        });
        return { threadId: thread.id, sourceTurnId };
      },
    },
    {
      label: "a hidden thread",
      reason: "thread",
      setup: (harness) => {
        const { thread, sourceTurnId } = seedOwnerThread(harness, {
          visibility: "hidden",
        });
        return { threadId: thread.id, sourceTurnId };
      },
    },
    {
      label: "a plugin-created thread",
      reason: "thread",
      setup: (harness) => {
        const { thread, sourceTurnId } = seedOwnerThread(harness, {
          originPluginId: "crew",
        });
        return { threadId: thread.id, sourceTurnId };
      },
    },
    ...(["parentThreadId", "lifecycleOwnerThreadId", "sourceThreadId"] as const).map(
      (field): Case => ({
        label: `a thread with ${field} (child, managed or fork)`,
        reason: "thread",
        setup: (harness) => {
          const { thread: owner, project, environment } = seedThreadFixture(harness);
          const child = seedThread(harness.deps, {
            projectId: project.id,
            environmentId: environment.id,
            [field]: owner.id,
            ...(field === "sourceThreadId" ? { originKind: "fork" as const } : {}),
          });
          const sourceTurnId = seedTurn(harness, {
            threadId: child.id,
            environmentId: environment.id,
            index: 1,
          });
          return { threadId: child.id, sourceTurnId };
        },
      }),
    ),
  ];

  it.each(cases)(
    "refuses $label with reason $reason and never contacts the host",
    async ({ reason, setup }) => {
      await withTestHarness(async (harness) => {
        const { threadId, sourceTurnId } = setup(harness);
        const state = await readJson(await api(harness, threadId));
        expect(state).toMatchObject({ eligible: false, reason });
        for (const trigger of ["button", "automatic"] as const) {
          const response = await api(harness, threadId, "/sample", {
            trigger,
            sourceTurnId,
          });
          expect(response.status).toBe(409);
          await expect(readJson(response)).resolves.toMatchObject({
            code: "prompt_suggestion_ineligible",
            details: { reason },
          });
        }
        // No host was ever registered: a command would fail the request
        // with a host error instead of this 409.
      });
    },
  );

  it("refuses a sample for an older source turn", async () => {
    await withTestHarness(async (harness) => {
      const { thread, environment, host, session } = seedOwnerThread(harness);
      const latest = seedTurn(harness, {
        threadId: thread.id,
        environmentId: environment.id,
        index: 2,
      });
      const responder = registerHostRpcResponder(harness, {
        hostId: host.id,
        sessionId: session.id,
        handle: () => ({ ok: true, result: sampleResult("x") }),
      });
      const response = await api(harness, thread.id, "/sample", {
        trigger: "button",
        sourceTurnId: "turn-1",
      });
      expect(response.status).toBe(409);
      await expect(readJson(response)).resolves.toMatchObject({
        code: "prompt_suggestion_stale",
      });
      expect(latest).toBe("turn-2");
      expect(responder.requests).toHaveLength(0);
    });
  });

  it("drops a result that lands after the owner's next turn", async () => {
    await withTestHarness(async (harness) => {
      const { thread, environment, host, session, sourceTurnId } =
        seedOwnerThread(harness);
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      registerHostRpcResponder(harness, {
        hostId: host.id,
        sessionId: session.id,
        handle: async () => {
          await gate;
          return { ok: true, result: sampleResult("too late") };
        },
      });
      const pending = api(harness, thread.id, "/sample", {
        trigger: "button",
        sourceTurnId,
      });
      await new Promise((resolve) => setTimeout(resolve, 50));
      seedTurn(harness, {
        threadId: thread.id,
        environmentId: environment.id,
        index: 2,
      });
      release();
      const state = await readJson(await pending);
      expect(state).toMatchObject({ sourceTurnId: "turn-2", status: "none", text: null });
      await expect(readJson(await api(harness, thread.id))).resolves.toMatchObject({
        text: null,
      });
      expect(await readMetrics(harness)).toContain('"outcome":"dropped"');
    });
  });

  it("records a failed sample without exposing provider text", async () => {
    await withTestHarness(async (harness) => {
      const { thread, host, session, sourceTurnId } = seedOwnerThread(harness);
      registerHostRpcResponder(harness, {
        hostId: host.id,
        sessionId: session.id,
        handle: () => ({
          ok: false,
          errorCode: "command_failed",
          errorMessage: "no-session: thread has no live Codex session",
        }),
      });
      const response = await api(harness, thread.id, "/sample", {
        trigger: "button",
        sourceTurnId,
      });
      expect(response.status).toBe(200);
      await expect(readJson(response)).resolves.toMatchObject({
        status: "failed",
        text: null,
      });
      expect(await readMetrics(harness)).toContain('"reason":"no-session"');
    });
  });
});
