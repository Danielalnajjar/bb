const EBML_HEADER = 0x1a45dfa3;
const DOC_TYPE = 0x4282;
const SEGMENT = 0x18538067;
const CLUSTER = 0x1f43b675;
const VOID = 0xec;
const WEBM = [0x77, 0x65, 0x62, 0x6d];

const SEEK_HEAD = 0x114d9b74;
const INFO = 0x1549a966;
const TRACKS = 0x1654ae6b;
const CUES = 0x1c53bb6b;
const ATTACHMENTS = 0x1941a469;
const CHAPTERS = 0x1043a770;
const TAGS = 0x1254c367;
const TIMESTAMP = 0xe7;
const SILENT_TRACKS = 0x5854;
const POSITION = 0xa7;
const PREV_SIZE = 0xab;
const SIMPLE_BLOCK = 0xa3;
const BLOCK_GROUP = 0xa0;
const ENCRYPTED_BLOCK = 0xaf;

const SEGMENT_CHILDREN = new Set([
  SEEK_HEAD,
  INFO,
  TRACKS,
  CLUSTER,
  CUES,
  ATTACHMENTS,
  CHAPTERS,
  TAGS,
  VOID,
]);

const CLUSTER_CHILDREN = new Set([
  TIMESTAMP,
  SILENT_TRACKS,
  POSITION,
  PREV_SIZE,
  SIMPLE_BLOCK,
  BLOCK_GROUP,
  ENCRYPTED_BLOCK,
  VOID,
]);

interface ElementHeader {
  id: number;
  sizeOffset: number;
  sizeLength: number;
  size: number | null;
  dataOffset: number;
}

function readHeader(bytes: Uint8Array, offset: number): ElementHeader | null {
  const first = bytes[offset];
  if (first === undefined || first === 0) return null;
  const idLength = Math.clz32(first) - 23;
  if (idLength > 4 || offset + idLength > bytes.length) return null;
  let id = 0;
  for (let i = 0; i < idLength; i += 1) id = id * 256 + bytes[offset + i]!;

  const sizeOffset = offset + idLength;
  const sizeFirst = bytes[sizeOffset];
  if (sizeFirst === undefined || sizeFirst === 0) return null;
  const sizeLength = Math.clz32(sizeFirst) - 23;
  if (sizeOffset + sizeLength > bytes.length) return null;
  const valueMask = 0xff >> sizeLength;
  let size = sizeFirst & valueMask;
  let unknown = size === valueMask;
  for (let i = 1; i < sizeLength; i += 1) {
    const byte = bytes[sizeOffset + i]!;
    size = size * 256 + byte;
    unknown &&= byte === 0xff;
  }
  if (!unknown && size > Number.MAX_SAFE_INTEGER) return null;
  return {
    id,
    sizeOffset,
    sizeLength,
    size: unknown ? null : size,
    dataOffset: sizeOffset + sizeLength,
  };
}

function isWebmDocType(bytes: Uint8Array, header: ElementHeader): boolean {
  const end = header.dataOffset + header.size!;
  let offset = header.dataOffset;
  while (offset < end) {
    const child = readHeader(bytes, offset);
    if (!child || child.size === null || child.dataOffset + child.size > end)
      return false;
    if (child.id === DOC_TYPE) {
      const docType = bytes.subarray(
        child.dataOffset,
        child.dataOffset + child.size,
      );
      return (
        docType.length === WEBM.length &&
        docType.every((byte, i) => byte === WEBM[i])
      );
    }
    offset = child.dataOffset + child.size;
  }
  return false;
}

function findClusterEnd(
  bytes: Uint8Array,
  dataOffset: number,
  segmentEnd: number,
): number | null {
  let offset = dataOffset;
  while (offset < segmentEnd) {
    const child = readHeader(bytes, offset);
    if (!child) return null;
    if (!CLUSTER_CHILDREN.has(child.id)) {
      return SEGMENT_CHILDREN.has(child.id) ? offset : null;
    }
    if (child.size === null || child.dataOffset + child.size > segmentEnd)
      return null;
    offset = child.dataOffset + child.size;
  }
  return offset;
}

export function finalizeLiveWebm(
  bytes: Uint8Array,
): Uint8Array<ArrayBuffer> | null {
  const ebml = readHeader(bytes, 0);
  if (
    !ebml ||
    ebml.id !== EBML_HEADER ||
    ebml.size === null ||
    !isWebmDocType(bytes, ebml)
  )
    return null;

  const segment = readHeader(bytes, ebml.dataOffset + ebml.size);
  if (!segment || segment.id !== SEGMENT) return null;
  const segmentEnd =
    segment.size === null ? bytes.length : segment.dataOffset + segment.size;
  if (segmentEnd !== bytes.length) return null;

  const sizes: Array<{ header: ElementHeader; size: number }> = [];
  if (segment.size === null)
    sizes.push({ header: segment, size: segmentEnd - segment.dataOffset });

  let offset = segment.dataOffset;
  while (offset < segmentEnd) {
    const element = readHeader(bytes, offset);
    if (!element || !SEGMENT_CHILDREN.has(element.id)) return null;
    if (element.size === null) {
      if (element.id !== CLUSTER) return null;
      const end = findClusterEnd(bytes, element.dataOffset, segmentEnd);
      if (end === null) return null;
      sizes.push({ header: element, size: end - element.dataOffset });
      offset = end;
    } else {
      if (element.dataOffset + element.size > segmentEnd) return null;
      offset = element.dataOffset + element.size;
    }
  }
  if (sizes.length === 0) return null;

  const finalized = bytes.slice();
  for (const { header, size } of sizes) {
    if (size >= 2 ** (7 * header.sizeLength) - 1) return null;
    let remaining = size;
    for (let i = header.sizeLength - 1; i >= 0; i -= 1) {
      finalized[header.sizeOffset + i] = remaining % 256;
      remaining = Math.floor(remaining / 256);
    }
    finalized[header.sizeOffset] |= 0x80 >> (header.sizeLength - 1);
  }
  return finalized;
}
