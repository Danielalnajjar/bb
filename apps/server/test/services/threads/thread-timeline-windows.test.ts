import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DbReadPoolUnavailableError, type DbReadPool } from "@bb/db";
import { createThreadTimelineWindows } from "../../../src/services/threads/thread-timeline-windows.js";
import type {
  ThreadTimelinePushTask,
  ThreadTimelineUnwatchTask,
} from "../../../src/services/threads/thread-timeline-window-state.js";
import { NotificationHub } from "../../../src/ws/hub.js";
import { createMockHubSocket } from "../../helpers/mock-hub-socket.js";
import {
  createTestAppHarness,
  type TestAppHarness,
} from "../../helpers/test-app.js";
import { withAsyncTestThread } from "../../helpers/timeline-cache-fixture.js";

let harness: TestAppHarness;

beforeAll(async () => {
  harness = await createTestAppHarness();
});

afterAll(async () => {
  await harness.cleanup();
});

async function waitUntil(done: () => boolean): Promise<void> {
  const deadline = performance.now() + 10_000;
  while (!done()) {
    if (performance.now() > deadline) {
      throw new Error("timed out");
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

/** A read pool that fails each push with the next queued error, then succeeds. */
function stubReadPool(): {
  failures: Error[];
  posts: Array<{ args: unknown; task: string }>;
  pushes: ThreadTimelinePushTask[];
  readPool: DbReadPool;
} {
  const failures: Error[] = [];
  const posts: Array<{ args: unknown; task: string }> = [];
  const pushes: ThreadTimelinePushTask[] = [];
  return {
    failures,
    posts,
    pushes,
    readPool: {
      async run(task, args) {
        expect(task).toBe("timeline.push");
        const push = args as ThreadTimelinePushTask;
        pushes.push(push);
        const failure = failures.shift();
        if (failure !== undefined) {
          throw failure;
        }
        return JSON.stringify({
          targets: push.targets.map(() => ({ groups: [] })),
        });
      },
      post(task, args) {
        posts.push({ args, task });
      },
      async close() {},
    },
  };
}

describe("thread timeline pushes", () => {
  it(
    "retries a push its worker lost, not one a closing pool refused, and unwatches a stopped target",
    { timeout: 30_000 },
    async () => {
      await withAsyncTestThread(async (testThread) => {
        const hub = new NotificationHub();
        const pool = stubReadPool();
        createThreadTimelineWindows({
          ...harness.deps,
          db: testThread.db,
          hub,
          readPool: pool.readPool,
        });
        const socket = createMockHubSocket();
        const target = {
          kind: "thread-timeline",
          threadId: testThread.thread.id,
          segmentLimit: null,
          deferContent: false,
        } as const;

        pool.failures.push(
          new DbReadPoolUnavailableError("worker stopped", "worker-exited"),
        );
        hub.subscribe(socket, target, "tag-1");
        await waitUntil(() => pool.pushes.length === 2);
        expect(pool.pushes[1]?.threadId).toBe(testThread.thread.id);

        pool.failures.push(
          new DbReadPoolUnavailableError("pool closed", "closed"),
        );
        hub.subscribe(socket, target, "tag-2");
        await waitUntil(() => pool.pushes.length === 3);
        await new Promise((resolve) => setTimeout(resolve, 2_500));
        expect(pool.pushes).toHaveLength(3);

        const watchId = pool.pushes[0]?.targets[0]?.watchId;
        expect(watchId).toBeDefined();
        hub.unsubscribe(socket, target);
        expect(pool.posts.at(-1)).toEqual({
          args: { watchId } satisfies ThreadTimelineUnwatchTask,
          task: "timeline.unwatch",
        });
      });
    },
  );
});
