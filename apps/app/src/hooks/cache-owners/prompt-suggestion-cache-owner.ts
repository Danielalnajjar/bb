import type { PromptSuggestionState } from "@bb/server-contract";
import type { QueryClient, QueryKey } from "@tanstack/react-query";

const settled = (status: PromptSuggestionState["status"]) =>
  status === "ready" || status === "empty" || status === "failed";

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

export function storePromptSuggestionState(
  queryClient: QueryClient,
  key: QueryKey,
  next: PromptSuggestionState,
): void {
  queryClient.setQueryData<PromptSuggestionState>(key, (previous) =>
    mergePromptSuggestionState(previous, next),
  );
}
