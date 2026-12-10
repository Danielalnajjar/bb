import { calculateExponentialBackoffDelay } from "@bb/domain";
import { DirectoryReplacementMonitor } from "./directory-replacement-monitor.js";
import {
  getParcelWatcherBackend,
  type ParcelAsyncSubscription,
  type ParcelWatcherError,
  type ParcelWatcherEventBatch,
  type ParcelWatcherSubscribeOptions,
  withNativeParcelBackend,
} from "./parcel-watcher-backend.js";
import { pathExists } from "./path-exists.js";
import {
  isEventsDroppedMessage,
  isRescanRequiredMessage,
} from "./watch-recovery.js";
import {
  describeSubscribeFailure,
  toWatchErrorMessage,
} from "./watch-error.js";

export type { ParcelWatcherEventBatch } from "./parcel-watcher-backend.js";

interface RootSubscriptionArgs {
  rootPath: string;
  monitorPathReplacement?: boolean;
  identityProbeIntervalMs?: number;
  subscribeOptions?: ParcelWatcherSubscribeOptions;
  retryDelayMs: number;
  maxRetryDelayMs: number;
  onEvents: (events: ParcelWatcherEventBatch) => void;
  onReady?: () => void;
  onDroppedEvents: () => void;
  onWatchError: (message: string) => void;
}

export class RootSubscription {
  private disposed = false;
  private generation = 0;
  private hasBeenReady = false;
  private subscription: ParcelAsyncSubscription | null = null;
  private replacementMonitor: DirectoryReplacementMonitor | null = null;
  private retryAttempt = 0;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private warned = false;
  private recoveryPending = false;
  private readonly pendingStarts = new Map<Promise<void>, AbortController>();
  private readonly pendingStops = new Set<Promise<void>>();

  constructor(private readonly args: RootSubscriptionArgs) {}

  start(): void {
    if (this.disposed) {
      return;
    }
    this.ensureReplacementMonitorStarted();
    const controller = new AbortController();
    const pendingStart = this.startAsync(controller.signal).finally(() => {
      this.pendingStarts.delete(pendingStart);
    });
    this.pendingStarts.set(pendingStart, controller);
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    this.generation += 1;
    this.replacementMonitor?.dispose();
    this.replacementMonitor = null;
    if (this.retryTimer !== null) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
    for (const controller of this.pendingStarts.values()) {
      controller.abort();
    }
    if (this.subscription !== null) {
      const subscription = this.subscription;
      this.subscription = null;
      this.stopSubscription(subscription);
    }
    await Promise.all([...this.pendingStarts.keys()]);
    await this.awaitPendingStops();
  }

  private ensureReplacementMonitorStarted(): void {
    if (
      this.disposed ||
      this.replacementMonitor !== null ||
      this.args.monitorPathReplacement === false
    ) {
      return;
    }
    const monitor = new DirectoryReplacementMonitor({
      targetPath: this.args.rootPath,
      probeIntervalMs: this.args.identityProbeIntervalMs,
      onReplaced: () => {
        this.handlePathReplaced();
      },
    });
    this.replacementMonitor = monitor;
    monitor.start();
  }

  private handlePathReplaced(): void {
    if (this.disposed) {
      return;
    }
    this.generation += 1;
    const hadActiveSubscription = this.subscription !== null;
    if (this.subscription !== null) {
      const subscription = this.subscription;
      this.subscription = null;
      this.stopSubscription(subscription);
    }
    for (const controller of this.pendingStarts.values()) {
      controller.abort();
    }
    if (this.retryTimer !== null) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
    this.retryAttempt = 0;
    if (hadActiveSubscription || this.hasBeenReady) {
      this.recoveryPending = true;
    }
    if (hadActiveSubscription) {
      this.args.onDroppedEvents();
    }
    this.start();
  }

  private async awaitPendingStops(): Promise<void> {
    while (this.pendingStops.size > 0) {
      await Promise.all([...this.pendingStops]);
    }
  }

  private stopSubscription(subscription: ParcelAsyncSubscription): void {
    const pendingStop = subscription
      .unsubscribe()
      .catch(() => {})
      .finally(() => {
        this.pendingStops.delete(pendingStop);
      });
    this.pendingStops.add(pendingStop);
  }

  private reportWatchError(message: string): void {
    if (this.warned) {
      return;
    }
    this.warned = true;
    this.args.onWatchError(message);
  }

  private scheduleRetry(): void {
    if (
      this.disposed ||
      this.retryTimer !== null ||
      this.subscription !== null
    ) {
      return;
    }
    this.retryAttempt += 1;
    this.retryTimer = setTimeout(
      () => {
        this.retryTimer = null;
        this.start();
      },
      calculateExponentialBackoffDelay({
        attempt: this.retryAttempt,
        baseDelayMs: this.args.retryDelayMs,
        maxDelayMs: this.args.maxRetryDelayMs,
      }),
    );
  }

  private handleRecoverableSubscriptionFailure(): void {
    if (this.subscription !== null) {
      const subscription = this.subscription;
      this.subscription = null;
      this.stopSubscription(subscription);
    }
    this.scheduleRetry();
  }

  private async startAsync(signal: AbortSignal): Promise<void> {
    const attemptGeneration = this.generation;
    if (
      this.disposed ||
      this.subscription !== null ||
      attemptGeneration !== this.generation
    ) {
      return;
    }

    this.ensureReplacementMonitorStarted();

    if (!(await pathExists(this.args.rootPath))) {
      if (this.disposed || attemptGeneration !== this.generation) {
        return;
      }
      this.reportWatchError(
        `Watched path does not exist yet: ${this.args.rootPath}`,
      );
      this.scheduleRetry();
      return;
    }
    if (this.disposed || attemptGeneration !== this.generation) {
      return;
    }

    try {
      let recoverableFailureObserved = false;
      const subscription = await getParcelWatcherBackend().subscribe(
        this.args.rootPath,
        (error: ParcelWatcherError, events: ParcelWatcherEventBatch) => {
          if (
            this.disposed ||
            attemptGeneration !== this.generation ||
            recoverableFailureObserved
          ) {
            return;
          }
          if (error) {
            const message = toWatchErrorMessage(error);
            if (isEventsDroppedMessage(message)) {
              this.args.onDroppedEvents();
              return;
            }
            recoverableFailureObserved = true;
            this.recoveryPending = true;
            if (!isRescanRequiredMessage(message)) {
              this.reportWatchError(message);
            }
            this.args.onDroppedEvents();
            this.handleRecoverableSubscriptionFailure();
            return;
          }
          this.args.onEvents(events);
        },
        withNativeParcelBackend(
          this.args.subscribeOptions ?? {},
          process.platform,
        ),
        signal,
      );
      if (
        this.disposed ||
        attemptGeneration !== this.generation ||
        recoverableFailureObserved
      ) {
        this.stopSubscription(subscription);
        return;
      }
      this.warned = false;
      this.retryAttempt = 0;
      this.subscription = subscription;
      this.hasBeenReady = true;
      if (this.recoveryPending) {
        this.recoveryPending = false;
        this.args.onDroppedEvents();
      } else {
        this.args.onReady?.();
      }
    } catch (error) {
      if (this.disposed || attemptGeneration !== this.generation) {
        return;
      }
      this.reportWatchError(
        describeSubscribeFailure(toWatchErrorMessage(error)),
      );
      this.scheduleRetry();
    }
  }
}
