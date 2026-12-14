import { mkdtempSync, rmSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { AcpContentBlock } from "../session/session-types.js";
import {
  audioAttachmentBlocks,
  type AudioInputSession,
} from "./audio-input.js";

const SIGNATURES: Record<string, Buffer> = {
  ".wav": Buffer.concat([
    Buffer.from("RIFF"),
    Buffer.alloc(4),
    Buffer.from("WAVE"),
  ]),
  ".mp3": Buffer.from("ID3\u0004"),
  ".m4a": Buffer.concat([Buffer.alloc(4), Buffer.from("ftypM4A ")]),
  ".mp4": Buffer.concat([Buffer.alloc(4), Buffer.from("ftypisom")]),
  ".webm": Buffer.from([0x1a, 0x45, 0xdf, 0xa3]),
  ".ogg": Buffer.from("OggS"),
  ".aac": Buffer.from([0xff, 0xf1, 0x50, 0x80]),
  ".flac": Buffer.from("fLaC"),
};

function textOf(block: AcpContentBlock | undefined): string {
  return typeof block?.text === "string" ? block.text : "";
}

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "bb-audio-input-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const gemini = (
  overrides: Partial<AudioInputSession> = {},
): AudioInputSession => ({
  dialectId: "antigravity-custom",
  modelId: "gemini-4-neon-high",
  supportsAudioInput: false,
  ...overrides,
});

function recording(name: string, content?: Buffer): string {
  const path = join(dir, name);
  const extension = name.includes(".")
    ? name.slice(name.lastIndexOf(".")).toLowerCase()
    : "";
  writeFileSync(
    path,
    content ??
      Buffer.concat([
        SIGNATURES[extension] ?? Buffer.alloc(0),
        Buffer.from("audio-bytes"),
      ]),
  );
  return path;
}

function file(path: string, mimeType?: string) {
  return {
    type: "localFile" as const,
    path,
    ...(mimeType === undefined ? {} : { mimeType }),
  };
}

describe("audioAttachmentBlocks", () => {
  it("sends inline audio from the staged bytes when audio is advertised", () => {
    const path = recording("recording.webm");
    expect(
      audioAttachmentBlocks(
        file(path, "audio/webm;codecs=opus"),
        gemini({ supportsAudioInput: true }),
      ),
    ).toEqual([
      {
        type: "audio",
        data: Buffer.concat([
          SIGNATURES[".webm"]!,
          Buffer.from("audio-bytes"),
        ]).toString("base64"),
        mimeType: "audio/webm",
      },
    ]);
  });

  it.each([
    ["recording.m4a", "audio/mp4", "audio/mp4"],
    ["recording.wav", "audio/wav", "audio/wav"],
    ["recording.mp3", "audio/mpeg", "audio/mpeg"],
    ["recording.ogg", "audio/ogg", "audio/ogg"],
    ["recording.aac", undefined, "audio/aac"],
    ["recording.flac", "audio/flac", "audio/flac"],
    ["recording.mp4", "audio/mp4;codecs=mp4a.40.2", "audio/mp4"],
    ["RECORDING.M4A", "audio/mp4", "audio/mp4"],
  ])("labels %s (%s) as %s", (name, mimeType, expected) => {
    expect(
      audioAttachmentBlocks(
        file(recording(name), mimeType),
        gemini({ supportsAudioInput: true }),
      ),
    ).toEqual([expect.objectContaining({ type: "audio", mimeType: expected })]);
  });

  it("names the staged path and read_file when audio is not advertised", () => {
    const path = recording("recording.m4a");
    const blocks = audioAttachmentBlocks(
      file(path, "audio/mp4"),
      gemini({ supportsAudioInput: false }),
    );
    expect(blocks).toHaveLength(1);
    const text = textOf(blocks![0]);
    expect(blocks![0]).toMatchObject({ type: "text" });
    expect(text).toContain(JSON.stringify(path));
    expect(text).toContain("read_file");
    expect(text).not.toContain("transcri");
  });

  it("escapes quotes, brackets, newlines and line separators in the path", () => {
    const path = recording('we"ird] name\n\u2028[x].m4a');
    const [block] = audioAttachmentBlocks(file(path, "audio/mp4"), gemini())!;
    const text = textOf(block);
    expect(text).toContain('we\\"ird] name\\n\\u2028[x].m4a');
    expect(text.split("\n")).toHaveLength(1);
    expect(text).not.toContain("\u2028");
  });

  it("names the path instead of inlining a file over the inline limit", () => {
    const path = recording("recording.wav");
    truncateSync(path, 21 * 1024 * 1024);
    const [block] = audioAttachmentBlocks(
      file(path, "audio/wav"),
      gemini({ supportsAudioInput: true }),
    )!;
    expect(block).toMatchObject({ type: "text" });
    expect(textOf(block)).toContain(JSON.stringify(path));
  });

  it("never reads a file into the prompt unless its bytes are the claimed audio", () => {
    for (const [name, mimeType, content] of [
      ["secret.wav", "audio/wav", Buffer.from("-----BEGIN PRIVATE KEY-----")],
      ["spoof.m4a", "audio/mp4", SIGNATURES[".webm"]!],
      ["recording", "audio/webm", SIGNATURES[".webm"]!],
    ] as const) {
      const path = recording(name, content);
      const blocks = audioAttachmentBlocks(
        file(path, mimeType),
        gemini({ supportsAudioInput: true }),
      );
      expect(blocks).toHaveLength(1);
      expect(blocks![0]).toMatchObject({ type: "text" });
      expect(textOf(blocks![0])).toContain("read_file");
      expect(JSON.stringify(blocks)).not.toContain("PRIVATE KEY");
    }
  });

  it("notes an empty file instead of sending it", () => {
    const path = recording("recording.m4a", Buffer.alloc(0));
    const [block] = audioAttachmentBlocks(
      file(path, "audio/mp4"),
      gemini({ supportsAudioInput: true }),
    )!;
    expect(textOf(block)).toContain("could not be read");
  });

  it("notes a missing file and a directory instead of throwing", () => {
    for (const path of [join(dir, "missing.webm"), dir]) {
      const blocks = audioAttachmentBlocks(
        file(path, "audio/webm"),
        gemini({ supportsAudioInput: true }),
      );
      expect(textOf(blocks![0])).toContain("could not be read");
    }
  });

  it("names an unsupported audio format without reading the file", () => {
    const [block] = audioAttachmentBlocks(
      file(recording("recording.aiff", Buffer.from("FORM")), "audio/aiff"),
      gemini({ supportsAudioInput: true }),
    )!;
    expect(textOf(block)).toContain("cannot pass");
  });

  it("leaves video, other files and unknown media to the file link", () => {
    expect(
      audioAttachmentBlocks(file(recording("clip.mp4"), "video/mp4"), gemini()),
    ).toBeUndefined();
    expect(
      audioAttachmentBlocks(file(recording("clip.webm")), gemini()),
    ).toBeUndefined();
    expect(
      audioAttachmentBlocks(
        file(recording("notes.txt"), "text/plain"),
        gemini(),
      ),
    ).toBeUndefined();
    expect(
      audioAttachmentBlocks(
        file(recording("bin"), "application/pdf"),
        gemini(),
      ),
    ).toBeUndefined();
  });

  it.each([
    ["Claude via agy", { modelId: "claude-opus-5-5-high" }],
    ["Gemini 3.8", { modelId: "gemini-3.8-flash-high" }],
    ["no known model", { modelId: undefined }],
    ["another ACP agent", { dialectId: "acp" }],
    ["Gemini 4 on another agent", { dialectId: "opencode" }],
  ])("keeps the file link for %s", (_label, override) => {
    expect(
      audioAttachmentBlocks(
        file(recording("recording.m4a"), "audio/mp4"),
        gemini({ ...override, supportsAudioInput: true }),
      ),
    ).toBeUndefined();
  });

  it.each(["antigravity", "antigravity-custom"])(
    "applies to the %s dialect and its orchestrator aliases",
    (dialectId) => {
      for (const modelId of [
        "gemini-pro-orchestrator",
        "gemini-pro-orchestrator-neon",
        "gemini-4-carbon-low",
      ]) {
        const blocks = audioAttachmentBlocks(
          file(recording("recording.m4a"), "audio/mp4"),
          gemini({ dialectId, modelId, supportsAudioInput: true }),
        );
        expect(blocks).toEqual([
          expect.objectContaining({ type: "audio", mimeType: "audio/mp4" }),
        ]);
      }
    },
  );
});
