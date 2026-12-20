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

// Pure text rules for next-message suggestions. No I/O here.

/** T3 Code's instruction, verbatim; it scored best on the held-out trial cases. */
export const PROMPT_SUGGESTION_PROMPT =
  "Predict the human user's next message in their own words, under 20 words. Never mimic automatic notifications. If there's no clear follow-up, reply with nothing. Output only the message. Do not use tools.";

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
  lastOwnerText: string | null,
): string | null {
  if (raw === null) return null;
  const text = stripOuterQuotes(raw.trim());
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
