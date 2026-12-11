import fs from "node:fs";
import path from "node:path";

export const DEFAULT_IDENTITY_PROBE_INTERVAL_MS = 1_000;

export interface PathIdentity {
  lstatId: string | null;
  linkTarget: string | null;
  statId: string | null;
}

function formatStatIdentity(stat: fs.BigIntStats): string {
  return `${stat.dev}:${stat.ino}:${stat.birthtimeNs}`;
}

function readStatIdentity(targetPath: string): string | null {
  try {
    return formatStatIdentity(fs.statSync(targetPath, { bigint: true }));
  } catch {
    return null;
  }
}

export function readPathIdentity(targetPath: string): PathIdentity | null {
  let lstat: fs.BigIntStats;
  try {
    lstat = fs.lstatSync(targetPath, { bigint: true });
  } catch {
    return null;
  }

  let linkTarget: string | null = null;
  if (lstat.isSymbolicLink()) {
    try {
      linkTarget = fs.readlinkSync(targetPath);
    } catch {
      linkTarget = null;
    }
  }

  return {
    lstatId: formatStatIdentity(lstat),
    linkTarget,
    statId: readStatIdentity(targetPath),
  };
}

export function arePathIdentitiesEqual(
  left: PathIdentity | null,
  right: PathIdentity | null,
): boolean {
  if (left === right) {
    return true;
  }
  if (left === null || right === null) {
    return false;
  }
  return (
    left.lstatId === right.lstatId &&
    left.linkTarget === right.linkTarget &&
    left.statId === right.statId
  );
}

interface DirectoryReplacementMonitorArgs {
  targetPath: string;
  probeIntervalMs?: number;
  onReplaced: () => void;
}

export class DirectoryReplacementMonitor {
  private readonly targetPath: string;
  private readonly parentDir: string;
  private readonly entryName: string;
  private readonly hasParentDir: boolean;
  private readonly probeIntervalMs: number;
  private readonly onReplaced: () => void;

  private disposed = false;
  private started = false;
  private currentIdentity: PathIdentity | null = null;
  private parentWatcher: fs.FSWatcher | null = null;
  private parentIdentity: string | null = null;
  private probeTimer: ReturnType<typeof setInterval> | null = null;

  constructor(args: DirectoryReplacementMonitorArgs) {
    this.targetPath = path.resolve(args.targetPath);
    this.parentDir = path.dirname(this.targetPath);
    this.entryName = path.basename(this.targetPath);
    this.hasParentDir =
      this.parentDir !== this.targetPath && this.entryName.length > 0;
    this.probeIntervalMs =
      args.probeIntervalMs ?? DEFAULT_IDENTITY_PROBE_INTERVAL_MS;
    this.onReplaced = args.onReplaced;
  }

  start(): void {
    if (this.disposed || this.started) {
      return;
    }
    this.started = true;
    this.currentIdentity = readPathIdentity(this.targetPath);
    this.armParentWatcher();
    this.probeTimer = setInterval(() => {
      this.runProbe();
    }, this.probeIntervalMs);
    this.probeTimer.unref?.();
  }

  dispose(): void {
    this.disposed = true;
    if (this.probeTimer !== null) {
      clearInterval(this.probeTimer);
      this.probeTimer = null;
    }
    this.closeParentWatcher();
  }

  private armParentWatcher(): void {
    if (this.disposed || !this.hasParentDir || this.parentWatcher !== null) {
      return;
    }
    const parentIdentity = readStatIdentity(this.parentDir);
    if (parentIdentity === null) {
      return;
    }
    try {
      const watcher = fs.watch(this.parentDir, (_eventType, filename) => {
        if (this.disposed) {
          return;
        }
        if (filename !== null && filename !== this.entryName) {
          return;
        }
        this.checkIdentity();
      });
      watcher.on("error", () => {
        if (this.parentWatcher === watcher) {
          this.closeParentWatcher();
        }
      });
      this.parentWatcher = watcher;
      this.parentIdentity = parentIdentity;
    } catch {
      this.closeParentWatcher();
    }
  }

  private closeParentWatcher(): void {
    const watcher = this.parentWatcher;
    this.parentWatcher = null;
    this.parentIdentity = null;
    if (watcher !== null) {
      try {
        watcher.close();
      } catch {}
    }
  }

  private runProbe(): void {
    if (this.disposed) {
      return;
    }
    if (this.hasParentDir) {
      const nextParentIdentity = readStatIdentity(this.parentDir);
      if (nextParentIdentity === null) {
        if (this.parentWatcher !== null) {
          this.closeParentWatcher();
        }
      } else if (
        this.parentWatcher === null ||
        this.parentIdentity !== nextParentIdentity
      ) {
        this.closeParentWatcher();
        this.armParentWatcher();
      }
    }
    this.checkIdentity();
  }

  private checkIdentity(): void {
    if (this.disposed) {
      return;
    }
    const nextIdentity = readPathIdentity(this.targetPath);
    if (arePathIdentitiesEqual(this.currentIdentity, nextIdentity)) {
      return;
    }
    this.currentIdentity = nextIdentity;
    this.onReplaced();
  }
}
