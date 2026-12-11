import { Worker, parentPort, workerData } from "node:worker_threads";
import { createConnection, type DbConnection } from "./connection.js";

const DB_READ_WORKER_CACHE_SIZE_KIB = 65_536;

export interface DbReadHandlerContext {
  notify(event: string, payload: unknown): void;
}

export type DbReadHandler = (
  db: DbConnection,
  args: never,
  context: DbReadHandlerContext,
) => unknown;

export type DbReadHandlers = Readonly<Record<string, DbReadHandler>>;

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
  createHandlers(): DbReadHandlers;
  databasePath: string;
  db: DbConnection;
  execArgv?: readonly string[];
  onNotify?(event: string, payload: unknown): void;
  onPostError?(task: string, error: DbReadTaskError): void;
  size: number;
  workerUrl: URL;
}

type DbReadWorkerRequest =
  | { args: unknown; id: number; kind: "run"; task: string }
  | { args: unknown; kind: "post"; task: string };

type DbReadWorkerReply =
  | { id: number; json: string; kind: "result" }
  | {
      error: SerializedDbReadTaskError;
      id: number | null;
      kind: "error";
      task: string;
    }
  | { event: string; kind: "notify"; payload: unknown };

interface DbReadWorkerData {
  cacheSizeKib: number;
  databasePath: string;
}

interface PendingTask {
  reject(error: Error): void;
  resolve(json: string): void;
}

interface WorkerSlot {
  pending: Map<number, PendingTask>;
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

function createInlineDbReadPool(options: DbReadPoolOptions): DbReadPool {
  const handlers = options.createHandlers();
  const context: DbReadHandlerContext = {
    notify: (event, payload) => options.onNotify?.(event, payload),
  };
  let closed = false;
  return {
    run(task, args) {
      if (closed) {
        return Promise.reject(new Error("DB read pool is closed"));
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
  const workerData: DbReadWorkerData = {
    cacheSizeKib: DB_READ_WORKER_CACHE_SIZE_KIB,
    databasePath: options.databasePath,
  };
  let nextTaskId = 1;
  let closed = false;

  function fail(index: number, slot: WorkerSlot, error: Error): void {
    if (slots[index] === slot) {
      slots[index] = null;
    }
    const pending = [...slot.pending.values()];
    slot.pending.clear();
    for (const task of pending) {
      task.reject(error);
    }
  }

  function receive(slot: WorkerSlot, reply: DbReadWorkerReply): void {
    switch (reply.kind) {
      case "result": {
        const task = slot.pending.get(reply.id);
        slot.pending.delete(reply.id);
        task?.resolve(reply.json);
        return;
      }
      case "error": {
        const error = new DbReadTaskError(reply.error);
        if (reply.id === null) {
          options.onPostError?.(reply.task, error);
          return;
        }
        const task = slot.pending.get(reply.id);
        slot.pending.delete(reply.id);
        task?.reject(error);
        return;
      }
      case "notify":
        options.onNotify?.(reply.event, reply.payload);
        return;
    }
  }

  function spawn(index: number): WorkerSlot {
    const worker = startWorker(options, workerData);
    const slot: WorkerSlot = { pending: new Map(), worker };
    worker.on("message", (reply: DbReadWorkerReply) => receive(slot, reply));
    worker.on("error", (error) => fail(index, slot, error));
    worker.on("exit", (code) =>
      fail(
        index,
        slot,
        new Error(`DB read worker ${index} exited with code ${code}`),
      ),
    );
    slots[index] = slot;
    return slot;
  }

  function slotFor(affinityKey: string): WorkerSlot {
    const index = affinityHash(affinityKey) % options.size;
    return slots[index] ?? spawn(index);
  }

  return {
    run(task, args, { affinityKey }) {
      if (closed) {
        return Promise.reject(new Error("DB read pool is closed"));
      }
      const slot = slotFor(affinityKey);
      const id = nextTaskId;
      nextTaskId += 1;
      return new Promise<string>((resolve, reject) => {
        slot.pending.set(id, { reject, resolve });
        const request: DbReadWorkerRequest = { args, id, kind: "run", task };
        slot.worker.postMessage(request);
      });
    },
    post(task, args, { affinityKey }) {
      if (closed) {
        return;
      }
      const request: DbReadWorkerRequest = { args, kind: "post", task };
      slotFor(affinityKey).worker.postMessage(request);
    },
    async close() {
      closed = true;
      const running = slots.flatMap((slot) => (slot === null ? [] : [slot]));
      slots.fill(null);
      await Promise.all(running.map((slot) => slot.worker.terminate()));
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
    ? createInlineDbReadPool(options)
    : createWorkerDbReadPool(options);
}

function parseDbReadWorkerData(data: unknown): DbReadWorkerData {
  if (
    typeof data !== "object" ||
    data === null ||
    !("databasePath" in data) ||
    typeof data.databasePath !== "string" ||
    !("cacheSizeKib" in data) ||
    typeof data.cacheSizeKib !== "number"
  ) {
    throw new Error("DB read worker started without its database path");
  }
  return { cacheSizeKib: data.cacheSizeKib, databasePath: data.databasePath };
}

export function serveDbReadWorker(handlers: DbReadHandlers): void {
  const port = parentPort;
  if (port === null) {
    throw new Error("serveDbReadWorker must run inside a worker thread");
  }
  const data = parseDbReadWorkerData(workerData);
  const db = createConnection(data.databasePath, {
    cacheSizeKib: data.cacheSizeKib,
    readonly: true,
  });
  const context: DbReadHandlerContext = {
    notify(event, payload) {
      const reply: DbReadWorkerReply = { event, kind: "notify", payload };
      port.postMessage(reply);
    },
  };
  const inSnapshot = db.$client.transaction((read: () => string) => read());
  port.on("message", (request: DbReadWorkerRequest) => {
    let reply: DbReadWorkerReply | null;
    try {
      const json = inSnapshot.deferred(() =>
        executeTask(db, handlers, context, request.task, request.args),
      );
      reply =
        request.kind === "run"
          ? { id: request.id, json, kind: "result" }
          : null;
    } catch (error) {
      reply = {
        error: serializeError(error),
        id: request.kind === "run" ? request.id : null,
        kind: "error",
        task: request.task,
      };
    }
    if (reply !== null) {
      port.postMessage(reply);
    }
  });
}
