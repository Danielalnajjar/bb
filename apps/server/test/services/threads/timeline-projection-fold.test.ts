import { describe, expect, it } from "vitest";
import type { DbConnection, StoredEventRow } from "@bb/db";
import type { EventProjectionFold, ThreadEventWithMeta } from "@bb/thread-view";
import {
  TIMELINE_PROJECTION_FOLD_MAX_DATA_CHARS,
  TIMELINE_PROJECTION_FOLD_MAX_ENTRY_DATA_CHARS,
  clearTimelineProjectionFolds,
  keepTimelineProjectionFold,
  readTimelineProjectionFoldSize,
} from "../../../src/services/threads/timeline-projection-fold.js";
import { createMigratedConnection } from "@bb/db/testing";

function makeRows(
  threadId: string,
  count: number,
  dataCharsPerRow: number,
): StoredEventRow[] {
  const payload = "a".repeat(dataCharsPerRow);
  return Array.from({ length: count }, (_, index) => ({
    createdAt: 1_000 + index,
    data: payload,
    id: `${threadId}-ev-${index}`,
    itemId: null,
    itemKind: null,
    parentToolCallId: null,
    providerThreadId: null,
    scopeKind: "thread",
    sequence: index + 1,
    threadId,
    turnId: null,
    type: "turn/started",
  }));
}

function makeFold(rows: readonly StoredEventRow[]): EventProjectionFold {
  return {
    events: rows.map(
      (row) =>
        ({
          event: { type: "turn/started", threadId: row.threadId },
          meta: { createdAt: row.createdAt, seq: row.sequence },
        }) as unknown as ThreadEventWithMeta,
    ),
  } as unknown as EventProjectionFold;
}

describe("timeline projection fold cache byte budget", () => {
  it("does not retain a single fold whose rows exceed the per-entry char cap", () => {
    const db: DbConnection = createMigratedConnection();
    try {
      const oversized = makeRows(
        "thr_oversized",
        2,
        Math.ceil(TIMELINE_PROJECTION_FOLD_MAX_ENTRY_DATA_CHARS / 2) + 100,
      );
      const stats = { foldedEventCount: 0 };
      keepTimelineProjectionFold(db, stats, {
        decodedRows: [],
        key: "oversized",
        rows: oversized,
        start: () => makeFold(oversized),
        threadId: "thr_oversized",
      });

      const size = readTimelineProjectionFoldSize(db);
      expect(size.entryCount).toBe(0);
      expect(size.dataChars).toBe(0);
    } finally {
      clearTimelineProjectionFolds(db);
      db.$client.close();
    }
  });

  it("evicts oldest folds when total retained data chars exceed the budget", () => {
    const db: DbConnection = createMigratedConnection();
    try {
      const entryChars = Math.floor(
        TIMELINE_PROJECTION_FOLD_MAX_ENTRY_DATA_CHARS * 0.75,
      );
      const totalEntries =
        Math.ceil(TIMELINE_PROJECTION_FOLD_MAX_DATA_CHARS / entryChars) + 4;
      for (let i = 0; i < totalEntries; i += 1) {
        const rows = makeRows(`thr_${i}`, 1, entryChars);
        keepTimelineProjectionFold(
          db,
          { foldedEventCount: 0 },
          {
            decodedRows: [],
            key: `key_${i}`,
            rows,
            start: () => makeFold(rows),
            threadId: `thr_${i}`,
          },
        );
      }

      const size = readTimelineProjectionFoldSize(db);
      expect(size.dataChars).toBeLessThanOrEqual(
        TIMELINE_PROJECTION_FOLD_MAX_DATA_CHARS,
      );
      expect(size.entryCount).toBeLessThan(totalEntries);
      expect(size.entryCount).toBeGreaterThan(0);
    } finally {
      clearTimelineProjectionFolds(db);
      db.$client.close();
    }
  });
});
