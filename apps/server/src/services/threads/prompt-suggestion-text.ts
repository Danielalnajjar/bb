/*
 * Portions copied from T3 Code (https://github.com/pingdotgg/t3code, commit
 * d50e17d4cb): PROMPT_SUGGESTION_INSTRUCTION and the offerablePromptSuggestion
 * rules in packages/provider-core/src/server/promptSuggestion.ts.
 *
 * MIT License
 *
 * Copyright (c) 2026 T3 Tools Inc.
 *
 * Permission is hereby granted, free of charge, to any person obtaining a copy
 * of this software and associated documentation files (the "Software"), to deal
 * in the Software without restriction, including without limitation the rights
 * to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
 * copies of the Software, and to permit persons to whom the Software is
 * furnished to do so, subject to the following conditions:
 *
 * The above copyright notice and this permission notice shall be included in all
 * copies or substantial portions of the Software.
 *
 * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 * IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 * FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
 * AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 * LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
 * OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
 * SOFTWARE.
 */

// Pure text rules for next-message suggestions, shared by the server and the
// trial's evaluation runner. No I/O here.

/** T3 Code's instruction, verbatim. */
export const T3_PROMPT_SUGGESTION_PROMPT =
  "Predict the human user's next message in their own words, under 20 words. Never mimic automatic notifications. If there's no clear follow-up, reply with nothing. Output only the message. Do not use tools.";

/** BB's November prototype instruction (commit 0ee6eec8b5), verbatim. */
export const NOVEMBER_PROMPT_SUGGESTION_PROMPT =
  'Predict the next message this user would naturally type in this conversation. Match their wording and brevity, using the latest exchange and their stated intent. Predict their message rather than recommending a new task. Return only JSON with one key, "suggestion": a short message string, or null when no clear next message is supported. This is a prediction request, not permission to carry out the message or use tools.';

export const PROMPT_SUGGESTION_VARIANTS = {
  t3: T3_PROMPT_SUGGESTION_PROMPT,
  november: NOVEMBER_PROMPT_SUGGESTION_PROMPT,
  bb: `${T3_PROMPT_SUGGESTION_PROMPT} If the latest reply asks the user to approve, choose or decide something, reply with nothing.`,
} as const;
export type PromptSuggestionVariant = keyof typeof PROMPT_SUGGESTION_VARIANTS;

/** Chosen on the dev split only, before the held-out run (trial eval). */
export const PRODUCT_PROMPT_VARIANT: PromptSuggestionVariant = "t3";

/**
 * Inputs and outputs that read as machine traffic, not something the owner
 * typed: BB notices and automations, agent status reports, task
 * notifications, PR watch updates and delegated-task wakes.
 */
export const MACHINE_INPUT_MARKERS: readonly RegExp[] = [
  /^\[bb\b/iu,
  /^\[system\b/iu,
  /^<task-notification/iu,
  /^<system-reminder/iu,
  /^## status:/iu,
  /^update on pull request #\d+/iu,
  /^delegated task/iu,
];

export function isMachineText(text: string): boolean {
  const trimmed = text.trimStart();
  return MACHINE_INPUT_MARKERS.some((marker) => marker.test(trimmed));
}

const MAX_SUGGESTION_CHARS = 280;
const MAX_SUGGESTION_WORDS = 40;

function decodeVariantOutput(
  raw: string | null,
  variant: PromptSuggestionVariant,
): string | null {
  if (raw === null) return null;
  if (variant !== "november") return raw;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (
      typeof parsed !== "object" ||
      parsed === null ||
      Array.isArray(parsed) ||
      Object.keys(parsed).length !== 1 ||
      !("suggestion" in parsed)
    ) {
      return null;
    }
    const suggestion = (parsed as { suggestion: unknown }).suggestion;
    return typeof suggestion === "string" ? suggestion : null;
  } catch {
    return null;
  }
}

const OUTER_QUOTES: ReadonlyArray<readonly [string, string]> = [
  ['"', '"'],
  ["'", "'"],
  ["\u201c", "\u201d"],
  ["\u2018", "\u2019"],
  ["`", "`"],
];

function stripOuterQuotes(text: string): string {
  for (const [open, close] of OUTER_QUOTES) {
    if (text.length >= 2 && text.startsWith(open) && text.endsWith(close)) {
      return text.slice(open.length, text.length - close.length).trim();
    }
  }
  return text;
}

/** The suggestion to offer, or null when it is not worth offering. */
export function offerablePromptSuggestion(
  raw: string | null,
  variant: PromptSuggestionVariant,
  lastOwnerText: string | null,
): string | null {
  const decoded = decodeVariantOutput(raw, variant);
  if (decoded === null) return null;
  const text = stripOuterQuotes(decoded.trim());
  // Models asked to "reply with nothing" sometimes send a lone dash or ellipsis.
  if (!/[\p{L}\p{N}]/u.test(text)) return null;
  if (text.length > MAX_SUGGESTION_CHARS) return null;
  if (text.split(/\s+/u).length > MAX_SUGGESTION_WORDS) return null;
  if (isMachineText(text)) return null;
  if (
    lastOwnerText !== null &&
    lastOwnerText.trim().toLowerCase() === text.toLowerCase()
  ) {
    return null;
  }
  return text;
}
