import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { type TestContext, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { explicitDeno, fixtureEnvironment, readRegularJson, runOwned } from "../../ci/raw-fixture.ts";
import { DENO_LAUNCH_FLAGS, DENO_PERMISSIONS } from "../exec.ts";

const repository = realpathSync(resolve(dirname(fileURLToPath(import.meta.url)), "../../.."));
const cliMainPath = realpathSync(join(repository, "src/main.ts"));
const harnessModuleUrl = pathToFileURL(realpathSync(join(repository, "src/harness.ts"))).href;
const releaseTreeModuleUrl = pathToFileURL(realpathSync(join(repository, "src/release-tree.ts"))).href;
const claudePluginPath = join(repository, ".claude-plugin/plugin.json");
const codexPluginPath = join(repository, ".codex-plugin/plugin.json");
const codexMarketplacePath = join(repository, ".agents/plugins/marketplace.json");
const lockPath = join(repository, "superman.lock.json");
const releaseManifestPath = join(repository, ".superman/release/manifest.json");
const specPath = join(repository, ".scratch/superman-v0/spec.md");
const isolated = fixtureEnvironment();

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

test("spec.md §12.1 records verified Ticket 10 harness catalog facts and open VERIFY items", () => {
  const specText = readFileSync(specPath, "utf8");
  assert.match(specText, /Verified facts \(Ticket 10 `bbe3b29` and `spec\/superman-v0-harness-catalogs`/u);
  assert.match(specText, /\.codex-plugin\/plugin\.json/u);
  assert.match(specText, /\.agents\/plugins\/marketplace\.json/u);
  assert.match(specText, /superman:ship/u);
  assert.match(specText, /superman:adr-rule/u);
});
