import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import { afterEach, expect, test } from "vitest";
import {
  buildFixtureReleaseArchive,
  decodeReleaseArchive,
  encodeReleaseArchive,
  extractReleaseArchive,
  isAllowlistedReleasePath,
  RELEASE_ARCHIVE_FORMAT,
  verifyExtractedReleaseTree,
} from "../src/release-tree.ts";
import { SkillsFailure, sha256Bytes } from "../src/skills-policy.ts";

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

function makeMinimalSourceRoot(): string {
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
  return root;
}

test("isAllowlistedReleasePath accepts only §12.1 allowlisted files and rejects excluded trees and prototype keys", () => {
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

test("fixture release archive builds from canonical repo independently of cwd, round-trips via gzip, and verifies cleanly", () => {
  const archive = buildFixtureReleaseArchive({ version: "0.1.0", overlaySkills: ["ship", "adr-rule"] });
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
  // Re-extracting over an existing extracted tree remains idempotent.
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

test("buildFixtureReleaseArchive reads existing LICENSE or custom licenseText and fails closed on missing or symlinked inputs", () => {
  const srcRoot = makeMinimalSourceRoot();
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

  // Existing LICENSE file wins over default text.
  writeFileSync(join(srcRoot, "LICENSE"), "ON-DISK MIT\n");
  const withFileLicense = buildFixtureReleaseArchive({
    sourceRoot: srcRoot,
    version: "0.2.0",
    overlaySkills: ["ship"],
  });
  expect(withFileLicense.entries.LICENSE?.toString("utf8")).toBe("ON-DISK MIT\n");

  // Validation failures + standalone runtime forwarding.
  expect(() =>
    buildFixtureReleaseArchive({ version: "0.1.0", overlaySkills: ["ship"], runtime: { standalone: true } }),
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

  // Nested SKILL.md inside overlay source dir fails closed at finalizeArchive allowlist check.
  mkdirSync(join(srcRoot, "skills", "ship", "nested"), { recursive: true });
  writeFileSync(join(srcRoot, "skills", "ship", "nested", "SKILL.md"), "# nested dup\n");
  expect(() => buildFixtureReleaseArchive({ sourceRoot: srcRoot, version: "0.1.0", overlaySkills: ["ship"] })).toThrow(
    "non-allowlisted file in release archive: skills/ship/nested/SKILL.md",
  );
  rmSync(join(srcRoot, "skills", "ship", "nested"), { recursive: true });
  expect(() => buildFixtureReleaseArchive({ sourceRoot: srcRoot, version: "0.1.0", overlaySkills: [] })).toThrow(
    "non-empty",
  );
  expect(() => buildFixtureReleaseArchive({ sourceRoot: srcRoot, version: "0.1.0", overlaySkills: ["tdd"] })).toThrow(
    "not allowed",
  );
  expect(() =>
    buildFixtureReleaseArchive({ sourceRoot: srcRoot, version: "0.1.0", overlaySkills: ["ship", "ship"] }),
  ).toThrow("duplicate overlay skill");

  // Symlinked LICENSE fails closed.
  rmSync(join(srcRoot, "LICENSE"));
  symlinkSync(join(srcRoot, "README.md"), join(srcRoot, "LICENSE"));
  expect(() => buildFixtureReleaseArchive({ sourceRoot: srcRoot, version: "0.1.0", overlaySkills: ["ship"] })).toThrow(
    "symlink",
  );
  rmSync(join(srcRoot, "LICENSE"));

  // Missing or symlinked README, missing skill dir/SKILL.md, symlink in src/, missing skills/, missing src/ all fail closed.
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

test("decodeReleaseArchive rejects corrupt, non-base64, prototype-polluting, incomplete, and tampered payloads", () => {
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

  // Strict base64 rejects invalid characters, non-strings, and unpadded lengths.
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

  // Prototype-polluting key "__proto__" and non-allowlisted key with bad base64 fail closed before payload decode.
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

  // Incomplete archive missing required files or required overlay skill fails closed.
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

  // Archive with all REQUIRED_RELEASE_FILES but missing skills/ship/SKILL.md fails closed.
  const minimal = buildFixtureReleaseArchive({
    sourceRoot: makeMinimalSourceRoot(),
    version: "0.1.0",
    overlaySkills: ["ship"],
  });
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

  // Gzip-bomb payload exceeding MAX_ARCHIVE_BYTES (32 MiB) fails closed via maxOutputLength even when JSON is valid.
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

  // Helper to build raw encoded payload from minimal archive with overrides.
  const makeCustomPayload = (overrides: Record<string, Buffer>) => {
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
  };

  // Case-insensitive & NFC collisions, file-vs-directory prefix collisions, and invalid manifests fail closed in decodeReleaseArchive.
  expect(() => decodeReleaseArchive(makeCustomPayload({ "src/Main.ts": Buffer.from("export {};\n") }))).toThrow(
    "path collision",
  );
  expect(() =>
    decodeReleaseArchive(
      makeCustomPayload({
        "skills/ship/cafe\u0301.md": Buffer.from("nfd\n"),
        "skills/ship/caf\u00e9.md": Buffer.from("nfc\n"),
      }),
    ),
  ).toThrow("path collision");
  expect(() =>
    decodeReleaseArchive(
      makeCustomPayload({
        "skills/ship/a": Buffer.from("file\n"),
        "skills/ship/a/b.md": Buffer.from("nested\n"),
      }),
    ),
  ).toThrow("path prefix collision");
  expect(() =>
    decodeReleaseArchive(makeCustomPayload({ ".claude-plugin/plugin.json": Buffer.from("{bad-json") })),
  ).toThrow(".claude-plugin/plugin.json is invalid JSON");
  expect(() =>
    decodeReleaseArchive(
      makeCustomPayload({ ".codex-plugin/plugin.json": Buffer.from(JSON.stringify({ name: "wrong" })) }),
    ),
  ).toThrow('.codex-plugin/plugin.json name must be "superman"');
});

test("extractReleaseArchive pre-validates everything atomically before writing any file or creating targetDir", () => {
  const archive = buildFixtureReleaseArchive({
    sourceRoot: makeMinimalSourceRoot(),
    version: "0.1.0",
    overlaySkills: ["ship"],
  });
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

  // Symlinked targetDir root itself fails closed before writing to the symlink target.
  const outsideRoot = makeTempDir("superman-outside-root-");
  const symRoot = join(makeTempDir("superman-symroot-holder-"), "link-root");
  symlinkSync(outsideRoot, symRoot);
  expect(() => extractReleaseArchive(archive, symRoot)).toThrow("symlink");
  expect(existsSync(join(outsideRoot, "README.md"))).toBe(false);

  // Missing targetDir must NOT be created when validation fails (bad entry, bad hash, extra sha256sums, missing required file, collision, invalid manifest).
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

  // Pre-existing symlinked subdirectories (both depth 1 and depth 2) and symlinked files must fail BEFORE writing ANY entry.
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

test("verifyExtractedReleaseTree fails closed on tampered, missing, extra, malformed-manifest, duplicate-skill, or symlinked trees", () => {
  const archive = buildFixtureReleaseArchive({
    sourceRoot: REPO_ROOT,
    version: "0.1.0",
    overlaySkills: ["ship", "adr-rule"],
  });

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

  const linked = makeTempDir("superman-linked-");
  extractReleaseArchive(archive, linked);
  symlinkSync(join(linked, "README.md"), join(linked, "skills", "ship", "link.md"));
  const linkRes = verifyExtractedReleaseTree(linked, { overlaySkills: ["ship", "adr-rule"] });
  expect(linkRes.ok).toBe(false);
  expect(linkRes.issues).toContain("symlink is not allowed in release tree: skills/ship/link.md");

  // Missing plugin manifests report missing required file only, not spurious invalid-JSON diagnostics.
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
