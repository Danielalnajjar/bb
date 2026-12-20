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
  replacePromptSuggestionState,
  storePromptSuggestionState,
} from "@/hooks/cache-owners/prompt-suggestion-cache-owner";
import { request } from "@/lib/api";
import { appSurfaceRequestInit } from "@/lib/app-surface";
import { promptSuggestionQueryKeyPrefix } from "./query-keys";
import { useThread } from "./thread-queries";

const PENDING_POLL_MS = 1_500;
const PENDING_POLL_LIMIT_MS = 50_000;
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

export function usePromptSuggestion({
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
  const queryKey = useMemo(
    () => [
      ...promptSuggestionQueryKeyPrefix(threadId),
      thread?.status ?? null,
      thread?.updatedAt ?? null,
      thread?.queuedMessageCount ?? null,
    ],
    [threadId, thread?.status, thread?.updatedAt, thread?.queuedMessageCount],
  );
  const pendingSince = useRef(new Map<string, number>());
  const modeGeneration = useRef(0);
  const order = useRef({ next: 0, applied: 0 });
  const begin = useCallback(() => ++order.current.next, []);
  const claim = useCallback((ticket: number) => {
    if (ticket < order.current.applied) return false;
    order.current.applied = ticket;
    return true;
  }, []);

  const query = useQuery({
    queryKey,
    queryFn: async ({ signal }) => {
      const request = begin();
      const next = await fetchPromptSuggestionState(threadId!, signal);
      const cached = queryClient.getQueryData<PromptSuggestionState>(queryKey);
      if (!claim(request) && cached !== undefined) return cached;
      return mergePromptSuggestionState(cached, next);
    },
    enabled: threadId !== null && thread !== undefined,
    staleTime: 0,
    refetchInterval: (current) => {
      const state = current.state.data;
      if (state === undefined || state.sourceTurnId === null) return false;
      if (state.status !== "pending") {
        pendingSince.current.delete(state.sourceTurnId);
        return false;
      }
      const since = pendingSince.current.get(state.sourceTurnId) ?? Date.now();
      pendingSince.current.set(state.sourceTurnId, since);
      return Date.now() - since < PENDING_POLL_LIMIT_MS
        ? PENDING_POLL_MS
        : false;
    },
  });

  const setMode = useCallback(
    async (mode: PromptSuggestionMode) => {
      if (threadId === null) return;
      const key = queryKey;
      const generation = ++modeGeneration.current;
      const state = promptSuggestionStateSchema.parse(
        await postJson(promptSuggestionPath(threadId, "/mode"), { mode }),
      );
      if (generation !== modeGeneration.current) return;
      claim(begin());
      replacePromptSuggestionState(queryClient, key, state);
    },
    [begin, claim, queryClient, queryKey, threadId],
  );

  const sample = useCallback(
    async (args: { trigger: "automatic" | "button"; sourceTurnId: string }) => {
      if (threadId === null) throw new Error("No thread");
      const key = queryKey;
      const request = begin();
      const state = promptSuggestionStateSchema.parse(
        await postJson(promptSuggestionPath(threadId, "/sample"), args),
      );
      if (claim(request)) storePromptSuggestionState(queryClient, key, state);
      return state;
    },
    [begin, claim, queryClient, queryKey, threadId],
  );

  const revalidate = useCallback(async () => {
    if (threadId === null) return null;
    const key = queryKey;
    const request = begin();
    const state = await fetchPromptSuggestionState(threadId);
    if (claim(request)) replacePromptSuggestionState(queryClient, key, state);
    return state;
  }, [begin, claim, queryClient, queryKey, threadId]);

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
