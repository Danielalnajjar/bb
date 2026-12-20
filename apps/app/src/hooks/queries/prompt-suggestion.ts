import {
  promptSuggestionStateSchema,
  type PromptSuggestionEventRequest,
  type PromptSuggestionMode,
  type PromptSuggestionState,
} from "@bb/server-contract";
import type { InternalPromptSuggestionApi } from "@get-bb/plugin-sdk/app";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useMemo, useRef } from "react";
import { request } from "@/lib/api";
import { appSurfaceRequestInit } from "@/lib/app-surface";
import { useThread } from "./thread-queries";

// Trial: the composer's read of one thread's next-message suggestion. The
// server decides eligibility and mode; this only asks and caches the answer
// in memory (react-query is not persisted).

function promptSuggestionPath(threadId: string, suffix = ""): string {
  return `/api/v1/threads/${encodeURIComponent(threadId)}/experimental/prompt-suggestion${suffix}`;
}

async function postJson<T>(path: string, body: unknown): Promise<T> {
  return request<T>(
    fetch(
      path,
      appSurfaceRequestInit({
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      }),
    ),
  );
}

async function fetchPromptSuggestionState(
  threadId: string,
  signal: AbortSignal,
): Promise<PromptSuggestionState> {
  const body = await request<unknown>(
    fetch(promptSuggestionPath(threadId), appSurfaceRequestInit({ signal })),
  );
  return promptSuggestionStateSchema.parse(body);
}

const promptSuggestionKeyPrefix = (threadId: string | null) =>
  ["thread", threadId, "prompt-suggestion"] as const;

export function internal_DO_NOT_USE_usePromptSuggestion({
  threadId,
}: {
  threadId: string | null;
}): InternalPromptSuggestionApi | null {
  const queryClient = useQueryClient();
  const thread = useThread(threadId ?? "", { enabled: threadId !== null }).data;
  // Refetch whenever the thread's status, queue or activity changes, so a
  // finished turn (active -> idle) asks the server again.
  const queryKey = useMemo(
    () => [
      ...promptSuggestionKeyPrefix(threadId),
      thread?.status ?? null,
      thread?.updatedAt ?? null,
      thread?.queuedMessageCount ?? null,
    ],
    [threadId, thread?.status, thread?.updatedAt, thread?.queuedMessageCount],
  );
  const queryKeyRef = useRef(queryKey);
  queryKeyRef.current = queryKey;
  const query = useQuery({
    queryKey,
    queryFn: ({ signal }) => fetchPromptSuggestionState(threadId!, signal),
    enabled: threadId !== null && thread !== undefined,
    staleTime: 0,
  });

  const store = useCallback(
    (state: PromptSuggestionState) => {
      queryClient.setQueryData(queryKeyRef.current, state);
    },
    [queryClient],
  );

  const setMode = useCallback(
    async (mode: PromptSuggestionMode) => {
      if (threadId === null) return;
      store(
        promptSuggestionStateSchema.parse(
          await postJson(promptSuggestionPath(threadId, "/mode"), { mode }),
        ),
      );
    },
    [store, threadId],
  );

  const sample = useCallback(
    async (args: { trigger: "automatic" | "button"; sourceTurnId: string }) => {
      if (threadId === null) throw new Error("No thread");
      const state = promptSuggestionStateSchema.parse(
        await postJson(promptSuggestionPath(threadId, "/sample"), args),
      );
      store(state);
      return state;
    },
    [store, threadId],
  );

  const recordEvent = useCallback(
    (event: PromptSuggestionEventRequest) => {
      if (threadId === null) return;
      void postJson(promptSuggestionPath(threadId, "/events"), event).catch(
        () => undefined,
      );
    },
    [threadId],
  );

  return useMemo(
    () =>
      threadId === null
        ? null
        : { state: query.data ?? null, setMode, sample, recordEvent },
    [threadId, query.data, setMode, sample, recordEvent],
  );
}
