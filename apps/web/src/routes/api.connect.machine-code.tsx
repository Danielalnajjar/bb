import { z } from "zod";
import { createFileRoute } from "@tanstack/react-router";
import { MACHINE_KINDS, type MachineKind } from "@bb/connect-db";
import {
  connectApiResponse,
  createMachineCodeForServerCredential,
  lookupMachineCodeForServerCredential,
} from "@/server/api";
import { depsFromEnv } from "@/server/deps";
import { getEnv } from "@/server/env";

const createMachineCodeBodySchema = z.object({
  kind: z.enum(MACHINE_KINDS).optional(),
});

async function parseOptionalMachineKind(
  request: Request,
): Promise<{ ok: true; kind?: MachineKind } | { ok: false }> {
  const raw = (await request.text()).trim();
  if (raw === "" || raw === "null") return { ok: true };
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(raw);
  } catch {
    return { ok: false };
  }
  const parsed = createMachineCodeBodySchema.safeParse(parsedJson);
  return parsed.success ? { ok: true, kind: parsed.data.kind } : { ok: false };
}

export const Route = createFileRoute("/api/connect/machine-code")({
  server: {
    handlers: {
      GET: async ({ request }) => {
        const result = await lookupMachineCodeForServerCredential(
          depsFromEnv(getEnv()),
          request.headers.get("x-bb-connect-machine") ?? "",
          request.headers.get("x-bb-connect-code") ?? "",
        );
        return Response.json(result, {
          status: "status" in result ? result.status : 200,
        });
      },
      POST: async ({ request }) => {
        const parsed = await parseOptionalMachineKind(request);
        if (!parsed.ok) {
          return Response.json({ error: "invalid-request" }, { status: 400 });
        }
        const credential = request.headers.get("x-bb-connect-machine") ?? "";
        const result = await createMachineCodeForServerCredential(
          depsFromEnv(getEnv()),
          credential,
          parsed.kind === undefined ? undefined : { kind: parsed.kind },
        );
        return connectApiResponse(result);
      },
    },
  },
});
