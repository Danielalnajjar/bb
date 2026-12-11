import { threadId } from "node:worker_threads";
import { rawJson, type DbReadHandlers } from "../../src/read-pool.js";

class StatusError extends Error {
  readonly status = 404;
  readonly code = "item_not_found";
  readonly body = { code: "item_not_found", message: "Item not found" };

  constructor() {
    super("Item not found");
    this.name = "StatusError";
  }
}

export function createReadPoolTestHandlers(): DbReadHandlers {
  const appended: string[] = [];
  return {
    items: (db) =>
      db.$client
        .prepare("SELECT id, value FROM items WHERE id >= 1 ORDER BY id")
        .all(),
    raw: () => rawJson('{"raw":true}'),
    append: (_db, args: { value: string }) => {
      appended.push(args.value);
      return null;
    },
    appended: () => appended,
    fail: () => {
      throw new StatusError();
    },
    notify: (_db, args: { value: string }, context) => {
      context.notify("noticed", { value: args.value });
      return { notified: args.value };
    },
    threadId: () => threadId,
    write: (db) =>
      db.$client.prepare("INSERT INTO items (value) VALUES ('nope')").run(),
    crash: () => process.exit(3),
    sleep: (_db, args: { ms: number }) => {
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, args.ms);
      return null;
    },
  };
}
