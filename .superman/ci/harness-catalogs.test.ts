import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { readRegularJson } from "./raw-fixture.ts";

const repository = resolve(import.meta.dirname, "../..");
const claudeMarketplacePath = join(repository, ".claude-plugin/marketplace.json");
const claudeSettingsPath = join(repository, ".claude/settings.json");
const codexMarketplacePath = join(repository, ".agents/plugins/marketplace.json");
const copilotMarketplacePath = join(repository, ".github/plugin/marketplace.json");
const rootPluginPath = join(repository, "plugin.json");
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

test("GitHub Copilot CLI and Codex repo catalogs expose only the canonical superman overlay plugin", () => {
  const copilotMarketplace = readRegularJson<Record<string, unknown>>(copilotMarketplacePath);
  const codexMarketplace = readRegularJson<Record<string, unknown>>(codexMarketplacePath);
  const rootPlugin = readRegularJson<Record<string, unknown>>(rootPluginPath);
  const lock = readRegularJson<{ overlay: { version: string } }>(lockPath);

  assert.deepEqual(copilotMarketplace, {
    name: "superman",
    owner: { name: "r3dlex" },
    description: "Superman overlay skills for GitHub Copilot CLI",
    plugins: [
      {
        name: "superman",
        description: OVERLAY_DESCRIPTION,
        source: "./",
      },
    ],
  });
  assert.deepEqual(codexMarketplace, {
    name: "superman",
    interface: { displayName: "Superman" },
    plugins: [
      {
        name: "superman",
        source: { source: "local", path: "./" },
        policy: { installation: "AVAILABLE", authentication: "ON_INSTALL" },
        category: "Development",
      },
    ],
  });
  assert.equal(rootPlugin.$schema, "https://agent-plugins.org/schemas/1.1.0/plugin.schema.json");
  assert.equal(rootPlugin.name, "superman");
  assert.equal(rootPlugin.version, lock.overlay.version);
  assert.equal(rootPlugin.license, "MIT");
});

test("spec.md records the verified harness catalog facts and names the catalog files and overlay skills", () => {
  const specText = readFileSync(specPath, "utf8");
  assert.match(specText, /Verified facts \(Ticket 10 `bbe3b29` and `spec\/superman-v0-harness-catalogs`/u);
  assert.match(specText, /Verified facts \(Ticket 84 `17d7517b` and `spec\/superman-v0-copilot-catalog`/u);
  assert.match(specText, /\.codex-plugin\/plugin\.json/u);
  assert.match(specText, /\.agents\/plugins\/marketplace\.json/u);
  assert.match(specText, /\.github\/plugin\/marketplace\.json/u);
  assert.match(specText, /\.github\/copilot\/settings\.json/u);
  assert.match(specText, /GitHub Copilot CLI 1\.0\.69/u);
  assert.match(specText, /Claude Code 2\.1\.355/u);
  assert.match(specText, /codex-cli 0\.179\.0/u);
  assert.match(specText, /Error: missing or invalid plugin\.json/u);
  assert.match(specText, /superman@superman \(v0\.1\.0\)/u);
  assert.match(specText, /Plugin skills: adr-rule, ship/u);
  assert.match(specText, /superman:ship/u);
  assert.match(specText, /superman:adr-rule/u);
});
