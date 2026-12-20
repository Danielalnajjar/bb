import {
  promptSuggestionStateSchema,
  type PromptSuggestionEventRequest,
  type PromptSuggestionMode,
  type PromptSuggestionState,
} from "@bb/server-contract";
import type { InternalPromptSuggestionApi } from "@get-bb/plugin-sdk/app";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useMemo, useRef } from "react";
import { usePluginComposerHost } from "@/components/plugin/plugin-composer-host";
import {
  mergePromptSuggestionState,
  storePromptSuggestionState,
} from "@/hooks/cache-owners/prompt-suggestion-cache-owner";
import { request } from "@/lib/api";
import { appSurfaceRequestInit } from "@/lib/app-surface";
import { promptSuggestionQueryKeyPrefix } from "./query-keys";
import { useThread } from "./thread-queries";

// The composer's read of one thread's next-message suggestion. The
// server decides eligibility and mode; this only asks and caches the answer
// in memory (react-query is not persisted).

const PENDING_POLL_MS = 1_500;
const PENDING_POLL_LIMIT_MS = 50_000;
// Queued-message and sent-message editors share the thread's scope but edit
// an existing message; a next-message suggestion never belongs in them.
const MESSAGE_EDITOR_KEY_PATTERN = /^(?:sent|queued)-message:/u;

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
  signal?: AbortSignal,
): Promise<PromptSuggestionState> {
  const body = await request<unknown>(
    fetch(promptSuggestionPath(threadId), appSurfaceRequestInit({ signal })),
  );
  return promptSuggestionStateSchema.parse(body);
}

export function internal_DO_NOT_USE_usePromptSuggestion({
  threadId: requestedThreadId,
}: {
  threadId: string | null;
}): InternalPromptSuggestionApi | null {
  const queryClient = useQueryClient();
  const host = usePluginComposerHost();
  const threadId =
    host !== null && MESSAGE_EDITOR_KEY_PATTERN.test(host.textEffectKey)
      ? null
      : requestedThreadId;
  const thread = useThread(threadId ?? "", { enabled: threadId !== null }).data;
  // Each change to the thread's status, queue or activity is a new key, so a
  // finished turn (active -> idle) asks the server again. A request writes
  // its answer to the key it started under, never to a newer one.
  const queryKey = useMemo(
    () => [
      ...promptSuggestionQueryKeyPrefix(threadId),
      thread?.status ?? null,
      thread?.updatedAt ?? null,
      thread?.queuedMessageCount ?? null,
    ],
    [threadId, thread?.status, thread?.updatedAt, thread?.queuedMessageCount],
  );
  const queryKeyRef = useRef(queryKey);
  queryKeyRef.current = queryKey;
  const pendingSince = useRef(new Map<string, number>());
  const modeGeneration = useRef(0);

  const query = useQuery({
    queryKey,
    // A sample or mode answer stored while this read was in flight is newer
    // than the read, so it stays.
    queryFn: async ({ signal }) => {
      const startedAt = Date.now();
      const next = await fetchPromptSuggestionState(threadId!, signal);
      const cached = queryClient.getQueryState<PromptSuggestionState>(queryKey);
      if (cached?.data !== undefined && cached.dataUpdatedAt > startedAt) {
        return cached.data;
      }
      return mergePromptSuggestionState(cached?.data, next);
    },
    enabled: threadId !== null && thread !== undefined,
    staleTime: 0,
    // Another client's sample (or this one's, seen first as pending) settles
    // on the server only; poll until it does, for at most 50 s.
    refetchInterval: (current) => {
      const state = current.state.data;
      if (state?.status !== "pending" || state.sourceTurnId === null) return false;
      const since = pendingSince.current.get(state.sourceTurnId) ?? Date.now();
      pendingSince.current.set(state.sourceTurnId, since);
      return Date.now() - since < PENDING_POLL_LIMIT_MS ? PENDING_POLL_MS : false;
    },
  });

  const setMode = useCallback(
    async (mode: PromptSuggestionMode) => {
      if (threadId === null) return;
      const key = queryKeyRef.current;
      const generation = ++modeGeneration.current;
      const state = promptSuggestionStateSchema.parse(
        await postJson(promptSuggestionPath(threadId, "/mode"), { mode }),
      );
      // A slower answer to an earlier mode choice must not undo a later one.
      if (generation !== modeGeneration.current) return;
      storePromptSuggestionState(queryClient, key, state);
    },
    [queryClient, threadId],
  );

  const sample = useCallback(
    async (args: { trigger: "automatic" | "button"; sourceTurnId: string }) => {
      if (threadId === null) throw new Error("No thread");
      const key = queryKeyRef.current;
      const state = promptSuggestionStateSchema.parse(
        await postJson(promptSuggestionPath(threadId, "/sample"), args),
      );
      storePromptSuggestionState(queryClient, key, state);
      return state;
    },
    [queryClient, threadId],
  );

  const revalidate = useCallback(async () => {
    if (threadId === null) return null;
    const key = queryKeyRef.current;
    const state = await fetchPromptSuggestionState(threadId);
    storePromptSuggestionState(queryClient, key, state);
    return state;
  }, [queryClient, threadId]);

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
        : {
            state: query.data ?? null,
            setMode,
            sample,
            revalidate,
            recordEvent,
          },
    [threadId, query.data, setMode, sample, revalidate, recordEvent],
  );
}
