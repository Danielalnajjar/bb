import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { defineRpcContract } from "@get-bb/plugin-sdk";
import { expect } from "vitest";
import { z } from "zod";
import type { TestAppHarness } from "./test-app.js";
export const eligibilityInput = z.strictObject({
  threadId: z.string(),
  providerId: z.string(),
  model: z.string().optional(),
  originCrewIds: z.array(z.string()).optional(),
  targetAutomation: z
    .strictObject({ projectId: z.string(), automationId: z.string() })
    .optional(),
  skipTargetAutomation: z.literal(true).optional(),
});

export async function installCrew(
  harness: TestAppHarness,
  decide?: (input: z.infer<typeof eligibilityInput>) => unknown,
) {
  const root = join(harness.deps.config.dataDir, "crew-fixture");
  await mkdir(root);
  await writeFile(
    join(root, "package.json"),
    JSON.stringify({
      name: "bb-plugin-crew",
      version: "0.1.0",
      bb: {
        name: "Crew fixture",
        description: "Offline dispatch test.",
        branding: { icon: "Zap" },
        server: "./server.ts",
      },
    }),
  );
  await writeFile(
    join(root, "server.ts"),
    "export default function plugin() {}",
  );
  expect((await harness.pluginService.installPath(root)).status).toBe(
    "running",
  );
  if (decide) {
    harness.pluginService.getApi("crew")!.rpc.register(
      defineRpcContract({
        providerEligibility: { input: eligibilityInput, output: z.unknown() },
      }),
      { providerEligibility: decide },
    );
  }
}
