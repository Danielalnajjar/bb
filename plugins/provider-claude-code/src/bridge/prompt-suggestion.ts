import {
  query,
  type Options,
  type SDKMessage,
} from "@anthropic-ai/claude-agent-sdk";
import type { DynamicTool } from "@get-bb/plugin-sdk/provider-bridge";
import { z } from "zod";
import {
  buildSdkPermissionOptions,
  type SdkSessionOptions,
} from "./sdk-session.js";
import { buildBridgeMcpServer } from "./tool-proxy-mcp.js";
import { BB_BRIDGE_MCP_SERVER_NAME } from "../tool-classification.js";
import { claudeModelFallbackSystemMessageSchema } from "../schemas.js";

const TOOL_DENIAL = "Prompt suggestions cannot execute tools.";
const MAX_OUTPUT_CHARS = 8_000;
export const PROMPT_SUGGESTION_REQUEST_TIMEOUT_MS = 30_000;

const rateLimitInfoSchema = z
  .object({
    status: z.string(),
    rateLimitType: z.string().optional(),
    isUsingOverage: z.boolean().optional(),
    overageInUse: z.boolean().optional(),
  })
  .passthrough();

export type ClaudeRateLimitInfo = z.infer<typeof rateLimitInfoSchema>;

const rateLimitEventSchema = z.object({
  type: z.literal("rate_limit_event"),
  rate_limit_info: rateLimitInfoSchema,
});

const initMessageSchema = z.object({
  type: z.literal("system"),
  subtype: z.literal("init"),
  apiKeySource: z.string(),
  model: z.string().optional(),
});

const nativeSuggestionSchema = z.object({
  type: z.literal("prompt_suggestion"),
  suggestion: z.string(),
});

export interface ClaudeUsageObservation {
  apiKeySource: string | null;
  model: string | null;
  rateLimit: ClaudeRateLimitInfo | null;
}

export const UNOBSERVED_USAGE: ClaudeUsageObservation = {
  apiKeySource: null,
  model: null,
  rateLimit: null,
};

export function observeClaudeUsage(
  current: ClaudeUsageObservation,
  message: SDKMessage,
): ClaudeUsageObservation {
  const init = initMessageSchema.safeParse(message);
  if (init.success) {
    return {
      ...current,
      apiKeySource: init.data.apiKeySource,
      model: init.data.model ?? current.model,
    };
  }
  const rateLimit = rateLimitEventSchema.safeParse(message);
  if (rateLimit.success) {
    return { ...current, rateLimit: rateLimit.data.rate_limit_info };
  }
  return current;
}

export function readNativePromptSuggestion(message: SDKMessage): string | null {
  const parsed = nativeSuggestionSchema.safeParse(message);
  return parsed.success ? parsed.data.suggestion : null;
}

export function isFableModel(model: string): boolean {
  return /fable/iu.test(model);
}

export function promptSuggestionRefusal(
  observation: ClaudeUsageObservation,
  model: string | null,
): string | null {
  if (model === null) return "model-unknown";
  if (isFableModel(model)) return "fable-model";
  if (observation.apiKeySource === null) return "auth-unknown";
  if (observation.apiKeySource !== "none") return "api-key";
  const rateLimit = observation.rateLimit;
  if (rateLimit === null) return "rate-limit-unknown";
  if (rateLimit.status !== "allowed") return `rate-limit-${rateLimit.status}`;
  if (
    rateLimit.isUsingOverage === true ||
    rateLimit.overageInUse === true ||
    rateLimit.rateLimitType === "overage"
  ) {
    return "overage-in-use";
  }
  return null;
}

const resultUsageSchema = z
  .object({
    input_tokens: z.number().int().nonnegative().optional(),
    cache_creation_input_tokens: z.number().int().nonnegative().optional(),
    cache_read_input_tokens: z.number().int().nonnegative().optional(),
    output_tokens: z.number().int().nonnegative().optional(),
  })
  .passthrough();

const successResultSchema = z.object({
  type: z.literal("result"),
  subtype: z.literal("success"),
  is_error: z.boolean(),
  result: z.string(),
  usage: resultUsageSchema.optional(),
});

export interface ClaudePromptSuggestionResult {
  text: string | null;
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
}

export class PromptSuggestionRequestError extends Error {
  constructor(
    readonly code: "timeout" | "provider",
    message: string,
  ) {
    super(message);
  }
}

function hasToolUse(message: SDKMessage): boolean {
  if (message.type === "assistant") {
    return message.message.content.some((block) => block.type === "tool_use");
  }
  if (message.type === "stream_event") {
    const event = message.event;
    return (
      event.type === "content_block_start" &&
      event.content_block.type === "tool_use"
    );
  }
  return false;
}

function streamedTextLength(message: SDKMessage): number {
  if (message.type !== "stream_event") return 0;
  const event = message.event;
  return event.type === "content_block_delta" &&
    event.delta.type === "text_delta"
    ? event.delta.text.length
    : 0;
}

export function buildPromptSuggestionOptions(args: {
  sessionOptions: SdkSessionOptions;
  providerSessionId: string;
  model: string;
  dynamicTools: readonly DynamicTool[];
  abortController: AbortController;
  onToolAttempt: () => void;
}): Options {
  const options = args.sessionOptions;
  const deny = async () => {
    args.onToolAttempt();
    return { behavior: "deny" as const, message: TOOL_DENIAL };
  };
  return {
    abortController: args.abortController,
    cwd: options.cwd,
    systemPrompt: options.systemPrompt,
    ...buildSdkPermissionOptions({
      allowBypassPermissions: options.allowBypassPermissions,
      permissionMode: options.permissionMode,
    }),
    ...(options.disallowedTools
      ? { disallowedTools: options.disallowedTools }
      : {}),
    model: args.model,
    ...(options.effort ? { effort: options.effort } : {}),
    ...(options.thinking ? { thinking: options.thinking } : {}),
    env: options.env ?? process.env,
    ...(options.pathToClaudeCodeExecutable
      ? { pathToClaudeCodeExecutable: options.pathToClaudeCodeExecutable }
      : {}),
    ...(options.plugins ? { plugins: options.plugins } : {}),
    ...(options.extraArgs ? { extraArgs: options.extraArgs } : {}),
    ...(options.additionalDirectories
      ? { additionalDirectories: [...options.additionalDirectories] }
      : {}),
    ...(options.sandbox ? { sandbox: options.sandbox } : {}),
    settingSources: ["user", "project", "local"],
    settings: {
      ...(typeof options.settings === "object" ? options.settings : {}),
      disableAllHooks: true,
    },
    hooks: {
      PreToolUse: [
        {
          hooks: [
            async () => {
              args.onToolAttempt();
              return {
                hookSpecificOutput: {
                  hookEventName: "PreToolUse" as const,
                  permissionDecision: "deny" as const,
                  permissionDecisionReason: TOOL_DENIAL,
                },
              };
            },
          ],
        },
      ],
    },
    resume: args.providerSessionId,
    forkSession: true,
    persistSession: false,
    promptSuggestions: false,
    maxTurns: 1,
    includePartialMessages: true,
    canUseTool: deny,
    ...(args.dynamicTools.length > 0
      ? {
          mcpServers: {
            [BB_BRIDGE_MCP_SERVER_NAME]: buildBridgeMcpServer(
              [...args.dynamicTools],
              async () => {
                args.onToolAttempt();
                return { content: TOOL_DENIAL, isError: true };
              },
            ),
          },
        }
      : {}),
  };
}

export async function requestClaudePromptSuggestion(args: {
  sessionOptions: SdkSessionOptions;
  providerSessionId: string;
  model: string;
  dynamicTools: readonly DynamicTool[];
  prompt: string;
  signal: AbortSignal;
  timeoutMs?: number;
  runQuery?: typeof query;
}): Promise<ClaudePromptSuggestionResult | null> {
  if (args.signal.aborted) return null;
  const controller = new AbortController();
  let attemptedTool = false;
  const options = buildPromptSuggestionOptions({
    sessionOptions: args.sessionOptions,
    providerSessionId: args.providerSessionId,
    model: args.model,
    dynamicTools: args.dynamicTools,
    abortController: controller,
    onToolAttempt: () => {
      attemptedTool = true;
    },
  });
  let stopWaiting = (): void => {};
  let timedOut = false;
  const stopped = new Promise<null>((resolve) => {
    stopWaiting = () => resolve(null);
  });
  const abort = (): void => {
    controller.abort();
    stopWaiting();
  };
  args.signal.addEventListener("abort", abort, { once: true });
  const timeout = setTimeout(() => {
    timedOut = true;
    abort();
  }, args.timeoutMs ?? PROMPT_SUGGESTION_REQUEST_TIMEOUT_MS);
  const runQuery = args.runQuery ?? query;
  const session = runQuery({ prompt: args.prompt, options });
  const consume = async (): Promise<ClaudePromptSuggestionResult> => {
    let outputLength = 0;
    for await (const message of session) {
      if (
        message.type === "system" &&
        claudeModelFallbackSystemMessageSchema.safeParse(message).success
      ) {
        throw new PromptSuggestionRequestError("provider", "model fallback");
      }
      if (hasToolUse(message)) {
        throw new PromptSuggestionRequestError("provider", "attempted a tool");
      }
      outputLength += streamedTextLength(message);
      if (outputLength > MAX_OUTPUT_CHARS) {
        throw new PromptSuggestionRequestError("provider", "output too long");
      }
      if (message.type !== "result") continue;
      if (attemptedTool) {
        throw new PromptSuggestionRequestError("provider", "attempted a tool");
      }
      const result = successResultSchema.safeParse(message);
      if (!result.success || result.data.is_error) {
        throw new PromptSuggestionRequestError("provider", "result failed");
      }
      const text = result.data.result.trim();
      if (text.length > MAX_OUTPUT_CHARS) {
        throw new PromptSuggestionRequestError("provider", "output too long");
      }
      const usage = result.data.usage ?? {};
      const cachedInputTokens = usage.cache_read_input_tokens ?? 0;
      return {
        text: text.length === 0 ? null : text,
        inputTokens:
          (usage.input_tokens ?? 0) +
          (usage.cache_creation_input_tokens ?? 0) +
          cachedInputTokens,
        cachedInputTokens,
        outputTokens: usage.output_tokens ?? 0,
      };
    }
    throw new PromptSuggestionRequestError("provider", "stream ended early");
  };
  try {
    const answer = await Promise.race([consume(), stopped]);
    if (timedOut) {
      throw new PromptSuggestionRequestError("timeout", "request timed out");
    }
    return args.signal.aborted ? null : answer;
  } catch (error) {
    if (timedOut) {
      throw new PromptSuggestionRequestError("timeout", "request timed out");
    }
    if (args.signal.aborted) return null;
    throw error;
  } finally {
    clearTimeout(timeout);
    args.signal.removeEventListener("abort", abort);
    controller.abort();
    session.close();
  }
}
