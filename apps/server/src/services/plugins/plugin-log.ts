import { appendFile, mkdir, readFile, rename, stat } from "node:fs/promises";
import { join } from "node:path";
import type { ServerLogger } from "../../types.js";
import { pluginDirectory } from "./plugin-directory.js";

const PLUGIN_LOG_MAX_BYTES = 5 * 1024 * 1024;
const PLUGIN_LOG_FILE = "plugin.log";
const PLUGIN_LOG_ROTATED_FILE = "plugin.log.1";

type PluginLogLevel = "debug" | "info" | "warn" | "error";

export type PluginEventLog = Record<
  PluginLogLevel,
  (pluginId: string, message: string, error?: unknown) => void
>;

interface PluginLogWriterState {
  approxBytes: number | null;
  dirEnsured: boolean;
  flushing: Promise<void> | null;
  pending: string[];
}

const MAX_CACHED_WRITERS = 256;
const writersByKey = new Map<string, PluginLogWriterState>();

function writerKey(dataDir: string, pluginId: string): string {
  return `${dataDir}\0${pluginId}`;
}

function evictIdleWriters(): void {
  if (writersByKey.size <= MAX_CACHED_WRITERS) return;
  for (const [key, state] of writersByKey) {
    if (writersByKey.size <= MAX_CACHED_WRITERS) break;
    if (state.flushing === null && state.pending.length === 0) {
      writersByKey.delete(key);
    }
  }
}

function getWriterState(
  dataDir: string,
  pluginId: string,
): PluginLogWriterState {
  const key = writerKey(dataDir, pluginId);
  let state = writersByKey.get(key);
  if (state === undefined) {
    state = {
      approxBytes: null,
      dirEnsured: false,
      flushing: null,
      pending: [],
    };
    writersByKey.set(key, state);
    evictIdleWriters();
  }
  return state;
}

async function drainWriter(
  dataDir: string,
  pluginId: string,
  state: PluginLogWriterState,
): Promise<void> {
  const dir = pluginDirectory(dataDir, pluginId, "logs");
  const file = join(dir, PLUGIN_LOG_FILE);
  const rotated = join(dir, PLUGIN_LOG_ROTATED_FILE);
  try {
    while (state.pending.length > 0) {
      const batch = state.pending.splice(0, state.pending.length);
      const chunk = batch.join("");
      if (!state.dirEnsured) {
        await mkdir(dir, { recursive: true });
        state.dirEnsured = true;
      }
      if (state.approxBytes === null) {
        try {
          state.approxBytes = (await stat(file)).size;
        } catch {
          state.approxBytes = 0;
        }
      }
      if (state.approxBytes > PLUGIN_LOG_MAX_BYTES) {
        try {
          await rename(file, rotated);
          state.approxBytes = 0;
        } catch {
          state.approxBytes = null;
        }
      }
      try {
        await appendFile(file, chunk, "utf8");
        if (state.approxBytes !== null) {
          state.approxBytes += Buffer.byteLength(chunk, "utf8");
        }
      } catch {
        state.dirEnsured = false;
        state.approxBytes = null;
        await mkdir(dir, { recursive: true });
        state.dirEnsured = true;
        await appendFile(file, chunk, "utf8");
        state.approxBytes = Buffer.byteLength(chunk, "utf8");
      }
    }
  } catch {
    state.dirEnsured = false;
    state.approxBytes = null;
  } finally {
    state.flushing = null;
    if (state.pending.length > 0) {
      scheduleDrain(dataDir, pluginId, state);
    }
  }
}

function scheduleDrain(
  dataDir: string,
  pluginId: string,
  state: PluginLogWriterState,
): void {
  if (state.flushing !== null) return;
  state.flushing = Promise.resolve().then(() =>
    drainWriter(dataDir, pluginId, state),
  );
}

function enqueuePluginLogLine(
  dataDir: string,
  pluginId: string,
  level: PluginLogLevel,
  message: string,
  stack: string | null,
): void {
  try {
    const line = JSON.stringify({
      ts: Date.now(),
      level,
      message,
      ...(stack === null ? {} : { stack }),
    });
    const state = getWriterState(dataDir, pluginId);
    state.pending.push(`${line}\n`);
    scheduleDrain(dataDir, pluginId, state);
  } catch {}
}

async function flushPluginLog(
  dataDir: string,
  pluginId: string,
): Promise<void> {
  const state = writersByKey.get(writerKey(dataDir, pluginId));
  if (state === undefined) return;
  while (state.flushing !== null || state.pending.length > 0) {
    if (state.flushing === null) {
      scheduleDrain(dataDir, pluginId, state);
    }
    await state.flushing;
  }
}

export function createPluginEventLog(args: {
  dataDir: string;
  logger: ServerLogger;
}): PluginEventLog {
  function emit(level: PluginLogLevel) {
    return (pluginId: string, message: string, error?: unknown): void => {
      const line = `[plugin:${pluginId}] ${message}`;
      if (error === undefined) args.logger[level](line);
      else args.logger[level]({ err: error }, line);
      enqueuePluginLogLine(
        args.dataDir,
        pluginId,
        level,
        message,
        error instanceof Error && typeof error.stack === "string"
          ? error.stack
          : null,
      );
    };
  }
  return {
    debug: emit("debug"),
    info: emit("info"),
    warn: emit("warn"),
    error: emit("error"),
  };
}

export function logPluginBuildWarnings(args: {
  pluginLog: PluginEventLog;
  pluginId: string;
  warnings: readonly string[];
}): void {
  for (const warning of args.warnings) {
    args.pluginLog.warn(args.pluginId, warning);
  }
}

function splitLines(content: string): string[] {
  return content.split("\n").filter((line) => line.length > 0);
}

export async function readPluginLogTail(
  dataDir: string,
  pluginId: string,
  tail: number,
): Promise<string[]> {
  await flushPluginLog(dataDir, pluginId);
  const dir = pluginDirectory(dataDir, pluginId, "logs");
  const lines: string[] = [];
  for (const name of [PLUGIN_LOG_ROTATED_FILE, PLUGIN_LOG_FILE]) {
    try {
      lines.push(...splitLines(await readFile(join(dir, name), "utf8")));
    } catch {}
  }
  return tail <= 0 ? [] : lines.slice(-tail);
}
