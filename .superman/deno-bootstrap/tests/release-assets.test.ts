import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { type TestContext, test } from "node:test";
import { fileURLToPath } from "node:url";
import { explicitDeno, fixtureEnvironment, readRegularJson, runIsolatedGitIn, runOwned } from "../../ci/raw-fixture.ts";
import { DENO_LAUNCH_FLAGS, DENO_PERMISSIONS } from "../exec.ts";

const repository = realpathSync(resolve(dirname(fileURLToPath(import.meta.url)), "../../.."));
const policyPath = realpathSync(join(repository, ".superman/deno-bootstrap/pr-policy.ts"));
const claudePluginPath = join(repository, ".claude-plugin/plugin.json");
const claudeMarketplacePath = join(repository, ".claude-plugin/marketplace.json");
const codexPluginPath = join(repository, ".codex-plugin/plugin.json");
const codexMarketplacePath = join(repository, ".agents/plugins/marketplace.json");
const lockPath = join(repository, "superman.lock.json");
const supermanConfigPath = join(repository, "superman.config.json");
const packageJsonPath = join(repository, "package.json");
const isolated = fixtureEnvironment();

function writeFixtureFile(root: string, file: string, text: string): void {
  mkdirSync(dirname(join(root, file)), { recursive: true });
  writeFileSync(join(root, file), text);
}

type PolicyFixtureOptions = { omitPackageLicense?: boolean };

function seedPolicyFixture(root: string, branch: string, options: PolicyFixtureOptions): void {
  const basePkg = readRegularJson<Record<string, unknown>>(packageJsonPath);
  if (options.omitPackageLicense) delete basePkg.license;
  runIsolatedGitIn(root, "init", "--quiet", "--initial-branch=main");
  runIsolatedGitIn(root, "config", "user.name", "Release Assets Fixture");
  runIsolatedGitIn(root, "config", "user.email", "fixture@example.invalid");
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
  writeFixtureFile(root, "CODEOWNERS", "* @br4vesirrobin\n");
  writeFixtureFile(root, "LICENSE", "MIT License\n");
  writeFixtureFile(root, ".superman/release/manifest.json", '{"version":1}\n');
  writeFixtureFile(root, "package.json", `${JSON.stringify(basePkg, null, 2)}\n`);
  runIsolatedGitIn(root, "add", "--all");
  runIsolatedGitIn(root, "commit", "--quiet", "-m", "approved base");
  runIsolatedGitIn(root, "update-ref", "refs/remotes/origin/main", "HEAD");
  runIsolatedGitIn(root, "switch", "--quiet", "-c", branch);
}

function policyFixture(t: TestContext, branch: string, options: PolicyFixtureOptions = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "superman-release-assets-g4-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  seedPolicyFixture(root, branch, options);
  return {
    root,
    write: (file: string, text: string) => writeFixtureFile(root, file, text),
    git: (...args: string[]) => runIsolatedGitIn(root, ...args),
    check(commit = true) {
      if (commit) {
        runIsolatedGitIn(root, "add", "--all");
        runIsolatedGitIn(root, "commit", "--quiet", "--allow-empty", "-m", "candidate");
      }
      const res = runOwned(explicitDeno(), ["run", ...DENO_LAUNCH_FLAGS, ...DENO_PERMISSIONS, policyPath], {
        cwd: root,
        env: {
          ...isolated,
          HEAD_REF: branch,
          BASE_REF: "main",
          ...(process.env.DENO_COVERAGE_DIR ? { DENO_COVERAGE_DIR: process.env.DENO_COVERAGE_DIR } : {}),
          ...(process.env.DENO_DIR ? { DENO_DIR: process.env.DENO_DIR } : {}),
        },
        encoding: "utf8",
        shell: false,
        timeout: 30_000,
      });
      assert.ifError(res.error);
      return { status: res.status, output: `${res.stdout}${res.stderr}` };
    },
  };
}

test("G4 pr-policy allows catalogs/manifests on spec and chore/skills PRs while forbidding src/ on spec", (t) => {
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

test("G4 pr-policy allows release assets on spec PRs and protects them against ticket PRs", (t) => {
  const specRepo = policyFixture(t, "spec/demo-release-assets", { omitPackageLicense: true });
  specRepo.write("LICENSE", "MIT License\n\nCopyright (c) 2026 André Burgstahler (r3dlex)\n");
  specRepo.write(".superman/release/manifest.json", '{"version":1,"updated":true}\n');
  const specPkg = readRegularJson<Record<string, unknown>>(packageJsonPath);
  specPkg.license = "MIT";
  specRepo.write("package.json", `${JSON.stringify(specPkg, null, 2)}\n`);
  const specRes = specRepo.check();
  assert.equal(specRes.status, 0, specRes.output);
  assert.match(specRes.output, /^changed files: 3$/mu);

  const ticketLicense = policyFixture(t, "ticket/demo-01");
  ticketLicense.write("LICENSE", "Apache-2.0\n");
  const licenseRes = ticketLicense.check();
  assert.equal(licenseRes.status, 1, licenseRes.output);
  assert.match(licenseRes.output, /::error file=LICENSE::G4: ticket PRs may not touch protected paths/u);

  const ticketAlias = policyFixture(t, "ticket/demo-01");
  const blob = ticketAlias.git("rev-parse", "HEAD:LICENSE").trim();
  ticketAlias.git("rm", "--cached", "--quiet", "LICENSE");
  ticketAlias.git("update-index", "--add", "--cacheinfo", `100644,${blob},license`);
  ticketAlias.git("commit", "--quiet", "-m", "lowercase license alias");
  const aliasRes = ticketAlias.check(false);
  assert.equal(aliasRes.status, 1, aliasRes.output);
  assert.match(aliasRes.output, /::error file=license::G4: Case\/Unicode alias of a protected policy path/u);

  const ticketCodeownersAlias = policyFixture(t, "ticket/demo-01");
  const codeownersBlob = ticketCodeownersAlias.git("rev-parse", "HEAD:CODEOWNERS").trim();
  ticketCodeownersAlias.git("rm", "--cached", "--quiet", "CODEOWNERS");
  ticketCodeownersAlias.git("update-index", "--add", "--cacheinfo", `100644,${codeownersBlob},codeowners`);
  ticketCodeownersAlias.git("commit", "--quiet", "-m", "lowercase codeowners alias");
  const codeownersAliasRes = ticketCodeownersAlias.check(false);
  assert.equal(codeownersAliasRes.status, 1, codeownersAliasRes.output);
  assert.match(
    codeownersAliasRes.output,
    /::error file=codeowners::G4: Case\/Unicode alias of a protected policy path/u,
  );

  const ticketManifest = policyFixture(t, "ticket/demo-01");
  ticketManifest.write(".superman/release/manifest.json", '{"version":2}\n');
  const manifestRes = ticketManifest.check();
  assert.equal(manifestRes.status, 1, manifestRes.output);
  assert.match(
    manifestRes.output,
    /::error file=\.superman\/release\/manifest\.json::G4: ticket PRs may not touch protected paths/u,
  );

  const ticketPkg = policyFixture(t, "ticket/demo-01");
  const mutatedPkg = readRegularJson<Record<string, unknown>>(packageJsonPath);
  mutatedPkg.private = false;
  mutatedPkg.license = "UNLICENSED";
  mutatedPkg.publishConfig = { access: "public" };
  ticketPkg.write("package.json", `${JSON.stringify(mutatedPkg, null, 2)}\n`);
  const pkgRes = ticketPkg.check();
  assert.equal(pkgRes.status, 1, pkgRes.output);
  assert.match(pkgRes.output, /Protected field \/private/u);
  assert.match(pkgRes.output, /Protected field \/license/u);
  assert.match(pkgRes.output, /Protected field \/publishConfig/u);
});
