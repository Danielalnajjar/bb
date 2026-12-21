/* @license
 * promptSuggestionToAccept is copied from T3 Code
 * (https://github.com/pingdotgg/t3code, commit d50e17d4cb,
 * apps/web/src/components/chat/usePromptSuggestion.ts).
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
import {
  internal_DO_NOT_USE_usePromptSuggestion as hostUsePromptSuggestion,
  type PluginComposerApi,
} from "@get-bb/plugin-sdk/app";
import { useCallback, useEffect, useId, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { COARSE_POINTER_PROMPT_ICON_ACTION_BUTTON_CLASS } from "@/components/ui/coarse-pointer-sizing";
import { CHROME_SUBTLE_ICON_BUTTON_FOREGROUND_CLASS } from "@/components/ui/chrome-style-tokens";
import { cn } from "@/lib/utils";
import { isNonImeKey } from "@/lib/ime-keyboard";
import { isDraftEmpty } from "./composer-draft";

type SuggestionMode = "automatic" | "button" | "off";

const MODE_LABELS: Record<SuggestionMode, string> = {
  automatic: "Automatic",
  button: "Button",
  off: "Off",
};

export function promptSuggestionToAccept(
  suggestion: string | null,
  draft: string,
): string | null {
  return draft.length === 0 ? suggestion : null;
}

export function levenshtein(a: string, b: string): number {
  if (a === b) return 0;
  let previous = Array.from({ length: b.length + 1 }, (_, index) => index);
  for (let i = 1; i <= a.length; i += 1) {
    const current = [i];
    for (let j = 1; j <= b.length; j += 1) {
      current[j] = Math.min(
        previous[j]! + 1,
        current[j - 1]! + 1,
        previous[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1),
      );
    }
    previous = current;
  }
  return previous[b.length]!;
}

function hostHasSuggestions(): boolean {
  return typeof hostUsePromptSuggestion === "function";
}

function usePromptSuggestion(args: { threadId: string | null }) {
  return hostHasSuggestions() ? hostUsePromptSuggestion(args) : null;
}

let reportedUnavailable = false;

function windowSurface(): "desktop" | "mobile" | "web" {
  if ("bbDesktop" in window) return "desktop";
  const bridge = (window as unknown as { bb?: { native?: unknown } }).bb;
  return typeof bridge?.native === "object" && bridge.native !== null
    ? "mobile"
    : "web";
}

function reportUnavailable(threadId: string): void {
  if (reportedUnavailable) return;
  reportedUnavailable = true;
  void fetch(
    `/api/v1/threads/${encodeURIComponent(threadId)}/experimental/prompt-suggestion/events`,
    {
      method: "POST",
      credentials: "same-origin",
      headers: {
        "content-type": "application/json",
        "x-bb-app-surface": windowSurface(),
      },
      body: JSON.stringify({ kind: "unavailable" }),
    },
  ).then(
    (response) => {
      if (!response.ok) reportedUnavailable = false;
    },
    () => {
      reportedUnavailable = false;
    },
  );
}

export function useComposerPromptSuggestion({
  composer,
  blocked,
  onInserted,
}: {
  composer: PluginComposerApi;
  blocked: boolean;
  onInserted: () => void;
}) {
  const threadId =
    composer.scope.kind === "thread" ? composer.scope.threadId : null;
  const api = usePromptSuggestion({ threadId });
  const state = api?.state ?? null;
  const descriptionId = useId();
  const [dismissedKey, setDismissedKey] = useState<string | null>(null);
  const [buttonPendingKey, setButtonPendingKey] = useState<string | null>(null);
  const requestedKeys = useRef(new Set<string>());
  const displayedKeys = useRef(new Set<string>());
  const inserted = useRef<{
    key: string;
    sourceTurnId: string;
    text: string;
  } | null>(null);

  const sourceTurnId = state?.sourceTurnId ?? null;
  const key =
    threadId !== null && sourceTurnId !== null
      ? `${threadId}:${sourceTurnId}`
      : null;
  const ghostText =
    !blocked &&
    key !== null &&
    key !== dismissedKey &&
    state?.eligible === true &&
    state.mode !== "off" &&
    state.status === "ready" &&
    state.text !== null &&
    isDraftEmpty(composer.draft)
      ? state.text
      : null;

  useEffect(() => {
    if (!hostHasSuggestions() && threadId !== null) reportUnavailable(threadId);
  }, [threadId]);

  const latest = useRef({ api, composer, ghostText, key, sourceTurnId });
  latest.current = { api, composer, ghostText, key, sourceTurnId };
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  useEffect(() => {
    if (
      api === null ||
      state === null ||
      key === null ||
      sourceTurnId === null ||
      !state.eligible ||
      state.mode !== "automatic" ||
      state.status !== "none" ||
      requestedKeys.current.has(key)
    ) {
      return;
    }
    requestedKeys.current.add(key);
    void api
      .sample({ trigger: "automatic", sourceTurnId })
      .catch(() => undefined);
  }, [api, key, sourceTurnId, state]);

  useEffect(() => {
    if (ghostText === null || key === null || sourceTurnId === null) return;
    if (displayedKeys.current.has(key)) return;
    displayedKeys.current.add(key);
    latest.current.api?.recordEvent({ kind: "displayed", sourceTurnId });
  }, [ghostText, key, sourceTurnId]);

  const accept = useCallback(async (): Promise<boolean> => {
    const offered = latest.current;
    if (
      offered.api === null ||
      offered.ghostText === null ||
      offered.key === null ||
      offered.sourceTurnId === null
    ) {
      return false;
    }
    const text = offered.ghostText;
    const fresh = await offered.api.revalidate().catch(() => null);
    const current = latest.current;
    if (
      !mounted.current ||
      current.ghostText !== text ||
      fresh === null ||
      !fresh.eligible ||
      fresh.mode === "off" ||
      fresh.status !== "ready" ||
      fresh.sourceTurnId !== offered.sourceTurnId ||
      fresh.text !== text ||
      current.key !== offered.key
    ) {
      return false;
    }
    let didInsert = false;
    current.composer.replace((draft) => {
      const accepted = isDraftEmpty(draft)
        ? promptSuggestionToAccept(text, draft.text)
        : null;
      if (accepted === null) return draft;
      didInsert = true;
      return { text: accepted, mentions: [] };
    });
    if (!didInsert) return false;
    inserted.current = {
      key: offered.key,
      sourceTurnId: offered.sourceTurnId,
      text,
    };
    setDismissedKey(offered.key);
    current.api?.recordEvent({
      kind: "inserted",
      sourceTurnId: offered.sourceTurnId,
      insertedLength: text.length,
    });
    onInserted();
    return true;
  }, [onInserted]);

  const dismiss = useCallback(() => {
    const current = latest.current;
    if (current.key === null || current.sourceTurnId === null) return;
    setDismissedKey(current.key);
    current.api?.recordEvent({
      kind: "dismissed",
      sourceTurnId: current.sourceTurnId,
    });
  }, []);

  const requestSuggestion = useCallback(async () => {
    const current = latest.current;
    if (
      current.api === null ||
      current.key === null ||
      current.sourceTurnId === null
    ) {
      return;
    }
    const requestKey = current.key;
    setButtonPendingKey(requestKey);
    setDismissedKey(null);
    try {
      await current.api.sample({
        trigger: "button",
        sourceTurnId: current.sourceTurnId,
      });
    } catch {
    } finally {
      setButtonPendingKey((pending) =>
        pending === requestKey ? null : pending,
      );
    }
  }, []);

  const setMode = useCallback((mode: SuggestionMode) => {
    void latest.current.api?.setMode(mode).catch(() => undefined);
  }, []);

  const hasGhost = ghostText !== null;
  const handleKey = useCallback(
    (event: KeyboardEvent): boolean => {
      if (
        !hasGhost ||
        event.isComposing ||
        event.keyCode === 229 ||
        event.shiftKey ||
        event.altKey ||
        event.metaKey ||
        event.ctrlKey
      ) {
        return false;
      }
      if (isNonImeKey(event, "Escape")) {
        event.preventDefault();
        dismiss();
        return true;
      }
      if (event.key !== "Tab" && event.key !== "ArrowRight") return false;
      event.preventDefault();
      void accept();
      return true;
    },
    [accept, dismiss, hasGhost],
  );

  const submitWithAttribution = useCallback(
    async (sentText: string, submit: () => Promise<boolean>): Promise<void> => {
      const last = inserted.current;
      const keyAtSubmit = latest.current.key;
      const api = latest.current.api;
      const succeeded = await submit();
      if (
        !succeeded ||
        last === null ||
        last.key !== keyAtSubmit ||
        inserted.current !== last
      ) {
        return;
      }
      inserted.current = null;
      api?.recordEvent({
        kind: "sent",
        sourceTurnId: last.sourceTurnId,
        insertedLength: last.text.length,
        sentLength: sentText.length,
        editDistance: levenshtein(last.text, sentText),
      });
    },
    [],
  );

  return {
    state,
    ghost: ghostText === null ? null : { text: ghostText, descriptionId },
    accept,
    dismiss,
    handleKey,
    submitWithAttribution,
    requestSuggestion,
    setMode,
    buttonPending: key !== null && buttonPendingKey === key,
    draftEmpty: isDraftEmpty(composer.draft),
  };
}

export type ComposerPromptSuggestion = ReturnType<
  typeof useComposerPromptSuggestion
>;

export function PromptSuggestionControls({
  controller,
  disabled,
}: {
  controller: ComposerPromptSuggestion;
  disabled: boolean;
}) {
  const {
    state,
    ghost,
    accept,
    requestSuggestion,
    setMode,
    buttonPending,
    draftEmpty,
  } = controller;
  if (state === null) return null;
  const unsupportedProvider = state.reason === "provider";
  const showSuggest =
    state.mode === "button" &&
    state.eligible &&
    draftEmpty &&
    ghost === null &&
    (state.status === "none" ||
      state.status === "pending" ||
      state.status === "failed" ||
      buttonPending);
  const showNoSuggestion =
    state.mode === "button" &&
    state.eligible &&
    draftEmpty &&
    !buttonPending &&
    state.status === "empty";
  return (
    <div
      className="flex min-w-0 items-center gap-0.5"
      data-prompt-suggestion-controls=""
    >
      <DropdownMenu modal={false}>
        <DropdownMenuTrigger asChild>
          <Button
            type="button"
            size="icon"
            variant="ghost"
            disabled={disabled || unsupportedProvider}
            aria-label={
              unsupportedProvider
                ? "Next-message suggestions: Codex and Claude Code only"
                : `Next-message suggestions: ${MODE_LABELS[state.mode]}`
            }
            className={cn(
              CHROME_SUBTLE_ICON_BUTTON_FOREGROUND_CLASS,
              COARSE_POINTER_PROMPT_ICON_ACTION_BUTTON_CLASS,
            )}
          >
            <Icon name="Sparkles" className="size-3.5" />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent
          align="start"
          side="top"
          mobileTitle="Next-message suggestions"
          className="w-48"
        >
          <DropdownMenuLabel>Next-message suggestions</DropdownMenuLabel>
          <DropdownMenuSeparator />
          {(["automatic", "button", "off"] as const).map((mode) => (
            <DropdownMenuCheckboxItem
              key={mode}
              checked={state.mode === mode}
              onSelect={() => setMode(mode)}
            >
              {MODE_LABELS[mode]}
            </DropdownMenuCheckboxItem>
          ))}
        </DropdownMenuContent>
      </DropdownMenu>
      {showSuggest ? (
        <Button
          type="button"
          size="sm"
          variant="ghost"
          disabled={disabled || buttonPending || state.status === "pending"}
          onMouseDown={(event) => event.preventDefault()}
          onClick={() => void requestSuggestion()}
          aria-label="Suggest a next message"
        >
          {buttonPending || state.status === "pending"
            ? "Suggesting…"
            : "Suggest"}
        </Button>
      ) : null}
      {ghost !== null ? (
        <Button
          type="button"
          size="sm"
          variant="ghost"
          onMouseDown={(event) => event.preventDefault()}
          onClick={() => void accept()}
          aria-label="Insert the suggested message as an editable draft"
          className="text-muted-foreground"
        >
          Insert · Tab
        </Button>
      ) : null}
      {showNoSuggestion ? (
        <span
          className="truncate px-1 text-xs text-muted-foreground"
          role="status"
        >
          No suggestion
        </span>
      ) : null}
    </div>
  );
}
