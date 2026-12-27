import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import { afterEach, expect, test } from "vitest";
import { sha256Bytes } from "../src/core/hash.ts";
import { renderCodexMarketplace, renderCopilotMarketplace } from "../src/harness.ts";
import {
  assemblePlatformBundle,
  assembleSourceBundle,
  embeddedSchemaDigests,
  extractVerifiedTarGz,
  verifyExtractedBundleTree,
} from "../src/release/assemble.ts";
import { loadReleasePolicy } from "../src/release/manifest.ts";
import {
  buildFixtureReleaseArchive,
  decodeReleaseArchive,
  extractReleaseArchive,
  RELEASE_ARCHIVE_FORMAT,
  verifyExtractedReleaseTree,
} from "../src/release-tree.ts";
import {
  AGENT_PLUGINS_SCHEMA_URL,
  inspectCodexPluginTree,
  inspectCopilotPluginTree,
  type PluginTreeInspectionOptions,
  type PluginTreeInspectionResult,
  parseStrictSemver,
  RELEASE_VERSION,
  RELEASE_VERSION_LINE,
  readCanonicalReleaseVersion,
  renderRootPluginManifest,
  syncRepoReleaseVersions,
  validateRepoReleaseVersions,
  validateRootPluginManifest,
  validateSourceTreeReleaseVersion,
} from "../src/releaseVersion.ts";
import { cleanAffectedEnv } from "./support/affectedEnv.ts";
import { nodeHost, responderHost } from "./support/execHost.ts";
import { git, initRepo } from "./support/git.ts";
import { readJsonFile } from "./support/wikiFixture.ts";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const LIVE_RELEASE_VERSION: string = RELEASE_VERSION;
const MISMATCHED_RELEASE_VERSION = LIVE_RELEASE_VERSION === "0.2.0" ? "0.3.0" : "0.2.0";
const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeJson(path: string, value: unknown): void {
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);
}

function writeBiomeRootManifest(path: string, version: string): void {
  const manifest = renderRootPluginManifest({ version });
  const keywords = JSON.stringify(manifest.keywords);
  const formatted = `${JSON.stringify({ ...manifest, keywords: "__KW__" }, null, 2).replace('"__KW__"', keywords)}\n`;
  writeFileSync(path, formatted);
}

function initCleanRepoFixture(version = "0.1.0"): string {
  const dir = initRepo("superman-rv-repo-");
  tempDirs.push(dir);
  mkdirSync(join(dir, ".claude-plugin"), { recursive: true });
  mkdirSync(join(dir, ".codex-plugin"), { recursive: true });
  mkdirSync(join(dir, "src"), { recursive: true });
  writeBiomeRootManifest(join(dir, "plugin.json"), version);
  writeJson(join(dir, ".claude-plugin", "plugin.json"), {
    name: "superman",
    version,
    description: "Superman overlay skills for human-in-the-loop agent guardrails.",
    author: { name: "r3dlex" },
    repository: "https://github.com/r3dlex/superman",
    license: "MIT",
  });
  writeJson(join(dir, ".codex-plugin", "plugin.json"), {
    name: "superman",
    version,
    description: "Superman overlay skills for human-in-the-loop agent guardrails.",
    skills: "./skills/",
  });
  writeJson(join(dir, "superman.lock.json"), {
    version: 1,
    pocock: { repo: "mattpocock/skills", sha: "59db609eb1e18aaf59b63284d0e52255aff0c63c", files: {} },
    overlay: { repo: "r3dlex/superman", version, files: {} },
    tools: {},
  });
  writeJson(join(dir, "package.json"), { name: "superman-ai", version, private: true, license: "MIT" });
  writeFileSync(
    join(dir, "src", "version.ts"),
    `export const RELEASE_VERSION = "${version}";\nexport const RELEASE_VERSION_LINE = \`superman \${RELEASE_VERSION}\\n\`;\n`,
  );
  git(dir, "add", ".");
  git(dir, "commit", "-q", "-m", "seed");
  return dir;
}

function makeFixtureSourceTree(version = "0.1.0"): string {
  const root = makeTempDir("superman-rv-tree-");
  mkdirSync(join(root, "src"), { recursive: true });
  mkdirSync(join(root, "schema"), { recursive: true });
  mkdirSync(join(root, "skills", "ship"), { recursive: true });
  writeFileSync(join(root, "src", "main.ts"), "export const ok = true;\n");
  for (const name of ["config", "lock", "receipt", "hook"]) {
    writeFileSync(join(root, "schema", `${name}.v1.json`), "{}\n");
  }
  writeFileSync(join(root, "skills", "ship", "SKILL.md"), "---\nname: ship\n---\n");
  writeFileSync(join(root, "README.md"), "# Superman\n");
  writeJson(join(root, "plugin.json"), renderRootPluginManifest({ version }));
  return root;
}

test("root plugin.json validates against the closed Agent Plugins 1.1.0 schema and matches RELEASE_VERSION", () => {
  const canonical = readCanonicalReleaseVersion(REPO_ROOT);
  expect(canonical.ok).toBe(true);
  if (!canonical.ok) return;
  expect(parseStrictSemver(canonical.version)).toBeDefined();
  expect(canonical.version).toBe(RELEASE_VERSION);
  expect(RELEASE_VERSION_LINE).toBe(`superman ${RELEASE_VERSION}\n`);
  expect(canonical.manifest.$schema).toBe(AGENT_PLUGINS_SCHEMA_URL);
  expect(renderRootPluginManifest({ version: RELEASE_VERSION })).toEqual(canonical.manifest);
  expect(
    renderRootPluginManifest({
      version: "1.2.3",
      repo: "acme/tool",
      owner: "acme",
      description: "Custom description.",
      keywords: ["custom"],
    }),
  ).toEqual({
    $schema: AGENT_PLUGINS_SCHEMA_URL,
    name: "superman",
    version: "1.2.3",
    description: "Custom description.",
    author: { name: "acme" },
    homepage: "https://github.com/acme/tool#readme",
    repository: "https://github.com/acme/tool",
    license: "MIT",
    keywords: ["custom"],
  });
});

test("parseStrictSemver accepts valid SemVer versions and rejects malformed or leading-zero strings", () => {
  expect(parseStrictSemver("0.1.0")).toEqual({ major: 0, minor: 1, patch: 0 });
  expect(Object.hasOwn(parseStrictSemver("0.1.0") ?? {}, "prerelease")).toBe(false);
  expect(parseStrictSemver("1.0.0")).toEqual({ major: 1, minor: 0, patch: 0 });
  expect(parseStrictSemver("12.34.56")).toEqual({ major: 12, minor: 34, patch: 56 });
  expect(parseStrictSemver("12.34.56-rc.10")).toEqual({ major: 12, minor: 34, patch: 56, prerelease: "rc.10" });
  expect(parseStrictSemver("0.1.0-0")).toEqual({ major: 0, minor: 1, patch: 0, prerelease: "0" });
  expect(parseStrictSemver("0.1.0-0a")).toEqual({ major: 0, minor: 1, patch: 0, prerelease: "0a" });
  expect(parseStrictSemver("0.1.0-0a1")).toEqual({ major: 0, minor: 1, patch: 0, prerelease: "0a1" });
  expect(parseStrictSemver("0.1.0-alpha.beta")).toEqual({ major: 0, minor: 1, patch: 0, prerelease: "alpha.beta" });
  for (const invalid of [
    "",
    "v0.1.0",
    "01.0.0",
    "0.01.0",
    "0.1.00",
    "0.1",
    "0.1.0-",
    "0.1.0-01",
    "0.1.0-alpha.01",
    "0.1.0-bad!",
    "0.1.0+build",
    "a.b.c",
  ]) {
    expect(parseStrictSemver(invalid), invalid).toBeUndefined();
  }
});

test("validateRootPluginManifest accepts valid required and optional Agent Plugins 1.1.0 fields", () => {
  const base = renderRootPluginManifest({ version: "1.0.0" });
  expect(validateRootPluginManifest(base)).toEqual([]);
  expect(
    validateRootPluginManifest({
      ...base,
      displayName: "Superman",
      privacyPolicyUrl: "https://example.com/privacy",
      termsOfServiceUrl: "https://example.com/terms",
      author: { name: "r3dlex", email: "dev@example.com", url: "https://github.com/r3dlex" },
      extensions: { "com.openai": { verified: true } },
    }),
  ).toEqual([]);
});

test.each<[string, unknown, string]>([
  ["null input", null, "plugin.json must be a JSON object"],
  ["array input", [], "plugin.json must be a JSON object"],
  ["unknown top-level key", { extraField: true }, 'plugin.json has unsupported top-level field "extraField"'],
  [
    "wrong schema URL",
    { $schema: "https://example.com/other.json" },
    `plugin.json $schema must be "${AGENT_PLUGINS_SCHEMA_URL}"`,
  ],
  ["wrong name", { name: "other" }, 'plugin.json name must be "superman"'],
  ["invalid version", { version: "01.0.0" }, "plugin.json version must be a valid SemVer string"],
  ["array version", { version: ["0.1.0"] }, "plugin.json version must be a valid SemVer string"],
  ["blank description", { description: "  " }, "plugin.json description must be a non-empty string"],
  ["string author", { author: "r3dlex" }, "plugin.json author must be an object"],
  [
    "unknown author field",
    { author: { name: "r3dlex", role: "owner" } },
    'plugin.json author has unsupported field "role"',
  ],
  ["blank author name", { author: { name: "" } }, "plugin.json author.name must be a non-empty string"],
  [
    "blank author email",
    { author: { name: "r3dlex", email: "" } },
    "plugin.json author.email must be a non-empty string",
  ],
  [
    "non-string author url",
    { author: { name: "r3dlex", url: 42 } },
    "plugin.json author.url must be a valid https URL",
  ],
  [
    "path space author url",
    { author: { name: "r3dlex", url: "https://example.com/a b" } },
    "plugin.json author.url must be a valid https URL",
  ],
  [
    "backslash author url",
    { author: { name: "r3dlex", url: "https://\\example.com" } },
    "plugin.json author.url must be a valid https URL",
  ],
  [
    "http repository",
    { repository: "http://github.com/r3dlex/superman" },
    "plugin.json repository must be a valid https URL",
  ],
  ["empty homepage", { homepage: "" }, "plugin.json homepage must be a valid https URL"],
  ["bare https homepage", { homepage: "https://" }, "plugin.json homepage must be a valid https URL"],
  ["hostless https homepage", { homepage: "https:///no-host" }, "plugin.json homepage must be a valid https URL"],
  [
    "nul control-char homepage",
    { homepage: "https://example.com/\x00" },
    "plugin.json homepage must be a valid https URL",
  ],
  ["non-MIT license", { license: "Apache-2.0" }, 'plugin.json license must be "MIT"'],
  [
    "non-array keywords",
    { keywords: "superman" },
    "plugin.json keywords must be a non-empty array of non-empty strings",
  ],
  ["empty keywords", { keywords: [] }, "plugin.json keywords must be a non-empty array of non-empty strings"],
  [
    "blank keyword item",
    { keywords: ["ok", ""] },
    "plugin.json keywords must be a non-empty array of non-empty strings",
  ],
  ["blank displayName", { displayName: "" }, "plugin.json displayName must be a non-empty string"],
  [
    "http privacyPolicyUrl",
    { privacyPolicyUrl: "http://example.com" },
    "plugin.json privacyPolicyUrl must be a valid https URL",
  ],
  [
    "http termsOfServiceUrl",
    { termsOfServiceUrl: "http://example.com" },
    "plugin.json termsOfServiceUrl must be a valid https URL",
  ],
  ["array extensions", { extensions: [] }, "plugin.json extensions must be an object"],
  [
    "non-object extension namespace",
    { extensions: { "com.openai": "bad" } },
    "plugin.json extensions.com.openai must be an object",
  ],
])("validateRootPluginManifest rejects %s", (_label, patch, expected) => {
  const input =
    patch === null || Array.isArray(patch)
      ? patch
      : { ...renderRootPluginManifest({ version: "0.1.0" }), ...(patch as object) };
  expect(validateRootPluginManifest(input)).toContain(expected);
});

test("readCanonicalReleaseVersion fails closed on missing, non-directory, symlinked, or malformed plugin.json", () => {
  const missingRoot = join(makeTempDir("superman-rv-noroot-"), "absent");
  expect(readCanonicalReleaseVersion(missingRoot).ok).toBe(false);

  const fileAsRoot = join(makeTempDir("superman-rv-fileroot-"), "not-a-dir");
  writeFileSync(fileAsRoot, "x");
  const fileRootRes = readCanonicalReleaseVersion(fileAsRoot);
  expect(fileRootRes.ok).toBe(false);
  if (!fileRootRes.ok) expect(fileRootRes.issues[0]).toContain("not a directory");

  const missing = readCanonicalReleaseVersion(makeTempDir("superman-rv-missing-"));
  expect(missing.ok).toBe(false);
  if (!missing.ok) expect(missing.issues[0]).toBe("plugin.json is missing");

  const symDir = makeTempDir("superman-rv-sym-");
  const target = join(symDir, "target.json");
  writeJson(target, renderRootPluginManifest({ version: "0.1.0" }));
  symlinkSync(target, join(symDir, "plugin.json"));
  const sym = readCanonicalReleaseVersion(symDir);
  expect(sym.ok).toBe(false);
  if (!sym.ok) expect(sym.issues[0]).toContain("symlink");

  const dirAsFile = makeTempDir("superman-rv-dir-");
  mkdirSync(join(dirAsFile, "plugin.json"));
  expect(readCanonicalReleaseVersion(dirAsFile).ok).toBe(false);

  const badJsonDir = makeTempDir("superman-rv-badjson-");
  writeFileSync(join(badJsonDir, "plugin.json"), "{bad");
  const badJson = readCanonicalReleaseVersion(badJsonDir);
  expect(badJson.ok).toBe(false);
  if (!badJson.ok) expect(badJson.issues[0]).toBe("plugin.json is invalid JSON");

  const nonObjDir = makeTempDir("superman-rv-nonobj-");
  writeFileSync(join(nonObjDir, "plugin.json"), "[]");
  const nonObj = readCanonicalReleaseVersion(nonObjDir);
  expect(nonObj.ok).toBe(false);
  if (!nonObj.ok) expect(nonObj.issues[0]).toBe("plugin.json must be a JSON object");

  const badSchemaDir = makeTempDir("superman-rv-badschema-");
  writeJson(join(badSchemaDir, "plugin.json"), { name: "other" });
  expect(readCanonicalReleaseVersion(badSchemaDir).ok).toBe(false);
});

test("validateRepoReleaseVersions passes on checked-in repo and refuses missing required derived files", async () => {
  const checkedIn = validateRepoReleaseVersions(REPO_ROOT);
  expect(checkedIn.ok, checkedIn.issues.join("\n")).toBe(true);
  expect(checkedIn.canonicalVersion).toBe(RELEASE_VERSION);
  expect(checkedIn.checked).toEqual([
    "plugin.json",
    "package.json",
    ".claude-plugin/plugin.json",
    ".codex-plugin/plugin.json",
    "superman.lock.json",
    "src/version.ts",
  ]);

  for (const relPath of [
    "package.json",
    ".claude-plugin/plugin.json",
    ".codex-plugin/plugin.json",
    "superman.lock.json",
    "src/version.ts",
  ]) {
    const dir = initCleanRepoFixture("0.1.0");
    rmSync(join(dir, ...relPath.split("/")));
    git(dir, "add", "-A");
    git(dir, "commit", "-q", "-m", `drop ${relPath}`);
    const checkRes = validateRepoReleaseVersions(dir);
    expect(checkRes.ok, relPath).toBe(false);
    expect(checkRes.issues, relPath).toContain(`${relPath} is missing`);
    const syncRes = await syncRepoReleaseVersions({ repoRoot: dir, host: nodeHost() });
    expect(syncRes.ok, relPath).toBe(false);
    expect(syncRes.issues, relPath).toContain(`${relPath} is missing`);
  }

  const badCanonical = initCleanRepoFixture("0.1.0");
  writeJson(join(badCanonical, "plugin.json"), { name: "other" });
  const badCanonicalRes = validateRepoReleaseVersions(badCanonical);
  expect(badCanonicalRes.ok).toBe(false);
  expect(Object.hasOwn(badCanonicalRes, "canonicalVersion")).toBe(false);
  expect(badCanonicalRes.issues).toContain('plugin.json name must be "superman"');
}, 300_000);

test("validateRepoReleaseVersions omits canonicalVersion when plugin.json is absent and rejects derived-file JSON defects", () => {
  const noPlugin = initCleanRepoFixture("0.1.0");
  rmSync(join(noPlugin, "plugin.json"));
  const noPluginRes = validateRepoReleaseVersions(noPlugin);
  expect(noPluginRes.ok).toBe(false);
  expect(Object.hasOwn(noPluginRes, "canonicalVersion")).toBe(false);
  expect(noPluginRes.issues).toEqual(["plugin.json is missing"]);

  const fileRoot = join(makeTempDir("superman-rv-vroot-"), "not-a-dir");
  writeFileSync(fileRoot, "x");
  expect(validateRepoReleaseVersions(fileRoot).issues.some((i: string) => i.includes("not a directory"))).toBe(true);

  const badOptJson = initCleanRepoFixture("0.1.0");
  writeFileSync(join(badOptJson, ".claude-plugin", "plugin.json"), "{bad");
  expect(validateRepoReleaseVersions(badOptJson).issues).toContain(".claude-plugin/plugin.json is invalid JSON");

  writeFileSync(join(badOptJson, ".claude-plugin", "plugin.json"), "[]");
  expect(validateRepoReleaseVersions(badOptJson).issues).toContain(".claude-plugin/plugin.json must be a JSON object");

  const arrayPackage = initCleanRepoFixture("0.1.0");
  writeFileSync(join(arrayPackage, "package.json"), "[]\n");
  expect(validateRepoReleaseVersions(arrayPackage).issues).toContain("package.json must be a JSON object");
});

test("validateRepoReleaseVersions rejects package, manifest, lock, symlink, ENOTDIR, and src/version.ts defects", () => {
  const fixture = initCleanRepoFixture("0.1.0");
  writeJson(join(fixture, "package.json"), { name: "superman-ai", version: ["0.1.0"] });
  expect(validateRepoReleaseVersions(fixture).issues).toContain("package.json version must be a valid SemVer string");

  writeJson(join(fixture, "package.json"), { name: "superman-ai", version: "0.2.0" });
  expect(validateRepoReleaseVersions(fixture).issues).toContain(
    'package.json version "0.2.0" disagrees with plugin.json "0.1.0"',
  );

  const badClaude = initCleanRepoFixture("0.1.0");
  writeJson(join(badClaude, ".claude-plugin", "plugin.json"), {
    name: "superman",
    version: "0.1.0",
    description: "x",
    license: "MIT",
    hooks: {},
  });
  expect(validateRepoReleaseVersions(badClaude).issues).toContain(
    ".claude-plugin/plugin.json must not declare hooks in v0",
  );

  const badCodex = initCleanRepoFixture("0.1.0");
  writeJson(join(badCodex, ".codex-plugin", "plugin.json"), {
    name: "superman",
    version: "0.1.0",
    description: "x",
    skills: "./bad/",
  });
  expect(validateRepoReleaseVersions(badCodex).issues).toContain(
    '.codex-plugin/plugin.json skills must point to "./skills/" or "./skills"',
  );

  const badLock = initCleanRepoFixture("0.1.0");
  writeJson(join(badLock, "superman.lock.json"), { version: 1, tools: {} });
  expect(validateRepoReleaseVersions(badLock).issues).toContain("superman.lock.json overlay must be an object");

  writeJson(join(badLock, "superman.lock.json"), { version: 1, overlay: { version: "v0.1.0" } });
  expect(validateRepoReleaseVersions(badLock).issues).toContain(
    "superman.lock.json overlay.version must be a valid SemVer string",
  );

  writeJson(join(badLock, "superman.lock.json"), { version: 1, overlay: { version: "0.9.0" } });
  expect(validateRepoReleaseVersions(badLock).issues).toContain(
    'superman.lock.json overlay.version "0.9.0" disagrees with plugin.json "0.1.0"',
  );
}, 300_000);

test("validateRepoReleaseVersions rejects parent symlinks, ENOTDIR parents, and invalid src/version.ts forms", () => {
  const parentSym = initCleanRepoFixture("0.1.0");
  const outside = makeTempDir("superman-rv-outside-");
  writeJson(join(outside, "plugin.json"), { name: "superman", version: "0.1.0", description: "x", license: "MIT" });
  rmSync(join(parentSym, ".claude-plugin"), { recursive: true, force: true });
  symlinkSync(outside, join(parentSym, ".claude-plugin"));
  expect(validateRepoReleaseVersions(parentSym).issues.some((i: string) => i.includes("symlink"))).toBe(true);

  const parentFile = initCleanRepoFixture("0.1.0");
  rmSync(join(parentFile, ".claude-plugin"), { recursive: true, force: true });
  writeFileSync(join(parentFile, ".claude-plugin"), "not-a-dir");
  expect(validateRepoReleaseVersions(parentFile).issues).toContain(".claude-plugin is not a directory");

  const constCases: [string, string, string][] = [
    [
      "drifted",
      'export const RELEASE_VERSION = "0.9.9";\n',
      'src/version.ts RELEASE_VERSION "0.9.9" disagrees with plugin.json "0.1.0"',
    ],
    [
      "invalid semver",
      'export const RELEASE_VERSION = "v0.1.0";\n',
      'src/version.ts RELEASE_VERSION "v0.1.0" is not valid SemVer',
    ],
    [
      "duplicate export",
      'export const RELEASE_VERSION = "0.1.0";\nexport const RELEASE_VERSION = "0.1.0";\n',
      "src/version.ts must declare exactly one RELEASE_VERSION export",
    ],
    [
      "leading spaces",
      '  export const RELEASE_VERSION = "0.1.0";\n',
      "src/version.ts must declare exactly one RELEASE_VERSION export",
    ],
    [
      "trailing text",
      'export const RELEASE_VERSION = "0.1.0"; // trailing\n',
      "src/version.ts must declare exactly one RELEASE_VERSION export",
    ],
  ];
  for (const [label, source, expected] of constCases) {
    const dir = initCleanRepoFixture("0.1.0");
    writeFileSync(join(dir, "src", "version.ts"), source);
    expect(validateRepoReleaseVersions(dir).issues, label).toContain(expected);
  }
}, 300_000);

test("syncRepoReleaseVersions refuses missing/non-dir/non-git/dirty/non-root worktrees and invalid targets", async () => {
  const missingRoot = join(makeTempDir("superman-rv-sync-miss-"), "absent");
  expect((await syncRepoReleaseVersions({ repoRoot: missingRoot, host: responderHost([]).host })).issues[0]).toContain(
    "missing",
  );

  const fileRoot = join(makeTempDir("superman-rv-sync-file-"), "not-a-dir");
  writeFileSync(fileRoot, "x");
  expect((await syncRepoReleaseVersions({ repoRoot: fileRoot, host: responderHost([]).host })).issues[0]).toContain(
    "not a directory",
  );

  const dirty = initCleanRepoFixture("0.1.0");
  writeFileSync(join(dirty, "untracked.txt"), "dirty\n");
  const dirtyRes = await syncRepoReleaseVersions({
    repoRoot: dirty,
    host: nodeHost(),
    env: { ...cleanAffectedEnv(), GIT_DIR: "/nonexistent/git", GIT_CONFIG_COUNT: "1" },
  });
  expect(dirtyRes.ok).toBe(false);
  expect(dirtyRes.issues).toEqual(["refusing version sync on dirty git worktree"]);

  const nonGit = await syncRepoReleaseVersions({ repoRoot: makeTempDir("superman-rv-nogit-"), host: nodeHost() });
  expect(nonGit.ok).toBe(false);
  expect(nonGit.issues).toEqual(["refusing version sync: unable to inspect git worktree status"]);

  const clean = initCleanRepoFixture("0.1.0");
  const subRes = await syncRepoReleaseVersions({ repoRoot: join(clean, "src"), host: nodeHost() });
  expect(subRes.ok).toBe(false);
  expect(subRes.issues).toEqual(["refusing version sync: target directory is not the git repository root"]);

  const emptyTopHost = responderHost([[(call) => call.program === "git", { stdout: "\n" }]]).host;
  expect((await syncRepoReleaseVersions({ repoRoot: clean, host: emptyTopHost })).issues).toEqual([
    "refusing version sync: target directory is not the git repository root",
  ]);

  const statusErrHost = responderHost([
    [(call) => call.program === "git" && call.args[0] === "rev-parse", { stdout: `${clean}\n` }],
    [(call) => call.program === "git" && call.args[0] === "status", { throwNotFound: true }],
  ]).host;
  expect((await syncRepoReleaseVersions({ repoRoot: clean, host: statusErrHost })).issues).toEqual([
    "refusing version sync: unable to inspect git worktree status",
  ]);

  const badTarget = await syncRepoReleaseVersions({ repoRoot: clean, targetVersion: "v0.2.0", host: nodeHost() });
  expect(badTarget.ok).toBe(false);
  expect(badTarget.issues).toEqual(['invalid target SemVer version: "v0.2.0"']);

  const explicitEnvCapture = responderHost([
    [(call) => call.program === "git" && call.args[0] === "rev-parse", { stdout: `${clean}\n` }],
    [(call) => call.program === "git" && call.args[0] === "status", { stdout: "" }],
  ]);
  expect(
    (
      await syncRepoReleaseVersions({
        repoRoot: clean,
        host: explicitEnvCapture.host,
        env: {
          KEEP_ME: "yes",
          GIT_DIR: "/x",
          GIT_WORK_TREE: "/x",
          GIT_INDEX_FILE: "/x",
          GIT_COMMON_DIR: "/x",
          GIT_OBJECT_DIRECTORY: "/x",
          GIT_ALTERNATE_OBJECT_DIRECTORIES: "/x",
          GIT_PREFIX: "sub/",
          GIT_CONFIG_PARAMETERS: "'a=b'",
          GIT_CONFIG_COUNT: "1",
        },
      })
    ).ok,
  ).toBe(true);
  const explicitCallEnv = explicitEnvCapture.calls[0]?.env ?? {};
  expect(explicitCallEnv.KEEP_ME).toBe("yes");
  expect(explicitCallEnv.GIT_CONFIG_GLOBAL).toBe("/dev/null");
  expect(explicitCallEnv.GIT_CONFIG_SYSTEM).toBe("/dev/null");
  expect(explicitCallEnv.GIT_CONFIG_NOSYSTEM).toBe("1");
  for (const key of [
    "GIT_DIR",
    "GIT_WORK_TREE",
    "GIT_INDEX_FILE",
    "GIT_COMMON_DIR",
    "GIT_OBJECT_DIRECTORY",
    "GIT_ALTERNATE_OBJECT_DIRECTORIES",
    "GIT_PREFIX",
    "GIT_CONFIG_PARAMETERS",
    "GIT_CONFIG_COUNT",
  ]) {
    expect(Object.hasOwn(explicitCallEnv, key), key).toBe(false);
  }

  const defaultEnvCapture = responderHost([
    [(call) => call.program === "git" && call.args[0] === "rev-parse", { stdout: `${clean}\n` }],
    [(call) => call.program === "git" && call.args[0] === "status", { stdout: "" }],
  ]);
  expect((await syncRepoReleaseVersions({ repoRoot: clean, host: defaultEnvCapture.host })).ok).toBe(true);
  expect(defaultEnvCapture.calls[0]?.env?.PATH).toBe(process.env.PATH);
  expect(defaultEnvCapture.calls[0]?.env?.GIT_CONFIG_NOSYSTEM).toBe("1");
}, 300_000);

test("syncRepoReleaseVersions refuses malformed manifests and divergent repositories without writing", async () => {
  const malformedManifest = initCleanRepoFixture("0.1.0");
  writeJson(join(malformedManifest, ".claude-plugin", "plugin.json"), {
    name: "wrong",
    version: "0.1.0",
    description: "x",
    license: "MIT",
  });
  git(malformedManifest, "add", ".");
  git(malformedManifest, "commit", "-q", "-m", "malformed claude manifest");
  const pkgBefore = readFileSync(join(malformedManifest, "package.json"), "utf8");
  const malformedRes = await syncRepoReleaseVersions({ repoRoot: malformedManifest, host: nodeHost() });
  expect(malformedRes.ok).toBe(false);
  expect(malformedRes.changed).toEqual([]);
  expect(malformedRes.issues).toContain('.claude-plugin/plugin.json name must be "superman"');
  expect(readFileSync(join(malformedManifest, "package.json"), "utf8")).toBe(pkgBefore);

  const divergentSync = initCleanRepoFixture("0.1.0");
  writeBiomeRootManifest(join(divergentSync, "plugin.json"), "0.2.0");
  writeJson(join(divergentSync, "package.json"), { name: "superman-ai", version: "0.1.5", private: true });
  git(divergentSync, "add", ".");
  git(divergentSync, "commit", "-q", "-m", "divergent derived");
  const divSyncRes = await syncRepoReleaseVersions({ repoRoot: divergentSync, host: nodeHost() });
  expect(divSyncRes.ok).toBe(false);
  expect(divSyncRes.issues).toEqual(["refusing version sync: derived files have divergent versions"]);

  const divergentTargetA = initCleanRepoFixture("0.1.0");
  writeBiomeRootManifest(join(divergentTargetA, "plugin.json"), "0.2.0");
  git(divergentTargetA, "add", ".");
  git(divergentTargetA, "commit", "-q", "-m", "advance canonical only");
  expect(
    (await syncRepoReleaseVersions({ repoRoot: divergentTargetA, targetVersion: "0.3.0", host: nodeHost() })).issues,
  ).toEqual(["refusing version update: repository derived versions diverge from plugin.json"]);

  const divergentTargetB = initCleanRepoFixture("0.1.0");
  writeBiomeRootManifest(join(divergentTargetB, "plugin.json"), "0.2.0");
  writeJson(join(divergentTargetB, "package.json"), { name: "superman-ai", version: "0.2.0", private: true });
  git(divergentTargetB, "add", ".");
  git(divergentTargetB, "commit", "-q", "-m", "partial derived match");
  expect(
    (await syncRepoReleaseVersions({ repoRoot: divergentTargetB, targetVersion: "0.3.0", host: nodeHost() })).issues,
  ).toEqual(["refusing version update: repository derived versions diverge from plugin.json"]);
}, 300_000);

test("syncRepoReleaseVersions preserves matching bytes, updates safely with nested versions, and handles compact/CRLF files", async () => {
  const clean = initCleanRepoFixture("0.1.0");
  const rootBefore = readFileSync(join(clean, "plugin.json"));
  const claudeBefore = readFileSync(join(clean, ".claude-plugin", "plugin.json"));
  const lockBefore = readFileSync(join(clean, "superman.lock.json"));

  const noop = await syncRepoReleaseVersions({ repoRoot: clean, host: nodeHost() });
  expect(noop.ok, noop.issues.join("\n")).toBe(true);
  expect(noop.changed).toEqual([]);
  expect(readFileSync(join(clean, "plugin.json")).equals(rootBefore)).toBe(true);
  expect(readFileSync(join(clean, ".claude-plugin", "plugin.json")).equals(claudeBefore)).toBe(true);
  expect(readFileSync(join(clean, "superman.lock.json")).equals(lockBefore)).toBe(true);

  const sameTarget = await syncRepoReleaseVersions({ repoRoot: clean, targetVersion: "0.1.0", host: nodeHost() });
  expect(sameTarget.ok, sameTarget.issues.join("\n")).toBe(true);
  expect(sameTarget.changed).toEqual([]);

  const bumped = await syncRepoReleaseVersions({ repoRoot: clean, targetVersion: "1.0.0", host: nodeHost() });
  expect(bumped.ok, bumped.issues.join("\n")).toBe(true);
  expect(bumped.version).toBe("1.0.0");
  expect(bumped.changed.sort()).toEqual([
    ".claude-plugin/plugin.json",
    ".codex-plugin/plugin.json",
    "package.json",
    "plugin.json",
    "src/version.ts",
    "superman.lock.json",
  ]);
  expect(readFileSync(join(clean, "plugin.json"), "utf8")).toContain(
    '"keywords": ["ai-agents","code-review","guardrails","claude-code-plugin","codex-plugin","opencode","archgate"]',
  );
  expect(validateRepoReleaseVersions(clean).ok).toBe(true);

  const nestedTrap = initCleanRepoFixture("0.1.0");
  const trapManifest = {
    ...renderRootPluginManifest({ version: "0.1.0" }),
    extensions: { "com.example": { version: "0.1.0" } },
  };
  writeFileSync(
    join(nestedTrap, "plugin.json"),
    `${JSON.stringify(trapManifest, null, 2).replace('"version": "0.1.0"', '"version":"0.1.0"')}\n`,
  );
  git(nestedTrap, "add", ".");
  git(nestedTrap, "commit", "-q", "-m", "compact root with spaced nested version");
  const trapRes = await syncRepoReleaseVersions({ repoRoot: nestedTrap, targetVersion: "0.2.0", host: nodeHost() });
  expect(trapRes.ok, trapRes.issues.join("\n")).toBe(true);
  const parsedTrap = readJsonFile<{ version: string; extensions: { "com.example": { version: string } } }>(
    join(nestedTrap, "plugin.json"),
  );
  expect(parsedTrap.version).toBe("0.2.0");
  expect(parsedTrap.extensions["com.example"].version).toBe("0.1.0");

  const dupToken = initCleanRepoFixture("0.1.0");
  writeJson(join(dupToken, "plugin.json"), trapManifest);
  git(dupToken, "add", ".");
  git(dupToken, "commit", "-q", "-m", "duplicate version token");
  const dupRes = await syncRepoReleaseVersions({ repoRoot: dupToken, targetVersion: "0.2.0", host: nodeHost() });
  expect(dupRes.ok, dupRes.issues.join("\n")).toBe(true);
  const parsedDup = readJsonFile<{ version: string; extensions: { "com.example": { version: string } } }>(
    join(dupToken, "plugin.json"),
  );
  expect(parsedDup.version).toBe("0.2.0");
  expect(parsedDup.extensions["com.example"].version).toBe("0.1.0");

  const compactDir = initCleanRepoFixture("0.1.0");
  writeBiomeRootManifest(join(compactDir, "plugin.json"), "0.2.0");
  writeFileSync(join(compactDir, "package.json"), '{"name":"superman-ai","version":"0.1.0"}\n');
  writeFileSync(join(compactDir, "superman.lock.json"), '{"version":1,"overlay":{"version":"0.1.0"}}\n');
  writeFileSync(join(compactDir, "src", "version.ts"), 'export const RELEASE_VERSION = "0.1.0";\r\n');
  git(compactDir, "add", ".");
  git(compactDir, "commit", "-q", "-m", "compact and crlf");
  const synced = await syncRepoReleaseVersions({ repoRoot: compactDir, host: nodeHost() });
  expect(synced.ok, synced.issues.join("\n")).toBe(true);
  expect(readFileSync(join(compactDir, "src", "version.ts"), "utf8")).toBe(
    'export const RELEASE_VERSION = "0.2.0";\r\n',
  );
  expect(validateRepoReleaseVersions(compactDir).ok).toBe(true);
}, 300_000);

test("validateSourceTreeReleaseVersion and release assembly reject missing, mismatched, symlinked, or drifted checked-in manifests", () => {
  expect(validateSourceTreeReleaseVersion(REPO_ROOT, RELEASE_VERSION, "r3dlex/superman", "r3dlex").ok).toBe(true);

  const policy = loadReleasePolicy(REPO_ROOT);
  const missingRoot = makeTempDir("superman-no-plugin-");
  expect(() =>
    assembleSourceBundle({ policy, version: "0.1.0", sourceRoot: missingRoot, overlaySkills: ["ship"] }),
  ).toThrow("plugin.json is missing");

  expect(() =>
    assembleSourceBundle({
      policy,
      version: MISMATCHED_RELEASE_VERSION,
      sourceRoot: REPO_ROOT,
      overlaySkills: ["ship"],
    }),
  ).toThrow(
    `release version "${MISMATCHED_RELEASE_VERSION}" disagrees with canonical plugin.json version "${RELEASE_VERSION}"`,
  );

  const binPath = join(makeTempDir("superman-bin-rv-"), "superman");
  writeFileSync(binPath, Buffer.from("fake-bin"), { mode: 0o755 });
  expect(() =>
    assemblePlatformBundle({
      policy,
      version: MISMATCHED_RELEASE_VERSION,
      platform: "linux-x64",
      sourceRoot: REPO_ROOT,
      binaryPath: binPath,
      overlaySkills: ["ship"],
      expectedEmbeddedSchemaDigests: embeddedSchemaDigests(),
    }),
  ).toThrow(
    `release version "${MISMATCHED_RELEASE_VERSION}" disagrees with canonical plugin.json version "${RELEASE_VERSION}"`,
  );

  const driftedTree = makeFixtureSourceTree("0.1.0");
  mkdirSync(join(driftedTree, ".claude-plugin"), { recursive: true });
  mkdirSync(join(driftedTree, ".codex-plugin"), { recursive: true });
  writeJson(join(driftedTree, ".claude-plugin", "plugin.json"), { name: "superman", version: "0.9.0" });
  writeJson(join(driftedTree, ".codex-plugin", "plugin.json"), { name: "superman", version: "0.8.0" });
  writeFileSync(join(driftedTree, "src", "version.ts"), 'export const RELEASE_VERSION = "0.7.0";\n');
  const driftedCheck = validateSourceTreeReleaseVersion(driftedTree, "0.1.0", "r3dlex/superman", "r3dlex");
  expect(driftedCheck.ok).toBe(false);
  expect(driftedCheck.issues).toContain(
    '.claude-plugin/plugin.json does not match rendered manifest for version "0.1.0"',
  );
  expect(driftedCheck.issues).toContain(
    '.codex-plugin/plugin.json does not match rendered manifest for version "0.1.0"',
  );
  expect(driftedCheck.issues).toContain('src/version.ts RELEASE_VERSION "0.7.0" disagrees with plugin.json "0.1.0"');

  writeFileSync(join(driftedTree, "src", "version.ts"), "export const NOPE = 1;\n");
  expect(validateSourceTreeReleaseVersion(driftedTree, "0.1.0", "r3dlex/superman", "r3dlex").issues).toContain(
    "src/version.ts must declare exactly one RELEASE_VERSION export",
  );

  rmSync(join(driftedTree, ".claude-plugin"), { recursive: true, force: true });
  symlinkSync(makeTempDir("superman-sym-out-"), join(driftedTree, ".claude-plugin"));
  rmSync(join(driftedTree, "src", "version.ts"));
  symlinkSync(join(driftedTree, "README.md"), join(driftedTree, "src", "version.ts"));
  const symCheck = validateSourceTreeReleaseVersion(driftedTree, "0.1.0", "r3dlex/superman", "r3dlex");
  expect(symCheck.issues.filter((i: string) => i.includes("symlink")).length).toBe(2);
});

test("release bundle verification validates allowlisted root plugin.json schema, non-object JSON, missing manifests, and lockstep", () => {
  const policyWithRoot = structuredClone(loadReleasePolicy(REPO_ROOT));
  policyWithRoot.manifest.allowlist.sourceArchive.exact.push("plugin.json");
  policyWithRoot.manifest.allowlist.sourceArchive.required.push("plugin.json");
  const bundle = assembleSourceBundle({
    policy: policyWithRoot,
    version: RELEASE_VERSION,
    sourceRoot: REPO_ROOT,
    overlaySkills: ["ship", "adr-rule"],
  });
  expect(Object.hasOwn(bundle.fileDigests, "plugin.json")).toBe(true);
  const extractDir = makeTempDir("superman-extract-rv-");
  const opts = { policy: policyWithRoot, kind: "source" as const, overlaySkills: ["ship", "adr-rule"] };
  expect(extractVerifiedTarGz(bundle.tarGz, extractDir, opts).ok).toBe(true);

  const driftedClaudeVersion = LIVE_RELEASE_VERSION === "0.9.0" ? "0.9.1" : "0.9.0";
  writeJson(join(extractDir, ".claude-plugin", "plugin.json"), {
    ...readJsonFile<Record<string, unknown>>(join(extractDir, ".claude-plugin", "plugin.json")),
    version: driftedClaudeVersion,
  });
  expect(verifyExtractedBundleTree(extractDir, opts).issues).toContain(
    `.claude-plugin/plugin.json version "${driftedClaudeVersion}" disagrees with plugin.json version "${RELEASE_VERSION}"`,
  );

  rmSync(join(extractDir, ".claude-plugin", "plugin.json"));
  expect(verifyExtractedBundleTree(extractDir, opts).issues).toContain(
    "release bundle is missing required file: .claude-plugin/plugin.json",
  );

  const driftedCodexVersion = LIVE_RELEASE_VERSION === "0.8.0" ? "0.8.1" : "0.8.0";
  cpSync(join(REPO_ROOT, ".claude-plugin", "plugin.json"), join(extractDir, ".claude-plugin", "plugin.json"));
  writeJson(join(extractDir, ".codex-plugin", "plugin.json"), {
    ...readJsonFile<Record<string, unknown>>(join(extractDir, ".codex-plugin", "plugin.json")),
    version: driftedCodexVersion,
  });
  expect(verifyExtractedBundleTree(extractDir, opts).issues).toContain(
    `.codex-plugin/plugin.json version "${driftedCodexVersion}" disagrees with plugin.json version "${RELEASE_VERSION}"`,
  );

  rmSync(join(extractDir, ".codex-plugin", "plugin.json"));
  expect(verifyExtractedBundleTree(extractDir, opts).issues).toContain(
    "release bundle is missing required file: .codex-plugin/plugin.json",
  );

  cpSync(join(REPO_ROOT, ".codex-plugin", "plugin.json"), join(extractDir, ".codex-plugin", "plugin.json"));
  writeFileSync(join(extractDir, "plugin.json"), "null\n");
  expect(verifyExtractedBundleTree(extractDir, opts).issues).toContain("plugin.json must be a JSON object");

  writeFileSync(join(extractDir, "plugin.json"), "{bad");
  expect(verifyExtractedBundleTree(extractDir, opts).issues).toContain("plugin.json is invalid JSON");

  writeJson(join(extractDir, "plugin.json"), { name: "other" });
  const schemaInvalid = verifyExtractedBundleTree(extractDir, opts);
  expect(schemaInvalid.ok).toBe(false);
  expect(schemaInvalid.issues).toContain('plugin.json name must be "superman"');
  expect(schemaInvalid.issues.some((issue: string) => issue.includes("disagrees"))).toBe(false);
});

test("release bundle verification rejects a lockstep root manifest that disagrees with the release version", () => {
  const policy = structuredClone(loadReleasePolicy(REPO_ROOT));
  policy.manifest.allowlist.sourceArchive.exact.push("plugin.json");
  policy.manifest.allowlist.sourceArchive.required.push("plugin.json");
  const opts = { policy, kind: "source" as const, overlaySkills: ["ship", "adr-rule"] };
  const bundle = assembleSourceBundle({
    policy,
    version: RELEASE_VERSION,
    sourceRoot: REPO_ROOT,
    overlaySkills: ["ship", "adr-rule"],
  });
  const extractDir = makeTempDir("superman-extract-rv-version-");
  expect(extractVerifiedTarGz(bundle.tarGz, extractDir, opts).ok).toBe(true);
  writeJson(join(extractDir, "plugin.json"), renderRootPluginManifest({ version: MISMATCHED_RELEASE_VERSION }));
  writeJson(join(extractDir, ".claude-plugin", "plugin.json"), {
    name: "superman",
    version: MISMATCHED_RELEASE_VERSION,
    description: "superman",
    license: "MIT",
  });
  writeJson(join(extractDir, ".codex-plugin", "plugin.json"), {
    name: "superman",
    version: MISMATCHED_RELEASE_VERSION,
    description: "superman",
    skills: "./skills/",
  });
  const verified = verifyExtractedBundleTree(extractDir, opts);
  expect(verified.ok).toBe(false);
  expect(verified.issues).toContain(
    `plugin.json version "${MISMATCHED_RELEASE_VERSION}" disagrees with release version "${RELEASE_VERSION}"`,
  );
});

test("fixture release archive verifies extracted tree lockstep and rejects invalid or missing root manifests", () => {
  const archive = buildFixtureReleaseArchive({ version: RELEASE_VERSION, overlaySkills: ["ship", "adr-rule"] });
  expect(archive.entries["plugin.json"]).toBeDefined();
  const rootManifest = JSON.parse(archive.entries["plugin.json"]?.toString("utf8") ?? "{}") as Record<string, unknown>;
  expect(validateRootPluginManifest(rootManifest)).toEqual([]);
  expect(rootManifest.version).toBe(RELEASE_VERSION);

  const extracted = extractReleaseArchive(archive, makeTempDir("superman-rel-tree-rv-"));
  expect(verifyExtractedReleaseTree(extracted, { overlaySkills: ["ship", "adr-rule"] }).ok).toBe(true);

  writeJson(join(extracted, "plugin.json"), renderRootPluginManifest({ version: MISMATCHED_RELEASE_VERSION }));
  const drifted = verifyExtractedReleaseTree(extracted, { overlaySkills: ["ship", "adr-rule"] });
  expect(drifted.ok).toBe(false);
  expect(drifted.issues).toContain(
    `.claude-plugin/plugin.json version "${RELEASE_VERSION}" disagrees with plugin.json version "${MISMATCHED_RELEASE_VERSION}"`,
  );
  expect(drifted.issues).toContain(
    `.codex-plugin/plugin.json version "${RELEASE_VERSION}" disagrees with plugin.json version "${MISMATCHED_RELEASE_VERSION}"`,
  );

  writeJson(join(extracted, "plugin.json"), { name: "bad", version: "9.9.9" });
  const invalidRootTree = verifyExtractedReleaseTree(extracted, { overlaySkills: ["ship", "adr-rule"] });
  expect(invalidRootTree.issues).toContain('plugin.json name must be "superman"');
  expect(invalidRootTree.issues.some((i: string) => i.includes("disagrees"))).toBe(false);

  writeJson(join(extracted, "plugin.json"), renderRootPluginManifest({ version: RELEASE_VERSION }));
  writeJson(join(extracted, ".claude-plugin", "plugin.json"), { name: "bad", version: "9.9.9" });
  const invalidClaudeTree = verifyExtractedReleaseTree(extracted, { overlaySkills: ["ship", "adr-rule"] });
  expect(invalidClaudeTree.issues).toContain('.claude-plugin/plugin.json name must be "superman"');
  expect(invalidClaudeTree.issues.some((i: string) => i.includes("disagrees"))).toBe(false);

  rmSync(join(extracted, "plugin.json"));
  expect(verifyExtractedReleaseTree(extracted, { overlaySkills: ["ship", "adr-rule"] }).issues).toContain(
    "release tree is missing required file: plugin.json",
  );
});

test("fixture release archive refuses missing sourceRoot plugin.json and tampered archive envelopes/manifests", () => {
  const missingPluginSrc = makeFixtureSourceTree("0.1.0");
  rmSync(join(missingPluginSrc, "plugin.json"));
  expect(() =>
    buildFixtureReleaseArchive({ sourceRoot: missingPluginSrc, version: "0.1.0", overlaySkills: ["ship"] }),
  ).toThrow("plugin.json is missing");

  expect(() =>
    buildFixtureReleaseArchive({ sourceRoot: REPO_ROOT, version: MISMATCHED_RELEASE_VERSION, overlaySkills: ["ship"] }),
  ).toThrow(
    `release version "${MISMATCHED_RELEASE_VERSION}" disagrees with canonical plugin.json version "${RELEASE_VERSION}"`,
  );

  const archive = buildFixtureReleaseArchive({ version: RELEASE_VERSION, overlaySkills: ["ship", "adr-rule"] });
  const encodeTampered = (version: string, mutate: (rel: string, buf: Buffer) => Buffer): Buffer => {
    const filesObj: Record<string, string> = {};
    const sumsObj: Record<string, string> = {};
    for (const [k, v] of Object.entries(archive.entries)) {
      const buf = mutate(k, v);
      filesObj[k] = buf.toString("base64");
      sumsObj[k] = sha256Bytes(buf);
    }
    return gzipSync(
      Buffer.from(
        JSON.stringify({
          format: RELEASE_ARCHIVE_FORMAT,
          version,
          overlaySkills: ["ship", "adr-rule"],
          files: filesObj,
          sha256sums: sumsObj,
        }),
      ),
    );
  };

  expect(() => decodeReleaseArchive(encodeTampered(MISMATCHED_RELEASE_VERSION, (_k, v) => v))).toThrow(
    `plugin.json version "${RELEASE_VERSION}" disagrees with archive version "${MISMATCHED_RELEASE_VERSION}"`,
  );
  let badRootMsg = "";
  try {
    decodeReleaseArchive(encodeTampered(RELEASE_VERSION, (k, v) => (k === "plugin.json" ? Buffer.from("{bad") : v)));
  } catch (error) {
    badRootMsg = (error as Error).message;
  }
  expect(badRootMsg).toBe("plugin.json is invalid JSON");

  let badClaudeMsg = "";
  try {
    decodeReleaseArchive(
      encodeTampered(RELEASE_VERSION, (k, v) =>
        k === ".claude-plugin/plugin.json" ? Buffer.from(`${JSON.stringify({ name: "bad", version: "9.9.9" })}\n`) : v,
      ),
    );
  } catch (error) {
    badClaudeMsg = (error as Error).message;
  }
  expect(badClaudeMsg).toContain('.claude-plugin/plugin.json name must be "superman"');
  expect(badClaudeMsg).not.toContain("disagrees");

  const driftedArchiveClaudeVersion = LIVE_RELEASE_VERSION === "0.9.9" ? "0.9.8" : "0.9.9";
  expect(() =>
    decodeReleaseArchive(
      encodeTampered(RELEASE_VERSION, (k, v) =>
        k === ".claude-plugin/plugin.json"
          ? Buffer.from(
              `${JSON.stringify({ ...JSON.parse(v.toString("utf8")), version: driftedArchiveClaudeVersion }, null, 2)}\n`,
            )
          : v,
      ),
    ),
  ).toThrow(
    `.claude-plugin/plugin.json version "${driftedArchiveClaudeVersion}" disagrees with plugin.json version "${RELEASE_VERSION}"`,
  );
});

test("inspectCopilotPluginTree verifies repository and extracted release fixtures and rejects invalid or drifted fixtures", () => {
  expect(typeof inspectCopilotPluginTree).toBe("function");
  expect(typeof renderCopilotMarketplace).toBe("function");
  const currentVersion: string = RELEASE_VERSION;
  const driftedVersion = currentVersion === "9.9.9" ? "9.9.8" : "9.9.9";
  const otherDriftedVersion = currentVersion === "9.9.0" ? "9.8.0" : "9.9.0";
  const repoResult: PluginTreeInspectionResult = inspectCopilotPluginTree(REPO_ROOT);
  expect(repoResult).toEqual({
    ok: true,
    marketplaceName: "superman",
    pluginName: "superman",
    pluginSource: "./",
    primaryManifest: "plugin.json",
    version: RELEASE_VERSION,
    skills: ["adr-rule", "ship"],
    issues: [],
  });

  const unsortedRequired = ["ship", "adr-rule"];
  const explicitOpts: PluginTreeInspectionOptions = {
    expectedMarketplaceName: "superman",
    expectedSource: "./",
    expectedVersion: RELEASE_VERSION,
    requiredSkills: unsortedRequired,
  };
  expect(inspectCopilotPluginTree(REPO_ROOT, explicitOpts)).toEqual(repoResult);
  expect(unsortedRequired).toEqual(["ship", "adr-rule"]);

  const archive = buildFixtureReleaseArchive({ version: RELEASE_VERSION, overlaySkills: ["ship", "adr-rule"] });
  const wrapper = makeTempDir("superman-copilot-extracted-");
  mkdirSync(join(wrapper, ".github", "plugin"), { recursive: true });
  writeJson(
    join(wrapper, ".github", "plugin", "marketplace.json"),
    renderCopilotMarketplace({ pluginPath: "./sub/release", version: RELEASE_VERSION }),
  );
  const extractedPluginDir = join(wrapper, "sub", "release");
  mkdirSync(join(wrapper, "sub"), { recursive: true });
  extractReleaseArchive(archive, extractedPluginDir);
  expect(
    inspectCopilotPluginTree(wrapper, { expectedSource: "./sub/release", expectedVersion: RELEASE_VERSION }),
  ).toEqual({
    ok: true,
    marketplaceName: "superman",
    pluginName: "superman",
    pluginSource: "./sub/release",
    primaryManifest: "plugin.json",
    version: RELEASE_VERSION,
    skills: ["adr-rule", "ship"],
    issues: [],
  });

  const baseAltCatalog = renderCopilotMarketplace({ name: "alt-market", pluginPath: "./sub/release" });
  writeJson(join(wrapper, ".github", "plugin", "marketplace.json"), {
    ...baseAltCatalog,
    plugins: [
      { name: "helper", description: "Benign helper plugin", source: "./nonexistent-helper" },
      ...(baseAltCatalog.plugins as Record<string, unknown>[]),
    ],
  });
  expect(
    inspectCopilotPluginTree(wrapper, {
      expectedMarketplaceName: "alt-market",
      expectedSource: "./sub/release",
      expectedVersion: RELEASE_VERSION,
    }),
  ).toEqual({
    ok: true,
    marketplaceName: "alt-market",
    pluginName: "superman",
    pluginSource: "./sub/release",
    primaryManifest: "plugin.json",
    version: RELEASE_VERSION,
    skills: ["adr-rule", "ship"],
    issues: [],
  });

  const missingRootRes = inspectCopilotPluginTree(join(wrapper, "missing-root"));
  expect(missingRootRes.ok).toBe(false);
  expect(missingRootRes.issues[0]).toContain("marketplace directory is missing");
  const notDirPath = join(makeTempDir("superman-copilot-file-root-"), "file");
  writeFileSync(notDirPath, "x\n");
  const notDirRes = inspectCopilotPluginTree(notDirPath);
  expect(notDirRes.ok).toBe(false);
  expect(notDirRes.issues[0]).toContain("not a directory");

  const missingCatalog = makeTempDir("superman-copilot-no-cat-");
  expect(inspectCopilotPluginTree(missingCatalog)).toEqual({
    ok: false,
    skills: [],
    issues: [".github/plugin/marketplace.json is missing"],
  });

  const wrongCatalog = makeTempDir("superman-copilot-wrong-cat-");
  mkdirSync(join(wrongCatalog, ".github", "plugin"), { recursive: true });
  writeJson(
    join(wrongCatalog, ".github", "plugin", "marketplace.json"),
    renderCopilotMarketplace({ name: "wrong-market", pluginPath: "./other" }),
  );
  expect(inspectCopilotPluginTree(wrongCatalog)).toEqual({
    ok: false,
    skills: [],
    issues: [
      '.github/plugin/marketplace.json name "wrong-market" disagrees with expected "superman"',
      '.github/plugin/marketplace.json superman plugin source "./other" disagrees with expected "./"',
    ],
  });

  const missingSourceDir = makeTempDir("superman-copilot-no-src-");
  mkdirSync(join(missingSourceDir, ".github", "plugin"), { recursive: true });
  writeJson(
    join(missingSourceDir, ".github", "plugin", "marketplace.json"),
    renderCopilotMarketplace({ pluginPath: "./release" }),
  );
  expect(inspectCopilotPluginTree(missingSourceDir, { expectedSource: "./release" })).toEqual({
    ok: false,
    skills: [],
    issues: ["plugin source directory is missing: ./release"],
  });

  writeJson(
    join(missingSourceDir, ".github", "plugin", "marketplace.json"),
    renderCopilotMarketplace({ pluginPath: "./sub/release" }),
  );
  symlinkSync(join(wrapper, "sub"), join(missingSourceDir, "sub"));
  expect(inspectCopilotPluginTree(missingSourceDir, { expectedSource: "./sub/release" })).toEqual({
    ok: false,
    skills: [],
    issues: ["symlink is not allowed at sub"],
  });

  writeJson(
    join(wrapper, ".github", "plugin", "marketplace.json"),
    renderCopilotMarketplace({ pluginPath: "./sub/release", version: driftedVersion }),
  );
  expect(inspectCopilotPluginTree(wrapper, { expectedSource: "./sub/release" })).toEqual({
    ok: false,
    skills: [],
    issues: [
      `.github/plugin/marketplace.json superman plugin version "${driftedVersion}" disagrees with plugin.json "${RELEASE_VERSION}"`,
    ],
  });
  writeJson(
    join(wrapper, ".github", "plugin", "marketplace.json"),
    renderCopilotMarketplace({ pluginPath: "./sub/release" }),
  );

  expect(
    inspectCopilotPluginTree(wrapper, { expectedSource: "./sub/release", expectedVersion: driftedVersion }),
  ).toEqual({
    ok: false,
    skills: [],
    issues: [`plugin.json version "${RELEASE_VERSION}" disagrees with expected "${driftedVersion}"`],
  });

  expect(inspectCopilotPluginTree(wrapper, { expectedSource: "./sub/release", requiredSkills: [] })).toEqual({
    ok: false,
    skills: [],
    issues: ["requiredSkills must be non-empty"],
  });
  expect(
    inspectCopilotPluginTree(wrapper, { expectedSource: "./sub/release", requiredSkills: ["implement-spec"] }),
  ).toEqual({
    ok: false,
    skills: [],
    issues: ["implement-spec is forbidden by spec §5.6"],
  });

  writeJson(join(extractedPluginDir, ".claude-plugin", "plugin.json"), {
    ...readJsonFile<Record<string, unknown>>(join(extractedPluginDir, ".claude-plugin", "plugin.json")),
    version: otherDriftedVersion,
  });
  expect(inspectCopilotPluginTree(wrapper, { expectedSource: "./sub/release" }).issues).toContain(
    `.claude-plugin/plugin.json version "${otherDriftedVersion}" disagrees with plugin.json "${RELEASE_VERSION}"`,
  );
  writeJson(join(extractedPluginDir, ".claude-plugin", "plugin.json"), { name: "bad" });
  expect(inspectCopilotPluginTree(wrapper, { expectedSource: "./sub/release" }).issues).toContain(
    '.claude-plugin/plugin.json name must be "superman"',
  );
  rmSync(join(extractedPluginDir, ".claude-plugin", "plugin.json"));
  expect(inspectCopilotPluginTree(wrapper, { expectedSource: "./sub/release" }).issues).toContain(
    ".claude-plugin/plugin.json is missing",
  );
  cpSync(join(REPO_ROOT, ".claude-plugin", "plugin.json"), join(extractedPluginDir, ".claude-plugin", "plugin.json"));

  rmSync(join(extractedPluginDir, "skills", "ship", "SKILL.md"));
  expect(inspectCopilotPluginTree(wrapper, { expectedSource: "./sub/release" }).issues).toContain(
    "canonical overlay skill skills/ship/SKILL.md is missing or not a regular file",
  );

  rmSync(join(extractedPluginDir, "skills"), { recursive: true, force: true });
  expect(inspectCopilotPluginTree(wrapper, { expectedSource: "./sub/release" })).toEqual({
    ok: false,
    skills: [],
    issues: ["canonical overlay skills/ directory is missing"],
  });

  mkdirSync(join(extractedPluginDir, "skills"));
  expect(inspectCopilotPluginTree(wrapper, { expectedSource: "./sub/release" })).toEqual({
    ok: false,
    skills: [],
    issues: [
      "canonical overlay skill skills/adr-rule/SKILL.md is missing or not a regular file",
      "canonical overlay skill skills/ship/SKILL.md is missing or not a regular file",
    ],
  });
  rmSync(join(extractedPluginDir, "skills"), { recursive: true, force: true });

  symlinkSync(join(REPO_ROOT, "skills"), join(extractedPluginDir, "skills"));
  expect(inspectCopilotPluginTree(wrapper, { expectedSource: "./sub/release" })).toEqual({
    ok: false,
    skills: [],
    issues: ["symlink is not allowed at skills/"],
  });
  rmSync(join(extractedPluginDir, "skills"));

  rmSync(join(extractedPluginDir, "plugin.json"));
  expect(inspectCopilotPluginTree(wrapper, { expectedSource: "./sub/release" })).toEqual({
    ok: false,
    skills: [],
    issues: ["plugin.json is missing"],
  });
});

test("inspectCodexPluginTree re-verifies Codex root-manifest precedence, marketplace resolution, skill discovery, and non-fallback", () => {
  expect(typeof inspectCodexPluginTree).toBe("function");
  const currentVersion: string = RELEASE_VERSION;
  const driftedVersion = currentVersion === "9.9.9" ? "9.9.8" : "9.9.9";
  expect(inspectCodexPluginTree(REPO_ROOT)).toEqual({
    ok: true,
    marketplaceName: "superman",
    pluginName: "superman",
    pluginSource: "./",
    primaryManifest: "plugin.json",
    version: RELEASE_VERSION,
    skills: ["adr-rule", "ship"],
    issues: [],
  });

  const archive = buildFixtureReleaseArchive({ version: RELEASE_VERSION, overlaySkills: ["ship", "adr-rule"] });
  const wrapper = makeTempDir("superman-codex-extracted-");
  mkdirSync(join(wrapper, ".agents", "plugins"), { recursive: true });
  writeJson(
    join(wrapper, ".agents", "plugins", "marketplace.json"),
    renderCodexMarketplace({ pluginPath: "./release" }),
  );
  const extractedPluginDir = join(wrapper, "release");
  extractReleaseArchive(archive, extractedPluginDir);

  expect(inspectCodexPluginTree(wrapper, { expectedSource: "./release", expectedVersion: RELEASE_VERSION })).toEqual({
    ok: true,
    marketplaceName: "superman",
    pluginName: "superman",
    pluginSource: "./release",
    primaryManifest: "plugin.json",
    version: RELEASE_VERSION,
    skills: ["adr-rule", "ship"],
    issues: [],
  });

  const baseCodexAlt = renderCodexMarketplace({ name: "alt-codex-market", pluginPath: "./release" });
  writeJson(join(wrapper, ".agents", "plugins", "marketplace.json"), {
    ...baseCodexAlt,
    plugins: [
      { name: "helper", source: { source: "git", url: "https://github.com/acme/helper.git" } },
      ...(baseCodexAlt.plugins as Record<string, unknown>[]),
    ],
  });
  expect(
    inspectCodexPluginTree(wrapper, {
      expectedMarketplaceName: "alt-codex-market",
      expectedSource: "./release",
      expectedVersion: RELEASE_VERSION,
    }),
  ).toEqual({
    ok: true,
    marketplaceName: "alt-codex-market",
    pluginName: "superman",
    pluginSource: "./release",
    primaryManifest: "plugin.json",
    version: RELEASE_VERSION,
    skills: ["adr-rule", "ship"],
    issues: [],
  });

  writeJson(
    join(wrapper, ".agents", "plugins", "marketplace.json"),
    renderCodexMarketplace({ name: "other-market", pluginPath: "./wrong" }),
  );
  expect(inspectCodexPluginTree(wrapper, { expectedSource: "./release" })).toEqual({
    ok: false,
    skills: [],
    issues: [
      '.agents/plugins/marketplace.json name "other-market" disagrees with expected "superman"',
      '.agents/plugins/marketplace.json superman plugin source "./wrong" disagrees with expected "./release"',
    ],
  });
  writeJson(
    join(wrapper, ".agents", "plugins", "marketplace.json"),
    renderCodexMarketplace({ pluginPath: "./release" }),
  );

  writeJson(join(extractedPluginDir, ".codex-plugin", "plugin.json"), {
    ...readJsonFile<Record<string, unknown>>(join(extractedPluginDir, ".codex-plugin", "plugin.json")),
    version: driftedVersion,
  });
  expect(inspectCodexPluginTree(wrapper, { expectedSource: "./release" })).toEqual({
    ok: false,
    skills: [],
    issues: [`.codex-plugin/plugin.json version "${driftedVersion}" disagrees with plugin.json "${RELEASE_VERSION}"`],
  });
  cpSync(join(REPO_ROOT, ".codex-plugin", "plugin.json"), join(extractedPluginDir, ".codex-plugin", "plugin.json"));

  writeJson(join(extractedPluginDir, "plugin.json"), { name: "invalid-root", version: "9.9.9" });
  const invalidRootRes = inspectCodexPluginTree(wrapper, { expectedSource: "./release" });
  expect(invalidRootRes.ok).toBe(false);
  expect(invalidRootRes.issues).toContain('plugin.json name must be "superman"');
  expect(invalidRootRes.version).toBeUndefined();

  rmSync(join(extractedPluginDir, "plugin.json"));
  expect(inspectCodexPluginTree(wrapper, { expectedSource: "./release" })).toEqual({
    ok: false,
    skills: [],
    issues: ["plugin.json is missing"],
  });
});
