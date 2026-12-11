import { describe, expect, it } from "vitest";
import {
  classifyStoredProviderThreadClaim,
  createPendingInteraction,
  getThread,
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
  registerHostRpcResponder,
  registerProviderHostRpcResponder,
  type HostRpcHandlerResult,
} from "../helpers/host-rpc.js";
import { readJson } from "../helpers/json.js";
import {
  seedEnvironment,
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
