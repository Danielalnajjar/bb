import { describe, expect, it } from "vitest";
import { createMigratedConnection } from "../src/testing.js";
import { initializeLocalArchivedThreadsIndex } from "../src/local-archived-threads-index.js";

describe("local archived threads order index", () => {
  it("creates the partial archived order index idempotently and removes TEMP B-TREE sorting", () => {
    const db = createMigratedConnection();
    try {
      initializeLocalArchivedThreadsIndex(db);
      initializeLocalArchivedThreadsIndex(db);

      const indexRow = db.$client
        .prepare(
          `SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'threads' AND name = 'local_bb_threads_archived_order_idx'`,
        )
        .get() as { name: string } | undefined;
      expect(indexRow?.name).toBe("local_bb_threads_archived_order_idx");

      const plan = db.$client
        .prepare(
          `EXPLAIN QUERY PLAN
           SELECT threads.id FROM threads
           LEFT JOIN environments ON threads.environment_id = environments.id
           LEFT JOIN hosts ON environments.host_id = hosts.id
           WHERE threads.deleted_at IS NULL AND threads.archived_at IS NOT NULL
           ORDER BY threads.archived_at DESC, threads.id DESC
           LIMIT 200 OFFSET 0`,
        )
        .all() as Array<{ detail: string }>;

      const details = plan.map((row) => row.detail).join(" | ");
      expect(details).toContain("local_bb_threads_archived_order_idx");
      expect(details).not.toContain("TEMP B-TREE");
    } finally {
      db.$client.close();
    }
  });
});
