import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";
import { run } from "../src/cli.ts";
import { configTemplate } from "../src/templates/config.ts";
import { cleanAffectedEnv, gitIn } from "./support/affectedEnv.ts";
import { readBiomeConfigForFixture } from "./support/biomeConfig.ts";
import { nodeHost } from "./support/execHost.ts";

vi.setConfig({ testTimeout: 360_000, hookTimeout: 360_000 });

const REPO_ROOT = join(import.meta.dirname, "..");
const BIOME_BIN = join(REPO_ROOT, "node_modules", ".bin", "biome");
const BASELINE = ".superman/comment-baselines.json";
const BUILTIN_SOURCES = {
  typescript: { kind: "builtin" },
  javascript: { kind: "builtin" },
  yaml: { kind: "builtin" },
  json: { kind: "builtin" },
};
const ARCHGATE_DIRECTIVE = {
  language: "typescript",
  pattern:
    "^///\\s*<reference(?:\\s+(?:path|types|lib|no-default-lib|resolution-mode)\\s*=\\s*(?:\"[^\"\\r\\n]*\"|'[^'\\r\\n]*'))+\\s*/>\\s*$",
  position: "top",
  allowTrailingText: false,
  reason: "Archgate rule file type reference required by pinned Archgate 0.61.0",
};

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeBiomeFixture(baseline: Record<string, unknown>, files: Record<string, string>): string {
  const cwd = mkdtempSync(join(tmpdir(), "superman-comments-biome-"));
  tempDirs.push(cwd);
  gitIn(cwd, "init", "-b", "main");
  writeFileSync(join(cwd, "biome.json"), readBiomeConfigForFixture(REPO_ROOT), "utf8");
  const config = JSON.parse(
    configTemplate({
      repoKind: "ts",
      repo: "r3dlex/demo",
      approver: "alice",
      appId: 12345,
      appSlug: "demo-bot",
      requiredChecks: [{ workflow: ".github/workflows/ci.yml", job: "ci", app: "github-actions" }],
    }),
  ) as Record<string, unknown>;
  const gates = config.gates as Record<string, unknown>;
  gates.comments = { enabled: true, sources: BUILTIN_SOURCES };
  const allFiles: Record<string, string> = {
    "superman.config.json": `${JSON.stringify(config, null, 2)}\n`,
    [BASELINE]: `${JSON.stringify(baseline, null, 2)}\n`,
    ...files,
  };
  for (const [rel, content] of Object.entries(allFiles)) {
    const full = join(cwd, rel);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, content, "utf8");
  }
  gitIn(cwd, "add", "-A");
  gitIn(cwd, "commit", "-m", "base");
  return cwd;
}

describe("superman comments record output under pinned biome ci", () => {
  test.each<{ label: string; baseline: Record<string, unknown>; files: Record<string, string> }>([
    {
      label: "short exclude list and directives",
      baseline: {
        version: 1,
        decision: "docs/adr/0001-comment-policy.md",
        exclude: ["pnpm-lock.yaml", "superman.lock.json", ".archgate/rules.d.ts"],
        directives: [ARCHGATE_DIRECTIVE],
        counts: {},
      },
      files: {
        "src/legacy.ts": "// one\n// two\nexport const legacy = 1;\n",
        "config/app.yaml": "port: 80\n# port note\n",
      },
    },
    {
      label: "exclude list exceeding 120 columns",
      baseline: {
        version: 1,
        exclude: [
          "generated/very-long-directory-name-alpha/**",
          "generated/very-long-directory-name-beta/**",
          "generated/very-long-directory-name-gamma/**",
        ],
        directives: [],
        counts: {},
      },
      files: {
        "src/legacy.ts": "// one\nexport const legacy = 1;\n",
      },
    },
    {
      label: "empty exclude, directives, and counts",
      baseline: {
        version: 1,
        exclude: [],
        directives: [],
        counts: {},
      },
      files: {
        "src/clean.ts": "export const clean = 1;\n",
      },
    },
  ])("passes pinned biome ci unchanged for $label", async ({ baseline, files }) => {
    const cwd = makeBiomeFixture(baseline, files);
    const recorded = await run(["comments", "record"], { cwd, host: nodeHost(), env: cleanAffectedEnv({}) });
    expect(recorded).toEqual({ code: 0, stdout: "comments record: ok\n", stderr: "" });
    const bytesBefore = readFileSync(join(cwd, BASELINE), "utf8");
    const biome = spawnSync(BIOME_BIN, ["ci", BASELINE], { cwd, encoding: "utf8" });
    expect(biome.error).toBeUndefined();
    expect(biome.status, `${biome.stdout}\n${biome.stderr}`).toBe(0);
    expect(readFileSync(join(cwd, BASELINE), "utf8")).toBe(bytesBefore);
  });
});
