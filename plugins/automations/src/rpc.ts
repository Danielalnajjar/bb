import {
  automationDetailReadResultSchema,
  automationDetailResponseSchema,
  automationListResponseSchema,
  automationResponseSchema,
  automationRunListResponseSchema,
  automationRunRpcResponseSchema,
  automationRunsInputSchema,
  automationsOverviewResponseSchema,
  createAutomationInputSchema,
  listAutomationsInputSchema,
  projectAutomationInputSchema,
  runAutomationInputSchema,
  updateAutomationInputSchema,
} from "./rpc-types.js";
import { z } from "zod";
import { automationRunOrigin, type Db } from "./data.js";
import { defineRpcContract, type BbPluginApi } from "@get-bb/plugin-sdk";
import type { AutomationService } from "./service.js";

const runOrigin = z
  .strictObject({
    projectId: z.string().min(1),
    automationId: z.string().min(1),
  })
  .nullable();

const originInput = z.strictObject({
  threadId: z.string().min(1),
  unattributedQueue: z.literal(true).optional(),
  submission: z
    .strictObject({
      runId: z.string().min(1),
      queued: z.literal(true).optional(),
    })
    .optional(),
});

export const automationRpcContract = defineRpcContract({
  automationRunOrigin: {
    input: originInput,
    output: runOrigin,
  },
  automations_overview: {
    input: z.null(),
    output: automationsOverviewResponseSchema,
  },
  automations_list: {
    input: listAutomationsInputSchema,
    output: automationListResponseSchema,
  },
  automations_get: {
    input: projectAutomationInputSchema,
    output: automationDetailReadResultSchema,
  },
  automations_create: {
    input: createAutomationInputSchema,
    output: automationDetailResponseSchema,
  },
  automations_update: {
    input: updateAutomationInputSchema,
    output: automationDetailResponseSchema,
  },
  automations_delete: {
    input: projectAutomationInputSchema,
    output: z.object({ ok: z.literal(true) }).strict(),
  },
  automations_pause: {
    input: projectAutomationInputSchema,
    output: automationResponseSchema,
  },
  automations_resume: {
    input: projectAutomationInputSchema,
    output: automationResponseSchema,
  },
  automations_run: {
    input: runAutomationInputSchema,
    output: automationRunRpcResponseSchema,
  },
  automations_runs: {
    input: automationRunsInputSchema,
    output: automationRunListResponseSchema,
  },
});

export function createRpcHandlers(
  service: AutomationService,
  db: Db,
  threads: BbPluginApi["sdk"]["threads"],
) {
  return {
    async automationRunOrigin({
      threadId,
      submission,
      unattributedQueue,
    }: z.infer<typeof originInput>) {
      if (submission)
        return runOrigin.parse(
          automationRunOrigin(db, threadId, false, undefined, submission),
        );
      const thread = await threads.get({ threadId });
      const spawned = thread.originPluginId === "automations";
      const runId = spawned
        ? z
            .string()
            .min(1)
            .optional()
            .parse(
              (await threads.getPluginMetadata({ threadId })).automationRunId,
            )
        : undefined;
      const origin = runOrigin.parse(
        automationRunOrigin(db, threadId, spawned, runId),
      );
      if (unattributedQueue && spawned && runId) {
        const linked = runOrigin.parse(automationRunOrigin(db, threadId, true));
        if (linked && linked.automationId !== origin?.automationId)
          throw new Error("Ambiguous automation run origin");
      }
      if (
        thread.id !== threadId ||
        (origin && origin.projectId !== thread.projectId)
      )
        throw new Error("Mismatched automation run origin");
      return origin;
    },
    automations_overview() {
      return service.overview();
    },
    automations_list(input: z.output<typeof listAutomationsInputSchema>) {
      return service.list(input);
    },
    automations_get(input: z.output<typeof projectAutomationInputSchema>) {
      return service.get(input);
    },
    automations_create(input: z.output<typeof createAutomationInputSchema>) {
      return service.create(input);
    },
    automations_update(input: z.output<typeof updateAutomationInputSchema>) {
      return service.update(input);
    },
    automations_delete(input: z.output<typeof projectAutomationInputSchema>) {
      return service.delete(input);
    },
    automations_pause(input: z.output<typeof projectAutomationInputSchema>) {
      return service.pause(input);
    },
    automations_resume(input: z.output<typeof projectAutomationInputSchema>) {
      return service.resume(input);
    },
    automations_run(input: z.output<typeof runAutomationInputSchema>) {
      return service.run(input);
    },
    automations_runs(input: z.output<typeof automationRunsInputSchema>) {
      return service.runs(input);
    },
  };
}
