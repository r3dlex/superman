import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, describe, expect, test, vi } from "vitest";
import { canonicalJson } from "../src/core/canonicalJson.ts";
import { sha256Hex } from "../src/core/hash.ts";
import { runStageGate } from "../src/gates/gateRunner.ts";
import { renderRootPluginManifest } from "../src/releaseVersion.ts";
import { configTemplate } from "../src/templates/config.ts";
import { DERIVED_RELEASE_VERSION_PATHS } from "../src/versionBump.ts";
import { cleanAffectedEnv } from "./support/affectedEnv.ts";
import { type Row, responderHost } from "./support/execHost.ts";

vi.setConfig({ testTimeout: 360_000, hookTimeout: 360_000 });

type VersionBumpClass = "major" | "minor" | "patch" | "none";

const directories: string[] = [];
const FIXED_NOW = () => new Date("2026-12-24T23:00:00.000Z");
const BASE_SHA = "1".repeat(40);
const HEAD_SHA = "2".repeat(40);
const MERGE_SHA = "3".repeat(40);

afterAll(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

function writeDiskFile(root: string, rel: string, content: string): void {
  const full = join(root, rel);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, content, "utf8");
}

function versionFiles(version: string): Record<string, string> {
  return {
    "plugin.json": `${JSON.stringify(renderRootPluginManifest({ version }), null, 2)}\n`,
    "package.json": `${JSON.stringify({ name: "superman", version }, null, 2)}\n`,
    ".claude-plugin/plugin.json": `${JSON.stringify(
      {
        name: "superman",
        version,
        description: "Superman overlay skills.",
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
        description: "Superman overlay skills.",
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
}

function prBody(declarationBlock?: string): string {
  return [
    "## Summary",
    "",
    "Implements Ticket 81.",
    ...(declarationBlock ? ["", declarationBlock] : []),
    "",
    "## Agent's choices for review",
    "",
    "None.",
    "",
    "## Evidence",
    "",
    "Vitest suite green.",
    "",
    "## Merge Danger",
    "",
    "Low.",
    "",
    "## Rule conflict",
    "",
    "None.",
  ].join("\n");
}

function makeLsTree(files: Record<string, string>): string {
  const entries = Object.keys(files)
    .sort()
    .map((path, index) => `100644 blob ${String(index + 1).padStart(40, "0")}\t${path}`);
  return entries.length ? `${entries.join("\0")}\0` : "";
}

function setupVirtualGateFixture(input: {
  branch?: string;
  baseFiles: Record<string, string>;
  headFiles?: Record<string, string> | null;
  mergeFiles?: Record<string, string>;
  prEventBody?: string;
  diskFiles?: Record<string, string>;
}) {
  const cwd = mkdtempSync(join(tmpdir(), "superman-gate-vb-"));
  const gitDir = join(cwd, ".git");
  mkdirSync(join(gitDir, "superman", "receipts"), { recursive: true });
  directories.push(cwd);

  const config = JSON.parse(
    configTemplate({
      repoKind: "ts",
      repo: "r3dlex/superman",
      approver: "alice",
      appId: 12345,
      appSlug: "demo-bot",
      requiredChecks: [{ workflow: ".github/workflows/ci.yml", job: "ci", app: "github-actions" }],
    }),
  ) as Record<string, unknown>;
  (config.gates as Record<string, unknown>).comments = { enabled: false };
  const paths = config.paths as { protected: string[] };
  paths.protected = [...paths.protected, "plugin.json", ".claude-plugin/**", ".codex-plugin/**", "superman.lock.json"];
  writeDiskFile(cwd, "superman.config.json", `${JSON.stringify(config, null, 2)}\n`);
  for (const [rel, content] of Object.entries(input.diskFiles ?? {})) writeDiskFile(cwd, rel, content);

  const branch = input.branch ?? "ticket/demo-01";
  const isCi = input.prEventBody !== undefined;
  const evaluatedSha = isCi ? MERGE_SHA : HEAD_SHA;
  const resolvedHead = input.headFiles ?? input.baseFiles;
  const mergeFiles = input.mergeFiles ?? resolvedHead;
  const trees: Record<string, Record<string, string>> = {
    [BASE_SHA]: input.baseFiles,
    ...(input.headFiles === null ? {} : { [HEAD_SHA]: resolvedHead }),
    [MERGE_SHA]: mergeFiles,
  };

  const allPaths = new Set([...Object.keys(input.baseFiles), ...Object.keys(mergeFiles)]);
  const diffFiles = [...allPaths].filter((p) => input.baseFiles[p] !== mergeFiles[p]).sort();

  let lsTreeRecursiveCount = 0;
  const rows: Row[] = [
    [({ program, args }) => program === "git" && args[1] === "--show-toplevel", { stdout: `${cwd}\n` }],
    [
      ({ program, args }) => program === "git" && args.includes("--absolute-git-dir"),
      { stdout: `${gitDir}\n${gitDir}\n${cwd}\n` },
    ],
    [({ program, args }) => program === "git" && args.includes("origin/main^{commit}"), { stdout: `${BASE_SHA}\n` }],
    [({ program, args }) => program === "git" && args.includes("HEAD^{commit}"), { stdout: `${evaluatedSha}\n` }],
    [({ program, args }) => program === "git" && args[0] === "symbolic-ref", { stdout: `${branch}\n` }],
    [
      ({ program, args }) => program === "git" && args.includes("superman/receipts"),
      { stdout: ".git/superman/receipts\n" },
    ],
    [({ program, args }) => program === "git" && args[0] === "status", { stdout: "" }],
    [({ program, args }) => program === "git" && args.includes("ls-files"), { stdout: "" }],
    [
      ({ program, args }) => program === "git" && args[0] === "rev-list" && args.includes("--parents"),
      { stdout: `${MERGE_SHA} ${BASE_SHA} ${HEAD_SHA}\n` },
    ],
    [
      ({ program, args }) => program === "git" && args.includes("ls-tree") && args.includes("--name-only"),
      ({ args }) => {
        const tree = trees[args.at(-1) ?? ""];
        if (!tree) return { status: 128, stderr: "unknown tree" };
        const names = Object.keys(tree).sort();
        return { stdout: names.length ? `${names.join("\0")}\0` : "" };
      },
    ],
    [
      ({ program, args }) => program === "git" && args.includes("ls-tree"),
      ({ args }) => {
        if (args.includes("-r")) lsTreeRecursiveCount += 1;
        const tree = trees[args.at(-1) ?? ""];
        return tree ? { stdout: makeLsTree(tree) } : { status: 128, stderr: "unknown tree" };
      },
    ],
    [
      ({ program, args }) => program === "git" && args[0] === "diff" && args.includes("--name-only"),
      ({ args }) => {
        const dash = args.indexOf("--");
        const prefix = dash >= 0 ? args[dash + 1] : undefined;
        const filtered = prefix ? diffFiles.filter((f) => f === prefix || f.startsWith(`${prefix}/`)) : diffFiles;
        return { stdout: filtered.length ? `${filtered.join("\0")}\0` : "" };
      },
    ],
    [
      ({ program, args }) => program === "git" && args[0] === "diff" && args.includes("-U0"),
      { stdout: "@@ -5 +5 @@\n-**Status:** ready-for-agent\n+**Status:** resolved\n" },
    ],
    [
      ({ program, args }) => program === "git" && args[0] === "show",
      ({ args }) => {
        const spec = args[1] ?? "";
        const colon = spec.indexOf(":");
        const rev = spec.slice(0, colon);
        const path = spec.slice(colon + 1);
        const content = trees[rev]?.[path];
        return content !== undefined ? { stdout: content } : { status: 128, stderr: "missing" };
      },
    ],
    [
      ({ program, args }) => program === "node" && args[0] === "-e",
      { stdout: JSON.stringify({ version: "v26.0.0", nodeDenoGlobal: "undefined" }) },
    ],
  ];

  const { host } = responderHost(rows, cwd);
  let env = cleanAffectedEnv();
  if (isCi) {
    const eventPath = join(cwd, "event.json");
    writeFileSync(
      eventPath,
      JSON.stringify({
        pull_request: {
          head: { sha: HEAD_SHA, ref: branch },
          base: { sha: BASE_SHA },
          merge_commit_sha: MERGE_SHA,
          body: input.prEventBody,
        },
      }),
      "utf8",
    );
    env = cleanAffectedEnv({
      GITHUB_ACTIONS: "true",
      GITHUB_EVENT_NAME: "pull_request",
      GITHUB_EVENT_PATH: eventPath,
      GITHUB_SHA: MERGE_SHA,
      HEAD_REF: branch,
    });
  }
  return { cwd, host, env, lsTreeRecursiveCalls: () => lsTreeRecursiveCount };
}

function baseRepoFiles(version: string): Record<string, string> {
  return {
    ".scratch/demo/spec.md": "# Demo Spec\n",
    ".scratch/demo/issues/01-feature.md":
      "# 01: Feature\n\n**Blocked by:** None\n\n**Status:** ready-for-agent\n\n**Kind:** behavior\n",
    "src/feature.ts": "export const value = 1;\n",
    "skills/ship/SKILL.md": "# Ship v1\n",
    ...versionFiles(version),
  };
}

describe("runStageGate G8 — PR-carried version-bump protocol", () => {
  test("local pre-pr checks synced version fields and single forward SemVer step without requiring a PR body", async () => {
    const cases: readonly [VersionBumpClass, string][] = [
      ["major", "1.0.0"],
      ["minor", "0.2.0"],
      ["patch", "0.1.1"],
      ["none", "0.1.0"],
    ];

    for (const [expectedClass, headVersion] of cases) {
      const fixture = setupVirtualGateFixture({
        baseFiles: baseRepoFiles("0.1.0"),
        headFiles: {
          ...baseRepoFiles("0.1.0"),
          ...versionFiles(headVersion),
          "src/feature.ts": `export const value = "${headVersion}";\n`,
          ".scratch/demo/issues/01-feature.md":
            "# 01: Feature\n\n**Blocked by:** None\n\n**Status:** resolved\n\n**Kind:** behavior\n",
        },
      });
      const outcome = await runStageGate({
        cwd: fixture.cwd,
        stage: "pre-pr",
        gate: "G8",
        host: fixture.host,
        env: fixture.env,
        now: FIXED_NOW,
      });
      expect(outcome.code, `${expectedClass}: ${outcome.stderr}`).toBe(0);
      expect(fixture.lsTreeRecursiveCalls()).toBe(8);
      const receipt = JSON.parse(readFileSync(outcome.receipt as string, "utf8"));
      expect(receipt.versionBump).toEqual({
        baseVersion: "0.1.0",
        headVersion,
        inferredClass: expectedClass,
        derivedSynced: true,
      });
    }

    const skippedSpec = setupVirtualGateFixture({
      branch: "spec/demo",
      baseFiles: baseRepoFiles("0.1.0"),
      headFiles: {
        ...baseRepoFiles("0.1.0"),
        "plugin.json": `${JSON.stringify(renderRootPluginManifest({ version: "0.3.0" }), null, 2)}\n`,
      },
    });
    const skippedRes = await runStageGate({
      cwd: skippedSpec.cwd,
      stage: "pre-pr",
      gate: "G8",
      host: skippedSpec.host,
      env: skippedSpec.env,
      now: FIXED_NOW,
    });
    expect(skippedRes.code).toBe(1);
    expect(skippedRes.stderr).toContain("G8:");
    expect(skippedRes.stderr).not.toContain("integration ");
  });

  test("CI G8 validates exact next(baseVersion, declaredClass) for major, minor, patch, and none and binds receipt.versionBump", async () => {
    const cases: readonly [VersionBumpClass, string, string][] = [
      ["major", "1.0.0", "Breaking CLI exit-code contract change."],
      ["minor", "0.2.0", "Adds PR-carried version-bump protocol."],
      ["patch", "0.1.1", "Fixes edge case in path policy."],
      ["none", "0.1.0", "Internal test refactor with no shipped artifact change."],
    ];

    for (const [bumpClass, headVersion, rationale] of cases) {
      const fixture = setupVirtualGateFixture({
        baseFiles: baseRepoFiles("0.1.0"),
        headFiles: {
          ...baseRepoFiles("0.1.0"),
          ...versionFiles(headVersion),
          "src/feature.ts": `export const value = "${headVersion}";\n`,
        },
        prEventBody: prBody(`Version-Bump: ${bumpClass}\nRationale: ${rationale}`),
      });
      const outcome = await runStageGate({
        cwd: fixture.cwd,
        stage: "ci",
        gate: "G8",
        host: fixture.host,
        env: fixture.env,
        now: FIXED_NOW,
      });
      expect(outcome.code, `${bumpClass}: ${outcome.stderr}`).toBe(0);
      const receipt = JSON.parse(readFileSync(outcome.receipt as string, "utf8"));
      expect(receipt.versionBump).toEqual({
        bumpClass,
        rationale,
        declarationDigest: sha256Hex(canonicalJson({ bumpClass, rationale })),
        baseVersion: "0.1.0",
        headVersion,
        expectedHeadVersion: headVersion,
        matches: true,
        derivedSynced: true,
      });
    }

    const specNone = setupVirtualGateFixture({
      branch: "spec/demo",
      baseFiles: baseRepoFiles("0.1.0"),
      headFiles: {
        ...baseRepoFiles("0.1.0"),
        ".scratch/demo/spec.md": "# Demo Spec Updated\n",
      },
      prEventBody: prBody("Version-Bump: none\nRationale: Governance specification update only."),
    });
    const specOutcome = await runStageGate({
      cwd: specNone.cwd,
      stage: "ci",
      gate: "G8",
      host: specNone.host,
      env: specNone.env,
      now: FIXED_NOW,
    });
    expect(specOutcome.code, specOutcome.stderr).toBe(0);
    const specReceipt = JSON.parse(readFileSync(specOutcome.receipt as string, "utf8"));
    expect(specReceipt.results).toEqual([
      { gate: "G4", status: "pass" },
      { gate: "G8", status: "n/a", reason: "spec-kind" },
    ]);
    expect(specReceipt.versionBump).toMatchObject({
      bumpClass: "none",
      baseVersion: "0.1.0",
      headVersion: "0.1.0",
      expectedHeadVersion: "0.1.0",
      matches: true,
      derivedSynced: true,
    });

    const chorePatch = setupVirtualGateFixture({
      branch: "chore/skills-ship-fix",
      baseFiles: baseRepoFiles("0.1.0"),
      headFiles: {
        ...baseRepoFiles("0.1.0"),
        ...versionFiles("0.1.1"),
        "skills/ship/SKILL.md": "# Ship v2\n",
      },
      prEventBody: prBody("Version-Bump: patch\nRationale: Fixes ship skill workflow wording."),
    });
    const choreOutcome = await runStageGate({
      cwd: chorePatch.cwd,
      stage: "ci",
      gate: "G8",
      host: chorePatch.host,
      env: chorePatch.env,
      now: FIXED_NOW,
    });
    expect(choreOutcome.code, choreOutcome.stderr).toBe(0);
    const choreReceipt = JSON.parse(readFileSync(choreOutcome.receipt as string, "utf8"));
    expect(choreReceipt.versionBump).toMatchObject({
      bumpClass: "patch",
      baseVersion: "0.1.0",
      headVersion: "0.1.1",
      expectedHeadVersion: "0.1.1",
      matches: true,
      derivedSynced: true,
    });
  });

  test("CI G8 fails closed on missing, invalid, or duplicate Version-Bump declarations and missing or empty Rationale", async () => {
    const invalidBodies = [
      prBody(),
      prBody("Version-Bump: preminor\nRationale: Invalid pre-1.0 bump class."),
      prBody("Version-Bump:\nRationale: Empty class."),
      prBody("Version-Bump: minor\nRationale: First.\n\nVersion-Bump: patch\nRationale: Second."),
      prBody("Version-Bump: none"),
      prBody("Version-Bump: none\nRationale:   "),
    ];

    for (const body of invalidBodies) {
      const fixture = setupVirtualGateFixture({
        baseFiles: baseRepoFiles("0.1.0"),
        headFiles: {
          ...baseRepoFiles("0.1.0"),
          "src/feature.ts": "export const value = 2;\n",
        },
        prEventBody: body,
      });
      const outcome = await runStageGate({
        cwd: fixture.cwd,
        stage: "ci",
        gate: "G8",
        host: fixture.host,
        env: fixture.env,
        now: FIXED_NOW,
      });
      expect(outcome.code, body).toBe(1);
      expect(outcome.stderr).toContain("G8:");
      const receipt = JSON.parse(readFileSync(outcome.receipt as string, "utf8"));
      expect(receipt.results.find((r: { gate: string }) => r.gate === "G8")?.status).toBe("fail");
      expect(Object.hasOwn(receipt.versionBump, "matches")).toBe(false);
    }
  });

  test("CI G8 fails closed on wrong bump class, none with drift, stale-base version, and split derived version fields", async () => {
    for (const wrongClass of ["patch", "major", "none"] as const) {
      const wrongFixture = setupVirtualGateFixture({
        baseFiles: baseRepoFiles("0.1.0"),
        headFiles: { ...baseRepoFiles("0.1.0"), ...versionFiles("0.2.0") },
        prEventBody: prBody(`Version-Bump: ${wrongClass}\nRationale: Mismatched class.`),
      });
      const outcome = await runStageGate({
        cwd: wrongFixture.cwd,
        stage: "ci",
        gate: "G8",
        host: wrongFixture.host,
        env: wrongFixture.env,
        now: FIXED_NOW,
      });
      expect(outcome.code, wrongClass).toBe(1);
      expect(outcome.stderr).toContain(`Version-Bump: ${wrongClass}`);
      const wrongReceipt = JSON.parse(readFileSync(outcome.receipt as string, "utf8"));
      expect(wrongReceipt.versionBump.matches).toBe(false);
    }

    const staleBase = setupVirtualGateFixture({
      baseFiles: baseRepoFiles("0.2.0"),
      headFiles: { ...baseRepoFiles("0.2.0"), ...versionFiles("0.2.0"), "src/feature.ts": "export const value = 2;\n" },
      prEventBody: prBody("Version-Bump: minor\nRationale: Computed against old 0.1.0 base."),
    });
    const staleOutcome = await runStageGate({
      cwd: staleBase.cwd,
      stage: "ci",
      gate: "G8",
      host: staleBase.host,
      env: staleBase.env,
      now: FIXED_NOW,
    });
    expect(staleOutcome.code).toBe(1);
    expect(staleOutcome.stderr).toContain('expected "0.3.0"');

    for (const derivedPath of DERIVED_RELEASE_VERSION_PATHS) {
      const splitMerge = {
        ...baseRepoFiles("0.1.0"),
        ...versionFiles("0.2.0"),
        [derivedPath]: versionFiles("0.1.0")[derivedPath],
      };
      const splitFixture = setupVirtualGateFixture({
        baseFiles: baseRepoFiles("0.1.0"),
        headFiles: { ...baseRepoFiles("0.1.0"), ...versionFiles("0.2.0") },
        mergeFiles: splitMerge,
        prEventBody: prBody("Version-Bump: minor\nRationale: Merge conflict left split derived field."),
      });
      const splitOutcome = await runStageGate({
        cwd: splitFixture.cwd,
        stage: "ci",
        gate: "G8",
        host: splitFixture.host,
        env: splitFixture.env,
        now: FIXED_NOW,
      });
      expect(splitOutcome.code, derivedPath).toBe(1);
      expect(splitOutcome.stderr).toContain(derivedPath);
    }

    const specSplitMergeOnly = setupVirtualGateFixture({
      branch: "spec/demo",
      baseFiles: baseRepoFiles("0.1.0"),
      headFiles: { ...baseRepoFiles("0.1.0"), ".scratch/demo/spec.md": "# Demo Spec Updated\n" },
      mergeFiles: {
        ...baseRepoFiles("0.1.0"),
        ".scratch/demo/spec.md": "# Demo Spec Updated\n",
        ".claude-plugin/plugin.json": versionFiles("0.2.0")[".claude-plugin/plugin.json"],
      },
      prEventBody: prBody("Version-Bump: none\nRationale: Spec PR merge left split derived manifest."),
    });
    const specSplitMergeOutcome = await runStageGate({
      cwd: specSplitMergeOnly.cwd,
      stage: "ci",
      gate: "G8",
      host: specSplitMergeOnly.host,
      env: specSplitMergeOnly.env,
      now: FIXED_NOW,
    });
    expect(specSplitMergeOutcome.code).toBe(1);
    expect(specSplitMergeOutcome.stderr).toContain("integration .claude-plugin/plugin.json");
    expect(JSON.parse(readFileSync(specSplitMergeOutcome.receipt as string, "utf8")).versionBump.derivedSynced).toBe(
      false,
    );

    const specSplit = setupVirtualGateFixture({
      branch: "spec/demo",
      baseFiles: baseRepoFiles("0.1.0"),
      headFiles: {
        ...baseRepoFiles("0.1.0"),
        ".claude-plugin/plugin.json": versionFiles("0.2.0")[".claude-plugin/plugin.json"],
      },
      prEventBody: prBody("Version-Bump: none\nRationale: Drifted derived plugin manifest on spec branch."),
    });
    const specSplitOutcome = await runStageGate({
      cwd: specSplit.cwd,
      stage: "ci",
      gate: "G8",
      host: specSplit.host,
      env: specSplit.env,
      now: FIXED_NOW,
    });
    expect(specSplitOutcome.code).toBe(1);
    expect(specSplitOutcome.stderr).toContain("G8:");
    expect(specSplitOutcome.stderr).toContain(".claude-plugin/plugin.json");

    const missingHeadTree = setupVirtualGateFixture({
      baseFiles: baseRepoFiles("0.1.0"),
      headFiles: null,
      mergeFiles: baseRepoFiles("0.1.0"),
      prEventBody: prBody("Version-Bump: none\nRationale: Missing head tree."),
    });
    const missingHeadRes = await runStageGate({
      cwd: missingHeadTree.cwd,
      stage: "ci",
      gate: "G8",
      host: missingHeadTree.host,
      env: missingHeadTree.env,
      now: FIXED_NOW,
    });
    expect(missingHeadRes.code).toBe(1);
    expect(missingHeadRes.stderr).toContain("G8: cannot read Git tree for PR head");

    const integrationDisagreesWithHead = setupVirtualGateFixture({
      baseFiles: baseRepoFiles("0.1.0"),
      headFiles: { ...baseRepoFiles("0.1.0"), ...versionFiles("0.2.0") },
      mergeFiles: baseRepoFiles("0.1.0"),
      prEventBody: prBody("Version-Bump: minor\nRationale: Merge dropped head version."),
    });
    const integrationDisagreesRes = await runStageGate({
      cwd: integrationDisagreesWithHead.cwd,
      stage: "ci",
      gate: "G8",
      host: integrationDisagreesWithHead.host,
      env: integrationDisagreesWithHead.env,
      now: FIXED_NOW,
    });
    expect(integrationDisagreesRes.code).toBe(1);
    expect(integrationDisagreesRes.stderr).toContain(
      'integration plugin.json version "0.1.0" disagrees with PR head "0.2.0"',
    );
    expect(JSON.parse(readFileSync(integrationDisagreesRes.receipt as string, "utf8")).versionBump.derivedSynced).toBe(
      false,
    );

    const noManifestBase = {
      ".scratch/demo/spec.md": "# Demo Spec\n",
      "src/feature.ts": "export const value = 1;\n",
    };
    const headOnlyManifest = setupVirtualGateFixture({
      branch: "spec/demo",
      baseFiles: noManifestBase,
      headFiles: { ...noManifestBase, ...versionFiles("0.1.0") },
      mergeFiles: noManifestBase,
      prEventBody: prBody("Version-Bump: none\nRationale: Head-only plugin.json missing from merge."),
    });
    const headOnlyOutcome = await runStageGate({
      cwd: headOnlyManifest.cwd,
      stage: "ci",
      gate: "G8",
      host: headOnlyManifest.host,
      env: headOnlyManifest.env,
      now: FIXED_NOW,
    });
    expect(headOnlyOutcome.code).toBe(1);
    expect(headOnlyOutcome.stderr).toContain("base plugin.json is missing");
    expect(headOnlyOutcome.stderr).not.toContain('"undefined"');

    const brokenHeadValidIntegration = setupVirtualGateFixture({
      baseFiles: baseRepoFiles("0.1.0"),
      headFiles: { ...baseRepoFiles("0.1.0"), "plugin.json": "{broken" },
      mergeFiles: baseRepoFiles("0.1.0"),
      prEventBody: prBody("Version-Bump: none\nRationale: Broken head plugin manifest."),
    });
    const brokenHeadCiOutcome = await runStageGate({
      cwd: brokenHeadValidIntegration.cwd,
      stage: "ci",
      gate: "G8",
      host: brokenHeadValidIntegration.host,
      env: brokenHeadValidIntegration.env,
      now: FIXED_NOW,
    });
    expect(brokenHeadCiOutcome.code).toBe(1);
    expect(brokenHeadCiOutcome.stderr).toContain("head plugin.json is invalid JSON");
    expect(brokenHeadCiOutcome.stderr).not.toContain('"undefined"');

    const mainBranchWithManifest = setupVirtualGateFixture({
      branch: "main",
      baseFiles: baseRepoFiles("0.1.0"),
      headFiles: baseRepoFiles("0.1.0"),
    });
    const mainOutcome = await runStageGate({
      cwd: mainBranchWithManifest.cwd,
      stage: "pre-pr",
      gate: "G8",
      host: mainBranchWithManifest.host,
      env: mainBranchWithManifest.env,
      now: FIXED_NOW,
    });
    const mainReceipt = JSON.parse(readFileSync(mainOutcome.receipt as string, "utf8"));
    expect(mainReceipt.versionBump).toBeUndefined();
  });

  test("leaves repositories without canonical plugin.json unaffected", async () => {
    const withoutManifest = {
      ".scratch/demo/spec.md": "# Demo Spec\n",
      ".scratch/demo/issues/01-feature.md":
        "# 01: Feature\n\n**Blocked by:** None\n\n**Status:** ready-for-agent\n\n**Kind:** behavior\n",
      "src/feature.ts": "export const value = 1;\n",
    };
    const fixture = setupVirtualGateFixture({
      baseFiles: withoutManifest,
      headFiles: { ...withoutManifest, "src/feature.ts": "export const value = 2;\n" },
      prEventBody: prBody(),
    });
    const outcome = await runStageGate({
      cwd: fixture.cwd,
      stage: "ci",
      gate: "G8",
      host: fixture.host,
      env: fixture.env,
      now: FIXED_NOW,
    });
    expect(outcome.code, outcome.stderr).toBe(0);
    const receipt = JSON.parse(readFileSync(outcome.receipt as string, "utf8"));
    expect(receipt.versionBump).toBeUndefined();
  });

  test("full-stage gate runner propagates versionBump through PolicyGateState into the full stage receipt", async () => {
    const bootstrap = JSON.stringify({
      policyInputs: [],
      stages: {
        "pre-commit": { feedback: "partial", scope: "staged", gates: ["G1"] },
        "pre-pr": { feedback: "partial", scope: "staged", gates: ["G4", "G8"] },
        ci: { feedback: "partial", scope: "staged", gates: ["G4", "G8"] },
        nightly: {
          feedback: "full",
          scope: "full",
          gates: ["G1", "G2", "G3", "G4", "G5", "G6", "G7", "G8", "G9", "G10", "G11"],
        },
      },
    });
    const base = { ...baseRepoFiles("0.1.0"), ".superman/ci/bootstrap.json": bootstrap };
    const head = {
      ...base,
      ...versionFiles("0.2.0"),
      "src/feature.ts": 'export const value = "0.2.0";\n',
      ".scratch/demo/issues/01-feature.md":
        "# 01: Feature\n\n**Blocked by:** None\n\n**Status:** resolved\n\n**Kind:** behavior\n",
    };
    const rationale = "Adds full-stage version-bump receipt binding.";
    const fixture = setupVirtualGateFixture({
      baseFiles: base,
      headFiles: head,
      diskFiles: { ".superman/ci/bootstrap.json": bootstrap },
      prEventBody: prBody(`Version-Bump: minor\nRationale: ${rationale}`),
    });
    const outcome = await runStageGate({
      cwd: fixture.cwd,
      stage: "pre-pr",
      host: fixture.host,
      env: { ...fixture.env, SUPERMAN_LEG: "linux-x64" },
      now: FIXED_NOW,
    });
    expect(outcome.code, outcome.stderr).toBe(0);
    const receipt = JSON.parse(readFileSync(outcome.receipt as string, "utf8"));
    expect(receipt.verdict).toBe("pass");
    expect(receipt.versionBump).toEqual({
      bumpClass: "minor",
      rationale,
      declarationDigest: sha256Hex(canonicalJson({ bumpClass: "minor", rationale })),
      baseVersion: "0.1.0",
      headVersion: "0.2.0",
      expectedHeadVersion: "0.2.0",
      matches: true,
      derivedSynced: true,
    });
  });
});
