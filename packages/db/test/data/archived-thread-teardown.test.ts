import { describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { createEnvironment } from "../../src/data/environments.js";
import { upsertHost } from "../../src/data/hosts.js";
import { createProject } from "../../src/data/projects.js";
import {
  createQueuedThreadMessage,
  deleteArchivedThreadQueuedMessages,
  listQueuedThreadMessages,
} from "../../src/data/queued-thread-messages.js";
import { createTerminalSession } from "../../src/data/terminal-sessions.js";
import {
  archiveThread,
  createThread,
  listArchivedThreadsPendingTeardown,
  unarchiveThread,
} from "../../src/data/threads.js";
import { noopNotifier } from "../../src/notifier.js";
import { queuedThreadMessages, threads } from "../../src/schema.js";
import { createMigratedConnection } from "../../src/testing.js";
import type { QueuedMessageWaitingOn, ThreadStatus } from "@bb/domain";
import type { TerminalSessionStatus } from "@bb/domain";

import { getOwnerUserId } from "../../src/data/users.js";
function setup(status: ThreadStatus) {
  const db = createMigratedConnection();
  const host = upsertHost(db, noopNotifier, { name: "test-host" });
  const { project } = createProject(db, noopNotifier, {
    name: "test-project",
    source: { type: "local_path", hostId: host.id, path: "/tmp/test" },
  });
  const environment = createEnvironment(db, noopNotifier, {
    projectId: project.id,
    hostId: host.id,
    path: "/tmp/environment",
    providerOwnsPath: false,
    status: "ready",
    environmentProvider: null,
  });
  const thread = createThread(db, noopNotifier, {
    createdByUserId: getOwnerUserId(db),
    projectId: project.id,
    providerId: "codex",
    environmentId: environment.id,
    status,
  });
  return { db, environment, host, thread };
}

function queue(
  db: ReturnType<typeof createMigratedConnection>,
  threadId: string,
  waitingOn: QueuedMessageWaitingOn | null = null,
) {
  return createQueuedThreadMessage(db, noopNotifier, {
    content: [{ type: "text", text: "queued", mentions: [] }],
    model: "gpt-5.4",
    payload: { kind: "inline" },
    permissionMode: "auto",
    reasoningLevel: "medium",
    sendAt: null,
    serviceTier: "default",
    senderUserId: null,
    systemNotice: null,
    threadId,
    waitingOn,
  });
}

function setArchivedAt(
  db: ReturnType<typeof createMigratedConnection>,
  threadId: string,
  archivedAt: number,
) {
  db.update(threads).set({ archivedAt }).where(eq(threads.id, threadId)).run();
}

function seedTerminal(
  db: ReturnType<typeof createMigratedConnection>,
  args: {
    environmentId: string;
    hostId: string;
    status: TerminalSessionStatus;
    threadId: string;
  },
) {
  return createTerminalSession(db, {
    cols: 80,
    daemonSessionId: null,
    environmentId: args.environmentId,
    hostId: args.hostId,
    initialCwd: "/tmp/environment",
    rows: 24,
    status: args.status,
    threadId: args.threadId,
    title: "dev server",
  });
}

describe("listArchivedThreadsPendingTeardown", () => {
  it("returns an archived thread whose status still holds host work", () => {
    const { db, environment, host, thread } = setup("active");

    expect(listArchivedThreadsPendingTeardown(db)).toEqual([]);

    archiveThread(db, noopNotifier, thread.id);

    expect(listArchivedThreadsPendingTeardown(db)).toMatchObject([
      { id: thread.id, status: "active" },
    ]);
    for (const status of ["starting", "running", "disconnected"] as const) {
      seedTerminal(db, {
        environmentId: environment.id,
        hostId: host.id,
        status,
        threadId: thread.id,
      });
    }
    expect(listArchivedThreadsPendingTeardown(db)).toMatchObject([
      { id: thread.id, status: "active" },
    ]);
    db.update(threads).set({ deletedAt: 1 }).where(eq(threads.id, thread.id)).run();
    expect(listArchivedThreadsPendingTeardown(db)).toEqual([]);
  });

  it.each(["starting", "running", "disconnected"] as const)("returns an archived idle thread only while a terminal session is %s", (status) => {
    const { db, environment, host, thread } = setup("active");
    const terminal = seedTerminal(db, {
      environmentId: environment.id,
      hostId: host.id,
      status,
      threadId: thread.id,
    });
    archiveThread(db, noopNotifier, thread.id);
    db.update(threads)
      .set({ status: "idle" })
      .where(eq(threads.id, thread.id))
      .run();

    expect(listArchivedThreadsPendingTeardown(db)).toMatchObject([
      { id: thread.id, status: "idle" },
    ]);

    db.update(threads).set({ status: "idle" }).run();
    seedTerminal(db, {
      environmentId: environment.id,
      hostId: host.id,
      status: "exited",
      threadId: thread.id,
    });
    expect(listArchivedThreadsPendingTeardown(db)).toMatchObject([
      { id: thread.id },
    ]);

    db.update(threads).set({ archivedAt: null }).run();
    expect(listArchivedThreadsPendingTeardown(db)).toEqual([]);

    archiveThread(db, noopNotifier, thread.id);
    expect(listArchivedThreadsPendingTeardown(db)).toMatchObject([
      { id: terminal.threadId },
    ]);
  });

  it("skips an archived idle thread with no open terminal session", () => {
    const { db, environment, host, thread } = setup("active");
    seedTerminal(db, {
      environmentId: environment.id,
      hostId: host.id,
      status: "exited",
      threadId: thread.id,
    });
    archiveThread(db, noopNotifier, thread.id);
    db.update(threads)
      .set({ status: "idle" })
      .where(eq(threads.id, thread.id))
      .run();

    expect(listArchivedThreadsPendingTeardown(db)).toEqual([]);
  });

  it("returns an archived idle thread while it still has queued messages", () => {
    const { db, thread } = setup("idle");
    queue(db, thread.id);
    archiveThread(db, noopNotifier, thread.id);

    expect(listArchivedThreadsPendingTeardown(db)).toMatchObject([
      { id: thread.id, status: "idle" },
    ]);

    expect(
      deleteArchivedThreadQueuedMessages(db, noopNotifier, {
        archivedAtOrBefore: Date.now(),
        threadId: thread.id,
      }),
    ).toBe(1);
    expect(listQueuedThreadMessages(db, thread.id)).toEqual([]);
    expect(listArchivedThreadsPendingTeardown(db)).toEqual([]);
  });

  it("keeps drafts when it deletes an archived thread's queue", () => {
    const { db, thread } = setup("idle");
    const draft = queue(db, thread.id, {
      kind: "plugin",
      pluginId: "drafts",
      reason: "Draft",
    });
    queue(db, thread.id, {
      kind: "plugin",
      pluginId: "concurrency-limit",
      reason: "2 of 2 running",
    });
    archiveThread(db, noopNotifier, thread.id);

    expect(
      deleteArchivedThreadQueuedMessages(db, noopNotifier, {
        archivedAtOrBefore: Date.now(),
        threadId: thread.id,
      }),
    ).toBe(1);
    expect(listQueuedThreadMessages(db, thread.id).map((row) => row.id)).toEqual(
      [draft.id],
    );
    expect(listArchivedThreadsPendingTeardown(db)).toEqual([]);
  });

  it("clears a kept draft's group edge to a deleted row", () => {
    const { db, thread } = setup("idle");
    const draft = queue(db, thread.id, {
      kind: "plugin",
      pluginId: "drafts",
      reason: "Draft",
    });
    queue(db, thread.id);
    db.update(queuedThreadMessages)
      .set({ groupWithNext: true })
      .where(eq(queuedThreadMessages.id, draft.id))
      .run();
    archiveThread(db, noopNotifier, thread.id);

    expect(
      deleteArchivedThreadQueuedMessages(db, noopNotifier, {
        archivedAtOrBefore: Date.now(),
        threadId: thread.id,
      }),
    ).toBe(1);
    expect(
      listQueuedThreadMessages(db, thread.id).map((row) => ({
        groupWithNext: row.groupWithNext,
        id: row.id,
      })),
    ).toEqual([{ groupWithNext: false, id: draft.id }]);
  });

  it("deletes nothing from a thread unarchived, re-archived inside the grace, or deleted since it was listed", () => {
    const { db, thread } = setup("idle");
    archiveThread(db, noopNotifier, thread.id);
    setArchivedAt(db, thread.id, 1_000);
    unarchiveThread(db, noopNotifier, thread.id);
    const queuedAfterUnarchive = queue(db, thread.id);

    expect(
      deleteArchivedThreadQueuedMessages(db, noopNotifier, {
        archivedAtOrBefore: 1_000,
        threadId: thread.id,
      }),
    ).toBe(0);

    archiveThread(db, noopNotifier, thread.id);
    setArchivedAt(db, thread.id, 2_000);
    expect(
      deleteArchivedThreadQueuedMessages(db, noopNotifier, {
        archivedAtOrBefore: 1_999,
        threadId: thread.id,
      }),
    ).toBe(0);

    db.update(threads)
      .set({ deletedAt: 3_000 })
      .where(eq(threads.id, thread.id))
      .run();
    expect(
      deleteArchivedThreadQueuedMessages(db, noopNotifier, {
        archivedAtOrBefore: 2_000,
        threadId: thread.id,
      }),
    ).toBe(0);
    expect(listQueuedThreadMessages(db, thread.id).map((row) => row.id)).toEqual(
      [queuedAfterUnarchive.id],
    );
  });
});
