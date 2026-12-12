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
import { listOpenTurnRequestRows } from "./thread-head-state.js";
import {
  parseStoredTurnRequestEvent,
  storedRequestById,
} from "./thread-events.js";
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

const automationOrigin = z.strictObject({
  projectId: z.string().min(1),
  automationId: z.string().min(1),
});
const automationWork = z.strictObject({
  origins: z.array(automationOrigin).min(1),
  crewIds: crewIds.nullable(),
});
export type AutomationWork = z.infer<typeof automationWork>;
const pendingSubmission = z.strictObject({ runId: z.string().min(1) });
type PendingSubmission = z.infer<typeof pendingSubmission>;
export interface AutomationScope {
  pending?: PendingSubmission;
  work?: AutomationWork;
}

interface DispatchSource {
  submission: unknown;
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
  return z
    .record(z.string(), z.union([automationWork, pendingSubmission]))
    .parse(metadata.queued ?? {});
}

export function saveQueuedAutomationScope(
  db: DbQueryConnection,
  threadId: string,
  keys: string[],
  work: AutomationWork | PendingSubmission,
) {
  const queued = queuedScopes(db, threadId);
  for (const key of Object.keys(queued)) {
    if (!getQueuedThreadMessage(db, key)) delete queued[key];
  }
  for (const key of keys) queued[key] = work;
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

function mergeAutomationWork(scopes: AutomationWork[]) {
  const origins = new Map(
    scopes
      .flatMap((work) => work.origins)
      .map((origin) => [origin.automationId, origin]),
  );
  const ids = new Set(scopes.flatMap((work) => work.crewIds ?? []));
  return { origins: [...origins.values()], crewIds: [...ids] };
}

export function automationLaunch(
  db: DbConnection,
  parent?: string,
  owner?: string,
) {
  const threadIds = [
    ...new Set([parent, owner].filter((id): id is string => !!id)),
  ];
  if (!threadIds.length) return undefined;
  const scopes: AutomationWork[] = [];
  for (const row of listOpenTurnRequestRows(db, threadIds)) {
    if (row.type !== "client/turn/requested") continue;
    const request = parseStoredTurnRequestEvent(row);
    const work = automationWork
      .optional()
      .parse(request.request.params.automationWork);
    if (work) scopes.push(work);
  }
  return scopes.length ? mergeAutomationWork(scopes) : undefined;
}

function automationScope(
  db: DbConnection,
  threadId: string,
  source?: DispatchSource,
) {
  const scopes: AutomationWork[] = [];
  const captureKeys: string[] = [];
  let missing = false;
  let queuedSubmission: PendingSubmission | undefined;
  function addRequest(id: string) {
    const request = storedRequestById(
      db,
      threadId,
      clientTurnRequestIdSchema.parse(id),
    );
    const work = automationWork
      .optional()
      .parse(request?.request.params.automationWork);
    if (work) scopes.push(work);
    else if (request?.originPluginId === "automations") missing = true;
  }
  if (!source) {
    for (const { requestId } of readThreadRunState(db, threadId).requests)
      addRequest(requestId);
  } else if (source.scope.work) {
    scopes.push(source.scope.work);
  } else {
    if (source.retryOf) addRequest(source.retryOf);
    if (source.claimed) {
      const queued = queuedScopes(db, threadId);
      for (const row of source.claimed) {
        const work = queued[row.id];
        if (work && "runId" in work) {
          queuedSubmission = work;
          captureKeys.push(row.id);
          missing = true;
        } else if (work) {
          scopes.push(work);
          if (work.crewIds === null) captureKeys.push(row.id);
        } else if (
          row.originPluginId === "automations" &&
          !(row.retryOfTurnRequestId && scopes.length)
        ) {
          captureKeys.push(row.id);
          missing = true;
        }
      }
    }
    missing ||= source.originPluginId === "automations" && !scopes.length;
  }
  if (!scopes.length && !missing) return;
  const pending = mergeAutomationWork(
    scopes.filter((work) => work.crewIds === null),
  ).origins;
  if (
    pending.length > 1 ||
    (missing && pending.length) ||
    (queuedSubmission && captureKeys.length > 1)
  )
    throw new Error("Ambiguous automation group");
  return {
    ...mergeAutomationWork(scopes),
    captureKeys,
    queuedSubmission,
    missing,
    pair: pending[0],
  };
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
    const launch = getThreadPluginMetadata(db, id, "bb:automation-origin");
    if (launch.corrupt) throw new Error("Invalid automation launch");
    const inherited = crewIds.optional().parse(launch.metadata.crewIds) ?? [];
    for (const origin of inherited) ids.add(origin);
    if (
      previous !== null ||
      inherited.length ||
      thread.originPluginId === "crew"
    )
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
  const guarded = requiresProviderAdmission(providerId, model);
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
    const spawned = thread.originPluginId === "automations";
    if (
      source?.claimed &&
      source.claimed.filter((row) => row.originPluginId === "automations")
        .length > 1
    ) {
      const scopes: AutomationWork[] = [];
      for (const row of source.claimed) {
        if (row.originPluginId !== "automations") continue;
        const scope: AutomationScope = {};
        const hold = await providerHold(db, threadId, providerId, model, {
          ...source,
          claimed: [row],
          originPluginId: row.originPluginId,
          scope,
        });
        if (hold) return hold;
        if (scope.work) scopes.push(scope.work);
      }
      if (scopes.length) source.scope.work = mergeAutomationWork(scopes);
      return null;
    }
    const work = automationScope(db, threadId, source);
    if (work?.missing && source?.submission !== undefined)
      source.scope.pending = pendingSubmission.parse(source.submission);
    const submission = work?.queuedSubmission
      ? { ...work.queuedSubmission, queued: true }
      : source?.scope.pending;
    if (
      spawned &&
      work?.missing &&
      !submission &&
      source?.claimed &&
      guarded &&
      service.getRpcHandler("crew", "providerEligibility").outcome !==
        "unknown-plugin"
    ) {
      automationOrigin.parse(
        await readAdmissionRpc(
          service,
          db,
          "automations",
          "automationRunOrigin",
          { threadId, unattributedQueue: true },
        ),
      );
    }
    const scoped = spawned && work?.missing && !submission ? undefined : work;
    if (
      scoped?.missing &&
      !submission &&
      service.getRpcHandler("automations", "automationRunOrigin").outcome ===
        "unknown-plugin" &&
      service.getRpcHandler("crew", "providerEligibility").outcome ===
        "unknown-plugin" &&
      !guarded
    )
      return null;
    const targetAutomation = scoped?.missing
      ? automationOrigin.parse(
          await readAdmissionRpc(
            service,
            db,
            "automations",
            "automationRunOrigin",
            {
              threadId,
              ...(submission ? { submission } : {}),
            },
          ),
        )
      : scoped?.pair;
    if (targetAutomation && targetAutomation.projectId !== thread.projectId)
      throw new Error("Mismatched target");
    if (scoped && source) {
      if (scoped.missing && targetAutomation)
        scoped.origins.push(targetAutomation);
      source.scope.work = {
        origins: scoped.origins,
        crewIds: targetAutomation ? null : scoped.crewIds,
      };
      if (targetAutomation && scoped.captureKeys.length)
        saveQueuedAutomationScope(db, threadId, scoped.captureKeys, {
          origins: [targetAutomation],
          crewIds: null,
        });
    }
    if (!guarded) return null;
    const { originCrewIds, crewOrigin } = carriedAttribution(db, threadId);
    if (
      originCrewIds.length > 0 &&
      originCrewIds.length !== origins(db, threadId)?.length
    )
      saveAttribution(db, threadId, originCrewIds);
    for (const id of scoped?.crewIds ?? [])
      if (!originCrewIds.includes(id)) originCrewIds.push(id);
    const method = "providerEligibility";
    const lookup = service.getRpcHandler("crew", method);
    if (
      lookup.outcome === "unknown-plugin" &&
      !crewOrigin &&
      !originCrewIds.length
    )
      return null;
    if (lookup.outcome !== "found") throw new Error("Crew RPC unavailable");
    const decision = eligibility.parse(
      await readAdmissionRpc(service, db, "crew", method, {
        threadId,
        providerId,
        ...(targetAutomation
          ? { targetAutomation }
          : spawned
            ? {}
            : { skipTargetAutomation: true }),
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
        source.scope.work = { origins: scoped.origins, crewIds: [...union] };
        if (targetAutomation && scoped.captureKeys.length)
          saveQueuedAutomationScope(db, threadId, scoped.captureKeys, {
            origins: [targetAutomation],
            crewIds: [...union],
          });
      }
    } else if (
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
