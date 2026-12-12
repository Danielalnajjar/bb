import {
  getOwnerUserId,
  getThread,
  getThreadPluginMetadata,
  patchThreadPluginMetadata,
  type DbConnection,
} from "@bb/db";
import { QUEUED_MESSAGE_WAIT_REASON_MAX_LENGTH } from "@bb/domain";
import {
  PROVIDER_ADMISSION_UNAVAILABLE,
  requiresProviderAdmission,
} from "@bb/host-daemon-contract";
import { sliceUtf16Head } from "@bb/text-utils";
import { z } from "zod";
import type { PluginService } from "../plugins/plugin-service.js";
import { decideWithinBox } from "./dispatch-hooks.js";

const plugins = new WeakMap<DbConnection, PluginService>();

export function registerProviderAdmission(
  db: DbConnection,
  service: PluginService,
): void {
  plugins.set(db, service);
}

const crewIds = z.array(z.string().trim().min(1));
const eligibility = z.strictObject({
  crewIds,
  allowed: z.boolean(),
  reason: z.string().trim().min(1).nullable(),
});

const attribution = "bb:provider-admission";

function origins(db: DbConnection, threadId: string) {
  const { metadata, corrupt } = getThreadPluginMetadata(
    db,
    threadId,
    attribution,
  );
  if (corrupt) throw new Error("Invalid provider attribution");
  return metadata.crewIds === undefined
    ? null
    : crewIds.parse(metadata.crewIds);
}

function carriedAttribution(db: DbConnection, threadId: string) {
  const pending = new Set([threadId]);
  const ids = new Set<string>();
  let crewOrigin = false;
  for (const id of pending) {
    const thread = getThread(db, id);
    if (!thread) throw new Error("Missing origin thread");
    const previous = origins(db, id);
    if (previous !== null || thread.originPluginId === "crew")
      crewOrigin = true;
    for (const origin of previous ?? []) ids.add(origin);
    if (thread.lifecycleOwnerThreadId)
      pending.add(thread.lifecycleOwnerThreadId);
    if (thread.parentThreadId) pending.add(thread.parentThreadId);
  }
  return { originCrewIds: [...ids], crewOrigin };
}

function saveAttribution(
  db: DbConnection,
  threadId: string,
  ids: string[] | null,
) {
  const saved = patchThreadPluginMetadata(db, {
    threadId,
    pluginId: attribution,
    set: ids === null ? {} : { crewIds: ids },
    remove: ids === null ? ["crewIds"] : [],
  });
  if (!saved.ok) throw new Error("Could not preserve provider attribution");
}

export class ProviderHeldError extends Error {}

export const PROVIDER_RECHECK_MS = 30_000;

export async function providerHold(
  db: DbConnection,
  threadId: string,
  providerId: string,
  model: string | null,
): Promise<string | null> {
  if (!requiresProviderAdmission(providerId, model)) return null;
  try {
    const service = plugins.get(db);
    const thread = getThread(db, threadId);
    if (
      !service ||
      !thread ||
      thread.deletedAt !== null ||
      thread.providerId !== providerId
    )
      return PROVIDER_ADMISSION_UNAVAILABLE;
    const { originCrewIds, crewOrigin } = carriedAttribution(db, threadId);
    if (
      originCrewIds.length > 0 &&
      originCrewIds.length !== origins(db, threadId)?.length
    ) {
      saveAttribution(db, threadId, originCrewIds);
    }
    const method = "providerEligibility";
    const lookup = service.getRpcHandler("crew", method);
    if (lookup.outcome === "unknown-plugin" && !crewOrigin) return null;
    if (lookup.outcome !== "found") throw new Error("Crew RPC unavailable");
    const timeout = 10_000;
    const result = await decideWithinBox(
      () =>
        service.invokeRpcHandler(
          lookup.owner,
          method,
          lookup.value,
          {
            threadId,
            providerId,
            ...(model !== null ? { model } : {}),
            ...(originCrewIds.length ? { originCrewIds } : {}),
          },
          { kind: "client" },
          { id: getOwnerUserId(db) },
          AbortSignal.timeout(timeout),
        ),
      timeout,
    );
    if (!result.ok || !result.value.ok) throw new Error("Crew RPC failed");
    const decision = eligibility.parse(result.value.result);
    const active = service.getRpcHandler("crew", method);
    if (
      active.outcome !== "found" ||
      active.owner !== lookup.owner ||
      active.value !== lookup.value
    )
      throw new Error("Crew changed during admission");
    const current = origins(db, threadId);
    const union = new Set([
      ...(current ?? []),
      ...originCrewIds,
      ...decision.crewIds,
    ]);
    if (
      union.size > (current?.length ?? 0) ||
      (!decision.allowed && current === null)
    ) {
      saveAttribution(db, threadId, [...union]);
    } else if (decision.allowed && current?.length === 0) {
      saveAttribution(db, threadId, null);
    }
    if ([...union].some((id) => !decision.crewIds.includes(id)))
      return PROVIDER_ADMISSION_UNAVAILABLE;
    const latest = getThread(db, threadId);
    if (
      !latest ||
      latest.deletedAt !== null ||
      latest.providerId !== providerId ||
      latest.lifecycleOwnerThreadId !== thread.lifecycleOwnerThreadId ||
      latest.parentThreadId !== thread.parentThreadId
    )
      return PROVIDER_ADMISSION_UNAVAILABLE;
    if (decision.allowed) return null;
    return sliceUtf16Head(
      decision.reason ?? PROVIDER_ADMISSION_UNAVAILABLE,
      QUEUED_MESSAGE_WAIT_REASON_MAX_LENGTH,
    );
  } catch {
    const { metadata, corrupt } = getThreadPluginMetadata(
      db,
      threadId,
      attribution,
    );
    if (!corrupt && metadata.crewIds === undefined && getThread(db, threadId)) {
      saveAttribution(db, threadId, []);
    }
    return PROVIDER_ADMISSION_UNAVAILABLE;
  }
}
