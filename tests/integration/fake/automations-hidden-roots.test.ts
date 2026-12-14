import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createConnection } from "@bb/db";
import { createNodeBbSdk } from "@bb/sdk/node";
import { listPreferredTestModels } from "@bb/test-helpers";
import { describe, expect, it } from "vitest";
import { migrations } from "../../../plugins/automations/src/data.js";
import type { AutomationExecutionRequest } from "../../../plugins/automations/src/rpc-types.js";
import { createAutomationService } from "../../../plugins/automations/src/service.js";
import { createScriptRunScope } from "../../../plugins/automations/src/script-runner.js";
import { createIntegrationFetch } from "../helpers/fetch.js";
import { withHarness, type IntegrationHarness } from "../helpers/harness.js";
import { createProjectFixture } from "./smoke/shared.js";

const PROVIDER_ID = "fake";

function executionFor(
  harness: IntegrationHarness,
  extra: { visibility?: "hidden" },
): AutomationExecutionRequest {
  return {
    mode: "agent",
    prompt: "check in",
    providerId: PROVIDER_ID,
    model: listPreferredTestModels(PROVIDER_ID)[0] ?? `${PROVIDER_ID}-model`,
    reasoningLevel: "medium",
    permissionMode: "accept-edits",
    environment: {
      type: "host",
      hostId: harness.hostId,
      workspace: { type: "unmanaged", path: harness.repoDir },
    },
    ...extra,
  };
}

async function withAutomationService<T>(
  harness: IntegrationHarness,
  run: (context: {
    projectId: string;
    openService(): ReturnType<typeof createAutomationService>;
    sidebarIds(): Promise<string[]>;
    threadVisibilityInserts(): string[];
  }) => Promise<T>,
): Promise<T> {
  const project = await createProjectFixture(
    harness,
    "Hidden automation roots",
  );
  const dataDir = await mkdtemp(join(tmpdir(), "bb-hidden-roots-"));
  const pluginDb = createConnection(":memory:");
  for (const migration of migrations) pluginDb.$client.exec(migration);
  const sdk = createNodeBbSdk({
    baseUrl: harness.serverUrl,
    fetch: createIntegrationFetch(harness.server.localAuthorization),
  });
  harness.db.$client.exec(`
    CREATE TABLE hidden_roots_insert_log (thread_id TEXT, visibility TEXT);
    CREATE TRIGGER hidden_roots_insert_log_trigger AFTER INSERT ON threads
    BEGIN
      INSERT INTO hidden_roots_insert_log VALUES (NEW.id, NEW.visibility);
    END;
  `);
  const bb = {
    realtime: { publish: () => undefined },
    log: {
      error: () => undefined,
      info: () => undefined,
      warn: () => undefined,
    },
    server: {
      loopbackBaseUrl: harness.serverUrl,
      experimental_dataDir: dataDir,
    },
    sdk,
  };
  const scriptRuns = createScriptRunScope();
  try {
    return await run({
      projectId: project.id,
      openService: () =>
        createAutomationService({
          bb: bb as never,
          db: pluginDb.$client,
          pluginDataDir: dataDir,
          scriptRuns,
        }),
      async sidebarIds() {
        const response = await harness.api.threads.$get({
          query: { projectId: project.id },
        });
        const threads = (await response.json()) as Array<{ id: string }>;
        return threads.map((thread) => thread.id);
      },
      threadVisibilityInserts: () =>
        harness.db.$client
          .prepare("SELECT thread_id, visibility FROM hidden_roots_insert_log")
          .all()
          .map((row) => {
            const { thread_id, visibility } = row as {
              thread_id: string;
              visibility: string;
            };
            return `${thread_id}:${visibility}`;
          }),
    });
  } finally {
    scriptRuns.stop();
    pluginDb.$client.close();
    await rm(dataDir, { recursive: true, force: true });
  }
}

async function runAutomation(args: {
  service: ReturnType<typeof createAutomationService>;
  projectId: string;
  automationId: string;
  sidebarIds(): Promise<string[]>;
}): Promise<{ threadId: string; sidebarReads: string[][] }> {
  const sidebarReads: string[][] = [];
  let polling = true;
  const poller = (async () => {
    while (polling) {
      sidebarReads.push(await args.sidebarIds());
    }
  })();
  try {
    const started = await args.service.run({
      projectId: args.projectId,
      automationId: args.automationId,
    });
    const deadline = Date.now() + 15_000;
    for (;;) {
      const runs = args.service.runs({
        projectId: args.projectId,
        automationId: args.automationId,
        limit: 1,
      }).runs;
      const threadId = runs[0]?.threadId;
      if (runs[0]?.id === started.run.id && threadId) {
        sidebarReads.push(await args.sidebarIds());
        return { threadId, sidebarReads };
      }
      if (Date.now() > deadline)
        throw new Error("automation run did not spawn");
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  } finally {
    polling = false;
    await poller;
  }
}

function createInput(
  harness: IntegrationHarness,
  projectId: string,
  extra: { visibility?: "hidden" },
) {
  return {
    projectId,
    name: "Growth check",
    enabled: false,
    trigger: { triggerType: "once" as const, runAt: Date.now() + 3_600_000 },
    execution: executionFor(harness, extra),
    origin: "human" as const,
  };
}

describe("hidden automation roots against the BB core", () => {
  it("creates an opted-in root hidden, never listed in a sidebar read, and keeps default roots visible", () =>
    withHarness((harness) =>
      withAutomationService(harness, async (context) => {
        const service = context.openService();
        const hidden = await service.create(
          createInput(harness, context.projectId, { visibility: "hidden" }),
        );
        const visible = await service.create({
          ...createInput(harness, context.projectId, {}),
          name: "Default check",
        });
        expect(visible.execution).not.toHaveProperty("visibility");

        expect(
          await context.openService().get({
            projectId: context.projectId,
            automationId: hidden.id,
          }),
        ).toMatchObject({ execution: { visibility: "hidden" } });

        const hiddenRun = await runAutomation({
          service: context.openService(),
          projectId: context.projectId,
          automationId: hidden.id,
          sidebarIds: context.sidebarIds,
        });
        expect(context.threadVisibilityInserts()).toContain(
          `${hiddenRun.threadId}:hidden`,
        );
        expect(hiddenRun.sidebarReads.length).toBeGreaterThan(1);
        for (const read of hiddenRun.sidebarReads) {
          expect(read).not.toContain(hiddenRun.threadId);
        }

        const visibleRun = await runAutomation({
          service: context.openService(),
          projectId: context.projectId,
          automationId: visible.id,
          sidebarIds: context.sidebarIds,
        });
        expect(context.threadVisibilityInserts()).toContain(
          `${visibleRun.threadId}:visible`,
        );
        expect(visibleRun.sidebarReads.at(-1)).toContain(visibleRun.threadId);
      }),
    ));

  it("returns a hidden root to the sidebar after the opt-in is cleared", () =>
    withHarness((harness) =>
      withAutomationService(harness, async (context) => {
        const service = context.openService();
        const created = await service.create(
          createInput(harness, context.projectId, { visibility: "hidden" }),
        );
        const renamed = await service.update({
          projectId: context.projectId,
          automationId: created.id,
          name: "Renamed",
        });
        expect(renamed.execution).toMatchObject({ visibility: "hidden" });
        await service.update({
          projectId: context.projectId,
          automationId: created.id,
          agent: { visibility: null },
        });
        const run = await runAutomation({
          service,
          projectId: context.projectId,
          automationId: created.id,
          sidebarIds: context.sidebarIds,
        });
        expect(context.threadVisibilityInserts()).toContain(
          `${run.threadId}:visible`,
        );
        expect(run.sidebarReads.at(-1)).toContain(run.threadId);
      }),
    ));
});
