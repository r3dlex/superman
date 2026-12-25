import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import { afterEach, expect, test } from "vitest";
import { sha256Bytes } from "../src/core/hash.ts";
import {
  buildFixtureReleaseArchive,
  decodeReleaseArchive,
  encodeReleaseArchive,
  extractReleaseArchive,
  isAllowlistedReleasePath,
  RELEASE_ARCHIVE_FORMAT,
  type ReleaseArchive,
  verifyExtractedReleaseTree,
} from "../src/release-tree.ts";
import { SkillsFailure } from "../src/skills-policy.ts";
import { RELEASE_VERSION } from "../src/version.ts";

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

function writeMinimalRootPluginManifest(root: string, version: string): void {
  writeFileSync(
    join(root, "plugin.json"),
    `${JSON.stringify(
      {
        $schema: "https://agent-plugins.org/schemas/1.1.0/plugin.schema.json",
        name: "superman",
        version,
        description: "Superman fixture source root.",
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
}

function makeMinimalSourceRoot(version = "0.1.0"): string {
  const root = makeTempDir("superman-src-root-");
  mkdirSync(join(root, "src"), { recursive: true });
  mkdirSync(join(root, "schema"), { recursive: true });
  mkdirSync(join(root, "skills", "ship"), { recursive: true });
  writeFileSync(join(root, "src", "main.ts"), "export const ok = true;\n");
  writeFileSync(join(root, "src", "main.test.ts"), "// excluded test\n");
  writeFileSync(join(root, "src", "notes.txt"), "excluded non-ts\n");
  for (const name of ["config", "lock", "receipt", "hook"]) {
    writeFileSync(join(root, "schema", `${name}.v1.json`), "{}\n");
  }
  writeFileSync(join(root, "schema", "extra.txt"), "excluded\n");
  writeFileSync(join(root, "skills", "ship", "SKILL.md"), "---\nname: ship\ndisable-model-invocation: true\n---\n");
  writeFileSync(join(root, "README.md"), "# Superman\n");
  writeMinimalRootPluginManifest(root, version);
  return root;
}

function buildMinimalArchive(): ReleaseArchive {
  return buildFixtureReleaseArchive({
    sourceRoot: makeMinimalSourceRoot(),
    version: "0.1.0",
    overlaySkills: ["ship"],
  });
}

function buildRepoFixtureArchive(): ReleaseArchive {
  return buildFixtureReleaseArchive({
    sourceRoot: REPO_ROOT,
    version: RELEASE_VERSION,
    overlaySkills: ["ship", "adr-rule"],
  });
}

function encodeMinimalArchiveWithOverrides(minimal: ReleaseArchive, overrides: Record<string, Buffer>): Buffer {
  const files: Record<string, string> = {};
  const sums: Record<string, string> = {};
  for (const [k, v] of Object.entries({ ...minimal.entries, ...overrides })) {
    files[k] = (v as Buffer).toString("base64");
    sums[k] = sha256Bytes(v as Buffer);
  }
  return gzipSync(
    Buffer.from(
      JSON.stringify({
        format: RELEASE_ARCHIVE_FORMAT,
        version: "0.1.0",
        overlaySkills: ["ship"],
        files,
        sha256sums: sums,
      }),
    ),
  );
}

test("isAllowlistedReleasePath accepts only allowlisted release files and rejects excluded trees and prototype keys", () => {
  const overlays = ["ship", "adr-rule"];
  for (const allowed of [
    "src/main.ts",
    "src/templates/runtime.ts",
    "schema/config.v1.json",
    "schema/lock.v1.json",
    ".superman/runtime.json",
    ".superman/deno.json",
    "skills/ship/SKILL.md",
    "skills/adr-rule/SKILL.md",
    ".claude-plugin/plugin.json",
    ".codex-plugin/plugin.json",
    "README.md",
    "LICENSE",
  ]) {
    expect(isAllowlistedReleasePath(allowed, overlays), allowed).toBe(true);
  }

  for (const denied of [
    "",
    "__proto__",
    "constructor",
    "prototype",
    "src/__proto__/evil.ts",
    "src/main.test.ts",
    "src/readme.md",
    "test/harness.test.ts",
    ".scratch/superman-v0/spec.md",
    ".archgate/adrs/SUP-001.md",
    ".github/workflows/ci.yml",
    "node_modules/vitest/index.js",
    "package.json",
    "pnpm-lock.yaml",
    ".npmrc",
    "opencode.json",
    ".opencode/plugins/hook.ts",
    ".claude-plugin/marketplace.json",
    ".agents/plugins/marketplace.json",
    ".github/plugin/marketplace.json",
    ".github/copilot/settings.json",
    "superman.config.json",
    "superman.lock.json",
    ".env",
    "skills/SKILL.md",
    "skills/ship",
    "skills/tdd/SKILL.md",
    "skills/plan-critic/SKILL.md",
    "skills/implement-spec/SKILL.md",
    "skills/Implement-Spec/SKILL.md",
    "other/ship/SKILL.md",
    "other/ship/notes.md",
    "../escape.ts",
    "/abs/path.ts",
    "src\\main.ts",
    "src/a\\b.ts",
    "src/../main.ts",
    "src/node_modules/a.ts",
    "src/Node_Modules/a.ts",
    "src/bad\nname.ts",
    "src/bad\x7fname.ts",
    "skills/ship/sub/SKILL.md",
    "skills/ship/sub/skill.md",
    "skills/ship/skill.md",
    "src/implement-spec/a.ts",
    "src/Implement-Spec/a.ts",
    "src/./main.ts",
    "src//main.ts",
    "schema/nested/config.v1.json",
    "x/schema/config.v1.json",
    "schema/config.v1.json.bak",
  ]) {
    expect(isAllowlistedReleasePath(denied, overlays), denied).toBe(false);
  }
  expect(isAllowlistedReleasePath("skills/tdd/SKILL.md", ["tdd"])).toBe(false);
});

test("buildFixtureReleaseArchive builds from canonical repo, encodes deterministically, extracts, and verifies cleanly", () => {
  const archive = buildFixtureReleaseArchive({ version: RELEASE_VERSION, overlaySkills: ["ship", "adr-rule"] });
  expect(archive.format).toBe(RELEASE_ARCHIVE_FORMAT);
  expect(archive.entries["src/main.ts"]).toBeDefined();
  expect(archive.entries["schema/config.v1.json"]).toBeDefined();
  expect(archive.entries[".superman/runtime.json"]).toBeDefined();
  expect(archive.entries[".superman/deno.json"]).toBeDefined();
  expect(archive.entries[".claude-plugin/plugin.json"]).toBeDefined();
  expect(archive.entries[".codex-plugin/plugin.json"]).toBeDefined();
  expect(archive.entries["README.md"]).toBeDefined();
  expect(archive.entries.LICENSE).toBeDefined();
  expect(archive.entries["package.json"]).toBeUndefined();
  expect(archive.entries["opencode.json"]).toBeUndefined();

  const shipBytes = readFileSync(join(REPO_ROOT, "skills/ship/SKILL.md"));
  const adrBytes = readFileSync(join(REPO_ROOT, "skills/adr-rule/SKILL.md"));
  expect(archive.overlayHashes).toEqual({
    "skills/adr-rule/SKILL.md": sha256Bytes(adrBytes),
    "skills/ship/SKILL.md": sha256Bytes(shipBytes),
  });

  const defaultClaude = JSON.parse(archive.entries[".claude-plugin/plugin.json"]?.toString("utf8") ?? "{}") as {
    author?: { name?: string };
    repository?: string;
  };
  expect(defaultClaude.author?.name).toBe("r3dlex");
  expect(defaultClaude.repository).toBe("https://github.com/r3dlex/superman");

  const encoded = encodeReleaseArchive(archive);
  expect(encoded[9]).toBe(0xff);
  const reversed = {
    ...archive,
    overlaySkills: [...archive.overlaySkills].reverse(),
    entries: Object.fromEntries(Object.entries(archive.entries).reverse()),
    sha256sums: Object.fromEntries(Object.entries(archive.sha256sums).reverse()),
  };
  expect(encodeReleaseArchive(reversed).equals(encoded)).toBe(true);
  const decoded = decodeReleaseArchive(encoded);
  expect(decoded.sha256sums).toEqual(archive.sha256sums);

  const extracted = makeTempDir("superman-extracted-tree-");
  expect(extractReleaseArchive(decoded, extracted)).toBe(extracted);
  expect(existsSync(join(extracted, "skills", "ship", "SKILL.md"))).toBe(true);
  expect(existsSync(join(extracted, "skills", "adr-rule", "SKILL.md"))).toBe(true);

  const verified = verifyExtractedReleaseTree(extracted, {
    overlaySkills: ["ship", "adr-rule"],
    expectedSha256sums: archive.sha256sums,
    expectedOverlayHashes: archive.overlayHashes,
  });
  expect(verified.issues).toEqual([]);
  expect(verified.ok).toBe(true);
});

test("extractReleaseArchive succeeds idempotently when re-extracting over an existing extracted tree", () => {
  const archive = buildFixtureReleaseArchive({ version: RELEASE_VERSION, overlaySkills: ["ship", "adr-rule"] });
  const decoded = decodeReleaseArchive(encodeReleaseArchive(archive));
  const extracted = makeTempDir("superman-extracted-tree-");
  extractReleaseArchive(decoded, extracted);
  expect(extractReleaseArchive(decoded, extracted)).toBe(extracted);
});

test("buildFixtureReleaseArchive uses custom licenseText and excludes non-allowlisted files from sourceRoot", () => {
  const srcRoot = makeMinimalSourceRoot("0.2.0");
  const custom = buildFixtureReleaseArchive({
    sourceRoot: srcRoot,
    version: "0.2.0",
    repo: "acme/superman",
    owner: "acme",
    overlaySkills: ["ship"],
    licenseText: "CUSTOM MIT\n",
  });
  expect(custom.entries.LICENSE?.toString("utf8")).toBe("CUSTOM MIT\n");
  expect(JSON.parse(custom.entries[".claude-plugin/plugin.json"]?.toString("utf8") ?? "{}")).toMatchObject({
    author: { name: "acme" },
    repository: "https://github.com/acme/superman",
  });
  expect(custom.entries["src/main.test.ts"]).toBeUndefined();
  expect(custom.entries["src/notes.txt"]).toBeUndefined();
  expect(custom.entries["schema/extra.txt"]).toBeUndefined();
});

test("buildFixtureReleaseArchive prefers an existing LICENSE file over default license text", () => {
  const srcRoot = makeMinimalSourceRoot("0.2.0");
  writeFileSync(join(srcRoot, "LICENSE"), "ON-DISK MIT\n");
  const withFileLicense = buildFixtureReleaseArchive({
    sourceRoot: srcRoot,
    version: "0.2.0",
    overlaySkills: ["ship"],
  });
  expect(withFileLicense.entries.LICENSE?.toString("utf8")).toBe("ON-DISK MIT\n");
});

test("buildFixtureReleaseArchive rejects standalone runtime forwarding, empty version, and invalid overlaySkills", () => {
  const srcRoot = makeMinimalSourceRoot();
  expect(() =>
    buildFixtureReleaseArchive({ version: RELEASE_VERSION, overlaySkills: ["ship"], runtime: { standalone: true } }),
  ).toThrow("embedded binary assets");
  let emptyVersionErr: unknown;
  try {
    buildFixtureReleaseArchive({ sourceRoot: srcRoot, version: "", overlaySkills: ["ship"] });
  } catch (error) {
    emptyVersionErr = error;
  }
  expect(emptyVersionErr).toBeInstanceOf(SkillsFailure);
  expect((emptyVersionErr as SkillsFailure).code).toBe(2);
  expect((emptyVersionErr as SkillsFailure).message).toBe("release archive version must be non-empty");
  expect(() => buildFixtureReleaseArchive({ sourceRoot: srcRoot, version: "0.1.0", overlaySkills: [] })).toThrow(
    "non-empty",
  );
  expect(() => buildFixtureReleaseArchive({ sourceRoot: srcRoot, version: "0.1.0", overlaySkills: ["tdd"] })).toThrow(
    "not allowed",
  );
  expect(() =>
    buildFixtureReleaseArchive({ sourceRoot: srcRoot, version: "0.1.0", overlaySkills: ["ship", "ship"] }),
  ).toThrow("duplicate overlay skill");
});

test("buildFixtureReleaseArchive fails closed when an overlay skill directory contains a nested SKILL.md", () => {
  const srcRoot = makeMinimalSourceRoot();
  mkdirSync(join(srcRoot, "skills", "ship", "nested"), { recursive: true });
  writeFileSync(join(srcRoot, "skills", "ship", "nested", "SKILL.md"), "# nested dup\n");
  expect(() => buildFixtureReleaseArchive({ sourceRoot: srcRoot, version: "0.1.0", overlaySkills: ["ship"] })).toThrow(
    "non-allowlisted file in release archive: skills/ship/nested/SKILL.md",
  );
});

test("buildFixtureReleaseArchive fails closed when LICENSE is a symlink", () => {
  const srcRoot = makeMinimalSourceRoot();
  symlinkSync(join(srcRoot, "README.md"), join(srcRoot, "LICENSE"));
  expect(() => buildFixtureReleaseArchive({ sourceRoot: srcRoot, version: "0.1.0", overlaySkills: ["ship"] })).toThrow(
    "symlink",
  );
});

test("buildFixtureReleaseArchive fails closed when required source files or directories are missing or symlinked", () => {
  const srcRoot = makeMinimalSourceRoot();
  rmSync(join(srcRoot, "README.md"));
  expect(() => buildFixtureReleaseArchive({ sourceRoot: srcRoot, version: "0.1.0", overlaySkills: ["ship"] })).toThrow(
    "README.md is missing or invalid",
  );
  symlinkSync(join(srcRoot, "src", "main.ts"), join(srcRoot, "README.md"));
  expect(() => buildFixtureReleaseArchive({ sourceRoot: srcRoot, version: "0.1.0", overlaySkills: ["ship"] })).toThrow(
    "README.md is missing or invalid",
  );
  rmSync(join(srcRoot, "README.md"));
  writeFileSync(join(srcRoot, "README.md"), "# ok\n");

  symlinkSync(join(srcRoot, "README.md"), join(srcRoot, "src", "link.ts"));
  expect(() => buildFixtureReleaseArchive({ sourceRoot: srcRoot, version: "0.1.0", overlaySkills: ["ship"] })).toThrow(
    "symlink",
  );
  rmSync(join(srcRoot, "src", "link.ts"));

  rmSync(join(srcRoot, "skills", "ship", "SKILL.md"));
  expect(() => buildFixtureReleaseArchive({ sourceRoot: srcRoot, version: "0.1.0", overlaySkills: ["ship"] })).toThrow(
    "skills/ship/SKILL.md",
  );

  rmSync(join(srcRoot, "skills", "ship"), { recursive: true });
  expect(() => buildFixtureReleaseArchive({ sourceRoot: srcRoot, version: "0.1.0", overlaySkills: ["ship"] })).toThrow(
    "missing or invalid release source directory: skills/ship",
  );

  rmSync(join(srcRoot, "skills"), { recursive: true });
  expect(() => buildFixtureReleaseArchive({ sourceRoot: srcRoot, version: "0.1.0", overlaySkills: ["ship"] })).toThrow(
    "canonical skills/",
  );

  rmSync(join(srcRoot, "src"), { recursive: true });
  expect(() => buildFixtureReleaseArchive({ sourceRoot: srcRoot, version: "0.1.0", overlaySkills: ["ship"] })).toThrow(
    "missing or invalid release source directory: src",
  );
});

test("decodeReleaseArchive rejects non-gzip, malformed JSON, unsupported format, and missing top-level fields", () => {
  expect(() => decodeReleaseArchive(Buffer.from("not-gzip"))).toThrow("corrupted");
  expect(() => decodeReleaseArchive(gzipSync(Buffer.from("[]")))).toThrow("corrupted");
  expect(() => decodeReleaseArchive(gzipSync(Buffer.from('{"format":"wrong"}')))).toThrow("unsupported");
  expect(() =>
    decodeReleaseArchive(gzipSync(Buffer.from(JSON.stringify({ format: RELEASE_ARCHIVE_FORMAT, version: "" })))),
  ).toThrow("missing version");
  expect(() =>
    decodeReleaseArchive(
      gzipSync(
        Buffer.from(JSON.stringify({ format: RELEASE_ARCHIVE_FORMAT, version: "0.1.0", overlaySkills: ["ship", 1] })),
      ),
    ),
  ).toThrow("overlaySkills");
  expect(() =>
    decodeReleaseArchive(
      gzipSync(
        Buffer.from(
          JSON.stringify({ format: RELEASE_ARCHIVE_FORMAT, version: "0.1.0", overlaySkills: ["ship"], files: {} }),
        ),
      ),
    ),
  ).toThrow("missing files or sha256sums");
  expect(() =>
    decodeReleaseArchive(
      gzipSync(
        Buffer.from(
          JSON.stringify({ format: RELEASE_ARCHIVE_FORMAT, version: "0.1.0", overlaySkills: ["ship"], sha256sums: {} }),
        ),
      ),
    ),
  ).toThrow("missing files or sha256sums");
});

test("decodeReleaseArchive rejects invalid, unpadded, or non-string base64 payloads", () => {
  for (const badEncoded of ["not!valid!base64", "abc", 1234]) {
    expect(() =>
      decodeReleaseArchive(
        gzipSync(
          Buffer.from(
            JSON.stringify({
              format: RELEASE_ARCHIVE_FORMAT,
              version: "0.1.0",
              overlaySkills: ["ship"],
              files: { "README.md": badEncoded },
              sha256sums: { "README.md": sha256Bytes("x") },
            }),
          ),
        ),
      ),
    ).toThrow("invalid encoded payload");
  }
});

test("decodeReleaseArchive rejects prototype-polluting and non-allowlisted keys before payload decode", () => {
  const protoJson = `{"format":"${RELEASE_ARCHIVE_FORMAT}","version":"0.1.0","overlaySkills":["ship"],"files":{"__proto__":"${Buffer.from("x").toString("base64")}"},"sha256sums":{"__proto__":"${sha256Bytes("x")}"}}`;
  expect(() => decodeReleaseArchive(gzipSync(Buffer.from(protoJson)))).toThrow("non-allowlisted");
  expect(() =>
    decodeReleaseArchive(
      gzipSync(
        Buffer.from(
          JSON.stringify({
            format: RELEASE_ARCHIVE_FORMAT,
            version: "0.1.0",
            overlaySkills: ["ship"],
            files: { "package.json": "not!b64" },
            sha256sums: { "package.json": "sha256-bad" },
          }),
        ),
      ),
    ),
  ).toThrow("non-allowlisted");
});

test("decodeReleaseArchive rejects sha256 mismatches and extra sha256sums entries", () => {
  expect(() =>
    decodeReleaseArchive(
      gzipSync(
        Buffer.from(
          JSON.stringify({
            format: RELEASE_ARCHIVE_FORMAT,
            version: "0.1.0",
            overlaySkills: ["ship"],
            files: { "README.md": Buffer.from("hi").toString("base64") },
            sha256sums: { "README.md": "sha256-wrong" },
          }),
        ),
      ),
    ),
  ).toThrow("sha256 mismatch");

  expect(() =>
    decodeReleaseArchive(
      gzipSync(
        Buffer.from(
          JSON.stringify({
            format: RELEASE_ARCHIVE_FORMAT,
            version: "0.1.0",
            overlaySkills: ["ship"],
            files: { "README.md": Buffer.from("hi").toString("base64") },
            sha256sums: { "README.md": sha256Bytes("hi"), toString: sha256Bytes("extra") },
          }),
        ),
      ),
    ),
  ).toThrow("missing file listed in sha256sums");
});

test("decodeReleaseArchive rejects an archive missing required release files", () => {
  expect(() =>
    decodeReleaseArchive(
      gzipSync(
        Buffer.from(
          JSON.stringify({
            format: RELEASE_ARCHIVE_FORMAT,
            version: "0.1.0",
            overlaySkills: ["ship"],
            files: { "README.md": Buffer.from("hi").toString("base64") },
            sha256sums: { "README.md": sha256Bytes("hi") },
          }),
        ),
      ),
    ),
  ).toThrow("missing required file");
});

test("decodeReleaseArchive rejects an archive with all required files but missing canonical overlay SKILL.md", () => {
  const minimal = buildMinimalArchive();
  const filesNoSkill: Record<string, string> = {};
  const sumsNoSkill: Record<string, string> = {};
  for (const [k, v] of Object.entries(minimal.entries)) {
    if (k === "skills/ship/SKILL.md") continue;
    filesNoSkill[k] = (v as Buffer).toString("base64");
    sumsNoSkill[k] = minimal.sha256sums[k] as string;
  }
  expect(() =>
    decodeReleaseArchive(
      gzipSync(
        Buffer.from(
          JSON.stringify({
            format: RELEASE_ARCHIVE_FORMAT,
            version: "0.1.0",
            overlaySkills: ["ship"],
            files: filesNoSkill,
            sha256sums: sumsNoSkill,
          }),
        ),
      ),
    ),
  ).toThrow("missing canonical overlay skill");
});

test("decodeReleaseArchive rejects a gzip payload exceeding the 32 MiB decompression limit", () => {
  const minimal = buildMinimalArchive();
  const validFiles: Record<string, string> = {};
  for (const [k, v] of Object.entries(minimal.entries)) validFiles[k] = (v as Buffer).toString("base64");
  const bombPayload = Buffer.alloc(33_554_433, 0x20);
  Buffer.from(
    JSON.stringify({
      format: RELEASE_ARCHIVE_FORMAT,
      version: "0.1.0",
      overlaySkills: ["ship"],
      files: validFiles,
      sha256sums: minimal.sha256sums,
    }),
  ).copy(bombPayload);
  expect(() => decodeReleaseArchive(gzipSync(bombPayload))).toThrow("corrupted or invalid gzip JSON");
});

test("decodeReleaseArchive rejects case-insensitive, NFC, and file-vs-directory path collisions and invalid plugin manifests", () => {
  const minimal = buildMinimalArchive();
  expect(() =>
    decodeReleaseArchive(encodeMinimalArchiveWithOverrides(minimal, { "src/Main.ts": Buffer.from("export {};\n") })),
  ).toThrow("path collision");
  expect(() =>
    decodeReleaseArchive(
      encodeMinimalArchiveWithOverrides(minimal, {
        "skills/ship/cafe\u0301.md": Buffer.from("nfd\n"),
        "skills/ship/caf\u00e9.md": Buffer.from("nfc\n"),
      }),
    ),
  ).toThrow("path collision");
  expect(() =>
    decodeReleaseArchive(
      encodeMinimalArchiveWithOverrides(minimal, {
        "skills/ship/a": Buffer.from("file\n"),
        "skills/ship/a/b.md": Buffer.from("nested\n"),
      }),
    ),
  ).toThrow("path prefix collision");
  expect(() =>
    decodeReleaseArchive(
      encodeMinimalArchiveWithOverrides(minimal, { ".claude-plugin/plugin.json": Buffer.from("{bad-json") }),
    ),
  ).toThrow(".claude-plugin/plugin.json is invalid JSON");
  expect(() =>
    decodeReleaseArchive(
      encodeMinimalArchiveWithOverrides(minimal, {
        ".codex-plugin/plugin.json": Buffer.from(JSON.stringify({ name: "wrong" })),
      }),
    ),
  ).toThrow('.codex-plugin/plugin.json name must be "superman"');
});

test("extractReleaseArchive rejects a non-directory file path as targetDir", () => {
  const archive = buildMinimalArchive();
  const targetFile = join(makeTempDir("superman-file-target-"), "not-dir");
  writeFileSync(targetFile, "x");
  let targetFileErr: unknown;
  try {
    extractReleaseArchive(archive, targetFile);
  } catch (error) {
    targetFileErr = error;
  }
  expect(targetFileErr).toBeInstanceOf(SkillsFailure);
  expect((targetFileErr as SkillsFailure).message).toContain("not a directory");
});

test("extractReleaseArchive rejects a symlinked targetDir root without writing to the target", () => {
  const archive = buildMinimalArchive();
  const outsideRoot = makeTempDir("superman-outside-root-");
  const symRoot = join(makeTempDir("superman-symroot-holder-"), "link-root");
  symlinkSync(outsideRoot, symRoot);
  expect(() => extractReleaseArchive(archive, symRoot)).toThrow("symlink");
  expect(existsSync(join(outsideRoot, "README.md"))).toBe(false);
});

test("extractReleaseArchive does not create targetDir when archive validation fails", () => {
  const archive = buildMinimalArchive();
  const uncreatedBase = makeTempDir("superman-no-partial-");
  const badCases: Array<[string, typeof archive, string]> = [
    [
      "bad-entry",
      {
        ...archive,
        entries: { ...archive.entries, "package.json": Buffer.from("{}") },
        sha256sums: { ...archive.sha256sums, "package.json": sha256Bytes("{}") },
      },
      "non-allowlisted",
    ],
    ["bad-hash", { ...archive, sha256sums: { ...archive.sha256sums, "README.md": "sha256-bad" } }, "digest mismatch"],
    [
      "extra-sum",
      { ...archive, sha256sums: { ...archive.sha256sums, "skills/ship/ghost.md": sha256Bytes("ghost") } },
      "missing file listed in sha256sums",
    ],
    [
      "missing-required",
      (() => {
        const entries = { ...archive.entries };
        const sha256sums = { ...archive.sha256sums };
        delete entries.LICENSE;
        delete sha256sums.LICENSE;
        return { ...archive, entries, sha256sums };
      })(),
      "missing required file: LICENSE",
    ],
    [
      "collision",
      {
        ...archive,
        entries: { ...archive.entries, "src/Main.ts": Buffer.from("export {};\n") },
        sha256sums: { ...archive.sha256sums, "src/Main.ts": sha256Bytes("export {};\n") },
      },
      "path collision",
    ],
    [
      "bad-manifest",
      {
        ...archive,
        entries: { ...archive.entries, ".claude-plugin/plugin.json": Buffer.from('{"name":"wrong"}') },
        sha256sums: { ...archive.sha256sums, ".claude-plugin/plugin.json": sha256Bytes('{"name":"wrong"}') },
      },
      '.claude-plugin/plugin.json name must be "superman"',
    ],
  ];
  for (const [label, candidate, expectedErr] of badCases) {
    const dest = join(uncreatedBase, label);
    expect(() => extractReleaseArchive(candidate, dest), label).toThrow(expectedErr);
    expect(existsSync(dest), `${label} must not leave partial targetDir`).toBe(false);
  }
});

test("extractReleaseArchive rejects pre-existing symlinked subdirectories or files before writing any entry", () => {
  const archive = buildMinimalArchive();
  const outside = makeTempDir("superman-outside-target-");
  const symDirTarget = makeTempDir("superman-symdir-target-");
  symlinkSync(outside, join(symDirTarget, "skills"));
  expect(() => extractReleaseArchive(archive, symDirTarget)).toThrow("symlink");
  expect(existsSync(join(outside, "ship", "SKILL.md"))).toBe(false);
  expect(existsSync(join(symDirTarget, "README.md"))).toBe(false);
  expect(existsSync(join(symDirTarget, "LICENSE"))).toBe(false);

  const deepSymTarget = makeTempDir("superman-deepsym-target-");
  mkdirSync(join(deepSymTarget, "skills"), { recursive: true });
  symlinkSync(outside, join(deepSymTarget, "skills", "ship"));
  expect(() => extractReleaseArchive(archive, deepSymTarget)).toThrow("symlink");
  expect(existsSync(join(outside, "SKILL.md"))).toBe(false);
  expect(existsSync(join(deepSymTarget, "README.md"))).toBe(false);

  const sentinel = join(outside, "keep.txt");
  writeFileSync(sentinel, "safe\n");
  const symFileTarget = makeTempDir("superman-symfile-target-");
  symlinkSync(sentinel, join(symFileTarget, "README.md"));
  expect(() => extractReleaseArchive(archive, symFileTarget)).toThrow("symlink");
  expect(readFileSync(sentinel, "utf8")).toBe("safe\n");
  expect(existsSync(join(symFileTarget, "LICENSE"))).toBe(false);
});

test("verifyExtractedReleaseTree fails on missing required files, altered hashes, and unexpected overlay files", () => {
  const archive = buildRepoFixtureArchive();
  const tampered = makeTempDir("superman-tampered-");
  extractReleaseArchive(archive, tampered);
  const shipPath = join(tampered, "skills", "ship", "SKILL.md");
  writeFileSync(shipPath, `${readFileSync(shipPath, "utf8")}!`);
  writeFileSync(join(tampered, "skills", "ship", "extra.md"), "extra\n");
  rmSync(join(tampered, "LICENSE"));
  const tamperRes = verifyExtractedReleaseTree(tampered, {
    overlaySkills: ["ship", "adr-rule"],
    expectedSha256sums: archive.sha256sums,
    expectedOverlayHashes: archive.overlayHashes,
  });
  expect(tamperRes.ok).toBe(false);
  expect(tamperRes.issues).toContain("release tree is missing required file: LICENSE");
  expect(tamperRes.issues).toContain("release tree file missing: LICENSE");
  expect(tamperRes.issues).toContain("release tree file hash differs: skills/ship/SKILL.md");
  expect(tamperRes.issues).toContain("release tree contains unexpected file: skills/ship/extra.md");
  expect(tamperRes.issues).toContain("canonical overlay file hash differs: skills/ship/SKILL.md");
  expect(tamperRes.issues).toContain("canonical overlay contains unexpected file: skills/ship/extra.md");
});

test("verifyExtractedReleaseTree fails on non-allowlisted files, duplicate SKILL.md, malformed manifests, and missing overlays", () => {
  const archive = buildRepoFixtureArchive();
  const polluted = makeTempDir("superman-polluted-");
  extractReleaseArchive(archive, polluted);
  writeFileSync(join(polluted, "package.json"), "{}\n");
  writeFileSync(join(polluted, "SKILL.md"), "# root dup\n");
  mkdirSync(join(polluted, "skills", "tdd"), { recursive: true });
  writeFileSync(join(polluted, "skills", "tdd", "SKILL.md"), "# pocock\n");
  mkdirSync(join(polluted, "skills", "ship", "nested"), { recursive: true });
  writeFileSync(join(polluted, "skills", "ship", "nested", "skill.md"), "# nested dup\n");
  mkdirSync(join(polluted, ".opencode", "plugins"), { recursive: true });
  writeFileSync(join(polluted, ".opencode", "plugins", "hook.ts"), "export {};\n");
  writeFileSync(join(polluted, ".claude-plugin", "plugin.json"), "{invalid");
  writeFileSync(join(polluted, ".codex-plugin", "plugin.json"), JSON.stringify({ name: "wrong" }));
  rmSync(join(polluted, "skills", "adr-rule", "SKILL.md"));
  const pollutedRes = verifyExtractedReleaseTree(polluted, {
    overlaySkills: ["ship", "adr-rule"],
    expectedOverlayHashes: archive.overlayHashes,
  });
  expect(pollutedRes.ok).toBe(false);
  expect(pollutedRes.issues).toContain("file is outside §12.1 release allowlist: package.json");
  expect(pollutedRes.issues).toContain("file is outside §12.1 release allowlist: skills/tdd/SKILL.md");
  expect(pollutedRes.issues).toContain("file is outside §12.1 release allowlist: .opencode/plugins/hook.ts");
  expect(pollutedRes.issues).toContain("unexpected or duplicate SKILL.md in release tree: SKILL.md");
  expect(pollutedRes.issues).toContain("unexpected or duplicate SKILL.md in release tree: skills/tdd/SKILL.md");
  expect(pollutedRes.issues).toContain("unexpected or duplicate SKILL.md in release tree: skills/ship/nested/skill.md");
  expect(pollutedRes.issues).toContain(".claude-plugin/plugin.json is invalid JSON");
  expect(pollutedRes.issues).toContain('.codex-plugin/plugin.json name must be "superman"');
  expect(pollutedRes.issues).toContain("release tree is missing canonical overlay skill: skills/adr-rule/SKILL.md");
  expect(pollutedRes.issues).toContain("canonical overlay file missing: skills/adr-rule/SKILL.md");
});

test("verifyExtractedReleaseTree fails when the extracted tree contains a symlink", () => {
  const archive = buildRepoFixtureArchive();
  const linked = makeTempDir("superman-linked-");
  extractReleaseArchive(archive, linked);
  symlinkSync(join(linked, "README.md"), join(linked, "skills", "ship", "link.md"));
  const linkRes = verifyExtractedReleaseTree(linked, { overlaySkills: ["ship", "adr-rule"] });
  expect(linkRes.ok).toBe(false);
  expect(linkRes.issues).toContain("symlink is not allowed in release tree: skills/ship/link.md");
});

test("verifyExtractedReleaseTree reports missing plugin manifests as missing required files without invalid-JSON diagnostics", () => {
  const archive = buildRepoFixtureArchive();
  const noManifests = makeTempDir("superman-no-manifests-");
  extractReleaseArchive(archive, noManifests);
  rmSync(join(noManifests, ".claude-plugin", "plugin.json"));
  rmSync(join(noManifests, ".codex-plugin", "plugin.json"));
  const noManifestRes = verifyExtractedReleaseTree(noManifests, { overlaySkills: ["ship", "adr-rule"] });
  expect(noManifestRes.ok).toBe(false);
  expect(noManifestRes.issues).toContain("release tree is missing required file: .claude-plugin/plugin.json");
  expect(noManifestRes.issues).toContain("release tree is missing required file: .codex-plugin/plugin.json");
  expect(noManifestRes.issues).not.toContain(".claude-plugin/plugin.json is invalid JSON");
  expect(noManifestRes.issues).not.toContain(".codex-plugin/plugin.json is invalid JSON");
});
