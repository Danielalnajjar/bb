import {
  claimNextQueuedThreadMessageGroup,
  createPendingInteraction,
  listQueuedThreadMessages,
  threads,
} from "@bb/db";
import { eq } from "drizzle-orm";
import {
  encodeClientTurnRequestIdNumber,
  THREAD_CONTEXT_CLEAR_OPERATION,
  threadScope,
  turnScope,
} from "@bb/domain";
import { describe, expect, it, vi } from "vitest";
import { samplePromptSuggestionAtTurnEnd } from "../../src/services/threads/prompt-suggestions.js";
import { runReleasedTurnFollowUps } from "../../src/services/threads/turn-end-follow-ups.js";
import {
  internalAuthHeaders,
  testDaemonEventBatch,
} from "../helpers/commands.js";
import { registerHostRpcResponder } from "../helpers/host-rpc.js";
import { readJson } from "../helpers/json.js";
import {
  seedEnvironment,
  seedEvent,
  seedQueuedMessage,
  seedThread,
  seedThreadFixture,
  seedTurnStarted,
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
  source?: "spawn" | "tell";
  open?: boolean;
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
      source: args.source ?? "tell",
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
  if (args.open) return turnId;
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
  thread: NonNullable<Parameters<typeof seedThreadFixture>[1]>["thread"] = {},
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
  headers: Record<string, string> = {},
): Promise<Response> {
  return Promise.resolve(
    harness.app.request(
      `/api/v1/threads/${threadId}/experimental/prompt-suggestion${suffix}`,
      body === undefined
        ? { headers }
        : {
            method: "POST",
            headers: { "content-type": "application/json", ...headers },
            body: JSON.stringify(body),
          },
    ),
  );
}

const PLUGIN_TOKEN = "test-plugin-caller-token";

/** Requests carrying PLUGIN_TOKEN resolve as the verified plugin "side-chat". */
function verifyTestPluginCaller(harness: TestAppHarness): void {
  const resolve = harness.pluginService.resolveRpcCaller.bind(
    harness.pluginService,
  );
  vi.spyOn(harness.pluginService, "resolveRpcCaller").mockImplementation(
    (token) =>
      token === PLUGIN_TOKEN
        ? { ok: true, caller: { kind: "plugin", pluginId: "side-chat" } }
        : resolve(token),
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

/** The numbers-only metric lines the service logged, in order. */
function metricLines(
  info: ReturnType<typeof vi.spyOn>,
): Array<Record<string, unknown>> {
  return info.mock.calls.flatMap((call: unknown[]) => {
    const fields = call[0] as
      | { promptSuggestion?: Record<string, unknown> }
      | undefined;
    return fields?.promptSuggestion === undefined
      ? []
      : [fields.promptSuggestion];
  });
}

describe("experimental prompt suggestions", () => {
  it("reports an eligible owner turn with Automatic as the default mode", async () => {
    await withTestHarness(async (harness) => {
      const { thread, sourceTurnId } = seedOwnerThread(harness);
      const response = await api(harness, thread.id);
      expect(response.status).toBe(200);
      await expect(readJson(response)).resolves.toEqual({
        mode: "automatic",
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
      const info = vi.spyOn(harness.deps.logger, "info");
      const responder = registerHostRpcResponder(harness, {
        hostId: host.id,
        sessionId: session.id,
        handle: ({ command }) => {
          expect(command).toEqual({
            type: "thread.prompt_suggestion.sample",
            environmentId: environment.id,
            threadId: thread.id,
            expectedProviderTurnId: "codex-turn-1",
            prompt: expect.stringContaining(
              "Predict the human user's next message",
            ),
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
      await expect(
        readJson(await api(harness, thread.id)),
      ).resolves.toMatchObject({
        text: "now add a test for it",
      });
      expect(responder.requests).toHaveLength(1);

      const metrics = metricLines(info);
      expect(JSON.stringify(info.mock.calls)).not.toContain(
        "now add a test for it",
      );
      const sample = metrics.find((line) => line.event === "sample");
      expect(sample).toMatchObject({
        event: "sample",
        outcome: "ready",
        trigger: "automatic",
        inputTokens: 4200,
        cachedInputTokens: 4000,
        outputTokens: 9,
        textLength: "now add a test for it".length,
      });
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
        const { thread, host, session, sourceTurnId } =
          seedOwnerThread(harness);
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
    setup: (harness: TestAppHarness) => {
      threadId: string;
      sourceTurnId: string;
    };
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
      label:
        "a thread's first turn, which an agent, plugin or fork may have written",
      reason: "not-owner-turn",
      setup: (harness) => {
        const { thread, sourceTurnId } = seedOwnerThread(
          harness,
          {},
          { source: "spawn" },
        );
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
          content: [{ type: "text", text: "next thing", mentions: [] }],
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
      label: "a thread on a provider without suggestions",
      reason: "provider",
      setup: (harness) => {
        const { thread, sourceTurnId } = seedOwnerThread(harness, {
          providerId: "pi",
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
    ...(["parentThreadId", "lifecycleOwnerThreadId"] as const).map(
      (field): Case => ({
        label: `a thread with ${field} (child or managed)`,
        reason: "thread",
        setup: (harness) => {
          const {
            thread: owner,
            project,
            environment,
          } = seedThreadFixture(harness);
          const child = seedThread(harness.deps, {
            projectId: project.id,
            environmentId: environment.id,
            [field]: owner.id,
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
      const info = vi.spyOn(harness.deps.logger, "info");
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
      expect(state).toMatchObject({
        sourceTurnId: "turn-2",
        status: "none",
        text: null,
      });
      await expect(
        readJson(await api(harness, thread.id)),
      ).resolves.toMatchObject({
        text: null,
      });
      expect(JSON.stringify(metricLines(info))).toContain(
        '"outcome":"dropped"',
      );
    });
  });

  it("records a failed sample without exposing provider text", async () => {
    await withTestHarness(async (harness) => {
      const info = vi.spyOn(harness.deps.logger, "info");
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
      expect(JSON.stringify(metricLines(info))).toContain(
        '"reason":"no-session"',
      );
    });
  });
});

describe("experimental prompt suggestions: lead threads", () => {
  const follows = {
    pluginId: "bb--composer",
    set: { promptSuggestionFollows: "any-turn" },
  };

  it("suggests on a lead thread after a Crew notice turn", async () => {
    await withTestHarness(async (harness) => {
      const { thread, environment, host, session } = seedOwnerThread(harness);
      verifyTestPluginCaller(harness);
      const notice = seedTurn(harness, {
        threadId: thread.id,
        environmentId: environment.id,
        index: 2,
        text: "[bb notice from crew:card] w-1 finished",
        initiator: "agent",
        senderThreadId: "thr_card",
        originPluginId: "crew",
      });
      await expect(
        readJson(await api(harness, thread.id)),
      ).resolves.toMatchObject({ eligible: false, reason: "not-owner-turn" });
      const marked = await harness.app.request(
        `/api/v1/threads/${thread.id}/plugin-metadata`,
        {
          method: "PATCH",
          headers: {
            "content-type": "application/json",
            "x-bb-plugin-caller": PLUGIN_TOKEN,
          },
          body: JSON.stringify(follows),
        },
      );
      expect(marked.status).toBe(200);
      await expect(
        readJson(await api(harness, thread.id)),
      ).resolves.toMatchObject({ eligible: true, sourceTurnId: notice });
      const responder = registerHostRpcResponder(harness, {
        hostId: host.id,
        sessionId: session.id,
        handle: () => ({
          ok: true,
          result: sampleResult("ship it", "codex-turn-2"),
        }),
      });
      const sampled = await api(harness, thread.id, "/sample", {
        trigger: "automatic",
        sourceTurnId: notice,
      });
      await expect(readJson(sampled)).resolves.toMatchObject({
        status: "ready",
        text: "ship it",
      });
      expect(responder.requests).toHaveLength(1);
    });
  });

  async function markLead(harness: TestAppHarness, threadId: string) {
    verifyTestPluginCaller(harness);
    const marked = await harness.app.request(
      `/api/v1/threads/${threadId}/plugin-metadata`,
      {
        method: "PATCH",
        headers: {
          "content-type": "application/json",
          "x-bb-plugin-caller": PLUGIN_TOKEN,
        },
        body: JSON.stringify(follows),
      },
    );
    expect(marked.status).toBe(200);
  }

  it("samples a lead thread as its turn ends, before the host reaps the session", async () => {
    await withTestHarness(async (harness) => {
      const { thread, environment, host, session } = seedOwnerThread(harness);
      await markLead(harness, thread.id);
      const notice = seedTurn(harness, {
        threadId: thread.id,
        environmentId: environment.id,
        index: 2,
        text: "[bb notice from crew:card] w-1 finished",
        initiator: "agent",
        senderThreadId: "thr_card",
        originPluginId: "crew",
        open: true,
      });
      seedTurnStarted(harness.deps, {
        threadId: thread.id,
        environmentId: environment.id,
        turnId: notice,
        providerThreadId: PROVIDER_THREAD_ID,
      });
      harness.db
        .update(threads)
        .set({ status: "active" })
        .where(eq(threads.id, thread.id))
        .run();
      const responder = registerHostRpcResponder(harness, {
        hostId: host.id,
        sessionId: session.id,
        handle: () => ({
          ok: true,
          result: sampleResult("ship it", "codex-turn-2"),
        }),
      });

      const completed = await harness.app.request("/internal/session/events", {
        method: "POST",
        headers: internalAuthHeaders(harness, { hostId: host.id }),
        body: JSON.stringify({
          sessionId: session.id,
          ...testDaemonEventBatch([
            {
              threadId: thread.id,
              event: {
                type: "turn/completed",
                threadId: thread.id,
                providerThreadId: PROVIDER_THREAD_ID,
                scope: turnScope(notice),
                status: "completed",
                providerCheckpointId: "codex-turn-2",
              },
            },
          ]),
        }),
      });
      expect(completed.status).toBe(200);

      await vi.waitFor(() => expect(responder.requests).toHaveLength(1));
      await vi.waitFor(async () =>
        expect(await readJson(await api(harness, thread.id))).toMatchObject({
          sourceTurnId: notice,
          status: "ready",
          text: "ship it",
        }),
      );
    });
  });

  it("samples when a held completion is released after an answer", async () => {
    await withTestHarness(async (harness) => {
      const { thread, environment, host, session } = seedOwnerThread(harness);
      await markLead(harness, thread.id);
      const notice = seedTurn(harness, {
        threadId: thread.id,
        environmentId: environment.id,
        index: 2,
        initiator: "agent",
        senderThreadId: "thr_card",
        originPluginId: "crew",
      });
      const responder = registerHostRpcResponder(harness, {
        hostId: host.id,
        sessionId: session.id,
        handle: () => ({
          ok: true,
          result: sampleResult("ship it", "codex-turn-2"),
        }),
      });
      await runReleasedTurnFollowUps(harness.deps, {
        status: "completed",
        threadId: thread.id,
        turnId: notice,
      });
      expect(responder.requests).toHaveLength(1);
      await expect(
        readJson(await api(harness, thread.id)),
      ).resolves.toMatchObject({ sourceTurnId: notice, status: "ready" });
    });
  });

  it("leaves a thread that is not a lead, or not on Automatic, to the app", async () => {
    await withTestHarness(async (harness) => {
      const { thread, host, session } = seedOwnerThread(harness);
      const responder = registerHostRpcResponder(harness, {
        hostId: host.id,
        sessionId: session.id,
        handle: () => ({ ok: true, result: sampleResult("ship it") }),
      });
      await samplePromptSuggestionAtTurnEnd(harness.deps, thread.id);
      await markLead(harness, thread.id);
      await api(harness, thread.id, "/mode", { mode: "button" });
      await samplePromptSuggestionAtTurnEnd(harness.deps, thread.id);
      expect(responder.requests).toHaveLength(0);
      await expect(
        readJson(await api(harness, thread.id)),
      ).resolves.toMatchObject({ eligible: true, status: "none" });
    });
  });

  it.each([
    "usage: rate-limit-warning-at-93%",
    "usage: Your Weekly Limit Resets Soon, Upgrade Now",
  ])(
    "logs only a bridge-coded refusal condition (%s)",
    async (errorMessage) => {
      await withTestHarness(async (harness) => {
        const info = vi.spyOn(harness.deps.logger, "info");
        const { thread, host, session } = seedOwnerThread(harness);
        await markLead(harness, thread.id);
        registerHostRpcResponder(harness, {
          hostId: host.id,
          sessionId: session.id,
          handle: () => ({
            ok: false,
            errorCode: "command_failed",
            errorMessage,
          }),
        });
        await samplePromptSuggestionAtTurnEnd(harness.deps, thread.id);
        const failed = metricLines(info).find(
          (line) => line.event === "sample" && line.outcome === "failed",
        );
        expect(failed?.reason).toBe("usage");
        expect(failed?.detail).toBe(
          errorMessage.startsWith("usage: rate")
            ? "rate-limit-warning-at-93%"
            : undefined,
        );
      });
    },
  );

  it("lets only the owner or a verified plugin mark a lead", async () => {
    await withTestHarness(async (harness) => {
      const { thread, project } = seedOwnerThread(harness);
      verifyTestPluginCaller(harness);
      const agent = seedThread(harness.deps, { projectId: project.id });
      const patch = (headers: Record<string, string>, body: unknown) =>
        harness.app.request(`/api/v1/threads/${thread.id}/plugin-metadata`, {
          method: "PATCH",
          headers: { "content-type": "application/json", ...headers },
          body: JSON.stringify(body),
        });
      const agentHeaders = {
        "x-bb-cli": "1",
        "x-bb-caller-thread": agent.id,
        "x-bb-caller-thread-token": harness.deps.threadTokens.issue(agent.id),
      };
      expect((await patch(agentHeaders, follows)).status).toBe(403);
      expect(
        (
          await patch(agentHeaders, {
            pluginId: "bb--composer",
            remove: ["promptSuggestionFollows"],
          })
        ).status,
      ).toBe(403);
      expect(
        (await patch({ "x-bb-plugin-caller": PLUGIN_TOKEN }, follows)).status,
      ).toBe(200);
      expect((await patch({ "x-bb-app-surface": "web" }, follows)).status).toBe(
        200,
      );
    });
  });
});

describe("experimental prompt suggestions: observability", () => {
  it("logs what each reader was told once per change, never per poll", async () => {
    await withTestHarness(async (harness) => {
      const info = vi.spyOn(harness.deps.logger, "info");
      const { thread, environment, sourceTurnId } = seedOwnerThread(harness);
      const desktop = { "x-bb-app-surface": "desktop" };
      await api(harness, thread.id, "", undefined, desktop);
      await api(harness, thread.id, "", undefined, desktop);
      await api(harness, thread.id);
      seedTurn(harness, {
        threadId: thread.id,
        environmentId: environment.id,
        index: 2,
        initiator: "agent",
        senderThreadId: "thr_worker",
      });
      await api(harness, thread.id, "", undefined, desktop);
      const states = metricLines(info).filter((line) => line.event === "state");
      expect(states).toEqual([
        {
          threadId: thread.id,
          sourceTurnId,
          event: "state",
          mode: "automatic",
          outcome: "none",
          reason: null,
          reader: "app:desktop",
        },
        expect.objectContaining({ outcome: "none", reader: "api" }),
        expect.objectContaining({
          outcome: "ineligible",
          reason: "not-owner-turn",
          reader: "app:desktop",
        }),
      ]);
    });
  });

  it("records a window whose app runtime predates suggestions", async () => {
    await withTestHarness(async (harness) => {
      const info = vi.spyOn(harness.deps.logger, "info");
      const { thread } = seedOwnerThread(harness);
      const response = await api(
        harness,
        thread.id,
        "/events",
        { kind: "unavailable" },
        { "x-bb-app-surface": "desktop" },
      );
      expect(response.status).toBe(200);
      expect(metricLines(info)).toContainEqual({
        threadId: thread.id,
        sourceTurnId: null,
        event: "unavailable",
        reason: "app-runtime-predates-suggestions",
        reader: "app:desktop",
      });
      const extra = await api(harness, thread.id, "/events", {
        kind: "unavailable",
        sourceTurnId: "turn-1",
      });
      expect(extra.status).toBe(400);
    });
  });
});

describe("experimental prompt suggestions: review fixes", () => {
  it("refuses mode and sample requests from plugins and agents but serves their reads", async () => {
    await withTestHarness(async (harness) => {
      const { thread, project, host, session, sourceTurnId } =
        seedOwnerThread(harness);
      const responder = registerHostRpcResponder(harness, {
        hostId: host.id,
        sessionId: session.id,
        handle: () => ({ ok: true, result: sampleResult("x") }),
      });
      verifyTestPluginCaller(harness);
      const agent = seedThread(harness.deps, { projectId: project.id });
      const callers: Record<string, Record<string, string>> = {
        plugin: { "x-bb-plugin-caller": PLUGIN_TOKEN },
        agent: {
          "x-bb-cli": "1",
          "x-bb-caller-thread": agent.id,
          "x-bb-caller-thread-token": harness.deps.threadTokens.issue(agent.id),
        },
      };
      for (const headers of Object.values(callers)) {
        const mode = await api(
          harness,
          thread.id,
          "/mode",
          { mode: "off" },
          headers,
        );
        expect(mode.status).toBe(403);
        const sample = await api(
          harness,
          thread.id,
          "/sample",
          { trigger: "button", sourceTurnId },
          headers,
        );
        expect(sample.status).toBe(403);
        expect(
          (await api(harness, thread.id, "", undefined, headers)).status,
        ).toBe(200);
      }
      await expect(
        readJson(await api(harness, thread.id)),
      ).resolves.toMatchObject({
        mode: "automatic",
      });
      expect(responder.requests).toHaveLength(0);

      const app = { "x-bb-app-surface": "web" };
      expect(
        (await api(harness, thread.id, "/mode", { mode: "button" }, app))
          .status,
      ).toBe(200);
      expect(
        (
          await api(
            harness,
            thread.id,
            "/sample",
            { trigger: "button", sourceTurnId },
            app,
          )
        ).status,
      ).toBe(200);
      expect(responder.requests).toHaveLength(1);
    });
  });

  it("records a plugin's queued message as that plugin's, so its turn is not the owner's", async () => {
    await withTestHarness(async (harness) => {
      const { thread } = seedOwnerThread(harness, { status: "active" });
      verifyTestPluginCaller(harness);
      const queue = (headers: Record<string, string>) =>
        harness.app.request(`/api/v1/threads/${thread.id}/queued-messages`, {
          method: "POST",
          headers: { "content-type": "application/json", ...headers },
          body: JSON.stringify({
            input: [{ type: "text", text: "from a plugin" }],
          }),
        });
      expect((await queue({ "x-bb-plugin-caller": PLUGIN_TOKEN })).status).toBe(
        201,
      );
      expect((await queue({ "x-bb-app-surface": "web" })).status).toBe(201);
      expect(
        listQueuedThreadMessages(harness.db, thread.id).map((row) => ({
          origin: row.origin,
          originPluginId: row.originPluginId,
        })),
      ).toEqual([
        { origin: "plugin", originPluginId: "side-chat" },
        { origin: null, originPluginId: null },
      ]);
    });
  });

  it("drops the sample when the host is still away after the reconnect wait", async () => {
    await withTestHarness(async (harness) => {
      const info = vi.spyOn(harness.deps.logger, "info");
      const { thread, host, session, sourceTurnId } = seedOwnerThread(harness);
      const responder = registerHostRpcResponder(harness, {
        hostId: host.id,
        sessionId: session.id,
        handle: () => ({ ok: true, result: sampleResult("x") }),
      });
      vi.spyOn(harness.deps.hub, "hasDaemonForHost").mockReturnValue(false);
      vi.spyOn(harness.deps.hub, "waitForDaemonForHost").mockResolvedValue(
        false,
      );
      const response = await api(harness, thread.id, "/sample", {
        trigger: "automatic",
        sourceTurnId,
      });
      await expect(readJson(response)).resolves.toMatchObject({
        status: "none",
      });
      expect(responder.requests).toHaveLength(0);
      expect(JSON.stringify(metricLines(info))).toContain(
        '"reason":"before-dispatch"',
      );
    });
  });

  it("is ineligible once the owner clears the context after the turn", async () => {
    await withTestHarness(async (harness) => {
      const { thread, environment } = seedOwnerThread(harness);
      seedEvent(harness.deps, {
        threadId: thread.id,
        environmentId: environment.id,
        providerThreadId: PROVIDER_THREAD_ID,
        sequence: 20,
        type: "system/operation",
        scope: threadScope(),
        data: {
          operation: THREAD_CONTEXT_CLEAR_OPERATION,
          operationId: "clear",
          status: "completed",
          message: "Fresh context",
        },
      });
      await expect(
        readJson(await api(harness, thread.id)),
      ).resolves.toMatchObject({
        eligible: false,
        reason: "no-completed-turn",
      });
    });
  });

  it("serves the owner's own fork of a thread", async () => {
    await withTestHarness(async (harness) => {
      const {
        thread: owner,
        project,
        environment,
      } = seedThreadFixture(harness);
      const fork = seedThread(harness.deps, {
        projectId: project.id,
        environmentId: environment.id,
        sourceThreadId: owner.id,
        originKind: "fork",
      });
      const sourceTurnId = seedTurn(harness, {
        threadId: fork.id,
        environmentId: environment.id,
        index: 1,
      });
      await expect(
        readJson(await api(harness, fork.id)),
      ).resolves.toMatchObject({
        eligible: true,
        sourceTurnId,
      });
    });
  });

  it("refuses a plugin or agent setting the mode through generic plugin metadata", async () => {
    await withTestHarness(async (harness) => {
      const { thread, project } = seedOwnerThread(harness);
      verifyTestPluginCaller(harness);
      const agent = seedThread(harness.deps, { projectId: project.id });
      const patch = (headers: Record<string, string>, body: unknown) =>
        harness.app.request(`/api/v1/threads/${thread.id}/plugin-metadata`, {
          method: "PATCH",
          headers: { "content-type": "application/json", ...headers },
          body: JSON.stringify(body),
        });
      const setMode = {
        pluginId: "bb--composer",
        set: { promptSuggestionMode: "off" },
      };
      const clearMode = {
        pluginId: "bb--composer",
        remove: ["promptSuggestionMode"],
      };
      const callers: Array<Record<string, string>> = [
        { "x-bb-plugin-caller": PLUGIN_TOKEN },
        {
          "x-bb-cli": "1",
          "x-bb-caller-thread": agent.id,
          "x-bb-caller-thread-token": harness.deps.threadTokens.issue(agent.id),
        },
      ];
      for (const headers of callers) {
        expect((await patch(headers, setMode)).status).toBe(403);
        expect((await patch(headers, clearMode)).status).toBe(403);
        // Other keys and namespaces stay open to them.
        expect(
          (
            await patch(headers, {
              pluginId: "bb--composer",
              set: { other: 1 },
            })
          ).status,
        ).toBe(200);
      }
      await expect(
        readJson(await api(harness, thread.id)),
      ).resolves.toMatchObject({
        mode: "automatic",
      });
      expect((await patch({ "x-bb-app-surface": "web" }, setMode)).status).toBe(
        200,
      );
      await expect(
        readJson(await api(harness, thread.id)),
      ).resolves.toMatchObject({
        mode: "off",
      });
    });
  });

  it("lets the owner's Suggest retry a failed sample, but not an automatic request", async () => {
    await withTestHarness(async (harness) => {
      const { thread, host, session, sourceTurnId } = seedOwnerThread(harness);
      let fail = true;
      const responder = registerHostRpcResponder(harness, {
        hostId: host.id,
        sessionId: session.id,
        handle: () =>
          fail
            ? {
                ok: false,
                errorCode: "command_failed",
                errorMessage: "timeout: slow",
              }
            : { ok: true, result: sampleResult("now add a test for it") },
      });
      const first = await api(harness, thread.id, "/sample", {
        trigger: "automatic",
        sourceTurnId,
      });
      await expect(readJson(first)).resolves.toMatchObject({
        status: "failed",
      });
      fail = false;
      const automatic = await api(harness, thread.id, "/sample", {
        trigger: "automatic",
        sourceTurnId,
      });
      await expect(readJson(automatic)).resolves.toMatchObject({
        status: "failed",
      });
      expect(responder.requests).toHaveLength(1);
      const button = await api(harness, thread.id, "/sample", {
        trigger: "button",
        sourceTurnId,
      });
      await expect(readJson(button)).resolves.toMatchObject({
        status: "ready",
        text: "now add a test for it",
      });
      expect(responder.requests).toHaveLength(2);
    });
  });

  it("drops a sample when the thread moves to another environment", async () => {
    await withTestHarness(async (harness) => {
      const info = vi.spyOn(harness.deps.logger, "info");
      const { thread, project, host, session, sourceTurnId } =
        seedOwnerThread(harness);
      const responder = registerHostRpcResponder(harness, {
        hostId: host.id,
        sessionId: session.id,
        handle: () => ({ ok: true, result: sampleResult("x") }),
      });
      const moved = seedEnvironment(harness.deps, {
        hostId: host.id,
        projectId: project.id,
        path: "/tmp/prompt-suggestion-moved",
      });
      let reconnect!: () => void;
      const reconnected = new Promise<void>((resolve) => {
        reconnect = resolve;
      });
      vi.spyOn(harness.deps.hub, "hasDaemonForHost").mockReturnValueOnce(false);
      const wait = vi
        .spyOn(harness.deps.hub, "waitForDaemonForHost")
        .mockImplementationOnce(() => reconnected.then(() => true));
      const pending = api(harness, thread.id, "/sample", {
        trigger: "automatic",
        sourceTurnId,
      });
      await vi.waitFor(() => expect(wait).toHaveBeenCalled());
      harness.db
        .update(threads)
        .set({ environmentId: moved.id })
        .where(eq(threads.id, thread.id))
        .run();
      reconnect();
      await expect(readJson(await pending)).resolves.toMatchObject({
        status: "none",
      });
      expect(responder.requests).toHaveLength(0);
      expect(JSON.stringify(metricLines(info))).toContain(
        '"reason":"before-dispatch"',
      );
    });
  });

  it("records a plugin's direct send as that plugin's even when it names no plugin", async () => {
    await withTestHarness(async (harness) => {
      const { thread } = seedOwnerThread(harness, { status: "active" });
      verifyTestPluginCaller(harness);
      const response = await harness.app.request(
        `/api/v1/threads/${thread.id}/send`,
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-bb-plugin-caller": PLUGIN_TOKEN,
          },
          body: JSON.stringify({
            input: [{ type: "text", text: "from a plugin" }],
            mode: "queue-if-active",
          }),
        },
      );
      expect(response.status).toBe(200);
      expect(listQueuedThreadMessages(harness.db, thread.id)).toMatchObject([
        {
          origin: "plugin",
          originPluginId: "side-chat",
          content: JSON.stringify([
            { type: "text", text: "from a plugin", mentions: [] },
          ]),
        },
      ]);
    });
  });

  it("is ineligible while the drain holds a claimed queued message", async () => {
    await withTestHarness(async (harness) => {
      const { thread, host, session, sourceTurnId } = seedOwnerThread(harness);
      const responder = registerHostRpcResponder(harness, {
        hostId: host.id,
        sessionId: session.id,
        handle: () => ({ ok: true, result: sampleResult("x") }),
      });
      seedQueuedMessage(harness.deps, {
        threadId: thread.id,
        content: [{ type: "text", text: "next thing", mentions: [] }],
      });
      expect(
        claimNextQueuedThreadMessageGroup(
          harness.db,
          harness.deps.hub,
          thread.id,
          () => true,
        ),
      ).toHaveLength(1);
      expect(listQueuedThreadMessages(harness.db, thread.id)).toHaveLength(0);
      await expect(
        readJson(await api(harness, thread.id)),
      ).resolves.toMatchObject({
        eligible: false,
        reason: "queued",
      });
      const sample = await api(harness, thread.id, "/sample", {
        trigger: "button",
        sourceTurnId,
      });
      expect(sample.status).toBe(409);
      expect(responder.requests).toHaveLength(0);
    });
  });

  it("keeps a newer turn's pending sample when an older one settles late", async () => {
    await withTestHarness(async (harness) => {
      const { thread, environment, host, session, sourceTurnId } =
        seedOwnerThread(harness);
      const releases: Array<() => void> = [];
      registerHostRpcResponder(harness, {
        hostId: host.id,
        sessionId: session.id,
        handle: async ({ command }) => {
          await new Promise<void>((resolve) => releases.push(resolve));
          const expected =
            command.type === "thread.prompt_suggestion.sample"
              ? command.expectedProviderTurnId
              : "";
          return {
            ok: true,
            result: sampleResult(`after ${expected}`, expected),
          };
        },
      });
      const first = api(harness, thread.id, "/sample", {
        trigger: "button",
        sourceTurnId,
      });
      await vi.waitFor(() => expect(releases).toHaveLength(1));
      const latest = seedTurn(harness, {
        threadId: thread.id,
        environmentId: environment.id,
        index: 2,
      });
      const second = api(harness, thread.id, "/sample", {
        trigger: "button",
        sourceTurnId: latest,
      });
      await vi.waitFor(() => expect(releases).toHaveLength(2));
      releases[0]!();
      await first;
      await expect(
        readJson(await api(harness, thread.id)),
      ).resolves.toMatchObject({
        sourceTurnId: latest,
        status: "pending",
      });
      releases[1]!();
      await expect(readJson(await second)).resolves.toMatchObject({
        sourceTurnId: latest,
        status: "ready",
        text: "after codex-turn-2",
      });
    });
  });

  it("drops an automatic sample when the owner switches to Button before it lands", async () => {
    await withTestHarness(async (harness) => {
      const info = vi.spyOn(harness.deps.logger, "info");
      const { thread, host, session, sourceTurnId } = seedOwnerThread(harness);
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const responder = registerHostRpcResponder(harness, {
        hostId: host.id,
        sessionId: session.id,
        handle: async () => {
          await gate;
          return { ok: true, result: sampleResult("not asked for") };
        },
      });
      await api(harness, thread.id, "/mode", { mode: "automatic" });
      const pending = api(harness, thread.id, "/sample", {
        trigger: "automatic",
        sourceTurnId,
      });
      await vi.waitFor(() => expect(responder.requests).toHaveLength(1));
      await api(harness, thread.id, "/mode", { mode: "button" });
      release();
      await expect(readJson(await pending)).resolves.toMatchObject({
        mode: "button",
        status: "none",
        text: null,
      });
      expect(JSON.stringify(metricLines(info))).toContain(
        '"outcome":"dropped"',
      );
    });
  });

  it("rechecks the mode after waiting for a reconnecting host and sends nothing once it is Off", async () => {
    await withTestHarness(async (harness) => {
      const info = vi.spyOn(harness.deps.logger, "info");
      const { thread, host, session, sourceTurnId } = seedOwnerThread(harness);
      const responder = registerHostRpcResponder(harness, {
        hostId: host.id,
        sessionId: session.id,
        handle: () => ({ ok: true, result: sampleResult("x") }),
      });
      let reconnect!: () => void;
      const reconnected = new Promise<void>((resolve) => {
        reconnect = resolve;
      });
      vi.spyOn(harness.deps.hub, "hasDaemonForHost").mockReturnValueOnce(false);
      const wait = vi
        .spyOn(harness.deps.hub, "waitForDaemonForHost")
        .mockImplementationOnce(() => reconnected.then(() => true));
      await api(harness, thread.id, "/mode", { mode: "automatic" });
      const pending = api(harness, thread.id, "/sample", {
        trigger: "automatic",
        sourceTurnId,
      });
      await vi.waitFor(() => expect(wait).toHaveBeenCalled());
      await api(harness, thread.id, "/mode", { mode: "off" });
      reconnect();
      await expect(readJson(await pending)).resolves.toMatchObject({
        mode: "off",
        status: "none",
      });
      expect(responder.requests).toHaveLength(0);
      expect(JSON.stringify(metricLines(info))).toContain(
        '"reason":"before-dispatch"',
      );
    });
  });
});

describe("experimental prompt suggestions: Claude Code", () => {
  it("treats an owner's Claude Code thread like a Codex one: eligible, Automatic by default", async () => {
    await withTestHarness(async (harness) => {
      const { thread, sourceTurnId } = seedOwnerThread(harness, {
        providerId: "claude-code",
      });
      await expect(readJson(await api(harness, thread.id))).resolves.toEqual({
        mode: "automatic",
        eligible: true,
        reason: null,
        sourceTurnId,
        status: "none",
        text: null,
      });
      const mode = await api(harness, thread.id, "/mode", { mode: "button" });
      expect(mode.status).toBe(200);
      await expect(readJson(mode)).resolves.toMatchObject({ mode: "button" });
    });
  });

  it.each([
    { mode: "automatic" as const, trigger: "automatic" as const },
    { mode: "button" as const, trigger: "button" as const },
  ])(
    "sends a $trigger sample for an owner turn to the bridge and records its tokens",
    async ({ mode, trigger }) => {
      await withTestHarness(async (harness) => {
        const { thread, environment, host, session, sourceTurnId } =
          seedOwnerThread(harness, { providerId: "claude-code" });
        if (mode !== "automatic") {
          await api(harness, thread.id, "/mode", { mode });
        }
        const info = vi.spyOn(harness.deps.logger, "info");
        const responder = registerHostRpcResponder(harness, {
          hostId: host.id,
          sessionId: session.id,
          handle: ({ command }) => {
            expect(command).toEqual({
              type: "thread.prompt_suggestion.sample",
              environmentId: environment.id,
              threadId: thread.id,
              expectedProviderTurnId: "codex-turn-1",
              prompt: expect.stringContaining(
                "Predict the human user's next message",
              ),
            });
            return { ok: true, result: sampleResult("now ship it") };
          },
        });
        const response = await api(harness, thread.id, "/sample", {
          trigger,
          sourceTurnId,
        });
        await expect(readJson(response)).resolves.toMatchObject({
          status: "ready",
          text: "now ship it",
        });
        expect(responder.requests).toHaveLength(1);
        expect(metricLines(info)).toContainEqual(
          expect.objectContaining({
            inputTokens: 4200,
            cachedInputTokens: 4000,
            outputTokens: 9,
          }),
        );
      });
    },
  );

  it.each([
    {
      label: "a worker's message",
      turn: { initiator: "agent" as const, senderThreadId: "thr_worker" },
    },
    {
      label: "a Crew or BB notice",
      turn: {
        initiator: "system" as const,
        systemMessageKind: "child-completed" as const,
      },
    },
    {
      label: "a plugin or automation send",
      turn: { originPluginId: "scheduled-send" },
    },
    { label: "a spawn start", turn: { source: "spawn" as const } },
    {
      label: "machine text sent as the owner",
      turn: { text: "[bb automation due:nightly] Check status" },
    },
  ])("never samples a Claude Code turn after $label", async ({ turn }) => {
    await withTestHarness(async (harness) => {
      const { thread, sourceTurnId } = seedOwnerThread(
        harness,
        { providerId: "claude-code" },
        turn,
      );
      await expect(
        readJson(await api(harness, thread.id)),
      ).resolves.toMatchObject({
        eligible: false,
        reason: "not-owner-turn",
      });
      for (const trigger of ["automatic", "button"] as const) {
        const response = await api(harness, thread.id, "/sample", {
          trigger,
          sourceTurnId,
        });
        expect(response.status).toBe(409);
        await expect(readJson(response)).resolves.toMatchObject({
          code: "prompt_suggestion_ineligible",
          details: { reason: "not-owner-turn" },
        });
      }
    });
  });

  it("drops a Claude Code answer once a newer turn lands", async () => {
    await withTestHarness(async (harness) => {
      const { thread, environment, host, session, sourceTurnId } =
        seedOwnerThread(harness, { providerId: "claude-code" });
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const responder = registerHostRpcResponder(harness, {
        hostId: host.id,
        sessionId: session.id,
        handle: async () => {
          await gate;
          return { ok: true, result: sampleResult("now ship it") };
        },
      });
      const pending = api(harness, thread.id, "/sample", {
        trigger: "automatic",
        sourceTurnId,
      });
      await new Promise((resolve) => setTimeout(resolve, 50));
      seedTurn(harness, {
        threadId: thread.id,
        environmentId: environment.id,
        index: 2,
      });
      release();
      await pending;
      await expect(
        readJson(await api(harness, thread.id)),
      ).resolves.toMatchObject({
        sourceTurnId: "turn-2",
        status: "none",
        text: null,
      });
      expect(responder.requests).toHaveLength(1);
    });
  });
});
