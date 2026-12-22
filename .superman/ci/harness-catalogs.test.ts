import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { readRegularJson } from "./raw-fixture.ts";

const repository = resolve(import.meta.dirname, "../..");
const claudeMarketplacePath = join(repository, ".claude-plugin/marketplace.json");
const claudeSettingsPath = join(repository, ".claude/settings.json");
const lockPath = join(repository, "superman.lock.json");
const supermanConfigPath = join(repository, "superman.config.json");
const specPath = join(repository, ".scratch/superman-v0/spec.md");

const OVERLAY_DESCRIPTION = "Superman overlay skills for human-in-the-loop agent guardrails.";

test("Claude marketplace finalizes superman without manifest conflict and preserves pinned pocock + settings", () => {
  type ClaudePluginEntry = { name: string; description?: string; source?: unknown; strict?: unknown; skills?: unknown };
  const marketplace = readRegularJson<{
    name: string;
    owner: { name: string };
    plugins: ClaudePluginEntry[];
  }>(claudeMarketplacePath);
  const lock = readRegularJson<{ pocock: { sha: string } }>(lockPath);
  const config = readRegularJson<{ skills?: { pocock: string[]; catalog: { repo: string } } }>(supermanConfigPath);
  assert.ok(config.skills);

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
  assert.equal((pocock.skills as string[]).length, config.skills.pocock.length);
  assert.equal(
    (pocock.skills as string[]).some((item) => item.includes("implement-spec")),
    false,
  );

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
    source: { source: "github", repo: config.skills.catalog.repo },
  });
  assert.equal(settings.enabledPlugins["pocock@superman"], true);
  assert.equal(settings.enabledPlugins["superman@superman"], true);
});

test("spec.md records the verified harness catalog facts and names the catalog files and overlay skills", () => {
  const specText = readFileSync(specPath, "utf8");
  assert.match(specText, /Verified facts \(Ticket 10 `bbe3b29` and `spec\/superman-v0-harness-catalogs`/u);
  assert.match(specText, /\.codex-plugin\/plugin\.json/u);
  assert.match(specText, /\.agents\/plugins\/marketplace\.json/u);
  assert.match(specText, /superman:ship/u);
  assert.match(specText, /superman:adr-rule/u);
});
