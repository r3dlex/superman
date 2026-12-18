import { spawnSync } from "node:child_process";
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { gunzipSync, gzipSync } from "node:zlib";
import { afterEach, expect, test } from "vitest";
import { resolveOnDiskSkillsDir, resolveReleaseRoot } from "../src/harness.ts";
import {
  assemblePlatformBundle,
  assembleSourceBundle,
  embeddedSchemaDigests,
  extractVerifiedTarGz,
  formatSha256Sums,
  isAllowlistedBundlePath,
  verifyEmbeddedSchemaParity,
  verifyExtractedBundleTree,
  verifySha256Sums,
} from "../src/release/assemble.ts";
import { loadReleasePolicy, sha256Hex } from "../src/release/manifest.ts";
import { decodeTarGz, encodeTarGz, type TarEntry, writeOctal } from "../src/release/tar.ts";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeMinimalReleaseSource(): string {
  const root = makeTempDir("superman-min-src-");
  mkdirSync(join(root, "src", "biome"), { recursive: true });
  mkdirSync(join(root, "schema"), { recursive: true });
  mkdirSync(join(root, "skills", "ship"), { recursive: true });
  mkdirSync(join(root, ".superman"), { recursive: true });
  writeFileSync(join(root, "src", "main.ts"), "export const ok = true;\n");
  writeFileSync(join(root, "src", "main.test.ts"), "// excluded\n");
  writeFileSync(join(root, "src", "biome", "no-comments.ts"), "export const noComments = undefined;\n");
  for (const name of ["config", "hook", "lock", "receipt", "vault"]) {
    cpSync(join(REPO_ROOT, "schema", `${name}.v1.json`), join(root, "schema", `${name}.v1.json`));
  }
  cpSync(join(REPO_ROOT, "skills", "ship", "SKILL.md"), join(root, "skills", "ship", "SKILL.md"));
  cpSync(join(REPO_ROOT, "README.md"), join(root, "README.md"));
  cpSync(join(REPO_ROOT, "LICENSE"), join(root, "LICENSE"));
  cpSync(join(REPO_ROOT, ".superman", "runtime.json"), join(root, ".superman", "runtime.json"));
  cpSync(join(REPO_ROOT, ".superman", "deno.json"), join(root, ".superman", "deno.json"));
  return root;
}

function rawTarWithMutatedHeader(entry: TarEntry, mutate: (header: Buffer) => void, fixChecksum = true): Buffer {
  const gz = encodeTarGz([entry]);
  const tar = Buffer.from(gunzipSync(gz));
  mutate(tar.subarray(0, 512));
  if (fixChecksum) {
    tar.fill(0x20, 148, 156);
    let sum = 0;
    for (let i = 0; i < 512; i += 1) sum += tar[i] as number;
    tar.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148, 8, "ascii");
  }
  return gzipSync(tar);
}

test("encodeTarGz and decodeTarGz are deterministic, POSIX-tar compatible, preserve modes, and handle USTAR prefix paths", () => {
  const longPath = `${"a".repeat(60)}/${"b".repeat(60)}/file.txt`;
  const entries: TarEntry[] = [
    { path: "bin/superman", content: Buffer.alloc(512, 0x41), mode: 0o755 },
    { path: "empty.txt", content: Buffer.alloc(0), mode: 0o644 },
    { path: longPath, content: Buffer.from("long-path-content\n"), mode: 0o644 },
  ];
  const gz1 = encodeTarGz(entries);
  const gz2 = encodeTarGz([...entries].reverse());
  expect(gz1.equals(gz2)).toBe(true);
  expect(gz1[4]).toBe(0);
  expect(gz1[5]).toBe(0);
  expect(gz1[6]).toBe(0);
  expect(gz1[7]).toBe(0);
  expect(gz1[9]).toBe(3);

  // Verify exact POSIX USTAR header fields on the first encoded record.
  const rawTar = gunzipSync(gz1);
  expect(rawTar.subarray(108, 116).toString("ascii")).toBe("0000000\0");
  expect(rawTar.subarray(116, 124).toString("ascii")).toBe("0000000\0");
  expect(rawTar.subarray(136, 148).toString("ascii")).toBe("00000000000\0");
  expect(rawTar.subarray(257, 263).toString("ascii")).toBe("ustar\0");
  expect(rawTar.subarray(263, 265).toString("ascii")).toBe("00");
  expect(rawTar.subarray(329, 337).toString("ascii")).toBe("0000000\0");
  expect(rawTar.subarray(337, 345).toString("ascii")).toBe("0000000\0");

  // Exact USTAR name (100B, no NUL in name field), exact prefix+name (155B/100B), multi-byte UTF-8 prefix split at earlier slash, and lowercase vs uppercase Unicode folding ("ß" vs "ss").
  const exact100 = "a".repeat(100);
  const exactPrefixName = `${"p".repeat(155)}/${"n".repeat(100)}`;
  const utf8MultiSlash = `${"é".repeat(40)}/${"é".repeat(40)}/file.txt`;
  const boundaryEntries: TarEntry[] = [
    { path: exact100, content: Buffer.from("100"), mode: 0o644 },
    { path: exactPrefixName, content: Buffer.from("256"), mode: 0o644 },
    { path: utf8MultiSlash, content: Buffer.from("utf8"), mode: 0o644 },
    { path: "ss.txt", content: Buffer.from("ss"), mode: 0o644 },
    { path: "ß.txt", content: Buffer.from("eszett"), mode: 0o644 },
  ];
  const boundaryDecoded = decodeTarGz(encodeTarGz(boundaryEntries));
  expect(boundaryDecoded.map((e: TarEntry) => e.path)).toEqual([
    exact100,
    exactPrefixName,
    "ss.txt",
    "ß.txt",
    utf8MultiSlash,
  ]);
  expect(decodeTarGz(encodeTarGz([]))).toEqual([]);

  // Iterative tar decoder handles 12,000 entries without recursion/stack overflow.
  const manyEntries: TarEntry[] = Array.from({ length: 12_000 }, (_v, i) => ({
    path: `f/${String(i).padStart(5, "0")}.txt`,
    content: Buffer.alloc(0),
    mode: 0o644,
  }));
  const decodedMany = decodeTarGz(encodeTarGz(manyEntries));
  expect(decodedMany).toHaveLength(12_000);
  expect(decodedMany[11_999]?.path).toBe("f/11999.txt");

  const decoded = decodeTarGz(gz1);
  expect(decoded.map((e: TarEntry) => ({ path: e.path, mode: e.mode, len: e.content.length }))).toEqual([
    { path: longPath, mode: 0o644, len: 18 },
    { path: "bin/superman", mode: 0o755, len: 512 },
    { path: "empty.txt", mode: 0o644, len: 0 },
  ]);

  // Verify real system /usr/bin/tar reads our POSIX USTAR .tar.gz cleanly.
  const archiveFile = join(makeTempDir("superman-tar-check-"), "bundle.tar.gz");
  writeFileSync(archiveFile, gz1);
  const listing = spawnSync("tar", ["-tzf", archiveFile], { encoding: "utf8", timeout: 10_000 });
  expect(listing.status, listing.stderr).toBe(0);
  expect(listing.stdout.trim().split("\n")).toEqual([longPath, "bin/superman", "empty.txt"]);
});

test("encodeTarGz and decodeTarGz fail closed on collisions, long unsplit paths, corrupt archives, symlinks, and hardlinks", () => {
  expect(() =>
    encodeTarGz([
      { path: "README.md", content: Buffer.from("a"), mode: 0o644 },
      { path: "readme.md", content: Buffer.from("b"), mode: 0o644 },
    ]),
  ).toThrow("case/Unicode-colliding");
  expect(() =>
    encodeTarGz([
      { path: "cafe\u0301.txt", content: Buffer.from("a"), mode: 0o644 },
      { path: "caf\u00e9.txt", content: Buffer.from("b"), mode: 0o644 },
    ]),
  ).toThrow("case/Unicode-colliding");
  expect(() => encodeTarGz([{ path: "../escape", content: Buffer.from("x"), mode: 0o644 }])).toThrow(
    "unsafe relative path",
  );
  expect(() => encodeTarGz([{ path: "ok.txt", content: Buffer.from("x"), mode: -1 }])).toThrow(
    "invalid tar entry mode",
  );
  expect(() => encodeTarGz([{ path: "ok.txt", content: Buffer.from("x"), mode: 0o10000 }])).toThrow(
    "invalid tar entry mode",
  );
  expect(() => encodeTarGz([{ path: "ok.txt", content: Buffer.from("x"), mode: 1.5 }])).toThrow(
    "invalid tar entry mode",
  );
  const octBuf = Buffer.alloc(8);
  expect(() => writeOctal(octBuf, 0, 4, -1)).toThrow("tar octal field out of range");
  expect(() => writeOctal(octBuf, 0, 4, 0o1000)).toThrow("tar octal field out of range");
  expect(() => writeOctal(octBuf, 0, 4, 1.5)).toThrow("tar octal field out of range");
  expect(() => encodeTarGz([{ path: "a".repeat(120), content: Buffer.from("x"), mode: 0o644 }])).toThrow(
    "USTAR length limit",
  );
  expect(() => encodeTarGz([{ path: `${"é".repeat(80)}/a.txt`, content: Buffer.from("x"), mode: 0o644 }])).toThrow(
    "USTAR length limit",
  );
  expect(() => encodeTarGz([{ path: `a/${"é".repeat(51)}.ts`, content: Buffer.from("x"), mode: 0o644 }])).toThrow(
    "USTAR name/prefix limit",
  );
  expect(() =>
    encodeTarGz([{ path: `${"a".repeat(50)}/${"b".repeat(101)}`, content: Buffer.from("x"), mode: 0o644 }]),
  ).toThrow("USTAR name/prefix limit");
  expect(() => encodeTarGz([{ path: "ok.txt", content: Buffer.from("x"), mode: 0o7777 }])).not.toThrow();

  expect(() => decodeTarGz(Buffer.from("not-gzip"))).toThrow("corrupted");
  const bigGz = encodeTarGz([{ path: "big.txt", content: Buffer.alloc(4096, 1), mode: 0o644 }]);
  expect(() => decodeTarGz(bigGz, 1024)).toThrow("corrupted or exceeds decompression limit");
  expect(() => decodeTarGz(gzipSync(Buffer.alloc(512)))).toThrow("invalid block alignment");
  expect(() => decodeTarGz(gzipSync(Buffer.alloc(1025)))).toThrow("invalid block alignment");

  const baseEntry: TarEntry = { path: "README.md", content: Buffer.from("hi"), mode: 0o644 };
  expect(() =>
    decodeTarGz(
      rawTarWithMutatedHeader(
        baseEntry,
        (h: Buffer) => {
          h[0] = 0x58;
        },
        false,
      ),
    ),
  ).toThrow("checksum mismatch");
  expect(() =>
    decodeTarGz(
      rawTarWithMutatedHeader(baseEntry, (h: Buffer) => {
        h[156] = 0x32;
      }),
    ),
  ).toThrow("symlink is not allowed");
  expect(() =>
    decodeTarGz(
      rawTarWithMutatedHeader(baseEntry, (h: Buffer) => {
        h[156] = 0x31;
      }),
    ),
  ).toThrow("hardlink is not allowed");
  expect(() =>
    decodeTarGz(
      rawTarWithMutatedHeader(baseEntry, (h: Buffer) => {
        h[156] = 0x35;
      }),
    ),
  ).toThrow("unsupported tar entry type");
  expect(() =>
    decodeTarGz(
      rawTarWithMutatedHeader(baseEntry, (h: Buffer) => {
        h.write("zzzzzzz\0", 100, 8, "ascii");
      }),
    ),
  ).toThrow("invalid tar octal mode");
  expect(() =>
    decodeTarGz(
      rawTarWithMutatedHeader(baseEntry, (h: Buffer) => {
        h.write("x000644\0", 100, 8, "ascii");
      }),
    ),
  ).toThrow("invalid tar octal mode");
  expect(() =>
    decodeTarGz(
      rawTarWithMutatedHeader(baseEntry, (h: Buffer) => {
        h.write("000644x\0", 100, 8, "ascii");
      }),
    ),
  ).toThrow("invalid tar octal mode");
  expect(
    decodeTarGz(
      rawTarWithMutatedHeader(baseEntry, (h: Buffer) => {
        h.write(" 000644\0", 100, 8, "ascii");
      }),
    )[0]?.mode,
  ).toBe(0o644);
  expect(() =>
    decodeTarGz(
      rawTarWithMutatedHeader(baseEntry, (h: Buffer) => {
        h.fill(0, 0, 100);
        h.write("../evil", 0, 7, "utf8");
      }),
    ),
  ).toThrow("unsafe relative path");
  expect(() =>
    decodeTarGz(
      rawTarWithMutatedHeader(baseEntry, (h: Buffer) => {
        h.write("00000077777\0", 124, 12, "ascii");
      }),
    ),
  ).toThrow("tar entry truncated");

  // Trailer-less 1024-byte archive, single-zero-block EOF, and smuggled entry after lone zero block fail closed.
  const fullBlockTar = Buffer.from(
    gunzipSync(encodeTarGz([{ path: "README.md", content: Buffer.alloc(512, 0x61), mode: 0o644 }])),
  );
  expect(() => decodeTarGz(gzipSync(fullBlockTar.subarray(0, 1024)))).toThrow("missing two trailing zero EOF blocks");
  expect(() => decodeTarGz(gzipSync(Buffer.concat([fullBlockTar.subarray(0, 1024), Buffer.alloc(512)])))).toThrow(
    "missing two trailing zero EOF blocks",
  );
  const smuggledTar = Buffer.concat([
    fullBlockTar.subarray(0, 1024),
    Buffer.alloc(512),
    fullBlockTar.subarray(0, 1024),
    Buffer.alloc(1024),
  ]);
  expect(() => decodeTarGz(gzipSync(smuggledTar))).toThrow("trailing non-zero data after EOF block");

  // Duplicate entries in a raw concatenated tar fail closed.
  const oneTar = Buffer.from(gunzipSync(encodeTarGz([baseEntry])));
  const singleRec = oneTar.subarray(0, 1024);
  const dupTar = Buffer.concat([singleRec, singleRec, Buffer.alloc(1024)]);
  expect(() => decodeTarGz(gzipSync(dupTar))).toThrow("duplicate or case/Unicode-colliding");

  // Entry with mode 0 encodes and decodes cleanly (boundary >= 0).
  const modeZero = decodeTarGz(encodeTarGz([{ path: "zero.txt", content: Buffer.from("0"), mode: 0 }]));
  expect(modeZero[0]?.mode).toBe(0);

  // Entry with typeflag NUL (legacy V7 regular file without ustar magic) ignores bytes 345..499 prefix garbage.
  const v7 = decodeTarGz(
    rawTarWithMutatedHeader(baseEntry, (h: Buffer) => {
      h[156] = 0x00;
      h.fill(0, 257, 263);
      h.write("spoofed-prefix", 345, 14, "utf8");
    }),
  );
  expect(v7).toHaveLength(1);
  expect(v7[0]?.path).toBe("README.md");
});

test("isAllowlistedBundlePath enforces source vs platform allowlists, forbidden exclusions, and path safety", () => {
  const policy = loadReleasePolicy(REPO_ROOT);
  const skills = ["ship", "adr-rule"];
  expect(isAllowlistedBundlePath("src/main.ts", "source", policy, skills)).toBe(true);
  expect(isAllowlistedBundlePath("src/main.ts", "platform", policy, skills)).toBe(false);
  expect(isAllowlistedBundlePath("superman", "platform", policy, skills)).toBe(true);
  expect(isAllowlistedBundlePath("superman", "source", policy, skills)).toBe(false);
  expect(isAllowlistedBundlePath("schema/config.v1.json", "platform", policy, skills)).toBe(true);
  expect(isAllowlistedBundlePath("skills/ship/SKILL.md", "platform", policy, skills)).toBe(true);
  expect(isAllowlistedBundlePath("LICENSE", "source", policy, skills)).toBe(true);

  const distinctExactPolicy = structuredClone(policy);
  distinctExactPolicy.manifest.allowlist.sourceArchive.exact.push("NOTICE");
  distinctExactPolicy.manifest.allowlist.sourceArchive.excludePatterns.push("src/excluded.ts", "superman");
  expect(isAllowlistedBundlePath("NOTICE", "source", distinctExactPolicy, skills)).toBe(true);
  expect(isAllowlistedBundlePath("NOTICE", "platform", distinctExactPolicy, skills)).toBe(false);
  expect(isAllowlistedBundlePath("src/excluded.ts", "source", distinctExactPolicy, skills)).toBe(false);
  expect(isAllowlistedBundlePath("src/EXCLUDED.ts", "source", distinctExactPolicy, skills)).toBe(false);
  expect(isAllowlistedBundlePath("superman", "platform", distinctExactPolicy, skills)).toBe(true);

  for (const denied of [
    "",
    "/abs",
    "a\\b",
    "a\0b",
    "bad\npath",
    "../escape",
    "src/a\\b.ts",
    "src/a\nb.ts",
    "src//a.ts",
    "src/./a.ts",
    "src/../src/a.ts",
    "src/__proto__/x.ts",
    "src/main.test.ts",
    "xschema/config.v1.json",
    "schema/config.v1.json.bak",
    "other/ship/SKILL.md",
    "skills/ship",
    "skills/ship/.env.local",
    "skills/ship/app.PEM",
    "test/a.test.ts",
    ".scratch/a.md",
    ".archgate/adrs/SUP-001.md",
    ".github/workflows/ci.yml",
    "node_modules/pkg/index.js",
    ".superman/release/manifest.json",
    ".claude-plugin/marketplace.json",
    ".agents/plugins/marketplace.json",
    "package.json",
    "pnpm-lock.yaml",
    "secrets/key.pem",
    "certs/app.key",
    ".env.local",
    "skills/tdd/SKILL.md",
    "skills/implement-spec/SKILL.md",
    "skills/Implement-Spec/SKILL.md",
    "skills/plan-critic/SKILL.md",
  ]) {
    expect(isAllowlistedBundlePath(denied, "source", policy, skills), denied).toBe(false);
    expect(isAllowlistedBundlePath(denied, "platform", policy, skills), denied).toBe(false);
  }
});

test("assembleSourceBundle, assemblePlatformBundle, extraction, and SHA256SUMS work end-to-end and fail closed on tampering", () => {
  const policy = loadReleasePolicy(REPO_ROOT);
  const outDir = makeTempDir("superman-dist-");
  const fakeBin = join(makeTempDir("superman-bin-"), "superman");
  writeFileSync(fakeBin, Buffer.from("#!/bin/fake\n"), { mode: 0o755 });

  const source = assembleSourceBundle({
    policy,
    version: "0.1.0",
    sourceRoot: REPO_ROOT,
    overlaySkills: ["ship", "adr-rule"],
    outputDir: outDir,
  });
  expect(source.archiveFile).toBe("superman-0.1.0-source.tar.gz");
  expect(source.writtenPath).toBe(join(outDir, "superman-0.1.0-source.tar.gz"));
  expect(existsSync(source.writtenPath as string)).toBe(true);
  const expectedTreeHash = sha256Hex(
    Object.entries(source.fileDigests)
      .map(([rel, digest]) => `${rel}\t${digest}\n`)
      .join(""),
  );
  expect(source.treeSha256).toBe(expectedTreeHash);

  const platform = assemblePlatformBundle({
    policy,
    version: "0.1.0",
    platform: "darwin-arm64",
    sourceRoot: REPO_ROOT,
    binaryPath: fakeBin,
    overlaySkills: ["ship", "adr-rule"],
    expectedEmbeddedSchemaDigests: embeddedSchemaDigests(),
    outputDir: outDir,
  });
  expect(platform.archiveFile).toBe("superman-0.1.0-darwin-arm64.tar.gz");
  expect(platform.binaryPathInArchive).toBe("superman");
  expect(platform.overlayHashes).toEqual(source.overlayHashes);
  expect(platform.schemaDigests).toEqual(source.schemaDigests);

  // Extract platform bundle and prove standalone superman resolves canonical on-disk skills/.
  const extracted = makeTempDir("superman-ext-plat-");
  const verified = extractVerifiedTarGz(platform.tarGz, extracted, {
    policy,
    kind: "platform",
    overlaySkills: ["ship", "adr-rule"],
    expectedOverlayHashes: source.overlayHashes,
    expectedEmbeddedSchemaDigests: embeddedSchemaDigests(),
  });
  expect(verified.ok).toBe(true);
  expect((statSync(join(extracted, "superman")).mode & 0o111) !== 0).toBe(true);
  expect((statSync(join(extracted, "README.md")).mode & 0o111) === 0).toBe(true);
  // Extracting over an existing directory with regular files succeeds cleanly.
  expect(
    extractVerifiedTarGz(platform.tarGz, extracted, {
      policy,
      kind: "platform",
      overlaySkills: ["ship", "adr-rule"],
    }).ok,
  ).toBe(true);
  // The decompression bound is caller-tunable and fails closed when exceeded.
  expect(() =>
    extractVerifiedTarGz(platform.tarGz, makeTempDir("superman-ext-cap-"), {
      policy,
      kind: "platform",
      overlaySkills: ["ship", "adr-rule"],
      maxTarBytes: 1,
    }),
  ).toThrow("exceeds decompression limit");
  expect(() =>
    extractVerifiedTarGz(platform.tarGz, makeTempDir("superman-ext-cap0-"), {
      policy,
      kind: "platform",
      overlaySkills: ["ship", "adr-rule"],
      maxTarBytes: 0,
    }),
  ).toThrow("maxTarBytes must be a positive safe integer");
  expect(resolveReleaseRoot({ runtime: { standalone: true, execPath: join(extracted, "superman") } })).toBe(extracted);
  expect(
    resolveOnDiskSkillsDir({
      runtime: { standalone: true, execPath: join(extracted, "superman") },
      requiredSkills: ["ship", "adr-rule"],
    }),
  ).toBe(join(extracted, "skills"));

  // SHA256SUMS round-trip (reverse input order proves deterministic sorting) and negative fixtures.
  const sums = formatSha256Sums([
    { file: source.archiveFile, sha256: source.archiveSha256 },
    { file: platform.archiveFile, sha256: platform.archiveSha256 },
  ]);
  expect(sums).toBe(
    `${platform.archiveSha256}  ${platform.archiveFile}\n${source.archiveSha256}  ${source.archiveFile}\n`,
  );
  const reversedValidSums = `${source.archiveSha256}  ${source.archiveFile}\n${platform.archiveSha256}  ${platform.archiveFile}\n`;
  writeFileSync(join(outDir, "SHA256SUMS"), sums);
  expect(verifySha256Sums(reversedValidSums, outDir)).toEqual({
    ok: true,
    verified: [platform.archiveFile, source.archiveFile],
    issues: [],
  });
  // Unaccounted extra files in artifactDir fail closed in deterministic JS UTF-16 sorted order.
  writeFileSync(join(outDir, "\uFF01.bin"), "extra");
  writeFileSync(join(outDir, "\u{1F600}.bin"), "extra");
  const withTrojan = verifySha256Sums(sums, outDir);
  expect(withTrojan.ok).toBe(false);
  expect(withTrojan.issues).toEqual([
    "unaccounted file in artifact directory: \u{1F600}.bin",
    "unaccounted file in artifact directory: \uFF01.bin",
  ]);
  rmSync(join(outDir, "\uFF01.bin"));
  rmSync(join(outDir, "\u{1F600}.bin"));
  expect(() => formatSha256Sums([])).toThrow("requires at least one artifact");
  expect(() => formatSha256Sums([{ file: "../bad", sha256: "a".repeat(64) }])).toThrow("invalid artifact filename");
  expect(() => formatSha256Sums([{ file: "a.tar.gz", sha256: "bad" }])).toThrow("invalid sha256");
  expect(() =>
    formatSha256Sums([
      { file: "a.tar.gz", sha256: "a".repeat(64) },
      { file: "a.tar.gz", sha256: "a".repeat(64) },
    ]),
  ).toThrow("duplicate artifact");

  expect(verifySha256Sums("", makeTempDir("superman-empty-sums-"))).toEqual({
    ok: false,
    verified: [],
    issues: ["SHA256SUMS is empty"],
  });
  const badSums = [
    "not-valid",
    `x${"a".repeat(64)}  ${source.archiveFile}`,
    `${"a".repeat(64)}  ${source.archiveFile} extra`,
    `${"a".repeat(64)}  .`,
    `${"a".repeat(64)}  ..`,
    `${"a".repeat(64)}  missing.tar.gz`,
    `${"a".repeat(64)}  ${source.archiveFile}`,
    `${"a".repeat(64)}  ${source.archiveFile}`,
  ].join("\n");
  const badRes = verifySha256Sums(badSums, outDir);
  expect(badRes.ok).toBe(false);
  expect(badRes.issues.some((i: string) => i.includes("malformed SHA256SUMS line: x"))).toBe(true);
  expect(badRes.issues.some((i: string) => i.includes("extra"))).toBe(true);
  expect(badRes.issues).toContain("unsafe filename in SHA256SUMS: .");
  expect(badRes.issues).toContain("unsafe filename in SHA256SUMS: ..");
  expect(badRes.issues).toContain("missing artifact listed in SHA256SUMS: missing.tar.gz");
  expect(badRes.issues).toContain(`duplicate filename in SHA256SUMS: ${source.archiveFile}`);
  expect(badRes.issues.some((i: string) => i.includes(`SHA256SUMS mismatch for ${source.archiveFile}`))).toBe(true);

  const symFile = join(outDir, "sym.tar.gz");
  symlinkSync(join(outDir, source.archiveFile), symFile);
  const symRes = verifySha256Sums(`${source.archiveSha256}  sym.tar.gz\n`, outDir);
  expect(symRes.ok).toBe(false);
  expect(symRes.issues.some((i: string) => i.includes("symlink"))).toBe(true);
});

test("extractVerifiedTarGz refuses a NaN maxTarBytes before decompression", () => {
  const policy = loadReleasePolicy(REPO_ROOT);
  expect(() =>
    extractVerifiedTarGz(Buffer.alloc(0), makeTempDir("superman-ext-nan-"), {
      policy,
      kind: "platform",
      overlaySkills: ["ship", "adr-rule"],
      maxTarBytes: Number.NaN,
    }),
  ).toThrow("maxTarBytes must be a positive safe integer");
});

test("assemble and verify fail closed on bad inputs, missing/non-MIT LICENSE, symlinks, tampering, and schema parity errors", () => {
  const policy = loadReleasePolicy(REPO_ROOT);
  const minSrc = makeMinimalReleaseSource();
  const fakeBin = join(makeTempDir("superman-bin2-"), "superman");
  writeFileSync(fakeBin, Buffer.from("bin"));

  expect(() =>
    assembleSourceBundle({ policy, version: "bad/ver", sourceRoot: minSrc, overlaySkills: ["ship"] }),
  ).toThrow("invalid release version");
  expect(() =>
    assembleSourceBundle({ policy, version: "v0.1.0", sourceRoot: minSrc, overlaySkills: ["ship"] }),
  ).toThrow("invalid release version");
  expect(() =>
    assembleSourceBundle({ policy, version: "0.1.0/bad", sourceRoot: minSrc, overlaySkills: ["ship"] }),
  ).toThrow("invalid release version");
  expect(() =>
    assembleSourceBundle({ policy, version: "0.1.0-bad!", sourceRoot: minSrc, overlaySkills: ["ship"] }),
  ).toThrow("invalid release version");
  expect(
    assembleSourceBundle({ policy, version: "12.34.56-rc.1", sourceRoot: minSrc, overlaySkills: ["ship"] }).version,
  ).toBe("12.34.56-rc.1");
  expect(() => assembleSourceBundle({ policy, version: "0.1.0", sourceRoot: minSrc, overlaySkills: [] })).toThrow(
    "non-empty",
  );
  expect(() =>
    assembleSourceBundle({ policy, version: "0.1.0", sourceRoot: minSrc, overlaySkills: ["implement-spec"] }),
  ).toThrow("not permitted");
  expect(() =>
    assembleSourceBundle({ policy, version: "0.1.0", sourceRoot: minSrc, overlaySkills: ["unknown-skill"] }),
  ).toThrow("not permitted");
  const conflictingSkillPolicy = structuredClone(policy);
  conflictingSkillPolicy.manifest.allowlist.overlaySkills.allowedNames.push("Implement-Spec");
  expect(() =>
    assembleSourceBundle({
      policy: conflictingSkillPolicy,
      version: "0.1.0",
      sourceRoot: minSrc,
      overlaySkills: ["Implement-Spec"],
    }),
  ).toThrow("not permitted");
  expect(() =>
    assembleSourceBundle({ policy, version: "0.1.0", sourceRoot: minSrc, overlaySkills: ["ship", "ship"] }),
  ).toThrow("duplicate overlay skill");

  expect(() =>
    assemblePlatformBundle({
      policy,
      version: "bad",
      platform: "darwin-arm64",
      sourceRoot: minSrc,
      binaryPath: fakeBin,
      overlaySkills: ["ship"],
      expectedEmbeddedSchemaDigests: embeddedSchemaDigests(),
    }),
  ).toThrow("invalid release version");

  expect(() =>
    assemblePlatformBundle({
      policy,
      version: "0.1.0",
      platform: "win32-x64" as "darwin-arm64",
      sourceRoot: minSrc,
      binaryPath: fakeBin,
      overlaySkills: ["ship"],
      expectedEmbeddedSchemaDigests: embeddedSchemaDigests(),
    }),
  ).toThrow("unknown release platform");

  const symBin = join(makeTempDir("superman-symbin-"), "superman");
  symlinkSync(fakeBin, symBin);
  expect(() =>
    assemblePlatformBundle({
      policy,
      version: "0.1.0",
      platform: "linux-x64",
      sourceRoot: minSrc,
      binaryPath: symBin,
      overlaySkills: ["ship"],
      expectedEmbeddedSchemaDigests: embeddedSchemaDigests(),
    }),
  ).toThrow("symlink");

  const emptyBin = join(makeTempDir("superman-emptybin-"), "superman");
  writeFileSync(emptyBin, Buffer.alloc(0));
  expect(() =>
    assemblePlatformBundle({
      policy,
      version: "0.1.0",
      platform: "linux-x64",
      sourceRoot: minSrc,
      binaryPath: emptyBin,
      overlaySkills: ["ship"],
      expectedEmbeddedSchemaDigests: embeddedSchemaDigests(),
    }),
  ).toThrow("compiled binary is empty");
  expect(() =>
    assemblePlatformBundle({
      policy,
      version: "0.1.0",
      platform: "linux-x64",
      sourceRoot: minSrc,
      binaryPath: join(makeTempDir("superman-nobin-"), "absent"),
      overlaySkills: ["ship"],
      expectedEmbeddedSchemaDigests: embeddedSchemaDigests(),
    }),
  ).toThrow("compiled binary is missing");

  // Non-MIT LICENSE fails closed (never substitutes placeholder).
  const badLicenseSrc = makeMinimalReleaseSource();
  writeFileSync(join(badLicenseSrc, "LICENSE"), "Proprietary\n");
  expect(() =>
    assembleSourceBundle({ policy, version: "0.1.0", sourceRoot: badLicenseSrc, overlaySkills: ["ship"] }),
  ).toThrow("MIT license text");
  writeFileSync(join(badLicenseSrc, "LICENSE"), "MIT License\nMissing grant clause\n");
  expect(() =>
    assembleSourceBundle({ policy, version: "0.1.0", sourceRoot: badLicenseSrc, overlaySkills: ["ship"] }),
  ).toThrow("MIT license text");
  writeFileSync(join(badLicenseSrc, "LICENSE"), "Prefix MIT License\nPermission is hereby granted, free of charge\n");
  expect(() =>
    assembleSourceBundle({ policy, version: "0.1.0", sourceRoot: badLicenseSrc, overlaySkills: ["ship"] }),
  ).toThrow("MIT license text");

  // Missing/symlinked required files, directories, walked files, and output paths fail closed.
  const noReadmeSrc = makeMinimalReleaseSource();
  rmSync(join(noReadmeSrc, "README.md"));
  expect(() =>
    assembleSourceBundle({ policy, version: "0.1.0", sourceRoot: noReadmeSrc, overlaySkills: ["ship"] }),
  ).toThrow("missing required release file: README.md");
  symlinkSync(join(REPO_ROOT, "README.md"), join(noReadmeSrc, "README.md"));
  expect(() =>
    assembleSourceBundle({ policy, version: "0.1.0", sourceRoot: noReadmeSrc, overlaySkills: ["ship"] }),
  ).toThrow("symlink");

  const noSupermanDir = makeMinimalReleaseSource();
  rmSync(join(noSupermanDir, ".superman"), { recursive: true, force: true });
  expect(() =>
    assembleSourceBundle({ policy, version: "0.1.0", sourceRoot: noSupermanDir, overlaySkills: ["ship"] }),
  ).toThrow("missing required release directory");
  symlinkSync(join(REPO_ROOT, ".superman"), join(noSupermanDir, ".superman"));
  expect(() =>
    assembleSourceBundle({ policy, version: "0.1.0", sourceRoot: noSupermanDir, overlaySkills: ["ship"] }),
  ).toThrow("symlink");

  const badSrcDir = makeMinimalReleaseSource();
  rmSync(join(badSrcDir, "src"), { recursive: true, force: true });
  expect(() =>
    assembleSourceBundle({ policy, version: "0.1.0", sourceRoot: badSrcDir, overlaySkills: ["ship"] }),
  ).toThrow("missing required release directory: src");
  symlinkSync(join(REPO_ROOT, "src"), join(badSrcDir, "src"));
  expect(() =>
    assembleSourceBundle({ policy, version: "0.1.0", sourceRoot: badSrcDir, overlaySkills: ["ship"] }),
  ).toThrow("symlink");

  const symInSrc = makeMinimalReleaseSource();
  symlinkSync(join(REPO_ROOT, "src", "main.ts"), join(symInSrc, "src", "link.ts"));
  expect(() =>
    assembleSourceBundle({ policy, version: "0.1.0", sourceRoot: symInSrc, overlaySkills: ["ship"] }),
  ).toThrow("symlink");

  const symOutDir = join(makeTempDir("superman-symout-"), "dist");
  symlinkSync(makeTempDir("superman-symout-real-"), symOutDir);
  expect(() =>
    assembleSourceBundle({
      policy,
      version: "0.1.0",
      sourceRoot: minSrc,
      overlaySkills: ["ship"],
      outputDir: symOutDir,
    }),
  ).toThrow("symlink");

  const outWithSymFile = makeTempDir("superman-symfileout-");
  symlinkSync(fakeBin, join(outWithSymFile, "superman-0.1.0-source.tar.gz"));
  expect(() =>
    assembleSourceBundle({
      policy,
      version: "0.1.0",
      sourceRoot: minSrc,
      overlaySkills: ["ship"],
      outputDir: outWithSymFile,
    }),
  ).toThrow("symlink");

  const noSkillsDir = makeMinimalReleaseSource();
  rmSync(join(noSkillsDir, "skills"), { recursive: true, force: true });
  expect(() =>
    assembleSourceBundle({ policy, version: "0.1.0", sourceRoot: noSkillsDir, overlaySkills: ["ship"] }),
  ).toThrow("canonical skills/");

  // Mutated in-memory licenseFile traversal is blocked inside readRequiredRegularFile.
  const traversalLicensePolicy = structuredClone(policy);
  traversalLicensePolicy.manifest.product.licenseFile = "../outside/LICENSE";
  expect(() =>
    assembleSourceBundle({
      policy: traversalLicensePolicy,
      version: "0.1.0",
      sourceRoot: minSrc,
      overlaySkills: ["ship"],
    }),
  ).toThrow("unsafe relative path");

  // Nested SKILL.md inside an overlay skill fails closed at assembly time (single canonical SKILL.md per skill).
  const nestedSkillSrc = makeMinimalReleaseSource();
  mkdirSync(join(nestedSkillSrc, "skills", "ship", "tdd"), { recursive: true });
  writeFileSync(join(nestedSkillSrc, "skills", "ship", "tdd", "SKILL.md"), "# nested\n");
  expect(() =>
    assembleSourceBundle({ policy, version: "0.1.0", sourceRoot: nestedSkillSrc, overlaySkills: ["ship"] }),
  ).toThrow("unexpected or duplicate SKILL.md");

  // Raw tampered .tar.gz archives fail computeTreeSummary before writing anything.
  const okSrc = assembleSourceBundle({ policy, version: "0.1.0", sourceRoot: minSrc, overlaySkills: ["ship"] });
  const baseEntries = decodeTarGz(okSrc.tarGz);
  const badExtraTar = encodeTarGz([
    ...baseEntries,
    { path: "package.json", content: Buffer.from("{}\n"), mode: 0o644 },
  ]);
  expect(() =>
    extractVerifiedTarGz(badExtraTar, makeTempDir("superman-badtar1-"), {
      policy,
      kind: "source",
      overlaySkills: ["ship"],
    }),
  ).toThrow("file is not permitted in source release archive: package.json");
  const dupSkillTar = encodeTarGz([
    ...baseEntries,
    { path: "skills/ship/extra/SKILL.md", content: Buffer.from("# dup\n"), mode: 0o644 },
  ]);
  expect(() =>
    extractVerifiedTarGz(dupSkillTar, makeTempDir("superman-badtar-dup-"), {
      policy,
      kind: "source",
      overlaySkills: ["ship"],
    }),
  ).toThrow("unexpected or duplicate SKILL.md");

  // Non-MIT LICENSE and non-executable platform binary both fail verifyExtractedBundleTree.
  const okPlat = assemblePlatformBundle({
    policy,
    version: "0.1.0",
    platform: "darwin-arm64",
    sourceRoot: minSrc,
    binaryPath: fakeBin,
    overlaySkills: ["ship"],
    expectedEmbeddedSchemaDigests: embeddedSchemaDigests(),
  });
  const badPlatDir = makeTempDir("superman-bad-plat-tree-");
  extractVerifiedTarGz(okPlat.tarGz, badPlatDir, { policy, kind: "platform", overlaySkills: ["ship"] });
  writeFileSync(join(badPlatDir, "LICENSE"), "Not MIT\n");
  writeFileSync(join(badPlatDir, "superman"), "non-exec");
  chmodSync(join(badPlatDir, "superman"), 0o644);
  const badPlatCheck = verifyExtractedBundleTree(badPlatDir, { policy, kind: "platform", overlaySkills: ["ship"] });
  expect(badPlatCheck.ok).toBe(false);
  expect(badPlatCheck.issues).toContain("adopted root LICENSE must contain MIT license text");
  expect(badPlatCheck.issues).toContain("platform binary is not executable: superman");
  const missingReqTar = encodeTarGz(baseEntries.filter((e: TarEntry) => e.path !== "LICENSE"));
  expect(() =>
    extractVerifiedTarGz(missingReqTar, makeTempDir("superman-badtar2-"), {
      policy,
      kind: "source",
      overlaySkills: ["ship"],
    }),
  ).toThrow("source release archive is missing required file: LICENSE");
  const missingSkillTar = encodeTarGz(baseEntries.filter((e: TarEntry) => e.path !== "skills/ship/SKILL.md"));
  expect(() =>
    extractVerifiedTarGz(missingSkillTar, makeTempDir("superman-badtar3-"), {
      policy,
      kind: "source",
      overlaySkills: ["ship"],
    }),
  ).toThrow("release archive is missing canonical overlay skill: skills/ship/SKILL.md");

  // Tampered extracted tree checks (extra file, duplicate SKILL.md, bad manifests, missing overlay, overlay diff, schema mismatch).
  const tampered = makeTempDir("superman-tampered-bundle-");
  extractVerifiedTarGz(okSrc.tarGz, tampered, { policy, kind: "source", overlaySkills: ["ship"] });
  writeFileSync(join(tampered, "package.json"), "{}\n");
  writeFileSync(join(tampered, "superman"), "non-exec");
  chmodSync(join(tampered, "superman"), 0o644);
  writeFileSync(join(tampered, "SKILL.md"), "# dup\n");
  mkdirSync(join(tampered, "nested"), { recursive: true });
  writeFileSync(join(tampered, "nested", "SKILL.md"), "# nested dup\n");
  writeFileSync(join(tampered, ".claude-plugin", "plugin.json"), "{bad");
  writeFileSync(join(tampered, ".codex-plugin", "plugin.json"), JSON.stringify({ name: "wrong" }));
  writeFileSync(join(tampered, "skills", "ship", "extra.md"), "extra\n");
  writeFileSync(join(tampered, "schema", "config.v1.json"), '{"tampered":true}\n');
  rmSync(join(tampered, "skills", "ship", "SKILL.md"));
  rmSync(join(tampered, "LICENSE"));
  const check = verifyExtractedBundleTree(tampered, {
    policy,
    kind: "source",
    overlaySkills: ["ship"],
    expectedOverlayHashes: okSrc.overlayHashes,
    expectedEmbeddedSchemaDigests: embeddedSchemaDigests(),
  });
  expect(check.ok).toBe(false);
  expect(check.issues.some((i: string) => i.includes("outside release allowlist: package.json"))).toBe(true);
  expect(check.issues).not.toContain("platform binary is not executable: superman");
  expect(
    check.issues.some((i: string) => i.includes("unexpected or duplicate SKILL.md in release bundle: SKILL.md")),
  ).toBe(true);
  expect(
    check.issues.some((i: string) => i.includes("unexpected or duplicate SKILL.md in release bundle: nested/SKILL.md")),
  ).toBe(true);
  expect(check.issues.some((i: string) => i.includes(".claude-plugin/plugin.json is invalid JSON"))).toBe(true);
  expect(check.issues.some((i: string) => i.includes('.codex-plugin/plugin.json name must be "superman"'))).toBe(true);
  expect(check.issues.some((i: string) => i.includes("canonical overlay file missing"))).toBe(true);
  expect(check.issues.some((i: string) => i.includes("canonical overlay contains unexpected file"))).toBe(true);
  expect(check.issues.some((i: string) => i.includes("missing required file: LICENSE"))).toBe(true);
  expect(
    check.issues.some((i: string) =>
      i.includes("release bundle is missing canonical overlay skill: skills/ship/SKILL.md"),
    ),
  ).toBe(true);
  expect(check.issues.some((i: string) => i.includes("embedded schema mismatch for schema/config.v1.json"))).toBe(true);

  const checkWithoutSchema = verifyExtractedBundleTree(tampered, { policy, kind: "source", overlaySkills: ["ship"] });
  expect(checkWithoutSchema.issues.some((i: string) => i.includes("embedded schema mismatch"))).toBe(false);

  // Modified canonical overlay hash diff and missing plugin manifests.
  const diffed = makeTempDir("superman-diffed-bundle-");
  extractVerifiedTarGz(okSrc.tarGz, diffed, { policy, kind: "source", overlaySkills: ["ship"] });
  writeFileSync(join(diffed, "skills", "ship", "SKILL.md"), "# mutated\n");
  rmSync(join(diffed, ".claude-plugin", "plugin.json"));
  rmSync(join(diffed, ".codex-plugin", "plugin.json"));
  const diffCheck = verifyExtractedBundleTree(diffed, {
    policy,
    kind: "source",
    overlaySkills: ["ship"],
    expectedOverlayHashes: okSrc.overlayHashes,
  });
  expect(diffCheck.ok).toBe(false);
  expect(diffCheck.issues).toContain("canonical overlay file hash differs: skills/ship/SKILL.md");
  expect(diffCheck.issues.some((i: string) => i.includes("invalid JSON"))).toBe(false);

  // Pre-existing symlinks in extraction root, parent dir, or target file fail closed before writing anything.
  const symRootReal = makeTempDir("superman-symroot-real-");
  const symRoot = join(makeTempDir("superman-symroot-"), "ext");
  symlinkSync(symRootReal, symRoot);
  expect(() => extractVerifiedTarGz(okSrc.tarGz, symRoot, { policy, kind: "source", overlaySkills: ["ship"] })).toThrow(
    "symlink",
  );
  expect(existsSync(join(symRootReal, "README.md"))).toBe(false);

  const symTarget = makeTempDir("superman-sym-extract-");
  const outside = makeTempDir("superman-sym-outside-");
  symlinkSync(outside, join(symTarget, "skills"));
  expect(() =>
    extractVerifiedTarGz(okSrc.tarGz, symTarget, { policy, kind: "source", overlaySkills: ["ship"] }),
  ).toThrow("symlink");

  const symDestFile = makeTempDir("superman-symdest-");
  symlinkSync(join(REPO_ROOT, "README.md"), join(symDestFile, "README.md"));
  expect(() =>
    extractVerifiedTarGz(okSrc.tarGz, symDestFile, { policy, kind: "source", overlaySkills: ["ship"] }),
  ).toThrow("symlink");

  // verifyEmbeddedSchemaParity edge cases: missing expected key, missing file, symlink, directory, and ENOTDIR rethrow.
  const schemaRoot = makeTempDir("superman-schema-edge-");
  mkdirSync(join(schemaRoot, "schema", "lock.v1.json"), { recursive: true });
  const realFile = join(makeTempDir("superman-schema-real-"), "hook.v1.json");
  writeFileSync(realFile, "{}\n");
  symlinkSync(realFile, join(schemaRoot, "schema", "hook.v1.json"));
  const edge = verifyEmbeddedSchemaParity(schemaRoot, {
    "schema/config.v1.json": sha256Hex("{}"),
    "schema/lock.v1.json": sha256Hex("{}"),
    "schema/hook.v1.json": sha256Hex("{}"),
  });
  expect(edge.ok).toBe(false);
  expect(edge.issues).toContain("embedded schema digest is missing: schema/receipt.v1.json");
  expect(edge.issues).toContain("embedded schema digest is missing: schema/vault.v1.json");
  expect(edge.issues).toContain("on-disk schema is missing: schema/config.v1.json");
  expect(edge.issues).toContain("on-disk schema is not a regular file: schema/lock.v1.json");
  expect(edge.issues).toContain("on-disk schema must not be a symlink: schema/hook.v1.json");

  const enotdirRoot = makeTempDir("superman-schema-enotdir-");
  writeFileSync(join(enotdirRoot, "schema"), "not-a-dir");
  expect(() => verifyEmbeddedSchemaParity(enotdirRoot, embeddedSchemaDigests())).toThrow();

  // SHA256SUMS rejects dot/dotdot/control-char/case-colliding filenames and symlinked artifact directories.
  expect(() => formatSha256Sums([{ file: ".", sha256: "a".repeat(64) }])).toThrow("invalid artifact filename");
  expect(() => formatSha256Sums([{ file: "..", sha256: "a".repeat(64) }])).toThrow("invalid artifact filename");
  expect(() => formatSha256Sums([{ file: "a\0b.tar.gz", sha256: "a".repeat(64) }])).toThrow(
    "invalid artifact filename",
  );
  expect(() =>
    formatSha256Sums([
      { file: "Bundle.tar.gz", sha256: "a".repeat(64) },
      { file: "bundle.tar.gz", sha256: "b".repeat(64) },
    ]),
  ).toThrow("case/Unicode collision");
  const realArtDir = makeTempDir("superman-sums-real-");
  writeFileSync(join(realArtDir, "a.tar.gz"), "x");
  const symArtDir = join(makeTempDir("superman-sums-sym-"), "artifacts");
  symlinkSync(realArtDir, symArtDir);
  const symSumsCheck = verifySha256Sums(`${sha256Hex("x")}  a.tar.gz\n`, symArtDir);
  expect(symSumsCheck.ok).toBe(false);
  expect(symSumsCheck.issues[0]).toContain("symlink");

  // Missing artifact directory, case-colliding entries in verifySha256Sums, and distinct ß vs SS filenames.
  const missingArtDirCheck = verifySha256Sums(`${sha256Hex("x")}  a.tar.gz\n`, join(realArtDir, "missing-dir"));
  expect(missingArtDirCheck.ok).toBe(false);
  expect(missingArtDirCheck.issues[0]).toContain("artifact directory is missing");

  const caseDupSums = `${sha256Hex("x")}  a.tar.gz\n${sha256Hex("x")}  A.tar.gz\n`;
  const caseDupCheck = verifySha256Sums(caseDupSums, realArtDir);
  expect(caseDupCheck.ok).toBe(false);
  expect(caseDupCheck.issues.some((i: string) => i.includes("duplicate filename in SHA256SUMS"))).toBe(true);

  const sharpDir = makeTempDir("superman-sums-sharp-");
  writeFileSync(join(sharpDir, "ß.tar.gz"), "sharp");
  expect(() =>
    formatSha256Sums([
      { file: "ß.tar.gz", sha256: sha256Hex("sharp") },
      { file: "SS.tar.gz", sha256: sha256Hex("double") },
    ]),
  ).toThrow("case/Unicode collision");
  const sharpCollisionCheck = verifySha256Sums(
    `${sha256Hex("sharp")}  ß.tar.gz\n${sha256Hex("sharp")}  SS.tar.gz\n`,
    sharpDir,
  );
  expect(sharpCollisionCheck.ok).toBe(false);
  expect(
    sharpCollisionCheck.issues.some((i: string) => i.includes("duplicate filename in SHA256SUMS: SS.tar.gz")),
  ).toBe(true);
});

function makePluginReleasePolicy() {
  const pluginPolicy = structuredClone(loadReleasePolicy(REPO_ROOT));
  pluginPolicy.manifest.allowlist.sourceArchive.exact.push("NOTICE");
  pluginPolicy.manifest.allowlist.sourceArchive.required.push("NOTICE", "src/biome/no-comments.ts");
  pluginPolicy.manifest.allowlist.platformArchive.exact.push("src/biome/no-comments.ts");
  pluginPolicy.manifest.allowlist.platformArchive.required.push("src/biome/no-comments.ts");
  return pluginPolicy;
}

test("assembleSourceBundle and assemblePlatformBundle pack extra allowlisted exact entries on disk", () => {
  const pluginPolicy = makePluginReleasePolicy();
  const srcRoot = makeMinimalReleaseSource();
  writeFileSync(join(srcRoot, "NOTICE"), "Superman notice\n");
  const fakeBin = join(makeTempDir("superman-exact-bin-"), "superman");
  writeFileSync(fakeBin, Buffer.from("#!/bin/sh\nexit 0\n"), { mode: 0o755 });

  let sourceBundle!: ReturnType<typeof assembleSourceBundle>;
  expect(() => {
    sourceBundle = assembleSourceBundle({
      policy: pluginPolicy,
      version: "0.1.0",
      sourceRoot: srcRoot,
      overlaySkills: ["ship"],
    });
  }).not.toThrow();
  expect(sourceBundle.fileDigests.NOTICE).toBe(sha256Hex("Superman notice\n"));
  expect(sourceBundle.fileDigests["src/biome/no-comments.ts"]).toBeDefined();
  const extractedSource = extractVerifiedTarGz(sourceBundle.tarGz, makeTempDir("superman-exact-src-"), {
    policy: pluginPolicy,
    kind: "source",
    overlaySkills: ["ship"],
  });
  expect(extractedSource.ok, extractedSource.issues.join("\n")).toBe(true);
  expect(existsSync(join(extractedSource.extractedRoot, "NOTICE"))).toBe(true);
  expect(existsSync(join(extractedSource.extractedRoot, "src/biome/no-comments.ts"))).toBe(true);

  let platformBundle!: ReturnType<typeof assemblePlatformBundle>;
  expect(() => {
    platformBundle = assemblePlatformBundle({
      policy: pluginPolicy,
      version: "0.1.0",
      platform: "darwin-arm64",
      sourceRoot: srcRoot,
      binaryPath: fakeBin,
      overlaySkills: ["ship"],
      expectedEmbeddedSchemaDigests: embeddedSchemaDigests(),
    });
  }).not.toThrow();
  expect(platformBundle.fileDigests["src/biome/no-comments.ts"]).toBe(
    sourceBundle.fileDigests["src/biome/no-comments.ts"],
  );
  const extractedPlatform = extractVerifiedTarGz(platformBundle.tarGz, makeTempDir("superman-exact-plat-"), {
    policy: pluginPolicy,
    kind: "platform",
    overlaySkills: ["ship"],
    expectedEmbeddedSchemaDigests: embeddedSchemaDigests(),
  });
  expect(extractedPlatform.ok, extractedPlatform.issues.join("\n")).toBe(true);
  expect(existsSync(join(extractedPlatform.extractedRoot, "src/biome/no-comments.ts"))).toBe(true);
  expect(statSync(join(extractedPlatform.extractedRoot, "src/biome/no-comments.ts")).mode & 0o111).toBe(0);
});

test("assemblePlatformBundle fails closed when an extra exact entry is missing or symlinked", () => {
  const pluginPolicy = makePluginReleasePolicy();
  const fakeBin = join(makeTempDir("superman-exact-bin-fail-"), "superman");
  writeFileSync(fakeBin, Buffer.from("#!/bin/sh\nexit 0\n"), { mode: 0o755 });

  const missingRoot = makeMinimalReleaseSource();
  rmSync(join(missingRoot, "src/biome/no-comments.ts"));
  expect(() =>
    assemblePlatformBundle({
      policy: pluginPolicy,
      version: "0.1.0",
      platform: "darwin-arm64",
      sourceRoot: missingRoot,
      binaryPath: fakeBin,
      overlaySkills: ["ship"],
      expectedEmbeddedSchemaDigests: embeddedSchemaDigests(),
    }),
  ).toThrow("missing required release file: src/biome/no-comments.ts");

  const symlinkRoot = makeMinimalReleaseSource();
  rmSync(join(symlinkRoot, "src/biome/no-comments.ts"));
  symlinkSync(join(symlinkRoot, "src/main.ts"), join(symlinkRoot, "src/biome/no-comments.ts"));
  expect(() =>
    assemblePlatformBundle({
      policy: pluginPolicy,
      version: "0.1.0",
      platform: "darwin-arm64",
      sourceRoot: symlinkRoot,
      binaryPath: fakeBin,
      overlaySkills: ["ship"],
      expectedEmbeddedSchemaDigests: embeddedSchemaDigests(),
    }),
  ).toThrow("symlink");
});
