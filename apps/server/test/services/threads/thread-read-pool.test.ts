import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  createDbReadPool,
  getThread,
  readThreadEventRewriteGenerations,
  type DbReadPool,
} from "@bb/db";
import { defaultFeatureFlags, type Thread } from "@bb/domain";
import { ApiError } from "../../../src/errors.js";
import { createThreadReadPool } from "../../../src/thread-read-pool.js";
import { resolveThreadHeadStateOptions } from "../../../src/services/threads/thread-head-state.js";
import { runThreadRead } from "../../../src/services/threads/thread-reads.js";
import {
  createThreadReadHandlers,
  type ThreadConversationRowsContext,
  type ThreadMessageReadTask,
} from "../../../src/services/threads/thread-read-tasks.js";
import type {
  ThreadTimelinePushResult,
  ThreadTimelinePushTask,
  ThreadTimelineReadTask,
  ThreadTimelineWindowContext,
  ThreadTimelineWindowRequest,
} from "../../../src/services/threads/thread-timeline-window-state.js";
import type { ThreadTimelineBuildProfile } from "../../../src/services/threads/timeline.js";
import { createThreadTimelineWindows } from "../../../src/services/threads/thread-timeline-windows.js";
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

let harness: TestAppHarness;

beforeAll(async () => {
  harness = await createTestAppHarness();
});

afterAll(async () => {
  await harness.cleanup();
});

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
    completedTurnDisplay: "collapse",
    generations: readThreadEventRewriteGenerations(thread.id),
    includeClearedContextHistory: false,
    providerDisplayName: undefined,
  };
}

function pushContext(thread: Thread): ThreadTimelineWindowContext {
  return {
    completedTurnDisplay: "collapse",
    eventBudget: defaultFeatureFlags.timelineWindowEventBudget,
    generations: readThreadEventRewriteGenerations(thread.id),
    headState: resolveThreadHeadStateOptions(harness.deps, thread.providerId),
    includeClearedContextHistory: false,
    includeDiagnosticOperations: false,
    providerDisplayName: undefined,
    subscriberTags: [],
    summarizeShellCommands: false,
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
            thread,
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
            thread,
          };
          const error = await runThreadRead(
            { readPool: worker },
            "message.read",
            task,
            thread.id,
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
        const worker = createDbReadPool({
          createHandlers: createThreadReadHandlers,
          databasePath: testThread.databasePath,
          db: testThread.db,
          execArgv: ["--conditions=source"],
          size: 1,
          workerUrl: new URL(
            "../../fixtures/thread-read-profile-worker.ts",
            import.meta.url,
          ),
        });
        try {
          const profile = async () => {
            const thread = getThread(testThread.db, testThread.thread.id)!;
            const task: ThreadTimelineReadTask = {
              afterTag: undefined,
              context: pushContext(thread),
              request,
              thread,
            };
            const built: ThreadTimelineBuildProfile = JSON.parse(
              await worker.run("test.timeline-profile", task, {
                affinityKey: thread.id,
              }),
            );
            return built;
          };
          const initial = await profile();
          expect(initial.foldedEventCount).toBe(5);
          appendRows(testThread, [
            messageDelta(" four"),
            messageDelta(" five"),
          ]);
          expect((await profile()).foldedEventCount).toBe(2);
        } finally {
          await worker.close();
        }
      });
    },
  );
});
