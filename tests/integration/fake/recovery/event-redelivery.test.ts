import { describe, expect, it } from "vitest";
import { getThreadEvents, sendTextMessage } from "../../helpers/api.js";
import {
  waitForThreadOutputContaining,
  waitForThreadStatus,
} from "../../helpers/assertions.js";
import { withHarness } from "../../helpers/harness.js";
import { assertMonotonicSequences } from "../smoke/shared.js";
import {
  createRecoveryThread,
  RECOVERY_TEST_TIMEOUT_MS,
  TURN_TIMEOUT_MS,
} from "./shared.js";

type ThreadEventRows = Awaited<ReturnType<typeof getThreadEvents>>;

function itemIdOf(data: unknown): string | null {
  if (typeof data !== "object" || data === null || !("item" in data)) {
    return null;
  }
  const item = data.item;
  return typeof item === "object" &&
    item !== null &&
    "id" in item &&
    typeof item.id === "string"
    ? item.id
    : null;
}

function repeatedLifecycleRows(events: ThreadEventRows): string[] {
  const counts = new Map<string, number>();
  for (const event of events) {
    if (event.type !== "item/started" && event.type !== "item/completed") {
      continue;
    }
    const key = `${event.type} ${itemIdOf(event.data)}`;
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return [...counts].filter(([, count]) => count > 1).map(([key]) => key);
}

describe("daemon event redelivery", () => {
  it(
    "stores a committed batch once when the daemon resends it after losing the response",
    () =>
      withHarness({ eventResponseFaults: true }, async (harness) => {
        const faults = harness.eventResponseFaults;
        if (faults === null) throw new Error("fault proxy missing");
        const { thread } = await createRecoveryThread(
          harness,
          "Lost Event Response",
        );

        faults.loseEventResponses({
          count: 1,
          matches: (types) => types.includes("item/completed"),
        });
        await sendTextMessage(harness.api, thread.id, {
          text: "redelivered turn",
        });
        await waitForThreadOutputContaining(
          harness.api,
          thread.id,
          "redelivered turn",
          TURN_TIMEOUT_MS,
        );
        await waitForThreadStatus(
          harness.api,
          thread.id,
          "idle",
          TURN_TIMEOUT_MS,
        );
        await harness.daemonApp.eventSink.flush();

        expect(faults.lostEventResponses()).toBe(1);
        const events = await getThreadEvents(harness.api, thread.id);
        assertMonotonicSequences(events);
        expect(repeatedLifecycleRows(events)).toEqual([]);
        expect(
          events.filter((event) => event.type === "turn/completed"),
        ).toHaveLength(
          events.filter((event) => event.type === "turn/started").length,
        );
      }),
    RECOVERY_TEST_TIMEOUT_MS,
  );
});
