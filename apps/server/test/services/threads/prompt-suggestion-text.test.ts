import { describe, expect, it } from "vitest";
import { offerablePromptSuggestion } from "../../../src/services/threads/prompt-suggestion-text.js";

describe("offerablePromptSuggestion", () => {
  it.each([
    ["[bb notice from crew:card] job finished", "t3"],
    ["[bb automation due:x] Check status", "t3"],
    ["  [system] restarted", "t3"],
    ["<task-notification>done</task-notification>", "t3"],
    ["## Status: DONE", "t3"],
    ["Update on pull request #42: checks passed", "t3"],
    ["Delegated task finished", "t3"],
    ["...", "t3"],
    ["\u2014", "t3"],
    ["x".repeat(281), "t3"],
    [Array.from({ length: 41 }, () => "go").join(" "), "t3"],
    ['{"suggestion":null}', "november"],
    ["not json", "november"],
    ['{"suggestion":"a","extra":1}', "november"],
  ] as const)("offers nothing for %j (%s)", (raw, variant) => {
    expect(offerablePromptSuggestion(raw, variant, null)).toBeNull();
  });

  it("drops an echo of the owner's own last message", () => {
    expect(
      offerablePromptSuggestion("Run the tests ", "t3", "run the tests"),
    ).toBeNull();
  });

  it("strips one pair of outer quotes and decodes November JSON", () => {
    expect(offerablePromptSuggestion('"ship it"', "t3", null)).toBe("ship it");
    expect(offerablePromptSuggestion("\u201cship it\u201d", "bb", null)).toBe(
      "ship it",
    );
    expect(
      offerablePromptSuggestion('{"suggestion":"now run the tests"}', "november", null),
    ).toBe("now run the tests");
    expect(offerablePromptSuggestion(null, "t3", null)).toBeNull();
  });
});
