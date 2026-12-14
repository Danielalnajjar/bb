import path from "node:path";
import {
  calculateExponentialBackoffDelay,
  createDebouncedCallbackScheduler,
} from "@bb/domain";
import { DirectoryReplacementMonitor } from "./directory-replacement-monitor.js";
import {
  RootSubscription,
  type ParcelWatcherEventBatch,
} from "./root-subscription.js";
import { pathExists } from "./path-exists.js";
import { toWatchErrorMessage } from "./watch-error.js";
import {
  canonicalizePath,
  changesIgnoreRules,
  collectWorkspaceStatusChanges,
  findGitWorkTree,
  resolveMetadataWatchSpecs,
  type GitWorkTree,
  type WatchSubscriptionSpec,
} from "./watch-specs.js";
import {
  WORKSPACE_STATUS_WATCH_CHANGE_KINDS,
  type WorkspaceStatusWatchChangeKind,
  type WorkspaceStatusWatchArgs,
  type WorkspaceStatusWatchError,
} from "./watch-status-types.js";
import {
  resolveWorkspaceRootIgnores,
  type IgnoredPathFilter,
} from "./workspace-root-ignores.js";

const WORKSPACE_STATUS_WATCH_DEBOUNCE_MS = 75;
const WORKSPACE_STATUS_WATCH_MAX_WAIT_MS = 500;
const WORKSPACE_STATUS_WATCH_RETRY_DELAY_MS = 250;
const WORKSPACE_STATUS_WATCH_MAX_RETRY_DELAY_MS = 30_000;

interface WorkspaceStatusWatcherArgs extends WorkspaceStatusWatchArgs {
  cwd: string;
  debounceMs: number;
  identityProbeIntervalMs?: number;
  maxRetryDelayMs: number;
  maxWaitMs: number;
  retryDelayMs: number;
}

function createWorkspaceStatusCallbackError(
  cwd: string,
  error: unknown,
): WorkspaceStatusWatchError {
  return {
    message: `Folder status callback failed: ${toWatchErrorMessage(error)}`,
    rootPath: cwd,
  };
}

function isPathInsideDotGit(cwd: string, candidatePath: string): boolean {
  const relativePath = path.relative(cwd, candidatePath);
  return relativePath === ".git" || relativePath.startsWith(`.git${path.sep}`);
}

class WorkspaceStatusWatcher {
  private readonly changedPaths = new Set<string>();
  private readonly changeKinds = new Set<WorkspaceStatusWatchChangeKind>();
  private readonly configuredCwd: string;
  private disposed = false;
  private gitWorkTree: GitWorkTree | null = null;
  private hasEmittedReady = false;
  private ignoredPathFilter: IgnoredPathFilter | null = null;
  private layoutGeneration = 0;
  private metadataRetryAttempt = 0;
  private metadataRetryWarned = false;
  private metadataStartRetryTimer: ReturnType<typeof setTimeout> | null = null;
  private initialStart: Promise<void> | null = null;
  private gitWorkspacePromotion: Promise<void> | null = null;
  private rebindInFlight: Promise<void> | null = null;
  private rebindPending = false;
  private workspaceRootMonitor: DirectoryReplacementMonitor | null = null;
  private dotGitMonitor: DirectoryReplacementMonitor | null = null;
  private readonly subscriptions = new Map<string, RootSubscription>();
  private readonly changeScheduler;

  constructor(private readonly args: WorkspaceStatusWatcherArgs) {
    this.configuredCwd = path.resolve(args.cwd);
    this.changeScheduler = createDebouncedCallbackScheduler({
      debounceMs: args.debounceMs,
      maxWaitMs: args.maxWaitMs,
      onFlush: () => {
        if (this.disposed) {
          return;
        }
        try {
          const changedPaths = Array.from(this.changedPaths).sort();
          const changeKinds = Array.from(this.changeKinds);
          this.changedPaths.clear();
          this.changeKinds.clear();
          if (changedPaths.length === 0 || changeKinds.length === 0) {
            return;
          }
          this.args.onChange({
            changedPaths,
            changeKinds,
          });
        } catch (error) {
          this.args.onWatchError(
            createWorkspaceStatusCallbackError(this.args.cwd, error),
          );
        }
      },
    });
  }

  start(): void {
    if (this.disposed || this.initialStart !== null) {
      return;
    }
    this.startWorkspaceRootMonitor();
    const startTask = this.startAsync().finally(() => {
      if (this.initialStart === startTask) {
        this.initialStart = null;
      }
    });
    this.initialStart = startTask;
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    this.rebindPending = false;
    this.stopWorkspaceRootMonitor();
    this.stopDotGitMonitor();
    this.changeScheduler.dispose();
    this.changedPaths.clear();
    this.changeKinds.clear();
    this.clearMetadataRetryTimer();
    await this.disposeAllSubscriptions();
    await Promise.all([
      this.initialStart,
      this.rebindInFlight,
      this.gitWorkspacePromotion,
    ]);
    await this.disposeAllSubscriptions();
  }

  private clearMetadataRetryTimer(): void {
    if (this.metadataStartRetryTimer !== null) {
      clearTimeout(this.metadataStartRetryTimer);
      this.metadataStartRetryTimer = null;
    }
  }

  private async disposeAllSubscriptions(): Promise<void> {
    const activeSubscriptions = [...this.subscriptions.values()];
    this.subscriptions.clear();
    await Promise.all(
      activeSubscriptions.map((subscription) => subscription.dispose()),
    );
  }

  private startWorkspaceRootMonitor(): void {
    if (this.disposed || this.workspaceRootMonitor !== null) {
      return;
    }
    const monitor = new DirectoryReplacementMonitor({
      targetPath: this.configuredCwd,
      probeIntervalMs: this.args.identityProbeIntervalMs,
      onReplaced: () => {
        this.requestRebind();
      },
    });
    this.workspaceRootMonitor = monitor;
    monitor.start();
  }

  private stopWorkspaceRootMonitor(): void {
    this.workspaceRootMonitor?.dispose();
    this.workspaceRootMonitor = null;
  }

  private resolveDotGitMonitorPath(gitWorkTree: GitWorkTree | null): string {
    if (gitWorkTree && gitWorkTree.prefix.length > 0) {
      return path.join(gitWorkTree.workTreePath, ".git");
    }
    return path.join(this.configuredCwd, ".git");
  }

  private startDotGitMonitor(targetPath: string): void {
    if (this.disposed || this.dotGitMonitor !== null) {
      return;
    }
    const monitor = new DirectoryReplacementMonitor({
      targetPath,
      probeIntervalMs: this.args.identityProbeIntervalMs,
      onReplaced: () => {
        this.requestRebind();
      },
    });
    this.dotGitMonitor = monitor;
    monitor.start();
  }

  private stopDotGitMonitor(): void {
    this.dotGitMonitor?.dispose();
    this.dotGitMonitor = null;
  }

  private requestRebind(): void {
    if (this.disposed) {
      return;
    }
    this.rebindPending = true;
    if (this.rebindInFlight !== null) {
      return;
    }
    const task = this.drainRebindsAsync().finally(() => {
      if (this.rebindInFlight === task) {
        this.rebindInFlight = null;
      }
    });
    this.rebindInFlight = task;
  }

  private async drainRebindsAsync(): Promise<void> {
    await this.initialStart;
    await this.gitWorkspacePromotion;
    while (this.rebindPending && !this.disposed) {
      this.rebindPending = false;
      await this.rebindOnceAsync();
    }
  }

  private async rebindOnceAsync(): Promise<void> {
    this.layoutGeneration += 1;
    this.clearMetadataRetryTimer();
    this.metadataRetryAttempt = 0;
    this.metadataRetryWarned = false;
    this.stopDotGitMonitor();
    await this.disposeAllSubscriptions();
    if (this.disposed) {
      return;
    }
    const rootPath = await canonicalizePath(this.args.cwd);
    if (this.disposed) {
      return;
    }
    let gitDiscoveryFailed = false;
    try {
      this.gitWorkTree = await findGitWorkTree(this.args.cwd);
    } catch (error) {
      this.gitWorkTree = null;
      gitDiscoveryFailed = true;
      this.reportGitDiscoveryFailure(error);
    }
    if (this.disposed) {
      return;
    }
    const hasDotGitEntry =
      this.gitWorkTree !== null ||
      (await pathExists(path.join(this.args.cwd, ".git")));
    if (this.disposed) {
      return;
    }
    if (hasDotGitEntry) {
      this.startDotGitMonitor(this.resolveDotGitMonitorPath(this.gitWorkTree));
    }
    await this.startWorkspaceRootWatchSubscriptionAsync(rootPath);
    if (this.disposed) {
      return;
    }
    if (hasDotGitEntry || gitDiscoveryFailed) {
      await this.startMetadataWatchSubscriptionsAsync();
    }
    if (this.disposed) {
      return;
    }
    this.queueConservativeWorkspaceStatusChange({
      kind: "workspace-root",
      rootPath,
    });
  }

  private async startAsync(): Promise<void> {
    const rootPath = await canonicalizePath(this.args.cwd);
    if (this.disposed) {
      return;
    }
    let gitDiscoveryFailed = false;
    try {
      this.gitWorkTree = await findGitWorkTree(this.args.cwd);
    } catch (error) {
      gitDiscoveryFailed = true;
      this.reportGitDiscoveryFailure(error);
    }
    if (this.disposed) {
      return;
    }
    const hasDotGitEntry =
      this.gitWorkTree !== null ||
      (await pathExists(path.join(this.args.cwd, ".git")));
    if (this.disposed) {
      return;
    }
    if (hasDotGitEntry) {
      this.startDotGitMonitor(this.resolveDotGitMonitorPath(this.gitWorkTree));
    }
    await this.startWorkspaceRootWatchSubscriptionAsync(rootPath);
    if (this.disposed) {
      return;
    }
    if (hasDotGitEntry || gitDiscoveryFailed) {
      this.startMetadataWatchSubscriptions();
    }
  }

  private reportGitDiscoveryFailure(error: unknown): void {
    this.args.onWatchError({
      message: `Folder Git repository discovery failed: ${toWatchErrorMessage(error)}`,
      rootPath: this.args.cwd,
    });
  }

  private startWorkspaceRootWatchSubscription(rootPath: string): void {
    void this.startWorkspaceRootWatchSubscriptionAsync(rootPath);
  }

  private async startWorkspaceRootWatchSubscriptionAsync(
    rootPath: string,
  ): Promise<void> {
    if (this.disposed || this.subscriptions.has(rootPath)) {
      return;
    }
    const layoutGeneration = this.layoutGeneration;
    const { failures, ignore, ignoredPathFilter } =
      await resolveWorkspaceRootIgnores({
        cwd: this.args.cwd,
        gitWorkTreePrefix: this.gitWorkTree?.prefix ?? null,
        rootPath,
      });
    if (this.disposed || layoutGeneration !== this.layoutGeneration) {
      return;
    }
    for (const failure of failures) {
      this.args.onWatchError({
        message: `Folder root ignore discovery failed: ${failure}`,
        rootPath,
      });
    }
    this.ignoredPathFilter = ignoredPathFilter;
    this.startWatchSubscription({
      kind: "workspace-root",
      options: { ignore },
      rootPath,
    });
  }

  private startWatchSubscription(spec: WatchSubscriptionSpec): void {
    if (this.disposed || this.subscriptions.has(spec.rootPath)) {
      return;
    }
    const isSameAsConfiguredCwd =
      spec.kind === "workspace-root" &&
      path.resolve(spec.rootPath) === this.configuredCwd;
    const subscription = new RootSubscription({
      rootPath: spec.rootPath,
      monitorPathReplacement: !isSameAsConfiguredCwd,
      identityProbeIntervalMs: this.args.identityProbeIntervalMs,
      subscribeOptions: spec.options,
      retryDelayMs: this.args.retryDelayMs,
      maxRetryDelayMs: this.args.maxRetryDelayMs,
      onEvents: (events) => {
        void this.handleWorkspaceEvents(spec, events);
      },
      onReady:
        spec.kind === "workspace-root" && this.args.onReady
          ? () => {
              if (this.hasEmittedReady) {
                return;
              }
              this.hasEmittedReady = true;
              this.args.onReady?.();
            }
          : undefined,
      onDroppedEvents: () => {
        this.queueConservativeWorkspaceStatusChange(spec);
      },
      onWatchError: (message) => {
        this.args.onWatchError({ message, rootPath: spec.rootPath });
      },
    });
    this.subscriptions.set(spec.rootPath, subscription);
    subscription.start();
  }

  private async handleWorkspaceEvents(
    spec: WatchSubscriptionSpec,
    events: ParcelWatcherEventBatch,
  ): Promise<void> {
    if (events.length === 0) {
      return;
    }
    if (changesIgnoreRules({ events, spec })) {
      this.ignoredPathFilter?.forgetLateClassifications();
    }
    const changeEvent = collectWorkspaceStatusChanges({ events, spec });
    if (!changeEvent) {
      return;
    }
    const changedPaths =
      spec.kind === "workspace-root" && this.ignoredPathFilter
        ? await this.ignoredPathFilter.dropIgnoredPaths(
            changeEvent.changedPaths,
          )
        : changeEvent.changedPaths;
    if (this.disposed || changedPaths.length === 0) {
      return;
    }
    for (const changedPath of changedPaths) {
      this.changedPaths.add(changedPath);
    }
    for (const changeKind of changeEvent.changeKinds) {
      this.changeKinds.add(changeKind);
    }
    const repositoryCreated =
      spec.kind === "workspace-root" &&
      spec.options?.ignore?.includes(".git") !== true &&
      changedPaths.some((changedPath) =>
        isPathInsideDotGit(spec.rootPath, changedPath),
      );
    if (repositoryCreated) {
      this.changeKinds.add("workspace-git-repository-created");
      this.promoteToGitWorkspace(spec.rootPath);
    }
    this.changeScheduler.schedule();
  }

  private promoteToGitWorkspace(rootPath: string): void {
    if (
      this.disposed ||
      this.gitWorkTree?.prefix === "" ||
      this.gitWorkspacePromotion !== null
    ) {
      return;
    }
    const promotion = this.promoteToGitWorkspaceAsync(rootPath).finally(() => {
      if (this.gitWorkspacePromotion === promotion) {
        this.gitWorkspacePromotion = null;
      }
    });
    this.gitWorkspacePromotion = promotion;
  }

  private async promoteToGitWorkspaceAsync(rootPath: string): Promise<void> {
    let gitWorkTree: GitWorkTree | null;
    try {
      gitWorkTree = await findGitWorkTree(this.args.cwd);
    } catch (error) {
      this.reportGitDiscoveryFailure(error);
      return;
    }
    if (
      !gitWorkTree ||
      gitWorkTree.workTreePath === this.gitWorkTree?.workTreePath
    ) {
      return;
    }
    this.layoutGeneration += 1;
    this.clearMetadataRetryTimer();
    this.metadataRetryAttempt = 0;
    this.metadataRetryWarned = false;
    this.stopDotGitMonitor();
    await this.disposeAllSubscriptions();
    if (this.disposed) {
      return;
    }
    this.gitWorkTree = gitWorkTree;
    this.startDotGitMonitor(this.resolveDotGitMonitorPath(gitWorkTree));
    this.startWorkspaceRootWatchSubscription(rootPath);
    this.startMetadataWatchSubscriptions();
  }

  private queueConservativeWorkspaceStatusChange(
    spec: WatchSubscriptionSpec,
  ): void {
    this.changedPaths.add(spec.rootPath);
    for (const changeKind of WORKSPACE_STATUS_WATCH_CHANGE_KINDS) {
      this.changeKinds.add(changeKind);
    }
    this.changeScheduler.schedule();
  }

  private scheduleMetadataWatchRetry(): void {
    if (this.disposed || this.metadataStartRetryTimer !== null) {
      return;
    }
    if (!this.metadataRetryWarned) {
      this.metadataRetryWarned = true;
      this.args.onWatchError({
        message:
          "Folder metadata watch setup failed (the worktree or .git directory may be missing); retrying with backoff",
        rootPath: this.args.cwd,
      });
    }
    this.metadataRetryAttempt += 1;
    this.metadataStartRetryTimer = setTimeout(
      () => {
        this.metadataStartRetryTimer = null;
        this.startMetadataWatchSubscriptions();
      },
      calculateExponentialBackoffDelay({
        attempt: this.metadataRetryAttempt,
        baseDelayMs: this.args.retryDelayMs,
        maxDelayMs: this.args.maxRetryDelayMs,
      }),
    );
  }

  private startMetadataWatchSubscriptions(
    metadataSpecs?: WatchSubscriptionSpec[] | null,
  ): void {
    void this.startMetadataWatchSubscriptionsAsync(metadataSpecs);
  }

  private async startMetadataWatchSubscriptionsAsync(
    metadataSpecs?: WatchSubscriptionSpec[] | null,
  ): Promise<void> {
    const layoutGeneration = this.layoutGeneration;
    try {
      const resolvedMetadataSpecs =
        metadataSpecs ?? (await resolveMetadataWatchSpecs(this.args.cwd));
      if (this.disposed || layoutGeneration !== this.layoutGeneration) {
        return;
      }
      if (!resolvedMetadataSpecs) {
        this.scheduleMetadataWatchRetry();
        return;
      }
      this.metadataRetryAttempt = 0;
      this.metadataRetryWarned = false;
      for (const spec of resolvedMetadataSpecs) {
        this.startWatchSubscription(spec);
      }
    } catch {
      if (this.disposed || layoutGeneration !== this.layoutGeneration) {
        return;
      }
      this.scheduleMetadataWatchRetry();
    }
  }
}

export function createWorkspaceStatusWatcher(
  args: WorkspaceStatusWatchArgs & {
    cwd: string;
    identityProbeIntervalMs?: number;
    maxRetryDelayMs?: number;
    retryDelayMs?: number;
  },
): WorkspaceStatusWatcher {
  return new WorkspaceStatusWatcher({
    cwd: args.cwd,
    debounceMs: WORKSPACE_STATUS_WATCH_DEBOUNCE_MS,
    identityProbeIntervalMs: args.identityProbeIntervalMs,
    maxRetryDelayMs:
      args.maxRetryDelayMs ?? WORKSPACE_STATUS_WATCH_MAX_RETRY_DELAY_MS,
    maxWaitMs: WORKSPACE_STATUS_WATCH_MAX_WAIT_MS,
    onChange: args.onChange,
    onReady: args.onReady,
    onWatchError: args.onWatchError,
    retryDelayMs: args.retryDelayMs ?? WORKSPACE_STATUS_WATCH_RETRY_DELAY_MS,
  });
}
