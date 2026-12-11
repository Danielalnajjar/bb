import { performance } from "node:perf_hooks";
import { Worker, parentPort, workerData } from "node:worker_threads";
import { createConnection, type DbConnection } from "./connection.js";
import {
  adoptWriterSnapshotVersion,
  followWriterThreadEventRewriteEpoch,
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

export interface DbReadHandlerContext {
  notify(event: string, payload: unknown): void;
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
  | "closed"
  | "deadline"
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

export interface DbReadPool {
  run(
    task: string,
    args: unknown,
    options: { affinityKey: string },
  ): Promise<string>;
  post(task: string, args: unknown, options: { affinityKey: string }): void;
  close(): Promise<void>;
}

export interface DbReadWorkerExit {
  /** How long new tasks run inline before a worker is started again; null when one starts on the next task. */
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
  request: DbReadWorkerRequest;
  /** null for a post. */
  settle: { reject(error: Error): void; resolve(json: string): void } | null;
}

interface WorkerSlot {
  /** Armed for the task at the head of the queue, the one the worker is running. */
  deadline: ReturnType<typeof setTimeout> | null;
  index: number;
  /** Tasks sent and not yet answered, in the order the worker runs them. */
  queue: QueuedTask[];
  readyAt: number | null;
  retired: boolean;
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
  const context: DbReadHandlerContext = {
    notify: (event, payload) => options.onNotify?.(event, payload),
  };
  let closed = false;
  return {
    run(task, args) {
      if (closed) {
        return Promise.reject(poolClosedError());
      }
      try {
        return Promise.resolve(
          executeTask(options.db, handlers, context, task, args),
        );
      } catch (error) {
        return Promise.reject(new DbReadTaskError(serializeError(error)));
      }
    },
    post(task, args) {
      if (closed) {
        return;
      }
      try {
        executeTask(options.db, handlers, context, task, args);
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
  let recentFailures = 0;
  let retryStartAt = 0;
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
    if (slot.deadline !== null) {
      clearTimeout(slot.deadline);
      slot.deadline = null;
    }
    return slot.queue.splice(0);
  }

  function backOff(): number {
    recentFailures += 1;
    const retryInMs = Math.min(
      DB_READ_WORKER_RETRY_MAX_MS,
      DB_READ_WORKER_RETRY_MIN_MS * 2 ** (recentFailures - 1),
    );
    retryStartAt = performance.now() + retryInMs;
    return retryInMs;
  }

  function fail(slot: WorkerSlot, error: Error): void {
    if (slot.retired) {
      return;
    }
    const queue = retire(slot);
    void slot.worker.terminate();
    const started = slot.readyAt !== null;
    const stable =
      slot.readyAt !== null &&
      performance.now() - slot.readyAt >= DB_READ_WORKER_STABLE_MS;
    if (stable) {
      recentFailures = 0;
    }
    const retryInMs = stable ? null : backOff();
    options.onWorkerExit?.(error, { retryInMs, started });
    if (!started) {
      // The worker never ran these: run them, in order, on the writer.
      for (const { request, settle } of queue) {
        if (settle === null) {
          inlinePool().post(request.task, request.args, { affinityKey: "" });
        } else {
          inlinePool()
            .run(request.task, request.args, { affinityKey: "" })
            .then(settle.resolve, settle.reject);
        }
      }
      return;
    }
    for (const { settle } of queue) {
      settle?.reject(
        new DbReadPoolUnavailableError(
          `DB read worker ${slot.index} stopped: ${error.message}`,
          "worker-exited",
        ),
      );
    }
  }

  function armDeadline(slot: WorkerSlot): void {
    if (slot.deadline !== null) {
      clearTimeout(slot.deadline);
      slot.deadline = null;
    }
    const head = slot.queue[0];
    if (head === undefined) {
      return;
    }
    slot.deadline = setTimeout(() => exceedDeadline(slot, head), deadlineMs);
    slot.deadline.unref();
  }

  function exceedDeadline(slot: WorkerSlot, head: QueuedTask): void {
    if (slot.readyAt === null) {
      fail(
        slot,
        new Error(
          `DB read worker ${slot.index} did not start within ${deadlineMs} ms`,
        ),
      );
      return;
    }
    slot.queue.shift();
    const message = `DB read task ${head.request.task} ran longer than ${deadlineMs} ms`;
    head.settle?.reject(new DbReadPoolUnavailableError(message, "deadline"));
    fail(slot, new Error(message));
  }

  function complete(slot: WorkerSlot, id: number): QueuedTask | undefined {
    const index = slot.queue.findIndex((queued) => queued.request.id === id);
    if (index < 0) {
      return undefined;
    }
    const [done] = slot.queue.splice(index, 1);
    if (index === 0) {
      armDeadline(slot);
    }
    return done;
  }

  function receive(slot: WorkerSlot, reply: DbReadWorkerReply): void {
    switch (reply.kind) {
      case "ready":
        slot.readyAt = performance.now();
        inline = null;
        return;
      case "result":
        complete(slot, reply.id)?.settle?.resolve(reply.json);
        return;
      case "done":
        complete(slot, reply.id);
        return;
      case "error": {
        const done = complete(slot, reply.id);
        const error = new DbReadTaskError(reply.error);
        if (done?.settle === null) {
          options.onPostError?.(done.request.task, error);
        } else {
          done?.settle.reject(error);
        }
        return;
      }
      case "notify":
        options.onNotify?.(reply.event, reply.payload);
        return;
    }
  }

  function spawn(index: number): WorkerSlot {
    const worker = startWorker(options, workerData);
    const slot: WorkerSlot = {
      deadline: null,
      index,
      queue: [],
      readyAt: null,
      retired: false,
      worker,
    };
    worker.on("message", (reply: DbReadWorkerReply) => receive(slot, reply));
    worker.on("error", (error) => fail(slot, error));
    worker.on("exit", (code) =>
      fail(slot, new Error(`DB read worker ${index} exited with code ${code}`)),
    );
    slots[index] = slot;
    return slot;
  }

  /** null while failed workers back off: the task runs inline instead. */
  function slotFor(affinityKey: string): WorkerSlot | null {
    const index = affinityHash(affinityKey) % options.size;
    const slot = slots[index];
    if (slot !== null && slot !== undefined) {
      return slot;
    }
    return performance.now() < retryStartAt ? null : spawn(index);
  }

  function send(
    slot: WorkerSlot,
    task: string,
    args: unknown,
    settle: QueuedTask["settle"],
  ): void {
    const request: DbReadWorkerRequest = {
      args,
      id: nextTaskId,
      post: settle === null,
      task,
      writer: readWriterSnapshotVersion(options.db),
    };
    nextTaskId += 1;
    slot.queue.push({ request, settle });
    if (slot.queue.length === 1) {
      armDeadline(slot);
    }
    slot.worker.postMessage(request);
  }

  return {
    run(task, args, { affinityKey }) {
      if (closed) {
        return Promise.reject(poolClosedError());
      }
      const slot = slotFor(affinityKey);
      if (slot === null) {
        return inlinePool().run(task, args, { affinityKey });
      }
      return new Promise<string>((resolve, reject) => {
        send(slot, task, args, { reject, resolve });
      });
    },
    post(task, args, { affinityKey }) {
      if (closed) {
        return;
      }
      const slot = slotFor(affinityKey);
      if (slot === null) {
        inlinePool().post(task, args, { affinityKey });
        return;
      }
      send(slot, task, args, null);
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
  const context: DbReadHandlerContext = {
    notify(event, payload) {
      const reply: DbReadWorkerReply = { event, kind: "notify", payload };
      port.postMessage(reply);
    },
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
        return executeTask(db, handlers, context, request.task, request.args);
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
