import { describe, expect, it } from "vitest";
import {
  FUZZY_MATCH_QUERY_MAX_LENGTH,
  fuzzyMatchPaths,
  fuzzyMatchText,
} from "../src/index.js";

describe("fuzzyMatchPaths", () => {
  it("ranks direct filename and path-boundary matches first", () => {
    const paths = [
      "fixtures/generated/prompt-log.ts",
      "apps/app/src/components/promptbox/PromptBox.tsx",
      "apps/app/src/components/promptbox/PromptMentionMenu.tsx",
      "apps/app/src/hooks/usePromptDraftStorage.ts",
    ];

    const matches = fuzzyMatchPaths({
      items: paths,
      query: "prompt",
      getPath: (path) => path,
      limit: 3,
    });

    expect(matches.map((match) => match.item)).toEqual([
      "apps/app/src/components/promptbox/PromptBox.tsx",
      "apps/app/src/components/promptbox/PromptMentionMenu.tsx",
      "fixtures/generated/prompt-log.ts",
    ]);
  });

  it("matches subsequence queries", () => {
    const matches = fuzzyMatchPaths({
      items: [
        "apps/app/src/components/promptbox/PromptBox.tsx",
        "apps/app/src/components/promptbox/PromptMentionMenu.tsx",
      ],
      query: "pmtbx",
      getPath: (path) => path,
      limit: 5,
    });

    expect(matches[0].item).toBe(
      "apps/app/src/components/promptbox/PromptBox.tsx",
    );
    expect(matches[0].positions.length).toBeGreaterThan(0);
  });

  it("supports slash queries when paths use backslash separators", () => {
    const matches = fuzzyMatchPaths({
      items: [
        "apps\\app\\src\\components\\promptbox\\PromptBox.tsx",
        "apps\\app\\src\\views\\PromptBox.tsx",
      ],
      query: "comp/prompt",
      getPath: (path) => path,
      limit: 5,
    });

    expect(matches.map((match) => match.item)).toEqual([
      "apps\\app\\src\\components\\promptbox\\PromptBox.tsx",
    ]);
  });

  it("treats exact directory prefixes as scoped path searches", () => {
    const matches = fuzzyMatchPaths({
      items: [
        "apps/cli/src/commands/guide.ts",
        "plans/c.md",
        "plans/b.md",
        "plans/a.md",
        "apps/cli/src/commands/status.ts",
      ],
      query: "plans/",
      getPath: (path) => path,
      limit: 8,
    });

    expect(matches.map((match) => match.item)).toEqual([
      "plans/a.md",
      "plans/b.md",
      "plans/c.md",
    ]);
  });

  it("ranks files under a matching directory before the slash is typed", () => {
    const paths = [
      "packages/db/test/query-plans.test.ts",
      "packages/workflow-runtime/src/playback.ts",
      "packages/agent-runtime/src/codex/generated/codex-app-server/schema/v2/TurnPlanStep.ts",
      "apps/server/src/services/threads/thread-execution-plan.ts",
      "plans/askuserquestion-option-preview.md",
      "plans/background-command-support.md",
      "plans/environment-branch-display.md",
    ];

    for (const query of ["pl", "pla", "plan", "plans"]) {
      const matches = fuzzyMatchPaths({
        items: paths,
        query,
        getPath: (path) => path,
        limit: 3,
      });

      expect(matches.map((match) => match.item.startsWith("plans/"))).toEqual([
        true,
        true,
        true,
      ]);
    }
  });

  it("scores exact directory-prefix matches above unrelated slash fuzzy matches", () => {
    const exactPrefixMatch = fuzzyMatchPaths({
      items: ["plans/code-quality-follow-ups.md"],
      query: "plans/",
      getPath: (path) => path,
      limit: 1,
    })[0];
    const unrelatedSlashMatch = fuzzyMatchPaths({
      items: ["plans-local/local.pak"],
      query: "plans/",
      getPath: (path) => path,
      limit: 1,
    })[0];

    expect(exactPrefixMatch?.score).toBeGreaterThan(
      unrelatedSlashMatch?.score ?? 0,
    );
  });

  it("fuzzy matches the leaf inside an exact directory prefix", () => {
    const matches = fuzzyMatchPaths({
      items: [
        "plans/code-quality-follow-ups.md",
        "plans/timeline-bundle-unification.md",
        "packages/generated/unification.ts",
      ],
      query: "plans/uni",
      getPath: (path) => path,
      limit: 8,
    });

    expect(matches.map((match) => match.item)).toEqual([
      "plans/timeline-bundle-unification.md",
    ]);
  });

  it("does not treat slash-separated path segments as typo-corrected terms", () => {
    const matches = fuzzyMatchPaths({
      items: [
        "packages/generated/unification.ts",
        "plans/timeline-bundle-unification.md",
        "docs/plans-unification.md",
      ],
      query: "plaxs/uni",
      getPath: (path) => path,
      limit: 8,
    });

    expect(matches.map((match) => match.item)).not.toContain(
      "plans/timeline-bundle-unification.md",
    );
  });

  it("boosts basename matches for the final path segment", () => {
    const matches = fuzzyMatchPaths({
      items: [
        "apps/app/src/components/pickers/EnvironmentPicker.tsx",
        "apps/app/src/views/PromptBox.tsx",
        "apps/app/src/components/promptbox/PromptBox.tsx",
      ],
      query: "app/comp/pmtbx",
      getPath: (path) => path,
      limit: 8,
    });

    expect(matches[0].item).toBe(
      "apps/app/src/components/promptbox/PromptBox.tsx",
    );
  });

  it("ranks the shortest matching leaf for a structured prefix query", () => {
    const matches = fuzzyMatchPaths({
      items: [
        "apps/cli/src/commands/machine-enrollment.test.ts",
        "apps/cli/src/commands/machine-enrollment.ts",
        "apps/cli/src/commands/machine-environment.ts",
        "apps/cli/src/commands/machine.ts",
      ],
      query: "commands/machine",
      getPath: (path) => path,
      limit: 8,
    });

    expect(matches.map((match) => match.item)).toEqual([
      "apps/cli/src/commands/machine.ts",
      "apps/cli/src/commands/machine-enrollment.ts",
      "apps/cli/src/commands/machine-environment.ts",
      "apps/cli/src/commands/machine-enrollment.test.ts",
    ]);
    expect(matches[0].score).toBeGreaterThan(matches[1].score);
  });

  it("prefers the shorter path when structured match scores tie", () => {
    const matches = fuzzyMatchPaths({
      items: ["src/a/extra/file.ts", "src/a/file.ts"],
      query: "src/file",
      getPath: (path) => path,
      limit: 8,
    });

    expect(matches.map((match) => match.item)).toEqual([
      "src/a/file.ts",
      "src/a/extra/file.ts",
    ]);
    expect(matches[0].score).toBe(matches[1].score);
  });

  it("merges exact-prefix and structured path matches", () => {
    const matches = fuzzyMatchPaths({
      items: ["src/test/test/file.ts", "src/test/file.ts", "test/src/file.ts"],
      query: "test/file",
      getPath: (path) => path,
      limit: 10,
    });

    expect(matches.map((match) => match.item)).toEqual([
      "test/src/file.ts",
      "src/test/file.ts",
      "src/test/test/file.ts",
    ]);
  });

  it("breaks structured ties within each path and offsets shared matches locally", () => {
    const matches = fuzzyMatchPaths({
      items: ["pkg/ab/ab/c.ts", "x/abc/ab/c.ts", "x/ab/ab/c.ts"],
      query: "ab/c",
      getPath: (path) => path,
      limit: 3,
    });

    expect(matches.map(({ item, positions }) => [item, positions])).toEqual([
      ["x/abc/ab/c.ts", [6, 7, 9]],
      ["x/ab/ab/c.ts", [2, 3, 8]],
      ["pkg/ab/ab/c.ts", [4, 5, 10]],
    ]);
  });

  it("keeps distinct items that share a path", () => {
    const items = [
      { root: "/work/app", path: "README.md" },
      { root: "/work/docs", path: "README.md" },
      { root: "/work/api", path: "README.md" },
    ];
    for (const query of ["readme", "README.md"]) {
      expect(
        fuzzyMatchPaths({
          items,
          query,
          getPath: (item) => item.path,
          limit: 10,
        }).map((match) => match.item.root),
      ).toEqual(["/work/app", "/work/docs", "/work/api"]);
    }
  });

  it("includes directory-prefix positions when matching a leaf query", () => {
    const matches = fuzzyMatchPaths({
      items: ["src/foo/util-helper.ts"],
      query: "src/util",
      getPath: (path) => path,
      limit: 10,
    });

    expect(matches[0].positions).toEqual([0, 1, 2, 3, 8, 9, 10, 11]);
  });

  it("does not return slash segment matches that require typo correction", () => {
    const matches = fuzzyMatchPaths({
      items: ["plans-foo-bar/file.ts"],
      query: "plnas/file",
      getPath: (path) => path,
      limit: 10,
    });

    expect(matches).toEqual([]);
  });

  it("returns no matches for slash-only queries", () => {
    const matches = fuzzyMatchPaths({
      items: ["src/a.ts", "plans/a.md"],
      query: "///",
      getPath: (path) => path,
      limit: 10,
    });

    expect(matches).toEqual([]);
  });

  it("handles repeated slashes between path query segments", () => {
    const matches = fuzzyMatchPaths({
      items: ["src/foo/util-helper.ts", "src/other/readme.md"],
      query: "src//util",
      getPath: (path) => path,
      limit: 10,
    });

    expect(matches.map((match) => match.item)).toEqual([
      "src/foo/util-helper.ts",
    ]);
  });

  it("matches unicode path queries", () => {
    const matches = fuzzyMatchPaths({
      items: ["docs/café.md", "docs/cafe-notes.md"],
      query: "café",
      getPath: (path) => path,
      limit: 10,
    });

    expect(matches[0].item).toBe("docs/café.md");
  });

  it("keeps accented paths for unaccented queries", () => {
    const matches = fuzzyMatchPaths({
      items: ["docs/café.md", "docs/notes.md"],
      query: "cafe",
      getPath: (path) => path,
      limit: 10,
    });

    expect(matches.map((match) => match.item)).toEqual(["docs/café.md"]);
  });

  it.each([
    {
      path: "docs/заметка.md",
      queries: ["заметка", "Заметка", "заМетКа", "ЗАМЕТКА", "docs/Заметка"],
    },
    {
      path: "заметки/запись.md",
      queries: ["Заметки/", "Заметки/Запись", "Заме/Запи"],
    },
    {
      path: "docs/σημείωση.md",
      queries: ["σημείωση", "Σημείωση", "σηΜείωση"],
    },
  ])("ignores non-ASCII query casing for $path", ({ path, queries }) => {
    for (const query of queries) {
      const matches = fuzzyMatchPaths({
        items: [path],
        query,
        getPath: (item) => item,
        limit: 16,
      });

      expect(
        matches.map((match) => match.item),
        query,
      ).toEqual([path]);
    }
  });

  it("preserves ASCII smart-case for path queries", () => {
    const matches = fuzzyMatchPaths({
      items: ["docs/memo.md", "docs/Memo.md"],
      query: "Memo",
      getPath: (item) => item,
      limit: 16,
    });

    expect(matches.map((match) => match.item)).toEqual(["docs/Memo.md"]);
  });

  it("matches mixed-case paths for lowercase and uppercase queries", () => {
    const paths = [
      "apps/app/src/components/PromptBox.tsx",
      "apps/app/src/components/Button.tsx",
    ];

    for (const query of ["promptbox", "PromptBox", "components/Prompt"]) {
      expect(
        fuzzyMatchPaths({
          items: paths,
          query,
          getPath: (path) => path,
          limit: 10,
        })[0]?.item,
      ).toBe("apps/app/src/components/PromptBox.tsx");
    }
  });

  it("drops paths missing a query character without changing the ranking of the rest", () => {
    const candidates = [
      "src/components/prompt/PromptBox.tsx",
      "src/prompt.ts",
      "apps/app/src/components/promptbox/index.ts",
    ];
    const rankCandidates = (items: readonly string[]) =>
      fuzzyMatchPaths({
        items,
        query: "prompt",
        getPath: (path) => path,
        limit: 10,
      }).map((match) => [match.item, match.score, match.positions]);

    expect(
      rankCandidates([...candidates, "src/button.ts", "docs/readme.md"]),
    ).toEqual(rankCandidates(candidates));
  });

  it("rejects overlong queries before running path matching", () => {
    const matches = fuzzyMatchPaths({
      items: ["src/a.ts"],
      query: "a".repeat(FUZZY_MATCH_QUERY_MAX_LENGTH + 1),
      getPath: (path) => path,
      limit: 10,
    });

    expect(matches).toEqual([]);
  });

  it("preserves exact item, score, and positions for duplicate paths and exact prefixes", () => {
    const items = [
      { id: "first", path: "plans/timeline-bundle-unification.md" },
      { id: "second", path: "plans/timeline-bundle-unification.md" },
      { id: "upper", path: "Plans/timeline-bundle-unification.md" },
    ];

    const withLeaf = fuzzyMatchPaths({
      items,
      query: "plans/uni",
      getPath: (item) => item.path,
      limit: 10,
    });

    expect(withLeaf.map((match) => match.item.id)).toEqual([
      "upper",
      "first",
      "second",
    ]);
    expect(withLeaf[0].positions).toEqual([0, 1, 2, 3, 4, 5, 22, 23, 24]);
    expect(withLeaf[1].positions).toEqual(withLeaf[0].positions);
    expect(withLeaf[2].positions).toEqual(withLeaf[0].positions);
    expect(withLeaf[1].score).toBe(withLeaf[0].score);
    expect(withLeaf[2].score).toBe(withLeaf[0].score);
    expect(withLeaf[1].positions).not.toBe(withLeaf[2].positions);

    const trailingOnly = fuzzyMatchPaths({
      items,
      query: "plans/",
      getPath: (item) => item.path,
      limit: 10,
    });

    expect(trailingOnly.map((match) => match.item.id)).toEqual([
      "upper",
      "first",
      "second",
    ]);
    for (const match of trailingOnly) {
      expect(match.score).toBe(3_000_000);
      expect(match.positions).toEqual([0, 1, 2, 3, 4, 5]);
    }
  });

  it("breaks structured segment ties by local start, segment length, and segment index", () => {
    const repeatedIdentical = fuzzyMatchPaths({
      items: ["apps/foo/foo/bar.ts"],
      query: "apps/foo",
      getPath: (path) => path,
      limit: 10,
    });
    expect(repeatedIdentical[0].positions).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);

    const shorterSegment = fuzzyMatchPaths({
      items: ["root/foo-long/foo/bar.ts"],
      query: "root/foo",
      getPath: (path) => path,
      limit: 10,
    });
    expect(shorterSegment[0].positions).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);

    const structuredEarlierSegment = fuzzyMatchPaths({
      items: ["workspace/src/foo/foo/bar.ts"],
      query: "src/foo",
      getPath: (path) => path,
      limit: 10,
    });
    expect(structuredEarlierSegment[0].positions).toEqual([
      10, 11, 12, 14, 15, 16,
    ]);

    const structuredShorterSegment = fuzzyMatchPaths({
      items: ["workspace/src/foo-long/foo/bar.ts"],
      query: "src/foo",
      getPath: (path) => path,
      limit: 10,
    });
    expect(structuredShorterSegment[0].positions).toEqual([
      10, 11, 12, 23, 24, 25,
    ]);
  });

  it("applies leaf bonus for trailing-slash structured queries while excluding filename-only matches", () => {
    const matches = fuzzyMatchPaths({
      items: [
        "apps/other/session.ts",
        "apps/src/session/index.ts",
        "apps/src/session/session.ts",
      ],
      query: "src/session/",
      getPath: (path) => path,
      limit: 10,
    });

    expect(matches.map((match) => match.item)).toEqual([
      "apps/src/session/session.ts",
      "apps/src/session/index.ts",
    ]);
    expect(matches[0].score).toBeGreaterThan(matches[1].score);
    expect(matches[0].positions).toEqual([5, 6, 7, 9, 10, 11, 12, 13, 14, 15]);
    expect(matches[1].positions).toEqual([5, 6, 7, 9, 10, 11, 12, 13, 14, 15]);
  });

  it("preserves smart-case and Unicode diacritic matching for batched prefix and structured queries", () => {
    const smartCasePrefix = fuzzyMatchPaths({
      items: ["App/Src/Test.ts", "app/src/test.ts", "App/Src/test.ts"],
      query: "App/Src/T",
      getPath: (path) => path,
      limit: 10,
    });
    expect(smartCasePrefix.map((match) => match.item)).toEqual([
      "App/Src/Test.ts",
    ]);
    expect(smartCasePrefix[0].positions).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8]);

    const diacriticStructured = fuzzyMatchPaths({
      items: ["workspace/docs/café.md", "workspace/docs/notes.md"],
      query: "docs/cafe",
      getPath: (path) => path,
      limit: 10,
    });
    expect(diacriticStructured.map((match) => match.item)).toEqual([
      "workspace/docs/café.md",
    ]);
    expect(diacriticStructured[0].positions).toEqual([
      10, 11, 12, 13, 15, 16, 17, 18,
    ]);
  });
});

interface ThreadSearchFixture {
  id: string;
  title: string;
}

function getThreadSearchText(thread: ThreadSearchFixture): string {
  return thread.title;
}

function getThreadSearchAliases(
  thread: ThreadSearchFixture,
): readonly string[] {
  return [thread.id];
}

describe("fuzzyMatchText", () => {
  it("normalizes outer whitespace while preserving internal spacing", () => {
    const items = ["New thread", "New  thread", "Next thread"];

    expect(
      fuzzyMatchText({
        items,
        query: "  new  thread  ",
        getText: (item) => item,
        limit: items.length,
      }).map((match) => match.item),
    ).toEqual(["New  thread"]);
    expect(
      fuzzyMatchText({
        items,
        query: "  ",
        getText: (item) => item,
        limit: 2,
      }).map((match) => match.item),
    ).toEqual(["New thread", "New  thread"]);
  });

  it("matches non-contiguous title queries", () => {
    const threads: ThreadSearchFixture[] = [
      { id: "thr_research", title: "Research notes" },
      { id: "thr_prompt", title: "Prompt mention improvements" },
      { id: "thr_release", title: "Release checklist" },
    ];

    const matches = fuzzyMatchText({
      items: threads,
      query: "pmi",
      getText: getThreadSearchText,
      getAliases: getThreadSearchAliases,
      limit: 3,
    });

    expect(matches.map((match) => match.item.id)).toEqual(["thr_prompt"]);
    expect(matches[0].positions.length).toBeGreaterThan(0);
  });

  it("matches case-insensitively regardless of query casing", () => {
    const items = ["atlas-web", "Beacon API"];

    expect(
      fuzzyMatchText({
        items,
        query: "AW",
        getText: (item) => item,
        limit: items.length,
      }).map((match) => match.item),
    ).toEqual(["atlas-web"]);
    expect(
      fuzzyMatchText({
        items,
        query: "beacon api",
        getText: (item) => item,
        limit: items.length,
      }).map((match) => match.item),
    ).toEqual(["Beacon API"]);
  });

  it("matches secondary text values such as ids", () => {
    const threads: ThreadSearchFixture[] = [
      { id: "thr_alpha", title: "Design review" },
      { id: "thr_beta", title: "Implementation plan" },
    ];

    expect(
      fuzzyMatchText({
        items: threads,
        query: "beta",
        getText: getThreadSearchText,
        getAliases: getThreadSearchAliases,
        limit: 3,
      }).map((match) => match.item.id),
    ).toEqual(["thr_beta"]);
  });

  it("ranks primary text matches ahead of stronger alias matches", () => {
    const models = [
      {
        id: "openrouter/nvidia/nemotron-3-ultra-550b-a55b",
        label: "NVIDIA: Nemotron 3 Ultra",
      },
      {
        id: "openai/gpt-5.5",
        label: "GPT-5.5",
      },
    ];

    expect(
      fuzzyMatchText({
        items: models,
        query: "55",
        getText: (model) => model.label,
        getAliases: (model) => [model.id],
        limit: models.length,
      }).map((match) => match.item.label),
    ).toEqual(["GPT-5.5", "NVIDIA: Nemotron 3 Ultra"]);
  });

  it("keeps deterministic ordering for equal text matches", () => {
    const threads: ThreadSearchFixture[] = [
      { id: "thr_b", title: "Shared title" },
      { id: "thr_a", title: "Shared title" },
    ];

    expect(
      fuzzyMatchText({
        items: threads,
        query: "shared",
        getText: getThreadSearchText,
        getAliases: getThreadSearchAliases,
        limit: 3,
      }).map((match) => match.item.id),
    ).toEqual(["thr_b", "thr_a"]);
  });

  it("returns no matches when the query is too long", () => {
    expect(
      fuzzyMatchText({
        items: ["Alpha"],
        query: "a".repeat(FUZZY_MATCH_QUERY_MAX_LENGTH + 1),
        getText: (item) => item,
        limit: 3,
      }),
    ).toEqual([]);
  });
});
