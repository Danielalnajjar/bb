import { attachmentMimeType } from "@bb/domain";
import { decodeBase64Bytes } from "@/lib/base64-bytes";
import type { NativeShell } from "@/lib/native-shell/native-shell";
import { finalizeLiveWebm } from "@/lib/finalize-webm";
import type { VoiceLevels } from "@/lib/voice-levels";

export interface VoiceCapture {
  levels: VoiceLevels | null;
  stop(): Promise<File | null>;
  discard(): Promise<void>;
}

async function createRecordingFile(
  audioBlob: Blob,
  mimeType: string,
): Promise<File> {
  const type = attachmentMimeType(mimeType);
  const extension =
    type === "audio/ogg" ? "ogg" : type === "audio/mp4" ? "m4a" : "webm";
  const finalized =
    extension === "webm"
      ? await audioBlob
          .arrayBuffer()
          .then((buffer) => finalizeLiveWebm(new Uint8Array(buffer)))
          .catch(() => null)
      : null;
  return new File([finalized ?? audioBlob], `recording.${extension}`, {
    type: mimeType,
  });
}

export function startMediaRecorderCapture({
  recorder,
  levels,
  fallbackMimeType,
  timesliceMs,
  onError,
}: {
  recorder: MediaRecorder;
  levels: VoiceLevels | null;
  fallbackMimeType: string;
  timesliceMs: number;
  onError: () => void;
}): VoiceCapture {
  const chunks: Blob[] = [];
  recorder.ondataavailable = (event: BlobEvent) => {
    if (event.data.size > 0) chunks.push(event.data);
  };
  recorder.onerror = onError;
  const stopped = new Promise<string>((resolve) => {
    recorder.onstop = () => resolve(recorder.mimeType || fallbackMimeType);
  });
  recorder.start(timesliceMs);
  return {
    levels,
    async stop() {
      if (recorder.state !== "inactive") recorder.stop();
      const mimeType = await stopped;
      return chunks.length
        ? createRecordingFile(new Blob(chunks, { type: mimeType }), mimeType)
        : null;
    },
    async discard() {
      if (recorder.state !== "inactive") recorder.stop();
      await stopped;
    },
  };
}

export async function startNativeVoiceCapture(
  shell: NativeShell,
): Promise<VoiceCapture> {
  let level: number | null = null;
  const unsubscribe = shell.subscribe((event) => {
    if (event.type === "voice-level") level = event.level;
  });
  try {
    await shell.request("voice-recording", { action: "start" });
  } catch (error) {
    unsubscribe();
    throw error;
  }
  const finish = async (action: "stop" | "discard") => {
    try {
      return await shell.request("voice-recording", { action });
    } finally {
      unsubscribe();
    }
  };
  return {
    levels: { read: () => level },
    async stop() {
      const data = await finish("stop");
      if (typeof data !== "string") throw new Error("Invalid voice recording");
      return data
        ? new File([decodeBase64Bytes(data)], "recording.m4a", {
            type: "audio/mp4",
          })
        : null;
    },
    async discard() {
      await finish("discard");
    },
  };
}
