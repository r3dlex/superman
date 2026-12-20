import assert from "node:assert/strict";
import { test } from "node:test";
import { deflateRawSync } from "node:zlib";
import { zipContent, zipEntries, zipEntry } from "./extract-zip.ts";

const ZIP_VERSION_2_0 = 20;
const NO_FLAGS = 0;
const ZERO_DOS_TIME = 0;
const ZERO_DOS_DATE = 0;
const UNUSED_CRC32 = 0;

const LOCAL_HEADER = {
  size: 30,
  signature: 0x04034b50,
  versionNeededOffset: 4,
  flagsOffset: 6,
  methodOffset: 8,
  modTimeOffset: 10,
  modDateOffset: 12,
  crc32Offset: 14,
  compressedSizeOffset: 18,
  uncompressedSizeOffset: 22,
  nameLengthOffset: 26,
  extraLengthOffset: 28,
} as const;

const CENTRAL_HEADER = {
  size: 46,
  signature: 0x02014b50,
  versionMadeByOffset: 4,
  versionNeededOffset: 6,
  flagsOffset: 8,
  methodOffset: 10,
  modTimeOffset: 12,
  modDateOffset: 14,
  crc32Offset: 16,
  compressedSizeOffset: 20,
  uncompressedSizeOffset: 24,
  nameLengthOffset: 28,
  extraLengthOffset: 30,
  commentLengthOffset: 32,
  diskNumberOffset: 34,
  internalAttributesOffset: 36,
  externalAttributesOffset: 38,
  localHeaderOffset: 42,
} as const;

const END_OF_CENTRAL_DIRECTORY = {
  size: 22,
  signature: 0x06054b50,
  diskNumberOffset: 4,
  centralDirDiskOffset: 6,
  diskEntryCountOffset: 8,
  totalEntryCountOffset: 10,
  centralDirSizeOffset: 12,
  centralDirOffset: 16,
  commentLengthOffset: 20,
} as const;

function buildSingleEntryZip(name: string, content: Buffer, method: 0 | 8): Buffer {
  const compressed = method === 0 ? content : deflateRawSync(content);
  const nameBytes = Buffer.from(name, "utf8");
  const local = Buffer.alloc(LOCAL_HEADER.size);
  local.writeUInt32LE(LOCAL_HEADER.signature, 0);
  local.writeUInt16LE(ZIP_VERSION_2_0, LOCAL_HEADER.versionNeededOffset);
  local.writeUInt16LE(NO_FLAGS, LOCAL_HEADER.flagsOffset);
  local.writeUInt16LE(method, LOCAL_HEADER.methodOffset);
  local.writeUInt16LE(ZERO_DOS_TIME, LOCAL_HEADER.modTimeOffset);
  local.writeUInt16LE(ZERO_DOS_DATE, LOCAL_HEADER.modDateOffset);
  local.writeUInt32LE(UNUSED_CRC32, LOCAL_HEADER.crc32Offset);
  local.writeUInt32LE(compressed.length, LOCAL_HEADER.compressedSizeOffset);
  local.writeUInt32LE(content.length, LOCAL_HEADER.uncompressedSizeOffset);
  local.writeUInt16LE(nameBytes.length, LOCAL_HEADER.nameLengthOffset);
  local.writeUInt16LE(0, LOCAL_HEADER.extraLengthOffset);
  const central = Buffer.alloc(CENTRAL_HEADER.size);
  central.writeUInt32LE(CENTRAL_HEADER.signature, 0);
  central.writeUInt16LE(ZIP_VERSION_2_0, CENTRAL_HEADER.versionMadeByOffset);
  central.writeUInt16LE(ZIP_VERSION_2_0, CENTRAL_HEADER.versionNeededOffset);
  central.writeUInt16LE(NO_FLAGS, CENTRAL_HEADER.flagsOffset);
  central.writeUInt16LE(method, CENTRAL_HEADER.methodOffset);
  central.writeUInt16LE(ZERO_DOS_TIME, CENTRAL_HEADER.modTimeOffset);
  central.writeUInt16LE(ZERO_DOS_DATE, CENTRAL_HEADER.modDateOffset);
  central.writeUInt32LE(UNUSED_CRC32, CENTRAL_HEADER.crc32Offset);
  central.writeUInt32LE(compressed.length, CENTRAL_HEADER.compressedSizeOffset);
  central.writeUInt32LE(content.length, CENTRAL_HEADER.uncompressedSizeOffset);
  central.writeUInt16LE(nameBytes.length, CENTRAL_HEADER.nameLengthOffset);
  central.writeUInt16LE(0, CENTRAL_HEADER.extraLengthOffset);
  central.writeUInt16LE(0, CENTRAL_HEADER.commentLengthOffset);
  central.writeUInt16LE(0, CENTRAL_HEADER.diskNumberOffset);
  central.writeUInt16LE(0, CENTRAL_HEADER.internalAttributesOffset);
  central.writeUInt32LE(0, CENTRAL_HEADER.externalAttributesOffset);
  central.writeUInt32LE(0, CENTRAL_HEADER.localHeaderOffset);
  const body = Buffer.concat([local, nameBytes, compressed]);
  const centralBytes = Buffer.concat([central, nameBytes]);
  const end = Buffer.alloc(END_OF_CENTRAL_DIRECTORY.size);
  end.writeUInt32LE(END_OF_CENTRAL_DIRECTORY.signature, 0);
  end.writeUInt16LE(0, END_OF_CENTRAL_DIRECTORY.diskNumberOffset);
  end.writeUInt16LE(0, END_OF_CENTRAL_DIRECTORY.centralDirDiskOffset);
  end.writeUInt16LE(1, END_OF_CENTRAL_DIRECTORY.diskEntryCountOffset);
  end.writeUInt16LE(1, END_OF_CENTRAL_DIRECTORY.totalEntryCountOffset);
  end.writeUInt32LE(centralBytes.length, END_OF_CENTRAL_DIRECTORY.centralDirSizeOffset);
  end.writeUInt32LE(body.length, END_OF_CENTRAL_DIRECTORY.centralDirOffset);
  end.writeUInt16LE(0, END_OF_CENTRAL_DIRECTORY.commentLengthOffset);
  return Buffer.concat([body, centralBytes, end]);
}

test("the archive's entries are read with their names and sizes", () => {
  const archive = buildSingleEntryZip("deno", Buffer.from("the runtime\n"), 8);
  const entries = zipEntries(archive);
  assert.equal(entries.length, 1);
  assert.equal(entries[0]?.name, "deno");
  assert.equal(entries[0]?.method, 8);
  assert.equal(entries[0]?.uncompressedSize, 12);
});

test("a deflated entry is inflated to its recorded content", () => {
  const content = Buffer.from("the runtime\n");
  const archive = buildSingleEntryZip("deno", content, 8);
  const entry = zipEntry(archive, "deno");
  assert.ok(entry);
  assert.deepEqual(zipContent(archive, entry), content);
});

test("a stored entry is read without inflating it", () => {
  const content = Buffer.from("the runtime\n");
  const archive = buildSingleEntryZip("deno", content, 0);
  const entry = zipEntry(archive, "deno");
  assert.ok(entry);
  assert.deepEqual(zipContent(archive, entry), content);
});

test("an entry that is not there is not invented", () => {
  const archive = buildSingleEntryZip("deno", Buffer.from("x"), 0);
  assert.equal(zipEntry(archive, "denort"), undefined);
});

test("an archive that is not a zip is refused", () => {
  assert.throws(() => zipEntries(Buffer.from("not a zip at all")), /not a zip/u);
});

test("an unsupported compression method is refused rather than guessed at", () => {
  const archive = buildSingleEntryZip("deno", Buffer.from("x"), 0);
  const entry = zipEntry(archive, "deno");
  assert.ok(entry);
  const broken = { ...entry, method: 99 };
  assert.throws(() => zipContent(archive, broken), /unsupported compression method/u);
});
