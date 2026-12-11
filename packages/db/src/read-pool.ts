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

export interface DbReadPoolOptions {
  createHandlers: CreateDbReadHandlers;
  databasePath: string;
  db: DbConnection;
  execArgv?: readonly string[];
  onNotify?(event: string, payload: unknown): void;
  onPostError?(task: string, error: DbReadTaskError): void;
  /** Called once per run of failed starts; reads run inline until a retry. */
  onWorkerStartFailure?(error: Error, retryInMs: number): void;
  size: number;
  taskDeadlineMs?: number;
  workerUrl: URL;
}

interface DbReadWorkerRequest {
  args: unknown;
  /** null for a post, which has no reply. */
  id: number | null;
  task: string;
  writer: WriterSnapshotVersion;
}

type DbReadWorkerReply =
  | { kind: "ready" }
  | { id: number; json: string; kind: "result" }
  | {
      error: SerializedDbReadTaskError;
      id: number | null;
      kind: "error";
      task: string;
    }
  | { event: string; kind: "notify"; payload: unknown };

interface DbReadWorkerData {
  cacheDivisor: number;
  cacheSizeKib: number;
  databasePath: string;
  rewriteEpoch: SharedArrayBuffer;
}

interface PendingTask {
  deadline: ReturnType<typeof setTimeout>;
  reject(error: Error): void;
  resolve(json: string): void;
}

interface WorkerSlot {
  index: number;
  pending: Map<number, PendingTask>;
  /** Requests sent before the worker said it was ready, replayed inline if it never does. */
  unstarted: DbReadWorkerRequest[] | null;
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
  if (!options.workerUrl.pathname.endsWith(".ts")) {
    return new Worker(options.workerUrl, { execArgv, workerData });
  }
  const loadSource = `import("tsx/esm/api").then(({ register }) => { register(); return import(${JSON.stringify(options.workerUrl.href)}); });`;
  return new Worker(loadSource, { eval: true, execArgv, workerData });
}

function createWorkerDbReadPool(options: DbReadPoolOptions): DbReadPool {
  const slots: Array<WorkerSlot | null> = Array.from(
    { length: options.size },
    () => null,
  );
  const budget: DbReadHandlerBudget = { cacheDivisor: options.size };
  const workerData: DbReadWorkerData = {
    cacheDivisor: options.size,
    cacheSizeKib: Math.floor(DB_READ_WORKER_CACHE_SIZE_KIB / options.size),
    databasePath: options.databasePath,
    rewriteEpoch: threadEventRewriteEpochBuffer(),
  };
  const deadlineMs = options.taskDeadlineMs ?? DB_READ_TASK_DEADLINE_MS;
  let nextTaskId = 1;
  let closed = false;
  let failedStarts = 0;
  let retryStartAt = 0;
  let inline: DbReadPool | null = null;

  function inlinePool(): DbReadPool {
    inline ??= createInlineDbReadPool(options, budget);
    return inline;
  }

  function retire(slot: WorkerSlot): PendingTask[] {
    slot.retired = true;
    if (slots[slot.index] === slot) {
      slots[slot.index] = null;
    }
    const pending = [...slot.pending.values()];
    slot.pending.clear();
    for (const task of pending) {
      clearTimeout(task.deadline);
    }
    return pending;
  }

  function fail(slot: WorkerSlot, error: Error): void {
    if (slot.retired) {
      return;
    }
    if (slot.unstarted !== null) {
      failStart(slot, error);
      return;
    }
    for (const task of retire(slot)) {
      task.reject(
        new DbReadPoolUnavailableError(
          `DB read worker ${slot.index} stopped: ${error.message}`,
          "worker-exited",
        ),
      );
    }
  }

  function failStart(slot: WorkerSlot, error: Error): void {
    const unstarted = slot.unstarted ?? [];
    const pending = new Map(slot.pending);
    retire(slot);
    void slot.worker.terminate();
    failedStarts += 1;
    const retryInMs = Math.min(
      DB_READ_WORKER_RETRY_MAX_MS,
      DB_READ_WORKER_RETRY_MIN_MS * 2 ** (failedStarts - 1),
    );
    retryStartAt = performance.now() + retryInMs;
    if (failedStarts === 1) {
      options.onWorkerStartFailure?.(error, retryInMs);
    }
    for (const request of unstarted) {
      if (request.id === null) {
        inlinePool().post(request.task, request.args, { affinityKey: "" });
        continue;
      }
      const task = pending.get(request.id);
      if (task !== undefined) {
        inlinePool()
          .run(request.task, request.args, { affinityKey: "" })
          .then(task.resolve, task.reject);
      }
    }
  }

  function exceedDeadline(slot: WorkerSlot, id: number, task: string): void {
    if (slot.unstarted !== null) {
      failStart(
        slot,
        new Error(
          `DB read worker ${slot.index} did not start within ${deadlineMs} ms`,
        ),
      );
      return;
    }
    const late = slot.pending.get(id);
    slot.pending.delete(id);
    late?.reject(
      new DbReadPoolUnavailableError(
        `DB read task ${task} exceeded ${deadlineMs} ms`,
        "deadline",
      ),
    );
    fail(slot, new Error(`task ${task} exceeded ${deadlineMs} ms`));
    void slot.worker.terminate();
  }

  function settle(slot: WorkerSlot, id: number): PendingTask | undefined {
    const task = slot.pending.get(id);
    slot.pending.delete(id);
    if (task !== undefined) {
      clearTimeout(task.deadline);
    }
    return task;
  }

  function receive(slot: WorkerSlot, reply: DbReadWorkerReply): void {
    switch (reply.kind) {
      case "ready":
        slot.unstarted = null;
        failedStarts = 0;
        inline = null;
        return;
      case "result":
        settle(slot, reply.id)?.resolve(reply.json);
        return;
      case "error": {
        const error = new DbReadTaskError(reply.error);
        if (reply.id === null) {
          options.onPostError?.(reply.task, error);
          return;
        }
        settle(slot, reply.id)?.reject(error);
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
      index,
      pending: new Map(),
      retired: false,
      unstarted: [],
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

  /** null while failed starts back off: the task runs inline instead. */
  function slotFor(affinityKey: string): WorkerSlot | null {
    const index = affinityHash(affinityKey) % options.size;
    const slot = slots[index];
    if (slot !== null && slot !== undefined) {
      return slot;
    }
    return performance.now() < retryStartAt ? null : spawn(index);
  }

  function send(slot: WorkerSlot, request: DbReadWorkerRequest): void {
    slot.unstarted?.push(request);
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
      const id = nextTaskId;
      nextTaskId += 1;
      return new Promise<string>((resolve, reject) => {
        const deadline = setTimeout(
          () => exceedDeadline(slot, id, task),
          deadlineMs,
        );
        deadline.unref();
        slot.pending.set(id, { deadline, reject, resolve });
        send(slot, {
          args,
          id,
          task,
          writer: readWriterSnapshotVersion(options.db),
        });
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
      send(slot, {
        args,
        id: null,
        task,
        writer: readWriterSnapshotVersion(options.db),
      });
    },
    async close() {
      closed = true;
      const running = slots.flatMap((slot) => (slot === null ? [] : [slot]));
      for (const slot of running) {
        for (const task of retire(slot)) {
          task.reject(poolClosedError());
        }
      }
      await Promise.all([
        ...running.map((slot) => slot.worker.terminate()),
        inline?.close(),
      ]);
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
    let reply: DbReadWorkerReply | null;
    try {
      const json = inSnapshot.deferred(() => {
        openSnapshot.get();
        adoptWriterSnapshotVersion(db, request.writer);
        return executeTask(db, handlers, context, request.task, request.args);
      });
      reply =
        request.id === null ? null : { id: request.id, json, kind: "result" };
    } catch (error) {
      reply = {
        error: serializeError(error),
        id: request.id,
        kind: "error",
        task: request.task,
      };
    }
    if (reply !== null) {
      port.postMessage(reply);
    }
  });
  const ready: DbReadWorkerReply = { kind: "ready" };
  port.postMessage(ready);
}
