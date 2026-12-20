import {
  publicApiRoutes,
  typedRoutes,
  type PublicApiSchema,
} from "@bb/server-contract";
import type { Hono } from "hono";
import { ApiError } from "../../errors.js";
import {
  getPromptSuggestionState,
  recordPromptSuggestionEvent,
  samplePromptSuggestion,
  setPromptSuggestionMode,
} from "../../services/threads/prompt-suggestions.js";
import type { AppDeps } from "../../types.js";

export function registerThreadPromptSuggestionRoutes(
  app: Hono,
  deps: AppDeps,
): void {
  const { get, post } = typedRoutes<PublicApiSchema>(app, {
    onValidationError: (msg) => new ApiError(400, "invalid_request", msg),
  });
  const routes = publicApiRoutes.threads;

  get(routes.promptSuggestion, (context) =>
    context.json(getPromptSuggestionState(deps, context.req.param("id"))),
  );

  post(routes.setPromptSuggestionMode, (context, payload) =>
    context.json(
      setPromptSuggestionMode(deps, context.req.param("id"), payload.mode),
    ),
  );

  post(routes.samplePromptSuggestion, async (context, payload) =>
    context.json(
      await samplePromptSuggestion(deps, context.req.param("id"), payload),
    ),
  );

  post(routes.recordPromptSuggestionEvent, (context, payload) => {
    recordPromptSuggestionEvent(deps, context.req.param("id"), payload);
    return context.json({ ok: true as const });
  });
}
