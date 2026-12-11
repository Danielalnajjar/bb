import {
  createQueuedThreadMessage,
  createTerminalSession,
  getQueuedThreadMessage,
  getTerminalSession,
  getThread,
  listQueuedThreadMessages,
  threads,
} from "@bb/db";
import type { QueuedMessageWaitingOn } from "@bb/domain";
import { eq } from "drizzle-orm";
import { describe, expect, it, vi } from "vitest";
import { ARCHIVE_UNDO_GRACE_MS } from "../../src/constants.js";
import { runThreadLifecycleSweep } from "../../src/services/system/periodic-sweeps.js";
import { runQueuedMessageDispatch } from "../../src/services/threads/queued-message-dispatch.js";
import {
  listQueuedThreadCommands,
  waitForQueuedCommand,
} from "../helpers/commands.js";
import { expireArchiveUndoGrace, seedThreadFixture } from "../helpers/seed.js";
import { withTestHarness, type TestAppHarness } from "../helpers/test-app.js";

function seedArchivableActiveThread(harness: TestAppHarness) {
  return seedThreadFixture(harness, {
    environment: { path: "/tmp/archive-undo-grace", status: "ready" },
    thread: { status: "active" },
  });
}

function seedRunningTerminal(
  harness: TestAppHarness,
  args: { environmentId: string; hostId: string; threadId: string },
) {
  return createTerminalSession(harness.deps.db, {
    cols: 80,
    daemonSessionId: null,
    environmentId: args.environmentId,
    hostId: args.hostId,
    initialCwd: "/tmp/archive-undo-grace",
    rows: 24,
    status: "running",
    threadId: args.threadId,
    title: "dev server",
  });
}

function queueMessage(
  harness: TestAppHarness,
  threadId: string,
  waitingOn: QueuedMessageWaitingOn,
) {
  return createQueuedThreadMessage(harness.db, harness.hub, {
    content: [{ type: "text", text: "queued before archive", mentions: [] }],
    model: "gpt-5.4",
    payload: { kind: "inline" },
    permissionMode: "auto",
    reasoningLevel: "medium",
    sendAt: null,
    senderUserId: null,
    serviceTier: "default",
    systemNotice: null,
    threadId,
    waitingOn,
  });
}

const CONCURRENCY_WAIT: QueuedMessageWaitingOn = {
  kind: "plugin",
  pluginId: "concurrency-limit",
  reason: "2 of 2 running",
};

function seedIdleQueueThread(harness: TestAppHarness) {
  return seedThreadFixture(harness, {
    environment: { path: "/tmp/archive-undo-grace-queue", status: "ready" },
    thread: { status: "idle" },
  });
}

async function archiveThread(
  harness: TestAppHarness,
  threadId: string,
): Promise<void> {
  const response = await harness.app.request(
    `/api/v1/threads/${threadId}/archive-all`,
    { method: "POST" },
  );
  expect(response.status).toBe(200);
}

describe("archive undo grace", () => {
  it("leaves a running turn alone while the archive undo grace has not elapsed", async () => {
    await withTestHarness(async (harness) => {
      const { thread } = seedArchivableActiveThread(harness);

      await archiveThread(harness, thread.id);

      expect(getThread(harness.db, thread.id)).toMatchObject({
        archivedAt: expect.any(Number),
        status: "active",
      });
      expect(
        listQueuedThreadCommands(harness, "thread.stop", thread.id),
      ).toEqual([]);

      await runThreadLifecycleSweep(harness.deps);

      expect(getThread(harness.db, thread.id)?.status).toBe("active");
      expect(
        listQueuedThreadCommands(harness, "thread.stop", thread.id),
      ).toEqual([]);
    });
  });

  it("stops a thread still running once its archive undo grace elapses", async () => {
    await withTestHarness(async (harness) => {
      const { environment, thread } = seedArchivableActiveThread(harness);

      await archiveThread(harness, thread.id);
      expireArchiveUndoGrace(harness.deps, thread.id);
      await runThreadLifecycleSweep(harness.deps);

      const stopCommand = await waitForQueuedCommand(
        harness,
        ({ command }) =>
          command.type === "thread.stop" && command.threadId === thread.id,
      );
      expect(stopCommand.command).toMatchObject({
        type: "thread.stop",
        environmentId: environment.id,
        threadId: thread.id,
      });
      expect(getThread(harness.db, thread.id)?.status).toBe("stopping");
    });
  });

  it("never stops a thread unarchived inside the grace", async () => {
    await withTestHarness(async (harness) => {
      const { thread } = seedArchivableActiveThread(harness);

      await archiveThread(harness, thread.id);
      const unarchiveResponse = await harness.app.request(
        `/api/v1/threads/${thread.id}/unarchive`,
        { method: "POST" },
      );
      expect(unarchiveResponse.status).toBe(200);
      await runThreadLifecycleSweep(harness.deps);

      expect(getThread(harness.db, thread.id)).toMatchObject({
        archivedAt: null,
        status: "active",
      });
      expect(
        listQueuedThreadCommands(harness, "thread.stop", thread.id),
      ).toEqual([]);
    });
  });

  it("stops an archived thread that is not running without waiting for the grace", async () => {
    await withTestHarness(async (harness) => {
      const { thread } = seedThreadFixture(harness, {
        environment: {
          path: "/tmp/archive-undo-grace-starting",
          status: "ready",
        },
        thread: { status: "starting" },
      });

      await archiveThread(harness, thread.id);

      expect(getThread(harness.db, thread.id)).toMatchObject({
        archivedAt: expect.any(Number),
        status: "idle",
      });
    });
  });

  it("keeps the terminals of a running thread open for the grace, then closes them", async () => {
    await withTestHarness(async (harness) => {
      const { environment, host, thread } = seedArchivableActiveThread(harness);
      const terminal = seedRunningTerminal(harness, {
        environmentId: environment.id,
        hostId: host.id,
        threadId: thread.id,
      });

      await archiveThread(harness, thread.id);
      await runThreadLifecycleSweep(harness.deps);

      expect(
        getTerminalSession(harness.db, {
          kind: "terminal",
          terminalId: terminal.id,
        }),
      ).toMatchObject({
        closeReason: null,
        status: "running",
      });

      expireArchiveUndoGrace(harness.deps, thread.id);
      await runThreadLifecycleSweep(harness.deps);

      expect(
        getTerminalSession(harness.db, {
          kind: "terminal",
          terminalId: terminal.id,
        }),
      ).toMatchObject({
        closeReason: "thread-archived",
        status: "exited",
      });
    });
  });

  it("keeps the terminals of an archived thread for the grace after its turn ends", async () => {
    await withTestHarness(async (harness) => {
      const { environment, host, thread } = seedArchivableActiveThread(harness);
      const terminal = seedRunningTerminal(harness, {
        environmentId: environment.id,
        hostId: host.id,
        threadId: thread.id,
      });

      await archiveThread(harness, thread.id);
      harness.deps.db
        .update(threads)
        .set({ status: "idle" })
        .where(eq(threads.id, thread.id))
        .run();
      await runThreadLifecycleSweep(harness.deps);

      expect(
        getTerminalSession(harness.db, {
          kind: "terminal",
          terminalId: terminal.id,
        }),
      ).toMatchObject({ closeReason: null, status: "running" });

      expireArchiveUndoGrace(harness.deps, thread.id);
      await runThreadLifecycleSweep(harness.deps);

      expect(
        getTerminalSession(harness.db, {
          kind: "terminal",
          terminalId: terminal.id,
        }),
      ).toMatchObject({ closeReason: "thread-archived", status: "exited" });
    });
  });

  it("keeps queued messages for the undo grace without fail-marking them, then deletes them on teardown", async () => {
    await withTestHarness(async (harness) => {
      const { thread } = seedIdleQueueThread(harness);
      const queued = queueMessage(harness, thread.id, CONCURRENCY_WAIT);

      await archiveThread(harness, thread.id);
      await runQueuedMessageDispatch(harness.deps, { kind: "plugin-recheck" });
      await runThreadLifecycleSweep(harness.deps);

      expect(getQueuedThreadMessage(harness.db, queued.id)).toMatchObject({
        failureReason: null,
        id: queued.id,
        state: "waiting",
      });

      expireArchiveUndoGrace(harness.deps, thread.id);
      await runThreadLifecycleSweep(harness.deps);

      expect(listQueuedThreadMessages(harness.db, thread.id)).toEqual([]);
    });
  });

  it("keeps the queue of a thread unarchived inside the grace once the grace has passed", async () => {
    await withTestHarness(async (harness) => {
      const { thread } = seedIdleQueueThread(harness);
      const queued = queueMessage(harness, thread.id, CONCURRENCY_WAIT);

      await archiveThread(harness, thread.id);
      const unarchiveResponse = await harness.app.request(
        `/api/v1/threads/${thread.id}/unarchive`,
        { method: "POST" },
      );
      expect(unarchiveResponse.status).toBe(200);
      const afterGrace = Date.now() + ARCHIVE_UNDO_GRACE_MS + 1;
      const now = vi.spyOn(Date, "now").mockReturnValue(afterGrace);
      try {
        await runThreadLifecycleSweep(harness.deps);
      } finally {
        now.mockRestore();
      }

      expect(
        listQueuedThreadMessages(harness.db, thread.id).map((row) => row.id),
      ).toEqual([queued.id]);
    });
  });

  it("keeps drafts when the teardown sweep deletes an archived thread's queue", async () => {
    await withTestHarness(async (harness) => {
      const { thread } = seedIdleQueueThread(harness);
      const draft = queueMessage(harness, thread.id, {
        kind: "plugin",
        pluginId: "drafts",
        reason: "Draft",
      });
      queueMessage(harness, thread.id, CONCURRENCY_WAIT);

      await archiveThread(harness, thread.id);
      expireArchiveUndoGrace(harness.deps, thread.id);
      await runThreadLifecycleSweep(harness.deps);

      expect(
        listQueuedThreadMessages(harness.db, thread.id).map((row) => row.id),
      ).toEqual([draft.id]);
    });
  });
});
