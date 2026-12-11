import {
  mkdtempSync,
  readdirSync,
  rmSync,
  statSync,
  utimesSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import {
  AUTO_COMPACT_LIMIT_MAX_IDLE_MS,
  pruneIdleAutoCompactLimits,
  readAutoCompactLimit,
  writeAutoCompactLimit,
} from "./auto-compact-limits.js";

let dataDir: string;

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), "bb-codex-compact-limits-"));
});

afterEach(() => {
  rmSync(dataDir, { recursive: true, force: true });
});

function limitFile(): string {
  const [name] = readdirSync(join(dataDir, "auto-compact-limits"));
  return join(dataDir, "auto-compact-limits", name ?? "");
}

function age(path: string, ms: number): void {
  const then = new Date(Date.now() - ms);
  utimesSync(path, then, then);
}

it("removes limits no thread has used within the idle bound and keeps the rest", () => {
  writeAutoCompactLimit(dataDir, "thr_idle", 200_000);
  age(limitFile(), AUTO_COMPACT_LIMIT_MAX_IDLE_MS + 60_000);
  writeAutoCompactLimit(dataDir, "thr_recent", 300_000);

  pruneIdleAutoCompactLimits(dataDir);

  expect(readAutoCompactLimit(dataDir, "thr_idle")).toBeNull();
  expect(readAutoCompactLimit(dataDir, "thr_recent")).toBe(300_000);
});

it("counts reading a limit as use, so an active thread keeps it", () => {
  writeAutoCompactLimit(dataDir, "thr_active", 200_000);
  const path = limitFile();
  age(path, AUTO_COMPACT_LIMIT_MAX_IDLE_MS - 60_000);

  expect(readAutoCompactLimit(dataDir, "thr_active")).toBe(200_000);
  expect(Date.now() - statSync(path).mtimeMs).toBeLessThan(60_000);
  pruneIdleAutoCompactLimits(dataDir, Date.now() + 2 * 60_000);
  expect(readAutoCompactLimit(dataDir, "thr_active")).toBe(200_000);
});

it("does nothing when no limit was ever saved", () => {
  expect(() => pruneIdleAutoCompactLimits(dataDir)).not.toThrow();
});
