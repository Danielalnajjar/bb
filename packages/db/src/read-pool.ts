import { performance } from "node:perf_hooks";
import { Worker, parentPort, workerData } from "node:worker_threads";
import { createConnection, type DbConnection } from "./connection.js";
import {
  adoptWriterSnapshotVersion,
  followWriterThreadEventRewriteEpoch,
  forgetThreadEventRewriteGenerations,
  getDatabaseDataVersion,
  readThreadEventRewriteEpoch,
  readWriterSnapshotVersion,
  threadEventRewriteEpochBuffer,
  type WriterSnapshotVersion,
} from "./data/event-rewrite-generation.js";

const DB_READ_WORKER_CACHE_SIZE_KIB = 65_536;
const DB_READ_TASK_DEADLINE_MS = 30_000;
const DB_READ_WORKER_RETRY_MIN_MS = 1_000;
const DB_READ_WORKER_RETRY_MAX_MS = 60_000;
// A worker that dies sooner than this after starting counts toward the backoff.
const DB_READ_WORKER_STABLE_MS = 60_000;
const DB_READ_WORKER_MAX_OLD_GENERATION_MB = 1_024;
const DB_READ_POOL_CLOSE_TIMEOUT_MS = 5_000;
const DB_READ_SLOT_QUEUE_LIMIT = 32;

export interface DbReadHandlerContext {
  notify(event: string, payload: unknown): void;
  writer: WriterSnapshotVersion;
}

export type DbReadHandler = (
  db: DbConnection,
  args: never,
  context: DbReadHandlerContext,
) => unknown;

export type DbReadHandlers = Readonly<Record<string, DbReadHandler>>;

export interface DbReadHandlerBudget {
  /** How many workers share the cache budgets: divide them by this. */
  cacheDivisor: number;
}

export type CreateDbReadHandlers = (
  budget: DbReadHandlerBudget,
) => DbReadHandlers;

export class RawJson {
  constructor(readonly json: string) {}
}

export function rawJson(json: string): RawJson {
  return new RawJson(json);
}

interface SerializedDbReadTaskError {
  body?: unknown;
  code?: string;
  message: string;
  name: string;
  status?: number;
}

export class DbReadTaskError extends Error {
  readonly body: unknown;
  readonly code: string | undefined;
  readonly status: number | undefined;

  constructor(serialized: SerializedDbReadTaskError) {
    super(serialized.message);
    this.name = serialized.name;
    this.body = serialized.body;
    this.code = serialized.code;
    this.status = serialized.status;
  }
}

export type DbReadPoolUnavailableReason =
  | "aborted"
  | "busy"
  | "closed"
  | "deadline"
  | "restarting"
  | "worker-exited";

/** The pool could not run a task; the caller may retry it. */
export class DbReadPoolUnavailableError extends Error {
  constructor(
    message: string,
    readonly reason: DbReadPoolUnavailableReason,
  ) {
    super(message);
    this.name = "DbReadPoolUnavailableError";
  }
}

export interface DbReadRunOptions {
  affinityKey: string;
  signal?: AbortSignal;
}

export interface DbReadPool {
  run(task: string, args: unknown, options: DbReadRunOptions): Promise<string>;
  post(task: string, args: unknown, options: { affinityKey: string }): void;
  close(): Promise<void>;
}

export interface DbReadWorkerExit {
  /**
   * How long before a worker is started again; null when one starts on the
   * next task. Meanwhile new tasks run inline when this worker never started,
   * and are refused as unavailable when it had.
   */
  retryInMs: number | null;
  /** Whether the worker had said it was ready. */
  started: boolean;
}

export interface DbReadPoolOptions {
  /** Divides the cache budgets of each worker; defaults to the pool size. */
  cacheDivisor?: number;
  createHandlers: CreateDbReadHandlers;
  databasePath: string;
  db: DbConnection;
  execArgv?: readonly string[];
  onNotify?(event: string, payload: unknown): void;
  onPostError?(task: string, error: DbReadTaskError): void;
  /** Called for every worker that stops, except when the pool closes. */
  onWorkerExit?(error: Error, exit: DbReadWorkerExit): void;
  size: number;
  taskDeadlineMs?: number;
  workerUrl: URL;
}

interface DbReadWorkerRequest {
  args: unknown;
  id: number;
  /** A post's result is dropped; the worker still says when it is done. */
  post: boolean;
  task: string;
  writer: WriterSnapshotVersion;
}

type DbReadWorkerReply =
  | { kind: "ready" }
  | { id: number; json: string; kind: "result" }
  | { id: number; kind: "done" }
  | { error: SerializedDbReadTaskError; id: number; kind: "error" }
  | { event: string; kind: "notify"; payload: unknown };

interface DbReadWorkerData {
  cacheDivisor: number;
  cacheSizeKib: number;
  databasePath: string;
  rewriteEpoch: SharedArrayBuffer;
}

interface QueuedTask {
  args: unknown;
  detach(): void;
  rewriteEpoch: number;
  /** null for a post. */
  settle: { reject(error: Error): void; resolve(json: string): void } | null;
  task: string;
}

interface WorkerSlot {
  /** Armed while the worker runs a task. */
  deadline: ReturnType<typeof setTimeout> | null;
  index: number;
  /** Tasks waiting for the worker, in order; only the running one is sent. */
  queue: QueuedTask[];
  readyAt: number | null;
  retired: boolean;
  running: { id: number; queued: QueuedTask } | null;
  startup: ReturnType<typeof setTimeout> | null;
  worker: Worker;
}

function plainJson(value: unknown): unknown {
  try {
    const json = JSON.stringify(value);
    return json === undefined ? undefined : JSON.parse(json);
  } catch {
    return undefined;
  }
}

function serializeError(error: unknown): SerializedDbReadTaskError {
  if (!(error instanceof Error)) {
    return { name: "Error", message: String(error) };
  }
  const status = "status" in error ? error.status : undefined;
  const code = "code" in error ? error.code : undefined;
  const body = "body" in error ? plainJson(error.body) : undefined;
  return {
    name: error.name,
    message: error.message,
    ...(typeof status === "number" ? { status } : {}),
    ...(typeof code === "string" ? { code } : {}),
    ...(body === undefined ? {} : { body }),
  };
}

function abortedError(task: string): DbReadPoolUnavailableError {
  return new DbReadPoolUnavailableError(
    `DB read task ${task} was aborted before it ran`,
    "aborted",
  );
}

function executeTask(
  db: DbConnection,
  handlers: DbReadHandlers,
  context: DbReadHandlerContext,
  task: string,
  args: unknown,
): string {
  const handler = handlers[task];
  if (handler === undefined) {
    throw new Error(`Unknown DB read task: ${task}`);
  }
  const result = handler(db, args as never, context);
  if (result instanceof RawJson) {
    return result.json;
  }
  const json = JSON.stringify(result);
  if (json === undefined) {
    throw new Error(`DB read task ${task} returned no JSON value`);
  }
  return json;
}

function affinityHash(key: string): number {
  let hash = 0x811c9dc5;
  for (let index = 0; index < key.length; index += 1) {
    hash ^= key.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

function createInlineDbReadPool(
  options: DbReadPoolOptions,
  budget: DbReadHandlerBudget,
): DbReadPool {
  const handlers = options.createHandlers(budget);
  const notify = (event: string, payload: unknown) =>
    options.onNotify?.(event, payload);
  const execute = (task: string, args: unknown) =>
    executeTask(
      options.db,
      handlers,
      { notify, writer: readWriterSnapshotVersion(options.db) },
      task,
      args,
    );
  let closed = false;
  return {
    run(task, args, { signal }) {
      if (closed) {
        return Promise.reject(poolClosedError());
      }
      if (signal?.aborted === true) {
        return Promise.reject(abortedError(task));
      }
      try {
        return Promise.resolve(execute(task, args));
      } catch (error) {
        return Promise.reject(new DbReadTaskError(serializeError(error)));
      }
    },
    post(task, args) {
      if (closed) {
        return;
      }
      try {
        execute(task, args);
      } catch (error) {
        options.onPostError?.(task, new DbReadTaskError(serializeError(error)));
      }
    },
    close() {
      closed = true;
      return Promise.resolve();
    },
  };
}

function poolClosedError(): DbReadPoolUnavailableError {
  return new DbReadPoolUnavailableError("DB read pool is closed", "closed");
}

function startWorker(
  options: DbReadPoolOptions,
  workerData: DbReadWorkerData,
): Worker {
  const execArgv = [...(options.execArgv ?? [])];
  const resourceLimits = {
    maxOldGenerationSizeMb: DB_READ_WORKER_MAX_OLD_GENERATION_MB,
  };
  if (!options.workerUrl.pathname.endsWith(".ts")) {
    return new Worker(options.workerUrl, {
      execArgv,
      resourceLimits,
      workerData,
    });
  }
  const loadSource = `import("tsx/esm/api").then(({ register }) => { register(); return import(${JSON.stringify(options.workerUrl.href)}); });`;
  return new Worker(loadSource, {
    eval: true,
    execArgv,
    resourceLimits,
    workerData,
  });
}

function createWorkerDbReadPool(options: DbReadPoolOptions): DbReadPool {
  const slots: Array<WorkerSlot | null> = Array.from(
    { length: options.size },
    () => null,
  );
  const cacheDivisor = options.cacheDivisor ?? options.size;
  const budget: DbReadHandlerBudget = { cacheDivisor };
  const workerData: DbReadWorkerData = {
    cacheDivisor,
    cacheSizeKib: Math.floor(DB_READ_WORKER_CACHE_SIZE_KIB / cacheDivisor),
    databasePath: options.databasePath,
    rewriteEpoch: threadEventRewriteEpochBuffer(),
  };
  const deadlineMs = options.taskDeadlineMs ?? DB_READ_TASK_DEADLINE_MS;
  let nextTaskId = 1;
  let closed = false;
  const backoffs = Array.from({ length: options.size }, () => ({
    inlineUntilRetry: false,
    recentFailures: 0,
    retryStartAt: 0,
  }));
  let inline: DbReadPool | null = null;

  function inlinePool(): DbReadPool {
    inline ??= createInlineDbReadPool(options, budget);
    return inline;
  }

  function retire(slot: WorkerSlot): QueuedTask[] {
    slot.retired = true;
    if (slots[slot.index] === slot) {
      slots[slot.index] = null;
    }
    for (const timer of [slot.deadline, slot.startup]) {
      if (timer !== null) {
        clearTimeout(timer);
      }
    }
    slot.deadline = null;
    slot.startup = null;
    const running = slot.running === null ? [] : [slot.running.queued];
    slot.running = null;
    const tasks = [...running, ...slot.queue.splice(0)];
    for (const queued of tasks) {
      queued.detach();
    }
    return tasks;
  }

  function backOff(index: number, neverStarted: boolean): number {
    const backoff = backoffs[index]!;
    backoff.recentFailures += 1;
    const retryInMs = Math.min(
      DB_READ_WORKER_RETRY_MAX_MS,
      DB_READ_WORKER_RETRY_MIN_MS * 2 ** (backoff.recentFailures - 1),
    );
    backoff.retryStartAt = performance.now() + retryInMs;
    backoff.inlineUntilRetry = neverStarted;
    return retryInMs;
  }

  function runInline(tasks: readonly QueuedTask[]): void {
    for (const { args, settle, task } of tasks) {
      if (settle === null) {
        inlinePool().post(task, args, { affinityKey: "" });
      } else {
        inlinePool()
          .run(task, args, { affinityKey: "" })
          .then(settle.resolve, settle.reject);
      }
    }
  }

  function fail(slot: WorkerSlot, error: Error): void {
    if (slot.retired) {
      return;
    }
    const tasks = retire(slot);
    void slot.worker.terminate();
    const started = slot.readyAt !== null;
    const stable =
      slot.readyAt !== null &&
      performance.now() - slot.readyAt >= DB_READ_WORKER_STABLE_MS;
    if (stable) {
      backoffs[slot.index]!.recentFailures = 0;
    }
    const retryInMs = stable ? null : backOff(slot.index, !started);
    options.onWorkerExit?.(error, { retryInMs, started });
    if (!started) {
      runInline(tasks);
      return;
    }
    for (const { settle } of tasks) {
      settle?.reject(
        new DbReadPoolUnavailableError(
          `DB read worker ${slot.index} stopped: ${error.message}`,
          "worker-exited",
        ),
      );
    }
  }

  function exceedDeadline(slot: WorkerSlot): void {
    const running = slot.running;
    if (running === null) {
      return;
    }
    slot.running = null;
    running.queued.detach();
    const message = `DB read task ${running.queued.task} ran longer than ${deadlineMs} ms`;
    running.queued.settle?.reject(
      new DbReadPoolUnavailableError(message, "deadline"),
    );
    fail(slot, new Error(message));
  }

  function dispatch(slot: WorkerSlot): void {
    if (slot.retired || slot.readyAt === null || slot.running !== null) {
      return;
    }
    const queued = slot.queue.shift();
    if (queued === undefined) {
      return;
    }
    queued.detach();
    const request: DbReadWorkerRequest = {
      args: queued.args,
      id: nextTaskId,
      post: queued.settle === null,
      task: queued.task,
      writer: {
        dataVersion: getDatabaseDataVersion(options.db),
        rewriteEpoch: queued.rewriteEpoch,
      },
    };
    nextTaskId += 1;
    try {
      slot.worker.postMessage(request);
    } catch (error) {
      reject(queued, new DbReadTaskError(serializeError(error)));
      dispatch(slot);
      return;
    }
    slot.running = { id: request.id, queued };
    slot.deadline = setTimeout(() => exceedDeadline(slot), deadlineMs);
    slot.deadline.unref();
  }

  function reject(queued: QueuedTask, error: DbReadTaskError): void {
    if (queued.settle === null) {
      options.onPostError?.(queued.task, error);
    } else {
      queued.settle.reject(error);
    }
  }

  function complete(slot: WorkerSlot, id: number): QueuedTask | undefined {
    if (slot.running?.id !== id) {
      return undefined;
    }
    const { queued } = slot.running;
    slot.running = null;
    if (slot.deadline !== null) {
      clearTimeout(slot.deadline);
      slot.deadline = null;
    }
    dispatch(slot);
    return queued;
  }

  function receive(slot: WorkerSlot, reply: DbReadWorkerReply): void {
    switch (reply.kind) {
      case "ready":
        if (slot.retired) {
          return;
        }
        slot.readyAt = performance.now();
        if (slot.startup !== null) {
          clearTimeout(slot.startup);
          slot.startup = null;
        }
        inline = null;
        dispatch(slot);
        return;
      case "result":
        complete(slot, reply.id)?.settle?.resolve(reply.json);
        return;
      case "done":
        complete(slot, reply.id);
        return;
      case "error": {
        const done = complete(slot, reply.id);
        if (done !== undefined) {
          reject(done, new DbReadTaskError(reply.error));
        }
        return;
      }
      case "notify":
        options.onNotify?.(reply.event, reply.payload);
        return;
    }
  }

  function spawn(index: number): WorkerSlot | null {
    let worker: Worker;
    try {
      worker = startWorker(options, workerData);
    } catch (error) {
      options.onWorkerExit?.(
        error instanceof Error ? error : new Error(String(error)),
        { retryInMs: backOff(index, true), started: false },
      );
      return null;
    }
    const slot: WorkerSlot = {
      deadline: null,
      index,
      queue: [],
      readyAt: null,
      retired: false,
      running: null,
      startup: null,
      worker,
    };
    slot.startup = setTimeout(
      () =>
        fail(
          slot,
          new Error(
            `DB read worker ${index} did not start within ${deadlineMs} ms`,
          ),
        ),
      deadlineMs,
    );
    slot.startup.unref();
    worker.on("message", (reply: DbReadWorkerReply) => receive(slot, reply));
    worker.on("error", (error) => fail(slot, error));
    worker.on("exit", (code) =>
      fail(slot, new Error(`DB read worker ${index} exited with code ${code}`)),
    );
    slots[index] = slot;
    return slot;
  }

  /** While failed workers back off, a task runs inline or is refused. */
  function slotFor(affinityKey: string): WorkerSlot | "inline" | "restarting" {
    const index = affinityHash(affinityKey) % options.size;
    const slot = slots[index];
    if (slot !== null && slot !== undefined) {
      return slot;
    }
    const backoff = backoffs[index]!;
    if (performance.now() < backoff.retryStartAt) {
      return backoff.inlineUntilRetry ? "inline" : "restarting";
    }
    return spawn(index) ?? "inline";
  }

  function enqueue(
    slot: WorkerSlot,
    task: string,
    args: unknown,
    settle: QueuedTask["settle"],
    signal: AbortSignal | undefined,
  ): void {
    const queued: QueuedTask = {
      args,
      detach: () => {},
      rewriteEpoch: readThreadEventRewriteEpoch(),
      settle,
      task,
    };
    if (signal !== undefined) {
      const abort = () => {
        const index = slot.queue.indexOf(queued);
        if (index >= 0) {
          slot.queue.splice(index, 1);
          settle?.reject(abortedError(task));
        }
      };
      signal.addEventListener("abort", abort, { once: true });
      queued.detach = () => signal.removeEventListener("abort", abort);
    }
    slot.queue.push(queued);
    dispatch(slot);
  }

  function waitingRuns(slot: WorkerSlot): number {
    return slot.queue.filter(({ settle }) => settle !== null).length;
  }

  return {
    run(task, args, { affinityKey, signal }) {
      if (closed) {
        return Promise.reject(poolClosedError());
      }
      if (signal?.aborted === true) {
        return Promise.reject(abortedError(task));
      }
      const slot = slotFor(affinityKey);
      if (slot === "inline") {
        return inlinePool().run(task, args, { affinityKey });
      }
      if (slot === "restarting") {
        return Promise.reject(
          new DbReadPoolUnavailableError(
            "DB read worker is restarting after a failure",
            "restarting",
          ),
        );
      }
      if (waitingRuns(slot) >= DB_READ_SLOT_QUEUE_LIMIT) {
        return Promise.reject(
          new DbReadPoolUnavailableError(
            `DB read worker ${slot.index} already has ${DB_READ_SLOT_QUEUE_LIMIT} tasks waiting`,
            "busy",
          ),
        );
      }
      return new Promise<string>((resolve, reject) => {
        enqueue(slot, task, args, { reject, resolve }, signal);
      });
    },
    post(task, args, { affinityKey }) {
      if (closed) {
        return;
      }
      const slot = slotFor(affinityKey);
      if (slot === "inline") {
        inlinePool().post(task, args, { affinityKey });
        return;
      }
      if (slot === "restarting") {
        return;
      }
      enqueue(slot, task, args, null, undefined);
    },
    async close() {
      closed = true;
      const running = slots.flatMap((slot) => (slot === null ? [] : [slot]));
      for (const slot of running) {
        for (const { settle } of retire(slot)) {
          settle?.reject(poolClosedError());
        }
      }
      // A worker inside one long SQLite statement stops only when it returns.
      await Promise.race([
        Promise.all(running.map((slot) => slot.worker.terminate())),
        new Promise<void>((resolve) => {
          setTimeout(resolve, DB_READ_POOL_CLOSE_TIMEOUT_MS).unref();
        }),
      ]);
      await inline?.close();
    },
  };
}

export function createDbReadPool(options: DbReadPoolOptions): DbReadPool {
  if (!Number.isInteger(options.size) || options.size < 0) {
    throw new Error(
      `DB read pool size must be a whole number: ${options.size}`,
    );
  }
  return options.size === 0
    ? createInlineDbReadPool(options, { cacheDivisor: 1 })
    : createWorkerDbReadPool(options);
}

function parseDbReadWorkerData(data: unknown): DbReadWorkerData {
  if (
    typeof data !== "object" ||
    data === null ||
    !("databasePath" in data) ||
    typeof data.databasePath !== "string" ||
    !("cacheSizeKib" in data) ||
    typeof data.cacheSizeKib !== "number" ||
    !("cacheDivisor" in data) ||
    typeof data.cacheDivisor !== "number" ||
    !("rewriteEpoch" in data) ||
    !(data.rewriteEpoch instanceof SharedArrayBuffer)
  ) {
    throw new Error("DB read worker started without its database path");
  }
  return {
    cacheDivisor: data.cacheDivisor,
    cacheSizeKib: data.cacheSizeKib,
    databasePath: data.databasePath,
    rewriteEpoch: data.rewriteEpoch,
  };
}

export function serveDbReadWorker(createHandlers: CreateDbReadHandlers): void {
  const port = parentPort;
  if (port === null) {
    throw new Error("serveDbReadWorker must run inside a worker thread");
  }
  const data = parseDbReadWorkerData(workerData);
  followWriterThreadEventRewriteEpoch(data.rewriteEpoch);
  const db = createConnection(data.databasePath, {
    cacheSizeKib: data.cacheSizeKib,
    readonly: true,
  });
  const handlers = createHandlers({ cacheDivisor: data.cacheDivisor });
  const notify = (event: string, payload: unknown) => {
    const reply: DbReadWorkerReply = { event, kind: "notify", payload };
    port.postMessage(reply);
  };
  // A deferred transaction takes its snapshot at the first read; take it before
  // adopting the writer's versions so they are checked against this snapshot.
  const openSnapshot = db.$client.prepare(
    "SELECT 1 FROM sqlite_schema LIMIT 1",
  );
  const inSnapshot = db.$client.transaction((read: () => string) => read());
  port.on("message", (request: DbReadWorkerRequest) => {
    let reply: DbReadWorkerReply;
    try {
      const json = inSnapshot.deferred(() => {
        openSnapshot.get();
        adoptWriterSnapshotVersion(db, request.writer);
        try {
          return executeTask(
            db,
            handlers,
            { notify, writer: request.writer },
            request.task,
            request.args,
          );
        } finally {
          forgetThreadEventRewriteGenerations();
        }
      });
      reply = request.post
        ? { id: request.id, kind: "done" }
        : { id: request.id, json, kind: "result" };
    } catch (error) {
      reply = { error: serializeError(error), id: request.id, kind: "error" };
    }
    port.postMessage(reply);
  });
  const ready: DbReadWorkerReply = { kind: "ready" };
  port.postMessage(ready);
}
