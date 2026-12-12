import {
  getQueuedThreadMessage,
  readThreadRunState,
  type DbQueryConnection,
  type ClaimedQueuedThreadMessageRow,
  getOwnerUserId,
  getThread,
  getThreadPluginMetadata,
  patchThreadPluginMetadata,
  type DbConnection,
} from "@bb/db";
import { storedRequestById } from "./thread-events.js";
import {
  clientTurnRequestIdSchema,
  type ClientTurnRequestId,
  QUEUED_MESSAGE_WAIT_REASON_MAX_LENGTH,
} from "@bb/domain";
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

export interface AutomationScope {
  ids: string[] | undefined;
}

interface DispatchSource {
  scope: AutomationScope;
  originPluginId: string | null;
  claimed: readonly ClaimedQueuedThreadMessageRow[] | null;
  retryOf: ClientTurnRequestId | undefined;
}

function queuedScopes(db: DbQueryConnection, threadId: string) {
  const { metadata, corrupt } = getThreadPluginMetadata(
    db,
    threadId,
    attribution,
  );
  if (corrupt) throw new Error("Invalid automation attribution");
  return z.record(z.string(), crewIds).parse(metadata.queued ?? {});
}

export function saveQueuedAutomationScope(
  db: DbQueryConnection,
  threadId: string,
  keys: string[],
  ids: string[],
) {
  const queued = queuedScopes(db, threadId);
  for (const key of Object.keys(queued)) {
    if (!getQueuedThreadMessage(db, key)) delete queued[key];
  }
  for (const key of keys) queued[key] = ids;
  if (
    !patchThreadPluginMetadata(db, {
      threadId,
      pluginId: attribution,
      set: { queued },
      remove: [],
    }).ok
  )
    throw new Error("Cannot preserve queued automation attribution");
}

function requestScope(db: DbConnection, threadId: string, id: string) {
  const event = storedRequestById(
    db,
    threadId,
    clientTurnRequestIdSchema.parse(id),
  );
  return crewIds.optional().parse(event?.request.params.automationCrewIds);
}

function automationScope(
  db: DbConnection,
  threadId: string,
  source?: DispatchSource,
) {
  if (source?.scope.ids) return source.scope.ids;
  const scopes: string[][] = [];
  if (source) {
    if (source.retryOf) {
      const previous = requestScope(db, threadId, source.retryOf);
      if (previous) scopes.push(previous);
    }
    if (source.claimed) {
      const queued = queuedScopes(db, threadId);
      for (const row of source.claimed) {
        if (queued[row.id]) scopes.push(queued[row.id]!);
      }
    }
    if (
      source.originPluginId === "automations" ||
      source.claimed?.some((row) => row.originPluginId === "automations")
    )
      if (!scopes.length) return null;
  } else {
    for (const { requestId } of readThreadRunState(db, threadId).requests) {
      const ids = requestScope(db, threadId, requestId);
      if (ids) scopes.push(ids);
    }
  }
  return scopes.length ? [...new Set(scopes.flat())] : undefined;
}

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

async function readAdmissionRpc(
  service: PluginService,
  db: DbConnection,
  plugin: string,
  method: string,
  input: unknown,
) {
  const lookup = service.getRpcHandler(plugin, method);
  if (lookup.outcome !== "found") throw new Error("Admission RPC unavailable");
  const timeout = 10_000;
  const result = await decideWithinBox(
    () =>
      service.invokeRpcHandler(
        lookup.owner,
        method,
        lookup.value,
        input,
        { kind: "client" },
        { id: getOwnerUserId(db) },
        AbortSignal.timeout(timeout),
      ),
    timeout,
  );
  if (!result.ok || !result.value.ok) throw new Error("Admission RPC failed");
  const active = service.getRpcHandler(plugin, method);
  if (
    active.outcome !== "found" ||
    active.owner !== lookup.owner ||
    active.value !== lookup.value
  )
    throw new Error("Plugin changed during admission");
  return result.value.result;
}

export class ProviderHeldError extends Error {}

export const PROVIDER_RECHECK_MS = 30_000;

export async function providerHold(
  db: DbConnection,
  threadId: string,
  providerId: string,
  model: string | null,
  source?: DispatchSource,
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
    const scoped =
      thread.originPluginId === "automations"
        ? undefined
        : automationScope(db, threadId, source);
    if (scoped) {
      if (source) source.scope.ids = scoped;
      for (const id of scoped)
        if (!originCrewIds.includes(id)) originCrewIds.push(id);
    }
    const method = "providerEligibility";
    const lookup = service.getRpcHandler("crew", method);
    if (lookup.outcome === "unknown-plugin" && !crewOrigin && !scoped?.length)
      return null;
    if (lookup.outcome !== "found") throw new Error("Crew RPC unavailable");
    const spawned = thread.originPluginId === "automations";
    const liveTarget =
      !spawned &&
      !scoped &&
      service.getRpcHandler("automations", "automationRunOrigin").outcome ===
        "found" &&
      (await readAdmissionRpc(
        service,
        db,
        "automations",
        "automationRunOrigin",
        { threadId },
      )) !== null;
    if (scoped === null && !liveTarget) throw new Error("Missing target run");
    const decision = eligibility.parse(
      await readAdmissionRpc(service, db, "crew", method, {
        threadId,
        providerId,
        ...(model !== null ? { model } : {}),
        ...(originCrewIds.length ? { originCrewIds } : {}),
      }),
    );
    const current = origins(db, threadId);
    const union = new Set([
      ...(current ?? []),
      ...originCrewIds,
      ...decision.crewIds,
    ]);
    if (scoped !== undefined) {
      if (source && (decision.allowed || union.size)) {
        source.scope.ids = [...union];
        if (source.claimed)
          saveQueuedAutomationScope(
            db,
            threadId,
            source.claimed.map((row) => row.id),
            source.scope.ids,
          );
      }
    } else if (
      (!liveTarget && union.size > (current?.length ?? 0)) ||
      (!liveTarget && !decision.allowed && current === null)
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
