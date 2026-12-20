import { describe, expect, it } from "vitest";
import { offerablePromptSuggestion } from "../../../src/services/threads/prompt-suggestion-text.js";

describe("offerablePromptSuggestion", () => {
  it.each([
    "[bb notice from crew:card] job finished",
    "[bb automation due:x] Check status",
    "  [system] restarted",
    "<task-notification>done</task-notification>",
    "## Status: DONE",
    "Update on pull request #42: checks passed",
    "Delegated task finished",
    "...",
    "\u2014",
    "x".repeat(281),
    Array.from({ length: 41 }, () => "go").join(" "),
  ])("offers nothing for %j", (raw) => {
    expect(offerablePromptSuggestion(raw, null)).toBeNull();
  });

  it("drops an echo of the owner's own last message", () => {
    expect(
      offerablePromptSuggestion("Run the tests ", "run the tests"),
    ).toBeNull();
  });

  it("strips one pair of outer quotes", () => {
    expect(offerablePromptSuggestion('"ship it"', null)).toBe("ship it");
    expect(offerablePromptSuggestion("\u201cship it\u201d", null)).toBe(
      "ship it",
    );
    expect(offerablePromptSuggestion(null, null)).toBeNull();
  });

  it("offers an approval-like reply as an editable suggestion", () => {
    expect(offerablePromptSuggestion("Yes, go ahead", null)).toBe(
      "Yes, go ahead",
    );
  });
});
