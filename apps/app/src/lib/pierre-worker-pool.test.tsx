// @vitest-environment jsdom
import { defaultResolvedCodeTheme } from "@bb/domain";
import { resolveTheme } from "@pierre/diffs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { applyResolvedCodeTheme } from "./code-theme";

const worker = vi.hoisted(() => ({
  getOrCreate: vi.fn(),
  terminate: vi.fn(),
}));

vi.mock("@pierre/diffs/worker", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@pierre/diffs/worker")>();
  return {
    ...actual,
    getOrCreateWorkerPoolSingleton: worker.getOrCreate,
    terminateWorkerPoolSingleton: worker.terminate,
  };
});

const {
  DIFF_WORKER_IDLE_TTL_MS,
  acquirePierreWorkerPool,
  releasePierreWorkerPool,
} = await import("./pierre-worker-pool");

const DEFAULT_THEME = {
  dark: defaultResolvedCodeTheme.dark,
  light: defaultResolvedCodeTheme.light,
};

afterEach(() => {
  releasePierreWorkerPool({ immediate: true });
  vi.useRealTimers();
  applyResolvedCodeTheme(defaultResolvedCodeTheme);
  worker.getOrCreate.mockReset();
  worker.terminate.mockReset();
});

describe("acquirePierreWorkerPool", () => {
  it("registers the selected plugin theme before constructing the pool", async () => {
    const sourceName = "bb:plugin:worker-pool-test:dark";
    applyResolvedCodeTheme({
      dark: sourceName,
      light: defaultResolvedCodeTheme.light,
      files: {
        [sourceName]: {
          type: "dark",
          colors: {
            "editor.background": "#101010",
            "editor.foreground": "#f0f0f0",
          },
          tokenColors: [],
        },
      },
    });
    const theme = {
      dark: document.documentElement.dataset.bbCodeThemeDark!,
      light: defaultResolvedCodeTheme.light,
    };
    let resolution: Promise<unknown> | undefined;
    const pool = {};
    worker.getOrCreate.mockImplementation(({ highlighterOptions }) => {
      resolution = resolveTheme(highlighterOptions.theme.dark);
      return pool;
    });

    expect(acquirePierreWorkerPool(theme)).toBe(pool);
    await expect(resolution).resolves.toMatchObject({ name: theme.dark });
  });

  it("configures AST cache and line tokenization limits", () => {
    const pool = {};
    worker.getOrCreate.mockReturnValue(pool);

    expect(acquirePierreWorkerPool(DEFAULT_THEME)).toBe(pool);
    expect(worker.getOrCreate).toHaveBeenCalledWith({
      poolOptions: expect.objectContaining({
        totalASTLRUCacheSize: 240,
      }),
      highlighterOptions: {
        theme: DEFAULT_THEME,
        tokenizeMaxLineLength: 1_000,
      },
    });
  });

  it("ref-counts active consumers and terminates after the 30-second idle TTL", () => {
    vi.useFakeTimers();
    const pool = {};
    worker.getOrCreate.mockReturnValue(pool);

    acquirePierreWorkerPool(DEFAULT_THEME);
    acquirePierreWorkerPool(DEFAULT_THEME);

    releasePierreWorkerPool();
    vi.advanceTimersByTime(DIFF_WORKER_IDLE_TTL_MS * 2);
    expect(worker.terminate).not.toHaveBeenCalled();

    releasePierreWorkerPool();
    vi.advanceTimersByTime(DIFF_WORKER_IDLE_TTL_MS - 1);
    expect(worker.terminate).not.toHaveBeenCalled();

    vi.advanceTimersByTime(1);
    expect(worker.terminate).toHaveBeenCalledTimes(1);
  });

  it("cancels scheduled idle termination when re-acquired before the TTL expires", () => {
    vi.useFakeTimers();
    const pool = {};
    worker.getOrCreate.mockReturnValue(pool);

    acquirePierreWorkerPool(DEFAULT_THEME);
    releasePierreWorkerPool();

    vi.advanceTimersByTime(DIFF_WORKER_IDLE_TTL_MS - 5_000);
    expect(worker.terminate).not.toHaveBeenCalled();

    acquirePierreWorkerPool(DEFAULT_THEME);
    vi.advanceTimersByTime(DIFF_WORKER_IDLE_TTL_MS * 2);
    expect(worker.terminate).not.toHaveBeenCalled();

    releasePierreWorkerPool();
    vi.advanceTimersByTime(DIFF_WORKER_IDLE_TTL_MS);
    expect(worker.terminate).toHaveBeenCalledTimes(1);
  });

  it("guards against duplicate releases without underflowing or resetting the timer", () => {
    vi.useFakeTimers();
    const pool = {};
    worker.getOrCreate.mockReturnValue(pool);

    acquirePierreWorkerPool(DEFAULT_THEME);
    releasePierreWorkerPool();

    vi.advanceTimersByTime(10_000);
    releasePierreWorkerPool();

    vi.advanceTimersByTime(DIFF_WORKER_IDLE_TTL_MS - 10_000);
    expect(worker.terminate).toHaveBeenCalledTimes(1);

    acquirePierreWorkerPool(DEFAULT_THEME);
    releasePierreWorkerPool();
    vi.advanceTimersByTime(DIFF_WORKER_IDLE_TTL_MS);
    expect(worker.terminate).toHaveBeenCalledTimes(2);
  });

  it("supports immediate teardown for synchronous test cleanup", () => {
    vi.useFakeTimers();
    const pool = {};
    worker.getOrCreate.mockReturnValue(pool);

    acquirePierreWorkerPool(DEFAULT_THEME);
    releasePierreWorkerPool({ immediate: true });
    expect(worker.terminate).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(DIFF_WORKER_IDLE_TTL_MS);
    expect(worker.terminate).toHaveBeenCalledTimes(1);
  });
});
