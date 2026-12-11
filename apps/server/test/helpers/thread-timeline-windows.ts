import type { Thread } from "@bb/domain";
import type { ThreadTimelineReadResponse } from "@bb/server-contract";
import { createThreadReadPool } from "../../src/thread-read-pool.js";
import { createThreadTimelineWindows } from "../../src/services/threads/thread-timeline-windows.js";
import type { ThreadTimelineWindowRequest } from "../../src/services/threads/thread-timeline-window-state.js";
import type { AppDeps } from "../../src/types.js";

type TestThreadTimelineWindowDeps = Pick<
  AppDeps,
  "config" | "db" | "hub" | "logger" | "providerRegistry"
>;

export interface TestThreadTimelineWindows {
  read(
    thread: Thread,
    request: ThreadTimelineWindowRequest,
    afterTag: string | undefined,
  ): Promise<ThreadTimelineReadResponse>;
}

export function createTestThreadTimelineWindows(
  deps: TestThreadTimelineWindowDeps,
): TestThreadTimelineWindows {
  const windows = createThreadTimelineWindows({
    ...deps,
    readPool: createThreadReadPool({
      databasePath: ":memory:",
      db: deps.db,
      logger: deps.logger,
      size: 0,
    }),
  });
  return {
    async read(thread, request, afterTag) {
      const response: ThreadTimelineReadResponse = JSON.parse(
        await windows.read(thread, request, afterTag),
      );
      return response;
    },
  };
}
