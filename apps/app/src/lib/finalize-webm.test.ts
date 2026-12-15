import { describe, expect, it, vi } from "vitest";
import { finalizeLiveWebm } from "@/lib/finalize-webm";
import { startMediaRecorderCapture } from "@/lib/voice-capture";

const UNKNOWN = [0x01, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff];

function element(id: number[], data: number[], size?: number[]): number[] {
  const length = size ?? [0x40 | (data.length >> 8), data.length & 0xff];
  return [...id, ...length, ...data];
}

const ebmlHeader = (docType = "webm") =>
  element(
    [0x1a, 0x45, 0xdf, 0xa3],
    element(
      [0x42, 0x82],
      [...docType].map((c) => c.charCodeAt(0)),
    ),
  );
const info = element(
  [0x15, 0x49, 0xa9, 0x66],
  element([0x2a, 0xd7, 0xb1], [0x0f, 0x42, 0x40]),
);
const tracks = element(
  [0x16, 0x54, 0xae, 0x6b],
  element([0xae], element([0xd7], [1])),
);
const payloads = [
  [0x81, 0x00, 0x00, 0x80, 0x1f, 0x43, 0xb6, 0x75, ...UNKNOWN],
  [0x81, 0x00, 0x3c, 0x80, 0xfc, 0x1a, 0x45, 0xdf, 0xa3],
  [0x81, 0x00, 0x78, 0x80, ...UNKNOWN, 0x1f, 0x43, 0xb6, 0x75],
];

function cluster(timestamp: number, blocks: number[][], size?: number[]) {
  const data = [
    ...element([0xe7], [timestamp]),
    ...blocks.flatMap((block) => element([0xa3], block)),
  ];
  return element([0x1f, 0x43, 0xb6, 0x75], data, size);
}

function liveWebm(clusters: number[][], segmentSize?: number[]) {
  return new Uint8Array([
    ...ebmlHeader(),
    ...element(
      [0x18, 0x53, 0x80, 0x67],
      [...info, ...tracks, ...clusters.flat()],
      segmentSize ?? UNKNOWN,
    ),
  ]);
}
function readFinite(bytes: Uint8Array) {
  const vint = (at: number) => {
    const length = Math.clz32(bytes[at]!) - 23;
    let value = bytes[at]! & (0xff >> length);
    for (let i = 1; i < length; i += 1) value = value * 256 + bytes[at + i]!;
    return { length, value };
  };
  const header = (at: number) => {
    const idLength = Math.clz32(bytes[at]!) - 23;
    const id = [...bytes.subarray(at, at + idLength)]
      .map((b) => b.toString(16))
      .join("");
    const size = vint(at + idLength);
    if (size.value === 2 ** (7 * size.length) - 1)
      throw new Error("unknown size");
    return {
      id,
      start: at + idLength + size.length,
      end: at + idLength + size.length + size.value,
    };
  };
  const ebml = header(0);
  const segment = header(ebml.end);
  expect(segment.end).toBe(bytes.length);
  const blocks: number[][] = [];
  const clusterSizes: number[] = [];
  for (let at = segment.start; at < segment.end;) {
    const child = header(at);
    if (child.id === "1f43b675") {
      clusterSizes.push(child.end - child.start);
      for (let inner = child.start; inner < child.end;) {
        const block = header(inner);
        if (block.id === "a3")
          blocks.push([...bytes.subarray(block.start, block.end)]);
        inner = block.end;
      }
    }
    at = child.end;
  }
  return { blocks, clusterSizes };
}

describe("finalizeLiveWebm", () => {
  it("writes real Segment and Cluster sizes without changing any audio packet", () => {
    const live = liveWebm([
      cluster(0, [payloads[0]!, payloads[1]!], UNKNOWN),
      cluster(1, [payloads[2]!], UNKNOWN),
      cluster(2, [payloads[0]!], UNKNOWN),
    ]);
    const finalized = finalizeLiveWebm(live)!;

    expect(finalized.length).toBe(live.length);
    const { blocks, clusterSizes } = readFinite(finalized);
    expect(blocks).toEqual([
      payloads[0],
      payloads[1],
      payloads[2],
      payloads[0],
    ]);
    expect(clusterSizes).toHaveLength(3);
    const changed = [...live.keys()].filter((i) => live[i] !== finalized[i]);
    expect(changed.length).toBeLessThanOrEqual(4 * 8);
  });

  it("finalizes a recording with a single Cluster", () => {
    const finalized = finalizeLiveWebm(
      liveWebm([cluster(0, [payloads[1]!], UNKNOWN)]),
    )!;
    expect(readFinite(finalized).blocks).toEqual([payloads[1]]);
  });

  it("finalizes an unknown-size Segment whose Clusters are already sized", () => {
    const finalized = finalizeLiveWebm(
      liveWebm([cluster(0, [payloads[0]!]), cluster(1, [payloads[2]!])]),
    )!;
    expect(readFinite(finalized).blocks).toEqual([payloads[0], payloads[2]]);
  });

  it("leaves an already finite recording alone", () => {
    const clusters = [cluster(0, [payloads[0]!]), cluster(1, [payloads[1]!])];
    const size = clusters.flat().length + info.length + tracks.length;
    const finite = liveWebm(clusters, [0x40 | (size >> 8), size & 0xff]);
    expect(finalizeLiveWebm(finite)).toBeNull();
  });

  it.each([
    [
      "a truncated final block",
      (live: Uint8Array) => live.subarray(0, live.length - 3),
    ],
    [
      "trailing bytes after a sized Segment",
      (live: Uint8Array) =>
        new Uint8Array([...finalizeLiveWebm(live)!, 0xec, 0x80]),
    ],
    [
      "an unknown element inside a Cluster",
      () =>
        liveWebm([
          cluster(0, [payloads[0]!], UNKNOWN),
          [0x55, 0xaa, 0x81, 0x00],
        ]),
    ],
    [
      "an unknown-size Tracks element",
      () =>
        new Uint8Array([
          ...ebmlHeader(),
          0x18,
          0x53,
          0x80,
          0x67,
          ...UNKNOWN,
          0x16,
          0x54,
          0xae,
          0x6b,
          ...UNKNOWN,
        ]),
    ],
    [
      "a Matroska DocType",
      () =>
        new Uint8Array([
          ...ebmlHeader("matroska"),
          ...liveWebm([cluster(0, [payloads[0]!], UNKNOWN)]).subarray(
            ebmlHeader().length,
          ),
        ]),
    ],
    [
      "a Segment-level CRC-32",
      () =>
        liveWebm([
          element([0xbf], [1, 2, 3, 4]),
          cluster(0, [payloads[0]!], UNKNOWN),
        ]),
    ],
    [
      "a DocType too long to compare",
      () => {
        const fourByteSize = (n: number) => [
          0x10 | (n >>> 24),
          (n >>> 16) & 0xff,
          (n >>> 8) & 0xff,
          n & 0xff,
        ];
        const docType = [
          0x42,
          0x82,
          ...fourByteSize(200_000),
          ...new Array<number>(200_000).fill(0x77),
        ];
        return new Uint8Array([
          0x1a,
          0x45,
          0xdf,
          0xa3,
          ...fourByteSize(docType.length),
          ...docType,
        ]);
      },
    ],
    [
      "MP4 bytes",
      () =>
        new Uint8Array([
          0, 0, 0, 0x18, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d,
        ]),
    ],
    ["no bytes", () => new Uint8Array()],
  ])("keeps the original for %s", (_name, make) => {
    const live = liveWebm([
      cluster(0, [payloads[0]!], UNKNOWN),
      cluster(1, [payloads[1]!], UNKNOWN),
    ]);
    expect(finalizeLiveWebm(make(live))).toBeNull();
  });
});

describe("startMediaRecorderCapture", () => {
  it("returns MediaRecorder WebM with real Segment and Cluster sizes", async () => {
    const live = liveWebm([
      cluster(0, [payloads[0]!], UNKNOWN),
      cluster(1, [payloads[2]!], UNKNOWN),
    ]);
    const recorder = {
      mimeType: "audio/webm;codecs=opus",
      start() {},
      stop() {
        recorder.ondataavailable?.({ data: new Blob([live.subarray(0, 40)]) });
        recorder.ondataavailable?.({ data: new Blob([live.subarray(40)]) });
        recorder.onstop?.();
      },
      ondataavailable: null as null | ((event: { data: Blob }) => void),
      onstop: null as null | (() => void),
      onerror: null,
    };
    const capture = startMediaRecorderCapture({
      recorder: recorder as unknown as MediaRecorder,
      levels: null,
      fallbackMimeType: "audio/webm",
      timesliceMs: 250,
      onError: () => {},
    });

    const file = (await capture.stop())!;

    expect(file.name).toBe("recording.webm");
    expect(file.type).toBe("audio/webm;codecs=opus");
    const bytes = new Uint8Array(await file.arrayBuffer());
    expect(readFinite(bytes).blocks).toEqual([payloads[0], payloads[2]]);
  });

  it("keeps the original recording when it cannot be read for finalizing", async () => {
    const live = liveWebm([cluster(0, [payloads[0]!], UNKNOWN)]);
    const recorder = {
      mimeType: "audio/webm",
      start() {},
      stop() {
        recorder.ondataavailable?.({ data: new Blob([live]) });
        recorder.onstop?.();
      },
      ondataavailable: null as null | ((event: { data: Blob }) => void),
      onstop: null as null | (() => void),
      onerror: null,
    };
    const capture = startMediaRecorderCapture({
      recorder: recorder as unknown as MediaRecorder,
      levels: null,
      fallbackMimeType: "audio/webm",
      timesliceMs: 250,
      onError: () => {},
    });
    const read = vi
      .spyOn(Blob.prototype, "arrayBuffer")
      .mockRejectedValueOnce(new Error("read failed"));

    const file = (await capture.stop())!;
    read.mockRestore();

    expect(new Uint8Array(await file.arrayBuffer())).toEqual(live);
  });
});
