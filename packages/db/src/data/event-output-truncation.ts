import { sql } from "drizzle-orm";
import type { SQL } from "drizzle-orm";
import { RETAINED_EVENT_OUTPUT_TARGETS } from "../retained-event-output.js";
import { events } from "../schema.js";

const INLINE_OUTPUT_JSON_PATHS = Array.from(
  new Set(
    RETAINED_EVENT_OUTPUT_TARGETS.map(
      (target) => `$.item.${target.outputPath}`,
    ),
  ),
);

const COMMAND_OUTPUT_DELTA_TYPE = "item/commandExecution/outputDelta";
const COMMAND_OUTPUT_DELTA_JSON_PATH = "$.delta";

const NOOP_JSON_PATH = "$.__bb_timeline_truncation_noop__";

function truncationMarkerSql(originalLength: SQL, max: number): SQL {
  return sql`char(10) || '…[' || printf('%,d', ${originalLength} - ${max}) || ' more characters truncated]'`;
}

export function truncatedEventDataColumn(
  maxInlineOutputChars: number,
): SQL<string> {
  const pairs: SQL[] = [];
  for (const path of INLINE_OUTPUT_JSON_PATHS) {
    const value = sql`json_extract(${events.data}, ${path})`;
    const overflows = sql`json_type(${events.data}, ${path}) = 'text' AND length(${value}) > ${maxInlineOutputChars}`;
    pairs.push(
      sql`CASE WHEN ${overflows} THEN ${path} ELSE ${NOOP_JSON_PATH} END`,
      sql`substr(${value}, 1, ${maxInlineOutputChars}) || ${truncationMarkerSql(sql`length(${value})`, maxInlineOutputChars)}`,
    );
  }
  const delta = sql`json_extract(${events.data}, ${COMMAND_OUTPUT_DELTA_JSON_PATH})`;
  const deltaOverflows = sql`${events.type} = ${COMMAND_OUTPUT_DELTA_TYPE} AND json_type(${events.data}, ${COMMAND_OUTPUT_DELTA_JSON_PATH}) = 'text' AND length(${delta}) > ${maxInlineOutputChars}`;
  pairs.push(
    sql`CASE WHEN ${deltaOverflows} THEN ${COMMAND_OUTPUT_DELTA_JSON_PATH} ELSE ${NOOP_JSON_PATH} END`,
    sql`substr(${delta}, 1, ${maxInlineOutputChars}) || ${truncationMarkerSql(sql`length(${delta})`, maxInlineOutputChars)}`,
  );

  return sql<string>`CASE
    WHEN octet_length(${events.data}) <= ${maxInlineOutputChars} THEN ${events.data}
    WHEN length(${events.data}) <= ${maxInlineOutputChars} THEN ${events.data}
    ELSE json_replace(${events.data}, ${sql.join(pairs, sql`, `)})
  END`;
}
