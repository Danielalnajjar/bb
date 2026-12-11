import { readdirSync, rmSync, statSync, utimesSync } from "node:fs";
import {
  constants,
  enableCompileCache,
  flushCompileCache,
  getCompileCacheDir,
} from "node:module";
import { homedir } from "node:os";
import { basename, join } from "node:path";

function resolveCompileCacheDir(): string {
  const home = homedir();
  if (process.platform === "darwin") {
    return join(home, "Library", "Caches", "bb", "compile-cache");
  }
  if (process.platform === "win32") {
    const localAppData =
      process.env.LOCALAPPDATA ?? join(home, "AppData", "Local");
    return join(localAppData, "bb", "compile-cache");
  }
  const cacheHome = process.env.XDG_CACHE_HOME || join(home, ".cache");
  return join(cacheHome, "bb", "compile-cache");
}

const STALE_CACHE_DIR_AGE_MS = 30 * 24 * 60 * 60 * 1000;

function removeStaleSiblingCacheDirs(
  root: string,
  activeCacheDir: string,
): void {
  try {
    // Node bumps a cache dir's mtime only when it writes new code, so mark the
    // active one as used on every start; siblings judge staleness by mtime.
    const now = new Date();
    utimesSync(activeCacheDir, now, now);
    for (const entry of readdirSync(root, { withFileTypes: true })) {
      if (
        !entry.isDirectory() ||
        !entry.name.startsWith("v") ||
        entry.name === basename(activeCacheDir)
      ) {
        continue;
      }
      const directory = join(root, entry.name);
      if (Date.now() - statSync(directory).mtimeMs > STALE_CACHE_DIR_AGE_MS) {
        rmSync(directory, { force: true, recursive: true });
      }
    }
  } catch {}
}

export function enableBbCompileCache(): void {
  if (process.env.APPIMAGE) {
    return;
  }
  const root = resolveCompileCacheDir();
  const activeCacheDir =
    enableCompileCache(root).status === constants.compileCacheStatus.ENABLED
      ? getCompileCacheDir()
      : undefined;
  if (activeCacheDir) {
    removeStaleSiblingCacheDirs(root, activeCacheDir);
  }
}

export function flushBbCompileCache(): void {
  flushCompileCache();
}
