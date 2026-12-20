import type { PromptSuggestionState } from "@bb/server-contract";
import type { QueryClient, QueryKey } from "@tanstack/react-query";

const finished = (status: PromptSuggestionState["status"]) =>
  status === "ready" || status === "empty";

export function mergePromptSuggestionState(
  previous: PromptSuggestionState | undefined,
  next: PromptSuggestionState,
): PromptSuggestionState {
  if (
    previous !== undefined &&
    (next.status === "pending" || next.status === "none") &&
    finished(previous.status) &&
    previous.sourceTurnId === next.sourceTurnId &&
    previous.mode === next.mode &&
    previous.eligible === next.eligible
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

export function replacePromptSuggestionState(
  queryClient: QueryClient,
  key: QueryKey,
  next: PromptSuggestionState,
): void {
  queryClient.setQueryData<PromptSuggestionState>(key, next);
}
