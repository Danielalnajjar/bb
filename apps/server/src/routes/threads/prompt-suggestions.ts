import {
  publicApiRoutes,
  typedRoutes,
  type PublicApiSchema,
} from "@bb/server-contract";
import type { Hono } from "hono";
import { ApiError } from "../../errors.js";
import { getRequestSource, type RequestSource } from "../../request-context.js";
import {
  getPromptSuggestionState,
  recordPromptSuggestionEvent,
  samplePromptSuggestion,
  setPromptSuggestionMode,
} from "../../services/threads/prompt-suggestions.js";
import type { AppDeps } from "../../types.js";

/**
 * Changing the mode or asking for a sample spends on the owner's behalf, so
 * only the owner's app or a direct owner API/CLI call may do it. Verified
 * plugins authenticate as the owner, and agents run the CLI, so both are
 * refused here even though the read route serves them.
 */
function readerOf(source: RequestSource): string {
  return source.kind === "app" ? `app:${source.surface}` : source.kind;
}

export function requireOwnerGesture(source: RequestSource): void {
  const owner =
    source.kind === "app" ||
    source.kind === "api" ||
    (source.kind === "cli" && source.unverifiedThreadId === null);
  if (!owner) {
    throw new ApiError(
      403,
      "forbidden",
      "Only the owner can change suggestion mode or request a suggestion",
    );
  }
}

export function requireOwnerOrPluginGesture(source: RequestSource): void {
  if (source.kind === "plugin") return;
  try {
    requireOwnerGesture(source);
  } catch {
    throw new ApiError(
      403,
      "forbidden",
      "Only the owner or a verified plugin can mark which turns a thread's suggestions follow",
    );
  }
}

export function registerThreadPromptSuggestionRoutes(
  app: Hono,
  deps: AppDeps,
): void {
  const { get, post } = typedRoutes<PublicApiSchema>(app, {
    onValidationError: (msg) => new ApiError(400, "invalid_request", msg),
  });
  const routes = publicApiRoutes.threads;

  get(routes.promptSuggestion, (context) =>
    context.json(
      getPromptSuggestionState(
        deps,
        context.req.param("id"),
        readerOf(getRequestSource(context)),
      ),
    ),
  );

  post(routes.setPromptSuggestionMode, (context, payload) => {
    requireOwnerGesture(getRequestSource(context));
    return context.json(
      setPromptSuggestionMode(deps, context.req.param("id"), payload.mode),
    );
  });

  post(routes.samplePromptSuggestion, async (context, payload) => {
    requireOwnerGesture(getRequestSource(context));
    return context.json(
      await samplePromptSuggestion(deps, context.req.param("id"), payload),
    );
  });

  post(routes.recordPromptSuggestionEvent, (context, payload) => {
    recordPromptSuggestionEvent(
      deps,
      context.req.param("id"),
      readerOf(getRequestSource(context)),
      payload,
    );
    return context.json({ ok: true as const, progress: "complete" as const });
  });
}
