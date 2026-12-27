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
import { afterAll, afterEach, expect, test } from "vitest";
import { sha256Hex } from "../src/core/hash.ts";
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
import { loadReleasePolicy } from "../src/release/manifest.ts";
import { decodeTarGz, encodeTarGz, type TarEntry, writeOctal } from "../src/release/tar.ts";
import { RELEASE_VERSION } from "../src/version.ts";
import { prepareOnce } from "./support/prepareOnce.ts";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const tempDirs: string[] = [];
const sharedTempDirs: string[] = [];

let sharedPolicy!: ReturnType<typeof loadReleasePolicy>;
let sharedRepoOutDir!: string;
let sharedRepoSource!: ReturnType<typeof assembleSourceBundle>;
let sharedRepoPlatform!: ReturnType<typeof assemblePlatformBundle>;
let sharedMinSourceRoot!: string;
let sharedMinSourceBundle!: ReturnType<typeof assembleSourceBundle>;

prepareOnce(() => {
  sharedPolicy = loadReleasePolicy(REPO_ROOT);
  sharedRepoOutDir = makeSharedTempDir("superman-dist-");
  const sharedRepoBin = join(makeSharedTempDir("superman-bin-"), "superman");
  writeFileSync(sharedRepoBin, Buffer.from("#!/bin/fake\n"), { mode: 0o755 });
  sharedRepoSource = assembleSourceBundle({
    policy: sharedPolicy,
    version: RELEASE_VERSION,
    sourceRoot: REPO_ROOT,
    overlaySkills: ["ship", "adr-rule"],
    outputDir: sharedRepoOutDir,
  });
  sharedRepoPlatform = assemblePlatformBundle({
    policy: sharedPolicy,
    version: RELEASE_VERSION,
    platform: "darwin-arm64",
    sourceRoot: REPO_ROOT,
    binaryPath: sharedRepoBin,
    overlaySkills: ["ship", "adr-rule"],
    expectedEmbeddedSchemaDigests: embeddedSchemaDigests(),
    outputDir: sharedRepoOutDir,
  });
  sharedMinSourceRoot = makeMinimalReleaseSource(makeSharedTempDir("superman-min-src-"));
  sharedMinSourceBundle = assembleSourceBundle({
    policy: sharedPolicy,
    version: "0.1.0",
    sourceRoot: sharedMinSourceRoot,
    overlaySkills: ["ship"],
  });
});

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

afterAll(() => {
  for (const dir of sharedTempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeSharedTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  sharedTempDirs.push(dir);
  return dir;
}

function makeMinimalReleaseSource(root = makeTempDir("superman-min-src-"), version = "0.1.0"): string {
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
  writeFileSync(
    join(root, "plugin.json"),
    `${JSON.stringify(
      {
        $schema: "https://agent-plugins.org/schemas/1.1.0/plugin.schema.json",
        name: "superman",
        version,
        description: "Superman minimal release source fixture.",
        author: { name: "r3dlex" },
        homepage: "https://github.com/r3dlex/superman#readme",
        repository: "https://github.com/r3dlex/superman",
        license: "MIT",
        keywords: ["superman"],
      },
      null,
      2,
    )}\n`,
  );
  cpSync(join(REPO_ROOT, ".superman", "runtime.json"), join(root, ".superman", "runtime.json"));
  cpSync(join(REPO_ROOT, ".superman", "deno.json"), join(root, ".superman", "deno.json"));
  return root;
}

function makeSampleTarEntries(): { longPath: string; entries: TarEntry[] } {
  const longPath = `${"a".repeat(60)}/${"b".repeat(60)}/file.txt`;
  return {
    longPath,
    entries: [
      { path: "bin/superman", content: Buffer.alloc(512, 0x41), mode: 0o755 },
      { path: "empty.txt", content: Buffer.alloc(0), mode: 0o644 },
      { path: longPath, content: Buffer.from("long-path-content\n"), mode: 0o644 },
    ],
  };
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

test("encodeTarGz emits deterministic gzip bytes with zeroed mtime and Unix OS byte and decodeTarGz preserves modes and long paths", () => {
  const { longPath, entries } = makeSampleTarEntries();
  const gz1 = encodeTarGz(entries);
  const gz2 = encodeTarGz([...entries].reverse());
  expect(gz1.equals(gz2)).toBe(true);
  expect(gz1[4]).toBe(0);
  expect(gz1[5]).toBe(0);
  expect(gz1[6]).toBe(0);
  expect(gz1[7]).toBe(0);
  expect(gz1[9]).toBe(3);

  const decoded = decodeTarGz(gz1);
  expect(decoded.map((e: TarEntry) => ({ path: e.path, mode: e.mode, len: e.content.length }))).toEqual([
    { path: longPath, mode: 0o644, len: 18 },
    { path: "bin/superman", mode: 0o755, len: 512 },
    { path: "empty.txt", mode: 0o644, len: 0 },
  ]);
});

test("encodeTarGz writes standard POSIX USTAR uid, gid, mtime, magic, version, and device fields", () => {
  const { entries } = makeSampleTarEntries();
  const rawTar = gunzipSync(encodeTarGz(entries));
  expect(rawTar.subarray(108, 116).toString("ascii")).toBe("0000000\0");
  expect(rawTar.subarray(116, 124).toString("ascii")).toBe("0000000\0");
  expect(rawTar.subarray(136, 148).toString("ascii")).toBe("00000000000\0");
  expect(rawTar.subarray(257, 263).toString("ascii")).toBe("ustar\0");
  expect(rawTar.subarray(263, 265).toString("ascii")).toBe("00");
  expect(rawTar.subarray(329, 337).toString("ascii")).toBe("0000000\0");
  expect(rawTar.subarray(337, 345).toString("ascii")).toBe("0000000\0");
});

test("encodeTarGz and decodeTarGz handle 100-byte names, 155/100 USTAR prefix splits, UTF-8 slashes, empty archives, and distinct ß vs ss paths", () => {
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
});

test("decodeTarGz decodes 12,000 entries iteratively without stack overflow", () => {
  const manyEntries: TarEntry[] = Array.from({ length: 12_000 }, (_v, i) => ({
    path: `f/${String(i).padStart(5, "0")}.txt`,
    content: Buffer.alloc(0),
    mode: 0o644,
  }));
  const decodedMany = decodeTarGz(encodeTarGz(manyEntries));
  expect(decodedMany).toHaveLength(12_000);
  expect(decodedMany[11_999]?.path).toBe("f/11999.txt");
});

test("system tar lists every entry in an archive encoded by encodeTarGz", () => {
  const { longPath, entries } = makeSampleTarEntries();
  const archiveFile = join(makeTempDir("superman-tar-check-"), "bundle.tar.gz");
  writeFileSync(archiveFile, encodeTarGz(entries));
  const listing = spawnSync("tar", ["-tzf", archiveFile], { encoding: "utf8", timeout: 10_000 });
  expect(listing.status, listing.stderr).toBe(0);
  expect(listing.stdout.trim().split("\n")).toEqual([longPath, "bin/superman", "empty.txt"]);
});

test("encodeTarGz and writeOctal reject collisions, unsafe paths, out-of-range modes, and USTAR length overflows", () => {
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
});

test("decodeTarGz rejects corrupt gzip, oversized payloads, misaligned blocks, bad checksums, links, bad modes, and truncated entries", () => {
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
});

test("decodeTarGz rejects missing two-block EOF trailers and trailing entries after a single zero block", () => {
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
});

test("decodeTarGz rejects duplicate entries in a concatenated tar stream", () => {
  const baseEntry: TarEntry = { path: "README.md", content: Buffer.from("hi"), mode: 0o644 };
  const oneTar = Buffer.from(gunzipSync(encodeTarGz([baseEntry])));
  const singleRec = oneTar.subarray(0, 1024);
  const dupTar = Buffer.concat([singleRec, singleRec, Buffer.alloc(1024)]);
  expect(() => decodeTarGz(gzipSync(dupTar))).toThrow("duplicate or case/Unicode-colliding");
});

test("encodeTarGz and decodeTarGz preserve mode 0 entries", () => {
  const modeZero = decodeTarGz(encodeTarGz([{ path: "zero.txt", content: Buffer.from("0"), mode: 0 }]));
  expect(modeZero[0]?.mode).toBe(0);
});

test("decodeTarGz treats legacy V7 typeflag NUL entries without ustar magic as regular files and ignores prefix bytes", () => {
  const baseEntry: TarEntry = { path: "README.md", content: Buffer.from("hi"), mode: 0o644 };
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
  const policy = sharedPolicy;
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

test("assembleSourceBundle and assemblePlatformBundle write deterministic archives with matching overlay and schema digests", () => {
  expect(sharedRepoSource.archiveFile).toBe(`superman-${RELEASE_VERSION}-source.tar.gz`);
  expect(sharedRepoSource.writtenPath).toBe(join(sharedRepoOutDir, `superman-${RELEASE_VERSION}-source.tar.gz`));
  expect(existsSync(sharedRepoSource.writtenPath as string)).toBe(true);
  const expectedTreeHash = sha256Hex(
    Object.entries(sharedRepoSource.fileDigests)
      .map(([rel, digest]) => `${rel}\t${digest}\n`)
      .join(""),
  );
  expect(sharedRepoSource.treeSha256).toBe(expectedTreeHash);

  expect(sharedRepoPlatform.archiveFile).toBe(`superman-${RELEASE_VERSION}-darwin-arm64.tar.gz`);
  expect(sharedRepoPlatform.binaryPathInArchive).toBe("superman");
  expect(sharedRepoPlatform.overlayHashes).toEqual(sharedRepoSource.overlayHashes);
  expect(sharedRepoPlatform.schemaDigests).toEqual(sharedRepoSource.schemaDigests);
});

test("extractVerifiedTarGz extracts a platform bundle with executable binary mode and resolvable on-disk skills", () => {
  const extracted = makeTempDir("superman-ext-plat-");
  const verified = extractVerifiedTarGz(sharedRepoPlatform.tarGz, extracted, {
    policy: sharedPolicy,
    kind: "platform",
    overlaySkills: ["ship", "adr-rule"],
    expectedOverlayHashes: sharedRepoSource.overlayHashes,
    expectedEmbeddedSchemaDigests: embeddedSchemaDigests(),
  });
  expect(verified.ok).toBe(true);
  expect((statSync(join(extracted, "superman")).mode & 0o111) !== 0).toBe(true);
  expect((statSync(join(extracted, "README.md")).mode & 0o111) === 0).toBe(true);
  expect(resolveReleaseRoot({ runtime: { standalone: true, execPath: join(extracted, "superman") } })).toBe(extracted);
  expect(
    resolveOnDiskSkillsDir({
      runtime: { standalone: true, execPath: join(extracted, "superman") },
      requiredSkills: ["ship", "adr-rule"],
    }),
  ).toBe(join(extracted, "skills"));
});

test("extractVerifiedTarGz succeeds when extracting over an existing directory of regular files", () => {
  const extracted = makeTempDir("superman-ext-plat-");
  extractVerifiedTarGz(sharedRepoPlatform.tarGz, extracted, {
    policy: sharedPolicy,
    kind: "platform",
    overlaySkills: ["ship", "adr-rule"],
  });
  expect(
    extractVerifiedTarGz(sharedRepoPlatform.tarGz, extracted, {
      policy: sharedPolicy,
      kind: "platform",
      overlaySkills: ["ship", "adr-rule"],
    }).ok,
  ).toBe(true);
});

test("extractVerifiedTarGz enforces caller-configured maxTarBytes bounds", () => {
  expect(() =>
    extractVerifiedTarGz(sharedRepoPlatform.tarGz, makeTempDir("superman-ext-cap-"), {
      policy: sharedPolicy,
      kind: "platform",
      overlaySkills: ["ship", "adr-rule"],
      maxTarBytes: 1,
    }),
  ).toThrow("exceeds decompression limit");
  expect(() =>
    extractVerifiedTarGz(sharedRepoPlatform.tarGz, makeTempDir("superman-ext-cap0-"), {
      policy: sharedPolicy,
      kind: "platform",
      overlaySkills: ["ship", "adr-rule"],
      maxTarBytes: 0,
    }),
  ).toThrow("maxTarBytes must be a positive safe integer");
});

test("formatSha256Sums and verifySha256Sums sort deterministically and reject malformed, missing, mismatched, duplicate, and symlinked entries", () => {
  const outDir = makeTempDir("superman-dist-");
  writeFileSync(join(outDir, sharedRepoSource.archiveFile), sharedRepoSource.tarGz);
  writeFileSync(join(outDir, sharedRepoPlatform.archiveFile), sharedRepoPlatform.tarGz);

  const sums = formatSha256Sums([
    { file: sharedRepoSource.archiveFile, sha256: sharedRepoSource.archiveSha256 },
    { file: sharedRepoPlatform.archiveFile, sha256: sharedRepoPlatform.archiveSha256 },
  ]);
  expect(sums).toBe(
    `${sharedRepoPlatform.archiveSha256}  ${sharedRepoPlatform.archiveFile}\n${sharedRepoSource.archiveSha256}  ${sharedRepoSource.archiveFile}\n`,
  );
  const reversedValidSums = `${sharedRepoSource.archiveSha256}  ${sharedRepoSource.archiveFile}\n${sharedRepoPlatform.archiveSha256}  ${sharedRepoPlatform.archiveFile}\n`;
  writeFileSync(join(outDir, "SHA256SUMS"), sums);
  expect(verifySha256Sums(reversedValidSums, outDir)).toEqual({
    ok: true,
    verified: [sharedRepoPlatform.archiveFile, sharedRepoSource.archiveFile],
    issues: [],
  });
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
    `x${"a".repeat(64)}  ${sharedRepoSource.archiveFile}`,
    `${"a".repeat(64)}  ${sharedRepoSource.archiveFile} extra`,
    `${"a".repeat(64)}  .`,
    `${"a".repeat(64)}  ..`,
    `${"a".repeat(64)}  missing.tar.gz`,
    `${"a".repeat(64)}  ${sharedRepoSource.archiveFile}`,
    `${"a".repeat(64)}  ${sharedRepoSource.archiveFile}`,
  ].join("\n");
  const badRes = verifySha256Sums(badSums, outDir);
  expect(badRes.ok).toBe(false);
  expect(badRes.issues.some((i: string) => i.includes("malformed SHA256SUMS line: x"))).toBe(true);
  expect(badRes.issues.some((i: string) => i.includes("extra"))).toBe(true);
  expect(badRes.issues).toContain("unsafe filename in SHA256SUMS: .");
  expect(badRes.issues).toContain("unsafe filename in SHA256SUMS: ..");
  expect(badRes.issues).toContain("missing artifact listed in SHA256SUMS: missing.tar.gz");
  expect(badRes.issues).toContain(`duplicate filename in SHA256SUMS: ${sharedRepoSource.archiveFile}`);
  expect(badRes.issues.some((i: string) => i.includes(`SHA256SUMS mismatch for ${sharedRepoSource.archiveFile}`))).toBe(
    true,
  );

  const symFile = join(outDir, "sym.tar.gz");
  symlinkSync(join(outDir, sharedRepoSource.archiveFile), symFile);
  const symRes = verifySha256Sums(`${sharedRepoSource.archiveSha256}  sym.tar.gz\n`, outDir);
  expect(symRes.ok).toBe(false);
  expect(symRes.issues.some((i: string) => i.includes("symlink"))).toBe(true);
});

test("verifySha256Sums reports unaccounted extra files in deterministic UTF-16 code-unit order", () => {
  const outDir = makeTempDir("superman-dist-");
  writeFileSync(join(outDir, sharedRepoSource.archiveFile), sharedRepoSource.tarGz);
  writeFileSync(join(outDir, sharedRepoPlatform.archiveFile), sharedRepoPlatform.tarGz);
  const sums = formatSha256Sums([
    { file: sharedRepoSource.archiveFile, sha256: sharedRepoSource.archiveSha256 },
    { file: sharedRepoPlatform.archiveFile, sha256: sharedRepoPlatform.archiveSha256 },
  ]);
  writeFileSync(join(outDir, "SHA256SUMS"), sums);
  writeFileSync(join(outDir, "\uFF01.bin"), "extra");
  writeFileSync(join(outDir, "\u{1F600}.bin"), "extra");
  const withTrojan = verifySha256Sums(sums, outDir);
  expect(withTrojan.ok).toBe(false);
  expect(withTrojan.issues).toEqual([
    "unaccounted file in artifact directory: \u{1F600}.bin",
    "unaccounted file in artifact directory: \uFF01.bin",
  ]);
});

test("extractVerifiedTarGz refuses a NaN maxTarBytes before decompression", () => {
  const policy = sharedPolicy;
  expect(() =>
    extractVerifiedTarGz(Buffer.alloc(0), makeTempDir("superman-ext-nan-"), {
      policy,
      kind: "platform",
      overlaySkills: ["ship", "adr-rule"],
      maxTarBytes: Number.NaN,
    }),
  ).toThrow("maxTarBytes must be a positive safe integer");
});

test("assembleSourceBundle and assemblePlatformBundle reject invalid versions, disallowed overlay skills, unknown platforms, and invalid binaries", () => {
  const policy = sharedPolicy;
  const minSrc = sharedMinSourceRoot;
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
    assembleSourceBundle({
      policy,
      version: "12.34.56-rc.1",
      sourceRoot: makeMinimalReleaseSource(undefined, "12.34.56-rc.1"),
      overlaySkills: ["ship"],
    }).version,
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
});

test("assembleSourceBundle rejects non-MIT or incomplete LICENSE text", () => {
  const policy = sharedPolicy;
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
});

test("assembleSourceBundle rejects missing or symlinked required files, source directories, walked entries, and output paths", () => {
  const policy = sharedPolicy;
  const minSrc = sharedMinSourceRoot;
  const fakeBin = join(makeTempDir("superman-bin2-"), "superman");
  writeFileSync(fakeBin, Buffer.from("bin"));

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
});

test("assembleSourceBundle rejects an in-memory licenseFile path traversal", () => {
  const traversalLicensePolicy = structuredClone(sharedPolicy);
  traversalLicensePolicy.manifest.product.licenseFile = "../outside/LICENSE";
  expect(() =>
    assembleSourceBundle({
      policy: traversalLicensePolicy,
      version: "0.1.0",
      sourceRoot: sharedMinSourceRoot,
      overlaySkills: ["ship"],
    }),
  ).toThrow("unsafe relative path");
});

test("assembleSourceBundle rejects a nested SKILL.md inside an overlay skill directory", () => {
  const nestedSkillSrc = makeMinimalReleaseSource();
  mkdirSync(join(nestedSkillSrc, "skills", "ship", "tdd"), { recursive: true });
  writeFileSync(join(nestedSkillSrc, "skills", "ship", "tdd", "SKILL.md"), "# nested\n");
  expect(() =>
    assembleSourceBundle({
      policy: sharedPolicy,
      version: "0.1.0",
      sourceRoot: nestedSkillSrc,
      overlaySkills: ["ship"],
    }),
  ).toThrow("unexpected or duplicate SKILL.md");
});

test("extractVerifiedTarGz rejects tampered archives with forbidden files, duplicate SKILL.md, missing required files, or missing overlay skills", () => {
  const policy = sharedPolicy;
  const baseEntries = decodeTarGz(sharedMinSourceBundle.tarGz);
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
});

test("verifyExtractedBundleTree rejects a non-MIT LICENSE and a non-executable platform binary", () => {
  const policy = sharedPolicy;
  const fakeBin = join(makeTempDir("superman-bin2-"), "superman");
  writeFileSync(fakeBin, Buffer.from("bin"));
  const okPlat = assemblePlatformBundle({
    policy,
    version: "0.1.0",
    platform: "darwin-arm64",
    sourceRoot: sharedMinSourceRoot,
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
});

test("verifyExtractedBundleTree reports non-allowlisted files, duplicate SKILL.md, corrupt manifests, missing overlays, and schema mismatches", () => {
  const policy = sharedPolicy;
  const tampered = makeTempDir("superman-tampered-bundle-");
  extractVerifiedTarGz(sharedMinSourceBundle.tarGz, tampered, { policy, kind: "source", overlaySkills: ["ship"] });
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
    expectedOverlayHashes: sharedMinSourceBundle.overlayHashes,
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
});

test("verifyExtractedBundleTree reports altered overlay hashes and omits invalid-JSON errors when plugin manifests are missing", () => {
  const policy = sharedPolicy;
  const diffed = makeTempDir("superman-diffed-bundle-");
  extractVerifiedTarGz(sharedMinSourceBundle.tarGz, diffed, { policy, kind: "source", overlaySkills: ["ship"] });
  writeFileSync(join(diffed, "skills", "ship", "SKILL.md"), "# mutated\n");
  rmSync(join(diffed, ".claude-plugin", "plugin.json"));
  rmSync(join(diffed, ".codex-plugin", "plugin.json"));
  const diffCheck = verifyExtractedBundleTree(diffed, {
    policy,
    kind: "source",
    overlaySkills: ["ship"],
    expectedOverlayHashes: sharedMinSourceBundle.overlayHashes,
  });
  expect(diffCheck.ok).toBe(false);
  expect(diffCheck.issues).toContain("canonical overlay file hash differs: skills/ship/SKILL.md");
  expect(diffCheck.issues.some((i: string) => i.includes("invalid JSON"))).toBe(false);
});

test("extractVerifiedTarGz rejects pre-existing symlinks at the extraction root, parent directory, or destination file without writing", () => {
  const policy = sharedPolicy;
  const symRootReal = makeTempDir("superman-symroot-real-");
  const symRoot = join(makeTempDir("superman-symroot-"), "ext");
  symlinkSync(symRootReal, symRoot);
  expect(() =>
    extractVerifiedTarGz(sharedMinSourceBundle.tarGz, symRoot, { policy, kind: "source", overlaySkills: ["ship"] }),
  ).toThrow("symlink");
  expect(existsSync(join(symRootReal, "README.md"))).toBe(false);

  const symTarget = makeTempDir("superman-sym-extract-");
  const outside = makeTempDir("superman-sym-outside-");
  symlinkSync(outside, join(symTarget, "skills"));
  expect(() =>
    extractVerifiedTarGz(sharedMinSourceBundle.tarGz, symTarget, { policy, kind: "source", overlaySkills: ["ship"] }),
  ).toThrow("symlink");

  const symDestFile = makeTempDir("superman-symdest-");
  symlinkSync(join(REPO_ROOT, "README.md"), join(symDestFile, "README.md"));
  expect(() =>
    extractVerifiedTarGz(sharedMinSourceBundle.tarGz, symDestFile, {
      policy,
      kind: "source",
      overlaySkills: ["ship"],
    }),
  ).toThrow("symlink");
});

test("verifyEmbeddedSchemaParity reports missing expected keys, missing files, directories, symlinks, and rethrows ENOTDIR", () => {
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
});

test("formatSha256Sums and verifySha256Sums reject dot, control-character, and case-colliding filenames and symlinked artifact directories", () => {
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
});

test("verifySha256Sums and formatSha256Sums reject missing artifact directories, case-colliding entries, and ß vs SS collisions", () => {
  const realArtDir = makeTempDir("superman-sums-real-");
  writeFileSync(join(realArtDir, "a.tar.gz"), "x");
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
  const pluginPolicy = structuredClone(sharedPolicy);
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
