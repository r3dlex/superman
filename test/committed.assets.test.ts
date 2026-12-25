import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { expect, onTestFinished, test } from "vitest";
import {
  renderClaudePluginManifest,
  renderCodexMarketplace,
  renderCodexPluginManifest,
  renderCopilotMarketplace,
  validateClaudePluginManifest,
  validateCodexMarketplace,
  validateCodexPluginManifest,
  validateCopilotMarketplace,
} from "../src/harness.ts";
import { buildFixtureReleaseArchive, extractReleaseArchive, verifyExtractedReleaseTree } from "../src/release-tree.ts";
import { probeRuntime } from "../src/runtime.ts";
import { hookTemplate } from "../src/templates/runtime.ts";
import { nodeHost } from "./support/execHost.ts";

const REPOSITORY = fileURLToPath(new URL("..", import.meta.url));

function readCommitted(path: string): string {
  const file = join(REPOSITORY, path);
  expect(existsSync(file), `${path} exists`).toBe(true);
  expect(lstatSync(file).isFile(), `${path} is a regular file`).toBe(true);
  return readFileSync(file, "utf8");
}

test("the committed plugin manifests and the Codex marketplace equal the rendered output and the release archive's copies", () => {
  const { overlay } = JSON.parse(readCommitted("superman.lock.json"));
  const { allowlist } = JSON.parse(readCommitted(".superman/release/manifest.json"));
  const claudeText = readCommitted(".claude-plugin/plugin.json");
  const codexText = readCommitted(".codex-plugin/plugin.json");
  const claude = JSON.parse(claudeText);
  const codex = JSON.parse(codexText);
  const codexMarketplace = JSON.parse(readCommitted(".agents/plugins/marketplace.json"));
  const copilotMarketplace = JSON.parse(readCommitted(".github/plugin/marketplace.json"));
  const overlaySkills: string[] = allowlist.overlaySkills.currentNames;
  const identity = { version: overlay.version as string, repo: "r3dlex/superman", owner: "r3dlex" };

  expect(validateClaudePluginManifest(claude)).toEqual([]);
  expect(validateCodexPluginManifest(codex)).toEqual([]);
  expect(validateCodexMarketplace(codexMarketplace)).toEqual([]);
  expect(typeof renderCopilotMarketplace).toBe("function");
  expect(typeof validateCopilotMarketplace).toBe("function");
  expect(
    validateCopilotMarketplace(copilotMarketplace, {
      expectedName: "superman",
      expectedSource: "./",
      expectedVersion: overlay.version as string,
    }),
  ).toEqual([]);
  expect(claude).toEqual(renderClaudePluginManifest(identity));
  expect(codex).toEqual(renderCodexPluginManifest({ version: overlay.version }));
  expect(codexMarketplace).toEqual(renderCodexMarketplace({}));
  expect(copilotMarketplace).toEqual(renderCopilotMarketplace({}));

  const extracted = mkdtempSync(join(tmpdir(), "superman-committed-tree-"));
  onTestFinished(() => rmSync(extracted, { recursive: true, force: true }));
  const archive = buildFixtureReleaseArchive({ sourceRoot: REPOSITORY, ...identity, overlaySkills });
  extractReleaseArchive(archive, extracted);
  const verified = verifyExtractedReleaseTree(extracted, {
    overlaySkills,
    expectedSha256sums: archive.sha256sums,
    expectedOverlayHashes: archive.overlayHashes,
  });

  expect(archive.entries[".claude-plugin/plugin.json"].toString("utf8")).toBe(claudeText);
  expect(archive.entries[".codex-plugin/plugin.json"].toString("utf8")).toBe(codexText);
  expect(verified).toMatchObject({ ok: true, issues: [], overlayHashes: overlay.files });
  for (const manifest of [".claude-plugin/plugin.json", ".codex-plugin/plugin.json"]) {
    expect(allowlist.sourceArchive.exact).toContain(manifest);
    expect(allowlist.platformArchive.exact).toContain(manifest);
  }
  for (const catalog of [".claude-plugin/marketplace.json", ".agents/plugins/marketplace.json"]) {
    expect(archive.entries).not.toHaveProperty([catalog]);
    expect(allowlist.forbiddenExclusions).toContain(catalog);
  }
  expect(archive.entries).not.toHaveProperty([".github/plugin/marketplace.json"]);
});

test("the committed runtime manifests match their declared digests and arm every runtime check", async () => {
  const deno = process.env.SUPERMAN_DENO_BIN;
  if (!deno) throw new Error("SUPERMAN_DENO_BIN must name the pinned Deno");
  const digests: { name: string; path: string; sha256: string }[] = JSON.parse(
    readCommitted(".superman/ci/tool-assets.json"),
  ).deno.digests;

  expect(digests.map(({ name }) => name)).toEqual([
    "runtime-config",
    "runtime-capabilities",
    "runtime-env",
    "runtime-declaration",
  ]);
  for (const { path, sha256 } of digests) {
    expect(createHash("sha256").update(readCommitted(path)).digest("hex"), path).toBe(sha256);
  }

  const probed = await probeRuntime({
    cwd: REPOSITORY,
    env: { PATH: process.env.PATH, SUPERMAN_DENO_BIN: deno, SUPERMAN_NODE_BIN: process.execPath },
    host: {
      ...nodeHost(),
      cwd: () => REPOSITORY,
      mainModule: pathToFileURL(join(REPOSITORY, "src/main.ts")).href,
      execPath: () => deno,
      build: { standalone: false },
    },
    nodeMajor: "26",
  });
  expect(probed.check).toEqual({ failures: [], unarmed: [] });
});

test("the committed pre-commit hook equals the hook template", () => {
  expect(readCommitted(".superman/hooks/pre-commit")).toBe(hookTemplate());
});
