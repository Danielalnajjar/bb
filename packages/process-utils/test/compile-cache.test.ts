import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  utimesSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const compileCacheModuleUrl = pathToFileURL(
  join(import.meta.dirname, "../src/compile-cache.ts"),
).href;

let sandbox: string;

beforeEach(() => {
  sandbox = mkdtempSync(join(tmpdir(), "bb-compile-cache-"));
});

afterEach(() => {
  rmSync(sandbox, { force: true, recursive: true });
});

function getActiveCacheDir(env: Record<string, string> = {}): string {
  const result = spawnSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `import * as module from "node:module";
      const { enableBbCompileCache, flushBbCompileCache } = await import(${JSON.stringify(compileCacheModuleUrl)});
      enableBbCompileCache();
      flushBbCompileCache();
      process.stdout.write(module.getCompileCacheDir() ?? "");`,
    ],
    {
      encoding: "utf8",
      env: {
        PATH: process.env.PATH,
        HOME: sandbox,
        USERPROFILE: sandbox,
        LOCALAPPDATA: sandbox,
        XDG_CACHE_HOME: sandbox,
        ...env,
      },
    },
  );
  expect(result.status, result.stderr).toBe(0);
  return result.stdout;
}

describe("enableBbCompileCache", () => {
  it("enables a per-user cache and prunes only sibling version directories older than 30 days", () => {
    const activeDir = getActiveCacheDir();
    expect(activeDir.startsWith(sandbox)).toBe(true);

    const staleDir = join(dirname(activeDir), "v0.0.0-x64-stale-1000");
    mkdirSync(staleDir);
    const oldTime = new Date(Date.now() - 31 * 24 * 60 * 60 * 1000);
    utimesSync(staleDir, oldTime, oldTime);
    const freshDir = join(dirname(activeDir), "v0.0.0-x64-fresh-1000");
    mkdirSync(freshDir);
    const unrelatedDir = join(dirname(activeDir), "other");
    mkdirSync(unrelatedDir);

    expect(getActiveCacheDir()).toBe(activeDir);
    expect(existsSync(staleDir)).toBe(false);
    expect(existsSync(freshDir)).toBe(true);
    expect(existsSync(unrelatedDir)).toBe(true);
    expect(existsSync(activeDir)).toBe(true);
  });

  it("leaves the cache off under an AppImage mount", () => {
    expect(getActiveCacheDir({ APPIMAGE: "/tmp/BB.AppImage" })).toBe("");
    expect(readdirSync(sandbox)).toEqual([]);
  });

  it("keeps a caller-chosen NODE_COMPILE_CACHE untouched", () => {
    const customRoot = join(sandbox, "custom");
    const siblingDir = join(customRoot, "v0.0.0-x64-keep-1000");
    mkdirSync(siblingDir, { recursive: true });

    const activeDir = getActiveCacheDir({ NODE_COMPILE_CACHE: customRoot });

    expect(dirname(activeDir)).toBe(customRoot);
    expect(existsSync(siblingDir)).toBe(true);
  });
});
