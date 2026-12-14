const CODEX_NATIVE_VOICE_MODEL = "gpt-6.3-astra";

const ANTIGRAVITY_PROVIDER_ID = "acp-antigravity";

const GEMINI_4_MODEL =
  /^gemini-4-[a-z0-9]+(?:-(?:none|low|medium|high|xhigh|max))?$/u;
const GEMINI_4_ORCHESTRATOR_MODEL =
  /^gemini-pro-orchestrator(?:-(?:neon|carbon|argon|hydrogen))?$/u;

export function isGemini4Model(model: string | undefined): boolean {
  return (
    model !== undefined &&
    (GEMINI_4_MODEL.test(model) || GEMINI_4_ORCHESTRATOR_MODEL.test(model))
  );
}

export function attachesOriginalRecording({
  provider,
  model,
}: {
  provider: string | undefined;
  model: string | undefined;
}): boolean {
  if (provider === "codex") return model === CODEX_NATIVE_VOICE_MODEL;
  return provider === ANTIGRAVITY_PROVIDER_ID && isGemini4Model(model);
}
