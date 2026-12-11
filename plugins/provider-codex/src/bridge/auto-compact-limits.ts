import { createHash, randomUUID } from "node:crypto";
import {
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { parseCodexAutoCompactSelection } from "../models.js";

const LIMITS_DIR = "auto-compact-limits";

function limitPath(dataDir: string, bbThreadId: string): string {
  const key = createHash("sha256").update(bbThreadId).digest("hex");
  return join(dataDir, LIMITS_DIR, key);
}

/** The thread's saved limit, or null when it has none (Codex's default). */
export function readAutoCompactLimit(
  dataDir: string,
  bbThreadId: string,
): number | null {
  let saved: string;
  try {
    saved = readFileSync(limitPath(dataDir, bbThreadId), "utf8");
  } catch {
    return null;
  }
  return parseCodexAutoCompactSelection(saved.trim()) ?? null;
}

/** Saves the thread's limit; null removes it. */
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
