import {
  readThreads,
  readThreadsById,
  readThreadsPointingAt,
} from "./sdk-data.js";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { policySchema, runSchema, type Policy, type Run } from "./contract.js";
import type { ColdStorage } from "./cold-storage.js";
import { selectCandidates } from "./policy.js";

const DEFAULT_POLICY: Policy = {
  archiveAfterDays: null,
  coldStoreAfterDays: null,
  deleteAfterDays: null,
  deleteStorageOnArchive: false,
  deleteDevDataOnCheckoutRemoval: false,
};
const BATCH_LIMIT = 50;

export function createService(bb: BbPluginApi, coldStorage: ColdStorage) {
  let disposed = false;
  let running = false;
  const reportedCascades = new Set<string>();
  bb.onDispose(() => {
    disposed = true;
  });
  function requireActive() {
    if (disposed) throw new Error("Storage & retention plugin is disabled.");
  }
  async function readPolicy() {
    const stored = await bb.storage.kv.get("policy");
    return stored === null || stored === undefined
      ? DEFAULT_POLICY
      : policySchema.parse(stored);
  }
  async function state() {
    const [policy, lastRun] = await Promise.all([
      readPolicy(),
      bb.storage.kv.get("lastRun"),
    ]);
    return {
      policy,
      lastRun: lastRun == null ? null : runSchema.parse(lastRun),
    };
  }
  async function serverCascade(threadId: string, action: "archive" | "delete") {
    const { threads } = await bb.sdk.threads.experimental_listCascade({
      threadIds: [threadId],
      action,
    });
    return (
      threads.find((entry) => entry.threadId === threadId)?.cascadeThreadIds ??
      null
    );
  }
  async function serverDescendants(threadId: string) {
    const { threads } = await bb.sdk.threads.experimental_listDescendants({
      threadIds: [threadId],
      includeArchived: true,
      includeHidden: true,
    });
    return (
      threads.find((entry) => entry.threadId === threadId)?.descendantIds ?? []
    );
  }
  async function candidates(policy: Policy) {
    const threads = await readThreads(bb);
    return selectCandidates(threads, policy, Date.now());
  }
  async function preview(policy: Policy) {
    requireActive();
    const result = await candidates(policy);
    const count = (groups: typeof result.archive) =>
      new Set(groups.flatMap((group) => group.memberIds)).size;
    return {
      archiveCount: count(result.archive),
      coldStoreCount: count(result.coldStore),
      deleteCount: count(result.delete),
    };
  }
  async function configure(policy: Policy) {
    requireActive();
    await bb.storage.kv.set("policy", policySchema.parse(policy));
    bb.realtime.publish("policy-changed", null);
    return state();
  }
  async function sweep() {
    if (running || disposed) return;
    running = true;
    try {
      await coldStorage.reconcile();
      const policy = await readPolicy();
      if (
        policy.archiveAfterDays === null &&
        policy.coldStoreAfterDays === null &&
        policy.deleteAfterDays === null
      )
        return;
      const selected = await candidates(policy);
      const run: Run = {
        ranAt: Date.now(),
        archivedCount: 0,
        coldStoredCount: 0,
        deletedCount: 0,
        failedCount: 0,
      };
      for (const action of ["archive", "coldStore", "delete"] as const) {
        let attempts = 0;
        for (const candidate of selected[action]) {
          if (attempts >= BATCH_LIMIT) break;
          if (disposed) return;
          const current = await readPolicy();
          if (disposed) return;
          if (
            current.archiveAfterDays !== policy.archiveAfterDays ||
            current.coldStoreAfterDays !== policy.coldStoreAfterDays ||
            current.deleteAfterDays !== policy.deleteAfterDays
          )
            break;
          const label =
            action === "coldStore" ? "move to cold storage" : action;
          let attempted = false;
          try {
            const [cascade, descendants] = await Promise.all([
              serverCascade(
                candidate.rootId,
                action === "archive" ? "archive" : "delete",
              ),
              action === "archive" ? serverDescendants(candidate.rootId) : [],
            ]);
            if (disposed) return;
            if (cascade === null) continue;
            const [byId, pointing] = await Promise.all([
              readThreadsById(bb, [
                ...new Set([
                  ...candidate.relatedIds,
                  ...cascade,
                  ...descendants,
                ]),
              ]),
              action === "coldStore"
                ? readThreadsPointingAt(bb, candidate.rootId)
                : [],
            ]);
            for (const thread of pointing) byId.set(thread.id, thread);
            const threads = [...byId.values()];
            const fresh = selectCandidates(threads, current, Date.now())[
              action
            ].find((entry) => entry.rootId === candidate.rootId);
            if (disposed) return;
            if (fresh === undefined) continue;
            const outside = [
              ...cascade,
              ...descendants.filter((id) => byId.get(id)?.archivedAt === null),
            ].filter((id) => !fresh.memberIds.includes(id));
            if (outside.length > 0) {
              const key = `${action}:${candidate.rootId}`;
              if (!reportedCascades.has(key)) {
                reportedCascades.add(key);
                bb.log.warn(
                  `Did not ${label} ${candidate.rootId}: it would also ${action === "archive" ? "archive" : "delete"} ${outside.join(", ")}`,
                );
              }
              continue;
            }
            attempted = true;
            attempts++;
            if (action === "archive") {
              const result = await bb.sdk.threads.archive({
                threadId: candidate.rootId,
              });
              run.archivedCount += result.archivedThreadIds.length;
            } else if (action === "coldStore") {
              const thread = threads.find(
                (entry) => entry.id === candidate.rootId,
              );
              if (thread === undefined) continue;
              await coldStorage.store(thread, threads);
              run.coldStoredCount += 1;
            } else {
              await bb.sdk.threads.delete({
                threadId: candidate.rootId,
                childThreadsConfirmed: true,
              });
              run.deletedCount += fresh.memberIds.length;
            }
          } catch (error) {
            if (!attempted) attempts++;
            run.failedCount++;
            bb.log.warn(
              `Could not ${label} ${candidate.rootId}: ${error instanceof Error ? error.message : String(error)}`,
            );
          }
        }
      }
      if (!disposed) {
        await bb.storage.kv.set("lastRun", run);
        bb.realtime.publish("changed", null);
      }
    } finally {
      running = false;
    }
  }
  return { state, preview, configure, sweep };
}
export type Service = ReturnType<typeof createService>;
