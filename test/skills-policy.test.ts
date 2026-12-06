import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, expect, test } from "vitest";
import type { Lock } from "../src/lock.ts";
import {
  collectCanonicalOverlayIssues,
  collectCatalogIssues,
  collectCopyDirDrift,
  collectLockIssues,
  collectPluginCacheDrift,
  defaultMarketplaceName,
  homeDir,
  inspectDirectoryRoot,
  inspectOptionalRegularFile,
  loadMarketplace,
  type Marketplace,
  POCOCK_REPO,
  readExistingLock,
  readJsonObject,
  resolveClaudeConfigDir,
  type SkillsConfig,
  SkillsFailure,
  scanCanonicalOverlayTree,
  sha256Bytes,
  sortedRecord,
  validateSkillList,
  validateSkillsConfig,
} from "../src/skills-policy.ts";

const directories: string[] = [];
afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

const SHA_A = "a".repeat(40);
const SHA_B = "b".repeat(40);
const DIGEST_A = sha256Bytes("content-a\n");

function makeDir(prefix = "superman-policy-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  directories.push(dir);
  return dir;
}

function makeSocketSafeDir(): string {
  const candidate = mkdtempSync(join(tmpdir(), "sp-"));
  if (Buffer.byteLength(join(candidate, "skills", "ship", "s")) < 104) {
    directories.push(candidate);
    return candidate;
  }
  rmSync(candidate, { recursive: true, force: true });
  const fallback = mkdtempSync(join("/tmp", "sp-"));
  directories.push(fallback);
  return fallback;
}

function writeJson(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);
}

function baseSkills(overrides: Partial<SkillsConfig> = {}): SkillsConfig {
  return {
    pocock: ["tdd"],
    overlay: ["ship"],
    delivery: "plugin",
    catalog: { repo: "r3dlex/superman", pocockSha: SHA_A },
    onDrift: "warn",
    ...overrides,
  };
}

function baseLock(overrides: Partial<Lock> = {}): Lock {
  return {
    version: 1,
    pocock: { repo: POCOCK_REPO, sha: SHA_A, files: { "skills/engineering/tdd/SKILL.md": DIGEST_A } },
    overlay: { repo: "r3dlex/superman", version: "0.1.0", files: { "skills/ship/SKILL.md": DIGEST_A } },
    tools: {},
    ...overrides,
  };
}

test("utility helpers sort keys, resolve marketplace/home fallbacks, validate skill lists, and parse JSON/marketplace/lock files", () => {
  expect(Object.keys(sortedRecord({ z: "1", a: "2", m: "3" }))).toEqual(["a", "m", "z"]);

  expect(defaultMarketplaceName("r3dlex/custom")).toBe("custom");
  expect(defaultMarketplaceName("noslash")).toBe("superman");
  expect(defaultMarketplaceName("owner/")).toBe("superman");

  expect(homeDir({ HOME: "/h" })).toBe("/h");
  expect(homeDir({ USERPROFILE: "C:\\u" })).toBe("C:\\u");
  expect(homeDir({})).toBe(homedir());
  expect(
    homeDir({}, () => {
      throw new Error("NotCapable");
    }),
  ).toBe("");

  expect(() => validateSkillList(["implement-spec"], "skills.pocock")).toThrow(SkillsFailure);
  for (const invalid of [".", "..", "!bad", "bad!", "a/b"]) {
    expect(() => validateSkillList([invalid], "skills.pocock")).toThrow(
      `invalid skill name in skills.pocock: ${invalid}`,
    );
  }
  expect(() => validateSkillList(["tdd", "tdd"], "skills.pocock")).toThrow("duplicate skill in skills.pocock: tdd");

  const dir = makeDir();
  expect(() => readJsonObject(join(dir, "missing.json"), "missing.json")).toThrow("cannot read missing.json");
  writeFileSync(join(dir, "bad.json"), "{broken");
  expect(() => readJsonObject(join(dir, "bad.json"), "bad.json")).toThrow("bad.json is invalid JSON");
  writeFileSync(join(dir, "arr.json"), "[]");
  expect(() => readJsonObject(join(dir, "arr.json"), "arr.json")).toThrow("arr.json must be a JSON object");

  // loadMarketplace error paths.
  writeJson(join(dir, ".claude-plugin", "marketplace.json"), { plugins: [] });
  expect(() => loadMarketplace(dir)).toThrow("missing name or plugins");
  writeJson(join(dir, ".claude-plugin", "marketplace.json"), { name: "s", plugins: "not-array" });
  expect(() => loadMarketplace(dir)).toThrow("missing name or plugins");
  writeJson(join(dir, ".claude-plugin", "marketplace.json"), { name: "s", plugins: [null] });
  expect(() => loadMarketplace(dir)).toThrow("invalid plugin entry");
  writeJson(join(dir, ".claude-plugin", "marketplace.json"), { name: "s", plugins: [{}] });
  expect(() => loadMarketplace(dir)).toThrow("invalid plugin entry");

  // readExistingLock schema failure.
  expect(readExistingLock(dir)).toBeUndefined();
  writeJson(join(dir, "superman.lock.json"), { version: 2 });
  expect(() => readExistingLock(dir)).toThrow("superman.lock.json:");
});

test("collectCatalogIssues validates sibling plugins, pocock cardinality, and URL/path/strict rules", () => {
  const skills = baseSkills();
  const validMarketplace: Marketplace = {
    name: "superman",
    raw: {},
    plugins: [
      {
        name: "pocock",
        source: {
          source: "git-subdir",
          url: "  https://github.com/mattpocock/skills.git  ",
          path: "skills",
          sha: SHA_A,
        },
        strict: false,
        skills: ["./engineering/tdd"],
      },
      { name: "superman", source: "./", skills: ["./ship"] },
    ],
  };
  expect(collectCatalogIssues(validMarketplace, skills, SHA_A)).toEqual([]);

  const httpsThreeSeg: Marketplace = {
    name: "superman",
    raw: {},
    plugins: [
      {
        name: "pocock",
        source: { source: "git-subdir", url: "https://github.com/mattpocock/skills", path: "skills", sha: SHA_A },
        strict: false,
        skills: ["./tdd", "./cat/sub/pr"],
      },
    ],
  };
  expect(collectCatalogIssues(httpsThreeSeg, baseSkills({ pocock: ["tdd", "pr"] }), SHA_A)).toEqual([]);

  const insecureHttp: Marketplace = {
    name: "superman",
    raw: {},
    plugins: [
      {
        name: "pocock",
        source: { source: "git-subdir", url: "http://github.com/mattpocock/skills", path: "skills", sha: SHA_A },
        strict: false,
        skills: ["./engineering/tdd"],
      },
    ],
  };
  expect(collectCatalogIssues(insecureHttp, skills, SHA_A)).toContain(
    `marketplace.json pocock url must point to ${POCOCK_REPO}`,
  );

  const siblingForbidden: Marketplace = {
    name: "superman",
    raw: {},
    plugins: [{ name: "superman", skills: [123, "./engineering/implement-spec"] }],
  };
  const siblingIssues = collectCatalogIssues(siblingForbidden, skills, SHA_A);
  expect(siblingIssues).toContain("marketplace.json plugin superman must not include implement-spec");
  expect(siblingIssues).toContain("marketplace.json is missing the pocock plugin entry");

  const dupPocock: Marketplace = {
    name: "superman",
    raw: {},
    plugins: [
      { name: "pocock", source: null },
      { name: "pocock", source: null },
    ],
  };
  expect(collectCatalogIssues(dupPocock, skills, SHA_A)).toContain(
    "marketplace.json has duplicate pocock plugin entries",
  );
});

test("collectCatalogIssues validates pocock source type, URL normalization, path, and strict flag", () => {
  const skills = baseSkills();
  const badNullIssues = collectCatalogIssues(
    { name: "superman", raw: {}, plugins: [{ name: "pocock", source: null, strict: true, skills: "bad" }] },
    skills,
    SHA_A,
  );
  expect(badNullIssues).toContain("marketplace.json pocock plugin must use git-subdir source");
  expect(badNullIssues).toContain("marketplace.json pocock entry must set strict: false");
  expect(badNullIssues).toContain("marketplace.json pocock entry must declare an explicit skills array");

  for (const badUrl of ["", "other/repo", "mattpocock/https://github.com/skills", "mattpocock.git/skills"]) {
    const issues = collectCatalogIssues(
      {
        name: "superman",
        raw: {},
        plugins: [
          {
            name: "pocock",
            source: { source: "git-subdir", url: badUrl, path: "other", sha: SHA_B },
            strict: false,
            skills: ["./engineering/tdd"],
          },
        ],
      },
      skills,
      SHA_A,
    );
    expect(issues, badUrl).toContain(`marketplace.json pocock url must point to ${POCOCK_REPO}`);
    expect(issues).toContain('marketplace.json pocock source.path must be "skills"');
  }
});

test("collectCatalogIssues validates explicit pocock skill paths, duplicates, and configured subsets", () => {
  const listIssues = collectCatalogIssues(
    {
      name: "superman",
      raw: {},
      plugins: [
        {
          name: "pocock",
          source: { source: "git-subdir", url: POCOCK_REPO, path: "skills", sha: SHA_A },
          strict: false,
          skills: [
            123,
            "engineering/tdd",
            "./engineering/tdd/",
            "./engineering\\tdd",
            "./",
            "./a//b",
            "././tdd",
            "./../tdd",
            "./engineering/implement-spec",
            "./engineering/extra",
            "./other/extra",
          ],
        },
      ],
    },
    baseSkills(),
    SHA_A,
  );
  const expected = [
    "invalid skill path: 123",
    "invalid skill path: engineering/tdd",
    "invalid skill path: ./engineering/tdd/",
    "invalid skill path: ./engineering\\tdd",
    "invalid skill path: ./",
    "invalid skill path: ./a//b",
    "invalid skill path: ././tdd",
    "invalid skill path: ./../tdd",
    "must not include implement-spec",
    "lists duplicate skill: extra",
    "is missing configured skill: tdd",
    "includes unconfigured skill: extra",
  ];
  for (const needle of expected)
    expect(
      listIssues.some((issue: string) => issue.includes(needle)),
      needle,
    ).toBe(true);
  expect(listIssues).not.toContain("marketplace.json plugin pocock must not include implement-spec");
});

test("collectLockIssues enforces pocock repo, sha, safe paths, digests, subsets, and duplicate dirs", () => {
  const skills = baseSkills({ pocock: ["tdd", "pr"], overlay: ["ship"] });
  const badLock = baseLock({
    pocock: {
      repo: "other/repo",
      sha: SHA_B,
      files: {
        "skills/engineering/implement-spec/SKILL.md": DIGEST_A,
        "other/tdd/SKILL.md": DIGEST_A,
        "skills/tdd\\SKILL.md": DIGEST_A,
        "skills/tdd/": DIGEST_A,
        "skills//tdd/SKILL.md": DIGEST_A,
        "skills/./tdd/SKILL.md": DIGEST_A,
        "skills/../tdd/SKILL.md": DIGEST_A,
        "skills/tdd": DIGEST_A,
        "skills/engineering/tdd/SKILL.md": `x${DIGEST_A}`,
        "skills/other/tdd/SKILL.md": `${DIGEST_A}x`,
        "skills/engineering/ask-matt/SKILL.md": DIGEST_A,
        "skills/engineering/orphan.md": DIGEST_A,
      },
    },
  });
  const { issues } = collectLockIssues(badLock, skills);
  for (const needle of [
    `pocock.repo is other/repo, expected ${POCOCK_REPO}`,
    `pocock.sha (${SHA_B}) disagrees with config (${SHA_A})`,
    "superman.lock.json must not include implement-spec",
    "invalid pocock file path: other/tdd/SKILL.md",
    "invalid pocock file path: skills/tdd\\SKILL.md",
    "invalid pocock file path: skills/tdd/",
    "invalid pocock file path: skills//tdd/SKILL.md",
    "invalid pocock file path: skills/./tdd/SKILL.md",
    "invalid pocock file path: skills/../tdd/SKILL.md",
    "invalid pocock file path: skills/tdd",
    "invalid digest for skills/engineering/tdd/SKILL.md",
    "invalid digest for skills/other/tdd/SKILL.md",
    "duplicate directories for skill: tdd",
    "unconfigured Pocock skill: ask-matt",
    "outside configured skill directories: skills/engineering/orphan.md",
    "missing Pocock skill: pr",
  ]) {
    expect(
      issues.some((issue: string) => issue.includes(needle)),
      needle,
    ).toBe(true);
  }
});

test("collectLockIssues enforces overlay paths, digests, forbidden skills, and configured subsets", () => {
  const badLock = baseLock({
    overlay: {
      repo: "r3dlex/superman",
      version: "0.1.0",
      files: {
        "skills/implement-spec/SKILL.md": DIGEST_A,
        "skills/ship": DIGEST_A,
        "skills/../bad/SKILL.md": DIGEST_A,
        "skills/ship/SKILL.md": "bad-digest",
        "skills/rogue/SKILL.md": DIGEST_A,
      },
    },
  });
  const { issues } = collectLockIssues(badLock, baseSkills());
  for (const needle of [
    "overlay must not include implement-spec",
    "invalid overlay file path: skills/ship",
    "invalid overlay file path: skills/../bad/SKILL.md",
    "invalid digest for skills/ship/SKILL.md",
    "unconfigured skill file: skills/rogue/SKILL.md",
  ]) {
    expect(
      issues.some((issue: string) => issue.includes(needle)),
      needle,
    ).toBe(true);
  }
});

test("scanCanonicalOverlayTree and collectCanonicalOverlayIssues detect empty trees, unexpected entries, symlinks, non-regular files, and file diffs", async () => {
  const dir = makeSocketSafeDir();
  expect(scanCanonicalOverlayTree(dir, ["ship"], false)).toEqual({ present: false, hashes: {}, issues: [] });

  mkdirSync(join(dir, "skills"));
  expect(scanCanonicalOverlayTree(dir, ["ship"], false)).toEqual({ present: false, hashes: {}, issues: [] });
  expect(
    collectCanonicalOverlayIssues(dir, baseLock({ overlay: { repo: "r", version: "0", files: {} } }), ["ship"]),
  ).toEqual([]);
  const emptyRequired = collectCanonicalOverlayIssues(dir, baseLock(), ["ship"]);
  expect(emptyRequired).toContain("canonical overlay skill skills/ship/SKILL.md is missing or not a regular file");
  expect(emptyRequired).toContain("canonical overlay file missing: skills/ship/SKILL.md");

  mkdirSync(join(dir, "skills", "ship", "nested"), { recursive: true });
  writeFileSync(join(dir, "skills", "ship", "SKILL.md"), "content-a\n");
  writeFileSync(join(dir, "skills", "ship", "nested", "extra.md"), "nested\n");
  symlinkSync(join(dir, "skills", "ship", "SKILL.md"), join(dir, "skills", "ship", "nested", "link.md"));
  symlinkSync(join(dir, "skills", "ship"), join(dir, "skills", "badlink"));
  writeFileSync(join(dir, "skills", "rogue.md"), "rogue\n");
  const sockServer = createServer();
  await new Promise<void>((resolveListen, rejectListen) => {
    sockServer.once("error", rejectListen);
    sockServer.listen(join(dir, "skills", "ship", "s"), resolveListen);
  });
  const secretPath = join(dir, "skills", "ship", "secret.md");
  writeFileSync(secretPath, "secret\n");
  chmodSync(secretPath, 0o000);
  try {
    const scanned = scanCanonicalOverlayTree(dir, ["ship", "adr-rule"], false);
    expect(scanned.present).toBe(true);
    expect(scanned.hashes["skills/ship/nested/extra.md"]).toBe(sha256Bytes("nested\n"));
    expect("skills/ship/s" in scanned.hashes).toBe(false);
    expect(scanned.issues).not.toContain("cannot hash canonical overlay file: skills/ship/s");
    expect(scanned.issues).toContain("symlink is not allowed in skills/: skills/badlink");
    expect(scanned.issues).toContain("unexpected entry in skills/: skills/rogue.md");
    expect(scanned.issues).toContain("symlink is not allowed in skill tree: skills/ship/nested/link.md");
    expect(scanned.issues).toContain("cannot hash canonical overlay file: skills/ship/secret.md");
    expect(scanned.issues).toContain(
      "canonical overlay skill skills/adr-rule/SKILL.md is missing or not a regular file",
    );
    expect(collectCanonicalOverlayIssues(dir, baseLock(), ["ship"])).toContain(
      "canonical overlay file not in lock: skills/ship/nested/extra.md",
    );
  } finally {
    chmodSync(secretPath, 0o644);
    await new Promise<void>((resolveClose) => sockServer.close(() => resolveClose()));
  }
});

test("scanCanonicalOverlayTree rejects a symlinked SKILL.md", () => {
  const symDir = makeDir();
  mkdirSync(join(symDir, "skills", "ship"), { recursive: true });
  writeFileSync(join(symDir, "target.md"), "x\n");
  symlinkSync(join(symDir, "target.md"), join(symDir, "skills", "ship", "SKILL.md"));
  expect(scanCanonicalOverlayTree(symDir, ["ship"], false).issues).toContain(
    "canonical overlay skill skills/ship/SKILL.md is missing or not a regular file",
  );
});

test("resolveClaudeConfigDir and collectPluginCacheDrift ignore missing home without relative fallback and report malformed structures", () => {
  const lock = baseLock();
  expect(
    resolveClaudeConfigDir({}, () => {
      throw new Error("NotCapable");
    }),
  ).toBeUndefined();
  expect(resolveClaudeConfigDir({ HOME: "/h" })).toBe(join("/h", ".claude"));
  expect(resolveClaudeConfigDir({ HOME: "/h", CLAUDE_CONFIG_DIR: "/custom" })).toBe("/custom");
  expect(
    collectPluginCacheDrift(lock, "superman", {}, () => {
      throw new Error("NotCapable");
    }),
  ).toEqual([]);

  const fakeHome = makeDir();
  const installed = join(fakeHome, ".claude", "plugins", "installed_plugins.json");
  expect(collectPluginCacheDrift(lock, "superman", { HOME: fakeHome })).toEqual([]);

  mkdirSync(dirname(installed), { recursive: true });
  writeFileSync(installed, "{corrupt");
  expect(collectPluginCacheDrift(lock, "superman", { HOME: fakeHome })).toEqual([`cannot parse ${installed}`]);

  writeFileSync(installed, "null");
  expect(collectPluginCacheDrift(lock, "superman", { HOME: fakeHome })).toEqual([
    `${installed} has invalid plugins structure`,
  ]);

  writeJson(installed, { version: 2, plugins: {} });
  expect(collectPluginCacheDrift(lock, "superman", { HOME: fakeHome })).toEqual([]);

  writeJson(installed, { version: 2, plugins: { "pocock@superman": {} } });
  expect(collectPluginCacheDrift(lock, "superman", { HOME: fakeHome })).toEqual([
    `${installed} has invalid entry for pocock@superman`,
  ]);

  writeJson(installed, { version: 2, plugins: { "superman@superman": {} } });
  expect(collectPluginCacheDrift(lock, "superman", { HOME: fakeHome })).toEqual([
    `${installed} has invalid entry for superman@superman`,
  ]);
});

test("collectPluginCacheDrift detects symlinks, extra files, implement-spec, invalid installPath roots, and superman overlay drift", () => {
  const lock = baseLock();
  const fakeHome = makeDir();
  const installed = join(fakeHome, ".claude", "plugins", "installed_plugins.json");

  writeJson(installed, {
    version: 2,
    plugins: { "pocock@superman": [null, { gitCommitSha: SHA_A, installPath: join(fakeHome, "no-such-dir") }] },
  });
  const missingCacheWarnings = collectPluginCacheDrift(lock, "superman", { HOME: fakeHome });
  expect(missingCacheWarnings).toContain("installed plugin pocock@superman is missing gitCommitSha");
  expect(missingCacheWarnings).toContain("installed plugin cache path is missing: (empty)");
  expect(missingCacheWarnings).toContain(`installed plugin cache path is missing: ${join(fakeHome, "no-such-dir")}`);

  const cacheDir = makeDir();
  writeJson(installed, {
    version: 2,
    plugins: { "pocock@superman": [{ gitCommitSha: SHA_A, installPath: cacheDir }] },
  });
  expect(collectPluginCacheDrift(lock, "superman", { HOME: fakeHome })).toEqual([
    "plugin cache is missing locked skill file: skills/engineering/tdd/SKILL.md",
  ]);
  mkdirSync(join(cacheDir, "skills", "engineering", "tdd"), { recursive: true });
  writeFileSync(join(cacheDir, "skills", "engineering", "tdd", "SKILL.md"), "content-a\n");
  expect(collectPluginCacheDrift(lock, "superman", { HOME: fakeHome })).toEqual([]);

  // Extra file and forbidden implement-spec inside plugin cache are flagged.
  writeFileSync(join(cacheDir, "skills", "engineering", "tdd", "extra.md"), "rogue\n");
  mkdirSync(join(cacheDir, "skills", "engineering", "implement-spec"), { recursive: true });
  writeFileSync(join(cacheDir, "skills", "engineering", "implement-spec", "SKILL.md"), "forbidden\n");
  const extraWarnings = collectPluginCacheDrift(lock, "superman", { HOME: fakeHome });
  expect(extraWarnings).toContain("plugin cache contains unexpected file: skills/engineering/tdd/extra.md");
  expect(extraWarnings).toContain(
    "plugin cache must not include implement-spec: skills/engineering/implement-spec/SKILL.md",
  );
  rmSync(join(cacheDir, "skills", "engineering", "tdd", "extra.md"));
  rmSync(join(cacheDir, "skills", "engineering", "implement-spec"), { recursive: true });

  // Symlinked file inside cache is flagged (both full and stripped layouts), plus non-skills/ lock keys.
  rmSync(join(cacheDir, "skills", "engineering", "tdd", "SKILL.md"));
  const outsideTarget = join(makeDir(), "real.md");
  writeFileSync(outsideTarget, "content-a\n");
  symlinkSync(outsideTarget, join(cacheDir, "skills", "engineering", "tdd", "SKILL.md"));
  const symFileWarnings = collectPluginCacheDrift(lock, "superman", { HOME: fakeHome });
  expect(symFileWarnings).toContain("plugin cache differs from lock: skills/engineering/tdd/SKILL.md");
  expect(symFileWarnings).toContain("symlink is not allowed in skill tree: skills/engineering/tdd/SKILL.md");

  const strippedSymCache = makeDir();
  mkdirSync(join(strippedSymCache, "engineering", "tdd"), { recursive: true });
  symlinkSync(outsideTarget, join(strippedSymCache, "engineering", "tdd", "SKILL.md"));
  writeJson(installed, {
    version: 2,
    plugins: { "pocock@superman": [{ gitCommitSha: SHA_A, installPath: strippedSymCache }] },
  });
  const strippedSymWarnings = collectPluginCacheDrift(lock, "superman", { HOME: fakeHome });
  expect(strippedSymWarnings).toContain("plugin cache differs from lock: skills/engineering/tdd/SKILL.md");
  expect(strippedSymWarnings).toContain("symlink is not allowed in skill tree: engineering/tdd/SKILL.md");

  const nonPrefixedCache = makeDir();
  writeFileSync(join(nonPrefixedCache, "custom.md"), "content-a\n");
  writeJson(installed, {
    version: 2,
    plugins: { "pocock@superman": [{ gitCommitSha: SHA_A, installPath: nonPrefixedCache }] },
  });
  const nonPrefixedLock = baseLock({
    pocock: { repo: POCOCK_REPO, sha: SHA_A, files: { "custom.md": DIGEST_A } },
  });
  expect(collectPluginCacheDrift(nonPrefixedLock, "superman", { HOME: fakeHome })).toEqual([]);

  // Symlinked and non-directory installPath roots are flagged by inspectDirectoryRoot.
  const symInstallPath = join(makeDir(), "sym-install");
  symlinkSync(cacheDir, symInstallPath);
  const fileInstallPath = join(makeDir(), "file-install");
  writeFileSync(fileInstallPath, "not-a-dir\n");
  writeJson(installed, {
    version: 2,
    plugins: {
      "pocock@superman": [
        { gitCommitSha: SHA_A, installPath: symInstallPath },
        { gitCommitSha: SHA_A, installPath: fileInstallPath },
      ],
    },
  });
  const rootWarnings = collectPluginCacheDrift(lock, "superman", { HOME: fakeHome });
  expect(rootWarnings).toContain(`symlink is not allowed at ${symInstallPath}`);
  expect(rootWarnings).toContain(`${fileInstallPath} is not a directory`);

  // Overlay plugin superman@superman is verified against lock.overlay.files when non-empty.
  const overlayCache = makeDir();
  mkdirSync(join(overlayCache, "skills", "ship"), { recursive: true });
  writeFileSync(join(overlayCache, "skills", "ship", "SKILL.md"), "content-a\n");
  writeJson(installed, {
    version: 2,
    plugins: {
      "superman@superman": [{ version: "0.1.0", installPath: overlayCache }],
    },
  });
  expect(collectPluginCacheDrift(lock, "superman", { HOME: fakeHome })).toEqual([]);

  writeFileSync(join(overlayCache, "skills", "ship", "SKILL.md"), "tampered\n");
  writeFileSync(join(overlayCache, "skills", "ship", "extra.md"), "extra\n");
  writeJson(installed, {
    version: 2,
    plugins: {
      "superman@superman": [null, { version: "0.2.0", installPath: overlayCache }],
    },
  });
  const overlayWarnings = collectPluginCacheDrift(lock, "superman", { HOME: fakeHome });
  expect(overlayWarnings).toContain("installed plugin cache path is missing: (empty)");
  expect(overlayWarnings).toContain("installed plugin superman@superman is at 0.2.0, lock pins 0.1.0");
  expect(overlayWarnings).toContain("plugin cache differs from lock: skills/ship/SKILL.md");
  expect(overlayWarnings).toContain("plugin cache contains unexpected file: skills/ship/extra.md");

  // Empty lock.overlay.files skips superman@superman overlay cache check.
  const emptyOverlayLock = baseLock({ overlay: { repo: "r3dlex/superman", version: "0.0.0", files: {} } });
  expect(collectPluginCacheDrift(emptyOverlayLock, "superman", { HOME: fakeHome })).toEqual([]);
});

test("collectCopyDirDrift detects missing locked files, unmapped paths, symlinks, unconfigured dirs, non-dirs, and sorted extra files", () => {
  const dir = makeDir();
  const skills = baseSkills({ pocock: ["tdd"], overlay: ["ship"] });
  const lockedDirs = new Map([["tdd", "skills/engineering/tdd"]]);
  const lock = baseLock({
    pocock: {
      repo: POCOCK_REPO,
      sha: SHA_A,
      files: {
        "skills/engineering/tdd/SKILL.md": DIGEST_A,
        "skills/unmapped/other/SKILL.md": DIGEST_A,
      },
    },
  });

  const copyRoot = join(dir, ".agents", "skills");
  mkdirSync(join(copyRoot, "tdd", "b"), { recursive: true });
  mkdirSync(join(copyRoot, "ship"), { recursive: true });
  mkdirSync(join(copyRoot, "rogue"), { recursive: true });
  writeFileSync(join(copyRoot, "tdd", "b", "a.md"), "nested\n");
  writeFileSync(join(copyRoot, "tdd", "b-file.md"), "file\n");
  symlinkSync(join(copyRoot, "tdd", "b-file.md"), join(copyRoot, "tdd", "b", "link.md"));

  const warnings = collectCopyDirDrift(dir, lock, skills, lockedDirs);
  expect(warnings).toContain(".agents/skills is missing locked file: tdd/SKILL.md");
  expect(warnings).toContain(".agents/skills contains unconfigured skill: rogue");
  expect(warnings).toContain("symlink is not allowed in skill tree: tdd/b/link.md");
  expect(warnings.indexOf(".agents/skills contains unexpected file: tdd/b-file.md")).toBeGreaterThan(-1);
  expect(warnings.indexOf(".agents/skills contains unexpected file: tdd/b-file.md")).toBeLessThan(
    warnings.indexOf(".agents/skills contains unexpected file: tdd/b/a.md"),
  );

  // Symlinked configured dir & non-directory configured entry.
  const dir2 = makeDir();
  const copy2 = join(dir2, ".agents", "skills");
  mkdirSync(copy2, { recursive: true });
  writeFileSync(join(dir2, "target"), "x\n");
  symlinkSync(join(dir2, "target"), join(copy2, "tdd"));
  writeFileSync(join(copy2, "ship"), "regular file\n");
  expect(collectCopyDirDrift(dir2, lock, skills, lockedDirs)).toContain(
    ".agents/skills contains unconfigured skill: tdd",
  );

  rmSync(join(copy2, "tdd"));
  writeFileSync(join(copy2, "tdd"), "regular file\n");
  expect(collectCopyDirDrift(dir2, lock, skills, lockedDirs)).toContain(
    ".agents/skills is missing locked file: tdd/SKILL.md",
  );
});

test("collectCopyDirDrift passes with zero warnings on clean multi-skill copies", () => {
  const cleanDir = makeDir();
  const cleanSkills = baseSkills({ pocock: ["pr", "tdd"], overlay: ["ship"] });
  const cleanLockedDirs = new Map([
    ["pr", "skills/engineering/pr"],
    ["tdd", "skills/engineering/tdd"],
  ]);
  const cleanLock = baseLock({
    pocock: {
      repo: POCOCK_REPO,
      sha: SHA_A,
      files: { "skills/engineering/pr/SKILL.md": DIGEST_A, "skills/engineering/tdd/SKILL.md": DIGEST_A },
    },
  });
  mkdirSync(join(cleanDir, ".agents", "skills", "pr"), { recursive: true });
  mkdirSync(join(cleanDir, ".agents", "skills", "tdd"), { recursive: true });
  writeFileSync(join(cleanDir, ".agents", "skills", "pr", "SKILL.md"), "content-a\n");
  writeFileSync(join(cleanDir, ".agents", "skills", "tdd", "SKILL.md"), "content-a\n");
  expect(collectCopyDirDrift(cleanDir, cleanLock, cleanSkills, cleanLockedDirs)).toEqual([]);
});

test("collectLockIssues enforces overlay.repo case-insensitively and validateSkillsConfig rejects pocock/overlay collisions", () => {
  const skills = baseSkills();
  expect(
    collectLockIssues(baseLock({ overlay: { repo: "R3DLEX/SUPERMAN", version: "0.1.0", files: {} } }), skills).issues,
  ).toEqual([]);
  expect(
    collectLockIssues(baseLock(), baseSkills({ catalog: { repo: "R3DLEX/SUPERMAN", pocockSha: SHA_A } })).issues,
  ).toEqual([]);
  const tampered = collectLockIssues(
    baseLock({ overlay: { repo: "attacker/evil", version: "0.1.0", files: {} } }),
    skills,
  ).issues;
  expect(tampered).toContain("superman.lock.json overlay.repo is attacker/evil, expected r3dlex/superman");

  expect(() => validateSkillsConfig(baseSkills({ pocock: ["tdd"], overlay: ["tdd"] }))).toThrow(
    "skill appears in both skills.pocock and skills.overlay: tdd",
  );
  try {
    validateSkillsConfig(baseSkills({ pocock: ["tdd"], overlay: ["tdd"] }));
  } catch (error) {
    expect(error).toBeInstanceOf(SkillsFailure);
    expect((error as SkillsFailure).code).toBe(1);
  }
});

test("overlay root inspections fail closed on missing catalog skills/, symlink roots, and non-directory roots", () => {
  const missingDir = makeDir();
  expect(collectCanonicalOverlayIssues(missingDir, baseLock(), ["ship"], true)).toEqual([
    "canonical overlay skills/ directory is missing",
  ]);
  expect(collectCanonicalOverlayIssues(missingDir, baseLock(), ["ship"], false)).toEqual([]);
  expect(collectCanonicalOverlayIssues(missingDir, baseLock(), ["ship"])).toEqual([]);
  expect(
    collectCanonicalOverlayIssues(
      missingDir,
      baseLock({ overlay: { repo: "r3dlex/superman", version: "0", files: {} } }),
      ["ship"],
      true,
    ),
  ).toEqual([]);

  const symOverlayDir = makeDir();
  const externalSkills = makeDir();
  mkdirSync(join(externalSkills, "ship"), { recursive: true });
  writeFileSync(join(externalSkills, "ship", "SKILL.md"), "content-a\n");
  symlinkSync(externalSkills, join(symOverlayDir, "skills"));
  expect(scanCanonicalOverlayTree(symOverlayDir, ["ship"], true)).toEqual({
    present: false,
    hashes: {},
    issues: ["symlink is not allowed at skills/"],
  });
  expect(collectCanonicalOverlayIssues(symOverlayDir, baseLock(), ["ship"], false)).toEqual([
    "symlink is not allowed at skills/",
  ]);

  const danglingOverlayDir = makeDir();
  symlinkSync(join(danglingOverlayDir, "missing-target"), join(danglingOverlayDir, "skills"));
  expect(scanCanonicalOverlayTree(danglingOverlayDir, ["ship"], false).issues).toEqual([
    "symlink is not allowed at skills/",
  ]);

  const fileOverlayDir = makeDir();
  writeFileSync(join(fileOverlayDir, "skills"), "not-a-directory\n");
  expect(scanCanonicalOverlayTree(fileOverlayDir, ["ship"], false)).toEqual({
    present: false,
    hashes: {},
    issues: ["skills/ is not a directory"],
  });
});

test("copy root inspections fail closed on symlink and non-directory .agents/skills and propagate non-ENOENT errors", () => {
  const lockedDirs = new Map([["tdd", "skills/engineering/tdd"]]);
  const skills = baseSkills();
  const lock = baseLock();
  const externalSkills = makeDir();

  const symCopyDir = makeDir();
  mkdirSync(join(symCopyDir, ".agents"), { recursive: true });
  symlinkSync(externalSkills, join(symCopyDir, ".agents", "skills"));
  expect(collectCopyDirDrift(symCopyDir, lock, skills, lockedDirs)).toEqual([
    "symlink is not allowed at .agents/skills",
  ]);

  const danglingCopyDir = makeDir();
  mkdirSync(join(danglingCopyDir, ".agents"), { recursive: true });
  symlinkSync(join(danglingCopyDir, "no-target"), join(danglingCopyDir, ".agents", "skills"));
  expect(collectCopyDirDrift(danglingCopyDir, lock, skills, lockedDirs)).toEqual([
    "symlink is not allowed at .agents/skills",
  ]);

  const fileCopyDir = makeDir();
  mkdirSync(join(fileCopyDir, ".agents"), { recursive: true });
  writeFileSync(join(fileCopyDir, ".agents", "skills"), "file\n");
  expect(collectCopyDirDrift(fileCopyDir, lock, skills, lockedDirs)).toEqual([".agents/skills is not a directory"]);

  const symAgentsDir = makeDir();
  symlinkSync(externalSkills, join(symAgentsDir, ".agents"));
  expect(collectCopyDirDrift(symAgentsDir, lock, skills, lockedDirs)).toEqual(["symlink is not allowed at .agents"]);

  const fileAgentsDir = makeDir();
  writeFileSync(join(fileAgentsDir, ".agents"), "file\n");
  expect(collectCopyDirDrift(fileAgentsDir, lock, skills, lockedDirs)).toEqual([".agents is not a directory"]);

  // Direct inspectDirectoryRoot still propagates non-ENOENT filesystem errors (e.g. ENOTDIR).
  expect(() => inspectDirectoryRoot(join(fileAgentsDir, ".agents", "child"), ".agents/child")).toThrow();
  expect(inspectOptionalRegularFile(fileAgentsDir, "dir-not-file")).toEqual({
    state: "invalid",
    issue: "dir-not-file is not a regular file",
  });
});
