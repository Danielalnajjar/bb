import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import {
  bumpThreadEventRewriteGeneration,
  createConnection,
  createDbReadPool,
  getThread,
  readThreadEventRewriteGenerations,
  threadConversationOutlines,
  threads,
  type DbReadPool,
  type DbReadWorkerExit,
} from "@bb/db";
import { defaultFeatureFlags, type Thread } from "@bb/domain";
import { ApiError } from "../../../src/errors.js";
import { createThreadReadPool } from "../../../src/thread-read-pool.js";
import { resolveThreadHeadStateOptions } from "../../../src/services/threads/thread-head-state.js";
import { runThreadRead } from "../../../src/services/threads/thread-reads.js";
import {
  createThreadReadHandlers,
  THREAD_LIST_READ_TASK,
  THREAD_SEARCH_READ_TASK,
  type ThreadConversationOutlineReadTask,
  type ThreadConversationRowsContext,
  type ThreadListReadTask,
  type ThreadMessageReadTask,
  type ThreadSearchReadTask,
} from "../../../src/services/threads/thread-read-tasks.js";
import { readThreadListDisplayState } from "../../../src/services/threads/thread-runtime-display.js";
import {
  createThreadTimelineWindowState,
  type ThreadTimelinePushResult,
  type ThreadTimelinePushTask,
  type ThreadTimelineReadTask,
  type ThreadTimelineWindowContext,
  type ThreadTimelineWindowRequest,
} from "../../../src/services/threads/thread-timeline-window-state.js";
import type { ThreadTimelineBuildProfile } from "../../../src/services/threads/timeline.js";
import { createThreadTimelineWindows } from "../../../src/services/threads/thread-timeline-windows.js";
import { NotificationHub } from "../../../src/ws/hub.js";
import { createMockHubSocket } from "../../helpers/mock-hub-socket.js";
import {
  createTestAppHarness,
  type TestAppHarness,
} from "../../helpers/test-app.js";
import {
  appendRows,
  withAsyncTestThread,
  type RowSpec,
  type TestThread,
} from "../../helpers/timeline-cache-fixture.js";

const request: ThreadTimelineWindowRequest = {
  deferContent: true,
  includeNestedRows: false,
  page: { kind: "latest", segmentLimit: 20 },
};

const profileWorkerUrl = new URL(
  "../../fixtures/thread-read-profile-worker.ts",
  import.meta.url,
);

let harness: TestAppHarness;
const logLines: string[] = [];

beforeAll(async () => {
  harness = await createTestAppHarness({
    logSink: (line) => logLines.push(line),
  });
});

afterEach(() => {
  const workerExits = logLines.filter((line) =>
    /DB read worker (stopped|could not start)/.test(line),
  );
  logLines.splice(0);
  expect(workerExits).toEqual([]);
});

afterAll(async () => {
  await harness.cleanup();
});

async function waitUntil(done: () => boolean): Promise<void> {
  const deadline = performance.now() + 30_000;
  while (!done()) {
    if (performance.now() > deadline) {
      throw new Error("timed out");
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

function seedConversation(testThread: TestThread): void {
  appendRows(testThread, [
    { type: "turn/started", turnId: "turn-1" },
    {
      type: "item/completed",
      turnId: "turn-1",
      itemId: "message-1",
      itemKind: "agentMessage",
      data: { item: { type: "agentMessage", id: "message-1", text: "Hello" } },
    },
    {
      type: "turn/completed",
      turnId: "turn-1",
      data: { status: "completed" },
    },
  ]);
}

function pools(testThread: TestThread): {
  inline: DbReadPool;
  worker: DbReadPool;
} {
  return {
    inline: createThreadReadPool({
      databasePath: ":memory:",
      db: testThread.db,
      logger: harness.deps.logger,
      size: 0,
    }),
    worker: createThreadReadPool({
      databasePath: testThread.databasePath,
      db: testThread.db,
      logger: harness.deps.logger,
      size: 1,
    }),
  };
}

function messageDelta(delta: string): RowSpec {
  return {
    type: "item/agentMessage/delta",
    turnId: "turn-1",
    itemId: "message-1",
    data: { itemId: "message-1", delta },
  };
}

function rowsContext(thread: Thread): ThreadConversationRowsContext {
  return {
    defaultCompletedTurnDisplay: "collapse",
    generations: readThreadEventRewriteGenerations(thread.id),
    providerDisplayName: undefined,
  };
}

function storedOutlineCount(testThread: TestThread): number {
  return testThread.db
    .select()
    .from(threadConversationOutlines)
    .where(eq(threadConversationOutlines.threadId, testThread.thread.id))
    .all().length;
}

function pushContext(thread: Thread): ThreadTimelineWindowContext {
  return {
    defaultCompletedTurnDisplay: "collapse",
    eventBudget: defaultFeatureFlags.timelineWindowEventBudget,
    generations: readThreadEventRewriteGenerations(thread.id),
    headState: resolveThreadHeadStateOptions(harness.deps, thread.providerId),
    providerDisplayName: undefined,
    subscriberTags: [],
  };
}

/** A one-worker pool whose worker also returns timeline build profiles. */
function profileWorker(testThread: TestThread): DbReadPool {
  return createDbReadPool({
    createHandlers: createThreadReadHandlers,
    databasePath: testThread.databasePath,
    db: testThread.db,
    execArgv: ["--conditions=source"],
    size: 1,
    workerUrl: profileWorkerUrl,
  });
}

function profileReader(
  testThread: TestThread,
  worker: DbReadPool,
): () => Promise<ThreadTimelineBuildProfile> {
  return async () => {
    const thread = getThread(testThread.db, testThread.thread.id)!;
    const task: ThreadTimelineReadTask = {
      afterTag: undefined,
      context: pushContext(thread),
      request,
      threadId: thread.id,
    };
    const built: ThreadTimelineBuildProfile = JSON.parse(
      await worker.run("test.timeline-profile", task, {
        affinityKey: thread.id,
      }),
    );
    return built;
  };
}

describe("thread read worker pool", () => {
  it(
    "serves timeline reads and pushes from a worker byte-for-byte like inline",
    { timeout: 60_000 },
    async () => {
      await withAsyncTestThread(async (testThread) => {
        seedConversation(testThread);
        const { inline, worker } = pools(testThread);
        try {
          const thread = getThread(testThread.db, testThread.thread.id)!;
          const push: ThreadTimelinePushTask = {
            context: pushContext(thread),
            targets: [
              {
                baselines: [{ kind: "legacy" }],
                legacyPushed: false,
                segmentLimit: 20,
                target: {
                  deferContent: true,
                  kind: "thread-timeline",
                  segmentLimit: 20,
                  threadId: thread.id,
                },
                watchId: "watch-1",
              },
            ],
            threadId: thread.id,
          };
          const pushed = async (readPool: DbReadPool) => {
            const result: ThreadTimelinePushResult = JSON.parse(
              await readPool.run("timeline.push", push, {
                affinityKey: thread.id,
              }),
            );
            return result;
          };
          const workerPush = await pushed(worker);
          expect(workerPush).toEqual(await pushed(inline));
          const [group] = workerPush.targets[0]?.groups ?? [];
          expect(group?.subscriberIndexes).toEqual([0]);
          expect(group?.withDelta).toBe(false);
          expect(JSON.parse(group?.payload ?? "null")).toMatchObject({
            type: "thread-timeline",
            target: push.targets[0]?.target,
            afterSequence: null,
            timeline: { maxSeq: 3, tag: group?.tag },
          });

          appendRows(testThread, [{ type: "turn/started", turnId: "turn-2" }]);
          const [delta] = (await pushed(worker)).targets[0]?.groups ?? [];
          expect(delta?.withDelta).toBe(true);
          expect(delta?.maxSeq).toBe(4);
          expect(JSON.parse(delta?.payload ?? "null")).toMatchObject({
            timeline: { delta: { afterTag: group?.tag }, maxSeq: 4 },
          });

          const read = (readPool: DbReadPool) =>
            createThreadTimelineWindows({
              ...harness.deps,
              db: testThread.db,
              readPool,
            }).read(getThread(testThread.db, thread.id)!, request, undefined);
          const fromWorker = await read(worker);
          expect(fromWorker).toBe(await read(inline));
          expect(JSON.parse(fromWorker)).toMatchObject({
            maxSeq: 4,
            rows: expect.arrayContaining([
              expect.objectContaining({ kind: "conversation" }),
            ]),
          });
        } finally {
          await Promise.all([inline.close(), worker.close()]);
        }
      });
    },
  );

  it(
    "maps a worker's 404 back to the same API error",
    { timeout: 60_000 },
    async () => {
      await withAsyncTestThread(async (testThread) => {
        seedConversation(testThread);
        const { worker } = pools(testThread);
        try {
          const thread = getThread(testThread.db, testThread.thread.id)!;
          const task: ThreadMessageReadTask = {
            after: 0,
            before: 0,
            context: rowsContext(thread),
            seq: 99,
            threadId: thread.id,
          };
          const error = await runThreadRead(
            { readPool: worker },
            "message.read",
            task,
            { affinityKey: thread.id },
          ).catch((caught: unknown) => caught);
          expect(error).toBeInstanceOf(ApiError);
          expect(error).toMatchObject({
            status: 404,
            body: { code: "message_not_found" },
          });
        } finally {
          await worker.close();
        }
      });
    },
  );

  it(
    "resumes the projection fold across writer commits",
    { timeout: 60_000 },
    async () => {
      await withAsyncTestThread(async (testThread) => {
        appendRows(testThread, [
          { type: "turn/started", turnId: "turn-1" },
          {
            type: "item/started",
            turnId: "turn-1",
            itemId: "message-1",
            itemKind: "agentMessage",
            data: {
              item: { type: "agentMessage", id: "message-1", text: "" },
            },
          },
          ...["One", " two", " three"].map((delta) => messageDelta(delta)),
        ]);
        const worker = profileWorker(testThread);
        try {
          const profile = profileReader(testThread, worker);
          const initial = await profile();
          expect(initial.foldedEventCount).toBe(5);
          appendRows(testThread, [
            messageDelta(" four"),
            messageDelta(" five"),
          ]);
          // A rewrite on another thread leaves this thread's caches alone.
          bumpThreadEventRewriteGeneration(testThread.db, "thread-elsewhere");
          expect((await profile()).foldedEventCount).toBe(2);
        } finally {
          await worker.close();
        }
      });
    },
  );

  it(
    "rebuilds in full when a rewrite lands after the task was queued",
    { timeout: 60_000 },
    async () => {
      await withAsyncTestThread(async (testThread) => {
        appendRows(testThread, [
          { type: "turn/started", turnId: "turn-1" },
          {
            type: "item/started",
            turnId: "turn-1",
            itemId: "message-1",
            itemKind: "agentMessage",
            data: {
              item: { type: "agentMessage", id: "message-1", text: "" },
            },
          },
          ...["One", " two", " three"].map((delta) => messageDelta(delta)),
        ]);
        const worker = profileWorker(testThread);
        try {
          const profile = profileReader(testThread, worker);
          expect((await profile()).foldedEventCount).toBe(5);
          appendRows(testThread, [messageDelta(" four")]);
          const busy = worker.run(
            "test.sleep",
            { ms: 500 },
            { affinityKey: testThread.thread.id },
          );
          const queued = profile();
          bumpThreadEventRewriteGeneration(testThread.db, testThread.thread.id);
          await busy;
          expect((await queued).foldedEventCount).toBe(6);
        } finally {
          await worker.close();
        }
      });
    },
  );

  it(
    "serves list, search and outline reads from a read-only worker and stores the outline on the writer",
    { timeout: 60_000 },
    async () => {
      await withAsyncTestThread(async (testThread) => {
        seedConversation(testThread);
        testThread.db
          .update(threads)
          .set({ status: "idle" })
          .where(eq(threads.id, testThread.thread.id))
          .run();
        const { worker } = pools(testThread);
        try {
          const thread = getThread(testThread.db, testThread.thread.id)!;
          const display = readThreadListDisplayState(harness.deps);
          const list: ThreadListReadTask = {
            display,
            options: { includeHidden: true },
          };
          const listed: Array<{ id: string }> = JSON.parse(
            await worker.run(THREAD_LIST_READ_TASK, list, {
              affinityKey: "threads",
            }),
          );
          expect(listed.map(({ id }) => id)).toContain(thread.id);
          const search: ThreadSearchReadTask = {
            display,
            limitPerGroup: 5,
            query: "hello",
          };
          expect(
            JSON.parse(
              await worker.run(THREAD_SEARCH_READ_TASK, search, {
                affinityKey: "threads",
              }),
            ),
          ).toMatchObject({ active: expect.any(Object) });
          const outline: ThreadConversationOutlineReadTask = {
            context: rowsContext(thread),
            role: undefined,
            threadId: thread.id,
          };
          expect(
            JSON.parse(
              await worker.run("conversation-outline.read", outline, {
                affinityKey: thread.id,
              }),
            ),
          ).toMatchObject({ maxSeq: 3 });
          expect(storedOutlineCount(testThread)).toBe(1);
        } finally {
          await worker.close();
        }
      });
    },
  );

  it(
    "drops an outline built across a rewrite instead of storing it",
    { timeout: 60_000 },
    async () => {
      await withAsyncTestThread(async (testThread) => {
        seedConversation(testThread);
        testThread.db
          .update(threads)
          .set({ status: "idle" })
          .where(eq(threads.id, testThread.thread.id))
          .run();
        const { worker } = pools(testThread);
        try {
          const thread = getThread(testThread.db, testThread.thread.id)!;
          const outline: ThreadConversationOutlineReadTask = {
            context: rowsContext(thread),
            role: undefined,
            threadId: thread.id,
          };
          const read = worker.run("conversation-outline.read", outline, {
            affinityKey: thread.id,
          });
          bumpThreadEventRewriteGeneration(testThread.db, thread.id);
          await read;
          expect(storedOutlineCount(testThread)).toBe(0);
        } finally {
          await worker.close();
        }
      });
    },
  );

  it(
    "drops an outline when another process wrote after the task was dispatched",
    { timeout: 60_000 },
    async () => {
      await withAsyncTestThread(async (testThread) => {
        seedConversation(testThread);
        testThread.db
          .update(threads)
          .set({ status: "idle" })
          .where(eq(threads.id, testThread.thread.id))
          .run();
        const { worker } = pools(testThread);
        const otherProcess = createConnection(testThread.databasePath);
        try {
          const thread = getThread(testThread.db, testThread.thread.id)!;
          const outline: ThreadConversationOutlineReadTask = {
            context: rowsContext(thread),
            role: undefined,
            threadId: thread.id,
          };
          await worker.run(
            "timeline.forget-thread",
            { threadId: "thread-elsewhere" },
            { affinityKey: thread.id },
          );
          const read = worker.run("conversation-outline.read", outline, {
            affinityKey: thread.id,
          });
          otherProcess
            .update(threads)
            .set({ title: "Renamed elsewhere" })
            .where(eq(threads.id, thread.id))
            .run();
          expect(JSON.parse(await read)).toMatchObject({ maxSeq: 3 });
          expect(storedOutlineCount(testThread)).toBe(0);
          await worker.run("conversation-outline.read", outline, {
            affinityKey: thread.id,
          });
          expect(storedOutlineCount(testThread)).toBe(1);
        } finally {
          otherProcess.$client.close();
          await worker.close();
        }
      });
    },
  );

  it(
    "pushes a full window to a legacy subscriber whose push baseline was lost, not a delta from a window served over HTTP",
    { timeout: 60_000 },
    async () => {
      await withAsyncTestThread(async (testThread) => {
        seedConversation(testThread);
        const thread = getThread(testThread.db, testThread.thread.id)!;
        const state = () =>
          createThreadTimelineWindowState({
            cacheDivisor: 1,
            logger: harness.deps.logger,
          });
        const readLatest = (windows: ReturnType<typeof state>) =>
          windows.readWindow(testThread.db, {
            afterTag: undefined,
            context: pushContext(thread),
            request,
            threadId: thread.id,
          });
        const push = (
          windows: ReturnType<typeof state>,
          legacyPushed: boolean,
        ): ThreadTimelinePushResult =>
          windows.push(testThread.db, {
            context: pushContext(thread),
            targets: [
              {
                baselines: [{ kind: "legacy" }],
                legacyPushed,
                segmentLimit: 20,
                target: {
                  deferContent: true,
                  kind: "thread-timeline",
                  segmentLimit: 20,
                  threadId: thread.id,
                },
                watchId: "watch-1",
              },
            ],
            threadId: thread.id,
          });
        const first = state();
        readLatest(first);
        expect(push(first, false).targets[0]?.groups).toEqual([]);
        const replaced = state();
        readLatest(replaced);
        const groups = push(replaced, true).targets[0]?.groups ?? [];
        expect(groups).toHaveLength(1);
        expect(groups[0]).toMatchObject({
          subscriberIndexes: [0],
          withDelta: false,
        });
      });
    },
  );

  it(
    "delivers a push its worker lost once a new worker starts",
    { timeout: 60_000 },
    async () => {
      await withAsyncTestThread(async (testThread) => {
        seedConversation(testThread);
        const exits: DbReadWorkerExit[] = [];
        const worker = createDbReadPool({
          createHandlers: createThreadReadHandlers,
          databasePath: testThread.databasePath,
          db: testThread.db,
          execArgv: ["--conditions=source"],
          onWorkerExit: (_error, exit) => exits.push(exit),
          size: 1,
          taskDeadlineMs: 6_000,
          workerUrl: profileWorkerUrl,
        });
        const hub = new NotificationHub();
        createThreadTimelineWindows({
          ...harness.deps,
          db: testThread.db,
          hub,
          readPool: worker,
        });
        const socket = createMockHubSocket();
        const threadId = testThread.thread.id;
        const pushedMaxSeqs = () =>
          socket.messages.flatMap((message) => {
            const parsed: { timeline?: { maxSeq?: number }; type?: string } =
              JSON.parse(message);
            return parsed.type === "thread-timeline"
              ? [parsed.timeline?.maxSeq]
              : [];
          });
        try {
          hub.subscribe(socket, {
            deferContent: true,
            kind: "thread-timeline",
            segmentLimit: 20,
            threadId,
          });
          await worker.run("test.sleep", { ms: 0 }, { affinityKey: threadId });
          const stuck = worker
            .run("test.sleep", { ms: 9_000 }, { affinityKey: threadId })
            .catch((error: unknown) => error);
          appendRows(testThread, [{ type: "turn/started", turnId: "turn-2" }]);
          hub.notifyThread(threadId, ["events-appended"]);
          expect(await stuck).toMatchObject({ reason: "deadline" });
          expect(pushedMaxSeqs()).toEqual([]);
          await waitUntil(() => pushedMaxSeqs().includes(4));
          expect(exits).toEqual([{ retryInMs: 1_000, started: true }]);
        } finally {
          await worker.close();
        }
      });
    },
  );
});
