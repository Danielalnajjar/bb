import { fileURLToPath } from "node:url";
import {
  createServerPlacedThread,
  completedTurns,
} from "../helpers/server-placed.js";
import { installCrew, eligibilityInput } from "../helpers/crew-eligibility.js";
import { eq } from "drizzle-orm";
import { z } from "zod";
import {
  hostDaemonSessions,
  upsertInstalledPlugin,
  getThreadPluginMetadata,
  getQueuedThreadMessage,
  getThread,
  listQueuedThreadMessages,
  setQueuedThreadMessageGroupBoundary,
  getOwnerUserId,
} from "@bb/db";
import {
  THREAD_CONTEXT_CLEAR_OPERATION,
  turnRequestEventDataSchema,
  turnScope,
  type PromptInput,
  type TurnRequestEventData,
} from "@bb/domain";
import {
  type MessageDispatchHookContext,
  type PluginHookName,
} from "@get-bb/plugin-sdk";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  invokePluginInline,
  setPluginHookProvider,
  type PluginHookRegistration,
} from "../../src/services/plugins/plugin-hook-registry.js";
import {
  createQueuedMessageForThread,
  releaseStaleQueuedMessageDispatchClaims,
  sendNextQueuedMessageIfPresent,
  sendQueuedMessageNow,
} from "../../src/services/threads/queued-messages.js";
import { moveThreadStatus } from "../helpers/thread-status.js";
import { setPluginThreadEventEmitter } from "../../src/services/plugins/plugin-thread-events.js";
import { recordQueuedMessageEvents } from "../helpers/plugin-thread-events.js";
import { runQueuedMessageDispatch } from "../../src/services/threads/queued-message-dispatch.js";
import { createThreadFromRequest } from "../../src/services/threads/thread-create.js";
import { toThreadQueuedMessage } from "../../src/services/threads/thread-queued-messages.js";
import { acceptThreadSendRequest } from "../../src/services/threads/thread-send-request.js";
import { buildTurnFailedEvent } from "../../src/services/threads/turn-failed.js";
import {
  internalAuthHeaders,
  listQueuedThreadCommands,
} from "../helpers/commands.js";
import {
  EMPTY_WORKSPACE_AGENT_CONTEXT,
  registerHostRpcResponder,
} from "../helpers/host-rpc.js";
import { textInput } from "../helpers/prompt-input.js";
import {
  seedEnvironment,
  seedHostSession,
  seedProjectWithSource,
  seedThread,
  seedEvent,
  seedThreadRuntimeState,
  seedTurnStarted,
} from "../helpers/seed.js";
import {
  startTestServer,
  withTestHarness,
  type TestAppHarness,
} from "../helpers/test-app.js";
import { listEvents } from "@bb/db/testing";

const WORKSPACE_PATH = "/tmp/dispatcher-paths-project";

type HookRegistry = {
  [K in PluginHookName]: PluginHookRegistration<K>[];
};

function installDispatchHook(
  handler: (
    context: MessageDispatchHookContext,
  ) =>
    | { action: "proceed" }
    | { action: "wait"; reason: string }
    | Promise<{ action: "proceed" } | { action: "wait"; reason: string }>,
): void {
  const registry: HookRegistry = {
    "thread.delete_finalize": [],
    "message.dispatch": [{ pluginId: "dispatcher-paths-test", handler }],
  };
  setPluginHookProvider({
    listHooks: (hook) => registry[hook],
    invokeHook: (_pluginId, _label, run) => invokePluginInline(run),
    decisionTimeoutMs: 10_000,
    isLoadingPlugins: () => false,
  });
}

afterEach(() => {
  setPluginHookProvider(undefined);
  setPluginThreadEventEmitter(undefined);
});

async function queueGroupOfTwo(
  harness: TestAppHarness,
  thread: Parameters<typeof acceptThreadSendRequest>[1]["thread"],
  sendAt: number,
  model?: string,
): Promise<string[]> {
  for (const text of ["First", "Second"]) {
    await acceptThreadSendRequest(harness.deps, {
      senderUserId: null,
      payload: {
        input: textInput(text),
        mode: "queue-if-active",
        sendAt,
        ...(model ? { model } : {}),
      },
      thread,
    });
  }
  const rows = listQueuedThreadMessages(harness.db, thread.id);
  expect(
    setQueuedThreadMessageGroupBoundary({
      db: harness.db,
      notifier: harness.hub,
      threadId: thread.id,
      expectedGroupedPrefixQueuedMessageIds: rows.map((row) => row.id),
      groupBoundaryQueuedMessageId: rows[1]!.id,
    }).kind,
  ).toBe("updated");
  return rows.map((row) => row.id);
}

function seedRunnableThread(
  harness: TestAppHarness,
  args: { hostId: string; status: "idle" | "active"; title?: string },
) {
  const { host, session } = seedHostSession(harness.deps, {
    id: args.hostId,
  });
  const { project } = seedProjectWithSource(harness.deps, {
    hostId: host.id,
    path: WORKSPACE_PATH,
  });
  const environment = seedEnvironment(harness.deps, {
    hostId: host.id,
    projectId: project.id,
    path: WORKSPACE_PATH,
  });
  const thread = seedThread(harness.deps, {
    environmentId: environment.id,
    projectId: project.id,
    status: args.status,
    ...(args.title !== undefined ? { title: args.title } : {}),
  });
  seedThreadRuntimeState(harness.deps, {
    environmentId: environment.id,
    providerThreadId: `provider-${args.hostId}`,
    threadId: thread.id,
  });
  if (args.status === "active") {
    seedTurnStarted(harness.deps, {
      environmentId: environment.id,
      threadId: thread.id,
      turnId: `turn-${args.hostId}`,
      providerThreadId: `provider-${args.hostId}`,
    });
  }
  return { environment, host, project, session, thread };
}

function turnRequests(
  harness: TestAppHarness,
  threadId: string,
): TurnRequestEventData[] {
  return listEvents(harness.db, { threadId })
    .filter((event) => event.type === "client/turn/requested")
    .map((event) => turnRequestEventDataSchema.parse(JSON.parse(event.data)));
}

function queuedRows(harness: TestAppHarness, threadId: string) {
  return listQueuedThreadMessages(harness.db, threadId).map(
    toThreadQueuedMessage,
  );
}

function firstText(request: TurnRequestEventData | undefined): string {
  const first = request?.input[0];
  return first?.type === "text" ? first.text : "";
}

describe("first message of a pending thread", () => {
  it("keeps the sender thread that started it", async () => {
    await withTestHarness(async (harness) => {
      installDispatchHook(() => ({ action: "wait", reason: "Not yet" }));
      const { host, project } = seedRunnableThread(harness, {
        hostId: "host-pending-sender",
        status: "idle",
      });
      const sender = seedThread(harness.deps, {
        projectId: project.id,
        title: "Sender",
      });
      const pending = await createThreadFromRequest(harness.deps, {
        createdByUserId: getOwnerUserId(harness.db),
        environment: {
          type: "host",
          hostId: host.id,
          workspace: { type: "unmanaged", path: WORKSPACE_PATH },
        },
        input: textInput("Created first"),
        origin: "app",
        projectId: project.id,
        providerId: "codex",
        startedOnBehalfOf: null,
      });
      expect(pending.status).toBe("pending");
      setPluginHookProvider(undefined);

      await acceptThreadSendRequest(harness.deps, {
        senderUserId: null,
        payload: {
          input: textInput("Please review the plan"),
          mode: "auto",
          senderThreadId: sender.id,
        },
        thread: pending,
      });

      const [request] = turnRequests(harness, pending.id);
      expect(request).toMatchObject({
        initiator: "agent",
        senderThreadId: sender.id,
      });
      expect(firstText(request)).toContain(sender.id);
      expect(firstText(request)).toContain("Please review the plan");
    });
  });
});

describe("the plugin that sent a turn", () => {
  function failedTurnSender(harness: TestAppHarness, threadId: string) {
    moveThreadStatus(harness.deps, { move: "run.failed", threadId });
    return buildTurnFailedEvent(harness.db, threadId)?.originPluginId;
  }

  it("is recorded on an inline send and reported when the turn fails", async () => {
    await withTestHarness(async (harness) => {
      const { thread } = seedRunnableThread(harness, {
        hostId: "host-plugin-inline",
        status: "idle",
      });
      await acceptThreadSendRequest(harness.deps, {
        senderUserId: null,
        payload: {
          input: textInput("Run the check"),
          mode: "steer-if-active",
          originPluginId: "automations",
        },
        thread,
      });

      expect(turnRequests(harness, thread.id).at(-1)?.originPluginId).toBe(
        "automations",
      );
      expect(failedTurnSender(harness, thread.id)).toBe("automations");
    });
  });

  it("survives the queue when the message is released later", async () => {
    await withTestHarness(async (harness) => {
      const { thread } = seedRunnableThread(harness, {
        hostId: "host-plugin-queued",
        status: "idle",
      });
      const sendAt = Date.now() + 60_000;
      const response = await acceptThreadSendRequest(harness.deps, {
        senderUserId: null,
        payload: {
          input: textInput("Later"),
          mode: "auto",
          originPluginId: "automations",
          sendAt,
        },
        thread,
      });
      expect(response.delivery).toBe("queued");

      await runQueuedMessageDispatch(harness.deps, {
        kind: "time-reached",
        now: sendAt + 1,
      });

      expect(firstText(turnRequests(harness, thread.id).at(-1))).toBe("Later");
      expect(failedTurnSender(harness, thread.id)).toBe("automations");
    });
  });

  it("is recorded on the first turn of a thread a plugin spawns", async () => {
    await withTestHarness(async (harness) => {
      const { host, project } = seedRunnableThread(harness, {
        hostId: "host-plugin-spawn",
        status: "idle",
      });
      const spawned = await createThreadFromRequest(harness.deps, {
        createdByUserId: getOwnerUserId(harness.db),
        environment: {
          type: "host",
          hostId: host.id,
          workspace: { type: "unmanaged", path: WORKSPACE_PATH },
        },
        input: textInput("First run"),
        origin: "plugin",
        originPluginId: "automations",
        projectId: project.id,
        providerId: "codex",
        startedOnBehalfOf: null,
      });

      expect(turnRequests(harness, spawned.id)).toEqual([
        expect.objectContaining({ originPluginId: "automations" }),
      ]);
    });
  });

  it("is null for a message nobody sent through a plugin", async () => {
    await withTestHarness(async (harness) => {
      const { thread } = seedRunnableThread(harness, {
        hostId: "host-plugin-user",
        status: "idle",
      });
      await acceptThreadSendRequest(harness.deps, {
        senderUserId: null,
        payload: { input: textInput("By hand"), mode: "auto" },
        thread,
      });

      expect(
        turnRequests(harness, thread.id).at(-1)?.originPluginId,
      ).toBeUndefined();
      expect(failedTurnSender(harness, thread.id)).toBeNull();
    });
  });
});

describe("queued delivery mode", () => {
  it.each([
    { mode: "queue-if-active", steers: false },
    { mode: "steer", steers: true },
  ] as const)(
    "a $mode message that comes due during a running turn steers: $steers",
    async ({ mode, steers }) => {
      await withTestHarness(async (harness) => {
        const { thread } = seedRunnableThread(harness, {
          hostId: `host-due-${mode}`,
          status: "active",
        });
        const sendAt = Date.now() + 60_000;
        const response = await acceptThreadSendRequest(harness.deps, {
          senderUserId: null,
          payload: { input: textInput("Later"), mode, sendAt },
          thread,
        });
        expect(response).toMatchObject({
          delivery: "queued",
          queuedMessage: { waitingOn: { kind: "time" } },
        });

        await runQueuedMessageDispatch(harness.deps, {
          kind: "time-reached",
          now: sendAt + 1,
        });

        expect(
          listQueuedThreadCommands(harness, "turn.submit", thread.id),
        ).toHaveLength(steers ? 1 : 0);
        expect(queuedRows(harness, thread.id)).toEqual(
          steers
            ? []
            : [expect.objectContaining({ waitingOn: { kind: "thread-busy" } })],
        );
      });
    },
  );
});

const CLEAR_INPUT: PromptInput[] = [
  {
    type: "text",
    text: "/clear",
    mentions: [
      {
        start: 0,
        end: "/clear".length,
        resource: {
          kind: "command",
          trigger: "/",
          name: "clear",
          source: "command",
          origin: "builtin",
          label: "clear",
          argumentHint: null,
        },
      },
    ],
  },
];

function contextClearCount(harness: TestAppHarness, threadId: string): number {
  return listEvents(harness.db, { threadId }).filter(
    (event) =>
      event.type === "system/operation" &&
      JSON.parse(event.data).operation === THREAD_CONTEXT_CLEAR_OPERATION,
  ).length;
}

function respondToHost(
  harness: TestAppHarness,
  fixture: ReturnType<typeof seedRunnableThread>,
) {
  return registerHostRpcResponder(harness, {
    hostId: fixture.host.id,
    sessionId: fixture.session.id,
    handle: async ({ command }) => ({
      ok: true,
      result:
        command.type === "thread.stop"
          ? { providerCheckpointId: null }
          : command.type === "host.read_workspace_agent_context"
            ? EMPTY_WORKSPACE_AGENT_CONTEXT
            : { trace: { spans: [] } },
    }),
  });
}

describe("queued context clear", () => {
  it("consumes a queued /clear row so claim recovery cannot run it again", async () => {
    await withTestHarness(async (harness) => {
      const fixture = seedRunnableThread(harness, {
        hostId: "host-queued-clear",
        status: "idle",
      });
      respondToHost(harness, fixture);
      const queued = await createQueuedMessageForThread(harness.deps, {
        senderUserId: null,
        thread: fixture.thread,
        payload: { input: CLEAR_INPUT },
      });

      await sendNextQueuedMessageIfPresent(harness.deps, {
        threadId: fixture.thread.id,
      });
      releaseStaleQueuedMessageDispatchClaims(
        harness.deps,
        Date.now() + 60 * 60 * 1000,
      );
      await sendNextQueuedMessageIfPresent(harness.deps, {
        threadId: fixture.thread.id,
      });

      expect(getQueuedThreadMessage(harness.db, queued.id)).toBeNull();
      expect(contextClearCount(harness, fixture.thread.id)).toBe(1);
    });
  });
});

describe("delivery mode intent", () => {
  it("keeps queue mode for a message sent while only background work runs", async () => {
    await withTestHarness(async (harness) => {
      const { environment, thread } = seedRunnableThread(harness, {
        hostId: "host-background-queue",
        status: "active",
      });
      const mainRun = (sequence: number, state: "idle" | "running") =>
        seedEvent(harness.deps, {
          threadId: thread.id,
          environmentId: environment.id,
          providerThreadId: "provider-host-background-queue",
          sequence,
          type: "turn/mainRun/updated",
          scope: turnScope("turn-host-background-queue"),
          data: { state },
        });
      mainRun(10, "idle");
      const sendAt = Date.now() + 60_000;
      await acceptThreadSendRequest(harness.deps, {
        senderUserId: null,
        payload: { input: textInput("Later"), mode: "queue-if-active", sendAt },
        thread,
      });
      mainRun(11, "running");

      await runQueuedMessageDispatch(harness.deps, {
        kind: "time-reached",
        now: sendAt + 1,
      });

      expect(
        listQueuedThreadCommands(harness, "turn.submit", thread.id),
      ).toHaveLength(0);
      expect(queuedRows(harness, thread.id)).toEqual([
        expect.objectContaining({ waitingOn: { kind: "thread-busy" } }),
      ]);
    });
  });

  it.each([
    ["steer", "queue-if-active"],
    ["queue-if-active", "steer"],
  ] as const)(
    "waits for the running turn with a group of a %s row and a %s row",
    async (...modes) => {
      await withTestHarness(async (harness) => {
        const { thread } = seedRunnableThread(harness, {
          hostId: `host-mixed-group-${modes[0]}`,
          status: "active",
        });
        const sendAt = Date.now() + 60_000;
        for (const mode of modes) {
          await acceptThreadSendRequest(harness.deps, {
            senderUserId: null,
            payload: { input: textInput(mode), mode, sendAt },
            thread,
          });
        }
        const rows = listQueuedThreadMessages(harness.db, thread.id);
        expect(
          setQueuedThreadMessageGroupBoundary({
            db: harness.db,
            notifier: harness.hub,
            threadId: thread.id,
            expectedGroupedPrefixQueuedMessageIds: rows.map((row) => row.id),
            groupBoundaryQueuedMessageId: rows[1]!.id,
          }).kind,
        ).toBe("updated");

        await runQueuedMessageDispatch(harness.deps, {
          kind: "time-reached",
          now: sendAt + 1,
        });

        expect(
          listQueuedThreadCommands(harness, "turn.submit", thread.id),
        ).toHaveLength(0);
        expect(queuedRows(harness, thread.id)).toEqual([
          expect.objectContaining({ waitingOn: { kind: "thread-busy" } }),
          expect.objectContaining({ waitingOn: { kind: "thread-busy" } }),
        ]);
      });
    },
  );
});

describe("queue intent after the dispatch hook", () => {
  it("keeps a queue-mode row waiting when the main run resumes during the hook", async () => {
    await withTestHarness(async (harness) => {
      const { environment, thread } = seedRunnableThread(harness, {
        hostId: "host-resume-during-hook",
        status: "active",
      });
      const mainRun = (sequence: number, state: "idle" | "running") =>
        seedEvent(harness.deps, {
          threadId: thread.id,
          environmentId: environment.id,
          providerThreadId: "provider-host-resume-during-hook",
          sequence,
          type: "turn/mainRun/updated",
          scope: turnScope("turn-host-resume-during-hook"),
          data: { state },
        });
      mainRun(10, "idle");
      const sendAt = Date.now() + 60_000;
      await acceptThreadSendRequest(harness.deps, {
        senderUserId: null,
        payload: { input: textInput("Later"), mode: "queue-if-active", sendAt },
        thread,
      });
      installDispatchHook(async () => {
        mainRun(11, "running");
        return { action: "proceed" };
      });

      await runQueuedMessageDispatch(harness.deps, {
        kind: "time-reached",
        now: sendAt + 1,
      });

      expect(
        listQueuedThreadCommands(harness, "turn.submit", thread.id),
      ).toHaveLength(0);
      expect(queuedRows(harness, thread.id)).toEqual([
        expect.objectContaining({ waitingOn: { kind: "thread-busy" } }),
      ]);
    });
  });
});

describe("queued-message events for a grouped dispatch", () => {
  it("fires message.dispatched for every row the dispatch consumed", async () => {
    await withTestHarness(async (harness) => {
      const { thread } = seedRunnableThread(harness, {
        hostId: "host-group-dispatched",
        status: "idle",
      });
      const sendAt = Date.now() + 60_000;
      const ids = await queueGroupOfTwo(harness, thread, sendAt);
      const events = recordQueuedMessageEvents();

      await runQueuedMessageDispatch(harness.deps, {
        kind: "time-reached",
        now: sendAt + 1,
      });

      expect(
        listQueuedThreadCommands(harness, "turn.submit", thread.id),
      ).toHaveLength(1);
      expect(events).toEqual([
        { event: "dispatched", id: ids[0] },
        { event: "dispatched", id: ids[1] },
      ]);
    });
  });

  it("fires message.queued for every row a hook sends back to the queue", async () => {
    await withTestHarness(async (harness) => {
      const { thread } = seedRunnableThread(harness, {
        hostId: "host-group-requeued",
        status: "idle",
      });
      const sendAt = Date.now() + 60_000;
      const ids = await queueGroupOfTwo(harness, thread, sendAt);
      installDispatchHook((context) =>
        context.queuedMessages.length > 0
          ? { action: "wait", reason: "At capacity" }
          : { action: "proceed" },
      );
      const events = recordQueuedMessageEvents();

      await runQueuedMessageDispatch(harness.deps, {
        kind: "time-reached",
        now: sendAt + 1,
      });

      expect(events).toEqual([
        { event: "queued", id: ids[0] },
        { event: "queued", id: ids[1] },
      ]);
    });
  });
});

describe("execution sources on a drained re-attempt", () => {
  it("hands the hook the sources the first attempt was sent with", async () => {
    await withTestHarness(async (harness) => {
      const { thread } = seedRunnableThread(harness, {
        hostId: "host-drained-sources",
        status: "idle",
      });
      const seen: MessageDispatchHookContext["executionSources"][] = [];
      installDispatchHook((context) => {
        seen.push(context.executionSources);
        return { action: "proceed" };
      });
      const sendAt = Date.now() + 60_000;
      await acceptThreadSendRequest(harness.deps, {
        senderUserId: null,
        payload: {
          input: textInput("Later"),
          mode: "queue-if-active",
          sendAt,
          executionInputSources: {
            model: "explicit",
            reasoningLevel: "client-preference",
          },
        },
        thread,
      });

      await runQueuedMessageDispatch(harness.deps, {
        kind: "time-reached",
        now: sendAt + 1,
      });

      const expected = {
        providerId: null,
        model: "explicit",
        reasoningLevel: "client-preference",
        serviceTier: null,
        permissionMode: null,
      };
      expect(seen).toEqual([expected, expected]);
    });
  });
});

async function seedTargetAutomation(harness: TestAppHarness) {
  const { thread, project, environment } = seedRunnableThread(harness, {
    hostId: "host-automation",
    status: "idle",
  });
  const entry = await harness.pluginService.install("builtin:automations", {
    kind: "root",
  });
  expect(entry.status, entry.statusDetail ?? undefined).toBe("running");
  const db = harness.pluginService.getApi("automations")!.storage.database();
  db.prepare(`INSERT INTO automations
        (id,project_id,target_thread_id,name,enabled,trigger_type,trigger_config,run_mode,execution,origin,created_at,updated_at)
        VALUES ('auto',?,?,'Task',0,'once','{}','agent','{}','human',1,1)`).run(
    project.id,
    thread.id,
  );
  db.prepare(`INSERT INTO automation_runs
        (id,automation_id,run_mode,thread_id,status,trigger,scheduled_for,started_at)
        VALUES ('run','auto','agent',?,'running','manual',1,1)`).run(thread.id);
  return { thread, project, environment, db };
}

describe("Crew provider admission", () => {
  it.each([false, true])(
    "exposes a read-only automation launch snapshot only for new children of an accepted target (guarded: %s)",
    async (guarded) => {
      const harness = await startTestServer();
      try {
        harness.pluginService.bindSdk({ baseUrl: harness.baseUrl });
        const { thread, project, environment, db } =
          await seedTargetAutomation(harness);
        const decide = vi.fn((input: z.infer<typeof eligibilityInput>) => ({
          allowed: true,
          reason: null,
          crewIds: input.targetAutomation
            ? ["scheduled"]
            : (input.originCrewIds ?? []),
        }));
        await installCrew(harness, decide);
        const launch = () =>
          createThreadFromRequest(harness.deps, {
            projectId: project.id,
            createdByUserId: getOwnerUserId(harness.db),
            environment: { type: "reuse", environmentId: environment.id },
            input: textInput("child"),
            origin: "plugin",
            originPluginId: "workflows",
            lifecycleOwnerThreadId: thread.id,
            providerId: "codex",
            sendAt: Date.now() + 60_000,
            startedOnBehalfOf: null,
          });
        const snapshot = (threadId: string) =>
          harness.pluginService.getApi("crew")!.sdk.threads.getPluginMetadata({
            threadId,
            pluginId: "bb:automation-origin",
          });
        const existing = await launch();
        const sent = await acceptThreadSendRequest(harness.deps, {
          thread,
          senderUserId: null,
          payload: {
            input: textInput("target"),
            mode: "steer-if-active",
            originPluginId: "automations",
            pluginSubmission: {
              pluginId: "automations",
              data: { runId: "run" },
            },
            model: guarded ? "gemini-alias" : "gpt-5",
            ...(!guarded ? { sendAt: Date.now() + 60_000 } : {}),
          },
        });
        expect(sent.delivery).toBe(guarded ? "sent" : "queued");
        if (sent.delivery === "queued") {
          const get = harness.pluginService.getRpcHandler.bind(
            harness.pluginService,
          );
          const spy = vi
            .spyOn(harness.pluginService, "getRpcHandler")
            .mockImplementation((plugin, method) =>
              plugin === "automations"
                ? { outcome: "unknown-plugin" }
                : get(plugin, method),
            );
          try {
            await sendQueuedMessageNow(harness.deps, {
              threadId: thread.id,
              mode: "auto",
              queuedMessageId: sent.queuedMessage.id,
            });
          } finally {
            spy.mockRestore();
          }
        }
        const requested = turnRequests(harness, thread.id).at(-1)!;
        const turnId = "turn-origin";
        seedTurnStarted(harness.deps, {
          threadId: thread.id,
          environmentId: environment.id,
          turnId,
        });
        seedEvent(harness.deps, {
          threadId: thread.id,
          environmentId: environment.id,
          sequence:
            listEvents(harness.db, { threadId: thread.id }).at(-1)!.sequence +
            1,
          type: "turn/input/accepted",
          scope: turnScope(turnId),
          providerThreadId: "provider-host-automation",
          data: { clientRequestId: requested.requestId },
        });
        const child = await launch();
        expect(await snapshot(existing.id)).toEqual({});
        const expected = {
          origins: [{ projectId: project.id, automationId: "auto" }],
          crewIds: guarded ? ["scheduled"] : [],
        };
        if (!guarded) expect(decide).not.toHaveBeenCalled();
        expect(await snapshot(child.id)).toEqual(expected);
        db.exec("UPDATE automation_runs SET status='succeeded'");
        expect(await snapshot(child.id)).toEqual(expected);
        await expect(
          harness.pluginService
            .getApi("crew")!
            .sdk.threads.updatePluginMetadata({
              threadId: child.id,
              pluginId: "bb:automation-origin",
              set: { origins: [] },
              remove: [],
            }),
        ).rejects.toThrow();
        expect(await snapshot(child.id)).toEqual(expected);
      } finally {
        await harness.close();
      }
    },
  );
  it("recovers the exact target if the origin RPC is unavailable until after settlement", async () => {
    const harness = await startTestServer();
    try {
      harness.pluginService.bindSdk({ baseUrl: harness.baseUrl });
      const { thread, db } = await seedTargetAutomation(harness);
      db.exec(`INSERT INTO automations (id,project_id,target_thread_id,name,enabled,trigger_type,trigger_config,run_mode,execution,origin,created_at,updated_at)
          SELECT 'other',project_id,target_thread_id,name,enabled,trigger_type,trigger_config,run_mode,execution,origin,2,2 FROM automations WHERE id='auto';
          INSERT INTO automation_runs (id,automation_id,run_mode,thread_id,status,trigger,scheduled_for,started_at)
          SELECT 'later','other',run_mode,thread_id,'running',trigger,2,2 FROM automation_runs WHERE id='run'`);
      const observed: string[] = [];
      let held = true;
      await installCrew(harness, ({ targetAutomation, originCrewIds = [] }) => {
        if (targetAutomation) observed.push(targetAutomation.automationId);
        const crewIds = targetAutomation
          ? [targetAutomation.automationId]
          : originCrewIds;
        const denied = held && crewIds.includes("other");
        return {
          allowed: !denied,
          reason: denied ? "Target paused" : null,
          crewIds,
        };
      });
      const get = harness.pluginService.getRpcHandler.bind(
        harness.pluginService,
      );
      const spy = vi
        .spyOn(harness.pluginService, "getRpcHandler")
        .mockImplementation((plugin, method) =>
          plugin === "automations"
            ? { outcome: "unknown-plugin" }
            : get(plugin, method),
        );
      for (const runId of ["run", "later"]) {
        const sent = await acceptThreadSendRequest(harness.deps, {
          thread,
          senderUserId: null,
          payload: {
            input: textInput("target"),
            mode: "steer-if-active",
            originPluginId: "automations",
            pluginSubmission: { pluginId: "automations", data: { runId } },
            model: "gemini-alias",
          },
        });
        expect(sent.delivery).toBe("queued");
      }
      spy.mockRestore();
      const ids = queuedRows(harness, thread.id).map((row) => row.id);
      expect(
        setQueuedThreadMessageGroupBoundary({
          db: harness.db,
          notifier: harness.hub,
          threadId: thread.id,
          expectedGroupedPrefixQueuedMessageIds: ids,
          groupBoundaryQueuedMessageId: ids.at(-1)!,
        }).kind,
      ).toBe("updated");
      db.exec("UPDATE automation_runs SET status='succeeded'");
      await expect(
        sendQueuedMessageNow(harness.deps, {
          threadId: thread.id,
          mode: "auto",
          queuedMessageId: queuedRows(harness, thread.id)[0]!.id,
        }),
      ).rejects.toMatchObject({
        body: { code: "queued_message_still_waiting" },
      });
      expect(observed).toEqual(["auto", "other"]);
      expect(
        listQueuedThreadCommands(harness, "turn.submit", thread.id),
      ).toHaveLength(0);
      held = false;
      await sendQueuedMessageNow(harness.deps, {
        threadId: thread.id,
        mode: "auto",
        queuedMessageId: ids[0]!,
      });
      await vi.waitFor(() =>
        expect(
          listQueuedThreadCommands(harness, "turn.submit", thread.id),
        ).toHaveLength(1),
      );
    } finally {
      await harness.close();
    }
  });
  it.each(["dispatch hook", "admission"])(
    "resolves automationRunOrigin via nested SDK and isolates target retries after waiting on %s",
    async (wait) => {
      const harness = await startTestServer();
      try {
        harness.pluginService.bindSdk({ baseUrl: harness.baseUrl });
        const { thread, project, db } = await seedTargetAutomation(harness);
        const lookup = async () => {
          const sdk = harness.pluginService.getApi("crew")!.sdk;
          const current = await sdk.threads.get({ threadId: thread.id });
          return sdk.plugins.callRpc({
            pluginId: "automations",
            method: "automationRunOrigin",
            input: { threadId: current.id },
            outputSchema: z
              .strictObject({ projectId: z.string(), automationId: z.string() })
              .nullable(),
          });
        };
        const calls: string[][] = [];
        let holdOnNextBoundary = false;
        let paused = wait === "admission";
        const samples: string[] = [];
        await installCrew(
          harness,
          async ({
            originCrewIds = [],
            skipTargetAutomation,
            targetAutomation,
          }) => {
            calls.push(originCrewIds);
            if (targetAutomation && skipTargetAutomation)
              throw new Error("Contradictory attribution");
            if (targetAutomation && wait === "admission") {
              db.exec("UPDATE automation_runs SET status='succeeded'");
              if (await lookup()) throw new Error("Stale active run");
            }
            if (!targetAutomation && !skipTargetAutomation)
              throw new Error("Missing target isolation");
            const origin = targetAutomation;
            if (origin) samples.push(origin.automationId);
            const crewIds = [
              ...new Set([
                ...originCrewIds,
                ...(origin?.projectId === project.id
                  ? [origin.automationId === "auto" ? "scheduled" : "different"]
                  : []),
              ]),
            ];
            const allowed = !paused || !crewIds.includes("scheduled");
            if (holdOnNextBoundary) {
              paused = true;
              holdOnNextBoundary = false;
            }
            return {
              crewIds,
              allowed,
              reason: allowed ? null : "Target paused",
            };
          },
        );
        const hook = vi.fn(async (ctx: MessageDispatchHookContext) => {
          if (ctx.originPluginId === "automations" && (await lookup()))
            return { action: "wait" as const, reason: "Hook paused" };
          return { action: "proceed" as const };
        });
        installDispatchHook(hook);
        const send = (targeted: boolean) =>
          acceptThreadSendRequest(harness.deps, {
            thread,
            senderUserId: null,
            payload: {
              mode: "steer-if-active",
              input: textInput("same content"),
              model: "gemini-alias",
              ...(targeted
                ? { originPluginId: "automations" }
                : { sendAt: Date.now() + 60_000 }),
            },
          });
        const held = await send(true);
        expect(held).toMatchObject({
          delivery: "queued",
          queuedMessage: {
            waitingOn: {
              reason: wait === "admission" ? "Target paused" : "Hook paused",
            },
          },
        });
        paused = true;
        expect(await send(false)).toMatchObject({
          queuedMessage: { waitingOn: { kind: "time" } },
        });
        db.exec("UPDATE automation_runs SET status = 'succeeded'");
        expect(await lookup()).toBeNull();
        const offer = () =>
          sendQueuedMessageNow(harness.deps, {
            threadId: thread.id,
            mode: "auto",
            queuedMessageId: queuedRows(harness, thread.id)[0]!.id,
          });
        const [target, other] = queuedRows(harness, thread.id);
        const group = (ids: string[]) =>
          expect(
            setQueuedThreadMessageGroupBoundary({
              db: harness.db,
              notifier: harness.hub,
              threadId: thread.id,
              expectedGroupedPrefixQueuedMessageIds: ids,
              groupBoundaryQueuedMessageId: ids.at(-1)!,
            }).kind,
          ).toBe("updated");
        group([target!.id, other!.id]);
        await expect(offer()).rejects.toMatchObject({
          body: { code: "queued_message_still_waiting" },
        });
        group([target!.id]);
        expect(
          getThreadPluginMetadata(
            harness.db,
            thread.id,
            "bb:provider-admission",
          ).metadata.queued,
        ).toEqual({
          [target!.id]: {
            origins: [{ projectId: project.id, automationId: "auto" }],
            crewIds: ["scheduled"],
          },
        });
        expect(calls.at(-1)).toEqual(["scheduled"]);
        expect(
          listQueuedThreadCommands(harness, "turn.submit", thread.id),
        ).toHaveLength(0);
        expect(await send(false)).toMatchObject({
          delivery: "queued",
          queuedMessage: { waitingOn: { kind: "time" } },
        });
        expect(calls.at(-1)).toEqual([]);
        expect(await send(true)).toMatchObject({
          queuedMessage: { waitingOn: { kind: "plugin", pluginId: "crew" } },
        });
        expect(hook).toHaveBeenCalled();
        db.exec(`INSERT INTO automations (id,project_id,target_thread_id,name,enabled,trigger_type,trigger_config,run_mode,execution,origin,created_at,updated_at)
          SELECT 'other',project_id,target_thread_id,name,enabled,trigger_type,trigger_config,run_mode,execution,origin,2,2 FROM automations WHERE id='auto';
          INSERT INTO automation_runs (id,automation_id,run_mode,thread_id,status,trigger,scheduled_for,started_at)
          SELECT 'later','other',run_mode,thread_id,'running',trigger,2,2 FROM automation_runs WHERE id='run'`);
        expect(await lookup()).toEqual({
          projectId: project.id,
          automationId: "other",
        });
        paused = false;
        const before = calls.length;
        holdOnNextBoundary = true;
        await offer();
        await vi.waitFor(() =>
          expect(queuedRows(harness, thread.id)[0]).toMatchObject({
            payload: { kind: "retry" },
            waitingOn: { reason: "Target paused" },
          }),
        );
        expect(calls.slice(before)).toEqual([["scheduled"], ["scheduled"]]);
        await expect(offer()).rejects.toMatchObject({
          body: { code: "queued_message_still_waiting" },
        });
        expect(calls.at(-1)).toEqual(["scheduled"]);
        expect(
          listQueuedThreadCommands(harness, "turn.submit", thread.id),
        ).toHaveLength(0);
        paused = false;
        await offer();
        await vi.waitFor(() =>
          expect(
            listQueuedThreadCommands(harness, "turn.submit", thread.id),
          ).toHaveLength(1),
        );
        expect(samples).toEqual(["auto"]);
        expect(calls.at(-1)).toEqual(["scheduled"]);
      } finally {
        await harness.close();
      }
    },
  );

  it("distinguishes an installed Crew awaiting load from a standalone BB before first admission", async () => {
    await withTestHarness(async (harness) => {
      const { thread, project, environment } = seedRunnableThread(harness, {
        hostId: "host-installed",
        status: "idle",
      });
      const automation = seedThread(harness.deps, {
        projectId: project.id,
        environmentId: environment.id,
        originPluginId: "automations",
      });
      const send = (target: typeof thread) =>
        acceptThreadSendRequest(harness.deps, {
          thread: target,
          senderUserId: null,
          payload: {
            mode: "queue-if-active",
            model: "gemini-alias",
            input: textInput("message"),
            sendAt: Date.now() + 60_000,
          },
        });
      const lookup = () =>
        harness.pluginService.getRpcHandler("crew", "providerEligibility")
          .outcome;
      expect(lookup()).toBe("unknown-plugin");
      for (const target of [thread, automation])
        expect(await send(target)).toMatchObject({
          queuedMessage: { waitingOn: { kind: "time" } },
        });
      const rootDir = harness.config.dataDir;
      upsertInstalledPlugin(harness.db, {
        id: "crew",
        source: `path:${rootDir}`,
        provenance: { kind: "direct" },
        sourceIntent: { kind: "path", canonicalPath: rootDir },
        exactResolution: { kind: "path" },
        updateState: {
          lastCheckAt: null,
          availableCompatibleVersion: null,
          newestIncompatibleVersion: null,
          statusDetail: null,
        },
        activeArtifactId: null,
        rootDir,
        version: "0.1.0",
        enabled: true,
      });
      expect(lookup()).toBe("not-running");
      for (const target of [thread, automation]) {
        const first = queuedRows(harness, target.id)[0]!;
        await expect(
          sendQueuedMessageNow(harness.deps, {
            threadId: target.id,
            mode: "auto",
            queuedMessageId: first.id,
          }),
        ).rejects.toMatchObject({
          body: { code: "queued_message_still_waiting" },
        });
        expect(queuedRows(harness, target.id)).toMatchObject([
          { id: first.id, waitingOn: { kind: "plugin", pluginId: "crew" } },
        ]);
        expect(
          listQueuedThreadCommands(harness, "turn.submit", target.id),
        ).toHaveLength(0);
        expect(
          listQueuedThreadCommands(harness, "thread.start", target.id),
        ).toHaveLength(0);
      }
    });
  });

  it("parks guarded starts on a 297 lease while allowing other work and resumes on upgrade", async () => {
    await withTestHarness(async (harness) => {
      const { thread, session, project, environment } = seedRunnableThread(
        harness,
        { hostId: "host-mixed", status: "idle" },
      );
      const version = (protocolVersion: number) =>
        harness.db
          .update(hostDaemonSessions)
          .set({ protocolVersion })
          .where(eq(hostDaemonSessions.id, session.id))
          .run();
      const send = (target: typeof thread, model: string) =>
        acceptThreadSendRequest(harness.deps, {
          thread: target,
          senderUserId: null,
          payload: { mode: "auto", input: textInput("message"), model },
        });
      version(297);
      await installCrew(harness, () => ({
        allowed: true,
        crewIds: ["crew"],
        reason: null,
      }));
      await send(thread, "gemini-alias");
      await vi.waitFor(() =>
        expect(queuedRows(harness, thread.id)).toMatchObject([
          {
            waitingOn: {
              reason: "Waiting for a machine with provider admission support",
            },
          },
        ]),
      );
      expect(
        listQueuedThreadCommands(harness, "turn.submit", thread.id),
      ).toEqual([]);
      const other = seedThread(harness.deps, {
        projectId: project.id,
        environmentId: environment.id,
      });
      await send(other, "gpt-5");
      expect(
        listQueuedThreadCommands(harness, "thread.start", other.id),
      ).toHaveLength(1);
      version(298);
      await runQueuedMessageDispatch(harness.deps, { kind: "plugin-recheck" });
      await vi.waitFor(() =>
        expect(
          listQueuedThreadCommands(harness, "turn.submit", thread.id),
        ).toHaveLength(1),
      );
    });
  });

  it("retains the group boundaries of a scheduled retry held just before submit", async () => {
    await withTestHarness(async (harness) => {
      const { thread } = seedRunnableThread(harness, {
        hostId: "host-group-held",
        status: "idle",
      });
      let checks = 0;
      await installCrew(harness, () => ({
        allowed: ++checks !== 4,
        crewIds: ["crew"],
        reason: checks === 4 ? "Scheduled hold" : null,
      }));
      const sendAt = Date.now() + 60_000;
      await queueGroupOfTwo(harness, thread, sendAt, "gemini-group");
      await runQueuedMessageDispatch(harness.deps, {
        kind: "time-reached",
        now: sendAt + 1,
      });
      await vi.waitFor(() =>
        expect(queuedRows(harness, thread.id)).toMatchObject([
          { waitingOn: { reason: "Scheduled hold" } },
        ]),
      );
      expect(
        listQueuedThreadCommands(harness, "turn.submit", thread.id),
      ).toEqual([]);
      await runQueuedMessageDispatch(harness.deps, { kind: "plugin-recheck" });
      await vi.waitFor(() =>
        expect(
          listQueuedThreadCommands(harness, "turn.submit", thread.id),
        ).toMatchObject([
          {
            inputGroups: [[{ text: "First" }], [{ text: "Second" }]],
          },
        ]),
      );
    });
  });

  it("uses the actual Antigravity provider even with an opaque model and fails closed across RPC replacement", async () => {
    await withTestHarness(async (harness) => {
      const {
        environment,
        session,
        project,
        thread: root,
      } = seedRunnableThread(harness, {
        hostId: "host-managed",
        status: "idle",
      });
      const thread = seedThread(harness.deps, {
        projectId: project.id,
        environmentId: environment.id,
        providerId: "acp-antigravity",
        parentThreadId: root.id,
      });
      let result: unknown = { crewIds: ["a"], allowed: true, reason: null };
      const decide = vi.fn(() => result);
      await installCrew(harness, decide);
      async function check(target = thread) {
        const response = await harness.app.request(
          "/internal/session/provider-admission",
          {
            method: "POST",
            headers: internalAuthHeaders(harness),
            body: JSON.stringify({
              sessionId: session.id,
              threadId: target.id,
              providerId: target.providerId,
              model: "opaque",
            }),
          },
        );
        expect(response.status).toBe(200);
        return z
          .object({ hold: z.string().nullable() })
          .parse(await response.json()).hold;
      }
      expect(await check(root)).toBeNull();
      expect(decide).not.toHaveBeenCalled();
      expect(await check()).toBeNull();
      expect(decide).toHaveBeenCalledOnce();
      result = { allowed: true };
      expect(await check()).toBeTruthy();
      result = { crewIds: [], allowed: true, reason: null };
      expect(await check()).toBeTruthy();
      await harness.pluginService.remove("crew");
      expect(await check()).toBeTruthy();
      const nested = seedThread(harness.deps, {
        projectId: project.id,
        environmentId: environment.id,
        providerId: thread.providerId,
        lifecycleOwnerThreadId: thread.id,
      });
      expect(await check(nested)).toBeTruthy();
      const standalone = seedThread(harness.deps, {
        projectId: project.id,
        environmentId: environment.id,
        providerId: thread.providerId,
      });
      expect(await check(standalone)).toBeNull();
    });
  });

  it("does not stop an active turn and permits an unrelated execution under the same Crew hold", async () => {
    await withTestHarness(async (harness) => {
      const { thread } = seedRunnableThread(harness, {
        hostId: "host-active",
        status: "active",
      });
      await installCrew(harness, () => ({
        crewIds: ["crew"],
        allowed: false,
        reason: "Paused",
      }));
      const send = (model: string) =>
        acceptThreadSendRequest(harness.deps, {
          thread,
          senderUserId: null,
          payload: { mode: "auto", model, input: textInput("next") },
        });
      expect(await send("gemini")).toMatchObject({ delivery: "queued" });
      expect(getThread(harness.db, thread.id)?.status).toBe("active");
      expect(
        listQueuedThreadCommands(harness, "thread.stop", thread.id),
      ).toHaveLength(0);
      expect(
        listQueuedThreadCommands(harness, "turn.submit", thread.id),
      ).toHaveLength(0);
      await send("gpt-5");
      expect(
        listQueuedThreadCommands(harness, "turn.submit", thread.id),
      ).toHaveLength(1);
    });
  });

  it("checks between server session construction and turn start", async () => {
    await withTestHarness(async (harness) => {
      const entry = await harness.pluginService.installPath(
        fileURLToPath(
          new URL("../fixtures/plugins/bb-plugin-echo-server", import.meta.url),
        ),
      );
      expect(entry.status).toBe("running");
      const provider = "echo-server-placed";
      const bridge = harness.deps.providerRegistry.get(provider)!.serverBridge!;
      let checks = 0;
      await installCrew(harness, () => {
        const allowed = ++checks !== 3;
        return {
          crewIds: ["server"],
          allowed,
          reason: allowed ? null : "After construction",
        };
      });
      const thread = await createServerPlacedThread(harness, provider, "echo", {
        model: "gemini-server",
      });
      await vi.waitFor(() =>
        expect(queuedRows(harness, thread.id)).toMatchObject([
          { waitingOn: { reason: "After construction" } },
        ]),
      );
      expect(bridge.hasSession(thread.id)).toBe(true);
      expect(completedTurns(harness, thread.id)).toHaveLength(0);
      await runQueuedMessageDispatch(harness.deps, { kind: "plugin-recheck" });
      await vi.waitFor(() =>
        expect(completedTurns(harness, thread.id)).toHaveLength(1),
      );
    });
  });
  it("reoffers the exact request once when eligibility changes during provisioning", async () => {
    await withTestHarness(async (harness) => {
      const { host, project } = seedRunnableThread(harness, {
        hostId: "host-provision-hold",
        status: "idle",
      });
      let paused = false;
      let first = true;
      await installCrew(harness, () => {
        const allowed = !paused;
        if (first) {
          paused = true;
          first = false;
        }
        return {
          crewIds: ["a"],
          allowed,
          reason: allowed ? null : "Paused during setup",
        };
      });
      const thread = await createThreadFromRequest(harness.deps, {
        createdByUserId: getOwnerUserId(harness.db),
        projectId: project.id,
        providerId: "codex",
        environment: {
          type: "host",
          hostId: host.id,
          workspace: { type: "unmanaged", path: WORKSPACE_PATH },
        },
        input: textInput("first"),
        model: "gemini-setup",
        origin: "app",
        startedOnBehalfOf: null,
      });
      const starts = () =>
        listQueuedThreadCommands(harness, "thread.start", thread.id);
      await vi.waitFor(() =>
        expect(queuedRows(harness, thread.id)).toMatchObject([
          {
            waitingOn: { kind: "plugin", reason: "Paused during setup" },
            payload: { kind: "retry", attempt: 2 },
          },
        ]),
      );
      expect(starts()).toHaveLength(0);
      expect(getThread(harness.db, thread.id)?.status).toBe("idle");
      await runQueuedMessageDispatch(harness.deps, {
        kind: "time-reached",
        now: Date.now() + 60000,
      });
      expect(starts()).toHaveLength(0);
      expect(queuedRows(harness, thread.id)).toHaveLength(1);
      paused = false;
      await sendQueuedMessageNow(harness.deps, {
        threadId: thread.id,
        mode: "auto",
        queuedMessageId: queuedRows(harness, thread.id)[0]!.id,
      });
      await vi.waitFor(() =>
        expect(starts()).toMatchObject([{ input: [{ text: "first" }] }]),
      );
      expect(queuedRows(harness, thread.id)).toEqual([]);
    });
  });

  it.each([true, false])(
    "retains a fork across a post-provisioning hold (seed only: %s)",
    async (seedOnly) => {
      await withTestHarness(async (harness) => {
        const {
          project,
          thread: source,
          environment,
        } = seedRunnableThread(harness, {
          hostId: "host-fork",
          status: "idle",
        });
        let count = 0;
        await installCrew(harness, () => ({
          crewIds: ["crew"],
          allowed: ++count !== 2,
          reason: count === 2 ? "Paused before fork" : null,
        }));
        const thread = await createThreadFromRequest(
          harness.deps,
          {
            createdByUserId: getOwnerUserId(harness.db),
            projectId: project.id,
            providerId: "codex",
            environment: { type: "reuse", environmentId: environment.id },
            input: textInput("fork input"),
            model: "gemini-fork",
            origin: "app",
            originKind: "fork",
            sourceThreadId: source.id,
            startedOnBehalfOf: seedOnly
              ? { initiator: "agent", senderThreadId: source.id }
              : null,
          },
          {
            forkSourceEnvironmentId: environment.id,
            ...(seedOnly ? { providerInput: [] } : {}),
          },
        );
        const starts = () =>
          listQueuedThreadCommands(harness, "thread.start", thread.id);
        await vi.waitFor(() =>
          expect(queuedRows(harness, thread.id)).toMatchObject([
            { waitingOn: { reason: "Paused before fork" } },
          ]),
        );
        expect(starts()).toEqual([]);
        await runQueuedMessageDispatch(harness.deps, {
          kind: "plugin-recheck",
        });
        await vi.waitFor(() =>
          expect(starts()).toMatchObject([
            {
              fork: { sourceProviderThreadId: "provider-host-fork" },
              input: seedOnly ? [] : [{ text: "fork input" }],
            },
          ]),
        );
        expect(queuedRows(harness, thread.id)).toEqual([]);
      });
    },
  );

  it("holds after host handoff, uses the nested BB target and retries the original once on lift", async () => {
    await withTestHarness(async (harness) => {
      const {
        host,
        session,
        thread: root,
        environment,
        project,
      } = seedRunnableThread(harness, { hostId: "host-final", status: "idle" });
      const parent = seedThread(harness.deps, {
        projectId: project.id,
        parentThreadId: root.id,
      });
      const thread = seedThread(harness.deps, {
        projectId: project.id,
        environmentId: environment.id,
        lifecycleOwnerThreadId: parent.id,
      });
      seedThreadRuntimeState(harness.deps, {
        threadId: thread.id,
        environmentId: environment.id,
        providerThreadId: "prior-session",
      });
      let paused = false;
      const decisions: string[] = [];
      await installCrew(harness, ({ threadId }) => {
        decisions.push(threadId);
        const owner = getThread(harness.db, threadId)?.lifecycleOwnerThreadId;
        const scoped =
          owner && getThread(harness.db, owner)?.parentThreadId === root.id;
        const allowed = !scoped || !paused;
        return {
          crewIds: scoped ? ["crew-b"] : [],
          allowed,
          reason: allowed ? null : "Scoped pause",
        };
      });
      const submitted: string[] = [];
      let offers = 0;
      registerHostRpcResponder(harness, {
        hostId: host.id,
        sessionId: session.id,
        handle: async ({ command }) => {
          if (command.type !== "turn.submit")
            return { ok: true, result: EMPTY_WORKSPACE_AGENT_CONTEXT };
          if (++offers === 1) paused = true;
          const response = await harness.app.request(
            "/internal/session/provider-admission",
            {
              method: "POST",
              headers: internalAuthHeaders(harness),
              body: JSON.stringify({
                sessionId: session.id,
                threadId: command.threadId,
                providerId: command.resumeContext.providerId,
                model: command.options.model,
              }),
            },
          );
          const { hold } = z
            .object({ hold: z.string().nullable() })
            .parse(await response.json());
          if (hold)
            return {
              ok: false,
              errorCode: "provider_admission_held",
              errorMessage: hold,
            };
          submitted.push(command.requestId);
          return { ok: true, result: { trace: { spans: [] } } };
        },
      });
      await acceptThreadSendRequest(harness.deps, {
        thread,
        senderUserId: null,
        payload: {
          mode: "queue-if-active",
          model: "gemini-alias",
          input: textInput("threadId: other"),
        },
      });
      await vi.waitFor(() =>
        expect(queuedRows(harness, thread.id)).toMatchObject([
          { waitingOn: { reason: "Scoped pause" } },
        ]),
      );
      expect(submitted).toEqual([]);
      expect(offers).toBe(1);
      const [original] = turnRequests(harness, thread.id).slice(1);
      paused = false;
      await runQueuedMessageDispatch(harness.deps, { kind: "plugin-recheck" });
      await vi.waitFor(() => expect(submitted).toHaveLength(1));
      await runQueuedMessageDispatch(harness.deps, { kind: "plugin-recheck" });
      expect(new Set(decisions)).toEqual(new Set([thread.id]));
      expect(queuedRows(harness, thread.id)).toEqual([]);
      expect(turnRequests(harness, thread.id).slice(2)).toMatchObject([
        {
          requestId: submitted[0],
          retryOfRequestId: original!.requestId,
          input: [{ text: "threadId: other" }],
        },
      ]);
    });
  });
  it("holds a scheduled send-now despite the skipped hook, then reoffers the same input once", async () => {
    await withTestHarness(async (harness) => {
      const fixture = seedRunnableThread(harness, {
        hostId: "host-hold",
        status: "idle",
      });
      const { thread } = fixture;
      respondToHost(harness, fixture);
      let paused = false;
      const calls: z.infer<typeof eligibilityInput>[] = [];
      await installCrew(harness, (input) => {
        calls.push(input);
        const crewIds =
          calls.length === 1 ? ["crew-a"] : (input.originCrewIds ?? []);
        const allowed = !paused || !crewIds.includes("crew-a");
        return { crewIds, allowed, reason: allowed ? null : "Crew paused" };
      });
      const model = "google/Gemini-fixture";
      await acceptThreadSendRequest(harness.deps, {
        thread,
        senderUserId: null,
        payload: {
          mode: "queue-if-active",
          model,
          input: textInput("once"),
          sendAt: Date.now() + 60000,
        },
      });
      const queuedMessageId = queuedRows(harness, thread.id)[0]!.id;
      paused = true;
      const sendNow = () =>
        sendQueuedMessageNow(harness.deps, {
          threadId: thread.id,
          mode: "auto",
          queuedMessageId,
        });
      await expect(sendNow()).rejects.toMatchObject({
        body: { code: "queued_message_still_waiting" },
      });
      expect(turnRequests(harness, thread.id).map(firstText)).toEqual([
        "Prior task",
      ]);
      expect(queuedRows(harness, thread.id)).toMatchObject([
        {
          id: queuedMessageId,
          waitingOn: {
            kind: "plugin",
            pluginId: "crew",
            reason: "Crew paused",
          },
        },
      ]);
      expect(calls.at(-1)).toEqual({
        threadId: thread.id,
        providerId: thread.providerId,
        model,
        originCrewIds: ["crew-a"],
        skipTargetAutomation: true,
      });
      paused = false;
      await sendNow();
      expect(queuedRows(harness, thread.id)).toHaveLength(0);
      expect(turnRequests(harness, thread.id).map(firstText)).toEqual([
        "Prior task",
        "once",
      ]);
    });
  });

  it("does not let an old Crew plugin authorize a managed start", async () => {
    await withTestHarness(async (harness) => {
      const fixture = seedRunnableThread(harness, {
        hostId: "host-old",
        status: "idle",
      });
      respondToHost(harness, fixture);
      await installCrew(harness);
      await acceptThreadSendRequest(harness.deps, {
        thread: fixture.thread,
        senderUserId: null,
        payload: {
          mode: "queue-if-active",
          model: "gemini-test",
          input: textInput("wait"),
        },
      });
      expect(queuedRows(harness, fixture.thread.id)).toMatchObject([
        { waitingOn: { kind: "plugin", pluginId: "crew" } },
      ]);
      await harness.pluginService.remove("crew");
      await runQueuedMessageDispatch(harness.deps, {
        kind: "plugin-unregistered",
        pluginId: "crew",
      });
      expect(queuedRows(harness, fixture.thread.id)).toHaveLength(1);
      expect(turnRequests(harness, fixture.thread.id).map(firstText)).toEqual([
        "Prior task",
      ]);
    });
  });
});
