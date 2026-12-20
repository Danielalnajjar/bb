import { z } from "zod";

// Experimental trial API: next-message suggestions for owner-facing Codex
// threads. The server decides eligibility and mode; the composer only asks.

export const promptSuggestionModeValues = ["automatic", "button", "off"] as const;
export const promptSuggestionModeSchema = z.enum(promptSuggestionModeValues);
export type PromptSuggestionMode = z.infer<typeof promptSuggestionModeSchema>;

export const promptSuggestionIneligibleReasonValues = [
  "provider",
  "thread",
  "busy",
  "pending-interaction",
  "queued",
  "no-completed-turn",
  "not-owner-turn",
] as const;
export const promptSuggestionIneligibleReasonSchema = z.enum(
  promptSuggestionIneligibleReasonValues,
);
export type PromptSuggestionIneligibleReason = z.infer<
  typeof promptSuggestionIneligibleReasonSchema
>;

export const promptSuggestionStatusSchema = z.enum([
  "none",
  "pending",
  "ready",
  "empty",
  "failed",
]);

export const promptSuggestionStateSchema = z
  .object({
    mode: promptSuggestionModeSchema,
    eligible: z.boolean(),
    reason: promptSuggestionIneligibleReasonSchema.nullable(),
    sourceTurnId: z.string().nullable(),
    status: promptSuggestionStatusSchema,
    text: z.string().nullable(),
  })
  .strict();
export type PromptSuggestionState = z.infer<typeof promptSuggestionStateSchema>;

export const promptSuggestionModeRequestSchema = z
  .object({ mode: promptSuggestionModeSchema })
  .strict();
export type PromptSuggestionModeRequest = z.infer<
  typeof promptSuggestionModeRequestSchema
>;

export const promptSuggestionSampleRequestSchema = z
  .object({
    trigger: z.enum(["automatic", "button"]),
    sourceTurnId: z.string().min(1),
  })
  .strict();
export type PromptSuggestionSampleRequest = z.infer<
  typeof promptSuggestionSampleRequestSchema
>;

const metricLength = z.number().int().nonnegative().max(100_000);

export const promptSuggestionEventRequestSchema = z
  .object({
    kind: z.enum(["displayed", "inserted", "dismissed", "sent"]),
    sourceTurnId: z.string().min(1),
    insertedLength: metricLength.optional(),
    sentLength: metricLength.optional(),
    editDistance: metricLength.optional(),
  })
  .strict();
export type PromptSuggestionEventRequest = z.infer<
  typeof promptSuggestionEventRequestSchema
>;

export const promptSuggestionEventResponseSchema = z
  .object({ ok: z.literal(true) })
  .strict();
export type PromptSuggestionEventResponse = z.infer<
  typeof promptSuggestionEventResponseSchema
>;
