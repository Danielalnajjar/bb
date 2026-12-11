import { describe, expect, it, vi } from "vitest";
import { fuzzyMatchPaths } from "../src/index.js";

let fzfInstantiationCount = 0;

vi.mock("fzf", async (importOriginal) => {
  const actual = await importOriginal<typeof import("fzf")>();
  class CountingFzf<L extends readonly unknown[]> extends actual.Fzf<L> {
    constructor(...args: ConstructorParameters<typeof actual.Fzf<L>>) {
      super(...args);
      fzfInstantiationCount += 1;
    }
  }
  return { ...actual, Fzf: CountingFzf };
});

const DIRECTORIES = [
  "src",
  "test",
  "components",
  "hooks",
  "session",
  "settings",
];
const FILES = ["index", "prompt-box", "session-store", "settings-panel"];

function buildPaths(count: number): string[] {
  return Array.from({ length: count }, (_, index) => {
    const root = index % 2 === 0 ? "app" : "apps";
    const first = DIRECTORIES[index % DIRECTORIES.length];
    const second =
      DIRECTORIES[Math.floor(index / DIRECTORIES.length) % DIRECTORIES.length];
    return `${root}/src/${first}/${second}/${FILES[index % FILES.length]}-${index}.ts`;
  });
}

function countFzfInstantiations(paths: string[], query: string): number {
  fzfInstantiationCount = 0;
  const matches = fuzzyMatchPaths({
    items: paths,
    query,
    getPath: (path) => path,
    limit: 20,
  });
  expect(matches.length, query).toBeGreaterThan(0);
  return fzfInstantiationCount;
}

describe("fuzzyMatchPaths Fzf allocation", () => {
  it.each(["app/src/t", "app/src/", "src/components/prompt", "src/session/"])(
    "does not allocate more Fzf instances when the corpus doubles: %s",
    (query) => {
      const small = countFzfInstantiations(buildPaths(3_000), query);
      const large = countFzfInstantiations(buildPaths(6_000), query);

      expect(large).toBe(small);
    },
  );
});
