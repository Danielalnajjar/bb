import { mkdtempSync, rmSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { AcpContentBlock } from "../session/session-types.js";
import {
  audioAttachmentBlocks,
  type AudioInputSession,
} from "./audio-input.js";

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

function recording(name: string, bytes = "audio-bytes"): string {
  const path = join(dir, name);
  writeFileSync(path, bytes);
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
    const path = recording("recording.webm", "opus-bytes");
    expect(
      audioAttachmentBlocks(
        file(path, "audio/webm;codecs=opus"),
        gemini({ supportsAudioInput: true }),
      ),
    ).toEqual([
      {
        type: "audio",
        data: Buffer.from("opus-bytes").toString("base64"),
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
    ["recording", "audio/webm", "audio/webm"],
  ])("labels %s (%s) as %s", (name, mimeType, expected) => {
    expect(
      audioAttachmentBlocks(
        file(recording(name), mimeType),
        gemini({ supportsAudioInput: true }),
      ),
    ).toEqual([expect.objectContaining({ type: "audio", mimeType: expected })]);
  });

  it.each([
    ["false", false],
    ["absent", false],
  ])(
    "names the staged path and read_file when audio is %s",
    (_label, supportsAudioInput) => {
      const path = recording("recording.m4a");
      const blocks = audioAttachmentBlocks(
        file(path, "audio/mp4"),
        gemini({ supportsAudioInput }),
      );
      expect(blocks).toHaveLength(1);
      expect(blocks![0]).toMatchObject({ type: "text" });
      const text = textOf(blocks![0]);
      expect(text).toContain(JSON.stringify(path));
      expect(text).toContain("read_file");
      expect(text).not.toContain("transcri");
    },
  );

  it("escapes quotes, brackets and newlines in the path", () => {
    const path = recording('we"ird] name\n[x].m4a');
    const [block] = audioAttachmentBlocks(file(path, "audio/mp4"), gemini())!;
    const text = textOf(block);
    expect(text).toContain(JSON.stringify(path));
    expect(text.split("\n")).toHaveLength(1);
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

  it("notes an empty file instead of sending it", () => {
    const path = recording("recording.m4a", "");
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
      file(recording("recording.aiff"), "audio/aiff"),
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
        expect(
          audioAttachmentBlocks(
            file(recording("recording.m4a"), "audio/mp4"),
            gemini({ dialectId, modelId }),
          ),
        ).toBeDefined();
      }
    },
  );
});
