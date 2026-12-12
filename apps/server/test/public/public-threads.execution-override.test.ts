import { runQueuedMessageDispatch } from "../../src/services/threads/queued-message-dispatch.js";
import {
  encodeClientTurnRequestIdNumber,
  threadScope,
  turnScope,
  turnRequestEventDataSchema,
} from "@bb/domain";
import { textInput } from "../helpers/prompt-input.js";
import { describe, expect, it, vi } from "vitest";
import {
  classifyStoredProviderThreadClaim,
  createPendingInteraction,
  getThread,
  getActivePendingInteractionForThread,
  getLastStoredProviderThreadId,
  getThreadExecutionOverride,
  getQueuedThreadMessage,
  setThreadExecutionOverride,
} from "@bb/db";
import { listEvents } from "@bb/db/testing";
import { createDeferredPromise } from "@bb/test-helpers";
import {
  seedThreadSessionOptionSelections,
  resolvePendingThreadSessionOptions,
} from "../../src/services/threads/thread-session-options.js";
import { buildExecutionOptions } from "../../src/services/threads/thread-commands.js";
import { availableModelFixture } from "../helpers/available-models.js";
import { configuredAcpProvider } from "../helpers/provider-registry.js";
import { catalogAnswer } from "../helpers/provider-model-catalogs.js";
import {
  EMPTY_WORKSPACE_AGENT_CONTEXT,
  registerHostRpcResponder,
  registerProviderHostRpcResponder,
  type HostRpcHandlerResult,
} from "../helpers/host-rpc.js";
import { readJson } from "../helpers/json.js";
import {
  seedEnvironment,
  seedEvent,
  seedHostSession,
  seedProjectWithSource,
  seedThread,
  seedThreadRuntimeState,
  seedQueuedMessage,
  seedTurnStarted,
} from "../helpers/seed.js";
import { withTestHarness } from "../helpers/test-app.js";
import type { TestAppHarness } from "../helpers/test-app.js";

function stubProviderCatalog(
  harness: TestAppHarness,
  hostId: string,
  sessionId: string,
  providerId: string,
  model: string,
): void {
  registerProviderHostRpcResponder(harness, {
    hostId,
    sessionId,
    modelsByProviderId: {
      [providerId]: {
        models: [
          {
            id: model,
            model,
            displayName: model,
            description: "",
            reasoningDiscovery: "known" as const,
            supportedReasoningEfforts: [
              { reasoningEffort: "low", description: "" },
              { reasoningEffort: "medium", description: "" },
              { reasoningEffort: "high", description: "" },
              { reasoningEffort: "xhigh", description: "" },
              { reasoningEffort: "max", description: "" },
            ],
            defaultReasoningEffort: "medium",
            isDefault: true,
          },
        ],
        selectedOnlyModels: [],
      },
    },
  });
}

function seedProviderThread(
  harness: TestAppHarness,
  providerId = "claude-code",
) {
  const { host, session } = seedHostSession(harness.deps, {
    id: `host-override-${providerId}`,
  });
  const { project } = seedProjectWithSource(harness.deps, { hostId: host.id });
  const environment = seedEnvironment(harness.deps, {
    hostId: host.id,
    projectId: project.id,
  });
  const thread = seedThread(harness.deps, {
    projectId: project.id,
    environmentId: environment.id,
    providerId,
  });
  return { host, session, thread };
}

function patchThread(harness: TestAppHarness, threadId: string, body: unknown) {
  return harness.app.request(`/api/v1/threads/${threadId}`, {
    method: "PATCH",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

describe("PATCH /threads/:id execution override", () => {
  for (const provider of [
    { id: "codex", model: "gpt-5.6-sol" },
    { id: "claude-code", model: "claude-opus-4-8" },
    { id: "pi", model: "openai/gpt-5.4" },
    { id: "acp-grok", model: "gpt-5.3-codex" },
  ]) {
    it(`persists a catalog-scoped model + reasoning override for ${provider.id}`, async () => {
      await withTestHarness(async (harness) => {
        const { host, session, thread } = seedProviderThread(
          harness,
          provider.id,
        );
        stubProviderCatalog(
          harness,
          host.id,
          session.id,
          provider.id,
          provider.model,
        );

        const response = await patchThread(harness, thread.id, {
          model: provider.model,
          reasoningLevel: "high",
        });

        expect(response.status).toBe(200);
        expect(getThreadExecutionOverride(harness.db, thread.id)).toEqual({
          modelOverride: provider.model,
          reasoningLevelOverride: "high",
        });
      });
    });
  }

  it("rejects a model that is not in the provider's catalog", async () => {
    await withTestHarness(async (harness) => {
      const { host, session, thread } = seedProviderThread(harness);
      stubProviderCatalog(
        harness,
        host.id,
        session.id,
        "claude-code",
        "claude-opus-4-8",
      );

      const response = await patchThread(harness, thread.id, {
        model: "gpt-5",
      });

      expect(response.status).toBe(400);
      const body = await readJson(response);
      expect(JSON.stringify(body)).toContain(
        "not available in this thread's claude-code model catalog",
      );
      expect(getThreadExecutionOverride(harness.db, thread.id)).toEqual({
        modelOverride: null,
        reasoningLevelOverride: null,
      });
    });
  });
});

function seedSwitch(
  harness: TestAppHarness,
  release: () => Promise<boolean> = async () => false,
) {
  const { host, session, thread } = seedProviderThread(harness);
  seedThreadRuntimeState(harness.deps, {
    threadId: thread.id,
    environmentId: thread.environmentId,
    providerThreadId: "old-session",
    model: "old-model",
    permissionMode: "auto",
    reasoningLevel: "high",
  });
  setThreadExecutionOverride(harness.db, {
    threadId: thread.id,
    modelOverride: "old-model",
    reasoningLevelOverride: "high",
  });
  const responder = registerHostRpcResponder(harness, {
    hostId: host.id,
    sessionId: session.id,
    handle: async ({ command }): Promise<HostRpcHandlerResult> => {
      if (command.type === "provider.list_models") {
        return catalogAnswer([
          availableModelFixture({
            model:
              command.providerId === "codex" ? "gpt-6.3-astra" : "gemini-test",
            reasoningLevels: ["low", "high"],
            isDefault: true,
          }),
        ]);
      }
      if (command.type === "host.read_workspace_agent_context")
        return { ok: true, result: EMPTY_WORKSPACE_AGENT_CONTEXT };
      if (command.type === "thread.start")
        return { ok: true, result: { providerThreadId: "new-session" } };
      if (command.type === "thread.stop" && command.intent === "release") {
        return {
          ok: true,
          result: {
            providerCheckpointId: null,
            activeTurnRetained: await release(),
          },
        };
      }
      throw new Error(`Unexpected ${command.type}`);
    },
  });
  return { thread, responder };
}

it("switches an idle thread to a registered ACP provider without inheriting options or shifting historical claims", async () => {
  await withTestHarness(
    {
      extraProviders: [
        await configuredAcpProvider({
          id: "antigravity",
          displayName: "Antigravity",
          command: "agy",
          args: ["acp"],
          dialect: "antigravity",
        }),
      ],
    },
    async (harness) => {
      const { thread } = seedSwitch(harness);
      const threadId = thread.id;
      seedThreadSessionOptionSelections(harness.deps, {
        thread,
        selections: { old: true },
      });
      expect(resolvePendingThreadSessionOptions(harness.db, threadId)).toEqual({
        old: true,
      });
      const scheduled = seedQueuedMessage(harness.deps, {
        threadId,
        content: [{ type: "text", text: "later", mentions: [] }],
        model: "old-model",
        reasoningLevel: "high",
        permissionMode: "auto",
        serviceTier: "fast",
        sendAt: Date.now() + 3600000,
        waitingOn: { kind: "time" },
      });
      const before = listEvents(harness.db, { threadId });
      const providerId = "acp-antigravity";
      const response = await patchThread(harness, threadId, { providerId });
      expect(await readJson(response)).toMatchObject({
        id: threadId,
        providerId,
        environmentId: thread.environmentId,
      });
      expect(getLastStoredProviderThreadId(harness.db, threadId)).toBeNull();
      expect(resolvePendingThreadSessionOptions(harness.db, threadId)).toEqual(
        {},
      );
      expect(
        await buildExecutionOptions(harness.deps, {}, { threadId }),
      ).toMatchObject({
        model: "gemini-test",
        reasoningLevel: "low",
        permissionMode: "accept-edits",
        serviceTier: "default",
      });
      expect(getQueuedThreadMessage(harness.db, scheduled.id)).toMatchObject({
        content: scheduled.content,
        sendAt: scheduled.sendAt,
        waitingOn: scheduled.waitingOn,
        model: "gemini-test",
        reasoningLevel: "low",
        permissionMode: "accept-edits",
        serviceTier: "default",
      });
      const events = listEvents(harness.db, { threadId });
      expect(events.slice(0, -1)).toEqual(before);
      const clear = events.at(-1)!;
      expect(clear).toMatchObject({
        type: "system/operation",
        providerThreadId: null,
      });
      expect(JSON.parse(clear.data)).toMatchObject({
        operation: "context_clear",
        status: "completed",
        metadata: { previousProviderId: "claude-code", providerId },
      });
      for (const [provider, claim] of [
        ["claude-code", "foreign"],
        [providerId, "unannounced"],
      ] as const) {
        const other = seedThread(harness.deps, {
          providerId: provider,
          projectId: thread.projectId,
          environmentId: thread.environmentId,
        });
        expect(
          classifyStoredProviderThreadClaim(harness.db, {
            threadId: other.id,
            providerThreadId: "old-session",
          }),
        ).toBe(claim);
      }
      expect(
        (
          await patchThread(harness, threadId, {
            providerId,
            title: "Same provider",
          })
        ).status,
      ).toBe(200);
      expect(listEvents(harness.db, { threadId })).toEqual(events);
    },
  );
});

it("refuses invalid targets and retained live turns without partially updating or clearing", async () => {
  await withTestHarness(async (harness) => {
    const { thread, responder } = seedSwitch(harness, async () => true);
    const before = getThread(harness.db, thread.id);
    const events = listEvents(harness.db, { threadId: thread.id });
    for (const patch of [
      { providerId: "unknown" },
      { providerId: "codex", model: "old-model" },
      { providerId: "codex", reasoningLevel: "max" },
    ]) {
      expect(
        (
          await patchThread(harness, thread.id, {
            ...patch,
            title: "Not written",
          })
        ).status,
      ).toBe(400);
    }
    expect(
      responder.requests.some((r) => r.command.type === "thread.stop"),
    ).toBe(false);
    expect(
      (
        await patchThread(harness, thread.id, {
          providerId: "codex",
          title: "Not written",
        })
      ).status,
    ).toBe(409);
    expect(getThread(harness.db, thread.id)).toEqual(before);
    expect(listEvents(harness.db, { threadId: thread.id })).toEqual(events);
  });
});

it("excludes a concurrent start and rechecks unresolved interactions on commit", async () => {
  await withTestHarness(async (harness) => {
    const entered = createDeferredPromise<void>();
    const release = createDeferredPromise<boolean>();
    const { thread } = seedSwitch(harness, () => {
      entered.resolve();
      return release.promise;
    });
    const threadId = thread.id;
    const switching = patchThread(harness, threadId, {
      providerId: "codex",
      model: "gpt-6.3-astra",
      reasoningLevel: "high",
    });
    try {
      await entered.promise;
      const send = await harness.app.request(
        `/api/v1/threads/${threadId}/send`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            input: [{ type: "text", text: "race", mentions: [] }],
            mode: "start",
          }),
        },
      );
      expect(send.status).toBe(409);
      createPendingInteraction(harness.db, {
        threadId,
        originKind: "plugin",
        pluginId: "approval",
        rendererId: "question",
        turnId: null,
        payload: "{}",
      });
    } finally {
      release.resolve(false);
    }
    expect((await switching).status).toBe(409);
    expect(getThread(harness.db, threadId)).toMatchObject({
      providerId: thread.providerId,
      modelOverride: "old-model",
    });
    expect(getLastStoredProviderThreadId(harness.db, threadId)).toBe(
      "old-session",
    );
  });
});

it("rejects a non-idle thread even without a stored turn", async () => {
  await withTestHarness(async (harness) => {
    const { thread } = seedProviderThread(harness);
    const active = seedThread(harness.deps, {
      projectId: thread.projectId,
      environmentId: thread.environmentId,
      providerId: "claude-code",
      status: "active",
    });
    expect(
      (await patchThread(harness, active.id, { providerId: "codex" })).status,
    ).toBe(409);
    expect(getThread(harness.db, active.id)).toEqual(active);
    expect(listEvents(harness.db, { threadId: active.id })).toEqual([]);
  });
});

it("does not switch an idle row with an open turn", async () => {
  await withTestHarness(async (harness) => {
    const { thread, responder } = seedSwitch(harness);
    seedTurnStarted(harness.deps, { threadId: thread.id, turnId: "open" });
    expect(
      (await patchThread(harness, thread.id, { providerId: "codex" })).status,
    ).toBe(409);
    expect(responder.requests).toHaveLength(0);
    expect(getLastStoredProviderThreadId(harness.db, thread.id)).toBe(
      "old-session",
    );
  });
});

it("gives a due scheduled turn only the conversation before the switch and preserves unrelated approvals", async () => {
  await withTestHarness(async (harness) => {
    const { thread, responder } = seedSwitch(harness);
    const threadId = thread.id;
    const other = seedThread(harness.deps, {
      projectId: thread.projectId,
      environmentId: thread.environmentId,
    });
    const approval = createPendingInteraction(harness.db, {
      threadId: other.id,
      providerId: other.providerId,
      providerThreadId: "other-session",
      providerRequestId: "approval",
      turnId: "unrelated",
      payload: "{}",
    });
    const base = {
      threadId,
      providerThreadId: "old-session",
      scope: turnScope("previous"),
    };
    seedTurnStarted(harness.deps, { ...base, turnId: "previous" });
    seedEvent(harness.deps, {
      ...base,
      sequence: 4,
      type: "turn/input/accepted",
      data: {
        providerThreadId: base.providerThreadId,
        clientRequestId: encodeClientTurnRequestIdNumber({ value: 1 }),
      },
    });
    seedEvent(harness.deps, {
      ...base,
      sequence: 5,
      type: "item/completed",
      data: {
        providerThreadId: base.providerThreadId,
        item: {
          type: "agentMessage",
          id: "response",
          text: "Second choice: marigold",
        },
      },
    });
    seedEvent(harness.deps, {
      ...base,
      sequence: 6,
      type: "turn/completed",
      data: { providerThreadId: base.providerThreadId, status: "completed" },
    });
    seedQueuedMessage(harness.deps, {
      threadId,
      content: textInput("Which was second?"),
      sendAt: 1,
      waitingOn: { kind: "time" },
    });
    expect(
      (await patchThread(harness, threadId, { providerId: "codex" })).status,
    ).toBe(200);
    await runQueuedMessageDispatch(harness.deps, {
      kind: "time-reached",
      now: Date.now(),
    });
    await vi.waitFor(() =>
      expect(responder.requests.map(({ command }) => command.type)).toContain(
        "thread.start",
      ),
    );
    const start = responder.requests.find(
      ({ command }) => command.type === "thread.start",
    )!.command;
    if (start.type !== "thread.start") throw new Error("Expected thread.start");
    expect(start.input).toEqual([
      expect.objectContaining({
        visibility: "agent-only",
        text: expect.stringMatching(/Prior task[\s\S]+Second choice: marigold/),
      }),
      ...textInput("Which was second?"),
    ]);
    expect(getActivePendingInteractionForThread(harness.db, other.id)).toEqual(
      approval,
    );
  });
});

it.each([false, true])(
  "quotes the latest reversal without importing cleared, hidden, nested, sensitive or post-switch text (truncated: %s)",
  async (truncated) => {
    await withTestHarness(async (harness) => {
      const { thread, responder } = seedSwitch(harness);
      const threadId = thread.id;
      const previous = turnRequestEventDataSchema.parse(
        JSON.parse(listEvents(harness.db, { threadId })[1]!.data),
      );
      seedEvent(harness.deps, {
        threadId,
        sequence: 3,
        scope: threadScope(),
        type: "system/operation",
        data: {
          operation: "context_clear",
          operationId: "ordinary",
          status: "completed",
          message: "Reset",
        },
      });
      seedEvent(harness.deps, {
        threadId,
        sequence: 4,
        scope: threadScope(),
        type: "client/turn/requested",
        data: {
          ...previous,
          initiator: "agent",
          senderThreadId: "thr_sender",
          requestId: encodeClientTurnRequestIdNumber({ value: 2 }),
          input: [
            {
              type: "text",
              text: "injected earlier",
              visibility: "agent-only",
              mentions: [],
            },
            { type: "localFile", path: "/private/attachment" },
            ...textInput(
              "🌻".repeat(truncated ? 25000 : 1) +
                "\r\nReject blue. Choose green.",
            ),
          ],
        },
      });
      const reply = (
        sequence: number,
        text: string,
        parentToolCallId?: string,
      ) =>
        seedEvent(harness.deps, {
          threadId,
          providerThreadId: "old-session",
          sequence,
          type: "item/completed",
          scope: turnScope("prior"),
          data: {
            item: {
              type: "agentMessage",
              id: String(sequence),
              text,
              parentToolCallId,
            },
          },
        });
      reply(
        5,
        [
          "API_KEY=synthetic-sentinel",
          "Checked apps/server/src/services/threads/deferred-first-turn-context.ts:76 at 1730000000000 per CLAUDE.md",
          "the datadog key is " + "ab12".repeat(8),
          "cd34".repeat(8),
          "Use bb/keep-conversation-across-bb-provider-switches-thr_test instead.",
          "Reject the old change.",
        ].join("\n"),
      );
      for (let sequence = 6; sequence < 136; sequence++)
        reply(sequence, "nested output", "nested");
      seedEvent(harness.deps, {
        threadId,
        providerThreadId: "old-session",
        sequence: 136,
        type: "item/completed",
        scope: turnScope("prior"),
        data: {
          item: {
            type: "userMessage",
            id: "echo",
            content: [{ type: "text", text: "provider echo" }],
          },
        },
      });
      expect(
        (await patchThread(harness, threadId, { providerId: "codex" })).status,
      ).toBe(200);
      reply(138, "after switch");
      const response = await harness.app.request(
        `/api/v1/threads/${threadId}/send`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            input: textInput("Which color?"),
            mode: "start",
          }),
        },
      );
      expect(response.status).toBe(200);
      await vi.waitFor(() =>
        expect(responder.requests.map(({ command }) => command.type)).toContain(
          "thread.start",
        ),
      );
      const command = responder.requests.find(
        ({ command }) => command.type === "thread.start",
      )!.command;
      if (command.type !== "thread.start" || command.input[0]?.type !== "text")
        throw new Error("Expected text in a fresh session");
      const history = command.input[0].text;
      expect(Buffer.byteLength(history)).toBeLessThanOrEqual(80 * 1024);
      expect(history).toContain("through switch #137");
      expect(history).toContain("#4 Agent:");
      expect(history).toContain(
        "deferred-first-turn-context.ts:76 at 1730000000000 per CLAUDE.md",
      );
      expect(history).toContain(
        "bb/keep-conversation-across-bb-provider-switches-thr_test",
      );
      expect(history).toContain("Reject the old change.");
      expect(history).toContain(
        `Older history truncated: ${truncated ? "yes" : "no"}`,
      );
      expect(history).toContain("🌻\n> Reject blue. Choose green.");
      expect(history).not.toMatch(
        /�|Prior task|injected earlier|attachment|synthetic-sentinel|ab12|cd34|nested output|provider echo|after switch/,
      );
    });
  },
);
