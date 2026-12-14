import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createFakePluginHost,
  type FakePluginHost,
} from "@get-bb/plugin-sdk/testing";
import plugin from "./server.js";
import {
  automationDetailResponseSchema,
  automationRunRpcResponseSchema,
} from "./rpc-types.js";

const PROJECT_ID = "proj_test";
const TARGET_THREAD_ID = "thr_target";

const hosts: FakePluginHost[] = [];

afterEach(async () => {
  while (hosts.length > 0) await hosts.pop()?.harness.dispose();
});

async function boot(): Promise<FakePluginHost> {
  const host = createFakePluginHost({
    pluginId: "automations",
    sdk: {
      system: { config: async () => ({ primaryHostId: "host_fake" }) },
      projects: {
        async get() {
          return project();
        },
        async list() {
          return [project()];
        },
      },
      providers: {
        async list() {
          return [
            {
              id: "codex",
              capabilities: { permissionModes: ["accept-edits", "auto"] },
            },
          ] as never;
        },
      },
      threads: {
        async get({ threadId }) {
          return {
            id: threadId,
            archivedAt: null,
            deletedAt: null,
            status: "idle",
          } as never;
        },
        async send() {
          return { ok: true };
        },
        async spawn() {
          return {
            id: "thr_spawned",
            archivedAt: null,
            deletedAt: null,
            status: "idle",
          };
        },
      },
    },
  });
  await plugin(host.bb as unknown as Parameters<typeof plugin>[0]);
  hosts.push(host);
  return host;
}

function project() {
  return {
    id: PROJECT_ID,
    kind: "standard" as const,
    name: "Test",
    deletedAt: null,
    sources: [
      {
        id: "psrc_test",
        projectId: PROJECT_ID,
        type: "local_path" as const,
        hostId: "host_fake",
        path: "/test/project",
        isDefault: true,
        createdAt: 1,
        updatedAt: 1,
      },
    ],
  };
}

const agentFlags = [
  "--prompt",
  "triage the inbox",
  "--provider",
  "codex",
  "--model",
  "gpt-5",
];

async function cliCreate(host: FakePluginHost, extra: string[] = []) {
  return host.harness.runCli([
    "create",
    "--project",
    PROJECT_ID,
    "--name",
    "Growth check",
    "--in",
    "30m",
    "--json",
    ...extra,
  ]);
}

async function createAgent(host: FakePluginHost, extra: string[] = []) {
  const result = await cliCreate(host, [...agentFlags, ...extra]);
  expect(result.exitCode, result.stderr).toBe(0);
  return automationDetailResponseSchema.parse(JSON.parse(result.stdout ?? ""));
}

async function cliUpdate(
  host: FakePluginHost,
  automationId: string,
  extra: string[],
) {
  return host.harness.runCli([
    "update",
    automationId,
    "--project",
    PROJECT_ID,
    "--json",
    ...extra,
  ]);
}

async function runNow(host: FakePluginHost, automationId: string) {
  const before = host.harness.sdk.callsTo("threads.spawn").length;
  automationRunRpcResponseSchema.parse(
    await host.harness.callRpc("automations_run", {
      projectId: PROJECT_ID,
      automationId,
    }),
  );
  await vi.waitFor(() =>
    expect(host.harness.sdk.callsTo("threads.spawn").length).toBe(before + 1),
  );
  host.bb.storage
    .database()
    .prepare(
      "UPDATE automation_runs SET status = 'succeeded', finished_at = started_at WHERE status = 'running'",
    )
    .run();
  return host.harness.sdk.callsTo("threads.spawn")[before]?.[0] as Record<
    string,
    unknown
  >;
}

function storedExecution(host: FakePluginHost, automationId: string): unknown {
  const row = host.bb.storage
    .database()
    .prepare("SELECT execution FROM automations WHERE id = ?")
    .get(automationId) as { execution: string };
  return JSON.parse(row.execution);
}

describe("hidden agent roots", () => {
  it("leaves new automations visible and omits visibility from storage and spawn", async () => {
    const host = await boot();
    const automation = await createAgent(host);

    expect(automation.execution).not.toHaveProperty("visibility");
    expect(storedExecution(host, automation.id)).not.toHaveProperty(
      "visibility",
    );
    expect(await runNow(host, automation.id)).not.toHaveProperty("visibility");
  });

  it("spawns hidden roots for an opted-in automation and shows it in output", async () => {
    const host = await boot();
    const automation = await createAgent(host, ["--hidden"]);

    expect(automation.execution).toMatchObject({ visibility: "hidden" });
    expect(storedExecution(host, automation.id)).toMatchObject({
      visibility: "hidden",
    });
    expect(await runNow(host, automation.id)).toMatchObject({
      visibility: "hidden",
      title: "Growth check",
    });
    const shown = await host.harness.runCli([
      "show",
      automation.id,
      "--project",
      PROJECT_ID,
    ]);
    expect(shown.stdout).toContain("Threads:   hidden");
  });

  it("keeps hidden through unrelated edits and clears it only on request", async () => {
    const host = await boot();
    const automation = await createAgent(host, ["--hidden"]);

    for (const extra of [
      ["--name", "Renamed"],
      ["--prompt", "a new prompt"],
      ["--model", "gpt-5-mini"],
      ["--service-tier", "fast"],
      ["--in", "45m"],
    ]) {
      const updated = await cliUpdate(host, automation.id, extra);
      expect(updated.exitCode, updated.stderr).toBe(0);
      expect(storedExecution(host, automation.id)).toMatchObject({
        visibility: "hidden",
      });
    }
    expect(await runNow(host, automation.id)).toMatchObject({
      visibility: "hidden",
    });

    const cleared = await cliUpdate(host, automation.id, ["--clear-hidden"]);
    expect(cleared.exitCode, cleared.stderr).toBe(0);
    expect(storedExecution(host, automation.id)).not.toHaveProperty(
      "visibility",
    );
    expect(await runNow(host, automation.id)).not.toHaveProperty("visibility");

    const reHidden = await cliUpdate(host, automation.id, ["--hidden"]);
    expect(reHidden.exitCode, reHidden.stderr).toBe(0);
    expect(await runNow(host, automation.id)).toMatchObject({
      visibility: "hidden",
    });
  });

  it("opts an existing visible automation in without touching its other fields", async () => {
    const host = await boot();
    const automation = await createAgent(host, ["--service-tier", "fast"]);
    const before = storedExecution(host, automation.id);

    const updated = await cliUpdate(host, automation.id, ["--hidden"]);
    expect(updated.exitCode, updated.stderr).toBe(0);
    expect(storedExecution(host, automation.id)).toEqual({
      ...(before as object),
      visibility: "hidden",
    });
  });

  it("refuses a complete replacement that would silently unhide", async () => {
    const host = await boot();
    const automation = await createAgent(host, ["--hidden"]);

    const refused = await cliUpdate(host, automation.id, agentFlags);
    expect(refused.exitCode).not.toBe(0);
    expect(refused.stderr).toContain("would drop that");
    const refusedRpc = await host.harness
      .callRpc("automations_update", {
        projectId: PROJECT_ID,
        automationId: automation.id,
        execution: {
          mode: "agent",
          prompt: "p",
          providerId: "codex",
          model: "gpt-5",
          permissionMode: "accept-edits",
          environment: { type: "project-default" },
        },
      })
      .then(
        () => "accepted",
        (error: unknown) => String(error),
      );
    expect(refusedRpc).toContain("would drop that");
    expect(storedExecution(host, automation.id)).toMatchObject({
      visibility: "hidden",
      prompt: "triage the inbox",
    });

    const kept = await cliUpdate(host, automation.id, [
      ...agentFlags,
      "--hidden",
    ]);
    expect(kept.exitCode, kept.stderr).toBe(0);
    expect(storedExecution(host, automation.id)).toMatchObject({
      visibility: "hidden",
    });

    const mixed = await cliUpdate(host, automation.id, [
      ...agentFlags,
      "--clear-hidden",
    ]);
    expect(mixed.exitCode).not.toBe(0);
    expect(mixed.stderr).toContain("its own update");
    const cleared = await cliUpdate(host, automation.id, ["--clear-hidden"]);
    expect(cleared.exitCode, cleared.stderr).toBe(0);
    const replaced = await cliUpdate(host, automation.id, agentFlags);
    expect(replaced.exitCode, replaced.stderr).toBe(0);
    expect(storedExecution(host, automation.id)).not.toHaveProperty(
      "visibility",
    );
  });

  it("rejects invalid combinations explicitly", async () => {
    const host = await boot();

    for (const [extra, message] of [
      [
        ["--hidden", "--clear-hidden"],
        "Cannot combine --hidden and --clear-hidden",
      ],
      [
        ["--hidden", "--target-thread", TARGET_THREAD_ID],
        "Cannot combine --hidden and --target-thread",
      ],
    ] as const) {
      const result = await cliCreate(host, [...agentFlags, ...extra]);
      expect(result.exitCode).not.toBe(0);
      expect(result.stderr).toContain(message);
    }
    const script = await cliCreate(host, ["--script", "true", "--hidden"]);
    expect(script.exitCode).not.toBe(0);
    expect(script.stderr).toContain("do not accept agent execution flags");

    const invalidValue = await host.harness
      .callRpc("automations_create", {
        projectId: PROJECT_ID,
        name: "Bad",
        enabled: true,
        trigger: { triggerType: "once", runAt: Date.now() + 60_000 },
        execution: {
          mode: "agent",
          prompt: "p",
          providerId: "codex",
          model: "gpt-5",
          permissionMode: "accept-edits",
          environment: { type: "project-default" },
          visibility: "visible",
        },
        origin: "human",
      })
      .then(
        () => "accepted",
        () => "rejected",
      );
    expect(invalidValue).toBe("rejected");
    expect(
      host.bb.storage
        .database()
        .prepare("SELECT COUNT(*) AS n FROM automations")
        .get(),
    ).toEqual({ n: 0 });
  });

  it("refuses to point a hidden automation at an existing thread", async () => {
    const host = await boot();
    const automation = await createAgent(host, ["--hidden"]);

    const result = await cliUpdate(host, automation.id, [
      "--target-thread",
      TARGET_THREAD_ID,
    ]);
    expect(result.exitCode).not.toBe(0);
    expect(result.stderr).toContain("Hidden roots apply only");
    expect(storedExecution(host, automation.id)).not.toHaveProperty(
      "targetThreadId",
    );

    const viaRpc = await host.harness
      .callRpc("automations_create", {
        projectId: PROJECT_ID,
        name: "Hidden target",
        enabled: true,
        trigger: { triggerType: "once", runAt: Date.now() + 60_000 },
        execution: {
          mode: "agent",
          prompt: "p",
          providerId: "codex",
          model: "gpt-5",
          permissionMode: "accept-edits",
          environment: { type: "project-default" },
          visibility: "hidden",
          targetThreadId: TARGET_THREAD_ID,
        },
        origin: "human",
      })
      .then(
        () => "accepted",
        (error: unknown) => String(error),
      );
    expect(viaRpc).toContain("Hidden roots apply only");
  });

  it("leaves target-thread automations on their existing thread", async () => {
    const host = await boot();
    const automation = await createAgent(host, [
      "--target-thread",
      TARGET_THREAD_ID,
    ]);

    automationRunRpcResponseSchema.parse(
      await host.harness.callRpc("automations_run", {
        projectId: PROJECT_ID,
        automationId: automation.id,
      }),
    );
    await vi.waitFor(() =>
      expect(host.harness.sdk.callsTo("threads.send")).toHaveLength(1),
    );
    expect(host.harness.sdk.callsTo("threads.spawn")).toEqual([]);
  });

  it("fails a stored hidden-plus-target record at dispatch instead of ignoring hidden", async () => {
    const host = await boot();
    const automation = await createAgent(host, ["--hidden"]);
    host.bb.storage
      .database()
      .prepare(
        "UPDATE automations SET target_thread_id = ?, execution = json_set(execution, '$.targetThreadId', ?) WHERE id = ?",
      )
      .run(TARGET_THREAD_ID, TARGET_THREAD_ID, automation.id);

    await host.harness.callRpc("automations_run", {
      projectId: PROJECT_ID,
      automationId: automation.id,
    });
    await vi.waitFor(() => {
      const run = host.bb.storage
        .database()
        .prepare(
          "SELECT status, error FROM automation_runs WHERE automation_id = ?",
        )
        .get(automation.id) as { status: string; error: string | null };
      expect(run.status).toBe("failed");
      expect(run.error).toContain("Hidden roots apply only");
    });
    expect(host.harness.sdk.callsTo("threads.spawn")).toEqual([]);
    expect(host.harness.sdk.callsTo("threads.send")).toEqual([]);
  });

  it("documents both flags in create and update help", async () => {
    const host = await boot();
    for (const command of ["create", "update"]) {
      const help = await host.harness.runCli([command, "--help"]);
      expect(help.exitCode, help.stderr).toBe(0);
      expect(help.stdout).toContain("--hidden");
      expect(help.stdout).toContain("--clear-hidden");
    }
  });

  it("does not change script automations", async () => {
    const host = await boot();
    const result = await cliCreate(host, ["--script", "true"]);
    expect(result.exitCode, result.stderr).toBe(0);
    const script = automationDetailResponseSchema.parse(
      JSON.parse(result.stdout ?? ""),
    );
    expect(script.execution.mode).toBe("script");
    expect(storedExecution(host, script.id)).not.toHaveProperty("visibility");

    const update = await cliUpdate(host, script.id, ["--hidden"]);
    expect(update.exitCode).not.toBe(0);
  });
});
