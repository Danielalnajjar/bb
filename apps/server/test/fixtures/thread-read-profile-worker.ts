import {
  adoptThreadEventRewriteGenerations,
  getLatestThreadSequence,
  getThread,
  MAX_INLINE_OUTPUT_CHARS,
  serveDbReadWorker,
} from "@bb/db";
import { createThreadReadHandlers } from "../../src/services/threads/thread-read-tasks.js";
import type { ThreadTimelineReadTask } from "../../src/services/threads/thread-timeline-window-state.js";
import { buildThreadTimelineWithProfile } from "../../src/services/threads/timeline.js";

// The thread read worker, plus a task that returns a timeline build's profile
// so tests can see which caches a worker resumed.
serveDbReadWorker((budget) => ({
  ...createThreadReadHandlers(budget),
  "test.timeline-profile": (
    db,
    { context, request, threadId }: ThreadTimelineReadTask,
  ) => {
    const thread = getThread(db, threadId);
    if (thread === null) {
      throw new Error(`Thread ${threadId} not found`);
    }
    adoptThreadEventRewriteGenerations(thread.id, context.generations);
    return buildThreadTimelineWithProfile(db, thread, {
      ...context.headState,
      completedTurnDisplay: context.completedTurnDisplay,
      deferContent: request.deferContent,
      eventBudget: context.eventBudget,
      includeClearedContextHistory: context.includeClearedContextHistory,
      includeDiagnosticOperations: context.includeDiagnosticOperations,
      includeNestedRows: request.includeNestedRows,
      maxInlineOutputChars: MAX_INLINE_OUTPUT_CHARS,
      maxSeq: getLatestThreadSequence(db, { threadId: thread.id }),
      page: request.page,
      providerDisplayName: context.providerDisplayName,
      summarizeShellCommands: context.summarizeShellCommands,
    }).profile;
  },
  "test.sleep": (_db, { ms }: { ms: number }) => {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
    return null;
  },
}));
