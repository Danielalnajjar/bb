import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { FetchedProjectAttachment } from "../project-attachments.js";
import { stagePromptAttachments } from "./prompt-attachments.js";

const roots: string[] = [];

afterEach(async () => {
  await Promise.all(
    roots.splice(0).map((root) => rm(root, { force: true, recursive: true })),
  );
});

async function* chunks(text: string): AsyncGenerator<Uint8Array> {
  if (text.length > 0) yield Buffer.from(text);
}

describe("stagePromptAttachments", () => {
  it("stages desktop WebM Opus and Safari MP4 AAC recordings with audio names and unchanged bytes", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "bb-stage-voice-"));
    roots.push(root);
    const bytes: Record<string, Buffer> = {
      "webm-ref": Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x01, 0x02, 0x03]),
      "mp4-ref": Buffer.from([0, 0, 0, 0x20, 0x66, 0x74, 0x79, 0x70, 0x4d]),
    };
    const staged = await stagePromptAttachments({
      fetchProjectAttachment: async ({ path }) => ({
        content: (async function* () {
          yield bytes[path]!;
        })(),
        sizeBytes: bytes[path]!.length,
      }),
      input: [
        {
          type: "localFile",
          path: "webm-ref",
          name: "recording.webm",
          mimeType: "audio/webm;codecs=opus",
        },
        {
          type: "localFile",
          path: "mp4-ref",
          name: "recording.mp4",
          mimeType: "audio/mp4;codecs=mp4a.40.2",
        },
      ],
      projectId: "project-1",
      requestId: "creq_23456789ab",
      threadId: "thread-1",
      threadStorageRootPath: root,
    });
    const files = staged.input.flatMap((item) =>
      item.type === "localFile" ? [item] : [],
    );
    expect(files.map((item) => path.basename(item.path))).toEqual([
      "recording.webm",
      "recording.m4a",
    ]);
    expect(files.map((item) => item.mimeType)).toEqual([
      "audio/webm;codecs=opus",
      "audio/mp4;codecs=mp4a.40.2",
    ]);
    expect(await readFile(files[0]!.path)).toEqual(bytes["webm-ref"]);
    expect(await readFile(files[1]!.path)).toEqual(bytes["mp4-ref"]);
    await staged.cleanup();
  });

  it("stages MP4 audio under an M4A suffix without renaming video or replacing files", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "bb-stage-audio-"));
    roots.push(root);
    const staged = await stagePromptAttachments({
      fetchProjectAttachment: async ({ path }) => ({
        content: chunks(path),
        sizeBytes: path.length,
      }),
      input: [
        {
          type: "localFile",
          path: "first",
          name: "voice.MP4",
          mimeType: "audio/mp4;codecs=mp4a.40.2",
        },
        {
          type: "localFile",
          path: "second",
          name: "voice.m4a",
          mimeType: "audio/mp4",
        },
        { type: "localFile", path: "clip.mp4", mimeType: "video/mp4" },
        { type: "localFile", path: "other.mp4" },
        { type: "localFile", path: "uploads/sound.mp4", mimeType: "audio/mp4" },
      ],
      projectId: "project-1",
      requestId: "creq_23456789ab",
      threadId: "thread-1",
      threadStorageRootPath: root,
    });
    const paths = staged.input.flatMap((item) =>
      item.type === "localFile" ? [item.path] : [],
    );
    expect(paths.map((p) => path.basename(p))).toEqual([
      "voice.m4a",
      "voice-2.m4a",
      "clip.mp4",
      "other.mp4",
      "sound.m4a",
    ]);
    expect(await Promise.all(paths.map((p) => readFile(p, "utf8")))).toEqual([
      "first",
      "second",
      "clip.mp4",
      "other.mp4",
      "uploads/sound.mp4",
    ]);
    await staged.cleanup();
    expect(await readdir(path.join(root, "thread-1"))).toEqual([]);
  });

  it.each<{ name: string; download: () => FetchedProjectAttachment }>([
    {
      name: "a download that ends before its reported length",
      download: () => ({ content: chunks("abc"), sizeBytes: 12 }),
    },
    {
      name: "an empty download with a reported length of zero",
      download: () => ({ content: chunks(""), sizeBytes: 0 }),
    },
    {
      name: "an empty download without a reported length",
      download: () => ({ content: chunks(""), sizeBytes: null }),
    },
  ])("rejects an image from $name", async ({ download }) => {
    const root = await mkdtemp(path.join(tmpdir(), "bb-stage-image-"));
    roots.push(root);

    await expect(
      stagePromptAttachments({
        fetchProjectAttachment: async () => download(),
        input: [{ type: "localImage", path: "capture.png" }],
        projectId: "project-1",
        requestId: "creq_23456789ab",
        threadId: "thread-1",
        threadStorageRootPath: root,
      }),
    ).rejects.toMatchObject({ code: "attachment_unavailable" });
    await expect(readdir(path.join(root, "thread-1"))).resolves.toEqual([]);
  });
});
