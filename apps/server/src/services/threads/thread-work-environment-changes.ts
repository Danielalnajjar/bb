import {
  listLinkedEnvironmentStatusesByThreadIds,
  listThreadIdsLinkedToEnvironment,
} from "@bb/db";
import type { EnvironmentChangeKind } from "@bb/domain";
import type { AppDeps } from "../../types.js";

const WORK_ENVIRONMENT_CHANGE_KINDS: ReadonlySet<EnvironmentChangeKind> =
  new Set(["environment-created", "metadata-changed", "status-changed"]);

export function notifyThreadsOfWorkEnvironmentChanges(
  deps: Pick<AppDeps, "db" | "hub">,
): () => void {
  const toldByThreadId = new Map<string, string>();
  return deps.hub.onChangedMessage((message) => {
    if (message.entity === "thread") {
      if (
        message.id !== undefined &&
        message.changes.includes("thread-deleted")
      ) {
        toldByThreadId.delete(message.id);
      }
      return;
    }
    if (
      message.entity !== "environment" ||
      message.id === undefined ||
      !message.changes.some((change) =>
        WORK_ENVIRONMENT_CHANGE_KINDS.has(change),
      )
    ) {
      return;
    }
    const threadIds = listThreadIdsLinkedToEnvironment(deps.db, message.id);
    if (threadIds.length === 0) return;
    const linkedByThreadId = listLinkedEnvironmentStatusesByThreadIds(deps.db, {
      threadIds,
    });
    for (const threadId of threadIds) {
      const linked = (linkedByThreadId.get(threadId) ?? [])
        .map(
          (environment) => `${environment.environmentId}:${environment.status}`,
        )
        .sort()
        .join(",");
      if (toldByThreadId.get(threadId) === linked) continue;
      toldByThreadId.set(threadId, linked);
      deps.hub.notifyThread(threadId, ["environment-changed"]);
    }
  });
}
