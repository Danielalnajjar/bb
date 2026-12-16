import {
  claimDaemonEventDeliveriesInTransaction,
  threads,
  listQueuedThreadMessages,
  getLatestThreadSequence,
  getThread,
} from "@bb/db";
import { turnRequestEventDataSchema, turnScope } from "@bb/domain";
import {
  groupHostDaemonEvents,
  type HostDaemonEventEnvelope,
} from "@bb/host-daemon-contract";
import { listEvents } from "@bb/db/testing";
import { eq } from "drizzle-orm";
import { describe, expect, it, vi } from "vitest";
import { runStartupRecoverySweep } from "../../src/services/system/periodic-sweeps.js";
import { internalAuthHeaders } from "../helpers/commands.js";
import {
  seedEvent,
  seedThread,
  seedThreadFixture,
  seedThreadRuntimeState,
  seedTurnStarted,
} from "../helpers/seed.js";
import { withTestHarness, type TestAppHarness } from "../helpers/test-app.js";

const PROVIDER_THREAD_ID = "provider-child";
const SENDER_ID = "daemon-before-crash";
const TURN_ID = "turn-crashed";

function seedParentAndRunningChild(harness: TestAppHarness) {
  const {
    project,
    environment,
    session,
    thread: parent,
  } = seedThreadFixture(harness);
  seedThreadRuntimeState(harness.deps, {
    threadId: parent.id,
    environmentId: environment.id,
    providerThreadId: "parent-provider-thread",
  });
  const child = seedThread(harness.deps, {
    projectId: project.id,
    environmentId: environment.id,
    parentThreadId: parent.id,
    parentNotifications: "auto",
    status: "active",
    title: "Worker child",
  });
  seedTurnStarted(harness.deps, {
    environmentId: environment.id,
    threadId: child.id,
    turnId: TURN_ID,
    providerThreadId: PROVIDER_THREAD_ID,
  });
  return { parent, child, environment, session };
}

function finalTurnEvents(childId: string): HostDaemonEventEnvelope[] {
  const scope = turnScope(TURN_ID);
  return [
    {
      threadId: childId,
      event: {
        type: "item/completed",
        threadId: childId,
        providerThreadId: PROVIDER_THREAD_ID,
        scope,
        item: {
          id: `${TURN_ID}-message`,
          type: "agentMessage",
          text: "Finished",
        },
      },
    },
    {
      threadId: childId,
      event: {
        type: "turn/completed",
        threadId: childId,
        providerThreadId: PROVIDER_THREAD_ID,
        scope,
        status: "completed",
      },
    },
  ];
}

function commitWithoutEffects(
  harness: TestAppHarness,
  args: { environmentId: string; envelopes: HostDaemonEventEnvelope[] },
): void {
  for (const { event } of args.envelopes) {
    const { scope, threadId, type, ...data } = event;
    seedEvent(harness.deps, {
      threadId,
      environmentId: args.environmentId,
      providerThreadId: PROVIDER_THREAD_ID,
      sequence: getLatestThreadSequence(harness.db, { threadId }) + 1,
      type,
      scope,
      data,
    });
  }
  harness.db.transaction((tx) => {
    claimDaemonEventDeliveriesInTransaction(tx, {
      deliveries: args.envelopes.map((envelope, index) => ({
        seq: index + 1,
        threadId: envelope.threadId,
      })),
      now: Date.now(),
      senderId: SENDER_ID,
    });
  });
}

function setStatusChangedAt(
  harness: TestAppHarness,
  threadId: string,
  statusChangedAt: number,
): void {
  harness.db
    .update(threads)
    .set({ statusChangedAt })
    .where(eq(threads.id, threadId))
    .run();
}

function parentNotices(harness: TestAppHarness, parentId: string): number {
  const delivered = listEvents(harness.db, { threadId: parentId })
    .filter((row) => row.type === "client/turn/requested")
    .map((row) => turnRequestEventDataSchema.parse(JSON.parse(row.data)))
    .filter((data) => data.initiator === "system").length;
  return delivered + listQueuedThreadMessages(harness.db, parentId).length;
}

describe("a turn/completed committed before a server crash", () => {
  it("completes the turn once at startup when the resend is skipped", async () => {
    await withTestHarness(async (harness) => {
      const { parent, child, environment, session } =
        seedParentAndRunningChild(harness);
      setStatusChangedAt(harness, child.id, Date.now() - 60_000);
      const envelopes = finalTurnEvents(child.id);
      commitWithoutEffects(harness, {
        environmentId: environment.id,
        envelopes,
      });

      const resend = await harness.app.request("/internal/session/events", {
        method: "POST",
        headers: internalAuthHeaders(harness),
        body: JSON.stringify({
          sessionId: session.id,
          senderId: SENDER_ID,
          eventGroups: groupHostDaemonEvents(
            envelopes.map((envelope, index) => ({
              ...envelope,
              seq: index + 1,
            })),
          ),
        }),
      });
      expect(resend.status, await resend.clone().text()).toBe(200);
      expect(getThread(harness.db, child.id)?.status).toBe("active");

      await runStartupRecoverySweep(harness.deps);
      expect(getThread(harness.db, child.id)?.status).toBe("idle");
      await vi.waitFor(() => expect(parentNotices(harness, parent.id)).toBe(1));

      await runStartupRecoverySweep(harness.deps);
      expect(getThread(harness.db, child.id)?.status).toBe("idle");
      expect(parentNotices(harness, parent.id)).toBe(1);
      expect(
        listEvents(harness.db, { threadId: child.id }).filter(
          (row) => row.type === "turn/completed",
        ),
      ).toHaveLength(1);
    });
  });

  it("leaves a thread whose latest turn is still open running", async () => {
    await withTestHarness(async (harness) => {
      const { child } = seedParentAndRunningChild(harness);
      await runStartupRecoverySweep(harness.deps);
      expect(getThread(harness.db, child.id)?.status).toBe("active");
    });
  });

  it("leaves a thread that went active again after the stored completion running", async () => {
    await withTestHarness(async (harness) => {
      const { parent, child, environment } = seedParentAndRunningChild(harness);
      commitWithoutEffects(harness, {
        environmentId: environment.id,
        envelopes: finalTurnEvents(child.id),
      });
      setStatusChangedAt(harness, child.id, Date.now() + 60_000);

      await runStartupRecoverySweep(harness.deps);

      expect(getThread(harness.db, child.id)?.status).toBe("active");
      expect(parentNotices(harness, parent.id)).toBe(0);
    });
  });
});
