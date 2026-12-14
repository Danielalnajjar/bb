import { readFileSync, statSync } from "node:fs";
import { extname } from "node:path";
import {
  attachmentMediaType,
  attachmentMimeType,
  isGemini4Model,
  type PromptInput,
} from "@bb/domain";
import type { AcpContentBlock } from "../session/session-types.js";

type LocalFileInput = Extract<PromptInput, { type: "localFile" }>;

const MAX_INLINE_AUDIO_BYTES = 20 * 1024 * 1024;

const AUDIO_MIME_BY_EXTENSION: Readonly<Record<string, string>> = {
  ".aac": "audio/aac",
  ".flac": "audio/flac",
  ".m4a": "audio/mp4",
  ".mp3": "audio/mpeg",
  ".mp4": "audio/mp4",
  ".ogg": "audio/ogg",
  ".wav": "audio/wav",
  ".webm": "audio/webm",
};
const SUPPORTED_AUDIO_MIME_TYPES: ReadonlySet<string> = new Set(
  Object.values(AUDIO_MIME_BY_EXTENSION),
);

export interface AudioInputSession {
  dialectId: string;
  modelId: string | undefined;
  supportsAudioInput: boolean;
}

function hearsAudio(session: AudioInputSession): boolean {
  return (
    /^antigravity(?:-|$)/u.test(session.dialectId) &&
    isGemini4Model(session.modelId)
  );
}

function audioMimeType(item: LocalFileInput): string | undefined {
  const byExtension = AUDIO_MIME_BY_EXTENSION[extname(item.path).toLowerCase()];
  if (byExtension !== undefined) return byExtension;
  const declared = attachmentMimeType(item.mimeType);
  return declared !== undefined && SUPPORTED_AUDIO_MIME_TYPES.has(declared)
    ? declared
    : undefined;
}

function startsWith(bytes: Buffer, at: number, text: string): boolean {
  return bytes.subarray(at, at + text.length).toString("latin1") === text;
}

function hasAudioSignature(bytes: Buffer, mimeType: string): boolean {
  switch (mimeType) {
    case "audio/wav":
      return startsWith(bytes, 0, "RIFF") && startsWith(bytes, 8, "WAVE");
    case "audio/mpeg":
      return (
        startsWith(bytes, 0, "ID3") ||
        (bytes[0] === 0xff && ((bytes[1] ?? 0) & 0xe0) === 0xe0)
      );
    case "audio/mp4":
      return startsWith(bytes, 4, "ftyp");
    case "audio/webm":
      return (
        bytes[0] === 0x1a &&
        bytes[1] === 0x45 &&
        bytes[2] === 0xdf &&
        bytes[3] === 0xa3
      );
    case "audio/ogg":
      return startsWith(bytes, 0, "OggS");
    case "audio/aac":
      return (
        startsWith(bytes, 0, "ADIF") ||
        (bytes[0] === 0xff && ((bytes[1] ?? 0) & 0xf6) === 0xf0)
      );
    case "audio/flac":
      return startsWith(bytes, 0, "fLaC");
    default:
      return false;
  }
}

function quote(path: string): string {
  return JSON.stringify(path)
    .replaceAll("\u2028", "\\u2028")
    .replaceAll("\u2029", "\\u2029");
}

function inlineAudio(
  path: string,
  mimeType: string,
): AcpContentBlock[] | undefined {
  if (!(extname(path).toLowerCase() in AUDIO_MIME_BY_EXTENSION)) {
    return undefined;
  }
  let bytes: Buffer;
  try {
    bytes = readFileSync(path);
  } catch {
    return undefined;
  }
  if (!hasAudioSignature(bytes, mimeType)) return undefined;
  return [{ type: "audio", data: bytes.toString("base64"), mimeType }];
}

function note(text: string): AcpContentBlock[] {
  return [{ type: "text", text }];
}

export function audioAttachmentBlocks(
  item: LocalFileInput,
  session: AudioInputSession,
): AcpContentBlock[] | undefined {
  if (attachmentMediaType(item) !== "audio" || !hearsAudio(session)) {
    return undefined;
  }
  const quotedPath = quote(item.path);
  const mimeType = audioMimeType(item);
  if (mimeType === undefined) {
    return note(
      `[Attached audio ${quotedPath} is in a format bb cannot pass to this model. Tell the user to attach WAV, MP3, M4A, WebM, OGG, AAC or FLAC audio instead.]`,
    );
  }
  let sizeBytes: number;
  try {
    const stat = statSync(item.path);
    if (!stat.isFile() || stat.size === 0) throw new Error("not a recording");
    sizeBytes = stat.size;
  } catch {
    return note(
      `[Attached audio ${quotedPath} could not be read. Tell the user the recording could not be read; do not guess what it says.]`,
    );
  }
  if (session.supportsAudioInput && sizeBytes <= MAX_INLINE_AUDIO_BYTES) {
    const inline = inlineAudio(item.path, mimeType);
    if (inline !== undefined) return inline;
  }
  return note(
    `[Attached audio: ${quotedPath}. Listen to it by calling your read_file tool with this exact file path before you reply; what it says is part of the user's message. If read_file cannot open it, tell the user instead of guessing.]`,
  );
}
