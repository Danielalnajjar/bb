import fsSync from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import parcelWatcher from "@parcel/watcher";
import { initRepo, makeTempDir } from "@bb/test-helpers";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DirectoryReplacementMonitor } from "../src/directory-replacement-monitor.js";
import { RootSubscription } from "../src/root-subscription.js";
import { createWorkspaceStatusWatcher } from "../src/workspace-status-watcher.js";
import { watchWorkspaceStatus } from "../src/watch-status.js";
import type {
  WorkspaceStatusChangeEvent,
  WorkspaceStatusWatchError,
} from "../src/watch-status-types.js";

const TEST_TIMEOUT_MS = 10_000;

function sleep(durationMs: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, durationMs);
  });
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("DirectoryReplacementMonitor", () => {
  it("ignores unrelated sibling writes and metadata-only updates on the target", async () => {
    const parentDir = await fs.realpath(await makeTempDir("bb-repl-sibling-"));
    const targetDir = path.join(parentDir, "target");
    await fs.mkdir(targetDir);

    const onReplaced = vi.fn();
    const monitor = new DirectoryReplacementMonitor({
      targetPath: targetDir,
      probeIntervalMs: 50,
      onReplaced,
    });
    monitor.start();

    try {
      await fs.writeFile(path.join(parentDir, "sibling.txt"), "hello\n");
      await fs.writeFile(path.join(targetDir, "inside.txt"), "world\n");
      const now = new Date();
      await fs.utimes(targetDir, now, now);
      await sleep(200);
      expect(onReplaced).not.toHaveBeenCalled();
    } finally {
      monitor.dispose();
    }
  });

  it("handles filesystem roots and temporarily missing parent directories without throwing", async () => {
    const rootMonitor = new DirectoryReplacementMonitor({
      targetPath: path.parse(process.cwd()).root,
      probeIntervalMs: 50,
      onReplaced: vi.fn(),
    });
    expect(() => rootMonitor.start()).not.toThrow();
    await sleep(80);
    rootMonitor.dispose();

    const baseDir = await fs.realpath(await makeTempDir("bb-repl-missing-"));
    const missingParent = path.join(baseDir, "missing-parent");
    const targetDir = path.join(missingParent, "target");
    const onReplaced = vi.fn();
    const missingParentMonitor = new DirectoryReplacementMonitor({
      targetPath: targetDir,
      probeIntervalMs: 50,
      onReplaced,
    });
    expect(() => missingParentMonitor.start()).not.toThrow();

    try {
      await sleep(80);
      expect(onReplaced).not.toHaveBeenCalled();

      await fs.mkdir(targetDir, { recursive: true });
      await vi.waitFor(
        () => {
          expect(onReplaced).toHaveBeenCalledTimes(1);
        },
        { timeout: 2_000 },
      );
    } finally {
      missingParentMonitor.dispose();
    }
  });

  it("closes parent fs.watch handles and stops probing on dispose", async () => {
    const parentDir = await fs.realpath(await makeTempDir("bb-repl-dispose-"));
    const targetDir = path.join(parentDir, "target");
    await fs.mkdir(targetDir);

    const closeSpies: ReturnType<typeof vi.spyOn>[] = [];
    const realWatch = fsSync.watch;
    vi.spyOn(fsSync, "watch").mockImplementation(((
      ...args: Parameters<typeof fsSync.watch>
    ) => {
      const watcher = realWatch(...args);
      closeSpies.push(vi.spyOn(watcher, "close"));
      return watcher;
    }) as typeof fsSync.watch);

    const onReplaced = vi.fn();
    const monitor = new DirectoryReplacementMonitor({
      targetPath: targetDir,
      probeIntervalMs: 50,
      onReplaced,
    });
    monitor.start();
    expect(closeSpies).toHaveLength(1);

    monitor.dispose();
    expect(closeSpies[0]).toHaveBeenCalledTimes(1);

    await fs.rm(targetDir, { recursive: true, force: true });
    await fs.mkdir(targetDir);
    await sleep(150);
    expect(onReplaced).not.toHaveBeenCalled();
  });
});

describe("RootSubscription resilience", () => {
  it(
    "recovers after atomic directory replacement and delivers events from the new directory",
    async () => {
      const parentDir = await fs.realpath(
        await makeTempDir("bb-root-atomic-swap-"),
      );
      const targetDir = path.join(parentDir, "workspace");
      const replacementDir = path.join(parentDir, "workspace-next");
      const oldBackupDir = path.join(parentDir, "workspace-old");
      await fs.mkdir(targetDir);
      await fs.mkdir(replacementDir);

      const observedPaths = new Set<string>();
      const onDroppedEvents = vi.fn();
      const onWatchError = vi.fn();
      const onReady = vi.fn();

      const subscription = new RootSubscription({
        rootPath: targetDir,
        retryDelayMs: 50,
        maxRetryDelayMs: 500,
        onEvents: (events) => {
          for (const event of events) {
            observedPaths.add(event.path);
          }
        },
        onReady,
        onDroppedEvents,
        onWatchError,
      });
      subscription.start();

      try {
        await vi.waitFor(
          () => {
            expect(onReady).toHaveBeenCalledTimes(1);
          },
          { timeout: TEST_TIMEOUT_MS },
        );

        await fs.rename(targetDir, oldBackupDir);
        await fs.rename(replacementDir, targetDir);

        await vi.waitFor(
          () => {
            expect(onDroppedEvents).toHaveBeenCalled();
          },
          { timeout: TEST_TIMEOUT_MS },
        );

        const newFilePath = path.join(targetDir, "after-swap.txt");
        await vi.waitFor(
          async () => {
            await fs.writeFile(newFilePath, `${Date.now()}\n`);
            expect(observedPaths.has(newFilePath)).toBe(true);
          },
          { timeout: TEST_TIMEOUT_MS, interval: 100 },
        );
      } finally {
        await subscription.dispose();
      }
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "recovers after deleting and recreating a watched directory",
    async () => {
      const parentDir = await fs.realpath(
        await makeTempDir("bb-root-recreate-"),
      );
      const targetDir = path.join(parentDir, "workspace");
      await fs.mkdir(targetDir);

      const observedPaths = new Set<string>();
      const onDroppedEvents = vi.fn();
      const onReady = vi.fn();

      const subscription = new RootSubscription({
        rootPath: targetDir,
        retryDelayMs: 50,
        maxRetryDelayMs: 500,
        onEvents: (events) => {
          for (const event of events) {
            observedPaths.add(event.path);
          }
        },
        onReady,
        onDroppedEvents,
        onWatchError: vi.fn(),
      });
      subscription.start();

      try {
        await vi.waitFor(
          () => {
            expect(onReady).toHaveBeenCalledTimes(1);
          },
          { timeout: TEST_TIMEOUT_MS },
        );

        await fs.rm(targetDir, { recursive: true, force: true });
        await sleep(100);
        await fs.mkdir(targetDir);

        await vi.waitFor(
          () => {
            expect(onDroppedEvents).toHaveBeenCalled();
          },
          { timeout: TEST_TIMEOUT_MS },
        );

        const recreatedFile = path.join(targetDir, "recreated.txt");
        await vi.waitFor(
          async () => {
            await fs.writeFile(recreatedFile, `${Date.now()}\n`);
            expect(observedPaths.has(recreatedFile)).toBe(true);
          },
          { timeout: TEST_TIMEOUT_MS, interval: 100 },
        );
      } finally {
        await subscription.dispose();
      }
    },
    TEST_TIMEOUT_MS,
  );

  it("warns once per outage on non-rescan callback errors, retries with backoff, and resets warning after recovery", async () => {
    const targetDir = await fs.realpath(
      await makeTempDir("bb-root-non-rescan-"),
    );
    const callbacks: Array<Parameters<(typeof parcelWatcher)["subscribe"]>[1]> =
      [];
    const unsubscribes: Array<ReturnType<typeof vi.fn<() => Promise<void>>>> =
      [];
    let failNextSubscribe = false;

    vi.spyOn(parcelWatcher, "subscribe").mockImplementation(
      async (_rootPath, callback) => {
        if (failNextSubscribe) {
          failNextSubscribe = false;
          throw new Error("transient backend unavailable");
        }
        callbacks.push(callback);
        const unsubscribe = vi.fn<() => Promise<void>>(async () => undefined);
        unsubscribes.push(unsubscribe);
        return { unsubscribe };
      },
    );

    const onEvents = vi.fn();
    const onDroppedEvents = vi.fn();
    const onWatchError = vi.fn();
    const subscription = new RootSubscription({
      rootPath: targetDir,
      retryDelayMs: 25,
      maxRetryDelayMs: 100,
      onEvents,
      onDroppedEvents,
      onWatchError,
    });
    subscription.start();

    try {
      await vi.waitFor(() => {
        expect(callbacks).toHaveLength(1);
      });

      failNextSubscribe = true;
      callbacks[0]?.(new Error("backend stream reset"), []);

      await vi.waitFor(() => {
        expect(callbacks).toHaveLength(2);
      });

      expect(onWatchError).toHaveBeenCalledTimes(1);
      expect(onWatchError).toHaveBeenCalledWith("backend stream reset");
      expect(unsubscribes[0]).toHaveBeenCalledTimes(1);
      expect(onDroppedEvents).toHaveBeenCalled();

      callbacks[1]?.(null, [
        { path: path.join(targetDir, "ok.txt"), type: "update" },
      ]);
      expect(onEvents).toHaveBeenCalledTimes(1);

      callbacks[1]?.(new Error("second outage"), []);
      await vi.waitFor(() => {
        expect(callbacks).toHaveLength(3);
      });
      expect(onWatchError).toHaveBeenCalledTimes(2);
      expect(onWatchError).toHaveBeenLastCalledWith("second outage");
      expect(unsubscribes[1]).toHaveBeenCalledTimes(1);
    } finally {
      await subscription.dispose();
    }
    expect(unsubscribes[2]).toHaveBeenCalledTimes(1);
  });
});

describe("WorkspaceStatusWatcher resilience", () => {
  it(
    "detects a repointed workspace root symlink within 2 seconds, rebinds watches, and delivers events from the new target",
    async () => {
      const baseDir = await fs.realpath(
        await makeTempDir("bb-ws-symlink-repoint-"),
      );
      const repoADir = path.join(baseDir, "repo-a");
      const repoBDir = path.join(baseDir, "repo-b");
      await fs.mkdir(repoADir, { recursive: true });
      await fs.mkdir(repoBDir, { recursive: true });
      const repoA = await initRepo(repoADir);
      const repoB = await initRepo(repoBDir);
      const workspaceLink = path.join(baseDir, "active-workspace");
      await fs.symlink(repoA, workspaceLink, "dir");

      const changes: WorkspaceStatusChangeEvent[] = [];
      const errors: WorkspaceStatusWatchError[] = [];
      const onReady = vi.fn();
      const stopWatching = watchWorkspaceStatus(workspaceLink, {
        onChange: (event) => changes.push(event),
        onReady,
        onWatchError: (error) => errors.push(error),
      });

      try {
        await vi.waitFor(
          () => {
            expect(onReady).toHaveBeenCalledTimes(1);
          },
          { timeout: TEST_TIMEOUT_MS },
        );

        const changesBeforeRepoint = changes.length;
        const tempLink = path.join(baseDir, "active-workspace-next");
        await fs.symlink(repoB, tempLink, "dir");
        await fs.rename(tempLink, workspaceLink);

        await vi.waitFor(
          () => {
            expect(changes.length).toBeGreaterThan(changesBeforeRepoint);
            expect(
              changes
                .slice(changesBeforeRepoint)
                .some((event) => event.changedPaths.includes(repoB)),
            ).toBe(true);
          },
          { timeout: 2_000, interval: 50 },
        );

        const fileInRepoB = path.join(repoB, "from-new-target.txt");
        await vi.waitFor(
          async () => {
            await fs.writeFile(fileInRepoB, `${Date.now()}\n`);
            expect(
              changes.some((event) => event.changedPaths.includes(fileInRepoB)),
            ).toBe(true);
          },
          { timeout: TEST_TIMEOUT_MS, interval: 100 },
        );
        expect(errors).toEqual([]);
      } finally {
        await stopWatching();
      }
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "detects a repointed .git symlink within 2 seconds, rebinds metadata watches, and emits a status refresh",
    async () => {
      const baseDir = await fs.realpath(
        await makeTempDir("bb-dotgit-symlink-repoint-"),
      );
      const repoDir = path.join(baseDir, "repo");
      await fs.mkdir(repoDir, { recursive: true });
      const repoPath = await initRepo(repoDir);
      const gitDirA = path.join(baseDir, "gitdir-a");
      const gitDirB = path.join(baseDir, "gitdir-b");
      const dotGitPath = path.join(repoPath, ".git");
      await fs.rename(dotGitPath, gitDirA);
      await fs.cp(gitDirA, gitDirB, { recursive: true });
      await fs.symlink(gitDirA, dotGitPath, "dir");

      const changes: WorkspaceStatusChangeEvent[] = [];
      const errors: WorkspaceStatusWatchError[] = [];
      const onReady = vi.fn();
      const stopWatching = watchWorkspaceStatus(repoPath, {
        onChange: (event) => changes.push(event),
        onReady,
        onWatchError: (error) => errors.push(error),
      });

      try {
        await vi.waitFor(
          () => {
            expect(onReady).toHaveBeenCalledTimes(1);
          },
          { timeout: TEST_TIMEOUT_MS },
        );

        const changesBeforeRepoint = changes.length;
        const tempDotGitLink = path.join(baseDir, "dotgit-next");
        await fs.symlink(gitDirB, tempDotGitLink, "dir");
        await fs.rename(tempDotGitLink, dotGitPath);

        await vi.waitFor(
          () => {
            expect(changes.length).toBeGreaterThan(changesBeforeRepoint);
          },
          { timeout: 2_000, interval: 50 },
        );

        const headInGitDirB = path.join(gitDirB, "HEAD");
        await vi.waitFor(
          async () => {
            await fs.writeFile(headInGitDirB, "ref: refs/heads/rebound\n");
            expect(
              changes.some((event) =>
                event.changedPaths.includes(headInGitDirB),
              ),
            ).toBe(true);
          },
          { timeout: TEST_TIMEOUT_MS, interval: 100 },
        );
        expect(errors).toEqual([]);
      } finally {
        await stopWatching();
      }
    },
    TEST_TIMEOUT_MS,
  );

  it("continues retrying metadata watch setup beyond 10 consecutive failures and attaches once the worktree returns", async () => {
    const repoPath = await initRepo(
      await fs.realpath(await makeTempDir("bb-metadata-retry-unbounded-")),
    );
    const gitDirPath = path.join(repoPath, ".git");
    const movedGitDir = path.join(path.dirname(repoPath), "moved-git-dir");
    await fs.rename(gitDirPath, movedGitDir);
    await fs.writeFile(gitDirPath, "not-a-valid-gitdir-pointer\n", "utf8");

    const subscribedRoots: string[] = [];
    vi.spyOn(parcelWatcher, "subscribe").mockImplementation(
      async (rootPath) => {
        subscribedRoots.push(rootPath);
        return { unsubscribe: async () => undefined };
      },
    );

    const watchErrors: WorkspaceStatusWatchError[] = [];
    const watcher = createWorkspaceStatusWatcher({
      cwd: repoPath,
      retryDelayMs: 5,
      maxRetryDelayMs: 10,
      identityProbeIntervalMs: 5_000,
      onChange: () => undefined,
      onWatchError: (error) => watchErrors.push(error),
    });
    watcher.start();

    try {
      await sleep(250);

      const metadataErrors = watchErrors.filter((error) =>
        error.message.includes("Folder metadata watch setup failed"),
      );
      expect(metadataErrors).toHaveLength(1);
      expect(subscribedRoots).toEqual([repoPath]);

      await fs.writeFile(gitDirPath, `gitdir: ${movedGitDir}\n`, "utf8");

      await vi.waitFor(
        () => {
          expect(subscribedRoots).toContain(movedGitDir);
        },
        { timeout: 2_000 },
      );
    } finally {
      await watcher.dispose();
    }
  });
});
