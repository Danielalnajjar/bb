import { getThread, listQueuedThreadMessages } from "@bb/db";
import { turnScope } from "@bb/domain";
import { groupHostDaemonEvents } from "@bb/host-daemon-contract";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as childNotifications from "../../src/services/threads/child-thread-notifications.js";
import * as threadCommands from "../../src/services/threads/thread-commands.js";
import { internalAuthHeaders } from "../helpers/commands.js";
import {
  seedThread,
  seedThreadFixture,
  seedThreadRuntimeState,
  seedTurnStarted,
} from "../helpers/seed.js";
import { withTestHarness, type TestAppHarness } from "../helpers/test-app.js";

const deferred = vi.hoisted(() => [] as Array<() => Promise<void>>);
vi.mock("../../src/services/lib/response-deferral.js", () => ({
  deferAfterResponse: (args: { work: () => Promise<void> }) => {
    deferred.push(args.work);
  },
}));

beforeEach(() => {
  deferred.length = 0;
});
afterEach(() => vi.restoreAllMocks());

function seedActiveChild(harness: TestAppHarness) {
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
    status: "active",
    title: "Worker child",
  });
  seedTurnStarted(harness.deps, {
    environmentId: environment.id,
    threadId: child.id,
    turnId: "child-turn",
  });
  return { child, parent, session };
}

async function postChildCompletion(
  harness: TestAppHarness,
  args: { sessionId: string; threadId: string },
): Promise<void> {
  const response = await harness.app.request("/internal/session/events", {
    method: "POST",
    headers: internalAuthHeaders(harness),
    body: JSON.stringify({
      sessionId: args.sessionId,
      eventGroups: groupHostDaemonEvents([
        {
          threadId: args.threadId,
          event: {
            type: "turn/completed",
            threadId: args.threadId,
            providerThreadId: "provider-child-turn",
            scope: turnScope("child-turn"),
            status: "completed",
          },
        },
      ]),
    }),
  });
  expect(response.status, await response.clone().text()).toBe(200);
}

function expectOneCompletedNotice(
  harness: TestAppHarness,
  args: { child: { id: string }; parent: { id: string } },
): void {
  const notices = listQueuedThreadMessages(harness.db, args.parent.id);
  expect(notices).toHaveLength(1);
  const notice = JSON.parse(notices[0]?.systemNotice ?? "null");
  expect(notice).toMatchObject({
    kind: "child-completed",
    subject: { outcomes: [{ threadId: args.child.id, status: "completed" }] },
  });
  expect(notice.subject.outcomes).toHaveLength(1);
}

describe("child completion notice durability", () => {
  it("commits the parent's notice with the child's completion, before any deferred work runs", async () => {
    await withTestHarness(async (harness) => {
      const { child, parent, session } = seedActiveChild(harness);

      await postChildCompletion(harness, {
        sessionId: session.id,
        threadId: child.id,
      });

      expect(getThread(harness.db, child.id)?.status).toBe("idle");
      expectOneCompletedNotice(harness, { child, parent });

      for (const work of deferred.splice(0)) await work();
      expectOneCompletedNotice(harness, { child, parent });
    });
  });

  it("still completes the child and queues the notice later when writing it with the completion fails", async () => {
    await withTestHarness(async (harness) => {
      const { child, parent, session } = seedActiveChild(harness);
      vi.spyOn(
        childNotifications,
        "writeChildThreadTurnNotificationInTransaction",
      ).mockImplementationOnce(() => {
        throw new Error("notice write failed");
      });

      await postChildCompletion(harness, {
        sessionId: session.id,
        threadId: child.id,
      });

      expect(getThread(harness.db, child.id)?.status).toBe("idle");
      expect(listQueuedThreadMessages(harness.db, parent.id)).toHaveLength(0);
      for (const work of deferred.splice(0)) await work();
      expectOneCompletedNotice(harness, { child, parent });
    });
  });

  it("rolls back a notice write that fails after inserting, and the fallback queues exactly one notice", async () => {
    await withTestHarness(async (harness) => {
      const { child, parent, session } = seedActiveChild(harness);
      const write =
        childNotifications.writeChildThreadTurnNotificationInTransaction;
      let rowsBeforeFailure = 0;
      vi.spyOn(
        childNotifications,
        "writeChildThreadTurnNotificationInTransaction",
      ).mockImplementationOnce((tx, args) => {
        write(tx, args);
        rowsBeforeFailure = listQueuedThreadMessages(tx, parent.id).length;
        throw new Error("notice write failed after insert");
      });

      await postChildCompletion(harness, {
        sessionId: session.id,
        threadId: child.id,
      });

      expect(rowsBeforeFailure).toBe(1);
      expect(getThread(harness.db, child.id)?.status).toBe("idle");
      expect(listQueuedThreadMessages(harness.db, parent.id)).toHaveLength(0);
      for (const work of deferred.splice(0)) await work();
      expectOneCompletedNotice(harness, { child, parent });
    });
  });

  it("completes the child and queues the notice later when the parent's execution options cannot be resolved", async () => {
    await withTestHarness(async (harness) => {
      const { child, parent, session } = seedActiveChild(harness);
      vi.spyOn(threadCommands, "buildExecutionOptions").mockRejectedValueOnce(
        new Error("parent execution unavailable"),
      );

      await postChildCompletion(harness, {
        sessionId: session.id,
        threadId: child.id,
      });

      expect(getThread(harness.db, child.id)?.status).toBe("idle");
      expect(listQueuedThreadMessages(harness.db, parent.id)).toHaveLength(0);
      for (const work of deferred.splice(0)) await work();
      expectOneCompletedNotice(harness, { child, parent });
    });
  });

  it("logs a parent execution failure once when the fallback fails too", async () => {
    const logLines: string[] = [];
    await withTestHarness(
      { logSink: (line) => logLines.push(line) },
      async (harness) => {
        const { child, parent, session } = seedActiveChild(harness);
        vi.spyOn(threadCommands, "buildExecutionOptions")
          .mockRejectedValueOnce(new Error("parent execution unavailable"))
          .mockRejectedValueOnce(new Error("parent execution unavailable"));

        await postChildCompletion(harness, {
          sessionId: session.id,
          threadId: child.id,
        });
        for (const work of deferred.splice(0)) await work();

        expect(getThread(harness.db, child.id)?.status).toBe("idle");
        expect(listQueuedThreadMessages(harness.db, parent.id)).toHaveLength(0);
        expect(
          logLines.filter((line) =>
            /Failed to (queue|resolve|write) parent/.test(line),
          ),
        ).toHaveLength(1);
      },
    );
  });
});
