import assert from "node:assert/strict";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { readRegularJson } from "./raw-fixture.ts";

const repository = resolve(import.meta.dirname, "../..");
const policyPath = join(repository, ".superman/ci/bootstrap.json");
const campaignPath = join(repository, ".superman/ci/critical-campaign.json");
const configPath = join(repository, "superman.config.json");

test("bootstrap.json holds the gate declarations, the G11 delegations and the deferred broadAudit policy", () => {
  const bootstrap = readRegularJson<{
    declarations?: Array<{ gate: string; stage: string; leg: string; status: string; reason: string }>;
    delegations?: { G11?: Record<string, Record<string, { delegatedTo: string; reason: string }>> };
    broadAudit?: { status: string; until: string; reason: string };
  }>(policyPath);
  const legs = ["darwin-arm64", "linux-x64", "linux-arm64"] as const;
  const decls = bootstrap.declarations ?? [];
  const hasDecl = (gate: string, stage: string, leg: string, status: string) =>
    decls.some(
      (d) => d.gate === gate && d.stage === stage && d.leg === leg && d.status === status && d.reason.trim().length > 0,
    );
  for (const leg of legs) {
    for (const stage of ["pre-pr", "ci", "nightly"] as const) {
      assert.equal(hasDecl("G12", stage, leg, "unarmed"), false, `retired G12 unarmed declaration for ${stage}/${leg}`);
      assert.equal(hasDecl("G6", stage, leg, "n/a"), true, `missing G6 n/a for ${stage}/${leg}`);
      assert.equal(hasDecl("G8", stage, leg, "n/a"), true, `missing G8 n/a for ${stage}/${leg}`);
      assert.equal(hasDecl("G9", stage, leg, "n/a"), true, `missing G9 n/a for ${stage}/${leg}`);
    }
    assert.equal(hasDecl("G4", "nightly", leg, "n/a"), true, `missing G4 n/a for nightly/${leg}`);
  }
  for (const stage of ["ci", "nightly"] as const) {
    for (const leg of ["darwin-arm64", "linux-arm64"] as const) {
      const entry = bootstrap.delegations?.G11?.[stage]?.[leg];
      assert.equal(entry?.delegatedTo, "linux-x64", `missing G11 delegation for ${stage}/${leg}`);
      assert.ok((entry?.reason ?? "").trim().length > 0, `missing G11 delegation reason for ${stage}/${leg}`);
    }
  }
  assert.equal(bootstrap.broadAudit?.status, "deferred");
  assert.equal(bootstrap.broadAudit?.until, "spec/superman-v0-broad-audit");
  assert.ok((bootstrap.broadAudit?.reason ?? "").includes("decision 59"));
});

test("critical-campaign.json and quality.mutation.critical in bootstrap.json name the same eight critical groups", () => {
  const campaign = readRegularJson<{ groups: Array<{ id: string }> }>(campaignPath);
  const policy = readRegularJson<{ quality: { mutation: { critical: Array<{ id: string }> } } }>(policyPath);
  const campaignIds = campaign.groups.map((group) => group.id).sort();
  const policyIds = policy.quality.mutation.critical.map((entry) => entry.id).sort();
  assert.deepEqual(campaignIds, policyIds, "every critical case needs a campaign group with the same id");
  assert.equal(new Set(campaignIds).size, 8, "the critical campaign must hold eight distinct groups");
  assert.equal(campaignIds.length, 8, "the critical campaign must hold each group once");
});

test("superman.config.json protects the release assets, the harness catalogs and settings, and the package.json publishing fields", () => {
  const cfg = readRegularJson<{
    paths: { protected: string[]; protectedFields: Array<{ file: string; pointers: string[] }> };
  }>(configPath);
  assert.equal(cfg.paths.protected.includes("LICENSE"), true, "superman.config.json must protect LICENSE");
  assert.equal(
    cfg.paths.protected.includes(".superman/release/**"),
    true,
    "superman.config.json must protect .superman/release/**",
  );
  const pkgProtected = cfg.paths.protectedFields.find((entry) => entry.file === "package.json");
  assert.ok(pkgProtected, "superman.config.json must declare package.json protectedFields");
  for (const pointer of [
    "/name",
    "/author",
    "/type",
    "/repository",
    "/homepage",
    "/bugs",
    "/private",
    "/license",
    "/publishConfig",
    "/bin",
    "/main",
    "/exports",
    "/imports",
    "/files",
    "/optionalDependencies",
    "/peerDependencies",
  ]) {
    assert.equal(
      pkgProtected.pointers.includes(pointer),
      true,
      `superman.config.json must protect package.json ${pointer}`,
    );
  }
  for (const glob of [".claude-plugin/**", ".codex-plugin/**", ".agents/plugins/**", ".github/plugin/**"]) {
    assert.equal(cfg.paths.protected.includes(glob), true, `missing protected glob: ${glob}`);
  }
  for (const settingsPath of [
    ".claude/settings.json",
    ".codex/config.toml",
    "opencode.json",
    "opencode.jsonc",
    ".github/copilot/settings.json",
  ]) {
    assert.equal(cfg.paths.protected.includes(settingsPath), true, `missing protected settings path: ${settingsPath}`);
  }
});

test("superman.config.json names glenn-the-frog as the review identity among its approvers", () => {
  const cfg = readRegularJson<{
    identity: { approvers: string[]; reviewer?: string };
  }>(configPath);
  assert.equal(cfg.identity.reviewer, "glenn-the-frog");
  assert.equal(cfg.identity.approvers.includes("glenn-the-frog"), true);
});

test("superman.config.json arms the G12 wiki gate through gates.wiki.enabled", () => {
  const cfg = readRegularJson<{
    gates: { wiki?: { enabled?: boolean } };
  }>(configPath);
  assert.equal(cfg.gates.wiki?.enabled, true, "superman.config.json must arm G12 through gates.wiki.enabled");
});
