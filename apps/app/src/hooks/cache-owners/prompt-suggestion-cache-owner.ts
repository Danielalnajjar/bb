import type { PromptSuggestionState } from "@bb/server-contract";
import type { QueryClient, QueryKey } from "@tanstack/react-query";

// Trial: the one writer of next-message suggestion state into the query cache.

const settled = (status: PromptSuggestionState["status"]) =>
  status === "ready" || status === "empty" || status === "failed";

/**
 * A late "pending" read never replaces a finished result for the same source
 * turn and mode; anything else is newer server truth.
 */
export function mergePromptSuggestionState(
  previous: PromptSuggestionState | undefined,
  next: PromptSuggestionState,
): PromptSuggestionState {
  if (
    previous !== undefined &&
    next.status === "pending" &&
    settled(previous.status) &&
    previous.sourceTurnId === next.sourceTurnId &&
    previous.mode === next.mode
  ) {
    return previous;
  }
  return next;
}

/** Stores an answer under the key its request started with. */
export function storePromptSuggestionState(
  queryClient: QueryClient,
  key: QueryKey,
  next: PromptSuggestionState,
): void {
  queryClient.setQueryData<PromptSuggestionState>(key, (previous) =>
    mergePromptSuggestionState(previous, next),
  );
}
