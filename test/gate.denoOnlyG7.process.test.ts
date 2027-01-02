import { join } from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";
import type { SupermanConfig } from "../src/config.ts";
import { affectedTestConfig, gitIn } from "./support/affectedEnv.ts";
import { readBiomeConfigForFixture } from "./support/biomeConfig.ts";
import { createGateRepo, type GateRepo, runGate } from "./support/gateRepo.ts";

vi.setConfig({ testTimeout: 1_320_000, hookTimeout: 1_320_000 });

const G7_REASON = "skills config is absent in the Deno-only fixture";
const FULL_GATES = ["G1", "G2", "G3", "G4", "G5", "G6", "G7", "G8", "G9", "G10", "G11"];
const repos: GateRepo[] = [];

afterEach(() => {
  for (const repo of repos.splice(0)) repo.dispose();
});

function pnpmStub(): string {
  return [
    "#!/bin/sh",
    'case " $* " in',
    `  *" vitest "*) printf '%s\\n' '${JSON.stringify({
      numTotalTestSuites: 1,
      numPassedTestSuites: 1,
      numFailedTestSuites: 0,
      numTotalTests: 2,
      numPassedTests: 2,
      numFailedTests: 0,
      numPendingTests: 0,
      success: true,
    })}' ;;`,
    '  *" biome --version "*) echo "Version: 2.4.10" ;;',
    "  *\" biome ci \"*) printf '%s\\n' '{\"diagnostics\":[]}' ;;",
    '  *" knip --version "*) echo "6.4.0" ;;',
    "  *\" knip \"*) printf '%s\\n' '{\"issues\":[]}' ;;",
    '  *" archgate --version "*) echo "0.28.4" ;;',
    '  *" archgate check "*) printf \'%s\\n\' \'{"pass":true,"totalViolations":0,"results":[]}\' ;;',
    '  *" jscpd --version "*) echo "jscpd 5.4.3" ;;',
    '  *" tsrs "*) ;;',
    '  *" --version "*) echo "12.29.0" ;;',
    "esac",
    "exit 0",
    "",
  ].join("\n");
}

function trivyStub(): string {
  return [
    "#!/bin/sh",
    'case " $* " in',
    '  *" --version "*) echo "Version: 0.76.1" ;;',
    '  *" fs "*) printf \'{"CreatedAt":"%s","Results":[]}\\n\' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" ;;',
    "esac",
    "exit 0",
    "",
  ].join("\n");
}

function declarations(): Record<string, unknown> {
  const stageMap = (reason: string) => ({
    "pre-pr": { status: "n/a", reason },
    ci: { status: "n/a", reason },
    nightly: { status: "n/a", reason },
  });
  return {
    G4: stageMap("post-merge run on main"),
    G5: stageMap("fixture without baseline"),
    G6: stageMap("no risk-affected product mutation scope"),
    G7: stageMap(G7_REASON),
    G8: stageMap("main-kind"),
    G9: stageMap("main-kind"),
  };
}

function denoOnlyRepo(): GateRepo {
  const template = affectedTestConfig({ enabled: false });
  const gates = { ...template.gates, comments: { enabled: false } };
  const config = {
    ...template,
    gates,
    paths: { ...template.paths, tests: ["tests/**/*.test.ts"], testSupport: ["tests/**"] },
  } as unknown as SupermanConfig;
  const files = {
    "deno.json": "{}\n",
    "deno.lock": "{}\n",
    "pnpm-lock.yaml": "lockfileVersion: '9.0'\n",
    "superman.lock.json": "{}\n",
    "skills/product-skill/SKILL.md": "# Product skill owned by the repository\n",
    "scripts/feature.ts": "export const feature = 1;\n",
    "tests/feature.test.ts": "export const covered = true;\n",
    "biome.json": readBiomeConfigForFixture(join(import.meta.dirname, "..")),
    "knip.json": JSON.stringify({
      entry: ["scripts/feature.ts"],
      project: ["scripts/**/*.ts", "tests/**/*.ts"],
      ignore: [],
    }),
    "stryker.config.json": JSON.stringify({ testRunner: "vitest", incremental: false }),
    ".jscpd.json": JSON.stringify({ minTokens: 50, minLines: 5 }),
    ".superman/ci/tool-assets.json": JSON.stringify({
      archgate: {
        version: "0.28.4",
        "linux-x64": {
          url: "https://github.com/r3dlex/superman/releases/download/v0.28.4/archgate.tar.gz",
          sha256: "a".repeat(64),
          status: "accepted",
          approval: "fixture",
        },
      },
    }),
    ".superman/ci/bootstrap.json": JSON.stringify({
      tools: {
        archgate: "0.28.4",
        biome: "2.4.10",
        trivy: "0.76.1",
        knip: "6.4.0",
        vitest: "5.0.5",
      },
      policyInputs: ["biome.json", "knip.json", "stryker.config.json", ".jscpd.json"],
      stages: {
        "pre-commit": { feedback: "partial", scope: "staged", gates: ["G1", "G10"] },
        "pre-pr": { feedback: "full", scope: "full", gates: FULL_GATES },
        ci: { feedback: "full", scope: "full", gates: FULL_GATES },
        nightly: { feedback: "full", scope: "full", gates: FULL_GATES },
      },
      declarations: declarations(),
      quality: {
        duplication: { corpus: "scripts/**/*.ts", minTokens: 50, minLines: 5 },
        mutation: { scope: ["scripts/**/*.ts"], critical: [] },
      },
    }),
  };
  const repo = createGateRepo(config, files, { pnpm: pnpmStub(), trivy: trivyStub() });
  repos.push(repo);
  gitIn(repo.cwd, "checkout", "main");
  return repo;
}

function pathWithTools(repo: GateRepo): string {
  return `${join(repo.cwd, "node_modules", ".bin")}:${process.env.PATH ?? ""}`;
}

describe("Deno-only repository G7 arming through the public CLI", () => {
  test("superman gate ci with a stub lock and no skills config records the declared G7 n/a", async () => {
    const repo = denoOnlyRepo();
    const env = {
      PATH: pathWithTools(repo),
      SUPERMAN_LEG: "linux-x64",
      SUPERMAN_DENO_BIN: undefined,
      GITHUB_ACTIONS: "true",
      GITHUB_EVENT_NAME: "push",
      GITHUB_SHA: repo.baseSha,
      HEAD_REF: "main",
    };
    const result = await runGate(repo, ["ci"], env);
    expect(result.code, result.stderr).toBe(0);
    expect(result.receipt.verdict).toBe("pass");
    const g7 = result.receipt.results.find((entry) => entry.gate === "G7");
    expect(g7).toEqual({ gate: "G7", status: "n/a", reason: G7_REASON });
    expect(result.receipt.declarations).toContainEqual({
      gate: "G7",
      stage: "ci",
      leg: "linux-x64",
      status: "n/a",
      reason: G7_REASON,
    });
  });
});
