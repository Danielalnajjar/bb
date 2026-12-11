import { createHash, randomUUID } from "node:crypto";
import {
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { parseCodexAutoCompactSelection } from "../models.js";

const LIMITS_DIR = "auto-compact-limits";
export const AUTO_COMPACT_LIMIT_MAX_IDLE_MS = 30 * 24 * 60 * 60 * 1000;

function limitPath(dataDir: string, bbThreadId: string): string {
  const key = createHash("sha256").update(bbThreadId).digest("hex");
  return join(dataDir, LIMITS_DIR, key);
}

export function readAutoCompactLimit(
  dataDir: string,
  bbThreadId: string,
): number | null {
  const path = limitPath(dataDir, bbThreadId);
  let saved: string;
  try {
    saved = readFileSync(path, "utf8");
  } catch {
    return null;
  }
  try {
    const now = new Date();
    utimesSync(path, now, now);
  } catch {}
  return parseCodexAutoCompactSelection(saved.trim()) ?? null;
}

export function writeAutoCompactLimit(
  dataDir: string,
  bbThreadId: string,
  limit: number | null,
): void {
  const path = limitPath(dataDir, bbThreadId);
  if (limit === null) {
    rmSync(path, { force: true });
    return;
  }
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const tmpPath = `${path}.${randomUUID()}.tmp`;
  writeFileSync(tmpPath, `${limit}\n`, { mode: 0o600 });
  try {
    renameSync(tmpPath, path);
  } catch (error) {
    rmSync(tmpPath, { force: true });
    throw error;
  }
}

export function pruneIdleAutoCompactLimits(
  dataDir: string,
  nowMs = Date.now(),
  maxIdleMs = AUTO_COMPACT_LIMIT_MAX_IDLE_MS,
): void {
  const dir = join(dataDir, LIMITS_DIR);
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return;
  }
  for (const name of names) {
    const path = join(dir, name);
    try {
      if (nowMs - lstatSync(path).mtimeMs > maxIdleMs) {
        rmSync(path, { force: true });
      }
    } catch {}
  }
}
