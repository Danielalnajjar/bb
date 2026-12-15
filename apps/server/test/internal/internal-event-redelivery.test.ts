import { daemonEventCursors } from "@bb/db";
import { listEvents } from "@bb/db/testing";
import { turnScope } from "@bb/domain";
import {
  groupHostDaemonEvents,
  hostDaemonEventBatchResponseSchema,
  type HostDaemonEventDelivery,
} from "@bb/host-daemon-contract";
import { describe, expect, it } from "vitest";
import { internalAuthHeaders } from "../helpers/commands.js";
import { readJson } from "../helpers/json.js";
import {
  seedEnvironment,
  seedHostSession,
  seedProjectWithSource,
  seedThread,
  seedTurnStarted,
} from "../helpers/seed.js";
import { createTestAppHarness } from "../helpers/test-app.js";
import type { TestAppHarness } from "../helpers/test-app.js";

const TURN_ID = "turn-redelivery";
const PROVIDER_THREAD_ID = "provider-redelivery";

async function setup() {
  const harness = await createTestAppHarness();
  const { host, session } = seedHostSession(harness.deps);
  const { project } = seedProjectWithSource(harness.deps, { hostId: host.id });
  const environment = seedEnvironment(harness.deps, {
    hostId: host.id,
    projectId: project.id,
  });
  const thread = seedThread(harness.deps, {
    projectId: project.id,
    environmentId: environment.id,
    status: "active",
  });
  seedTurnStarted(harness.deps, {
    threadId: thread.id,
    turnId: TURN_ID,
    providerThreadId: PROVIDER_THREAD_ID,
    sequence: 1,
  });
  return { harness, sessionId: session.id, threadId: thread.id };
}

async function postBatch(args: {
  harness: TestAppHarness;
  senderId: string;
  sessionId: string;
  events: HostDaemonEventDelivery[];
}) {
  const response = await args.harness.app.request("/internal/session/events", {
    method: "POST",
    headers: internalAuthHeaders(args.harness),
    body: JSON.stringify({
      sessionId: args.sessionId,
      senderId: args.senderId,
      eventGroups: groupHostDaemonEvents(args.events),
    }),
  });
  expect(response.status).toBe(200);
  return hostDaemonEventBatchResponseSchema.parse(await readJson(response));
}

function itemStarted(threadId: string, seq: number, itemId: string) {
  return {
    threadId,
    seq,
    event: {
      type: "item/started",
      threadId,
      providerThreadId: PROVIDER_THREAD_ID,
      scope: turnScope(TURN_ID),
      item: { id: itemId, type: "agentMessage", text: "" },
    },
  } satisfies HostDaemonEventDelivery;
}

function itemCompleted(threadId: string, seq: number, itemId: string) {
  return {
    threadId,
    seq,
    event: {
      type: "item/completed",
      threadId,
      providerThreadId: PROVIDER_THREAD_ID,
      scope: turnScope(TURN_ID),
      item: { id: itemId, type: "agentMessage", text: "done" },
    },
  } satisfies HostDaemonEventDelivery;
}

function turnCompleted(threadId: string, seq: number) {
  return {
    threadId,
    seq,
    event: {
      type: "turn/completed",
      threadId,
      providerThreadId: PROVIDER_THREAD_ID,
      scope: turnScope(TURN_ID),
      status: "completed",
    },
  } satisfies HostDaemonEventDelivery;
}

function storedLifecycle(harness: TestAppHarness, threadId: string) {
  return listEvents(harness.db, { threadId, afterSequence: 1 }).map((event) => [
    event.type,
    event.itemId,
  ]);
}

describe("daemon event redelivery", () => {
  it("stores a resent batch once and accepts only its new events", async () => {
    const { harness, sessionId, threadId } = await setup();
    try {
      const batch = [
        itemStarted(threadId, 1, "msg-1"),
        itemCompleted(threadId, 2, "msg-1"),
        turnCompleted(threadId, 3),
      ];
      const first = await postBatch({
        harness,
        senderId: "sender-a",
        sessionId,
        events: batch,
      });
      expect(first.acceptedEvents).toHaveLength(3);

      const resent = await postBatch({
        harness,
        senderId: "sender-a",
        sessionId,
        events: batch,
      });
      expect(resent.acceptedEvents).toEqual([]);

      const mixed = await postBatch({
        harness,
        senderId: "sender-a",
        sessionId,
        events: [turnCompleted(threadId, 3), itemStarted(threadId, 4, "msg-2")],
      });
      expect(mixed.acceptedEvents.map((event) => event.eventIndex)).toEqual([
        1,
      ]);

      expect(storedLifecycle(harness, threadId)).toEqual([
        ["item/started", "msg-1"],
        ["item/completed", "msg-1"],
        ["turn/completed", null],
        ["item/started", "msg-2"],
      ]);
      expect(harness.db.select().from(daemonEventCursors).all()).toMatchObject([
        { threadId, senderId: "sender-a", lastSeq: 4 },
      ]);
    } finally {
      await harness.cleanup();
    }
  });

  it("stores events from a new sender that reuses seqs", async () => {
    const { harness, sessionId, threadId } = await setup();
    try {
      await postBatch({
        harness,
        senderId: "daemon-process-1",
        sessionId,
        events: [itemStarted(threadId, 1, "msg-1")],
      });
      const restarted = await postBatch({
        harness,
        senderId: "daemon-process-2",
        sessionId,
        events: [itemCompleted(threadId, 1, "msg-1")],
      });

      expect(restarted.acceptedEvents).toHaveLength(1);
      expect(storedLifecycle(harness, threadId)).toEqual([
        ["item/started", "msg-1"],
        ["item/completed", "msg-1"],
      ]);
    } finally {
      await harness.cleanup();
    }
  });

  it("leaves the cursor unchanged when the batch is rolled back", async () => {
    const { harness, sessionId, threadId } = await setup();
    try {
      const orphan = {
        threadId,
        seq: 1,
        event: {
          type: "item/started",
          threadId,
          providerThreadId: PROVIDER_THREAD_ID,
          scope: turnScope("turn-never-started"),
          item: { id: "msg-orphan", type: "agentMessage", text: "" },
        },
      } satisfies HostDaemonEventDelivery;
      const response = await harness.app.request("/internal/session/events", {
        method: "POST",
        headers: internalAuthHeaders(harness),
        body: JSON.stringify({
          sessionId,
          senderId: "sender-rollback",
          eventGroups: groupHostDaemonEvents([orphan]),
        }),
      });
      expect(response.status).toBe(409);
      expect(harness.db.select().from(daemonEventCursors).all()).toEqual([]);
    } finally {
      await harness.cleanup();
    }
  });
});
