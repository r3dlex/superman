import { mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, test } from "vitest";
import type { SupermanConfig } from "../src/config.ts";
import { configTemplate } from "../src/templates/config.ts";
import { resolveCommandPath } from "../src/toolEnv.ts";
import { gitIn } from "./support/affectedEnv.ts";
import { createGateRepo, type GateRepo, runGate } from "./support/gateRepo.ts";

const FULL_STAGES_WITH_G3 = ["pre-pr", "ci", "nightly"] as const;
const KNIP_NA_REASON = "knip is disabled: a Deno-only repository has no npm dependency graph to check";
const DENO_TEST = ["deno", "test", "--allow-read", "--allow-write", "--allow-run=deno", "tests"];
const STAND_INS = {
  pnpm: [
    "#!/bin/sh",
    'case " $* " in',
    '  *" exec knip "*) shift 2; exec "$(dirname "$0")/knip" "$@" ;;',
    "esac",
    "exit 0",
    "",
  ].join("\n"),
  knip: [
    "#!/bin/sh",
    'case " $* " in',
    '  *" --version "*) echo "6.4.0" ;;',
    "  *) echo '{\"issues\":[]}' ;;",
    "esac",
    "exit 0",
    "",
  ].join("\n"),
  trivy: ["#!/bin/sh", 'case " $* " in *" --version "*) echo "Version: 0.69.3" ;; esac', "exit 0", ""].join("\n"),
  deno: ["#!/bin/sh", "exit 0", ""].join("\n"),
};
const KNIP_FAILING_RUN = [
  "#!/bin/sh",
  'case " $* " in',
  '  *" --version "*) echo "6.4.0" ;;',
  "  *) echo '{\"issues\":[]}'; exit 1 ;;",
  "esac",
  "exit 0",
  "",
].join("\n");
const PNPM_WITHOUT_KNIP = [
  "#!/bin/sh",
  'case " $* " in',
  '  *" exec knip "*) echo "pnpm stand-in: knip is not installed" >&2; exit 127 ;;',
  "esac",
  "exit 0",
  "",
].join("\n");
const GITHUB_PUSH_EVENT = {
  GITHUB_ACTIONS: "true",
  GITHUB_EVENT_NAME: "push",
  GITHUB_REF: "refs/heads/main",
  GITHUB_REF_NAME: "main",
  GITHUB_HEAD_REF: "",
};
const ASSET = (file: string) => ({
  url: `https://github.com/denoland/deno/releases/download/v2.9.8/deno-${file}`,
  sha256: "a".repeat(64),
  binarySha256: "b".repeat(64),
  status: "accepted",
  approval: "gate1-preparation.md#64",
});
const TOOL_ASSETS = {
  deno: {
    version: "2.9.8",
    "linux-x64": ASSET("x86_64-unknown-linux-gnu.zip"),
    "darwin-arm64": ASSET("aarch64-apple-darwin.zip"),
  },
};

const repositories: GateRepo[] = [];

afterAll(() => {
  for (const repo of repositories.splice(0)) repo.dispose();
});

function denoOnlyConfig(knipEnabled: boolean | undefined): SupermanConfig {
  const config = JSON.parse(
    configTemplate({
      repoKind: "polyglot",
      appId: 123456,
      appSlug: "acme-agent",
      approver: "octo-approver",
      repo: "acme/widgets",
      requiredChecks: [{ workflow: ".github/workflows/ci.yml", job: "ci", app: "github-actions" }],
    }),
  ) as SupermanConfig;
  config.gates.typecheck = ["deno", "check", "src/**/*.ts"];
  config.gates.lint = ["deno", "lint", "src"];
  config.gates.test = DENO_TEST;
  config.gates.testRelated = DENO_TEST;
  if (knipEnabled === undefined) {
    Reflect.deleteProperty(config.gates, "knip");
  } else {
    config.gates.knip = { enabled: knipEnabled };
  }
  config.gates.jscpd = { enabled: false };
  return config;
}

function g3Declarations(stages: readonly string[], leg?: string): Record<string, unknown> {
  return {
    G3: Object.fromEntries(
      stages.map((stage) => [stage, { status: "n/a", reason: KNIP_NA_REASON, ...(leg ? { leg } : {}) }]),
    ),
  };
}

function denoOnlyRepo(options: {
  knipEnabled?: boolean;
  declarations: Record<string, unknown>;
  tools?: Record<string, string | undefined>;
  files?: Record<string, string>;
}): GateRepo {
  const tools: Record<string, string> = {};
  for (const [name, script] of Object.entries({ ...STAND_INS, ...options.tools })) {
    if (script !== undefined) tools[name] = script;
  }
  const repo = createGateRepo(
    denoOnlyConfig(options.knipEnabled),
    {
      "src/feature.ts": "export function add(a: number, b: number): number {\n  return a + b;\n}\n",
      "tests/feature_test.ts":
        'import { add } from "../src/feature.ts";\n\nDeno.test("adds", () => {\n  if (add(1, 2) !== 3) throw new Error("bad sum");\n});\n',
      ".superman/ci/bootstrap.json": JSON.stringify({ declarations: options.declarations }),
      ".superman/ci/mutation-delegations.json": "{}\n",
      ".superman/ci/tool-assets.json": `${JSON.stringify(TOOL_ASSETS)}\n`,
      ...options.files,
    },
    tools,
  );
  repositories.push(repo);
  return repo;
}

function pushEvent(repo: GateRepo): Record<string, string> {
  gitIn(repo.cwd, "checkout", "-q", "main");
  return { ...GITHUB_PUSH_EVENT, GITHUB_SHA: gitIn(repo.cwd, "rev-parse", "HEAD") };
}

const STAGE_ENV: Record<(typeof FULL_STAGES_WITH_G3)[number], (repo: GateRepo) => Record<string, string>> = {
  "pre-pr": () => ({}),
  ci: pushEvent,
  nightly: (repo) => ({
    ...pushEvent(repo),
    GITHUB_EVENT_NAME: "schedule",
    GITHUB_RUN_ID: "777",
    GITHUB_RUN_ATTEMPT: "1",
  }),
};

function g3Result(run: Awaited<ReturnType<typeof runGate>>): Record<string, unknown> {
  const result = run.receipt.results.find((entry) => entry.gate === "G3");
  expect(result).toBeDefined();
  return result as Record<string, unknown>;
}

function knipSpawns(run: Awaited<ReturnType<typeof runGate>>): string[] {
  return run.recorded.filter((argv) => /^(pnpm exec knip|\S*\/knip|knip)(\s|$)/u.test(argv));
}

function pathWithoutPnpm(cwd: string): { dir: string; dispose: () => void } {
  const dir = mkdtempSync(join(tmpdir(), "superman-g3-no-pnpm-"));
  for (const tool of ["git", "node", "sh"] as const) {
    const resolved =
      resolveCommandPath(tool, process.env.PATH, cwd) ?? (tool === "node" ? process.execPath : undefined);
    if (!resolved) {
      rmSync(dir, { recursive: true, force: true });
      throw new Error(`required tool not found in PATH: ${tool}`);
    }
    symlinkSync(resolved, join(dir, tool));
  }
  return { dir, dispose: () => rmSync(dir, { recursive: true, force: true }) };
}

function runDiagnostics(run: Awaited<ReturnType<typeof runGate>>): string {
  return JSON.stringify({
    stdout: run.stdout,
    stderr: run.stderr,
    recorded: run.recorded,
    results: run.receipt.results,
  });
}

describe("G3 honors gates.knip.enabled in every full stage that runs G3", () => {
  test("with gates.knip.enabled false, pre-pr, ci, and nightly report G3 as a declared n/a with the bootstrap.json reason and never spawn knip, without knip.json", async () => {
    const repo = denoOnlyRepo({ knipEnabled: false, declarations: g3Declarations(FULL_STAGES_WITH_G3) });
    for (const stage of FULL_STAGES_WITH_G3) {
      const run = await runGate(repo, [stage, "--gate", "G3"], STAGE_ENV[stage](repo));
      expect(g3Result(run), stage).toMatchObject({ gate: "G3", status: "n/a", reason: KNIP_NA_REASON });
      expect(knipSpawns(run), stage).toEqual([]);
      expect(run.receipt.declarations, stage).toEqual([
        expect.objectContaining({ gate: "G3", stage, status: "n/a", reason: KNIP_NA_REASON }),
      ]);
    }
  });

  test("a scoped ci run with G3's declared n/a exits 0 as partial feedback", async () => {
    const repo = denoOnlyRepo({ knipEnabled: false, declarations: g3Declarations(["ci"]) });
    const run = await runGate(repo, ["ci", "--gate", "G3"], pushEvent(repo));
    expect(run.code, run.stderr).toBe(0);
    expect(run.receipt.verdict).toBe("partial-feedback");
    expect(g3Result(run)).toMatchObject({ gate: "G3", status: "n/a", reason: KNIP_NA_REASON });
  });

  test("an undeclared n/a fails closed: G3 with gates.knip.enabled false needs a bootstrap.json declaration for its stage and leg", async () => {
    const stageMissing = denoOnlyRepo({ knipEnabled: false, declarations: g3Declarations(["pre-pr"]) });
    const ciRun = await runGate(stageMissing, ["ci", "--gate", "G3"], {
      ...pushEvent(stageMissing),
      SUPERMAN_LEG: "linux-x64",
    });
    expect(ciRun.code).toBe(1);
    expect(g3Result(ciRun)).toMatchObject({
      gate: "G3",
      status: "fail",
      kind: "policy-refusal",
      reason: "G3: undeclared n/a for ci/linux-x64",
    });

    const otherLeg = denoOnlyRepo({ knipEnabled: false, declarations: g3Declarations(["pre-pr"], "linux-x64") });
    const armRun = await runGate(otherLeg, ["pre-pr", "--gate", "G3"], { SUPERMAN_LEG: "darwin-arm64" });
    expect(armRun.code).toBe(1);
    expect(g3Result(armRun)).toMatchObject({ status: "fail", reason: "G3: undeclared n/a for pre-pr/darwin-arm64" });
    const x64Run = await runGate(otherLeg, ["pre-pr", "--gate", "G3"], { SUPERMAN_LEG: "linux-x64" });
    expect(g3Result(x64Run)).toMatchObject({ status: "n/a", reason: KNIP_NA_REASON });
  });

  test("with knip enabled, a missing knip tool, a missing knip.json, and a nonzero knip run each fail G3 in the full stages", async () => {
    const enabled = { knipEnabled: true, declarations: g3Declarations(FULL_STAGES_WITH_G3) };
    const knipJson = { "knip.json": '{"entry":["src/feature.ts"]}\n' };

    const noPnpm = denoOnlyRepo({ ...enabled, files: knipJson });
    rmSync(join(noPnpm.cwd, "node_modules", ".bin", "pnpm"));
    const isolatedPath = pathWithoutPnpm(noPnpm.cwd);
    const noPnpmRun = await (async () => {
      try {
        return await runGate(noPnpm, ["pre-pr", "--gate", "G3"], { PATH: isolatedPath.dir });
      } finally {
        isolatedPath.dispose();
      }
    })();
    expect(noPnpmRun.code, runDiagnostics(noPnpmRun)).toBe(1);
    expect(g3Result(noPnpmRun), runDiagnostics(noPnpmRun)).toMatchObject({
      status: "fail",
      kind: "missing-tool",
      reason: "G3: knip is missing",
    });

    const noKnip = denoOnlyRepo({ ...enabled, files: knipJson, tools: { pnpm: PNPM_WITHOUT_KNIP } });
    const noKnipRun = await runGate(noKnip, ["pre-pr", "--gate", "G3"]);
    expect(noKnipRun.code, runDiagnostics(noKnipRun)).toBe(1);
    expect(g3Result(noKnipRun), runDiagnostics(noKnipRun)).toMatchObject({
      status: "fail",
      kind: "failed-command",
      reason: "G3: knip --version failed",
    });

    const noConfig = denoOnlyRepo(enabled);
    const noConfigRun = await runGate(noConfig, ["pre-pr", "--gate", "G3"]);
    expect(noConfigRun.code, runDiagnostics(noConfigRun)).toBe(1);
    expect(g3Result(noConfigRun), runDiagnostics(noConfigRun)).toMatchObject({
      status: "fail",
      kind: "policy-refusal",
      reason: "G3: missing knip.json",
    });

    const failing = denoOnlyRepo({
      ...enabled,
      files: knipJson,
      tools: { knip: KNIP_FAILING_RUN },
    });
    const failingRun = await runGate(failing, ["pre-pr", "--gate", "G3"]);
    expect(failingRun.code, runDiagnostics(failingRun)).toBe(1);
    expect(g3Result(failingRun), runDiagnostics(failingRun)).toMatchObject({
      status: "fail",
      kind: "failed-command",
      reason: expect.stringContaining("G3: knip exited 1"),
    });
    expect(
      knipSpawns(failingRun).filter((argv) => argv.startsWith("pnpm exec knip")).length,
      runDiagnostics(failingRun),
    ).toBeGreaterThan(0);
  });

  test("with gates.knip omitted from config, G3 remains enabled and fails closed without knip.json", async () => {
    const repo = denoOnlyRepo({ declarations: g3Declarations(FULL_STAGES_WITH_G3) });
    const run = await runGate(repo, ["pre-pr", "--gate", "G3"]);
    expect(run.code).toBe(1);
    expect(g3Result(run)).toMatchObject({
      status: "fail",
      kind: "policy-refusal",
      reason: "G3: missing knip.json",
    });
  });
});
