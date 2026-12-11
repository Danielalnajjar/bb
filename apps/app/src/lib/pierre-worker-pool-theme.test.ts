import type { WorkerPoolManager } from "@pierre/diffs/worker";
import { describe, expect, it, vi } from "vitest";
import { syncPierreWorkerPoolTheme } from "./pierre-worker-pool-theme";

const CURRENT = { dark: "pierre-dark", light: "pierre-light" };
const BASE_RENDER_OPTIONS: ReturnType<
  WorkerPoolManager["getDiffRenderOptions"]
> = {
  theme: CURRENT,
  useTokenTransformer: false,
  tokenizeMaxLineLength: 1_000,
  lineDiffType: "word-alt",
  maxLineDiffLength: 1_000,
};

function createFakePool(
  renderOptions: ReturnType<
    WorkerPoolManager["getDiffRenderOptions"]
  > = BASE_RENDER_OPTIONS,
) {
  const getDiffRenderOptions = vi.fn<WorkerPoolManager["getDiffRenderOptions"]>(
    () => ({ ...renderOptions }),
  );
  const setRenderOptions = vi.fn<WorkerPoolManager["setRenderOptions"]>(() =>
    Promise.resolve(),
  );
  return {
    pool: { getDiffRenderOptions, setRenderOptions },
    getDiffRenderOptions,
    setRenderOptions,
  };
}

describe("syncPierreWorkerPoolTheme", () => {
  it("pushes a theme change once while preserving existing render options", () => {
    const { pool, getDiffRenderOptions, setRenderOptions } = createFakePool();
    const next = { dark: "github-dark", light: CURRENT.light };

    syncPierreWorkerPoolTheme(pool, CURRENT, CURRENT);
    syncPierreWorkerPoolTheme(pool, CURRENT, next);
    expect(getDiffRenderOptions).toHaveBeenCalledTimes(1);
    expect(setRenderOptions).toHaveBeenCalledTimes(1);
    expect(setRenderOptions).toHaveBeenCalledWith({
      ...BASE_RENDER_OPTIONS,
      theme: next,
    });

    syncPierreWorkerPoolTheme(pool, CURRENT, { ...next });
    expect(setRenderOptions).toHaveBeenCalledTimes(1);
  });

  it("applies the current theme to a pool constructed with a different one", () => {
    const { pool, setRenderOptions } = createFakePool();

    syncPierreWorkerPoolTheme(
      pool,
      { dark: "stale-dark", light: "stale-light" },
      CURRENT,
    );

    expect(setRenderOptions).toHaveBeenCalledTimes(1);
    expect(setRenderOptions).toHaveBeenCalledWith({
      ...BASE_RENDER_OPTIONS,
      theme: CURRENT,
    });
  });

  it("updates a warm re-acquired pool when the theme changed while idle", () => {
    const { pool, setRenderOptions } = createFakePool();
    const next = { dark: "github-dark", light: "github-light" };

    syncPierreWorkerPoolTheme(pool, CURRENT, CURRENT);
    expect(setRenderOptions).not.toHaveBeenCalled();

    syncPierreWorkerPoolTheme(pool, next, next);
    expect(setRenderOptions).toHaveBeenCalledTimes(1);
    expect(setRenderOptions).toHaveBeenCalledWith({
      ...BASE_RENDER_OPTIONS,
      theme: next,
    });
  });
});
