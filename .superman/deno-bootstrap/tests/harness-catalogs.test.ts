// Public contract, G7 skills-verify, and G4 policy process suite for
// `spec/superman-v0-harness-catalogs` (spec §5.6, §10, §12.1, §17; ADR 0006,
// ADR 0016; ticket 10 protected-path follow-up).
//
// Verifies the adopted repo-root thin manifests (`.claude-plugin/plugin.json`,
// `.codex-plugin/plugin.json`), the Codex repo marketplace
// (`.agents/plugins/marketplace.json`), the finalized `superman` entry in
// `.claude-plugin/marketplace.json`, exact parity with Ticket 10's
// `src/harness.ts` / `src/release-tree.ts` and `.superman/release/manifest.json`,
// live G7 `superman skills verify --ci` under pinned Deno, and G4 enforcement
// through the real Deno `.superman/deno-bootstrap/pr-policy.ts` process boundary.
import assert from "node:assert/strict";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { type TestContext, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { loadConfig } from "../../../src/config.ts";
import { fixtureEnvironment, runOwned } from "../../ci/raw-fixture.ts";
import { DENO_LAUNCH_FLAGS, DENO_PERMISSIONS } from "../exec.ts";

const repository = realpathSync(resolve(dirname(fileURLToPath(import.meta.url)), "../../.."));
const policyPath = realpathSync(join(repository, ".superman/deno-bootstrap/pr-policy.ts"));
const cliMainPath = realpathSync(join(repository, "src/main.ts"));
const harnessModuleUrl = pathToFileURL(realpathSync(join(repository, "src/harness.ts"))).href;
const releaseTreeModuleUrl = pathToFileURL(realpathSync(join(repository, "src/release-tree.ts"))).href;

const claudePluginPath = join(repository, ".claude-plugin/plugin.json");
const claudeMarketplacePath = join(repository, ".claude-plugin/marketplace.json");
const codexPluginPath = join(repository, ".codex-plugin/plugin.json");
const codexMarketplacePath = join(repository, ".agents/plugins/marketplace.json");
const claudeSettingsPath = join(repository, ".claude/settings.json");
const lockPath = join(repository, "superman.lock.json");
const releaseManifestPath = join(repository, ".superman/release/manifest.json");
const supermanConfigPath = join(repository, "superman.config.json");
const specPath = join(repository, ".scratch/superman-v0/spec.md");
const isolated = fixtureEnvironment();

const OVERLAY_DESCRIPTION = "Superman overlay skills for human-in-the-loop agent guardrails.";

function explicitDeno(): string {
  const binary = process.env.SUPERMAN_DENO_BIN;
  if (!binary) throw new Error("explicit Deno path is required");
  if (binary === process.execPath) throw new Error("Node is not a Deno launch fallback");
  return binary;
}

function readRegularJson<T>(filePath: string): T {
  assert.equal(existsSync(filePath), true, `expected file to exist: ${filePath}`);
  const stat = lstatSync(filePath);
  assert.equal(stat.isSymbolicLink(), false, `expected non-symlink: ${filePath}`);
  assert.equal(stat.isFile(), true, `expected regular file: ${filePath}`);
  return JSON.parse(readFileSync(filePath, "utf8")) as T;
}

function denoEnv(extra: Record<string, string | undefined> = {}): Record<string, string | undefined> {
  return {
    ...isolated,
    ...(process.env.DENO_COVERAGE_DIR ? { DENO_COVERAGE_DIR: process.env.DENO_COVERAGE_DIR } : {}),
    ...(process.env.DENO_DIR ? { DENO_DIR: process.env.DENO_DIR } : {}),
    ...extra,
  };
}

function runDenoScript<T>(t: TestContext, source: string): T {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "superman-harness-catalogs-deno-")));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const scriptPath = join(dir, "probe.ts");
  writeFileSync(scriptPath, source);
  const res = runOwned(explicitDeno(), ["run", ...DENO_LAUNCH_FLAGS, ...DENO_PERMISSIONS, scriptPath], {
    cwd: repository,
    env: denoEnv(),
    encoding: "utf8",
    shell: false,
    timeout: 30_000,
  });
  assert.ifError(res.error);
  assert.equal(res.status, 0, `Deno probe failed:\n${res.stdout}\n${res.stderr}`);
  return JSON.parse(res.stdout) as T;
}

function writeFixtureFile(root: string, file: string, text: string): void {
  mkdirSync(dirname(join(root, file)), { recursive: true });
  writeFileSync(join(root, file), text);
}

function runGitIn(root: string, args: string[]): string {
  const res = runOwned("git", ["-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false", ...args], {
    cwd: root,
    env: isolated,
    encoding: "utf8",
    shell: false,
    timeout: 30_000,
  });
  assert.equal(res.status, 0, res.stderr);
  return res.stdout;
}

function seedPolicyFixture(root: string, branch: string): void {
  runGitIn(root, ["init", "--quiet", "--initial-branch=main"]);
  runGitIn(root, ["config", "user.name", "Harness Catalogs Fixture"]);
  runGitIn(root, ["config", "user.email", "fixture@example.invalid"]);
  writeFixtureFile(root, ".scratch/demo/spec.md", "# Approved spec\n");
  writeFixtureFile(
    root,
    ".scratch/demo/issues/01-task.md",
    "# Ticket\n\n**Status:** ready-for-agent\n\n**Kind:** behavior\n",
  );
  writeFixtureFile(root, "superman.config.json", readFileSync(supermanConfigPath, "utf8"));
  writeFixtureFile(root, "superman.lock.json", readFileSync(lockPath, "utf8"));
  writeFixtureFile(root, ".claude-plugin/marketplace.json", readFileSync(claudeMarketplacePath, "utf8"));
  writeFixtureFile(root, ".claude-plugin/plugin.json", readFileSync(claudePluginPath, "utf8"));
  writeFixtureFile(root, ".codex-plugin/plugin.json", readFileSync(codexPluginPath, "utf8"));
  writeFixtureFile(root, ".agents/plugins/marketplace.json", readFileSync(codexMarketplacePath, "utf8"));
  writeFixtureFile(root, "WORKFLOW.md", "# Workflow\n");
  runGitIn(root, ["add", "--all"]);
  runGitIn(root, ["commit", "--quiet", "-m", "approved base"]);
  runGitIn(root, ["update-ref", "refs/remotes/origin/main", "HEAD"]);
  runGitIn(root, ["switch", "--quiet", "-c", branch]);
}

function policyFixture(t: TestContext, branch: string) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "superman-harness-catalogs-g4-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  seedPolicyFixture(root, branch);
  return {
    root,
    write: (file: string, text: string) => writeFixtureFile(root, file, text),
    git: (...args: string[]) => runGitIn(root, args),
    check(commit = true) {
      if (commit) {
        runGitIn(root, ["add", "--all"]);
        runGitIn(root, ["commit", "--quiet", "--allow-empty", "-m", "candidate"]);
      }
      const res = runOwned(explicitDeno(), ["run", ...DENO_LAUNCH_FLAGS, ...DENO_PERMISSIONS, policyPath], {
        cwd: root,
        env: denoEnv({ HEAD_REF: branch, BASE_REF: "main" }),
        encoding: "utf8",
        shell: false,
        timeout: 30_000,
      });
      assert.ifError(res.error);
      return { status: res.status, output: `${res.stdout}${res.stderr}` };
    },
  };
}

type DenoManifestCheck = {
  claudeIssues: string[];
  codexIssues: string[];
  codexMarketplaceIssues: string[];
  expectedClaudeManifest: Record<string, unknown>;
  expectedCodexManifest: Record<string, unknown>;
  expectedCodexMarketplace: Record<string, unknown>;
  archiveVerifyOk: boolean;
  archiveVerifyIssues: string[];
  archiveClaudeBytes: string;
  archiveCodexBytes: string;
  archiveOverlayHashes: Record<string, string>;
  archiveHasClaudeMarketplace: boolean;
  archiveHasCodexMarketplace: boolean;
};

function buildDenoManifestProbeScript(version: string, overlaySkills: string[]): string {
  return [
    'import { mkdtempSync, readFileSync, rmSync } from "node:fs";',
    'import { tmpdir } from "node:os";',
    'import { join } from "node:path";',
    `import { renderClaudePluginManifest, renderCodexMarketplace, renderCodexPluginManifest, validateClaudePluginManifest, validateCodexMarketplace, validateCodexPluginManifest } from ${JSON.stringify(harnessModuleUrl)};`,
    `import { buildFixtureReleaseArchive, extractReleaseArchive, verifyExtractedReleaseTree } from ${JSON.stringify(releaseTreeModuleUrl)};`,
    `const repo = ${JSON.stringify(repository)};`,
    `const version = ${JSON.stringify(version)};`,
    `const overlaySkills = ${JSON.stringify(overlaySkills)};`,
    'const claudeRaw = JSON.parse(readFileSync(join(repo, ".claude-plugin/plugin.json"), "utf8"));',
    'const codexRaw = JSON.parse(readFileSync(join(repo, ".codex-plugin/plugin.json"), "utf8"));',
    'const codexMktRaw = JSON.parse(readFileSync(join(repo, ".agents/plugins/marketplace.json"), "utf8"));',
    'const archive = buildFixtureReleaseArchive({ sourceRoot: repo, version, repo: "r3dlex/superman", owner: "r3dlex", overlaySkills });',
    'const extracted = mkdtempSync(join(tmpdir(), "superman-harness-catalogs-tree-"));',
    "try {",
    "  extractReleaseArchive(archive, extracted);",
    "  const verified = verifyExtractedReleaseTree(extracted, { overlaySkills, expectedSha256sums: archive.sha256sums, expectedOverlayHashes: archive.overlayHashes });",
    "  console.log(JSON.stringify({",
    "    claudeIssues: validateClaudePluginManifest(claudeRaw),",
    "    codexIssues: validateCodexPluginManifest(codexRaw),",
    "    codexMarketplaceIssues: validateCodexMarketplace(codexMktRaw),",
    '    expectedClaudeManifest: renderClaudePluginManifest({ version, repo: "r3dlex/superman", owner: "r3dlex" }),',
    "    expectedCodexManifest: renderCodexPluginManifest({ version }),",
    "    expectedCodexMarketplace: renderCodexMarketplace({}),",
    "    archiveVerifyOk: verified.ok,",
    "    archiveVerifyIssues: verified.issues,",
    '    archiveClaudeBytes: archive.entries[".claude-plugin/plugin.json"].toString("utf8"),',
    '    archiveCodexBytes: archive.entries[".codex-plugin/plugin.json"].toString("utf8"),',
    "    archiveOverlayHashes: verified.overlayHashes,",
    '    archiveHasClaudeMarketplace: Object.hasOwn(archive.entries, ".claude-plugin/marketplace.json"),',
    '    archiveHasCodexMarketplace: Object.hasOwn(archive.entries, ".agents/plugins/marketplace.json"),',
    "  }));",
    "} finally {",
    "  rmSync(extracted, { recursive: true, force: true });",
    "}",
  ].join("\n");
}

test("repo plugin manifests and Codex marketplace match src/harness.ts, src/release-tree.ts, lock, and release manifest", (t) => {
  const lock = readRegularJson<{
    pocock: { sha: string };
    overlay: { repo: string; version: string; files: Record<string, string> };
  }>(lockPath);
  const releaseManifest = readRegularJson<{
    allowlist: {
      sourceArchive: { exact: string[]; required: string[] };
      platformArchive: { exact: string[]; required: string[] };
      overlaySkills: { currentNames: string[] };
      forbiddenExclusions: string[];
    };
  }>(releaseManifestPath);

  const claudeManifest = readRegularJson<Record<string, unknown>>(claudePluginPath);
  const codexManifest = readRegularJson<Record<string, unknown>>(codexPluginPath);
  const codexMarketplace = readRegularJson<Record<string, unknown>>(codexMarketplacePath);
  const probe = runDenoScript<DenoManifestCheck>(
    t,
    buildDenoManifestProbeScript(lock.overlay.version, releaseManifest.allowlist.overlaySkills.currentNames),
  );

  assert.deepEqual(probe.claudeIssues, []);
  assert.deepEqual(probe.codexIssues, []);
  assert.deepEqual(probe.codexMarketplaceIssues, []);
  assert.deepEqual(claudeManifest, probe.expectedClaudeManifest);
  assert.deepEqual(codexManifest, probe.expectedCodexManifest);
  assert.deepEqual(codexMarketplace, probe.expectedCodexMarketplace);
  assert.equal(readFileSync(claudePluginPath, "utf8"), probe.archiveClaudeBytes);
  assert.equal(readFileSync(codexPluginPath, "utf8"), probe.archiveCodexBytes);
  assert.equal(probe.archiveVerifyOk, true);
  assert.deepEqual(probe.archiveVerifyIssues, []);
  assert.deepEqual(probe.archiveOverlayHashes, lock.overlay.files);
  assert.equal(probe.archiveHasClaudeMarketplace, false);
  assert.equal(probe.archiveHasCodexMarketplace, false);

  for (const manifestPath of [".claude-plugin/plugin.json", ".codex-plugin/plugin.json"]) {
    assert.equal(releaseManifest.allowlist.sourceArchive.exact.includes(manifestPath), true);
    assert.equal(releaseManifest.allowlist.platformArchive.exact.includes(manifestPath), true);
  }
  for (const catalogPath of [".claude-plugin/marketplace.json", ".agents/plugins/marketplace.json"]) {
    assert.equal(releaseManifest.allowlist.forbiddenExclusions.includes(catalogPath), true);
  }
});

test("Claude marketplace finalizes superman without manifest conflict and preserves pinned pocock + settings", () => {
  type ClaudePluginEntry = { name: string; description?: string; source?: unknown; strict?: unknown; skills?: unknown };
  const marketplace = readRegularJson<{
    name: string;
    owner: { name: string };
    plugins: ClaudePluginEntry[];
  }>(claudeMarketplacePath);
  const lock = readRegularJson<{ pocock: { sha: string } }>(lockPath);
  const loaded = loadConfig(repository);
  assert.deepEqual(loaded.errors, []);
  assert.ok(loaded.config?.skills);

  assert.equal(marketplace.name, "superman");
  assert.equal(marketplace.owner.name, "r3dlex");

  const pocock = marketplace.plugins.find((plugin) => plugin.name === "pocock");
  assert.ok(pocock, "missing pocock entry in .claude-plugin/marketplace.json");
  assert.deepEqual(pocock.source, {
    source: "git-subdir",
    url: "mattpocock/skills",
    path: "skills",
    sha: lock.pocock.sha,
  });
  assert.equal(pocock.strict, false);
  assert.equal(Array.isArray(pocock.skills), true);
  assert.equal((pocock.skills as string[]).length, loaded.config.skills.pocock.length);
  assert.equal(
    (pocock.skills as string[]).some((item) => item.includes("implement-spec")),
    false,
  );

  // Finalized superman entry relies on .claude-plugin/plugin.json (no strict: false / skills conflict).
  const supermanEntries = marketplace.plugins.filter((plugin) => plugin.name === "superman");
  assert.equal(supermanEntries.length, 1);
  assert.deepEqual(supermanEntries[0], {
    name: "superman",
    description: OVERLAY_DESCRIPTION,
    source: "./",
  });

  const settings = readRegularJson<{
    extraKnownMarketplaces: Record<string, unknown>;
    enabledPlugins: Record<string, unknown>;
  }>(claudeSettingsPath);
  assert.deepEqual(settings.extraKnownMarketplaces.superman, {
    source: { source: "github", repo: loaded.config.skills.catalog.repo },
  });
  assert.equal(settings.enabledPlugins["pocock@superman"], true);
  assert.equal(settings.enabledPlugins["superman@superman"], true);
});

test("G7 superman skills verify --ci passes on the repository under pinned Deno", () => {
  const res = runOwned(
    explicitDeno(),
    ["run", ...DENO_LAUNCH_FLAGS, ...DENO_PERMISSIONS, cliMainPath, "skills", "verify", "--ci"],
    {
      cwd: repository,
      env: denoEnv(),
      encoding: "utf8",
      shell: false,
      timeout: 30_000,
    },
  );
  assert.ifError(res.error);
  assert.equal(res.status, 0, `${res.stdout}\n${res.stderr}`);
  assert.equal(res.stdout.trim(), "skills verify: ok (ci)");
});

test("G4 pr-policy allows catalogs/manifests on spec and chore/skills PRs while forbidding src/ on spec", (t) => {
  const loaded = loadConfig(repository);
  assert.deepEqual(loaded.errors, []);
  assert.ok(loaded.config);
  for (const glob of [".claude-plugin/**", ".codex-plugin/**", ".agents/plugins/**"]) {
    assert.equal(loaded.config.paths.protected.includes(glob), true, `missing protected glob: ${glob}`);
  }

  const specRepo = policyFixture(t, "spec/demo-harness-catalogs");
  specRepo.write(".agents/plugins/marketplace.json", `${JSON.stringify({ name: "superman", plugins: [] })}\n`);
  specRepo.write(".claude-plugin/marketplace.json", `${JSON.stringify({ name: "superman", plugins: [] })}\n`);
  specRepo.write(".claude-plugin/plugin.json", `${JSON.stringify({ name: "superman", version: "0.1.0" })}\n`);
  specRepo.write(".codex-plugin/plugin.json", `${JSON.stringify({ name: "superman", version: "0.1.0" })}\n`);
  specRepo.write(".scratch/demo/spec.md", "# Approved spec\n\nVerified facts.\n");
  specRepo.write("WORKFLOW.md", "# Workflow updated\n");
  const specOk = specRepo.check();
  assert.equal(specOk.status, 0, specOk.output);
  assert.match(specOk.output, /^changed files: 6$/mu);

  specRepo.write("src/forbidden.ts", "export const blocked = true;\n");
  const specBlocked = specRepo.check();
  assert.equal(specBlocked.status, 1, specBlocked.output);
  assert.match(specBlocked.output, /::error file=src\/forbidden\.ts::spec-kind PRs may not change this path/u);

  const choreRepo = policyFixture(t, "chore/skills-overlay");
  choreRepo.write(".agents/plugins/marketplace.json", `${JSON.stringify({ name: "superman", plugins: [] })}\n`);
  choreRepo.write(".claude-plugin/plugin.json", `${JSON.stringify({ name: "superman", version: "0.1.1" })}\n`);
  choreRepo.write(".codex-plugin/plugin.json", `${JSON.stringify({ name: "superman", version: "0.1.1" })}\n`);
  assert.equal(choreRepo.check().status, 0);
  choreRepo.write("superman.config.json", "{}\n");
  assert.equal(choreRepo.check().status, 1);
});

test("G4 pr-policy refuses ticket PR edits and case aliases on harness catalogs and manifests", (t) => {
  for (const protectedPath of [
    ".agents/plugins/marketplace.json",
    ".claude-plugin/marketplace.json",
    ".claude-plugin/plugin.json",
    ".codex-plugin/plugin.json",
  ]) {
    const ticketRepo = policyFixture(t, "ticket/demo-01");
    ticketRepo.write(protectedPath, '{"tampered":true}\n');
    const res = ticketRepo.check();
    assert.equal(res.status, 1, res.output);
    assert.match(res.output, /G4: ticket PRs may not touch protected paths/u);
  }

  const aliasRepo = policyFixture(t, "ticket/demo-01");
  const mktBlob = aliasRepo.git("rev-parse", "HEAD:.agents/plugins/marketplace.json").trim();
  aliasRepo.git("rm", "--cached", "--quiet", ".agents/plugins/marketplace.json");
  aliasRepo.git("update-index", "--add", "--cacheinfo", `100644,${mktBlob},.AGENTS/plugins/marketplace.json`);
  aliasRepo.git("commit", "--quiet", "-m", "case alias of Codex marketplace");
  const aliasRes = aliasRepo.check(false);
  assert.equal(aliasRes.status, 1, aliasRes.output);
  assert.match(aliasRes.output, /G4: Case\/Unicode alias of a protected policy path/u);
});

test("spec.md §12.1 records verified Ticket 10 harness catalog facts and open VERIFY items", () => {
  const specText = readFileSync(specPath, "utf8");
  assert.match(specText, /Verified facts \(Ticket 10 `bbe3b29` and `spec\/superman-v0-harness-catalogs`/u);
  assert.match(specText, /\.codex-plugin\/plugin\.json/u);
  assert.match(specText, /\.agents\/plugins\/marketplace\.json/u);
  assert.match(specText, /superman:ship/u);
  assert.match(specText, /superman:adr-rule/u);
});
