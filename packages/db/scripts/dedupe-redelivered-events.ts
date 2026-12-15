import { existsSync } from "node:fs";
import { resolve } from "node:path";
import Database from "better-sqlite3";

const LIFECYCLE_TYPES = [
  "item/started",
  "item/completed",
  "item/backgroundTask/completed",
  "turn/completed",
];

const USAGE = `One-time cleanup of daemon event rows stored twice because a daemon resent a batch whose response it lost. Stop the bb server first and run it on a copy before the real database.

  tsx scripts/dedupe-redelivered-events.ts --db <bb.db>
      Counts what --apply would remove. Changes nothing.
  tsx scripts/dedupe-redelivered-events.ts --db <bb.db> --apply --backup <new file>
      Copies every row it changes into the backup file, then removes the duplicates.
  tsx scripts/dedupe-redelivered-events.ts --db <bb.db> --restore --backup <file>
      Puts the backed-up rows back exactly.

A removed row is an exact copy (thread, turn, type, item, data) of an earlier item/started, item/completed, item/backgroundTask/completed or turn/completed row, or an item stream row (delta, progress) stored between an item's first completion and a duplicate of that completion.`;

interface Options {
  backupPath: string | null;
  dbPath: string;
  mode: "count" | "apply" | "restore";
}

function parseOptions(argv: readonly string[]): Options {
  let dbPath: string | null = null;
  let backupPath: string | null = null;
  let mode: Options["mode"] = "count";
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--db") dbPath = argv[++index] ?? null;
    else if (arg === "--backup") backupPath = argv[++index] ?? null;
    else if (arg === "--apply") mode = "apply";
    else if (arg === "--restore") mode = "restore";
    else throw new Error(`Unknown argument: ${arg}\n\n${USAGE}`);
  }
  if (dbPath === null) throw new Error(`--db <path> is required\n\n${USAGE}`);
  if (mode !== "count" && backupPath === null) {
    throw new Error(`--${mode} needs --backup <path>`);
  }
  return {
    backupPath: backupPath === null ? null : resolve(backupPath),
    dbPath: resolve(dbPath),
    mode,
  };
}

const lifecycleList = LIFECYCLE_TYPES.map((type) => `'${type}'`).join(", ");

function collectTargets(db: Database.Database): void {
  db.exec(`
    DROP TABLE IF EXISTS temp.dedupe_targets;
    CREATE TEMP TABLE dedupe_targets (
      rid INTEGER PRIMARY KEY,
      thread_id TEXT NOT NULL,
      sequence INTEGER NOT NULL,
      kept_sequence INTEGER NOT NULL,
      kind TEXT NOT NULL
    );
    INSERT INTO temp.dedupe_targets (rid, thread_id, sequence, kept_sequence, kind)
    SELECT rid, thread_id, sequence, kept_sequence, 'lifecycle' FROM (
      SELECT rowid AS rid, thread_id, sequence,
        ROW_NUMBER() OVER copies AS copy_number,
        FIRST_VALUE(sequence) OVER copies AS kept_sequence
      FROM main.events
      WHERE type IN (${lifecycleList})
      WINDOW copies AS (
        PARTITION BY thread_id, type, coalesce(turn_id, ''), coalesce(item_id, ''), data
        ORDER BY sequence
      )
    ) WHERE copy_number > 1;
    INSERT INTO temp.dedupe_targets (rid, thread_id, sequence, kept_sequence, kind)
    SELECT stream.rowid, stream.thread_id, stream.sequence, kept.sequence, 'stream'
    FROM temp.dedupe_targets AS duplicate
    JOIN main.events AS dup ON dup.rowid = duplicate.rid
    JOIN main.events AS kept
      ON kept.thread_id = dup.thread_id AND kept.sequence = duplicate.kept_sequence
    JOIN main.events AS stream
      ON stream.thread_id = dup.thread_id
      AND stream.item_id = dup.item_id
      AND coalesce(stream.turn_id, '') = coalesce(dup.turn_id, '')
      AND stream.sequence > kept.sequence
      AND stream.sequence < dup.sequence
      AND stream.type NOT IN (${lifecycleList})
    WHERE dup.type IN ('item/completed', 'item/backgroundTask/completed')
      AND duplicate.kind = 'lifecycle'
    ON CONFLICT (rid) DO NOTHING;
  `);
}

interface CountRow {
  kind: string;
  type: string;
  rows: number;
  threads: number;
  items: number;
}

function countTargets(db: Database.Database): CountRow[] {
  return db
    .prepare(
      `SELECT target.kind AS kind, event.type AS type, count(*) AS rows,
         count(DISTINCT event.thread_id) AS threads,
         count(DISTINCT event.thread_id || ' ' || coalesce(event.item_id, event.turn_id, '')) AS items
       FROM temp.dedupe_targets AS target
       JOIN main.events AS event ON event.rowid = target.rid
       GROUP BY target.kind, event.type
       ORDER BY target.kind, event.type`,
    )
    .all() as CountRow[];
}

interface Totals {
  events: number;
  lifecycleEvents: number;
}

function totals(db: Database.Database): Totals {
  return db
    .prepare(
      `SELECT
         (SELECT count(*) FROM main.events) AS events,
         (SELECT count(*) FROM main.events WHERE type IN (${lifecycleList})) AS lifecycleEvents`,
    )
    .get() as Totals;
}

function apply(db: Database.Database, backupPath: string): void {
  if (existsSync(backupPath)) {
    throw new Error(`Backup file already exists: ${backupPath}`);
  }
  new Database(backupPath).close();
  db.prepare("ATTACH DATABASE ? AS backup").run(backupPath);
  db.transaction(() => {
    db.exec(`
      CREATE TABLE backup.meta AS SELECT
        'dedupe-redelivered-events' AS tool, datetime('now') AS created_at;
      CREATE TABLE backup.events AS
        SELECT rowid AS original_rowid, * FROM main.events
        WHERE rowid IN (SELECT rid FROM temp.dedupe_targets);
      CREATE TABLE backup.retained_event_outputs AS
        SELECT * FROM main.retained_event_outputs
        WHERE event_id IN (SELECT id FROM backup.events);
      CREATE TABLE backup.search_segment_seqs AS
        SELECT segment.id, segment.source_seq, target.kept_sequence
        FROM main.thread_search_segments AS segment
        JOIN temp.dedupe_targets AS target
          ON target.thread_id = segment.thread_id
          AND target.sequence = segment.source_seq;
      CREATE TABLE backup.thread_conversation_outlines AS
        SELECT * FROM main.thread_conversation_outlines
        WHERE thread_id IN (SELECT DISTINCT thread_id FROM temp.dedupe_targets);

      UPDATE main.thread_search_segments
      SET source_seq = (
        SELECT kept_sequence FROM backup.search_segment_seqs AS saved
        WHERE saved.id = thread_search_segments.id
      )
      WHERE id IN (SELECT id FROM backup.search_segment_seqs);
      DELETE FROM main.thread_conversation_outlines
      WHERE thread_id IN (SELECT thread_id FROM backup.thread_conversation_outlines);
      DELETE FROM main.retained_event_outputs
      WHERE event_id IN (SELECT id FROM backup.events);
      DELETE FROM main.events
      WHERE rowid IN (SELECT rid FROM temp.dedupe_targets);
    `);
  })();
  db.exec("DETACH DATABASE backup");
}

function restore(db: Database.Database, backupPath: string): number {
  if (!existsSync(backupPath)) {
    throw new Error(`Backup file not found: ${backupPath}`);
  }
  db.prepare("ATTACH DATABASE ? AS backup").run(backupPath);
  const columns = (
    db.prepare("SELECT name FROM pragma_table_info('events')").all() as {
      name: string;
    }[]
  )
    .map((column) => `"${column.name}"`)
    .join(", ");
  const restored = db.transaction(() => {
    const before = (
      db.prepare("SELECT count(*) AS n FROM main.events").get() as { n: number }
    ).n;
    db.exec(`
      INSERT INTO main.events (rowid, ${columns})
        SELECT original_rowid, ${columns} FROM backup.events;
      INSERT INTO main.retained_event_outputs
        SELECT * FROM backup.retained_event_outputs;
      UPDATE main.thread_search_segments
      SET source_seq = (
        SELECT source_seq FROM backup.search_segment_seqs AS saved
        WHERE saved.id = thread_search_segments.id
      )
      WHERE id IN (SELECT id FROM backup.search_segment_seqs);
      INSERT OR REPLACE INTO main.thread_conversation_outlines
        SELECT * FROM backup.thread_conversation_outlines;
    `);
    const after = (
      db.prepare("SELECT count(*) AS n FROM main.events").get() as { n: number }
    ).n;
    return after - before;
  })();
  db.exec("DETACH DATABASE backup");
  return restored;
}

function main(): void {
  const options = parseOptions(process.argv.slice(2));
  const db = new Database(options.dbPath, { fileMustExist: true });
  db.pragma("foreign_keys = ON");
  db.pragma("busy_timeout = 5000");
  try {
    if (options.mode === "restore") {
      const restored = restore(db, options.backupPath!);
      console.log(JSON.stringify({ mode: "restore", restored, ...totals(db) }));
      return;
    }
    collectTargets(db);
    const before = totals(db);
    const targets = countTargets(db);
    if (options.mode === "apply") {
      apply(db, options.backupPath!);
    }
    collectTargets(db);
    console.log(
      JSON.stringify(
        {
          mode: options.mode,
          before,
          targets,
          after: totals(db),
          remainingTargets: countTargets(db),
        },
        null,
        2,
      ),
    );
  } finally {
    db.close();
  }
}

main();
