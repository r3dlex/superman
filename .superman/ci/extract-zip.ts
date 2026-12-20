import { inflateRawSync } from "node:zlib";

export type ZipEntry = {
  name: string;
  method: number;
  compressedSize: number;
  uncompressedSize: number;
  localOffset: number;
};

const LOCAL_SIGNATURE = 0x04034b50;
const CENTRAL_SIGNATURE = 0x02014b50;
const END_SIGNATURE = 0x06054b50;
const EOCD_MIN_BYTES = 22;
const MAX_ZIP_COMMENT_BYTES = 0xffff;
const EOCD_ENTRY_COUNT_OFFSET = 10;
const EOCD_CENTRAL_DIR_OFFSET = 16;
const CENTRAL_HEADER_FIXED_BYTES = 46;
const LOCAL_HEADER_FIXED_BYTES = 30;
const METHOD_STORED = 0;
const METHOD_DEFLATED = 8;

function u16(bytes: Buffer, at: number): number {
  return bytes.readUInt16LE(at);
}
function u32(bytes: Buffer, at: number): number {
  return bytes.readUInt32LE(at);
}

export function zipEntries(archive: Buffer): ZipEntry[] {
  const minEndOffset = Math.max(0, archive.length - EOCD_MIN_BYTES - MAX_ZIP_COMMENT_BYTES);
  let end = -1;
  for (let at = archive.length - EOCD_MIN_BYTES; at >= minEndOffset; at -= 1) {
    if (u32(archive, at) === END_SIGNATURE) {
      end = at;
      break;
    }
  }
  if (end < 0) throw new Error("the archive is not a zip: no end-of-central-directory record");
  const count = u16(archive, end + EOCD_ENTRY_COUNT_OFFSET);
  let at = u32(archive, end + EOCD_CENTRAL_DIR_OFFSET);
  const entries: ZipEntry[] = [];
  for (let index = 0; index < count; index += 1) {
    if (u32(archive, at) !== CENTRAL_SIGNATURE) throw new Error("the archive's central directory is malformed");
    const nameLength = u16(archive, at + 28);
    const extraLength = u16(archive, at + 30);
    const commentLength = u16(archive, at + 32);
    entries.push({
      name: archive
        .subarray(at + CENTRAL_HEADER_FIXED_BYTES, at + CENTRAL_HEADER_FIXED_BYTES + nameLength)
        .toString("utf8"),
      method: u16(archive, at + 10),
      compressedSize: u32(archive, at + 20),
      uncompressedSize: u32(archive, at + 24),
      localOffset: u32(archive, at + 42),
    });
    at += CENTRAL_HEADER_FIXED_BYTES + nameLength + extraLength + commentLength;
  }
  return entries;
}

export function zipContent(archive: Buffer, entry: ZipEntry): Buffer {
  if (u32(archive, entry.localOffset) !== LOCAL_SIGNATURE)
    throw new Error(`the archive's local header for ${entry.name} is malformed`);
  const nameLength = u16(archive, entry.localOffset + 26);
  const extraLength = u16(archive, entry.localOffset + 28);
  const start = entry.localOffset + LOCAL_HEADER_FIXED_BYTES + nameLength + extraLength;
  const raw = archive.subarray(start, start + entry.compressedSize);
  const content =
    entry.method === METHOD_STORED
      ? Buffer.from(raw)
      : entry.method === METHOD_DEFLATED
        ? inflateRawSync(raw)
        : undefined;
  if (!content) throw new Error(`unsupported compression method ${entry.method} for ${entry.name}`);
  if (content.length !== entry.uncompressedSize)
    throw new Error(`the archive's entry ${entry.name} does not hold its recorded size`);
  return content;
}

export function zipEntry(archive: Buffer, name: string): ZipEntry | undefined {
  return zipEntries(archive).find((entry) => entry.name === name);
}
