import { registerCustomLanguage, registerCustomTheme } from "@pierre/diffs";
import { bundledLanguages, type BundledLanguage } from "shiki/langs";
import {
  getOrCreateWorkerPoolSingleton,
  terminateWorkerPoolSingleton,
  type WorkerPoolManager,
} from "@pierre/diffs/worker";
import { registerResolvedCodeThemeFiles } from "./code-theme-registration";
import { createDiffWorker, getDiffWorkerPoolSize } from "./diff-worker-pool";
import {
  useSyncPierreWorkerPoolTheme,
  type CodeThemePair,
} from "./pierre-worker-pool-theme";

export const DIFF_WORKER_IDLE_TTL_MS = 30_000;
const DIFF_WORKER_TOTAL_AST_LRU_CACHE_SIZE = 240;
const DIFF_WORKER_TOKENIZE_MAX_LINE_LENGTH = 1_000;

const WORKER_POOL_OPTIONS = {
  workerFactory: createDiffWorker,
  poolSize: getDiffWorkerPoolSize(),
  totalASTLRUCacheSize: DIFF_WORKER_TOTAL_AST_LRU_CACHE_SIZE,
};

let activeConsumers = 0;
let idleTerminationTimer: ReturnType<typeof setTimeout> | null = null;

function clearIdleTerminationTimer(): void {
  if (idleTerminationTimer !== null) {
    clearTimeout(idleTerminationTimer);
    idleTerminationTimer = null;
  }
}

const COMPONENT_LANGUAGES = ["vue", "svelte", "astro"] as const;
let componentLanguagesRegistered = false;

function isBundledLanguage(name: string): name is BundledLanguage {
  return Object.hasOwn(bundledLanguages, name);
}

function registerComponentLanguages(): void {
  if (componentLanguagesRegistered) return;
  componentLanguagesRegistered = true;
  for (const lang of COMPONENT_LANGUAGES) {
    registerCustomLanguage(lang, async () => {
      const grammars = (await bundledLanguages[lang]()).default;
      const lazyNames =
        grammars.find((grammar) => grammar.name === lang)?.embeddedLangsLazy ??
        [];
      const lazyGrammars = await Promise.all(
        lazyNames
          .filter(isBundledLanguage)
          .map(async (name) => (await bundledLanguages[name]()).default),
      );
      return { default: [...lazyGrammars.flat(), ...grammars] };
    });
  }
}

export function acquirePierreWorkerPool(
  theme: CodeThemePair,
): WorkerPoolManager {
  registerResolvedCodeThemeFiles(registerCustomTheme);
  registerComponentLanguages();
  const pool = getOrCreateWorkerPoolSingleton({
    poolOptions: WORKER_POOL_OPTIONS,
    highlighterOptions: {
      theme,
      tokenizeMaxLineLength: DIFF_WORKER_TOKENIZE_MAX_LINE_LENGTH,
    },
  });
  clearIdleTerminationTimer();
  activeConsumers += 1;
  return pool;
}

export function releasePierreWorkerPool(options?: {
  immediate?: boolean;
}): void {
  if (options?.immediate) {
    activeConsumers = Math.max(0, activeConsumers - 1);
    if (activeConsumers > 0) return;
    clearIdleTerminationTimer();
    terminateWorkerPoolSingleton();
    return;
  }
  if (activeConsumers === 0) return;
  activeConsumers -= 1;
  if (activeConsumers > 0) return;
  clearIdleTerminationTimer();
  idleTerminationTimer = setTimeout(() => {
    idleTerminationTimer = null;
    if (activeConsumers === 0) {
      terminateWorkerPoolSingleton();
    }
  }, DIFF_WORKER_IDLE_TTL_MS);
}

export function PierreWorkerPoolThemeSync({
  pool,
  constructedTheme,
}: {
  pool: WorkerPoolManager;
  constructedTheme: CodeThemePair;
}) {
  useSyncPierreWorkerPoolTheme(pool, constructedTheme);
  return null;
}
