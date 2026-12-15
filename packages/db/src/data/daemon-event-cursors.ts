import { and, eq, placeholder, sql } from "drizzle-orm";
import { prepareCachedQuery } from "../connection.js";
import type { DbQueryConnection, DbTransaction } from "../connection.js";
import { daemonEventCursors } from "../schema.js";

export interface DaemonEventDelivery {
  seq: number;
  threadId: string;
}

export interface ClaimDaemonEventDeliveriesArgs {
  deliveries: readonly DaemonEventDelivery[];
  now: number;
  senderId: string;
}

const prepareDaemonEventCursor = (db: DbQueryConnection) =>
  db
    .select({ lastSeq: daemonEventCursors.lastSeq })
    .from(daemonEventCursors)
    .where(
      and(
        eq(daemonEventCursors.threadId, placeholder("threadId")),
        eq(daemonEventCursors.senderId, placeholder("senderId")),
      ),
    )
    .prepare();

const prepareAdvanceDaemonEventCursor = (db: DbQueryConnection) =>
  db
    .insert(daemonEventCursors)
    .values({
      threadId: placeholder("threadId"),
      senderId: placeholder("senderId"),
      lastSeq: placeholder("lastSeq"),
      updatedAt: placeholder("updatedAt"),
    })
    .onConflictDoUpdate({
      target: [daemonEventCursors.threadId, daemonEventCursors.senderId],
      set: {
        lastSeq: sql`max(${daemonEventCursors.lastSeq}, excluded.last_seq)`,
        updatedAt: sql`excluded.updated_at`,
      },
    })
    .prepare();

export function claimDaemonEventDeliveriesInTransaction(
  db: DbTransaction,
  args: ClaimDaemonEventDeliveriesArgs,
): number[] {
  const lastSeqByThreadId = new Map<string, number>();
  const advancedThreadIds = new Set<string>();
  const claimed: number[] = [];
  for (const [index, delivery] of args.deliveries.entries()) {
    let lastSeq = lastSeqByThreadId.get(delivery.threadId);
    if (lastSeq === undefined) {
      lastSeq =
        prepareCachedQuery(db, prepareDaemonEventCursor).get({
          senderId: args.senderId,
          threadId: delivery.threadId,
        })?.lastSeq ?? 0;
    }
    if (delivery.seq <= lastSeq) {
      lastSeqByThreadId.set(delivery.threadId, lastSeq);
      continue;
    }
    claimed.push(index);
    lastSeqByThreadId.set(delivery.threadId, delivery.seq);
    advancedThreadIds.add(delivery.threadId);
  }
  for (const threadId of advancedThreadIds) {
    prepareCachedQuery(db, prepareAdvanceDaemonEventCursor).run({
      lastSeq: lastSeqByThreadId.get(threadId),
      senderId: args.senderId,
      threadId,
      updatedAt: args.now,
    });
  }
  return claimed;
}
