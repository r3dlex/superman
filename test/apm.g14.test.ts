import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, test, vi } from "vitest";
import {
  APM_LOCKFILE_PATH,
  APM_MANIFEST_PATH,
  isPositiveIntVersionString,
  parseQuotedYamlScalar,
  parseStrictSemver,
  renderApmManifest,
  replaceApmManifestVersion,
  validateApmManifest,
  validateRootApmLockfile,
} from "../src/apmManifest.ts";
import { run as cliRun } from "../src/cli.ts";
import { configPairPendingMessage } from "../src/configPair.ts";
import { sha256Bytes, sha256Hex } from "../src/core/hash.ts";
import { APM_CONSUMER_TARGETS, runG14Apm, safeLstat } from "../src/gates/apmGate.ts";
import type { DirectGateContext } from "../src/gates/directGates.ts";
import { validatePolicyInventories } from "../src/gates/inventories.ts";
import { evaluatePathPolicy } from "../src/gates/pathPolicy.ts";
import { evaluateGateStatus, type StageInventoryMap, validateStagePolicy } from "../src/gates/qualityPolicy.ts";
import { evaluateFullStageQuality } from "../src/gates/stageQuality.ts";
import { evaluateQualityAccounting } from "../src/mergeReady/qualityAccounting.ts";
import type { PairedJobReceipt } from "../src/mergeReady/types.ts";
import { parseVersionBumpDeclaration } from "../src/prBody.ts";
import { assembleSourceBundle, extractVerifiedTarGz, verifyExtractedBundleTree } from "../src/release/assemble.ts";
import { loadReleasePolicy } from "../src/release/manifest.ts";
import {
  readCanonicalReleaseVersion,
  renderRootPluginManifest,
  syncRepoReleaseVersions,
  validateRepoReleaseVersions,
  validateSourceTreeReleaseVersion,
} from "../src/releaseVersion.ts";
import { RELEASE_VERSION } from "../src/version.ts";
import {
  createRevisionTreeView,
  evaluateAtomicVersionFieldAllowance,
  evaluateReleaseVersionTransition,
} from "../src/versionBump.ts";
import { cleanAffectedEnv } from "./support/affectedEnv.ts";
import { affectedConfig } from "./support/changeModel.ts";
import { type Call, nodeHost, type Reply, responderHost } from "./support/execHost.ts";
import { liveRepoFileReader } from "./support/strykerInPlaceOriginals.ts";

vi.setConfig({ testTimeout: 660_000, hookTimeout: 660_000 });

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const LIVE_RELEASE_VERSION: string = RELEASE_VERSION;
const DRIFTED_APM_BUNDLE_VERSION = LIVE_RELEASE_VERSION === "0.4.0" ? "0.5.0" : "0.4.0";
const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeJson(filePath: string, value: unknown): void {
  mkdirSync(dirname(filePath), { recursive: true });
  writeFileSync(filePath, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

function cleanGitHostForDir(dir: string) {
  const real = realpathSync(dir);
  return responderHost([
    [(call) => call.program === "git" && call.args[0] === "rev-parse", { stdout: `${real}\n`, status: 0 }],
    [(call) => call.program === "git" && call.args[0] === "status", { stdout: "", status: 0 }],
  ]).host;
}

function virtualRevisionGitHost(revisions: Record<string, Record<string, string>>) {
  const formatLsTree = (files: Record<string, string>) =>
    Object.keys(files)
      .sort()
      .map((path) => `100644 blob ${"a".repeat(40)}\t${path}\0`)
      .join("");
  return responderHost([
    [
      (call) => call.program === "git" && call.args[0] === "ls-tree",
      (call) => {
        const rev = call.args[3] ?? call.args[2] ?? "";
        const tree = revisions[rev];
        return tree ? { stdout: formatLsTree(tree), status: 0 } : { status: 1 };
      },
    ],
    [
      (call) => call.program === "git" && call.args[0] === "diff" && call.args[1] === "--name-only",
      (call) => {
        const range = (call.args.at(-1) ?? "").split("...");
        const base = revisions[range[0] ?? ""] ?? {};
        const head = revisions[range[1] ?? ""] ?? {};
        const all = new Set([...Object.keys(base), ...Object.keys(head)]);
        const changed = [...all].filter((p) => base[p] !== head[p]).sort();
        return { stdout: changed.join("\0"), status: 0 };
      },
    ],
    [
      (call) => call.program === "git" && call.args[0] === "show",
      (call) => {
        const spec = call.args[1] ?? "";
        const colon = spec.indexOf(":");
        const rev = spec.slice(0, colon);
        const path = spec.slice(colon + 1);
        const content = revisions[rev]?.[path];
        return content !== undefined ? { stdout: content, status: 0 } : { status: 1 };
      },
    ],
  ]).host;
}

function seedVersionedRepo(version = "0.1.0", includeApm = true): string {
  const dir = makeTempDir("superman-apm-rv-");
  writeJson(join(dir, "plugin.json"), renderRootPluginManifest({ version }));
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
  mkdirSync(join(dir, "src"), { recursive: true });
  writeFileSync(
    join(dir, "src", "version.ts"),
    `export const RELEASE_VERSION = "${version}";\nexport const RELEASE_VERSION_LINE = \`superman \${RELEASE_VERSION}\\n\`;\n`,
    "utf8",
  );
  if (includeApm) {
    writeFileSync(
      join(dir, "apm.yml"),
      renderApmManifest({
        version,
        description: "Superman overlay skills for human-in-the-loop agent guardrails.",
        author: "r3dlex",
      }),
      "utf8",
    );
    writeFileSync(join(dir, "apm.lock.yaml"), 'lockfile_version: "1"\ndependencies: []\n', "utf8");
  }
  return dir;
}

function buildTreeFiles(version: string, apmText?: string): Record<string, string> {
  const files: Record<string, string> = {
    "plugin.json": `${JSON.stringify(renderRootPluginManifest({ version }), null, 2)}\n`,
    "package.json": `${JSON.stringify({ name: "superman-ai", version, private: true, license: "MIT" }, null, 2)}\n`,
    ".claude-plugin/plugin.json": `${JSON.stringify(
      {
        name: "superman",
        version,
        description: "Superman overlay skills for human-in-the-loop agent guardrails.",
        author: { name: "r3dlex" },
        repository: "https://github.com/r3dlex/superman",
        license: "MIT",
      },
      null,
      2,
    )}\n`,
    ".codex-plugin/plugin.json": `${JSON.stringify(
      {
        name: "superman",
        version,
        description: "Superman overlay skills for human-in-the-loop agent guardrails.",
        skills: "./skills/",
      },
      null,
      2,
    )}\n`,
    "superman.lock.json": `${JSON.stringify(
      {
        version: 1,
        pocock: { repo: "mattpocock/skills", sha: "59db609eb1e18aaf59b63284d0e52255aff0c63c", files: {} },
        overlay: { repo: "r3dlex/superman", version, files: {} },
        tools: {},
      },
      null,
      2,
    )}\n`,
    "src/version.ts": `export const RELEASE_VERSION = "${version}";\nexport const RELEASE_VERSION_LINE = \`superman \${RELEASE_VERSION}\\n\`;\n`,
  };
  if (apmText !== undefined) files["apm.yml"] = apmText;
  return files;
}

function toView(files: Record<string, string>, modes: Record<string, string> = {}) {
  const entries = Object.keys(files).map((path) => ({ path, mode: modes[path] ?? "100644" }));
  return createRevisionTreeView(entries, async (path) => files[path]);
}

describe("Ticket 82 Slice 1: metadata-only apm.yml, committed apm.lock.yaml, and release version lockstep", () => {
  test("checked-in repository carries metadata-only root apm.yml synced to canonical plugin.json and committed apm.lock.yaml", () => {
    expect(APM_MANIFEST_PATH).toBe("apm.yml");
    expect(APM_LOCKFILE_PATH).toBe("apm.lock.yaml");

    const canonical = readCanonicalReleaseVersion(REPO_ROOT);
    expect(canonical.ok).toBe(true);
    if (!canonical.ok) return;

    const apmRaw = readFileSync(join(REPO_ROOT, "apm.yml"), "utf8");
    const apmValidated = validateApmManifest(apmRaw, {
      version: canonical.version,
      description: canonical.manifest.description as string,
      author: (canonical.manifest.author as { name: string }).name,
    });
    expect(apmValidated).toEqual({
      ok: true,
      version: canonical.version,
      manifest: {
        name: "superman",
        version: canonical.version,
        description: canonical.manifest.description,
        author: "r3dlex",
        license: "MIT",
      },
      issues: [],
    });

    const lockRaw = readFileSync(join(REPO_ROOT, "apm.lock.yaml"), "utf8");
    const lockValidated = validateRootApmLockfile(lockRaw);
    expect(lockValidated).toStrictEqual({
      ok: true,
      lockfileVersion: "1",
      issues: [],
    });
    expect(Object.hasOwn(lockValidated, "apmVersion")).toBe(false);
  });

  test("validateApmManifest and validateRootApmLockfile reject dependency declarations, unknown fields, bad YAML, and drift", () => {
    expect(parseStrictSemver("10.20.30-0.0a1.alpha-1")).toStrictEqual({
      major: 10,
      minor: 20,
      patch: 30,
      prerelease: "0.0a1.alpha-1",
    });
    expect(parseStrictSemver("0.0.0")).toStrictEqual({ major: 0, minor: 0, patch: 0 });
    expect(parseStrictSemver("1.2.3")).toStrictEqual({ major: 1, minor: 2, patch: 3 });
    expect(parseStrictSemver("100.200.300")).toStrictEqual({ major: 100, minor: 200, patch: 300 });
    expect(parseStrictSemver(["0.1.0"])).toBeUndefined();
    expect(isPositiveIntVersionString(["1"])).toBe(false);
    expect(isPositiveIntVersionString("12")).toBe(true);
    expect(isPositiveIntVersionString("0")).toBe(false);
    expect(parseQuotedYamlScalar('"unclosed')).toEqual({ ok: false, message: "unclosed quoted scalar" });
    expect(parseQuotedYamlScalar('"unclosed\\')).toEqual({
      ok: false,
      message: "unterminated escape in double-quoted scalar",
    });
    for (const badSemver of [
      "x1.0.0",
      "1.0.0x",
      "01.0.0",
      "1.01.0",
      "1.0.01",
      "1.0.0-",
      "1.0.0-a..b",
      "1.0.0-a@b",
      "1.2.3-01",
      "1.2.3-1.02",
    ]) {
      expect(parseStrictSemver(badSemver), badSemver).toBeUndefined();
    }
    const renderedSpecial = renderApmManifest({
      name: "",
      version: "0.1.0",
      description: " leading",
      author: "trailing ",
      license: "MIT",
    });
    expect(renderedSpecial).toContain('name: ""');
    expect(renderedSpecial).toContain('description: " leading"');
    expect(renderedSpecial).toContain('author: "trailing "');
    expect(renderApmManifest({ version: "0.1.0", description: "mid?q", author: "\u001fctrl" })).toContain(
      'description: mid?q\nauthor: "\\u001fctrl"\n',
    );
    expect(renderApmManifest({ version: "0.1.0", description: "del\u007fchar", author: "ok" })).toContain(
      'description: "del\u007fchar"',
    );
    for (const specialScalar of [
      "line1\nline2",
      "bell\u0007char",
      "a,b",
      "a\\b",
      "-leading-dash",
      "?leading-q",
      "true",
      "false",
      "null",
      "~",
      "yes",
      "no",
      "ON",
      "OFF",
      "123",
      "1.5e2",
      "0x10",
      ".inf",
      "-.inf",
      ".nan",
    ]) {
      const rendered = renderApmManifest({ version: "0.1.0", description: specialScalar, author: "r3dlex" });
      expect(rendered, specialScalar).toContain(`description: ${JSON.stringify(specialScalar)}`);
      expect(validateApmManifest(rendered), specialScalar).toMatchObject({
        ok: true,
        manifest: { description: specialScalar },
      });
    }

    expect(
      renderApmManifest({
        version: "0.2.0",
        description: "Guardrails: human-in-the-loop",
        author: "acme:team",
      }),
    ).toBe(
      [
        "name: superman",
        'version: "0.2.0"',
        'description: "Guardrails: human-in-the-loop"',
        'author: "acme:team"',
        "license: MIT",
        "",
      ].join("\n"),
    );

    expect(validateApmManifest("not: [valid").ok).toBe(false);
    expect(validateApmManifest("- item\n").issues).toEqual(["apm.yml must be a YAML mapping"]);
    expect(validateApmManifest("   \n").issues).toEqual(["apm.yml must be a YAML mapping"]);
    expect(validateApmManifest("[1, 2]\n").issues).toEqual(["apm.yml must be a YAML mapping"]);
    expect(validateApmManifest("just-a-scalar\n").issues).toEqual(["apm.yml must be a YAML mapping"]);
    for (const badYaml of [
      "[1, 2\n",
      'name: superman\n\tversion: "0.1.0"\n',
      "---\nname: superman\n",
      "%YAML 1.2\nname: superman\n",
      "  indented: first\n",
      "name: superman\nname: superman\n",
      "name: &anchor superman\n",
      "name: *alias\n",
      "name: !tag superman\n",
      "description: |\n  block\n",
      'version: "0.1.0"#broken\n',
      "version: '0.1.0'#broken\n",
      'version: "unclosed\n',
      'version: "trailing-esc\\',
      'version: "\\u00ZZ"\n',
      "version: 'unclosed\n",
      "name: superman\nbroken-second-line\n",
      "dependencies:\n  - [unclosed\n",
      "dependencies:\n  sub: [unclosed\n",
      "dependencies:\n  mixed\n",
    ]) {
      const parsedBad = validateApmManifest(badYaml);
      expect(parsedBad.ok, badYaml).toBe(false);
      expect(parsedBad.issues[0], badYaml).toMatch(/^apm\.yml is invalid YAML:/u);
    }

    const singleQuotedManifest = [
      "# comment line",
      "name: 'superman'",
      "version: '0.1.0' # inline comment",
      "description: 'it''s metadata-only'",
      "author: r3dlex",
      "license: MIT",
      "",
    ].join("\n");
    expect(validateApmManifest(singleQuotedManifest)).toMatchObject({
      ok: true,
      version: "0.1.0",
      manifest: { description: "it's metadata-only" },
    });

    const withDeps = [
      "name: superman",
      'version: "0.1.0"',
      "description: desc",
      "author: r3dlex",
      "license: MIT",
      "dependencies:",
      "  apm: []",
      "devDependencies: []",
      "targets:",
      "  - claude",
      "",
    ].join("\n");
    const depCheck = validateApmManifest(withDeps);
    expect(depCheck).toEqual({
      ok: false,
      issues: [
        "apm.yml must remain metadata-only and cannot declare dependencies or devDependencies",
        'apm.yml has unsupported non-metadata field "targets"',
      ],
    });

    const badFields = [
      "name: wrong",
      "version: v0.1.0",
      'description: ""',
      'author: "  "',
      "license: Apache-2.0",
      "dev_dependencies: []",
      "",
    ].join("\n");
    const fieldCheck = validateApmManifest(badFields, {
      version: "0.1.0",
      description: "Expected desc",
      author: "r3dlex",
    });
    expect(fieldCheck.issues).toEqual([
      "apm.yml must remain metadata-only and cannot declare dependencies or devDependencies",
      'apm.yml name must be "superman"',
      "apm.yml version must be a valid SemVer string",
      "apm.yml description must be a non-empty string",
      "apm.yml author must be a non-empty string",
      'apm.yml license must be "MIT"',
    ]);

    expect(
      validateApmManifest(renderApmManifest({ version: "0.1.0", description: "Any", author: "anyone" }), {
        version: "0.1.0",
      }).ok,
    ).toBe(true);

    const drifted = validateApmManifest(
      renderApmManifest({ version: "0.2.0", description: "Other desc", author: "someone" }),
      { version: "0.1.0", description: "Expected desc", author: "r3dlex" },
    );
    expect(drifted.ok).toBe(false);
    expect(drifted.issues).toEqual([
      'apm.yml version "0.2.0" disagrees with plugin.json "0.1.0"',
      "apm.yml description disagrees with plugin.json description",
      "apm.yml author disagrees with plugin.json author.name",
    ]);

    expect(replaceApmManifestVersion("name: superman\nversion: 0.1.0\nlicense: MIT\n", "0.2.0")).toBe(
      'name: superman\nversion: "0.2.0"\nlicense: MIT\n',
    );
    const withCommentAndCrlf = [
      "name: superman",
      'version: "0.1.0"   # pinned release  ',
      "description: desc",
      "author: r3dlex",
      "license: MIT",
      "",
    ].join("\r\n");
    expect(replaceApmManifestVersion(withCommentAndCrlf, "0.2.0")).toBe(
      withCommentAndCrlf.replace('"0.1.0"', '"0.2.0"'),
    );
    const spacedColon = [
      "name: superman",
      'version : "0.1.0"',
      "description: desc",
      "author: r3dlex",
      "license: MIT",
      "",
    ].join("\n");
    expect(replaceApmManifestVersion(spacedColon, "0.2.0")).toBe(
      renderApmManifest({ version: "0.2.0", description: "desc", author: "r3dlex" }),
    );
    const multilineScalar = [
      "name: superman",
      'description: "first line',
      'version: 0.1.0"',
      'version: "0.1.0"',
      "author: r3dlex",
      "license: MIT",
      "",
    ].join("\n");
    expect(replaceApmManifestVersion(multilineScalar, "0.2.0")).toBe(
      renderApmManifest({ version: "0.2.0", description: "first line\nversion: 0.1.0", author: "r3dlex" }),
    );

    expect(validateRootApmLockfile("bad: [yaml").ok).toBe(false);
    expect(validateRootApmLockfile("- list\n").issues).toEqual(["apm.lock.yaml must be a YAML mapping"]);
    expect(validateRootApmLockfile('lockfile_version: "4"\napm_version: "0.40.0"\ndependencies: []\n')).toEqual({
      ok: true,
      lockfileVersion: "4",
      apmVersion: "0.40.0",
      issues: [],
    });
    const badLock = validateRootApmLockfile(
      "lockfile_version: 1\napm_version: bad\ndependencies:\n  - name: dep\nextra: true\n",
    );
    expect(badLock.ok).toBe(false);
    expect(badLock.issues).toEqual([
      'apm.lock.yaml has unsupported top-level field "extra"',
      "apm.lock.yaml lockfile_version must be a quoted positive integer version string",
      "apm.lock.yaml apm_version must be a valid SemVer string",
      "apm.lock.yaml must record zero dependencies for metadata-only apm.yml",
    ]);
    expect(validateRootApmLockfile('lockfile_version: "1"\napm_version: 40\ndependencies:\n').issues).toEqual([
      "apm.lock.yaml apm_version must be a valid SemVer string",
      "apm.lock.yaml dependencies must be an array",
    ]);
    expect(validateRootApmLockfile('lockfile_version: "0"\ndependencies: {}\n').issues).toEqual([
      "apm.lock.yaml lockfile_version must be a quoted positive integer version string",
      "apm.lock.yaml dependencies must be an array",
    ]);
    for (const literalName of ["false", "null", "~"]) {
      expect(
        validateApmManifest(`name: ${literalName}\nversion: "0.1.0"\ndescription: d\nauthor: a\nlicense: MIT\n`).issues,
      ).toEqual(['apm.yml name must be "superman"']);
    }
    expect(
      validateApmManifest(
        'name: superman\nversion: "0.1.0"\ndescription: d\nauthor: a\nlicense: MIT\ndependencies:\n  -\n  - # empty\n',
      ).issues,
    ).toEqual(["apm.yml must remain metadata-only and cannot declare dependencies or devDependencies"]);
    expect(
      validateApmManifest(
        'name: superman\nversion: "0.1.0"\ndescription: d\nauthor: a\nlicense: MIT\ndependencies:\n  foo: *alias\n',
      ).issues,
    ).toEqual(['apm.yml is invalid YAML: unsupported YAML construct in "*alias"']);

    for (const smuggledApm of [
      [
        "name: superman",
        "# don't allow dependencies below:",
        "dependencies:",
        "  apm:",
        "    - evil/pkg",
        "# that's all",
        'version: "0.1.0"',
        "description: d",
        "author: a",
        "license: MIT",
        "",
      ].join("\n"),
      [
        "name: superman # don't allow:",
        "dependencies:",
        "  apm:",
        "    - evil/pkg",
        "# that's all",
        'version: "0.1.0"',
        "description: d",
        "author: a",
        "license: MIT",
        "",
      ].join("\n"),
      'name: superman\nversion: "0.1.0"\ndescription: d\nauthor: a\nlicense: MIT\ndevDependencies:\n  apm:\n    - foo/bar\n',
      'name: superman\nversion: "0.1.0"\ndescription: d\nauthor: a\nlicense: MIT\ndependencies: # inline\n  - foo/bar\n',
      'name: superman\nversion: "0.1.0"\ndescription: d\nauthor: a\nlicense: MIT\ndependencies: # empty-block\n',
    ]) {
      expect(validateApmManifest(smuggledApm).issues).toEqual([
        "apm.yml must remain metadata-only and cannot declare dependencies or devDependencies",
      ]);
    }
    for (const smuggledLock of [
      ['lockfile_version: "1"', "# don't allow:", "dependencies:", "  - evil/pkg", "# that's all", ""].join("\n"),
      ['lockfile_version: "1" # don\'t allow:', "dependencies:", "  - evil/pkg", "# that's all", ""].join("\n"),
    ]) {
      expect(validateRootApmLockfile(smuggledLock).issues).toEqual([
        "apm.lock.yaml must record zero dependencies for metadata-only apm.yml",
      ]);
    }

    const apostropheAndPlain = validateApmManifest(
      [
        "# Don't edit manually",
        "name:\tsuperman\t# Don't touch",
        'version: "0.1.0"\t# tab comment',
        "description: Superman's guardrails",
        "author: r3dlex2",
        "license: MIT",
        "",
      ].join("\n"),
    );
    expect(apostropheAndPlain).toEqual({
      ok: true,
      version: "0.1.0",
      manifest: {
        name: "superman",
        version: "0.1.0",
        description: "Superman's guardrails",
        author: "r3dlex2",
        license: "MIT",
      },
      issues: [],
    });
    for (const validPlainDesc of [
      "1st",
      "TrueValue",
      "notTrue",
      "mid-dash",
      "c#sharp",
      "foo:bar",
      "a > b",
      "a&b*c!d",
    ]) {
      const res = validateApmManifest(
        `name: superman\nversion: "0.1.0"\ndescription: ${validPlainDesc}\nauthor: r3dlex\nlicense: MIT\n`,
      );
      expect(res.ok, validPlainDesc).toBe(true);
      if (res.ok) expect(res.manifest.description).toBe(validPlainDesc);
    }
    expect(renderApmManifest({ version: "0.1.0", description: "1st", author: "TrueValue" })).toContain(
      "description: 1st\nauthor: TrueValue\n",
    );
    expect(renderApmManifest({ version: "0.1.0", description: "notTrue", author: "mid-dash" })).toContain(
      "description: notTrue\nauthor: mid-dash\n",
    );
    expect(renderApmManifest({ version: "0.1.0", description: "c#sharp", author: "-dash" })).toContain(
      'description: "c#sharp"\nauthor: "-dash"\n',
    );
    const lineContRes = validateApmManifest(
      'name: superman   \nversion: "0.1.0"   # two-spaces\ndescription: "hello \\\nworld \\"q\\""\nauthor: \'it\'\'s fine\'\nlicense: MIT',
    );
    expect(lineContRes.ok && lineContRes.manifest).toEqual({
      name: "superman",
      version: "0.1.0",
      description: 'hello world "q"',
      author: "it's fine",
      license: "MIT",
    });
    expect(validateApmManifest('name: superman\nversion: "0.1.0"\ndescription: "eof\\').issues).toEqual([
      "apm.yml is invalid YAML: unterminated escape in double-quoted scalar",
    ]);
    expect(validateApmManifest("  name: superman\n").issues).toEqual([
      "apm.yml is invalid YAML: unexpected indentation",
    ]);
    expect(validateApmManifest("  \tname: superman\n").issues).toEqual([
      "apm.yml is invalid YAML: tab indentation is not valid YAML",
    ]);
    expect(validateApmManifest("- a: 1\n").issues).toEqual(["apm.yml must be a YAML mapping"]);
    expect(validateApmManifest("[a, b]   \n").issues).toEqual(["apm.yml must be a YAML mapping"]);
    expect(validateApmManifest("[unclosed   \n").issues).toEqual([
      "apm.yml is invalid YAML: flow sequence is not a YAML mapping",
    ]);
    expect(
      validateApmManifest('name: superman\nversion:\n  - "0.1.0"\ndescription: d\nauthor: a\nlicense: MIT\n').issues,
    ).toEqual(["apm.yml version must be a valid SemVer string"]);
    expect(
      validateApmManifest(
        'name: superman\nversion: "0.1.0"\ndescription: d\nauthor: a\nlicense: MIT\ndependencies:\n  - # *comment\n',
      ).issues,
    ).toEqual(["apm.yml must remain metadata-only and cannot declare dependencies or devDependencies"]);
    expect(
      validateApmManifest('name: superman\nversion: "0.1.0"\ndescription: \u001f\nauthor: \u007f\nlicense: MIT\n')
        .issues,
    ).toEqual(['apm.yml is invalid YAML: unsupported YAML construct in "\u001f"']);
    expect(
      validateApmManifest('name: superman\nversion: "0.1.0"\ndescription: foo\t*alias\nauthor: a\nlicense: MIT\n')
        .issues,
    ).toEqual(['apm.yml is invalid YAML: unsupported YAML construct in "foo\t*alias"']);
    expect(validateRootApmLockfile('lockfile_version: "12"\ndependencies: []\n')).toStrictEqual({
      ok: true,
      lockfileVersion: "12",
      issues: [],
    });
    expect(
      validateRootApmLockfile(
        'lockfile_version:\n  - "1"\napm_version:\n  - "0.40.0"\ndependencies:\n  apm:\n    - x\n',
      ).issues,
    ).toEqual([
      "apm.lock.yaml lockfile_version must be a quoted positive integer version string",
      "apm.lock.yaml apm_version must be a valid SemVer string",
      "apm.lock.yaml dependencies must be an array",
    ]);
    expect(
      replaceApmManifestVersion(
        renderApmManifest({ version: "0.1.0", description: "desc", author: "r3dlex" }),
        "not-semver",
      ),
    ).toBe(renderApmManifest({ version: "not-semver", description: "desc", author: "r3dlex" }));
    expect(
      replaceApmManifestVersion(
        "name: superman\nversion: 0.1.0   # unquoted comment\ndescription: desc\nauthor: r3dlex\nlicense: MIT\n",
        "0.2.0",
      ),
    ).toContain('version: "0.2.0"   # unquoted comment\n');
    expect(
      replaceApmManifestVersion(
        "name: superman\nversion: 0.1.0   \ndescription: desc\nauthor: r3dlex\nlicense: MIT\n",
        "0.2.0",
      ),
    ).toContain('version: "0.2.0"   \n');
    expect(replaceApmManifestVersion('version: "0.1.0 # inner" # outer\n', "0.2.0")).toBe('version: "0.2.0" # outer\n');
    expect(replaceApmManifestVersion("version: '0.1.0 # inner' # outer\n", "0.2.0")).toBe('version: "0.2.0" # outer\n');
    const nospaceCommentRes = validateApmManifest(
      [
        "#\tnote: 'unpaired quote in comment",
        "name: superman",
        'version: "0.1.0"   ',
        'description : "multi\nline"',
        "author: say 'hello #nospace",
        "license: MIT",
        "",
      ].join("\n"),
    );
    expect(nospaceCommentRes).toEqual({
      ok: true,
      version: "0.1.0",
      manifest: {
        name: "superman",
        version: "0.1.0",
        description: "multi\nline",
        author: "say 'hello",
        license: "MIT",
      },
      issues: [],
    });
    expect(
      validateApmManifest('name: superman\nversion: "0.1.0"\ndescription: "a\nb\nc"\nauthor: r3dlex\nlicense: MIT\n'),
    ).toMatchObject({ ok: true, manifest: { description: "a\nb\nc" } });
    for (const infStr of ["Infinity", "+Infinity", "-Infinity"]) {
      const infRes = validateApmManifest(
        `name: superman\nversion: "0.1.0"\ndescription: ${infStr}\nauthor: r3dlex\nlicense: MIT\n`,
      );
      expect(infRes.ok && infRes.manifest.description, infStr).toBe(infStr);
    }
    expect(renderApmManifest({ version: "0.1.0", description: "Infinity", author: "+Infinity" })).toContain(
      "description: Infinity\nauthor: +Infinity\n",
    );
    expect(
      validateApmManifest('name: superman\nversion: "0.1.0"\ndescription: d\nauthor: a\nlicense: MIT\n__proto__: {}\n')
        .issues,
    ).toEqual(['apm.yml has unsupported non-metadata field "__proto__"']);
    expect(
      validateApmManifest(
        'name: superman\nversion: "0.1.0"\ndescription: d\nauthor: a\nlicense: MIT\n__proto__:\n  evil: true\n',
      ).issues,
    ).toEqual(['apm.yml has unsupported non-metadata field "__proto__"']);
    expect(
      validateApmManifest(
        'name: superman\n__proto__: {}\n__proto__: {}\nversion: "0.1.0"\ndescription: d\nauthor: a\nlicense: MIT\n',
      ).issues,
    ).toEqual(['apm.yml is invalid YAML: duplicate key "__proto__"']);
    expect(validateRootApmLockfile('lockfile_version: "1"\ndependencies: []\n__proto__: {}\n').issues).toEqual([
      'apm.lock.yaml has unsupported top-level field "__proto__"',
    ]);
    expect(
      validateRootApmLockfile('lockfile_version: "1"\ndependencies: []\n__proto__:\n  evil: true\n').issues,
    ).toEqual(['apm.lock.yaml has unsupported top-level field "__proto__"']);
    expect(
      validateRootApmLockfile('lockfile_version: "1"\n__proto__: {}\n__proto__: {}\ndependencies: []\n').issues,
    ).toEqual(['apm.lock.yaml is invalid YAML: duplicate key "__proto__"']);

    for (const [unclosedYaml, unclosedMsg] of [
      [
        'name: superman\nversion: "0.1.0"\ndescription : "unclosed\nauthor: a\nlicense: MIT\n',
        "apm.yml is invalid YAML: unclosed quoted scalar",
      ],
      [
        'name: superman\nversion: "0.1.0"\ndescription : "unclosed\\',
        "apm.yml is invalid YAML: unterminated escape in double-quoted scalar",
      ],
      [
        'name: superman\nversion: "0.1.0"\ndescription: d\nauthor: a\nlicense: MIT\ndependencies:\n  - name: "unclosed\n',
        "apm.yml is invalid YAML: unclosed quoted scalar",
      ],
      ['- "unclosed\n', "apm.yml is invalid YAML: unclosed quoted scalar"],
    ] as const) {
      expect(validateApmManifest(unclosedYaml).issues, unclosedYaml).toEqual([unclosedMsg]);
    }
    expect(
      validateApmManifest(
        'name: superman\nversion: "0.1.0"\ndescription: d\nauthor: a\nlicense: MIT\ndependencies:\n  -   name: "multi\nline"\n',
      ).issues,
    ).toEqual(["apm.yml must remain metadata-only and cannot declare dependencies or devDependencies"]);
    expect(
      replaceApmManifestVersion(
        'name: superman\nversion: "0.1.0\\\n"\ndescription: desc\nauthor: r3dlex\nlicense: MIT\n',
        "0.2.0",
      ),
    ).toBe(renderApmManifest({ version: "0.2.0", description: "desc", author: "r3dlex" }));
    expect(replaceApmManifestVersion('version: "0.1.0\\', "0.2.0")).toBe('version: "0.1.0\\');
    expect(replaceApmManifestVersion('version: "0.1.0', "0.2.0")).toBe('version: "0.1.0');
    expect(replaceApmManifestVersion("version: 0.1.0\nversion: 0.1.0\n", "0.2.0")).toBe(
      "version: 0.1.0\nversion: 0.1.0\n",
    );
    const spacedColonWithSingleQuotedMultilineDesc = [
      "name: superman",
      'version : "0.1.0"',
      "description: 'first line",
      'version: "0.1.0"\'',
      "author: r3dlex",
      "license: MIT",
      "",
    ].join("\n");
    expect(replaceApmManifestVersion(spacedColonWithSingleQuotedMultilineDesc, "0.2.0")).toBe(
      renderApmManifest({ version: "0.2.0", description: 'first line\nversion: "0.1.0"', author: "r3dlex" }),
    );
    const spacedColonWithSingleQuotedMultilineAuthor = [
      "name: superman",
      'version : "0.1.0"',
      "description: desc",
      "author: 'r3dlex",
      'version: "0.1.0"\'',
      "license: MIT",
      "",
    ].join("\n");
    expect(replaceApmManifestVersion(spacedColonWithSingleQuotedMultilineAuthor, "0.2.0")).toBe(
      renderApmManifest({ version: "0.2.0", description: "desc", author: 'r3dlex\nversion: "0.1.0"' }),
    );
    expect(validateApmManifest("foo:'bar\nname: superman\n").issues).toEqual([
      'apm.yml is invalid YAML: invalid mapping entry "foo:\'bar"',
    ]);
    expect(validateApmManifest("a@b: 'unpaired\n").issues).toEqual([
      'apm.yml is invalid YAML: invalid mapping entry "a@b: \'unpaired"',
    ]);
    expect(
      validateApmManifest(
        'name: superman\nversion: "0.1.0"\ndescription: d\nauthor: a\nlicense: MIT\ndependencies:\n  - "multi\nline"\n',
      ).issues,
    ).toEqual(["apm.yml must remain metadata-only and cannot declare dependencies or devDependencies"]);
    for (const [badKeyLine, expectedMsg] of [
      [": val\n", 'apm.yml is invalid YAML: invalid mapping entry ": val"'],
      ["a@b: val\n", 'apm.yml is invalid YAML: invalid mapping entry "a@b: val"'],
      ["foo:bar\n", 'apm.yml is invalid YAML: invalid mapping entry "foo:bar"'],
      [
        'name: superman\nversion: "0.1.0"\ndescription: d\nauthor: a\nlicense: MIT\ndependencies:\n  bad@child: 1\n',
        "apm.yml is invalid YAML: invalid nested YAML block",
      ],
    ] as const) {
      expect(validateApmManifest(badKeyLine).issues, badKeyLine).toEqual([expectedMsg]);
    }

    const inlineApostropheVersion = [
      "name: superman",
      'version: "0.1.0" # agent\'s release',
      "description: desc",
      "author: r3dlex",
      "license: MIT",
      "",
    ].join("\n");
    expect(replaceApmManifestVersion(inlineApostropheVersion, "0.2.0")).toContain(
      'version: "0.2.0" # agent\'s release\n',
    );
    const multilineAuthor = [
      "name: superman",
      'author: "r3dlex',
      'version: 0.1.0"',
      'version: "0.1.0"',
      "description: desc",
      "license: MIT",
      "",
    ].join("\n");
    expect(replaceApmManifestVersion(multilineAuthor, "0.2.0")).toBe(
      renderApmManifest({ version: "0.2.0", description: "desc", author: "r3dlex\nversion: 0.1.0" }),
    );

    for (const nonStringLiteral of [
      "True",
      "TRUE",
      "False",
      "FALSE",
      "Null",
      "NULL",
      "~",
      "Yes",
      "No",
      "On",
      "Off",
      "1.5",
      "-0.5",
      ".5",
      "1e3",
      "0x10",
      "0o7",
      "0b10",
      ".inf",
      "+.inf",
      "-.inf",
      ".nan",
    ]) {
      expect(
        validateApmManifest(
          `name: superman\nversion: "0.1.0"\ndescription: ${nonStringLiteral}\nauthor: ${nonStringLiteral}\nlicense: MIT\n`,
        ).issues,
        nonStringLiteral,
      ).toEqual(["apm.yml description must be a non-empty string", "apm.yml author must be a non-empty string"]);
    }

    for (const [badYaml, expectedIssue] of [
      [
        'name: superman\nversion: "0.1.0" junk\ndescription: d\nauthor: a\nlicense: MIT\n',
        "apm.yml is invalid YAML: malformed double-quoted scalar",
      ],
      [
        'name: superman\nversion: "0.1.0"junk #c\ndescription: d\nauthor: a\nlicense: MIT\n',
        "apm.yml is invalid YAML: malformed double-quoted scalar",
      ],
      [
        'name: superman\nversion: "0.1.0"#nospace\ndescription: d\nauthor: a\nlicense: MIT\n',
        "apm.yml is invalid YAML: malformed double-quoted scalar",
      ],
      [
        "name: superman\nversion: '0.1.0' junk\ndescription: d\nauthor: a\nlicense: MIT\n",
        "apm.yml is invalid YAML: malformed single-quoted scalar",
      ],
      [
        "name: superman\nversion: '0.1.0'junk #c\ndescription: d\nauthor: a\nlicense: MIT\n",
        "apm.yml is invalid YAML: malformed single-quoted scalar",
      ],
      [
        "name: superman\nversion: '0.1.0'#nospace\ndescription: d\nauthor: a\nlicense: MIT\n",
        "apm.yml is invalid YAML: malformed single-quoted scalar",
      ],
      [
        'name: superman\nversion: "0.1.0"\ndescription: foo: bar\nauthor: a\nlicense: MIT\n',
        'apm.yml is invalid YAML: unsupported YAML construct in "foo: bar"',
      ],
      [
        'name: superman\nversion: "0.1.0"\ndescription: foo &anchor\nauthor: a\nlicense: MIT\n',
        'apm.yml is invalid YAML: unsupported YAML construct in "foo &anchor"',
      ],
      [
        'name: superman\nversion: "0.1.0"\ndescription: foo *alias\nauthor: a\nlicense: MIT\n',
        'apm.yml is invalid YAML: unsupported YAML construct in "foo *alias"',
      ],
      [
        'name: superman\nversion: "0.1.0"\ndescription: foo !tag\nauthor: a\nlicense: MIT\n',
        'apm.yml is invalid YAML: unsupported YAML construct in "foo !tag"',
      ],
      [
        'name: superman\nversion: "0.1.0"\ndescription: > folded\nauthor: a\nlicense: MIT\n',
        'apm.yml is invalid YAML: unsupported YAML construct in "> folded"',
      ],
      [
        'name: superman\nversion: "0.1.0"\ndescription: | literal\nauthor: a\nlicense: MIT\n',
        'apm.yml is invalid YAML: unsupported YAML construct in "| literal"',
      ],
      [" \tname: superman\n", "apm.yml is invalid YAML: tab indentation is not valid YAML"],
      ["...\nname: superman\n", "apm.yml is invalid YAML: YAML directives and multi-document markers are unsupported"],
      ["---\nname: superman\n", "apm.yml is invalid YAML: YAML directives and multi-document markers are unsupported"],
      [
        "%YAML 1.2\nname: superman\n",
        "apm.yml is invalid YAML: YAML directives and multi-document markers are unsupported",
      ],
      ["123: bad\n", 'apm.yml is invalid YAML: invalid mapping entry "123: bad"'],
      ["name: superman\n123: bad\n", 'apm.yml is invalid YAML: invalid mapping entry "123: bad"'],
      ["bareword\n", "apm.yml must be a YAML mapping"],
      ["-\n", "apm.yml must be a YAML mapping"],
      [
        'name: superman\nversion: "0.1.0"\ndescription: d\nauthor: a\nlicense: MIT\ndependencies:\n  bare invalid line\n',
        "apm.yml is invalid YAML: invalid nested YAML block",
      ],
    ] as const) {
      expect(validateApmManifest(badYaml).issues, badYaml).toEqual([expectedIssue]);
    }
    for (const badLockVer of ["a1", "1a", "0"]) {
      expect(
        validateRootApmLockfile(`lockfile_version: "${badLockVer}"\ndependencies: []\n`).issues,
        badLockVer,
      ).toEqual(["apm.lock.yaml lockfile_version must be a quoted positive integer version string"]);
    }
  });

  test("releaseVersion authority validates, synchronizes, and bundle-verifies apm.yml lockstep", async () => {
    const repo = seedVersionedRepo("0.1.0", true);
    const cleanHost = cleanGitHostForDir(repo);
    expect(validateRepoReleaseVersions(repo).ok).toBe(true);

    const synced = await syncRepoReleaseVersions({ repoRoot: repo, targetVersion: "0.2.0", host: cleanHost });
    expect(synced.ok, synced.issues.join("; ")).toBe(true);
    expect(synced.changed).toContain("apm.yml");
    expect(readFileSync(join(repo, "apm.yml"), "utf8")).toContain('version: "0.2.0"');
    expect(validateRepoReleaseVersions(repo).ok).toBe(true);

    const noopSync = await syncRepoReleaseVersions({ repoRoot: repo, targetVersion: "0.2.0", host: cleanHost });
    expect(noopSync.ok).toBe(true);
    expect(noopSync.changed).toEqual([]);

    writeFileSync(
      join(repo, "apm.yml"),
      renderApmManifest({
        version: "0.9.0",
        description: "Superman overlay skills for human-in-the-loop agent guardrails.",
        author: "r3dlex",
      }),
      "utf8",
    );
    const driftedRepo = validateRepoReleaseVersions(repo);
    expect(driftedRepo.ok).toBe(false);
    expect(driftedRepo.issues).toContain('apm.yml version "0.9.0" disagrees with plugin.json "0.2.0"');

    const refusedUpdate = await syncRepoReleaseVersions({ repoRoot: repo, targetVersion: "0.3.0", host: cleanHost });
    expect(refusedUpdate.ok).toBe(false);
    expect(refusedUpdate.issues).toEqual([
      "refusing version update: repository derived versions diverge from plugin.json",
    ]);

    writeFileSync(
      join(repo, "apm.yml"),
      renderApmManifest({
        version: "0.2.0",
        description: "Superman overlay skills for human-in-the-loop agent guardrails.",
        author: "r3dlex",
      }),
      "utf8",
    );
    writeJson(join(repo, "plugin.json"), renderRootPluginManifest({ version: "0.3.0" }));
    const resynced = await syncRepoReleaseVersions({ repoRoot: repo, host: cleanHost });
    expect(resynced.ok, resynced.issues.join("; ")).toBe(true);
    expect(resynced.changed).toContain("apm.yml");

    writeFileSync(
      join(repo, "apm.yml"),
      renderApmManifest({ version: "0.3.0", description: "Wrong desc", author: "wrong-author" }),
      "utf8",
    );
    const metaDrifted = validateRepoReleaseVersions(repo);
    expect(metaDrifted.issues).toContain("apm.yml description disagrees with plugin.json description");
    expect(metaDrifted.issues).toContain("apm.yml author disagrees with plugin.json author.name");

    writeFileSync(join(repo, "apm.yml"), "bad: [yaml\n", "utf8");
    expect(validateRepoReleaseVersions(repo).issues.some((i) => i.includes("apm.yml is invalid YAML"))).toBe(true);

    const noApmRepo = seedVersionedRepo("0.1.0", false);
    expect(validateRepoReleaseVersions(noApmRepo).ok).toBe(true);

    const brokenCanonicalRepo = seedVersionedRepo("0.1.0", true);
    writeFileSync(join(brokenCanonicalRepo, "plugin.json"), "{bad\n", "utf8");
    expect(validateRepoReleaseVersions(brokenCanonicalRepo).issues).toContain("plugin.json is invalid JSON");

    rmSync(join(repo, "apm.yml"));
    symlinkSync(join(repo, "package.json"), join(repo, "apm.yml"));
    expect(validateRepoReleaseVersions(repo).issues.some((i) => i.includes("symlink"))).toBe(true);

    const sourceCheck = validateSourceTreeReleaseVersion(REPO_ROOT, RELEASE_VERSION, "r3dlex/superman", "r3dlex");
    expect(sourceCheck.ok, sourceCheck.issues.join("; ")).toBe(true);

    const policy = structuredClone(loadReleasePolicy(REPO_ROOT));
    policy.manifest.allowlist.sourceArchive.exact.push("plugin.json", "apm.yml");
    policy.manifest.allowlist.sourceArchive.required.push("plugin.json", "apm.yml");
    const bundle = assembleSourceBundle({
      policy,
      version: RELEASE_VERSION,
      sourceRoot: REPO_ROOT,
      overlaySkills: ["ship", "adr-rule"],
    });
    const extractedDir = makeTempDir("superman-apm-bundle-");
    const opts = { policy, kind: "source" as const, overlaySkills: ["ship", "adr-rule"] };
    expect(extractVerifiedTarGz(bundle.tarGz, extractedDir, opts).ok).toBe(true);

    writeFileSync(
      join(extractedDir, "apm.yml"),
      renderApmManifest({
        version: DRIFTED_APM_BUNDLE_VERSION,
        description: "Drifted bundle description",
        author: "other-author",
      }),
      "utf8",
    );
    expect(verifyExtractedBundleTree(extractedDir, opts).issues).toEqual([
      `apm.yml version "${DRIFTED_APM_BUNDLE_VERSION}" disagrees with plugin.json "${RELEASE_VERSION}"`,
      "apm.yml description disagrees with plugin.json description",
      "apm.yml author disagrees with plugin.json author.name",
    ]);
    writeFileSync(join(extractedDir, "apm.yml"), "bad: [yaml\n", "utf8");
    expect(
      verifyExtractedBundleTree(extractedDir, opts).issues.some((i) => i.includes("apm.yml is invalid YAML")),
    ).toBe(true);
    writeFileSync(join(extractedDir, "plugin.json"), "{broken\n", "utf8");
    writeFileSync(
      join(extractedDir, "apm.yml"),
      renderApmManifest({ version: "0.1.0", description: "d", author: "a", license: "Apache-2.0" }),
      "utf8",
    );
    const brokenRootAndApmIssues = verifyExtractedBundleTree(extractedDir, opts).issues;
    expect(brokenRootAndApmIssues).toContain("plugin.json is invalid JSON");
    expect(brokenRootAndApmIssues).toContain('apm.yml license must be "MIT"');
  });

  test("versionBump transition and atomic version-field allowance enforce apm.yml lockstep on ticket and chore/skills PRs", async () => {
    const apm010 = renderApmManifest({
      version: "0.1.0",
      description: "Superman overlay skills for human-in-the-loop agent guardrails.",
      author: "r3dlex",
    });
    const apm020 = renderApmManifest({
      version: "0.2.0",
      description: "Superman overlay skills for human-in-the-loop agent guardrails.",
      author: "r3dlex",
    });
    const base = toView(buildTreeFiles("0.1.0", apm010));
    const goodHead = toView(buildTreeFiles("0.2.0", apm020));
    const decl = parseVersionBumpDeclaration("Version-Bump: minor\nRationale: adds capability.\n");

    const okTransition = await evaluateReleaseVersionTransition({ base, head: goodHead, declaration: decl });
    expect(okTransition).toMatchObject({ applicable: true, ok: true, derivedSynced: true });

    const staleApmHead = toView(buildTreeFiles("0.2.0", apm010));
    const staleTransition = await evaluateReleaseVersionTransition({ base, head: staleApmHead, declaration: decl });
    expect(staleTransition).toMatchObject({ applicable: true, ok: false });
    expect((staleTransition as { issues: string[] }).issues).toContain(
      'head apm.yml version "0.1.0" disagrees with plugin.json "0.2.0"',
    );

    const deletedApmHead = toView(buildTreeFiles("0.2.0"));
    const deletedTransition = await evaluateReleaseVersionTransition({ base, head: deletedApmHead, declaration: decl });
    expect(deletedTransition).toMatchObject({ applicable: true, ok: false });
    expect((deletedTransition as { issues: string[] }).issues).toContain("head apm.yml is missing");

    const aliasHead = toView({ ...buildTreeFiles("0.2.0", apm020), "APM.yml": apm020 });
    const aliasAllowance = await evaluateAtomicVersionFieldAllowance({
      base,
      head: aliasHead,
      changedFiles: ["APM.yml"],
      prKind: "ticket",
    });
    expect(aliasAllowance.findings).toContainEqual({
      file: "apm.yml",
      message: "G4: head APM.yml is a case/Unicode alias of apm.yml",
    });

    const baseAlias = toView({ ...buildTreeFiles("0.1.0", apm010), "APM.yml": apm010 });
    const baseAliasAllowance = await evaluateAtomicVersionFieldAllowance({
      base: baseAlias,
      head: goodHead,
      changedFiles: ["src/a.ts"],
      prKind: "ticket",
    });
    expect(baseAliasAllowance.findings).toContainEqual({
      file: "apm.yml",
      message: "G4: base APM.yml is a case/Unicode alias of apm.yml",
    });

    const introducedApmTransition = await evaluateReleaseVersionTransition({
      base: toView(buildTreeFiles("0.1.0")),
      head: goodHead,
      declaration: decl,
    });
    expect(introducedApmTransition).toMatchObject({ applicable: true, ok: true, derivedSynced: true });
    const introducedApmAllowance = await evaluateAtomicVersionFieldAllowance({
      base: toView(buildTreeFiles("0.1.0")),
      head: goodHead,
      changedFiles: [...Object.keys(buildTreeFiles("0.2.0", apm020))],
      prKind: "ticket",
    });
    expect(introducedApmAllowance.findings).toEqual([]);
    expect(introducedApmAllowance.exemptedPaths.has("apm.yml")).toBe(false);

    const staleApmAllowance = await evaluateAtomicVersionFieldAllowance({
      base,
      head: staleApmHead,
      changedFiles: [...Object.keys(buildTreeFiles("0.2.0", apm010))],
      prKind: "ticket",
    });
    expect(staleApmAllowance.findings).toContainEqual({
      file: "apm.yml",
      message: 'G4: head apm.yml version "0.1.0" disagrees with plugin.json "0.2.0"',
    });

    for (const prKind of ["ticket", "chore-skills"] as const) {
      const noApmAllowance = await evaluateAtomicVersionFieldAllowance({
        base: toView(buildTreeFiles("0.1.0")),
        head: toView(buildTreeFiles("0.2.0")),
        changedFiles: [...Object.keys(buildTreeFiles("0.2.0"))],
        prKind,
      });
      expect(noApmAllowance.findings).toEqual([]);
      expect(noApmAllowance.exemptedPaths.has("apm.yml")).toBe(false);
    }

    const ticketAllowance = await evaluateAtomicVersionFieldAllowance({
      base,
      head: goodHead,
      changedFiles: [...Object.keys(buildTreeFiles("0.2.0", apm020))],
      prKind: "ticket",
    });
    expect(ticketAllowance.findings).toEqual([]);
    expect(ticketAllowance.exemptedPaths.has("apm.yml")).toBe(true);

    const choreAllowance = await evaluateAtomicVersionFieldAllowance({
      base,
      head: goodHead,
      changedFiles: [...Object.keys(buildTreeFiles("0.2.0", apm020))],
      prKind: "chore-skills",
    });
    expect(choreAllowance.findings).toEqual([]);
    expect(choreAllowance.exemptedPaths.has("apm.yml")).toBe(true);

    const deletedAllowance = await evaluateAtomicVersionFieldAllowance({
      base,
      head: deletedApmHead,
      changedFiles: [...Object.keys(buildTreeFiles("0.2.0", apm020))],
      prKind: "ticket",
    });
    expect(deletedAllowance.findings).toContainEqual({
      file: "apm.yml",
      message: "G4: apm.yml cannot be deleted",
    });

    const symlinkApmHead = toView(buildTreeFiles("0.2.0", apm020), { "apm.yml": "120000" });
    const symlinkTransition = await evaluateReleaseVersionTransition({ base, head: symlinkApmHead, declaration: decl });
    expect(symlinkTransition).toMatchObject({ applicable: true, ok: false });

    const prereleaseBrokenCanonical = toView({
      ...buildTreeFiles("0.2.0", renderApmManifest({ version: "0.2.0-rc.1", description: "d", author: "r3dlex" })),
      "plugin.json": "{bad",
    });
    const prereleaseTransition = await evaluateReleaseVersionTransition({
      base,
      head: prereleaseBrokenCanonical,
      declaration: decl,
    });
    expect(prereleaseTransition).toMatchObject({ applicable: true, ok: false });
    expect((prereleaseTransition as { issues: string[] }).issues.some((i) => i.includes("stable SemVer"))).toBe(true);

    const changedDescManifest = { ...renderRootPluginManifest({ version: "0.2.0" }), description: "Changed desc" };
    const changedDescApm = renderApmManifest({ version: "0.2.0", description: "Changed desc", author: "r3dlex" });
    const changedDescHead = toView({
      ...buildTreeFiles("0.2.0", changedDescApm),
      "plugin.json": `${JSON.stringify(changedDescManifest, null, 2)}\n`,
      ".claude-plugin/plugin.json": `${JSON.stringify(
        {
          name: "superman",
          version: "0.2.0",
          description: "Changed desc",
          author: { name: "r3dlex" },
          repository: "https://github.com/r3dlex/superman",
          license: "MIT",
        },
        null,
        2,
      )}\n`,
      ".codex-plugin/plugin.json": `${JSON.stringify(
        {
          name: "superman",
          version: "0.2.0",
          description: "Changed desc",
          skills: "./skills/",
        },
        null,
        2,
      )}\n`,
    });
    for (const prKind of ["ticket", "chore-skills"] as const) {
      const descAllowance = await evaluateAtomicVersionFieldAllowance({
        base,
        head: changedDescHead,
        changedFiles: [...Object.keys(buildTreeFiles("0.2.0", changedDescApm))],
        prKind,
      });
      expect(
        descAllowance.findings.some(
          (f) => f.file === "apm.yml" && f.message.includes("may only change the version field"),
        ),
      ).toBe(true);
    }

    const baseSha = "1".repeat(40);
    const headSha = "2".repeat(40);
    const baseRevFiles = {
      ...buildTreeFiles("0.1.0", apm010),
      "skills/ship/SKILL.md": "---\nname: ship\n---\nBase.\n",
    };
    const headRevFiles = {
      ...buildTreeFiles("0.1.1", replaceApmManifestVersion(apm010, "0.1.1")),
      "skills/ship/SKILL.md": "---\nname: ship\n---\nUpdated.\n",
    };
    const policy = await evaluatePathPolicy({
      cwd: REPO_ROOT,
      baseSha,
      candidateSha: headSha,
      branch: "chore/skills-bump",
      target: { host: virtualRevisionGitHost({ [baseSha]: baseRevFiles, [headSha]: headRevFiles }) },
    });
    expect(policy.status, JSON.stringify(policy.findings)).toBe("pass");
  });
});

function makeApmPackageFixture(
  overrides: {
    version?: string;
    extraFiles?: Record<string, string>;
    omitFiles?: readonly string[];
    lockOverlayMismatch?: boolean;
    toolAssets?: Record<string, unknown>;
  } = {},
): string {
  const version = overrides.version ?? "0.1.0";
  const dir = makeTempDir("superman-g14-pkg-");
  const shipBody = "---\nname: ship\ndescription: Ship workflow.\n---\nShip instructions.\n";
  const adrBody = "---\nname: adr-rule\ndescription: ADR rule workflow.\n---\nADR instructions.\n";
  writeJson(join(dir, "plugin.json"), renderRootPluginManifest({ version }));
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
    overlay: {
      repo: "r3dlex/superman",
      version,
      files: {
        "skills/adr-rule/SKILL.md": sha256Bytes(Buffer.from(adrBody, "utf8")),
        "skills/ship/SKILL.md": overrides.lockOverlayMismatch
          ? `sha256-${"0".repeat(64)}`
          : sha256Bytes(Buffer.from(shipBody, "utf8")),
      },
    },
    tools: {},
  });
  writeFileSync(
    join(dir, "apm.yml"),
    renderApmManifest({
      version,
      description: "Superman overlay skills for human-in-the-loop agent guardrails.",
      author: "r3dlex",
    }),
    "utf8",
  );
  writeFileSync(join(dir, "apm.lock.yaml"), 'lockfile_version: "1"\ndependencies: []\n', "utf8");
  mkdirSync(join(dir, "skills", "ship"), { recursive: true });
  mkdirSync(join(dir, "skills", "adr-rule"), { recursive: true });
  writeFileSync(join(dir, "skills", "ship", "SKILL.md"), shipBody, "utf8");
  writeFileSync(join(dir, "skills", "adr-rule", "SKILL.md"), adrBody, "utf8");
  writeFileSync(join(dir, "AGENTS.md"), "# Agent Rules\nClean non-generated file.\n", "utf8");
  if (overrides.toolAssets) {
    writeJson(join(dir, ".superman", "ci", "tool-assets.json"), overrides.toolAssets);
  }
  for (const rel of overrides.omitFiles ?? []) {
    rmSync(join(dir, ...rel.split("/")), { recursive: true, force: true });
  }
  for (const [rel, text] of Object.entries(overrides.extraFiles ?? {})) {
    const full = join(dir, ...rel.split("/"));
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, text, "utf8");
  }
  return dir;
}

type FakeApmBehavior = {
  versionOutput?: string;
  versionStatus?: number;
  missingBinary?: boolean;
  frozenStatus?: number;
  frozenThrowNotFound?: boolean;
  mutateRootLockOnFrozen?: boolean;
  deleteRootLockOnFrozen?: boolean;
  createDeployedOnFrozen?: boolean;
  createEmptyDotApmOnFrozen?: boolean;
  createEmptyApmModulesOnFrozen?: boolean;
  createNonEmptyApmModulesOnFrozen?: boolean;
  createFileApmModulesOnFrozen?: boolean;
  auditOutput?: string;
  auditStatus?: number;
  auditThrowNotFound?: boolean;
  compileStatus?: number;
  compileDriftFile?: { rel: string; content: string };
  compileModifyFile?: { rel: string; content: string };
  compileEmptyDir?: string;
  compileDeleteFile?: string;
  compileSymlink?: boolean;
  packStatus?: number;
  packNoop?: boolean;
  packDeleteManifest?: boolean;
  packSymlinkManifest?: boolean;
  packTouchExtraManifests?: readonly string[];
  requireNestedCoverageDocOnPack?: boolean;
  installAllDiscoveredSkills?: boolean;
  packRawContent?: string;
  packVersionOverride?: string;
  packNameOverride?: string;
  packAuthorString?: string;
  packDescriptionOverride?: string;
  packLicenseOverride?: string;
  packMinimalFieldsOnly?: boolean;
  consumerStatusByTarget?: Partial<Record<string, number>>;
  skipTarget?: string;
  skipSkillOnTarget?: { target: string; skill: string };
  packageTypeOverride?: string;
  consumerVersionOverride?: string;
  omitConsumerDepVersion?: boolean;
  recordParentSkillDirInDeployedFiles?: boolean;
  symlinkAncestorSkillRootOnTarget?: string;
  symlinkLeafSkillOnTarget?: string;
  symlinkHashTargetOnTarget?: string;
  inRootAncestorSymlinkHashOnTarget?: string;
  dotSlashHashPathOnTarget?: string;
  dirHashTargetOnTarget?: string;
  brokenCrossTargetParentSymlinkOnTarget?: string;
  fileCrossTargetParentOnTarget?: string;
  tamperHashOnTarget?: string;
  tamperLockHashOnTarget?: string;
  badContentHashOnTarget?: string;
  missingConsumerLockOnTarget?: string;
  rawConsumerLockOnTarget?: { target: string; yaml: string };
  nonRegularSkillOnTarget?: string;
  omitSkillFromDeployedListOnTarget?: string;
  missingDeployedFileEntryOnTarget?: string;
  duplicateCrossTargetOnTarget?: string;
  duplicateSameTargetRootsOnTarget?: string;
  symlinkAltTargetRootOnTarget?: string;
};

function targetDeployRoot(target: string): string {
  if (target === "claude") return ".claude/skills";
  if (target === "opencode") return ".opencode/skills";
  if (target === "copilot") return ".github/skills";
  return ".agents/skills";
}

function fakeApmReply(call: Call, behavior: FakeApmBehavior = {}): Reply {
  if (behavior.missingBinary) return { throwNotFound: true };
  const args = call.args;
  const cwd = call.cwd ?? process.cwd();
  if (args[0] === "--version") {
    return {
      status: behavior.versionStatus ?? 0,
      stdout: behavior.versionOutput ?? "apm, version 0.40.0\n",
    };
  }
  if (args[0] === "install" && args[1] === "--frozen") {
    if (behavior.frozenThrowNotFound) return { throwNotFound: true };
    if (existsSync(join(cwd, ".git")) || existsSync(join(cwd, "node_modules"))) {
      return { status: 2, stderr: "excluded workspace root leaked into packageWorkDir\n" };
    }
    if (behavior.frozenStatus && behavior.frozenStatus !== 0) {
      return { status: behavior.frozenStatus, stdout: "   \n", stderr: "" };
    }
    if (behavior.mutateRootLockOnFrozen) {
      writeFileSync(join(cwd, "apm.lock.yaml"), 'lockfile_version: "1"\ndependencies:\n  - name: drift\n', "utf8");
    }
    if (behavior.deleteRootLockOnFrozen) {
      rmSync(join(cwd, "apm.lock.yaml"), { force: true });
    }
    if (behavior.createDeployedOnFrozen) {
      mkdirSync(join(cwd, ".claude", "skills", "ship"), { recursive: true });
      writeFileSync(join(cwd, ".claude", "skills", "ship", "SKILL.md"), "rogue\n", "utf8");
    }
    if (behavior.createEmptyDotApmOnFrozen) {
      mkdirSync(join(cwd, ".apm"), { recursive: true });
    }
    if (behavior.createEmptyApmModulesOnFrozen) {
      mkdirSync(join(cwd, "apm_modules"), { recursive: true });
    }
    if (behavior.createNonEmptyApmModulesOnFrozen) {
      mkdirSync(join(cwd, "apm_modules", "nested"), { recursive: true });
    }
    if (behavior.createFileApmModulesOnFrozen) {
      writeFileSync(join(cwd, "apm_modules"), "regular-file\n", "utf8");
    }
    return { status: behavior.frozenStatus ?? 0, stdout: "Frozen install complete.\n" };
  }
  if (args[0] === "audit" && args.includes("--ci")) {
    if (behavior.auditThrowNotFound) return { throwNotFound: true };
    const defaultAudit = JSON.stringify({
      schema_version: 1,
      passed: true,
      checks: [
        { name: "lockfile-consistency", passed: true, message: "lockfile matches apm.yml" },
        { name: "context-drift", passed: true, message: "no uncommitted drift" },
      ],
    });
    return {
      status: behavior.auditStatus ?? 0,
      stdout: behavior.auditOutput ?? `${defaultAudit}\n`,
    };
  }
  if (args[0] === "compile") {
    if (behavior.compileDriftFile) {
      const targetPath = join(cwd, ...behavior.compileDriftFile.rel.split("/"));
      mkdirSync(dirname(targetPath), { recursive: true });
      writeFileSync(targetPath, behavior.compileDriftFile.content, "utf8");
    }
    if (behavior.compileModifyFile) {
      const modPath = join(cwd, ...behavior.compileModifyFile.rel.split("/"));
      writeFileSync(modPath, behavior.compileModifyFile.content, "utf8");
    }
    if (behavior.compileEmptyDir) {
      mkdirSync(join(cwd, ...behavior.compileEmptyDir.split("/")), { recursive: true });
    }
    if (behavior.compileDeleteFile) {
      rmSync(join(cwd, ...behavior.compileDeleteFile.split("/")), { force: true });
    }
    if (behavior.compileSymlink) {
      symlinkSync(join(cwd, "apm.yml"), join(cwd, "rogue-link"));
    }
    return { status: behavior.compileStatus ?? 0, stdout: "Compile complete.\n" };
  }
  if (args[0] === "pack" && args.includes("--force")) {
    if (behavior.requireNestedCoverageDocOnPack && !existsSync(join(cwd, "docs", "node_modules", "note.md"))) {
      return { status: 2, stderr: "missing nested docs/node_modules/note.md\n" };
    }
    if (behavior.packDeleteManifest) {
      rmSync(join(cwd, "plugin.json"), { force: true });
      return { status: 0, stdout: "Packed (deleted manifest).\n" };
    }
    if (behavior.packSymlinkManifest) {
      rmSync(join(cwd, "plugin.json"), { force: true });
      symlinkSync(join(cwd, "apm.yml"), join(cwd, "plugin.json"));
      return { status: 0, stdout: "Packed (symlinked manifest).\n" };
    }
    if (!behavior.packNoop) {
      const outManifest = join(cwd, "plugin.json");
      if (behavior.packRawContent !== undefined) {
        writeFileSync(outManifest, behavior.packRawContent, "utf8");
      } else {
        const apmRaw = readFileSync(join(cwd, "apm.yml"), "utf8");
        const parsed = validateApmManifest(apmRaw);
        const version = behavior.packVersionOverride ?? (parsed.ok ? parsed.version : "0.1.0");
        const name = behavior.packNameOverride ?? "superman";
        const packedManifest = behavior.packMinimalFieldsOnly
          ? { name, version }
          : {
              name,
              version,
              description: behavior.packDescriptionOverride ?? (parsed.ok ? parsed.manifest.description : "desc"),
              author:
                behavior.packAuthorString !== undefined
                  ? behavior.packAuthorString
                  : { name: parsed.ok ? parsed.manifest.author : "r3dlex" },
              license: behavior.packLicenseOverride ?? "MIT",
            };
        writeFileSync(outManifest, `${JSON.stringify(packedManifest, null, 2)}\n`, "utf8");
      }
      const future = new Date(Date.now() + 10_000);
      utimesSync(outManifest, future, future);
      for (const extraRel of behavior.packTouchExtraManifests ?? []) {
        utimesSync(join(cwd, ...extraRel.split("/")), future, future);
      }
    }
    return { status: behavior.packStatus ?? 0, stdout: "Packed plugin.\n" };
  }
  if (args[0] === "install" && args[1] === "--target") {
    const target = args[2] ?? "";
    if (!existsSync(join(cwd, "apm.yml"))) {
      return { status: 2, stderr: "missing consumer apm.yml\n" };
    }
    const forcedStatus = behavior.consumerStatusByTarget?.[target];
    if (forcedStatus !== undefined && forcedStatus !== 0) {
      return { status: forcedStatus, stderr: `install failed for ${target}\n` };
    }
    const pkgDir = resolve(cwd, "../../package");
    const hasDepBlock = readFileSync(join(pkgDir, "apm.yml"), "utf8").includes("dependencies:");
    const hasDotApm = existsSync(join(pkgDir, ".apm"));
    const detectedPkgType = behavior.packageTypeOverride ?? (hasDepBlock || hasDotApm ? "apm_package" : "agent_plugin");
    const canonical = readCanonicalReleaseVersion(pkgDir);
    const pkgVersion = behavior.consumerVersionOverride ?? (canonical.ok ? canonical.version : "0.1.0");
    const deployBase = targetDeployRoot(target);
    const deployedFiles: string[] = [];
    const deployedHashes: Record<string, string> = {};
    if (behavior.fileCrossTargetParentOnTarget === target) {
      writeFileSync(join(cwd, target === "claude" ? ".agents" : ".claude"), "not-a-dir\n", "utf8");
    }
    if (behavior.brokenCrossTargetParentSymlinkOnTarget === target) {
      symlinkSync("./nonexistent-cross-target", join(cwd, target === "claude" ? ".agents" : ".claude"));
    }
    if (behavior.symlinkAncestorSkillRootOnTarget === target) {
      mkdirSync(dirname(join(cwd, ...deployBase.split("/"))), { recursive: true });
      symlinkSync(join(pkgDir, "skills"), join(cwd, ...deployBase.split("/")));
      deployedFiles.push(`${deployBase}/adr-rule/SKILL.md`, `${deployBase}/ship/SKILL.md`);
    } else if (behavior.skipTarget !== target) {
      const skillNames = behavior.installAllDiscoveredSkills
        ? readdirSync(join(pkgDir, "skills"))
        : ["adr-rule", "ship"];
      for (const skillName of skillNames) {
        if (behavior.skipSkillOnTarget?.target === target && behavior.skipSkillOnTarget.skill === skillName) {
          continue;
        }
        const srcSkill = join(pkgDir, "skills", skillName, "SKILL.md");
        if (!existsSync(srcSkill)) continue;
        const rawBytes = readFileSync(srcSkill);
        const writtenBytes =
          behavior.tamperHashOnTarget === target ? Buffer.from("tampered-skill-bytes\n", "utf8") : rawBytes;
        const relSkillPath = `${deployBase}/${skillName}/SKILL.md`;
        const fullDest = join(cwd, ...relSkillPath.split("/"));
        if (behavior.nonRegularSkillOnTarget === target && skillName === "ship") {
          mkdirSync(fullDest, { recursive: true });
        } else if (behavior.symlinkLeafSkillOnTarget === target && skillName === "ship") {
          mkdirSync(dirname(fullDest), { recursive: true });
          symlinkSync(srcSkill, fullDest);
        } else {
          mkdirSync(dirname(fullDest), { recursive: true });
          writeFileSync(fullDest, writtenBytes);
        }
        if (behavior.omitSkillFromDeployedListOnTarget === target && skillName === "ship") {
          const placeholder = join(cwd, "README.md");
          writeFileSync(placeholder, "placeholder\n", "utf8");
          deployedFiles.push("README.md");
        } else {
          const recordedEntry =
            behavior.recordParentSkillDirInDeployedFiles && skillName === "ship"
              ? `${deployBase}/${skillName}`
              : relSkillPath;
          deployedFiles.push(recordedEntry);
          const lockHex = behavior.tamperLockHashOnTarget === target ? "f".repeat(64) : sha256Hex(writtenBytes);
          deployedHashes[relSkillPath] = `sha256:${lockHex}`;
        }
        if (behavior.symlinkHashTargetOnTarget === target && skillName === "ship") {
          symlinkSync(srcSkill, join(cwd, "linked-hash.md"));
          deployedHashes["linked-hash.md"] = `sha256:${sha256Hex(rawBytes)}`;
        }
        if (behavior.inRootAncestorSymlinkHashOnTarget === target && skillName === "ship") {
          symlinkSync(join(cwd, ...deployBase.split("/")), join(cwd, "inroot-alias"));
          deployedHashes["inroot-alias/ship/SKILL.md"] = `sha256:${sha256Hex(writtenBytes)}`;
        }
        if (behavior.dotSlashHashPathOnTarget === target && skillName === "ship") {
          deployedHashes[`./${relSkillPath}`] = `sha256:${sha256Hex(writtenBytes)}`;
        }
        if (behavior.dirHashTargetOnTarget === target && skillName === "ship") {
          deployedHashes[`${deployBase}/ship`] = `sha256:${sha256Hex(writtenBytes)}`;
        }
        if (behavior.duplicateCrossTargetOnTarget === target) {
          const crossRoot = target === "claude" ? ".agents/skills" : ".claude/skills";
          const crossDest = join(cwd, crossRoot, skillName, "SKILL.md");
          mkdirSync(dirname(crossDest), { recursive: true });
          writeFileSync(crossDest, writtenBytes);
        }
        if (behavior.duplicateSameTargetRootsOnTarget === target && target !== "claude") {
          const altRoot = target === "codex" ? ".codex/skills" : ".agents/skills";
          const altDest = join(cwd, altRoot, skillName, "SKILL.md");
          mkdirSync(dirname(altDest), { recursive: true });
          writeFileSync(altDest, writtenBytes);
        }
        if (behavior.symlinkAltTargetRootOnTarget === target && target === "opencode" && skillName === "ship") {
          const altDest = join(cwd, ".agents/skills", skillName, "SKILL.md");
          mkdirSync(dirname(altDest), { recursive: true });
          symlinkSync(srcSkill, altDest);
        }
      }
    }
    if (behavior.missingDeployedFileEntryOnTarget === target) {
      deployedFiles.push(`${deployBase}/ghost/SKILL.md`);
    }
    if (behavior.rawConsumerLockOnTarget?.target === target) {
      writeFileSync(join(cwd, "apm.lock.yaml"), behavior.rawConsumerLockOnTarget.yaml, "utf8");
    } else if (behavior.missingConsumerLockOnTarget !== target) {
      const contentHash =
        behavior.badContentHashOnTarget === target
          ? "invalid-hash"
          : `sha256:${sha256Hex(readFileSync(join(pkgDir, "plugin.json")))}`;
      const hashLines = Object.entries(deployedHashes)
        .map(([k, v]) => `      ${k}: ${v}`)
        .join("\n");
      const fileLines = deployedFiles.map((f) => `      - ${f}`).join("\n");
      const lockYaml = [
        'lockfile_version: "4"',
        'apm_version: "0.40.0"',
        "dependencies:",
        "  - repo_url: _local/superman",
        ...(target === "copilot" ? [] : ["    name: superman"]),
        ...(behavior.omitConsumerDepVersion ? [] : [`    version: ${JSON.stringify(pkgVersion)}`]),
        `    package_type: ${detectedPkgType}`,
        `    content_hash: ${contentHash}`,
        deployedFiles.length > 0 ? `    deployed_files:\n${fileLines}` : "    deployed_files: []",
        ...(behavior.nonRegularSkillOnTarget === target
          ? []
          : [
              Object.keys(deployedHashes).length > 0
                ? `    deployed_file_hashes:\n${hashLines}`
                : "    deployed_file_hashes: {}",
            ]),
        "",
      ].join("\n");
      writeFileSync(join(cwd, "apm.lock.yaml"), lockYaml, "utf8");
    }
    return { status: 0, stdout: `Installed superman for ${target}.\n` };
  }
  return { status: 1, stderr: `unexpected apm args: ${args.join(" ")}\n` };
}

function buildFakeApmResponder(behavior: FakeApmBehavior = {}) {
  return responderHost([
    [
      (call) => call.program === "apm" || call.program.endsWith("/apm") || call.program.endsWith("\\apm"),
      (c) => fakeApmReply(c, behavior),
    ],
  ]);
}

function makeDirectG14Ctx(
  root: string,
  host: DirectGateContext["host"],
  overrides: Partial<DirectGateContext> & { evaluatedSha?: string } = {},
): DirectGateContext {
  const ctx = {
    root,
    scanRoot: root,
    baseSha: "1".repeat(40),
    evaluatedSha: "2".repeat(40),
    stage: "pre-pr" as const,
    leg: "linux-x64" as const,
    host,
    env: { PATH: "/usr/bin" },
    now: () => new Date("2026-12-25T00:00:00.000Z"),
    tools: { apm: "0.40.0" },
    g11Delegations: [],
    gateDeclarations: [],
    ...overrides,
  };
  return ctx;
}

function makeValidApmToolAssets(
  version = "0.40.0",
  status: "accepted" | "candidate" = "accepted",
  omitLegs: readonly string[] = [],
): Record<string, unknown> {
  const sha = "a".repeat(64);
  const entry: Record<string, unknown> = {
    version,
    status,
    approval: "fixture approval record",
  };
  for (const leg of ["darwin-arm64", "linux-x64", "linux-arm64"]) {
    if (!omitLegs.includes(leg)) {
      entry[leg] = {
        url: `https://github.com/microsoft/apm/releases/download/v${version}/apm-${leg}.tar.gz`,
        sha256: sha,
      };
    }
  }
  return { apm: entry };
}

function writeFakeApmNodeScript(binDir: string, pin = "0.40.0"): string {
  mkdirSync(binDir, { recursive: true });
  const scriptPath = join(binDir, "apm");
  const script = [
    "#!/usr/bin/env node",
    'import { createHash } from "node:crypto";',
    'import { existsSync, mkdirSync, readFileSync, utimesSync, writeFileSync } from "node:fs";',
    'import { dirname, join, resolve } from "node:path";',
    "const args = process.argv.slice(2);",
    "const cwd = process.cwd();",
    'const sha = (buf) => createHash("sha256").update(buf).digest("hex");',
    `if (args[0] === "--version") { process.stdout.write("apm, version ${pin}\\n"); process.exit(0); }`,
    'if (args[0] === "install" && args[1] === "--frozen") {',
    '  if (!existsSync(join(cwd, "apm.yml")) || !existsSync(join(cwd, "apm.lock.yaml"))) process.exit(1);',
    '  process.stdout.write("Frozen install verified.\\n"); process.exit(0);',
    "}",
    'if (args[0] === "audit") {',
    "  process.stdout.write(JSON.stringify({ schema_version: 1, passed: true, checks: [{ name: 'lockfile-consistency', passed: true, message: 'ok' }] }) + '\\n');",
    "  process.exit(0);",
    "}",
    'if (args[0] === "compile") { process.stdout.write("No compile output changes.\\n"); process.exit(0); }',
    'if (args[0] === "pack") {',
    '  const outPath = join(cwd, "plugin.json");',
    '  const raw = JSON.parse(readFileSync(outPath, "utf8"));',
    "  writeFileSync(outPath, JSON.stringify({ name: raw.name, version: raw.version, description: raw.description, author: raw.author, license: raw.license }, null, 2) + '\\n');",
    "  const future = new Date(Date.now() + 10000); utimesSync(outPath, future, future);",
    "  process.exit(0);",
    "}",
    'if (args[0] === "install" && args[1] === "--target") {',
    "  const roots = { claude: '.claude/skills', codex: '.agents/skills', opencode: '.opencode/skills', copilot: '.github/skills' };",
    "  const deployRoot = roots[args[2]]; if (!deployRoot) process.exit(2);",
    '  const pkgDir = resolve(cwd, "../../package");',
    '  const pluginBytes = readFileSync(join(pkgDir, "plugin.json"));',
    '  const plugin = JSON.parse(pluginBytes.toString("utf8"));',
    "  const deployed = []; const hashes = [];",
    '  for (const skill of ["adr-rule", "ship"]) {',
    '    const bytes = readFileSync(join(pkgDir, "skills", skill, "SKILL.md"));',
    '    const rel = deployRoot + "/" + skill + "/SKILL.md";',
    '    const dest = join(cwd, ...rel.split("/"));',
    "    mkdirSync(dirname(dest), { recursive: true }); writeFileSync(dest, bytes);",
    '    deployed.push("      - " + rel); hashes.push("      " + rel + ": sha256:" + sha(bytes));',
    "  }",
    '  writeFileSync(join(cwd, "apm.lock.yaml"), [',
    `    'lockfile_version: "4"', 'apm_version: "${pin}"', 'dependencies:',`,
    "    '  - repo_url: _local/superman', '    name: superman', '    version: \"' + plugin.version + '\"',",
    "    '    package_type: agent_plugin', '    content_hash: sha256:' + sha(pluginBytes),",
    "    '    deployed_files:', ...deployed, '    deployed_file_hashes:', ...hashes, ''",
    '  ].join("\\n"));',
    "  process.exit(0);",
    "}",
    "process.exit(2);",
    "",
  ].join("\n");
  writeFileSync(scriptPath, script, "utf8");
  chmodSync(scriptPath, 0o755);
  return scriptPath;
}

function buildCliVirtualGitAndApmHost(params: {
  repoDir: string;
  baseSha: string;
  headSha: string;
  mergeSha: string;
  currentHead: () => string;
  branch: string;
  trees: Record<string, Record<string, string>>;
}) {
  const realRoot = realpathSync(params.repoDir);
  const gitDir = join(realRoot, ".git");
  mkdirSync(gitDir, { recursive: true });
  const realGitDir = realpathSync(gitDir);
  const replyGit = (call: Call): Reply => {
    const a = call.args;
    if (a[0] === "rev-parse") {
      if (a.includes("--absolute-git-dir")) return { stdout: `${realGitDir}\n${realGitDir}\n${realRoot}\n`, status: 0 };
      if (a.includes("--show-toplevel")) return { stdout: `${realRoot}\n`, status: 0 };
      if (a.includes("--git-path"))
        return { stdout: `${join(realGitDir, a[a.indexOf("--git-path") + 1] ?? "")}\n`, status: 0 };
      if (a.includes("--git-dir")) return { stdout: `${realGitDir}\n`, status: 0 };
      if (a.includes("--abbrev-ref")) return { stdout: `${params.branch}\n`, status: 0 };
      if (a.some((x) => x.startsWith("origin/"))) return { status: 1, stderr: "unknown revision\n" };
      if (a.some((x) => x.includes("HEAD"))) return { stdout: `${params.currentHead()}\n`, status: 0 };
      return { stdout: `${params.baseSha}\n`, status: 0 };
    }
    if (a[0] === "symbolic-ref") return { stdout: `${params.branch}\n`, status: 0 };
    if (a[0] === "merge-base") return { stdout: `${params.baseSha}\n`, status: 0 };
    if (a[0] === "rev-list" && a.includes("--parents")) {
      return { stdout: `${params.mergeSha} ${params.baseSha} ${params.headSha}\n`, status: 0 };
    }
    if (a[0] === "ls-tree") {
      const sha = a.at(-1) ?? "";
      const tree = params.trees[sha] ?? {};
      const keys = Object.keys(tree).sort();
      if (a.includes("--name-only")) return { stdout: `${keys.join("\0")}\0`, status: 0 };
      return { stdout: keys.map((p) => `100644 blob ${"b".repeat(40)}\t${p}\0`).join(""), status: 0 };
    }
    if (a[0] === "ls-files" && a.includes("-s")) {
      const tree = params.trees[params.headSha] ?? {};
      return {
        stdout: Object.keys(tree)
          .sort()
          .map((p) => `100644 ${"b".repeat(40)} 0\t${p}\0`)
          .join(""),
        status: 0,
      };
    }
    if (a.includes("ls-files")) return { stdout: "", status: 0 };
    if (a[0] === "diff") {
      if (a.includes("--cached")) return { stdout: "", status: 0 };
      if (a.includes("--name-status")) return { stdout: "M\0src/a.ts\0", status: 0 };
      return { stdout: "src/a.ts\0", status: 0 };
    }
    if (a[0] === "show") {
      const spec = a[1] ?? "";
      const idx = spec.indexOf(":");
      const sha = spec.slice(0, idx);
      const rel = spec.slice(idx + 1);
      const content = params.trees[sha]?.[rel];
      return content !== undefined ? { stdout: content, status: 0 } : { status: 1 };
    }
    if (a[0] === "status") return { stdout: "", status: 0 };
    return { stdout: "", status: 0 };
  };
  return responderHost(
    [
      [(c) => c.program === "git", replyGit],
      [(c) => c.program === "apm" || c.program.endsWith("/apm"), (c) => fakeApmReply(c)],
      [
        (c) =>
          c.program === "pnpm" || c.program === "knip" || c.program === "archgate" || c.program.endsWith("/archgate"),
        { stdout: "10.0.0\n", status: 0 },
      ],
    ],
    realRoot,
  );
}

describe("Ticket 82 Slice 2: required Gate G14, stage/policy/accounting wiring, and fake-APM fixtures", () => {
  test("qualityPolicy, stageQuality, and qualityAccounting enforce G14 stage placement (pre-pr + 3 CI legs, omitted from pre-commit) and forbid n/a, unarmed, deferred, or non-positive target passes", async () => {
    expect(APM_CONSUMER_TARGETS).toEqual(["claude", "codex", "opencode", "copilot"]);

    const baseFull = ["G1", "G2", "G3", "G4", "G5", "G6", "G7", "G8", "G9", "G10", "G11"];
    const activatedStages: StageInventoryMap = {
      "pre-commit": { feedback: "partial", scope: "staged", gates: ["G1", "G2", "G3", "G4", "G5", "G9", "G10"] },
      "pre-pr": { feedback: "full", scope: "full", gates: [...baseFull, "G14"] },
      ci: { feedback: "full", scope: "full", gates: [...baseFull, "G14"] },
      nightly: { feedback: "full", scope: "full", gates: baseFull },
    };
    expect(validateStagePolicy(activatedStages)).toEqual({ ok: true, errors: [] });

    const preCommitWithG14: StageInventoryMap = {
      ...activatedStages,
      "pre-commit": {
        feedback: "partial",
        scope: "staged",
        gates: ["G1", "G2", "G3", "G4", "G5", "G9", "G10", "G14"],
      },
    };
    const badPreCommit = validateStagePolicy(preCommitWithG14);
    expect(badPreCommit.ok).toBe(false);
    expect(badPreCommit.errors).toContain("stage pre-commit: G14 must be omitted from pre-commit");

    const baseBootstrapRaw = JSON.parse(readFileSync(join(REPO_ROOT, ".superman/ci/bootstrap.json"), "utf8")) as Record<
      string,
      unknown
    >;
    const readLive = liveRepoFileReader(REPO_ROOT);
    const invReader = (stagesOverride: unknown) => (relPath: string) => {
      if (relPath === ".superman/ci/bootstrap.json") {
        return Buffer.from(JSON.stringify({ ...baseBootstrapRaw, stages: stagesOverride }), "utf8");
      }
      return readLive(relPath);
    };
    expect(
      validatePolicyInventories({
        root: REPO_ROOT,
        readFile: invReader(activatedStages),
        allowReopenedDispositions: true,
      }),
    ).toEqual({
      ok: true,
      errors: [],
    });
    const badInvPreCommit = validatePolicyInventories({
      root: REPO_ROOT,
      readFile: invReader(preCommitWithG14),
      allowReopenedDispositions: true,
    });
    expect(badInvPreCommit.ok).toBe(false);
    expect(badInvPreCommit.errors).toContain(".superman/ci/bootstrap.json: stage pre-commit must omit G14");
    for (const invalidGateId of ["XG1", "G100", "GA", "G1A", "G0", "G15"]) {
      const badStageMap: StageInventoryMap = {
        ...activatedStages,
        ci: { feedback: "full", scope: "full", gates: [...baseFull, invalidGateId] },
      };
      expect(validateStagePolicy(badStageMap).ok, invalidGateId).toBe(false);
      expect(
        validatePolicyInventories({
          root: REPO_ROOT,
          readFile: invReader(badStageMap),
          allowReopenedDispositions: true,
        }).ok,
        invalidGateId,
      ).toBe(false);
    }

    const spoofedDecls = [
      { gate: "G14", stage: "ci" as const, leg: "linux-x64", status: "n/a" as const, reason: "spoofed" },
      { gate: "G14", stage: "ci" as const, leg: "linux-x64", status: "unarmed" as const, reason: "spoofed" },
    ];
    expect(
      evaluateGateStatus({ gate: "G14", status: "n/a", reason: "spoofed" }, spoofedDecls, {
        stage: "ci",
        leg: "linux-x64",
      }).ok,
    ).toBe(false);
    expect(
      evaluateGateStatus({ gate: "G14", status: "unarmed", reason: "spoofed" }, spoofedDecls, {
        stage: "ci",
        leg: "linux-x64",
      }).ok,
    ).toBe(false);
    expect(
      evaluateGateStatus({ gate: "G14", status: "deferred", reason: "spoofed" }, spoofedDecls, {
        stage: "ci",
        leg: "linux-x64",
      }).ok,
    ).toBe(false);
    for (const badUnits of [0, -1, 1.5, Number.NaN]) {
      expect(
        evaluateGateStatus({ gate: "G14", status: "pass", evaluatedUnits: badUnits }, [], {
          stage: "ci",
          leg: "linux-x64",
        }),
        String(badUnits),
      ).toEqual({
        ok: false,
        status: "fail",
        reason: "G14: zero targets evaluated cannot report pass",
      });
    }
    expect(
      evaluateGateStatus({ gate: "G14", status: "pass", evaluatedUnits: 4 }, [], {
        stage: "ci",
        leg: "linux-x64",
      }),
    ).toEqual({ ok: true, status: "pass" });
    expect(
      evaluateGateStatus({ gate: "G14", status: "pass" }, [], {
        stage: "ci",
        leg: "linux-x64",
      }),
    ).toEqual({ ok: true, status: "pass" });

    const stageRoot = makeTempDir("superman-g14-stage-outcome-");
    const stageBootstrap = JSON.stringify(
      {
        version: 1,
        tools: { apm: "0.40.0" },
        stages: activatedStages,
        quality: {
          duplication: { corpus: "src/**/*.ts", minTokens: 50, minLines: 5 },
          mutation: { scope: ["src/**/*.ts"], critical: [] },
        },
      },
      null,
      2,
    );
    mkdirSync(join(stageRoot, ".superman", "ci"), { recursive: true });
    writeFileSync(join(stageRoot, ".superman", "ci", "bootstrap.json"), `${stageBootstrap}\n`, "utf8");
    const stageBaseSha = "1".repeat(40);
    const stageEvalSha = "2".repeat(40);
    const stageTree = {
      ".superman/ci/bootstrap.json": `${stageBootstrap}\n`,
      "src/a.ts": "export const a = 1;\n",
    };
    const stageGitHost = buildCliVirtualGitAndApmHost({
      repoDir: stageRoot,
      baseSha: stageBaseSha,
      headSha: stageEvalSha,
      mergeSha: stageEvalSha,
      currentHead: () => stageEvalSha,
      branch: "ticket/demo-13",
      trees: { [stageBaseSha]: stageTree, [stageEvalSha]: stageTree },
    }).host;
    for (const badMetrics of [
      undefined,
      { targetsEvaluated: 0 },
      {},
      { targetsEvaluated: -2 },
      { targetsEvaluated: 1.5 },
      { targetsEvaluated: Number.NaN },
    ]) {
      const stageOptions = {
        root: stageRoot,
        stage: "pre-pr" as const,
        baseSha: stageBaseSha,
        evaluatedSha: stageEvalSha,
        branch: "ticket/demo-13",
        gate: "G14" as const,
        host: stageGitHost,
        env: cleanAffectedEnv(),
        runG14: async () => ({
          gate: "G14" as const,
          status: "pass" as const,
          toolVersion: "0.40.0",
          ...(badMetrics !== undefined ? { metrics: badMetrics } : {}),
        }),
      };
      const stageRes = await evaluateFullStageQuality(stageOptions);
      expect(stageRes.code).toBe(1);
      expect(stageRes.results).toEqual([
        {
          gate: "G14",
          status: "fail",
          kind: "policy-refusal",
          reason: "G14: zero targets evaluated cannot report pass",
        },
      ]);
    }
    const g4PassStageRes = await evaluateFullStageQuality({
      root: stageRoot,
      stage: "pre-pr",
      baseSha: stageBaseSha,
      evaluatedSha: stageEvalSha,
      branch: "ticket/demo-13",
      gate: "G4",
      host: stageGitHost,
      env: cleanAffectedEnv(),
      evaluatePolicyGate: async () => ({ gate: "G4", status: "pass" }),
    });
    expect(g4PassStageRes.code).toBe(0);
    expect(g4PassStageRes.results).toEqual([{ gate: "G4", status: "pass" }]);
    const failingOptions = {
      root: stageRoot,
      stage: "pre-pr" as const,
      baseSha: stageBaseSha,
      evaluatedSha: stageEvalSha,
      branch: "ticket/demo-13",
      gate: "G14" as const,
      host: stageGitHost,
      env: cleanAffectedEnv(),
      runG14: async () => ({
        gate: "G14" as const,
        status: "fail" as const,
        kind: "failed-command" as const,
        reason: "G14: apm --version failed",
      }),
    };
    const failingStageRes = await evaluateFullStageQuality(failingOptions);
    expect(failingStageRes.results).toEqual([
      {
        gate: "G14",
        status: "fail",
        kind: "failed-command",
        reason: "G14: apm --version failed",
      },
    ]);

    const bootstrapDoc = { stages: activatedStages, declarations: spoofedDecls };
    const makePairedLeg = (name: string, g14Override: Record<string, unknown>): PairedJobReceipt => ({
      workflow: ".github/workflows/ci.yml",
      check: { workflow: ".github/workflows/ci.yml", job: name, app: "github-actions" },
      run: { id: 101, path: ".github/workflows/ci.yml", head_branch: "chore/test", run_number: 1, run_attempt: 1 },
      job: {
        id: 1,
        name,
        conclusion: "success",
        started_at: "2026-12-25T00:00:00Z",
        completed_at: "2026-12-25T00:01:00Z",
      },
      artifact: `superman-receipt-${name}`,
      receipt: {
        feedback: "full",
        satisfiesFullBar: true,
        verdict: "pass",
        results: [
          ...baseFull.map((gate) => ({ gate, status: "pass" })),
          { gate: "G14", status: "pass", metrics: { overlaySkills: 2, targetsEvaluated: 4 }, ...g14Override },
        ],
      },
    });
    const legPlatforms = new Map([
      ["bootstrap (macos-15)", "macos-arm64" as const],
      ["bootstrap (ubuntu-24.04)", "linux-x64" as const],
      ["bootstrap (ubuntu-24.04-arm)", "linux-arm64" as const],
    ]);
    const passingAccounting = evaluateQualityAccounting({
      bootstrap: bootstrapDoc,
      coveragePolicy: { status: "absent" },
      prKind: "chore",
      legPlatforms,
      paired: [...legPlatforms.keys()].map((name) => makePairedLeg(name, {})),
    });
    expect(passingAccounting).toEqual([]);

    const spoofedNaAccounting = evaluateQualityAccounting({
      bootstrap: bootstrapDoc,
      coveragePolicy: { status: "absent" },
      prKind: "chore",
      legPlatforms,
      paired: [...legPlatforms.keys()].map((name) =>
        makePairedLeg(name, name.includes("ubuntu-24.04-arm") ? { status: "n/a", reason: "r" } : {}),
      ),
    });
    expect(spoofedNaAccounting.some((r) => r.includes("G14"))).toBe(true);
  });

  test("runG14Apm passes non-vacuously with deterministic tool/config/lock/root/probe evidence and fails closed before pin activation", async () => {
    const pkgDir = makeApmPackageFixture({
      toolAssets: makeValidApmToolAssets("0.40.0", "accepted"),
    });
    const unactivatedRes = await runG14Apm(
      makeDirectG14Ctx(makeApmPackageFixture(), buildFakeApmResponder().host, { tools: {} }),
    );
    expect(unactivatedRes).toMatchObject({
      gate: "G14",
      status: "fail",
      kind: "policy-refusal",
    });
    expect(unactivatedRes.reason).toContain("apm tool pin is not configured");

    expect(safeLstat(join(pkgDir, "nonexistent-file"))).toBeUndefined();
    expect(safeLstat(join(pkgDir, "plugin.json", "child"))).toBeUndefined();
    expect(() =>
      safeLstat("/denied", () => {
        throw Object.assign(new Error("permission denied"), { code: "EACCES" });
      }),
    ).toThrow("permission denied");

    const responderA = buildFakeApmResponder({
      versionOutput: "\u001b[32mapm v0.40.0\u001b[0m\n",
      auditOutput:
        'banner\n{\u001b[32m"schema_version"\u001b[0m:1,"passed":true,"errors":[],"checks":[{"name":"lockfile-consistency","passed":true,"message":"ok"},{"name":"context-drift","passed":true,"message":"ok"}]}\n',
      omitConsumerDepVersion: true,
      recordParentSkillDirInDeployedFiles: true,
      packMinimalFieldsOnly: true,
      fileCrossTargetParentOnTarget: "codex",
    });
    const separateRootDir = makeTempDir("superman-g14-separate-root-");
    const resA = await runG14Apm(
      makeDirectG14Ctx(pkgDir, responderA.host, {
        root: separateRootDir,
        scanRoot: pkgDir,
        env: { PATH: "/usr/bin", APM_BIN: "./bin/apm", APM_TOKEN: "secret-leak", APM_REGISTRY: "evil" },
      }),
    );
    const backslashResponder = buildFakeApmResponder();
    const backslashRes = await runG14Apm(
      makeDirectG14Ctx(pkgDir, backslashResponder.host, {
        root: separateRootDir,
        scanRoot: pkgDir,
        env: { PATH: "/usr/bin", APM_BIN: ".\\bin\\apm" },
      }),
    );
    expect(backslashRes.status, backslashRes.reason).toBe("pass");
    expect(backslashResponder.calls[0]?.program).toBe(resolve(separateRootDir, ".\\bin\\apm"));
    const responderB = buildFakeApmResponder();
    const resB = await runG14Apm(
      makeDirectG14Ctx(pkgDir, responderB.host, { root: separateRootDir, scanRoot: pkgDir }),
    );

    expect(resA.status, resA.reason).toBe("pass");
    expect(resA).toEqual(resB);
    expect(responderB.calls[0]?.program).toBe("apm");
    const childEnv = responderA.calls[0]?.env ?? {};
    expect(childEnv.APM_TOKEN).toBeUndefined();
    expect(childEnv.APM_REGISTRY).toBeUndefined();
    expect(childEnv.APM_HOME).toBeDefined();
    expect(existsSync(dirname(childEnv.APM_HOME as string))).toBe(false);
    expect(childEnv.HOME).toBe(childEnv.APM_HOME);
    expect(childEnv.XDG_CONFIG_HOME).toContain("apm-home");
    expect(childEnv.XDG_CACHE_HOME).toContain("apm-home");
    expect(childEnv.XDG_DATA_HOME).toContain("apm-home");
    expect(childEnv.NO_COLOR).toBe("1");
    for (const call of responderA.calls) {
      expect(call.env).toMatchObject({
        HOME: childEnv.APM_HOME,
        APM_HOME: childEnv.APM_HOME,
        NO_COLOR: "1",
        GIT_CONFIG_GLOBAL: "/dev/null",
      });
    }
    expect(responderA.calls[0]?.program).toBe(resolve(separateRootDir, "./bin/apm"));
    expect(responderA.calls[5]?.program).toBe(resolve(separateRootDir, "./bin/apm"));
    expect(resA.toolVersion).toBe("0.40.0");
    expect(resA.metrics).toEqual({ overlaySkills: 2, targetsEvaluated: 4 });
    const probeTargets = (
      resA.evidence as { consumerProbe: { targets: { contentHash: string; installedSkills: unknown[] }[] } }
    ).consumerProbe.targets;
    expect(probeTargets.map((t) => t.installedSkills.length)).toEqual([2, 2, 2, 2]);
    expect(probeTargets[0]?.contentHash).toMatch(/^sha256:[0-9a-f]{64}$/u);
    expect(resA.evidence).toMatchObject({
      evaluatedRoot: realpathSync(separateRootDir),
      scanScope: "owned-snapshot",
      evaluatedSha: "2".repeat(40),
      tool: { bin: "apm", version: "0.40.0", pinSource: "bootstrap+tool-assets" },
      config: {
        manifestPath: "apm.yml",
        pluginManifestPath: "plugin.json",
        releaseVersion: "0.1.0",
        metadataOnly: true,
      },
      lock: {
        path: "apm.lock.yaml",
        lockfileVersion: "1",
        dependencyCount: 0,
      },
      checks: {
        frozenInstall: "pass",
        auditCi: { status: "pass", checksEvaluated: 2 },
        compileDrift: "pass",
        packManifestSync: { status: "pass", syncedManifests: ["plugin.json"] },
      },
      consumerProbe: {
        packageType: "agent_plugin",
        targets: [
          expect.objectContaining({ target: "claude", packageType: "agent_plugin" }),
          expect.objectContaining({ target: "codex", packageType: "agent_plugin" }),
          expect.objectContaining({ target: "opencode", packageType: "agent_plugin" }),
          expect.objectContaining({ target: "copilot", packageType: "agent_plugin" }),
        ],
      },
    });
    expect(responderA.calls.map((c) => c.args)).toEqual([
      ["--version"],
      ["install", "--frozen"],
      ["audit", "--ci", "--format", "json"],
      ["compile"],
      ["pack", "--force"],
      ["install", "--target", "claude"],
      ["install", "--target", "codex"],
      ["install", "--target", "opencode"],
      ["install", "--target", "copilot"],
    ]);
  });

  test("runG14Apm refuses missing/wrong-version/crashed/unverified tool, candidate assets, layout violations, drift, pack mismatches, and consumer-probe failures", async () => {
    const cleanPkg = makeApmPackageFixture();

    const missingTool = await runG14Apm(
      makeDirectG14Ctx(cleanPkg, buildFakeApmResponder({ missingBinary: true }).host),
    );
    expect(missingTool).toMatchObject({ gate: "G14", status: "fail", kind: "missing-tool" });

    const crashedVersion = await runG14Apm(
      makeDirectG14Ctx(cleanPkg, buildFakeApmResponder({ versionStatus: 2 }).host),
    );
    expect(crashedVersion).toMatchObject({ gate: "G14", status: "fail", kind: "failed-command" });

    for (const validVerOut of [
      "v0.40.0",
      "apm:0.40.0",
      "apm/0.40.0",
      "(apm 0.40.0)",
      "apm 0.40.0, build 1",
      "apm 0.40.0; ok",
    ]) {
      const okOut = await runG14Apm(
        makeDirectG14Ctx(cleanPkg, buildFakeApmResponder({ versionOutput: validVerOut }).host),
      );
      expect(okOut.status, validVerOut).toBe("pass");
    }
    const preVerPass = await runG14Apm(
      makeDirectG14Ctx(cleanPkg, buildFakeApmResponder({ versionOutput: "apm 10.20.30-rc.1\n" }).host, {
        tools: { apm: "10.20.30-rc.1" },
      }),
    );
    expect(preVerPass.status, preVerPass.reason).toBe("pass");
    for (const badVerOut of ["apm unknown", "apm 00.1.0", "xapm_0.40.0", "apm 0.40.0beta"]) {
      const badOut = await runG14Apm(
        makeDirectG14Ctx(cleanPkg, buildFakeApmResponder({ versionOutput: `${badVerOut}\n` }).host),
      );
      expect(badOut, badVerOut).toMatchObject({
        gate: "G14",
        status: "fail",
        kind: "incomplete-report",
        reason: "G14: apm --version produced unverified output",
      });
    }

    const wrongVersion = await runG14Apm(
      makeDirectG14Ctx(cleanPkg, buildFakeApmResponder({ versionOutput: "apm, version 0.39.0\n" }).host),
    );
    expect(wrongVersion).toMatchObject({ gate: "G14", status: "fail", kind: "policy-refusal" });
    expect(wrongVersion.reason).toContain("expected 0.40.0, actual 0.39.0");

    const candidateAssetPkg = makeApmPackageFixture({
      toolAssets: makeValidApmToolAssets("0.40.0", "candidate"),
    });
    const candidateRefused = await runG14Apm(
      makeDirectG14Ctx(candidateAssetPkg, buildFakeApmResponder().host, { tools: {} }),
    );
    expect(candidateRefused).toMatchObject({ gate: "G14", status: "fail", kind: "policy-refusal" });
    expect(candidateRefused.reason).toContain("candidate");

    const candidateAllowed = await runG14Apm(
      makeDirectG14Ctx(
        makeApmPackageFixture({
          toolAssets: makeValidApmToolAssets("0.40.0", "candidate"),
          extraFiles: { "apm.lock.yaml": 'lockfile_version: "1"\napm_version: "0.40.0"\ndependencies: []\n' },
        }),
        buildFakeApmResponder({ createEmptyApmModulesOnFrozen: true, packAuthorString: "r3dlex" }).host,
        {
          root: "/nonexistent/virtual-root",
          evaluatedSha: undefined,
          tools: {},
          env: { PATH: "/usr/bin", SUPERMAN_ALLOW_CANDIDATE_ASSETS: "1" },
        },
      ),
    );
    expect(candidateAllowed.status, candidateAllowed.reason).toBe("pass");
    expect(candidateAllowed.evidence).toMatchObject({
      evaluatedRoot: "/nonexistent/virtual-root",
      scanScope: "owned-snapshot",
      tool: { pinSource: "tool-assets.json" },
      lock: { apmVersion: "0.40.0" },
    });
    expect(Object.hasOwn(candidateAllowed.evidence as Record<string, unknown>, "evaluatedSha")).toBe(false);

    const macosOnlyAssetPkg = makeApmPackageFixture({
      toolAssets: makeValidApmToolAssets("0.40.0", "accepted", ["linux-x64"]),
    });
    expect(
      (
        await runG14Apm(
          makeDirectG14Ctx(macosOnlyAssetPkg, buildFakeApmResponder().host, { leg: "macos-arm64", tools: {} }),
        )
      ).status,
    ).toBe("pass");
    expect(
      (
        await runG14Apm(
          makeDirectG14Ctx(macosOnlyAssetPkg, buildFakeApmResponder().host, { leg: "linux-x64", tools: {} }),
        )
      ).kind,
    ).toBe("policy-refusal");

    const excludedRootsPkg = makeApmPackageFixture({
      extraFiles: {
        "test/SKILL.md": "ignored-test-skill\n",
        ".git/rogue": "ignored-git\n",
        "node_modules/rogue": "ignored-nm\n",
        ".claude": "regular-file-triggering-enotdir-on-.claude/skills\n",
      },
    });
    const excludedRes = await runG14Apm(makeDirectG14Ctx(excludedRootsPkg, buildFakeApmResponder().host));
    expect(excludedRes.status, excludedRes.reason).toBe("pass");
    expect(excludedRes.evidence).toMatchObject({ scanScope: "checkout" });
    expect(Object.hasOwn((excludedRes.evidence as { lock: Record<string, unknown> }).lock, "apmVersion")).toBe(false);

    const nestedTestSkillBody = "---\nname: test\ndescription: Test skill.\n---\nSkill named test.\n";
    const nestedTestSkillPkg = makeApmPackageFixture({
      extraFiles: { "skills/test/SKILL.md": nestedTestSkillBody },
    });
    const nestedLock = JSON.parse(readFileSync(join(nestedTestSkillPkg, "superman.lock.json"), "utf8")) as {
      overlay: { files: Record<string, string> };
    };
    nestedLock.overlay.files["skills/test/SKILL.md"] = sha256Bytes(Buffer.from(nestedTestSkillBody, "utf8"));
    writeJson(join(nestedTestSkillPkg, "superman.lock.json"), nestedLock);
    const nestedTestRes = await runG14Apm(makeDirectG14Ctx(nestedTestSkillPkg, buildFakeApmResponder().host));
    expect(nestedTestRes).toMatchObject({ status: "fail", kind: "incomplete-report" });
    expect(nestedTestRes.reason).toContain('did not install canonical overlay skill "test"');

    const bootstrapOnlyPass = await runG14Apm(makeDirectG14Ctx(cleanPkg, buildFakeApmResponder().host));
    expect(bootstrapOnlyPass.evidence).toMatchObject({ tool: { pinSource: "bootstrap.json" } });

    const badBootstrapPin = await runG14Apm(
      makeDirectG14Ctx(cleanPkg, buildFakeApmResponder().host, { tools: { apm: "not-semver" } }),
    );
    expect(badBootstrapPin).toMatchObject({
      status: "fail",
      kind: "policy-refusal",
      reason: "G14: invalid apm version pin in bootstrap policy",
    });

    for (const badAssetsContent of ["{bad", "[]"]) {
      const badAssetsPkg = makeApmPackageFixture({ extraFiles: { ".superman/ci/tool-assets.json": badAssetsContent } });
      expect(await runG14Apm(makeDirectG14Ctx(badAssetsPkg, buildFakeApmResponder().host))).toMatchObject({
        kind: "policy-refusal",
        reason: "G14: malformed .superman/ci/tool-assets.json",
      });
    }
    const nonSemverAssetPkg = makeApmPackageFixture({ toolAssets: makeValidApmToolAssets("not-semver", "accepted") });
    expect(
      await runG14Apm(makeDirectG14Ctx(nonSemverAssetPkg, buildFakeApmResponder().host, { tools: {} })),
    ).toMatchObject({
      kind: "policy-refusal",
      reason: "G14: invalid apm version in .superman/ci/tool-assets.json",
    });
    const otherToolAssetsPkg = makeApmPackageFixture({ toolAssets: { other: { version: "1.0.0" } } });
    expect((await runG14Apm(makeDirectG14Ctx(otherToolAssetsPkg, buildFakeApmResponder().host))).status).toBe("pass");

    const symlinkAssetsPkg = makeApmPackageFixture();
    mkdirSync(join(symlinkAssetsPkg, ".superman", "ci"), { recursive: true });
    symlinkSync(join(symlinkAssetsPkg, "plugin.json"), join(symlinkAssetsPkg, ".superman", "ci", "tool-assets.json"));
    expect((await runG14Apm(makeDirectG14Ctx(symlinkAssetsPkg, buildFakeApmResponder().host))).reason).toContain(
      "symlink",
    );
    const ancestorSymlinkAssetsPkg = makeApmPackageFixture();
    writeJson(join(ancestorSymlinkAssetsPkg, "real-ci", "tool-assets.json"), makeValidApmToolAssets("0.40.0"));
    mkdirSync(join(ancestorSymlinkAssetsPkg, ".superman"), { recursive: true });
    symlinkSync(join(ancestorSymlinkAssetsPkg, "real-ci"), join(ancestorSymlinkAssetsPkg, ".superman", "ci"));
    expect(await runG14Apm(makeDirectG14Ctx(ancestorSymlinkAssetsPkg, buildFakeApmResponder().host))).toMatchObject({
      status: "fail",
      kind: "policy-refusal",
      reason: "G14: symlink is not allowed at .superman/ci",
    });
    const dirAssetsPkg = makeApmPackageFixture();
    mkdirSync(join(dirAssetsPkg, ".superman", "ci", "tool-assets.json"), { recursive: true });
    expect((await runG14Apm(makeDirectG14Ctx(dirAssetsPkg, buildFakeApmResponder().host))).reason).toContain(
      "is not a regular file",
    );

    const mismatchedAssetPkg = makeApmPackageFixture({
      toolAssets: makeValidApmToolAssets("0.41.0", "accepted"),
    });
    const pinDisagree = await runG14Apm(makeDirectG14Ctx(mismatchedAssetPkg, buildFakeApmResponder().host));
    expect(pinDisagree).toMatchObject({ gate: "G14", status: "fail", kind: "policy-refusal" });
    expect(pinDisagree.reason).toContain("apm pin mismatch between bootstrap.json");

    for (const [forbiddenPath, reasonPart] of [
      [".apm/skills/s.md", "forbidden APM layout"],
      [".claude/skills/ship/SKILL.md", "forbidden APM layout"],
      [".agents/skills/ship/SKILL.md", "forbidden APM layout"],
      ["CLAUDE.md", "forbidden APM layout"],
      ["extra/SKILL.md", "duplicate or non-canonical SKILL.md"],
      ["skills/bad space/SKILL.md", "duplicate or non-canonical SKILL.md"],
    ] as const) {
      const badLayout = makeApmPackageFixture({ extraFiles: { [forbiddenPath]: "forbidden\n" } });
      const res = await runG14Apm(makeDirectG14Ctx(badLayout, buildFakeApmResponder().host));
      expect(res.status, forbiddenPath).toBe("fail");
      expect(res.kind, forbiddenPath).toBe("policy-refusal");
      expect(res.reason, forbiddenPath).toContain(reasonPart);
    }

    for (const markerText of ["# Agents\n<!--apm:begin-->\n", "# Agents\n<!--   Generated by APM -->\n"]) {
      const generatedAgents = makeApmPackageFixture({ extraFiles: { "AGENTS.md": markerText } });
      expect((await runG14Apm(makeDirectG14Ctx(generatedAgents, buildFakeApmResponder().host))).reason).toBe(
        "G14: AGENTS.md contains generated APM context markers",
      );
    }

    const lockMismatchPkg = makeApmPackageFixture({ lockOverlayMismatch: true });
    expect((await runG14Apm(makeDirectG14Ctx(lockMismatchPkg, buildFakeApmResponder().host))).reason).toContain(
      "overlay skill hash drift",
    );

    const zeroSkillsPkg = makeApmPackageFixture({
      omitFiles: ["skills/ship", "skills/adr-rule", "superman.lock.json"],
    });
    expect((await runG14Apm(makeDirectG14Ctx(zeroSkillsPkg, buildFakeApmResponder().host))).reason).toBe(
      "G14: canonical skills/ tree contains zero overlay skills",
    );

    const staleRootLockPkg = makeApmPackageFixture({
      extraFiles: { "apm.lock.yaml": 'lockfile_version: "1"\ndependencies:\n  - name: dep\n' },
    });
    expect((await runG14Apm(makeDirectG14Ctx(staleRootLockPkg, buildFakeApmResponder().host))).reason).toContain(
      "apm.lock.yaml must record zero dependencies",
    );

    for (const [omitted, expectedSubstr] of [
      ["plugin.json", "plugin.json"],
      ["apm.yml", "apm.yml is missing"],
      ["apm.lock.yaml", "apm.lock.yaml is missing"],
      ["skills", "canonical skills/ directory is missing"],
    ] as const) {
      const missingPkg = makeApmPackageFixture({ omitFiles: [omitted] });
      expect((await runG14Apm(makeDirectG14Ctx(missingPkg, buildFakeApmResponder().host))).reason, omitted).toContain(
        expectedSubstr,
      );
    }

    const badApmPkg = makeApmPackageFixture({ extraFiles: { "apm.yml": "bad: [yaml\n" } });
    expect((await runG14Apm(makeDirectG14Ctx(badApmPkg, buildFakeApmResponder().host))).reason).toContain(
      "apm.yml is invalid YAML",
    );

    const skillsAsFilePkg = makeApmPackageFixture({ omitFiles: ["skills"], extraFiles: { skills: "not-a-dir\n" } });
    expect((await runG14Apm(makeDirectG14Ctx(skillsAsFilePkg, buildFakeApmResponder().host))).reason).toContain(
      "skills/ is not a directory",
    );

    const emptySkillPkg = makeApmPackageFixture({ extraFiles: { "skills/ship/SKILL.md": "   \n" } });
    expect((await runG14Apm(makeDirectG14Ctx(emptySkillPkg, buildFakeApmResponder().host))).reason).toBe(
      "G14: canonical overlay skill is empty: skills/ship/SKILL.md",
    );

    const symlinkInSkillsPkg = makeApmPackageFixture();
    symlinkSync(join(symlinkInSkillsPkg, "plugin.json"), join(symlinkInSkillsPkg, "skills", "link"));
    expect((await runG14Apm(makeDirectG14Ctx(symlinkInSkillsPkg, buildFakeApmResponder().host))).reason).toContain(
      "symlink is forbidden inside canonical skills/",
    );

    const extraManifestJson = `${JSON.stringify(
      {
        name: "superman",
        version: "0.1.0",
        description: "Superman overlay skills for human-in-the-loop agent guardrails.",
        author: { name: "r3dlex" },
        license: "MIT",
      },
      null,
      2,
    )}\n`;
    const sortOrderPkg = makeApmPackageFixture({
      omitFiles: ["superman.lock.json"],
      extraFiles: {
        "skills/a/SKILL.md": "skill-a\n",
        "skills/a-b/SKILL.md": "skill-ab\n",
        "p/plugin.json": extraManifestJson,
        "p-b/plugin.json": extraManifestJson,
        "docs/node_modules/note.md": "nested-dir-named-node_modules\n",
      },
    });
    const sortOrderRes = await runG14Apm(
      makeDirectG14Ctx(
        sortOrderPkg,
        buildFakeApmResponder({
          installAllDiscoveredSkills: true,
          requireNestedCoverageDocOnPack: true,
          packTouchExtraManifests: ["p/plugin.json", "p-b/plugin.json"],
        }).host,
      ),
    );
    expect(sortOrderRes.status, sortOrderRes.reason).toBe("pass");
    const sortEv = sortOrderRes.evidence as {
      overlaySkills: { name: string }[];
      checks: { packManifestSync: { syncedManifests: string[] } };
    };
    expect(sortEv.overlaySkills.map((s) => s.name)).toEqual(["a-b", "a", "adr-rule", "ship"]);
    expect(sortEv.checks.packManifestSync.syncedManifests).toEqual(["p-b/plugin.json", "p/plugin.json", "plugin.json"]);

    const symlinkOutsideSkillsPkg = makeApmPackageFixture();
    symlinkSync(join(symlinkOutsideSkillsPkg, "plugin.json"), join(symlinkOutsideSkillsPkg, "benign-link"));
    symlinkSync("./dangling-nonexistent-target", join(symlinkOutsideSkillsPkg, "dangling-link"));
    const nonCanonicalLock = JSON.parse(readFileSync(join(symlinkOutsideSkillsPkg, "superman.lock.json"), "utf8")) as {
      overlay: { files: Record<string, string> };
    };
    nonCanonicalLock.overlay.files["extra/skills/ghost/SKILL.md"] = `sha256-${"c".repeat(64)}`;
    nonCanonicalLock.overlay.files["skills/ghost/SKILL.md.bak"] = `sha256-${"c".repeat(64)}`;
    writeJson(join(symlinkOutsideSkillsPkg, "superman.lock.json"), nonCanonicalLock);
    expect((await runG14Apm(makeDirectG14Ctx(symlinkOutsideSkillsPkg, buildFakeApmResponder().host))).status).toBe(
      "pass",
    );

    const symlinkAgentsPkg = makeApmPackageFixture({ omitFiles: ["AGENTS.md"] });
    symlinkSync(join(symlinkAgentsPkg, "plugin.json"), join(symlinkAgentsPkg, "AGENTS.md"));
    expect((await runG14Apm(makeDirectG14Ctx(symlinkAgentsPkg, buildFakeApmResponder().host))).reason).toContain(
      "symlink is not allowed at AGENTS.md",
    );

    for (const [badLockContent, lockReason] of [
      ["{bad", "superman.lock.json is invalid JSON"],
      ["{}", "superman.lock.json overlay.files is missing"],
      ['{"overlay":{}}', "superman.lock.json overlay.files is missing"],
    ] as const) {
      const badSupLockPkg = makeApmPackageFixture({ extraFiles: { "superman.lock.json": badLockContent } });
      expect((await runG14Apm(makeDirectG14Ctx(badSupLockPkg, buildFakeApmResponder().host))).reason).toContain(
        lockReason,
      );
    }
    const extraDeclaredSkillPkg = makeApmPackageFixture();
    const lockJson = JSON.parse(readFileSync(join(extraDeclaredSkillPkg, "superman.lock.json"), "utf8")) as {
      overlay: { files: Record<string, string> };
    };
    lockJson.overlay.files["skills/missing-skill/SKILL.md"] = `sha256-${"b".repeat(64)}`;
    writeJson(join(extraDeclaredSkillPkg, "superman.lock.json"), lockJson);
    expect((await runG14Apm(makeDirectG14Ctx(extraDeclaredSkillPkg, buildFakeApmResponder().host))).reason).toContain(
      "missing canonical overlay skill declared in superman.lock.json",
    );
    const symlinkSupLockPkg = makeApmPackageFixture({ omitFiles: ["superman.lock.json"] });
    symlinkSync(join(symlinkSupLockPkg, "plugin.json"), join(symlinkSupLockPkg, "superman.lock.json"));
    expect((await runG14Apm(makeDirectG14Ctx(symlinkSupLockPkg, buildFakeApmResponder().host))).reason).toContain(
      "symlink is not allowed at superman.lock.json",
    );
    for (const pendingTemp of ["superman.lock.json.tmp", "superman.config.json.bak"] as const) {
      const pendingPairPkg = makeApmPackageFixture({ extraFiles: { [pendingTemp]: "{}" } });
      expect(await runG14Apm(makeDirectG14Ctx(pendingPairPkg, buildFakeApmResponder().host)), pendingTemp).toEqual({
        gate: "G14",
        status: "fail",
        kind: "policy-refusal",
        reason: `G14: ${configPairPendingMessage(pendingTemp)}`,
      });
    }
    const symlinkApmYmlPkg = makeApmPackageFixture({ omitFiles: ["apm.yml"] });
    symlinkSync(join(symlinkApmYmlPkg, "plugin.json"), join(symlinkApmYmlPkg, "apm.yml"));
    expect((await runG14Apm(makeDirectG14Ctx(symlinkApmYmlPkg, buildFakeApmResponder().host))).reason).toContain(
      "symlink is not allowed at apm.yml",
    );
    const symlinkApmLockPkg = makeApmPackageFixture({ omitFiles: ["apm.lock.yaml"] });
    symlinkSync(join(symlinkApmLockPkg, "plugin.json"), join(symlinkApmLockPkg, "apm.lock.yaml"));
    expect((await runG14Apm(makeDirectG14Ctx(symlinkApmLockPkg, buildFakeApmResponder().host))).reason).toContain(
      "symlink is not allowed at apm.lock.yaml",
    );

    const realPluginSha = sha256Hex(readFileSync(join(cleanPkg, "plugin.json")));
    const realShipSha = sha256Hex(readFileSync(join(cleanPkg, "skills", "ship", "SKILL.md")));

    const failureBehaviors: [string, FakeApmBehavior, string, string?][] = [
      ["frozen-exit-1", { frozenStatus: 1 }, "failed-command", "G14: apm install --frozen failed: exit 1"],
      [
        "consumer-claude-exit-2",
        { consumerStatusByTarget: { claude: 2 } },
        "failed-command",
        "G14: consumer apm install --target claude failed: install failed for claude",
      ],
      [
        "compile-nested-skill-modify-and-add",
        {
          compileModifyFile: { rel: "skills/ship/SKILL.md", content: "mutated\n" },
          compileDriftFile: { rel: "zzz.txt", content: "added\n" },
        },
        "policy-refusal",
        "added zzz.txt, modified skills/ship/SKILL.md",
      ],
      [
        "compile-nested-skill-modify-only",
        { compileModifyFile: { rel: "skills/ship/SKILL.md", content: "mutated\n" } },
        "policy-refusal",
        "modified skills/ship/SKILL.md",
      ],
      ["frozen-throw-enoent", { frozenThrowNotFound: true }, "failed-command"],
      ["frozen-mutates-lock", { mutateRootLockOnFrozen: true }, "stale-report", "mutated apm.lock.yaml"],
      ["frozen-deletes-lock", { deleteRootLockOnFrozen: true }, "stale-report", "mutated apm.lock.yaml"],
      ["frozen-deploys-copies", { createDeployedOnFrozen: true }, "policy-refusal", "unexpected workspace files"],
      ["frozen-empty-dot-apm", { createEmptyDotApmOnFrozen: true }, "policy-refusal", "added .apm/"],
      ["frozen-nonempty-apm-modules", { createNonEmptyApmModulesOnFrozen: true }, "policy-refusal", "apm_modules/"],
      ["frozen-file-apm-modules", { createFileApmModulesOnFrozen: true }, "policy-refusal", "added apm_modules"],
      ["audit-unverified-text", { auditOutput: "All good!\n" }, "incomplete-report", "unverified report output"],
      ["audit-reversed-braces", { auditOutput: "} {" }, "incomplete-report", "unverified report output"],
      ["audit-invalid-json-brace", { auditOutput: "{broken}" }, "incomplete-report"],
      ["audit-invalid-exit-1", { auditOutput: "{broken}", auditStatus: 1 }, "failed-command"],
      ["audit-throw-enoent", { auditThrowNotFound: true }, "failed-command"],
      [
        "audit-wrong-schema-version",
        { auditOutput: JSON.stringify({ schema_version: 2, checks: [{ name: "c", passed: true }] }) },
        "incomplete-report",
      ],
      ["audit-empty-checks", { auditOutput: JSON.stringify({ schema_version: 1, checks: [] }) }, "incomplete-report"],
      [
        "audit-null-check-item",
        { auditOutput: JSON.stringify({ schema_version: 1, checks: [null] }) },
        "incomplete-report",
      ],
      [
        "audit-empty-check-name",
        { auditOutput: JSON.stringify({ schema_version: 1, checks: [{ name: "  ", passed: true }] }) },
        "incomplete-report",
      ],
      [
        "audit-non-bool-check-passed",
        {
          auditOutput: JSON.stringify({
            schema_version: 1,
            checks: [
              { name: "ok", passed: true },
              { name: "c", passed: "yes" },
            ],
          }),
        },
        "incomplete-report",
      ],
      [
        "audit-non-bool-top-passed",
        { auditOutput: JSON.stringify({ schema_version: 1, passed: "yes", checks: [{ name: "c", passed: true }] }) },
        "incomplete-report",
      ],
      [
        "audit-non-bool-top-ok",
        { auditOutput: JSON.stringify({ schema_version: 1, ok: 1, checks: [{ name: "c", passed: true }] }) },
        "incomplete-report",
      ],
      [
        "audit-non-array-errors",
        { auditOutput: JSON.stringify({ schema_version: 1, errors: "bad", checks: [{ name: "c", passed: true }] }) },
        "incomplete-report",
      ],
      [
        "audit-top-passed-false-only",
        { auditOutput: JSON.stringify({ schema_version: 1, passed: false, checks: [{ name: "c", passed: true }] }) },
        "policy-refusal",
        "audit policy check failed",
      ],
      [
        "audit-top-ok-false-only",
        {
          auditOutput: JSON.stringify({
            schema_version: 1,
            passed: true,
            ok: false,
            checks: [{ name: "c", passed: true }],
          }),
        },
        "policy-refusal",
        "audit policy check failed",
      ],
      [
        "audit-errors-array",
        {
          auditOutput: JSON.stringify({
            schema_version: 1,
            passed: true,
            errors: ["policy error"],
            checks: [{ name: "c", passed: true, message: "ok" }],
          }),
        },
        "policy-refusal",
        "audit policy check failed",
      ],
      [
        "audit-failed-check-only",
        {
          auditOutput: JSON.stringify({
            schema_version: 1,
            checks: [{ name: "drift-only", passed: false, message: "lock drifted" }],
          }),
        },
        "policy-refusal",
        "drift-only",
      ],
      [
        "audit-pass-report-nonzero-exit",
        {
          auditStatus: 2,
          auditOutput: JSON.stringify({
            schema_version: 1,
            passed: true,
            checks: [{ name: "c", passed: true, message: "ok" }],
          }),
        },
        "failed-command",
        "exited 2",
      ],
      ["compile-exit-1", { compileStatus: 1 }, "failed-command"],
      [
        "compile-drift-file",
        { compileDriftFile: { rel: "AGENTS.md", content: "mutated\n" } },
        "policy-refusal",
        "modified AGENTS.md",
      ],
      ["compile-empty-dir", { compileEmptyDir: ".claude/skills" }, "policy-refusal", "added .claude/"],
      ["compile-delete-file", { compileDeleteFile: "AGENTS.md" }, "policy-refusal", "deleted AGENTS.md"],
      ["compile-symlink", { compileSymlink: true }, "policy-refusal", "added rogue-link"],
      ["pack-exit-1", { packStatus: 1 }, "failed-command"],
      ["pack-noop", { packNoop: true }, "incomplete-report", "no synced plugin manifest"],
      ["pack-invalid-json", { packRawContent: "{bad" }, "incomplete-report"],
      ["pack-non-object", { packRawContent: "[]" }, "incomplete-report"],
      ["pack-version-drift", { packVersionOverride: "0.9.9" }, "policy-refusal"],
      ["pack-name-drift", { packNameOverride: "wrong-name" }, "policy-refusal", "name mismatch"],
      ["pack-desc-drift", { packDescriptionOverride: "wrong-desc" }, "policy-refusal", "description drift"],
      ["pack-license-drift", { packLicenseOverride: "Apache-2.0" }, "policy-refusal", "license drift"],
      ["pack-author-drift", { packAuthorString: "wrong-author" }, "policy-refusal", "author drift"],
      ["consumer-exit-1", { consumerStatusByTarget: { codex: 1 } }, "failed-command"],
      ["consumer-skipped-target", { skipTarget: "copilot" }, "incomplete-report"],
      ["consumer-skipped-skill", { skipSkillOnTarget: { target: "opencode", skill: "adr-rule" } }, "incomplete-report"],
      ["consumer-wrong-pkg-type", { packageTypeOverride: "apm_package" }, "policy-refusal"],
      ["consumer-stale-version", { consumerVersionOverride: "0.0.1" }, "stale-report"],
      ["consumer-tampered-bytes", { tamperHashOnTarget: "claude" }, "policy-refusal", "wrong hash"],
      [
        "consumer-tampered-lock-hash",
        { tamperLockHashOnTarget: "codex" },
        "policy-refusal",
        "deployed_file_hashes mismatch",
      ],
      [
        "consumer-bad-content-hash",
        { badContentHashOnTarget: "opencode" },
        "incomplete-report",
        "missing valid content_hash",
      ],
      ["consumer-missing-lock", { missingConsumerLockOnTarget: "copilot" }, "incomplete-report"],
      [
        "consumer-symlink-ancestor-root",
        { symlinkAncestorSkillRootOnTarget: "claude" },
        "policy-refusal",
        "deployed symlink",
      ],
      ["consumer-symlink-leaf-skill", { symlinkLeafSkillOnTarget: "claude" }, "policy-refusal", "deployed symlink"],
      [
        "consumer-symlink-hash-target",
        { symlinkHashTargetOnTarget: "claude" },
        "policy-refusal",
        "deployed_file_hashes mismatch",
      ],
      [
        "consumer-invalid-lock-yaml",
        { rawConsumerLockOnTarget: { target: "claude", yaml: "bad: [yaml" } },
        "incomplete-report",
      ],
      [
        "consumer-nonstring-lockver",
        {
          rawConsumerLockOnTarget: {
            target: "claude",
            yaml: "lockfile_version: 4\ndependencies:\n  - name: superman\n",
          },
        },
        "incomplete-report",
      ],
      [
        "consumer-zero-lockver",
        {
          rawConsumerLockOnTarget: {
            target: "claude",
            yaml: 'lockfile_version: "0"\ndependencies:\n  - name: superman\n',
          },
        },
        "incomplete-report",
      ],
      [
        "consumer-missing-deps-key",
        { rawConsumerLockOnTarget: { target: "claude", yaml: 'lockfile_version: "4"\n' } },
        "incomplete-report",
      ],
      [
        "consumer-zero-deps",
        { rawConsumerLockOnTarget: { target: "claude", yaml: 'lockfile_version: "4"\ndependencies: []\n' } },
        "incomplete-report",
      ],
      [
        "consumer-multiple-deps",
        {
          rawConsumerLockOnTarget: {
            target: "claude",
            yaml: 'lockfile_version: "4"\ndependencies:\n  - name: superman\n  - name: extra\n',
          },
        },
        "incomplete-report",
      ],
      [
        "consumer-no-superman-dep",
        {
          rawConsumerLockOnTarget: {
            target: "claude",
            yaml: 'lockfile_version: "4"\ndependencies:\n  - name: other\n',
          },
        },
        "incomplete-report",
        "resolved no superman package",
      ],
      [
        "consumer-nonarray-deployed-files",
        {
          rawConsumerLockOnTarget: {
            target: "claude",
            yaml: [
              'lockfile_version: "4"',
              "dependencies:",
              "  - name: superman",
              "    package_type: agent_plugin",
              `    content_hash: sha256:${"a".repeat(64)}`,
              "    deployed_files: bad",
              "",
            ].join("\n"),
          },
        },
        "incomplete-report",
        "recorded no deployed_files",
      ],
      [
        "consumer-nonstring-deployed-files",
        {
          rawConsumerLockOnTarget: {
            target: "claude",
            yaml: [
              'lockfile_version: "4"',
              "dependencies:",
              "  - name: superman",
              "    package_type: agent_plugin",
              `    content_hash: sha256:${"a".repeat(64)}`,
              "    deployed_files:",
              "      - 123",
              "",
            ].join("\n"),
          },
        },
        "incomplete-report",
        "recorded no deployed_files",
      ],
      [
        "consumer-abs-deployed-path",
        {
          rawConsumerLockOnTarget: {
            target: "claude",
            yaml: [
              'lockfile_version: "4"',
              "dependencies:",
              "  - name: superman",
              "    package_type: agent_plugin",
              `    content_hash: sha256:${"a".repeat(64)}`,
              "    deployed_files:",
              "      - /abs/SKILL.md",
              "",
            ].join("\n"),
          },
        },
        "stale-report",
        "unsafe deployed_files path",
      ],
      [
        "consumer-dot-deployed-path",
        {
          rawConsumerLockOnTarget: {
            target: "claude",
            yaml: [
              'lockfile_version: "4"',
              "dependencies:",
              "  - name: superman",
              "    package_type: agent_plugin",
              `    content_hash: sha256:${"a".repeat(64)}`,
              "    deployed_files:",
              "      - ./rel/SKILL.md",
              "",
            ].join("\n"),
          },
        },
        "stale-report",
        "unsafe deployed_files path",
      ],
      [
        "consumer-backslash-deployed-path",
        {
          rawConsumerLockOnTarget: {
            target: "claude",
            yaml: [
              'lockfile_version: "4"',
              "dependencies:",
              "  - name: superman",
              "    package_type: agent_plugin",
              `    content_hash: sha256:${"a".repeat(64)}`,
              "    deployed_files:",
              "      - .claude\\\\skills\\\\ship\\\\SKILL.md",
              "",
            ].join("\n"),
          },
        },
        "stale-report",
        "unsafe deployed_files path",
      ],
      [
        "consumer-unsafe-hash-key",
        {
          rawConsumerLockOnTarget: {
            target: "claude",
            yaml: [
              'lockfile_version: "4"',
              "dependencies:",
              "  - name: superman",
              "    package_type: agent_plugin",
              `    content_hash: sha256:${"a".repeat(64)}`,
              "    deployed_files:",
              "      - .claude/skills/ship/SKILL.md",
              "    deployed_file_hashes:",
              `      ../escape: sha256:${"a".repeat(64)}`,
              "",
            ].join("\n"),
          },
        },
        "policy-refusal",
      ],
      [
        "consumer-non-string-hash-value",
        {
          rawConsumerLockOnTarget: {
            target: "claude",
            yaml: [
              'lockfile_version: "4"',
              "dependencies:",
              "  - name: superman",
              "    package_type: agent_plugin",
              `    content_hash: sha256:${"a".repeat(64)}`,
              "    deployed_files:",
              "      - .claude/skills/ship/SKILL.md",
              "    deployed_file_hashes:",
              "      .claude/skills/ship/SKILL.md: 123",
              "",
            ].join("\n"),
          },
        },
        "policy-refusal",
      ],
      [
        "consumer-unsafe-deployed-path",
        {
          rawConsumerLockOnTarget: {
            target: "claude",
            yaml: [
              'lockfile_version: "4"',
              "dependencies:",
              "  - name: superman",
              "    package_type: agent_plugin",
              `    content_hash: sha256:${"a".repeat(64)}`,
              "    deployed_files:",
              "      - ../escape/SKILL.md",
              "",
            ].join("\n"),
          },
        },
        "stale-report",
        "unsafe deployed_files path",
      ],
      [
        "consumer-non-object-hashes",
        {
          rawConsumerLockOnTarget: {
            target: "claude",
            yaml: [
              'lockfile_version: "4"',
              "dependencies:",
              "  - name: superman",
              "    package_type: agent_plugin",
              `    content_hash: sha256:${"a".repeat(64)}`,
              "    deployed_files:",
              "      - .claude/skills/ship/SKILL.md",
              "    deployed_file_hashes: bad",
              "",
            ].join("\n"),
          },
        },
        "incomplete-report",
      ],
      ["consumer-non-regular-skill", { nonRegularSkillOnTarget: "claude" }, "policy-refusal", "non-regular skill"],
      ["consumer-omitted-deployed-skill", { omitSkillFromDeployedListOnTarget: "claude" }, "stale-report", "omitted"],
      [
        "consumer-missing-deployed-entry",
        { missingDeployedFileEntryOnTarget: "claude" },
        "stale-report",
        "missing on disk",
      ],
      [
        "consumer-cross-target-dup",
        { duplicateCrossTargetOnTarget: "claude" },
        "policy-refusal",
        "cross-target deployment",
      ],
      [
        "consumer-same-target-dup",
        { duplicateSameTargetRootsOnTarget: "opencode" },
        "policy-refusal",
        "duplicate deployed copies",
      ],
      [
        "consumer-alt-root-symlink",
        { symlinkAltTargetRootOnTarget: "opencode" },
        "policy-refusal",
        "deployed symlink skill path: .agents/skills/ship/SKILL.md",
      ],
      [
        "consumer-inroot-ancestor-symlink-hash",
        { inRootAncestorSymlinkHashOnTarget: "claude" },
        "policy-refusal",
        "deployed_file_hashes mismatch on inroot-alias/ship/SKILL.md",
      ],
      [
        "consumer-dotslash-hash-path",
        { dotSlashHashPathOnTarget: "claude" },
        "policy-refusal",
        "deployed_file_hashes mismatch on ./.claude/skills/ship/SKILL.md",
      ],
      [
        "consumer-dir-hash-target",
        { dirHashTargetOnTarget: "claude" },
        "policy-refusal",
        "deployed_file_hashes mismatch on .claude/skills/ship",
      ],
      [
        "consumer-broken-cross-target-parent-symlink",
        { brokenCrossTargetParentSymlinkOnTarget: "claude" },
        "policy-refusal",
        "unexpected cross-target deployment at .agents/skills",
      ],
      [
        "consumer-prefix-content-hash",
        {
          rawConsumerLockOnTarget: {
            target: "claude",
            yaml: [
              'lockfile_version: "4"',
              "dependencies:",
              "  - name: superman",
              "    package_type: agent_plugin",
              `    content_hash: xsha256:${"a".repeat(64)}`,
              "    deployed_files:",
              "      - .claude/skills/ship/SKILL.md",
              "",
            ].join("\n"),
          },
        },
        "incomplete-report",
        "missing valid content_hash",
      ],
      [
        "consumer-suffix-content-hash",
        {
          rawConsumerLockOnTarget: {
            target: "claude",
            yaml: [
              'lockfile_version: "4"',
              "dependencies:",
              "  - name: superman",
              "    package_type: agent_plugin",
              `    content_hash: sha256:${"a".repeat(65)}`,
              "    deployed_files:",
              "      - .claude/skills/ship/SKILL.md",
              "",
            ].join("\n"),
          },
        },
        "incomplete-report",
        "missing valid content_hash",
      ],
      [
        "consumer-lockfile-version-a1",
        {
          rawConsumerLockOnTarget: {
            target: "claude",
            yaml: ['lockfile_version: "a1"', "dependencies:", "  - name: superman", ""].join("\n"),
          },
        },
        "incomplete-report",
        "invalid apm.lock.yaml",
      ],
      [
        "consumer-lockfile-version-1a",
        {
          rawConsumerLockOnTarget: {
            target: "claude",
            yaml: ['lockfile_version: "1a"', "dependencies:", "  - name: superman", ""].join("\n"),
          },
        },
        "incomplete-report",
        "invalid apm.lock.yaml",
      ],
      [
        "consumer-scalar-dep-entry",
        {
          rawConsumerLockOnTarget: {
            target: "claude",
            yaml: ['lockfile_version: "4"', "dependencies:", "  - just-a-string", ""].join("\n"),
          },
        },
        "incomplete-report",
        "resolved no superman package",
      ],
      [
        "consumer-mixed-nonstring-deployed-files",
        {
          rawConsumerLockOnTarget: {
            target: "claude",
            yaml: [
              'lockfile_version: "4"',
              "dependencies:",
              "  - name: superman",
              "    package_type: agent_plugin",
              `    content_hash: sha256:${"a".repeat(64)}`,
              "    deployed_files:",
              "      - .claude/skills/ship/SKILL.md",
              "      - 123",
              "",
            ].join("\n"),
          },
        },
        "incomplete-report",
        "recorded no deployed_files",
      ],
      [
        "consumer-empty-deployed-files",
        {
          rawConsumerLockOnTarget: {
            target: "claude",
            yaml: [
              'lockfile_version: "12"',
              "dependencies:",
              "  - name: superman",
              "    package_type: agent_plugin",
              `    content_hash: sha256:${realPluginSha}`,
              "    deployed_files: []",
              "",
            ].join("\n"),
          },
        },
        "incomplete-report",
        "recorded no deployed_files",
      ],
      [
        "consumer-double-slash-deployed-path",
        {
          rawConsumerLockOnTarget: {
            target: "claude",
            yaml: [
              'lockfile_version: "12"',
              "dependencies:",
              "  - name: superman",
              "    package_type: agent_plugin",
              `    content_hash: sha256:${realPluginSha}`,
              "    deployed_files:",
              "      - .claude//skills/ship/SKILL.md",
              "",
            ].join("\n"),
          },
        },
        "stale-report",
        "unsafe deployed_files path",
      ],
      [
        "consumer-nonmatching-string-deployed-hash",
        {
          rawConsumerLockOnTarget: {
            target: "claude",
            yaml: [
              'lockfile_version: "12"',
              "dependencies:",
              "  - name: superman",
              "    package_type: agent_plugin",
              `    content_hash: sha256:${realPluginSha}`,
              "    deployed_files:",
              "      - .claude/skills/ship/SKILL.md",
              "    deployed_file_hashes:",
              "      .claude/skills/ship/SKILL.md: not-a-sha",
              "",
            ].join("\n"),
          },
        },
        "policy-refusal",
        "deployed_file_hashes mismatch",
      ],
      [
        "consumer-array-content-hash",
        {
          rawConsumerLockOnTarget: {
            target: "claude",
            yaml: [
              'lockfile_version: "4"',
              "dependencies:",
              "  - name: superman",
              "    package_type: agent_plugin",
              "    content_hash:",
              `      - sha256:${realPluginSha}`,
              "    deployed_files:",
              "      - .claude/skills/ship/SKILL.md",
              "",
            ].join("\n"),
          },
        },
        "incomplete-report",
        "missing valid content_hash",
      ],
      [
        "consumer-nonhex-content-hash",
        {
          rawConsumerLockOnTarget: {
            target: "claude",
            yaml: [
              'lockfile_version: "4"',
              "dependencies:",
              "  - name: superman",
              "    package_type: agent_plugin",
              `    content_hash: sha256:${"g".repeat(64)}`,
              "    deployed_files:",
              "      - .claude/skills/ship/SKILL.md",
              "",
            ].join("\n"),
          },
        },
        "incomplete-report",
        "missing valid content_hash",
      ],
      [
        "consumer-short-content-hash",
        {
          rawConsumerLockOnTarget: {
            target: "claude",
            yaml: [
              'lockfile_version: "4"',
              "dependencies:",
              "  - name: superman",
              "    package_type: agent_plugin",
              "    content_hash: sha256:a",
              "    deployed_files:",
              "      - .claude/skills/ship/SKILL.md",
              "",
            ].join("\n"),
          },
        },
        "incomplete-report",
        "missing valid content_hash",
      ],
      [
        "consumer-array-deployed-hash-value",
        {
          rawConsumerLockOnTarget: {
            target: "claude",
            yaml: [
              'lockfile_version: "4"',
              "dependencies:",
              "  - name: superman",
              "    package_type: agent_plugin",
              `    content_hash: sha256:${realPluginSha}`,
              "    deployed_files:",
              "      - .claude/skills/ship/SKILL.md",
              "    deployed_file_hashes:",
              "      .claude/skills/ship/SKILL.md:",
              `        - sha256:${realShipSha}`,
              "",
            ].join("\n"),
          },
        },
        "policy-refusal",
        "deployed_file_hashes mismatch",
      ],
      [
        "consumer-backslash-deployed-path",
        {
          rawConsumerLockOnTarget: {
            target: "claude",
            yaml: [
              'lockfile_version: "4"',
              "dependencies:",
              "  - name: superman",
              "    package_type: agent_plugin",
              `    content_hash: sha256:${"a".repeat(64)}`,
              "    deployed_files:",
              "      - .claude\\skills\\ship\\SKILL.md",
              "",
            ].join("\n"),
          },
        },
        "stale-report",
        "unsafe deployed_files path",
      ],
      [
        "pack-author-numeric",
        {
          packRawContent: JSON.stringify({
            name: "superman",
            version: "0.1.0",
            author: 123,
          }),
        },
        "policy-refusal",
        "author drift",
      ],
      [
        "pack-deleted-plugin-manifest",
        { packDeleteManifest: true },
        "policy-refusal",
        "missing or non-regular plugin.json",
      ],
      [
        "pack-symlinked-plugin-manifest",
        { packSymlinkManifest: true },
        "policy-refusal",
        "replaced plugin.json with symlink",
      ],
    ];

    for (const [label, behavior, expectedKind, reasonSubstr] of failureBehaviors) {
      const outcome = await runG14Apm(makeDirectG14Ctx(cleanPkg, buildFakeApmResponder(behavior).host));
      expect(outcome.status, label).toBe("fail");
      expect(outcome.kind, `${label}: ${outcome.reason ?? ""}`).toBe(expectedKind);
      if (reasonSubstr) expect(outcome.reason, label).toContain(reasonSubstr);
    }
  });

  test("real fake-APM executable process seam executes all 9 apm subprocess steps end-to-end", async () => {
    const pkgDir = makeApmPackageFixture({
      toolAssets: makeValidApmToolAssets("0.40.0", "accepted"),
    });
    const fakeApmBin = writeFakeApmNodeScript(join(makeTempDir("superman-fake-apm-bin-"), "bin"), "0.40.0");
    const res = await runG14Apm(
      makeDirectG14Ctx(pkgDir, nodeHost(), {
        leg: "macos-arm64",
        env: cleanAffectedEnv({ APM_BIN: fakeApmBin }),
      }),
    );
    expect(res.status, res.reason).toBe("pass");
    expect(res.toolVersion).toBe("0.40.0");
    expect(res.metrics).toEqual({ overlaySkills: 2, targetsEvaluated: 4 });
  }, 360_000);

  test("public CLI seam runs G14 on pre-pr (with --affected full scope) and ci across 3 native legs, records tools.apm, and omits G14 from pre-commit", async () => {
    const shipBody = "---\nname: ship\ndescription: Ship.\n---\nShip skill.\n";
    const adrBody = "---\nname: adr-rule\ndescription: ADR.\n---\nADR skill.\n";
    const config = affectedConfig({
      globs: [{ match: "src/**", target: "src-tests", test: ["pnpm", "exec", "vitest", "run"] }],
    });
    const bootstrap = {
      version: 1,
      tools: { apm: "0.40.0" },
      stages: {
        "pre-commit": { feedback: "partial", scope: "staged", gates: ["G1", "G2", "G3", "G4", "G5", "G9", "G10"] },
        "pre-pr": {
          feedback: "full",
          scope: "full",
          gates: ["G1", "G2", "G3", "G4", "G5", "G6", "G7", "G8", "G9", "G10", "G11", "G14"],
        },
        ci: {
          feedback: "full",
          scope: "full",
          gates: ["G1", "G2", "G3", "G4", "G5", "G6", "G7", "G8", "G9", "G10", "G11", "G14"],
        },
        nightly: {
          feedback: "full",
          scope: "full",
          gates: ["G1", "G2", "G3", "G4", "G5", "G6", "G7", "G8", "G9", "G10", "G11"],
        },
      },
      quality: {
        duplication: { corpus: "src/**/*.ts", minTokens: 50, minLines: 5 },
        mutation: { scope: ["src/**/*.ts", "!**/*.test.ts"], critical: [] },
      },
    };
    const commonFiles: Record<string, string> = {
      "superman.config.json": `${JSON.stringify(config, null, 2)}\n`,
      "test/a.test.ts": "export const ok = true;\n",
      "plugin.json": `${JSON.stringify(renderRootPluginManifest({ version: "0.1.0" }), null, 2)}\n`,
      "apm.yml": renderApmManifest({
        version: "0.1.0",
        description: "Superman overlay skills for human-in-the-loop agent guardrails.",
        author: "r3dlex",
      }),
      "apm.lock.yaml": 'lockfile_version: "1"\ndependencies: []\n',
      "skills/ship/SKILL.md": shipBody,
      "skills/adr-rule/SKILL.md": adrBody,
      ".superman/ci/bootstrap.json": `${JSON.stringify(bootstrap, null, 2)}\n`,
      ".superman/ci/tool-assets.json": `${JSON.stringify(makeValidApmToolAssets("0.40.0", "accepted"), null, 2)}\n`,
    };
    const baseSha = "1".repeat(40);
    const headSha = "2".repeat(40);
    const mergeSha = "3".repeat(40);
    const baseTree = { ...commonFiles, "src/a.ts": "export const a = 1;\n" };
    const headTree = { ...commonFiles, "src/a.ts": "export const a = 2;\n" };
    const repoDir = makeTempDir("superman-g14-cli-repo-");
    for (const [rel, text] of Object.entries(headTree)) {
      const full = join(repoDir, ...rel.split("/"));
      mkdirSync(dirname(full), { recursive: true });
      writeFileSync(full, text, "utf8");
    }
    let activeHead = headSha;
    const virtualHost = buildCliVirtualGitAndApmHost({
      repoDir,
      baseSha,
      headSha,
      mergeSha,
      currentHead: () => activeHead,
      branch: "ticket/demo-13",
      trees: { [baseSha]: baseTree, [headSha]: headTree, [mergeSha]: headTree },
    }).host;

    const preCommitRes = await cliRun(["gate", "pre-commit"], {
      cwd: repoDir,
      host: virtualHost,
      env: cleanAffectedEnv(),
    });
    expect(preCommitRes.code, preCommitRes.stderr).toBe(0);
    expect(preCommitRes.stdout).not.toContain("G14");
    const preCommitDir = join(repoDir, ".git", "superman", "receipts");
    const preCommitFiles = readdirSync(preCommitDir);
    expect(preCommitFiles.length).toBe(1);
    const preCommitReceipt = JSON.parse(readFileSync(join(preCommitDir, preCommitFiles[0] as string), "utf8")) as {
      results: { gate: string }[];
    };
    expect(preCommitReceipt.results.map((r) => r.gate)).not.toContain("G14");

    const prePrReceiptPath = ".superman-ci/pre-pr.json";
    const prePrRes = await cliRun(
      ["gate", "pre-pr", "--affected", "--gate", "G14", "--base", baseSha, "--receipt", prePrReceiptPath],
      {
        cwd: repoDir,
        host: virtualHost,
        env: cleanAffectedEnv(),
      },
    );
    expect(prePrRes.code, prePrRes.stderr).toBe(0);
    const prePrReceipt = JSON.parse(readFileSync(join(repoDir, prePrReceiptPath), "utf8")) as {
      tools: Record<string, unknown>;
      results: { gate: string; status: string; toolVersion?: string; evidence?: { scope?: unknown } }[];
    };
    expect(prePrReceipt.tools).toMatchObject({ apm: "0.40.0" });
    expect(prePrReceipt.results[0]?.evidence?.scope).toEqual({
      mode: "full",
      cache: "never",
      reason: "APM compatibility gate runs full non-vacuous checks and consumer-install probes fresh",
    });
    expect(prePrReceipt.results).toEqual([
      expect.objectContaining({ gate: "G14", status: "pass", toolVersion: "0.40.0" }),
    ]);

    activeHead = mergeSha;
    const eventPath = join(makeTempDir("superman-g14-ev-"), "event.json");
    writeJson(eventPath, {
      pull_request: {
        head: { sha: headSha, ref: "ticket/demo-13" },
        base: { sha: baseSha, ref: "main" },
        merge_commit_sha: mergeSha,
      },
    });
    for (const leg of ["darwin-arm64", "linux-x64", "linux-arm64"]) {
      const ciReceiptPath = `.superman-ci/ci-${leg}.json`;
      const ciRes = await cliRun(["gate", "ci", "--base", baseSha, "--gate", "G14", "--receipt", ciReceiptPath], {
        cwd: repoDir,
        host: virtualHost,
        env: cleanAffectedEnv({
          SUPERMAN_LEG: leg,
          GITHUB_ACTIONS: "true",
          GITHUB_EVENT_NAME: "pull_request",
          GITHUB_EVENT_PATH: eventPath,
          GITHUB_SHA: mergeSha,
          GITHUB_RUN_ID: "101",
          GITHUB_RUN_ATTEMPT: "1",
        }),
      });
      expect(ciRes.code, `${leg}: ${ciRes.stderr}`).toBe(0);
      const ciReceipt = JSON.parse(readFileSync(join(repoDir, ciReceiptPath), "utf8")) as Record<string, unknown>;
      expect(ciReceipt.verdict).toBe("partial-feedback");
      expect(ciReceipt.tools).toMatchObject({ apm: "0.40.0" });
    }
  });
});
