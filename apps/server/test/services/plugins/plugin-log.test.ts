import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  createPluginEventLog,
  readPluginLogTail,
} from "../../../src/services/plugins/plugin-log.js";

const noopLogger = {
  debug() {},
  info() {},
  warn() {},
  error() {},
} as unknown as Parameters<typeof createPluginEventLog>[0]["logger"];

describe("plugin event log", () => {
  it("preserves ordered writes and flushes pending async entries before readPluginLogTail", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "bb-plugin-log-test-"));
    try {
      const log = createPluginEventLog({ dataDir, logger: noopLogger });
      for (let i = 0; i < 25; i += 1) {
        log.info("demo", `entry-${i}`);
      }

      const tail = await readPluginLogTail(dataDir, "demo", 10);
      expect(tail).toHaveLength(10);
      const messages = tail.map(
        (line) => (JSON.parse(line) as { message: string }).message,
      );
      expect(messages).toEqual(
        Array.from({ length: 10 }, (_, idx) => `entry-${idx + 15}`),
      );
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it("rotates plugin.log to plugin.log.1 once the file exceeds 5 MiB", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "bb-plugin-log-rot-"));
    try {
      const log = createPluginEventLog({ dataDir, logger: noopLogger });
      const big = "x".repeat(600_000);
      for (let i = 0; i < 12; i += 1) {
        log.info("rot", `chunk-${i}:${big}`);
      }
      const tail = await readPluginLogTail(dataDir, "rot", 3);
      expect(tail).toHaveLength(3);
      expect(
        (JSON.parse(tail[2]!) as { message: string }).message.startsWith(
          "chunk-11:",
        ),
      ).toBe(true);
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
    }
  });
});
