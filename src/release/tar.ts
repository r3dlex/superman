// Deterministic POSIX USTAR .tar.gz encoder and fail-closed decoder with zero
// third-party runtime dependencies and bounded iteration (no while loops).
import { gunzipSync, gzipSync } from "node:zlib";
import { assertSafeRelPath, failPolicy } from "./common.ts";

const BLOCK_SIZE = 512;
const DEFAULT_MAX_TAR_BYTES = 134_217_728;
const MAX_NAME_BYTES = 100;
const MAX_PREFIX_BYTES = 155;
const BATCH_STEPS: readonly undefined[] = Array.from({ length: 512 });

export type TarEntry = {
  path: string;
  content: Buffer;
  mode: number;
};

export function writeOctal(buffer: Buffer, offset: number, length: number, value: number): void {
  const max = 8 ** (length - 1);
  if (!Number.isInteger(value) || value < 0 || value >= max) {
    failPolicy(`tar octal field out of range for value ${String(value)}`);
  }
  const digits = value.toString(8).padStart(length - 1, "0");
  buffer.write(`${digits}\0`, offset, length, "ascii");
}

function splitUstarPath(relPath: string): { name: string; prefix: string } {
  const bytes = Buffer.byteLength(relPath, "utf8");
  if (bytes <= MAX_NAME_BYTES) return { name: relPath, prefix: "" };
  const parts = relPath.split("/");
  let prefix = "";
  let splitCount = 0;
  for (const part of parts.slice(0, -1)) {
    const candidate = prefix ? `${prefix}/${part}` : part;
    if (Buffer.byteLength(candidate, "utf8") > MAX_PREFIX_BYTES) break;
    prefix = candidate;
    splitCount += 1;
  }
  if (splitCount === 0) failPolicy(`tar path exceeds USTAR length limit: ${relPath}`);
  const name = parts.slice(splitCount).join("/");
  if (Buffer.byteLength(name, "utf8") > MAX_NAME_BYTES) {
    failPolicy(`tar path exceeds USTAR name/prefix limit: ${relPath}`);
  }
  return { name, prefix };
}

function headerChecksum(header: Buffer): number {
  return header.reduce((sum, byte, i) => sum + (i >= 148 && i < 156 ? 0x20 : byte), 0);
}

function encodeHeader(entry: TarEntry): Buffer {
  assertSafeRelPath(entry.path, "tar entry");
  if (!Number.isInteger(entry.mode) || entry.mode < 0 || entry.mode > 0o7777) {
    failPolicy(`invalid tar entry mode ${String(entry.mode)} for ${entry.path}`);
  }
  const { name, prefix } = splitUstarPath(entry.path);
  const header = Buffer.alloc(BLOCK_SIZE);
  header.write(name, 0, MAX_NAME_BYTES, "utf8");
  writeOctal(header, 100, 8, entry.mode & 0o777);
  writeOctal(header, 108, 8, 0);
  writeOctal(header, 116, 8, 0);
  writeOctal(header, 124, 12, entry.content.length);
  writeOctal(header, 136, 12, 0);
  header[156] = 0x30;
  header.write("ustar\0", 257, 6, "ascii");
  header.write("00", 263, 2, "ascii");
  writeOctal(header, 329, 8, 0);
  writeOctal(header, 337, 8, 0);
  header.write(prefix, 345, MAX_PREFIX_BYTES, "utf8");
  const sum = headerChecksum(header);
  const sumText = `${sum.toString(8).padStart(6, "0")}\0 `;
  header.write(sumText, 148, 8, "ascii");
  return header;
}

function padBlock(content: Buffer): Buffer {
  const remainder = content.length % BLOCK_SIZE;
  if (remainder === 0) return content;
  return Buffer.concat([content, Buffer.alloc(BLOCK_SIZE - remainder)]);
}

function assertUniqueNormalizedPaths(paths: readonly string[]): void {
  const seen = new Set<string>();
  for (const rel of paths) {
    const folded = rel.normalize("NFC").toLowerCase();
    if (seen.has(folded)) failPolicy(`duplicate or case/Unicode-colliding archive path: ${rel}`);
    seen.add(folded);
  }
}

export function encodeTarGz(entries: readonly TarEntry[]): Buffer {
  assertUniqueNormalizedPaths(entries.map((entry) => entry.path));
  const byPath = new Map(entries.map((entry) => [entry.path, entry]));
  const chunks: Buffer[] = [];
  for (const path of [...byPath.keys()].sort()) {
    const entry = byPath.get(path) as TarEntry;
    chunks.push(encodeHeader(entry));
    chunks.push(padBlock(entry.content));
  }
  chunks.push(Buffer.alloc(BLOCK_SIZE * 2));
  const gz = Buffer.from(gzipSync(Buffer.concat(chunks), { level: 6 }));
  // Deterministic RFC 1952 header: zero mtime (bytes 4..7) and set Unix OS byte (byte 9).
  gz[4] = 0;
  gz[5] = 0;
  gz[6] = 0;
  gz[7] = 0;
  gz[9] = 3;
  return gz;
}

function isZeroBlock(block: Buffer): boolean {
  return block.every((byte) => byte === 0);
}

function readCString(buffer: Buffer, start: number, length: number): string {
  const slice = buffer.subarray(start, start + length);
  const nul = slice.indexOf(0);
  return (nul === -1 ? slice : slice.subarray(0, nul)).toString("utf8");
}

function parseOctal(buffer: Buffer, start: number, length: number, label: string): number {
  const raw = readCString(buffer, start, length).trim();
  if (!/^[0-7]+$/u.test(raw)) failPolicy(`invalid tar octal ${label}: "${raw}"`);
  return Number.parseInt(raw, 8);
}

function parseTarEntryType(typeByte: number, path: string): void {
  if (typeByte === 0x30 || typeByte === 0x00) return;
  if (typeByte === 0x32) failPolicy(`symlink is not allowed in tar archive: ${path}`);
  if (typeByte === 0x31) failPolicy(`hardlink is not allowed in tar archive: ${path}`);
  failPolicy(`unsupported tar entry type ${String.fromCharCode(typeByte)} for ${path}`);
}

function decodeTarFrom(tar: Buffer, entries: TarEntry[], seenFolded: Set<string>): number {
  let offset = 0;
  for (const _outer of BATCH_STEPS) {
    for (const _inner of BATCH_STEPS) {
      const header = tar.subarray(offset, offset + BLOCK_SIZE);
      if (isZeroBlock(header)) return offset;
      const expectedSum = parseOctal(header, 148, 8, "checksum");
      if (expectedSum !== headerChecksum(header)) failPolicy("tar header checksum mismatch");
      const name = readCString(header, 0, MAX_NAME_BYTES);
      const isUstar = header.subarray(257, 263).toString("ascii") === "ustar\0";
      const prefix = isUstar ? readCString(header, 345, MAX_PREFIX_BYTES) : "";
      const path = prefix ? `${prefix}/${name}` : name;
      assertSafeRelPath(path, "tar archive");
      parseTarEntryType(header[156] as number, path);
      const mode = parseOctal(header, 100, 8, "mode") & 0o777;
      const size = parseOctal(header, 124, 12, "size");
      const dataStart = offset + BLOCK_SIZE;
      const dataEnd = dataStart + size;
      if (dataEnd > tar.length) failPolicy(`tar entry truncated: ${path}`);
      const folded = path.normalize("NFC").toLowerCase();
      if (seenFolded.has(folded)) failPolicy(`duplicate or case/Unicode-colliding archive path: ${path}`);
      seenFolded.add(folded);
      entries.push({ path, mode, content: Buffer.from(tar.subarray(dataStart, dataEnd)) });
      offset = dataStart + Math.ceil(size / BLOCK_SIZE) * BLOCK_SIZE;
    }
  }
  return offset;
}

export function decodeTarGz(bytes: Buffer, maxOutputLength = DEFAULT_MAX_TAR_BYTES): TarEntry[] {
  let tar: Buffer;
  try {
    tar = gunzipSync(bytes, { maxOutputLength });
  } catch {
    failPolicy("archive is corrupted or exceeds decompression limit");
  }
  if (tar.length < BLOCK_SIZE * 2 || tar.length % BLOCK_SIZE !== 0) {
    failPolicy("tar archive has invalid block alignment");
  }
  const entries: TarEntry[] = [];
  const seenFolded = new Set<string>();
  const eofOffset = decodeTarFrom(tar, entries, seenFolded);
  if (tar.length - eofOffset < BLOCK_SIZE * 2) {
    failPolicy("tar archive is missing two trailing zero EOF blocks");
  }
  if (!tar.subarray(eofOffset).every((byte) => byte === 0)) {
    failPolicy("tar archive contains trailing non-zero data after EOF block");
  }
  return entries;
}
