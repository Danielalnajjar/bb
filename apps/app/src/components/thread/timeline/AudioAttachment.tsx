import { useState, type ReactNode } from "react";
import { transcribeVoiceInput } from "@/lib/api";
import { fetchWithAppSurface } from "@/lib/app-surface";

async function transcribeAttachment(src: string, name: string) {
  const response = await fetchWithAppSurface(src);
  if (!response.ok) throw new Error("Could not load the recording.");
  const blob = await response.blob();
  const result = await transcribeVoiceInput(
    new File([blob], name, { type: blob.type }),
  );
  return result.text.trim() || "No speech detected.";
}

export function AudioAttachment({
  src,
  name,
  children,
}: {
  src: string;
  name: string;
  children: ReactNode;
}) {
  const [transcript, setTranscript] = useState<
    "idle" | "pending" | { text: string } | { error: string }
  >("idle");
  const transcribe = () => {
    setTranscript("pending");
    void transcribeAttachment(src, name).then(
      (text) => setTranscript({ text }),
      (cause: unknown) =>
        setTranscript({
          error:
            cause instanceof Error ? cause.message : "Transcription failed.",
        }),
    );
  };

  return (
    <div className="flex max-w-full flex-col items-start gap-1 text-xs">
      <audio
        controls
        preload="none"
        className="h-9 w-64 max-w-full"
        src={src}
        aria-label={name}
      />
      <div className="flex max-w-full items-center gap-2">
        {children}
        {typeof transcript === "string" || "error" in transcript ? (
          <button
            type="button"
            className="text-muted-foreground hover:underline"
            disabled={transcript === "pending"}
            onClick={transcribe}
          >
            {transcript === "pending" ? "Transcribing…" : "Transcribe"}
          </button>
        ) : null}
      </div>
      {typeof transcript !== "string" && "text" in transcript && (
        <p className="whitespace-pre-wrap select-text">{transcript.text}</p>
      )}
      {typeof transcript !== "string" && "error" in transcript && (
        <span role="alert">{transcript.error}</span>
      )}
    </div>
  );
}
