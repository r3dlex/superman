import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, describe, expect, test, vi } from "vitest";
import { configPairPendingMessage } from "../src/configPair.ts";
import {
  type DirectGateContext,
  runG1Archgate,
  runG2TypecheckAndTests,
  runG3Knip,
  runG7Skills,
  runG10Biome,
  runG11Trivy,
  runG12Wiki,
} from "../src/gates/directGates.ts";
import { responderHost } from "./support/execHost.ts";

vi.setConfig({ testTimeout: 1_260_000, hookTimeout: 1_260_000 });

const dirs: string[] = [];

afterAll(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeRepo(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), "superman-direct-"));
  dirs.push(dir);
  for (const [rel, content] of Object.entries(files)) {
    const full = join(dir, rel);
    mkdirSync(join(full, ".."), { recursive: true });
    writeFileSync(full, content, "utf8");
  }
  return dir;
}

const VALID_BIOME = JSON.stringify({
  linter: {
    enabled: true,
    rules: {
      suspicious: { noExplicitAny: "error", noTsIgnore: "error", noImportCycles: "error" },
      complexity: {
        noExcessiveCognitiveComplexity: { level: "info", options: { maxAllowedComplexity: 15 } },
        noExcessiveLinesPerFunction: {
          level: "info",
          options: { maxLines: 50, skipBlankLines: false, skipIifes: false },
        },
        useMaxParams: { level: "info", options: { max: 4 } },
      },
    },
  },
});

const VALID_KNIP = JSON.stringify({
  entry: ["src/main.ts"],
  project: ["src/**/*.ts"],
  ignore: [],
});

function consumerConfigText(withSkills: boolean, onDrift = "warn"): string {
  const validConfig = JSON.parse(
    readFileSync(new URL("./fixtures/config.valid.json", import.meta.url), "utf8"),
  ) as Record<string, unknown>;
  (validConfig.forge as Record<string, unknown>).repo = "acme/consumer";
  if (!withSkills) {
    delete validConfig.skills;
    return JSON.stringify(validConfig);
  }
  const skillsCfg = validConfig.skills as Record<string, unknown>;
  skillsCfg.pocock = ["tdd"];
  skillsCfg.overlay = ["ship"];
  skillsCfg.onDrift = onDrift;
  (skillsCfg.catalog as Record<string, unknown>).pocockSha = "a".repeat(40);
  return JSON.stringify(validConfig);
}

function makeConsumerSkillsRepo(lockSha: string, onDrift = "warn", extraFiles: Record<string, string> = {}): string {
  return makeRepo({
    "superman.config.json": consumerConfigText(true, onDrift),
    "superman.lock.json": JSON.stringify({
      version: 1,
      pocock: {
        repo: "mattpocock/skills",
        sha: lockSha,
        files: { "skills/engineering/tdd/SKILL.md": `sha256-${"b".repeat(64)}` },
      },
      overlay: {
        repo: "r3dlex/superman",
        version: "0.1.0",
        files: { "skills/ship/SKILL.md": `sha256-${"c".repeat(64)}` },
      },
      tools: {},
    }),
    ...extraFiles,
  });
}

function stageResolvedG2Typecheck(...commands: [string[], ...string[][]]): {
  typecheckCommands: [string[], ...string[][]];
} {
  return { typecheckCommands: commands };
}

function baseCtx(
  root: string,
  host: DirectGateContext["host"],
  overrides?: Partial<DirectGateContext>,
): DirectGateContext {
  return {
    root,
    scanRoot: root,
    baseSha: "1".repeat(40),
    stage: "pre-pr",
    leg: "darwin-arm64",
    host,
    env: { PATH: "/usr/bin" },
    now: () => new Date("2026-12-07T12:00:00.000Z"),
    tools: {
      archgate: "0.61.0",
      tsrs: "0.20.1-ts7.1.0-beta",
      typescript: "7.1.0-beta",
      biome: "2.6.4",
      knip: "6.43.0",
      trivy: "0.76.1",
      vitest: "5.0.5",
      deno: "2.9.8",
    },
    g11Delegations: [
      { stage: "ci", leg: "darwin-arm64", delegatedTo: "linux-x64", reason: "Trivy runs on canonical linux-x64 leg" },
      {
        stage: "nightly",
        leg: "darwin-arm64",
        delegatedTo: "linux-x64",
        reason: "Trivy runs on canonical linux-x64 leg",
      },
    ],
    gateDeclarations: [
      {
        gate: "G12",
        stage: "pre-pr",
        leg: "darwin-arm64",
        status: "unarmed",
        reason: "wiki not activated until ticket 28",
      },
      { gate: "G7", stage: "pre-pr", leg: "darwin-arm64", status: "n/a", reason: "skills catalog not activated" },
      { gate: "G2", stage: "pre-pr", leg: "darwin-arm64", status: "n/a", reason: "no product tests yet" },
    ],
    ...stageResolvedG2Typecheck(["pnpm", "exec", "tsrs", "--noEmit"]),
    ...overrides,
  };
}

describe("G11 Trivy, G10 Biome, and G1 Archgate direct gates", () => {
  test("runG11Trivy fails on HIGH-severity lockfile vulnerabilities and records toolVersion", async () => {
    const root = makeRepo({ "pnpm-lock.yaml": "lockfileVersion: '9.0'\n" });
    const vulnReport = JSON.stringify({
      CreatedAt: "2026-12-07T12:00:00.000Z",
      Results: [
        {
          Target: "pnpm-lock.yaml",
          Vulnerabilities: [{ VulnerabilityID: "CVE-2026-9999", Severity: "HIGH", PkgName: "bad-pkg" }],
        },
      ],
    });
    const { host } = responderHost(
      [
        [({ args }) => args.includes("--version"), { stdout: "Version: 0.76.1\n" }],
        [({ args }) => args.includes("fs"), { status: 1, stdout: vulnReport }],
      ],
      root,
    );
    const highRes = await runG11Trivy(baseCtx(root, host));
    expect(highRes.status).toBe("fail");
    expect(highRes.toolVersion).toBe("0.76.1");
    expect(highRes.reason).toContain("HIGH");
  });

  test("runG11Trivy fails with missing-tool when local Trivy is absent", async () => {
    const root = makeRepo({ "pnpm-lock.yaml": "lockfileVersion: '9.0'\n" });
    const missingHost = responderHost([[() => true, { throwNotFound: true }]], root).host;
    const missingRes = await runG11Trivy(baseCtx(root, missingHost));
    expect(missingRes.status).toBe("fail");
    expect(missingRes.kind).toBe("missing-tool");
  });

  test("runG11Trivy rejects stale Trivy reports", async () => {
    const root = makeRepo({ "pnpm-lock.yaml": "lockfileVersion: '9.0'\n" });
    const staleHost = responderHost(
      [
        [({ args }) => args.includes("--version"), { stdout: "Version: 0.76.1\n" }],
        [
          ({ args }) => args.includes("fs"),
          { status: 0, stdout: JSON.stringify({ CreatedAt: "2026-12-06T00:00:00.000Z", Results: [] }) },
        ],
      ],
      root,
    ).host;
    const staleRes = await runG11Trivy(baseCtx(root, staleHost));
    expect(staleRes.status).toBe("fail");
    expect(staleRes.kind).toBe("stale-report");
  });

  test("runG11Trivy and runG1Archgate refuse .trivyignore files under SUP-007", async () => {
    const ignoreRoot = makeRepo({ "pnpm-lock.yaml": "lockfileVersion: '9.0'\n", ".trivyignore": "CVE-2026-9999\n" });
    const { host } = responderHost([], ignoreRoot);
    const g11Ignore = await runG11Trivy(baseCtx(ignoreRoot, host));
    expect(g11Ignore.status).toBe("fail");
    expect(g11Ignore.reason).toContain("SUP-007");
    const g1Ignore = await runG1Archgate(baseCtx(ignoreRoot, host));
    expect(g1Ignore.status).toBe("fail");
    expect(g1Ignore.reason).toContain("SUP-007");
  });

  test("G11 delegates on declared non-linux-x64 ci and nightly legs, naming the delegating leg, and refuses undeclared delegation", async () => {
    const root = makeRepo({ "pnpm-lock.yaml": "lockfileVersion: '9.0'\n" });
    const { host } = responderHost([], root);

    const ciDelegated = await runG11Trivy(baseCtx(root, host, { stage: "ci", leg: "darwin-arm64" }));
    expect(ciDelegated).toMatchObject({ status: "n/a", delegatedTo: "linux-x64" });

    const nightlyDelegated = await runG11Trivy(baseCtx(root, host, { stage: "nightly", leg: "darwin-arm64" }));
    expect(nightlyDelegated).toMatchObject({ status: "n/a", delegatedTo: "linux-x64" });

    const undeclared = await runG11Trivy(baseCtx(root, host, { stage: "ci", leg: "linux-arm64" }));
    expect(undeclared.status).toBe("fail");
    expect(undeclared.reason).toContain("undeclared G11 delegation");
  });

  test("runG10Biome fails on Biome correctness errors and records toolVersion", async () => {
    const root = makeRepo({ "biome.json": VALID_BIOME });
    const errorReport = JSON.stringify({
      diagnostics: [
        {
          category: "lint/suspicious/noExplicitAny",
          severity: "error",
          message: "Unexpected any",
          location: { path: "src/bad.ts" },
        },
      ],
    });
    const errHost = responderHost(
      [
        [({ args }) => args.includes("--version"), { stdout: "Version: 2.6.4\n" }],
        [({ args }) => args.includes("ci"), { status: 1, stdout: errorReport }],
      ],
      root,
    ).host;
    const errRes = await runG10Biome(baseCtx(root, errHost));
    expect(errRes.status).toBe("fail");
    expect(errRes.toolVersion).toBe("2.6.4");
    expect(errRes.reason).toContain("noExplicitAny");
  });

  test("runG10Biome passes while recording cohort-separated structural advisories", async () => {
    const root = makeRepo({ "biome.json": VALID_BIOME });
    const advisoryReport = JSON.stringify({
      diagnostics: [
        {
          category: "lint/complexity/noExcessiveCognitiveComplexity",
          severity: "information",
          message: "complexity 16",
          location: { path: "src/a.ts" },
        },
        {
          category: "lint/complexity/noExcessiveLinesPerFunction",
          severity: "information",
          message: "lines 55",
          location: { path: ".superman/deno-bootstrap/raw-gates.ts" },
        },
        {
          category: "lint/complexity/useMaxParams",
          severity: "information",
          message: "params 5",
          location: { path: "test/a.test.ts" },
        },
      ],
    });
    const okHost = responderHost(
      [
        [({ args }) => args.includes("--version"), { stdout: "Version: 2.6.4\n" }],
        [({ args }) => args.includes("ci"), { status: 0, stdout: advisoryReport }],
      ],
      root,
    ).host;
    const okRes = await runG10Biome(baseCtx(root, okHost));
    expect(okRes.status).toBe("pass");
    expect(okRes.toolVersion).toBe("2.6.4");
    expect(okRes.advisories).toEqual({
      blocking: false,
      total: 3,
      byCohort: {
        "product-runtime": { noExcessiveCognitiveComplexity: 1 },
        "bootstrap-rules": { noExcessiveLinesPerFunction: 1 },
        "tests-fixtures": { useMaxParams: 1 },
        other: {},
      },
      findings: [
        {
          file: "src/a.ts",
          line: null,
          rule: "noExcessiveCognitiveComplexity",
          cohort: "product-runtime",
          message: "complexity 16",
        },
        {
          file: ".superman/deno-bootstrap/raw-gates.ts",
          line: null,
          rule: "noExcessiveLinesPerFunction",
          cohort: "bootstrap-rules",
          message: "lines 55",
        },
        {
          file: "test/a.test.ts",
          line: null,
          rule: "useMaxParams",
          cohort: "tests-fixtures",
          message: "params 5",
        },
      ],
    });
  });

  test("runG1Archgate and runG11Trivy refuse nested Trivy files in any letter case, and runG1Archgate names none from .git or node_modules", async () => {
    const nested = makeRepo({
      "pnpm-lock.yaml": "lockfileVersion: '9.0'\n",
      "packages/sub/TRIVY.YAML": "severity: LOW\n",
      ".git/.trivyignore": "ignored-in-git\n",
      "node_modules/pkg/trivy.yaml": "ignored-in-node-modules\n",
    });
    const { host } = responderHost([], nested);
    const g1Nested = await runG1Archgate(baseCtx(nested, host));
    expect(g1Nested.status).toBe("fail");
    expect(g1Nested.kind).toBe("policy-refusal");
    expect(g1Nested.reason).toContain("packages/sub/TRIVY.YAML");
    expect(g1Nested.reason).not.toContain(".git/");
    expect(g1Nested.reason).not.toContain("node_modules/");

    const g11Nested = await runG11Trivy(baseCtx(nested, host));
    expect(g11Nested.status).toBe("fail");
    expect(g11Nested.kind).toBe("policy-refusal");
    expect(g11Nested.reason).toContain("packages/sub/TRIVY.YAML");

    const nestedIgnore = makeRepo({
      "pnpm-lock.yaml": "lockfileVersion: '9.0'\n",
      "deep/dir/.TrivyIgnore": "CVE-2026-0001\n",
    });
    const g1Case = await runG1Archgate(baseCtx(nestedIgnore, host));
    expect(g1Case.status).toBe("fail");
    expect(g1Case.reason).toContain("deep/dir/.TrivyIgnore");
  });

  test("runG1Archgate passes when the only Trivy files lie inside .git and node_modules", async () => {
    const skippedOnly = makeRepo({
      "pnpm-lock.yaml": "lockfileVersion: '9.0'\n",
      ".git/.trivyignore": "ok\n",
      "node_modules/pkg/trivy.toml": "ok\n",
    });
    const okHost = responderHost(
      [
        [({ args }) => args.includes("archgate") && args.includes("--version"), { stdout: "0.61.0\n" }],
        [
          ({ args }) => args.includes("archgate") && args.includes("check"),
          { status: 0, stdout: JSON.stringify({ pass: true, totalViolations: 0 }) },
        ],
      ],
      skippedOnly,
    ).host;
    const g1Ok = await runG1Archgate(baseCtx(skippedOnly, okHost));
    expect(g1Ok.status).toBe("pass");
  });

  test("runG1Archgate refuses an Archgate version that only ends with the pinned one", async () => {
    const root = makeRepo({});
    const badPinHost = responderHost(
      [[({ args }) => args.includes("archgate") && args.includes("--version"), { stdout: "10.61.0\n" }]],
      root,
    ).host;
    const badPin = await runG1Archgate(baseCtx(root, badPinHost));
    expect(badPin.status).toBe("fail");
    expect(badPin.kind).toBe("policy-refusal");
  });

  test("runG1Archgate fails closed as incomplete-report when archgate check prints nothing", async () => {
    const root = makeRepo({});
    const emptyHost = responderHost(
      [
        [({ args }) => args.includes("archgate") && args.includes("--version"), { stdout: "0.61.0\n" }],
        [({ args }) => args.includes("archgate") && args.includes("check"), { status: 0, stdout: "" }],
      ],
      root,
    ).host;
    const emptyRes = await runG1Archgate(baseCtx(root, emptyHost));
    expect(emptyRes.status).toBe("fail");
    expect(emptyRes.kind).toBe("incomplete-report");
  });

  test("runG1Archgate fails when totalViolations exceeds zero even with pass true and exit 0", async () => {
    const root = makeRepo({});
    const violHost = responderHost(
      [
        [({ args }) => args.includes("archgate") && args.includes("--version"), { stdout: "0.61.0\n" }],
        [
          ({ args }) => args.includes("archgate") && args.includes("check"),
          { status: 0, stdout: JSON.stringify({ pass: true, totalViolations: 2 }) },
        ],
      ],
      root,
    ).host;
    const violRes = await runG1Archgate(baseCtx(root, violHost));
    expect(violRes.status).toBe("fail");
  });

  test("runG1Archgate fails closed as policy-refusal on an undeclared unarmed rule", async () => {
    const root = makeRepo({});
    const unarmedHost = responderHost(
      [
        [({ args }) => args.includes("archgate") && args.includes("--version"), { stdout: "0.61.0\n" }],
        [
          ({ args }) => args.includes("archgate") && args.includes("check"),
          { status: 0, stdout: JSON.stringify({ pass: true, totalViolations: 0, unarmed: ["SUP-009"] }) },
        ],
      ],
      root,
    ).host;
    const undeclaredUnarmed = await runG1Archgate(baseCtx(root, unarmedHost));
    expect(undeclaredUnarmed.status).toBe("fail");
    expect(undeclaredUnarmed.kind).toBe("policy-refusal");
  });

  test("runG1Archgate passes and attaches unarmed evidence when an unarmed rule is declared", async () => {
    const root = makeRepo({});
    const unarmedHost = responderHost(
      [
        [({ args }) => args.includes("archgate") && args.includes("--version"), { stdout: "0.61.0\n" }],
        [
          ({ args }) => args.includes("archgate") && args.includes("check"),
          { status: 0, stdout: JSON.stringify({ pass: true, totalViolations: 0, unarmed: ["SUP-009"] }) },
        ],
      ],
      root,
    ).host;
    const declaredUnarmed = await runG1Archgate(
      baseCtx(root, unarmedHost, {
        ruleDeclarations: [{ rule: "SUP-009", stage: "pre-pr", leg: "darwin-arm64", reason: "activates in ticket 12" }],
      }),
    );
    expect(declaredUnarmed.status).toBe("pass");
    expect(declaredUnarmed.evidence).toEqual({
      unarmed: [{ rule: "SUP-009", reason: "activates in ticket 12" }],
    });
  });

  test("runG11Trivy fails closed as incomplete-report when Results is missing", async () => {
    const root = makeRepo({ "pnpm-lock.yaml": "lockfileVersion: '9.0'\n" });
    const noResultsHost = responderHost(
      [
        [({ args }) => args.includes("--version"), { stdout: "Version: 0.76.1\n" }],
        [
          ({ args }) => args.includes("fs"),
          { status: 0, stdout: JSON.stringify({ CreatedAt: "2026-12-07T12:00:00.000Z" }) },
        ],
      ],
      root,
    ).host;
    const noResults = await runG11Trivy(baseCtx(root, noResultsHost));
    expect(noResults.status).toBe("fail");
    expect(noResults.kind).toBe("incomplete-report");
  });

  test("runG11Trivy fails closed as stale-report when CreatedAt is more than 60s in the future", async () => {
    const root = makeRepo({ "pnpm-lock.yaml": "lockfileVersion: '9.0'\n" });
    const futureHost = responderHost(
      [
        [({ args }) => args.includes("--version"), { stdout: "Version: 0.76.1\n" }],
        [
          ({ args }) => args.includes("fs"),
          { status: 0, stdout: JSON.stringify({ CreatedAt: "2026-12-07T12:02:00.000Z", Results: [] }) },
        ],
      ],
      root,
    ).host;
    const futureRes = await runG11Trivy(baseCtx(root, futureHost));
    expect(futureRes.status).toBe("fail");
    expect(futureRes.kind).toBe("stale-report");
  });

  test("runG11Trivy passes when Results is an empty array", async () => {
    const root = makeRepo({ "pnpm-lock.yaml": "lockfileVersion: '9.0'\n" });
    const cleanHost = responderHost(
      [
        [({ args }) => args.includes("--version"), { stdout: "Version: 0.76.1\n" }],
        [
          ({ args }) => args.includes("fs"),
          { status: 0, stdout: JSON.stringify({ CreatedAt: "2026-12-07T12:00:30.000Z", Results: [] }) },
        ],
      ],
      root,
    ).host;
    const cleanRes = await runG11Trivy(baseCtx(root, cleanHost));
    expect(cleanRes.status).toBe("pass");
  });

  test("runG10Biome refuses a biome.json that sets a required advisory rule to off", async () => {
    const offBiome = JSON.stringify({
      linter: {
        enabled: true,
        rules: {
          suspicious: { noExplicitAny: "error", noTsIgnore: "error", noImportCycles: "error" },
          complexity: {
            noExcessiveCognitiveComplexity: { level: "off", options: { maxAllowedComplexity: 15 } },
            noExcessiveLinesPerFunction: {
              level: "info",
              options: { maxLines: 50, skipBlankLines: false, skipIifes: false },
            },
            useMaxParams: { level: "info", options: { max: 4 } },
          },
        },
      },
    });
    const offRoot = makeRepo({ "biome.json": offBiome });
    const dummyHost = responderHost([], offRoot).host;
    const offRes = await runG10Biome(baseCtx(offRoot, dummyHost));
    expect(offRes.status).toBe("fail");
    expect(offRes.kind).toBe("policy-refusal");
  });

  test("runG10Biome refuses a Biome version that only ends with the pinned one", async () => {
    const scanRoot = makeRepo({ "biome.json": VALID_BIOME });
    const otherRoot = makeRepo({});
    const badPinHost = responderHost(
      [[({ args }) => args.includes("--version"), { stdout: "Version: 12.6.4\n" }]],
      scanRoot,
    ).host;
    const badPin = await runG10Biome(baseCtx(otherRoot, badPinHost, { scanRoot }));
    expect(badPin.status).toBe("fail");
    expect(badPin.kind).toBe("policy-refusal");
  });

  test("runG10Biome fails on fatal severity diagnostics and executes inside scanRoot", async () => {
    const scanRoot = makeRepo({ "biome.json": VALID_BIOME });
    const otherRoot = makeRepo({});
    const fatalHost = responderHost(
      [
        [({ args }) => args.includes("--version"), { stdout: "Version: 2.6.4\n" }],
        [
          ({ args }) => args.includes("ci"),
          {
            status: 1,
            stdout: JSON.stringify({
              diagnostics: [
                { category: "parse", severity: "fatal", message: "syntax error", location: { path: "src/x.ts" } },
              ],
            }),
          },
        ],
      ],
      scanRoot,
    );
    const fatalRes = await runG10Biome(baseCtx(otherRoot, fatalHost.host, { scanRoot }));
    expect(fatalRes.status).toBe("fail");
    expect(fatalHost.calls.every((c) => c.cwd === scanRoot)).toBe(true);
  });

  test("runG10Biome fails closed as incomplete-report on non-object diagnostic entries", async () => {
    const scanRoot = makeRepo({ "biome.json": VALID_BIOME });
    const otherRoot = makeRepo({});
    const nonObjHost = responderHost(
      [
        [({ args }) => args.includes("--version"), { stdout: "Version: 2.6.4\n" }],
        [({ args }) => args.includes("ci"), { status: 0, stdout: JSON.stringify({ diagnostics: ["not-an-object"] }) }],
      ],
      scanRoot,
    ).host;
    const nonObjRes = await runG10Biome(baseCtx(otherRoot, nonObjHost, { scanRoot }));
    expect(nonObjRes.status).toBe("fail");
    expect(nonObjRes.kind).toBe("incomplete-report");
  });

  test("runG2TypecheckAndTests refuses --fast=true in typecheck argv", async () => {
    const root = makeRepo({});
    const scanRoot = makeRepo({ "src/main.ts": "export const x = 1;\n", "test/main.test.ts": "export {};\n" });
    const emptyHost = responderHost([], scanRoot).host;
    const fastEq = await runG2TypecheckAndTests(
      baseCtx(root, emptyHost, {
        scanRoot,
        ...stageResolvedG2Typecheck(["pnpm", "exec", "tsrs", "--noEmit", "--fast=true"]),
        sourceFiles: ["src/main.ts"],
        testFiles: ["test/main.test.ts"],
      }),
    );
    expect(fastEq.status).toBe("fail");
    expect(fastEq.kind).toBe("policy-refusal");
  });

  test("runG2TypecheckAndTests runs deno check and Vitest with --reporter=json inside scanRoot when tools.deno is pinned without SUPERMAN_DENO_BIN", async () => {
    const root = makeRepo({});
    const scanRoot = makeRepo({ "src/main.ts": "export const x = 1;\n", "test/main.test.ts": "export {};\n" });
    const denoRunHost = responderHost(
      [
        [({ args }) => args.includes("tsrs") && args.includes("--noEmit"), { status: 0 }],
        [({ program, args }) => program.includes("deno") && args.includes("--version"), { stdout: "deno 2.9.8\n" }],
        [({ program, args }) => program.includes("deno") && args.includes("check"), { status: 0 }],
        [
          ({ args }) => args.includes("vitest") && args.includes("run"),
          {
            status: 0,
            stdout: JSON.stringify({ numTotalTests: 2, numPassedTests: 2, numPendingTests: 0, success: true }),
          },
        ],
      ],
      scanRoot,
    );
    const passRes = await runG2TypecheckAndTests(
      baseCtx(root, denoRunHost.host, {
        scanRoot,
        sourceFiles: ["src/main.ts"],
        testFiles: ["test/main.test.ts"],
      }),
    );
    expect(passRes.status).toBe("pass");
    expect(denoRunHost.calls.some((c) => c.program.includes("deno") && c.args.includes("check"))).toBe(true);
    expect(denoRunHost.calls.some((c) => c.args.includes("vitest") && c.args.includes("--reporter=json"))).toBe(true);
    expect(denoRunHost.calls.every((c) => c.cwd === scanRoot)).toBe(true);
  });

  test("runG2TypecheckAndTests fails closed when Vitest reports pending tests or success false", async () => {
    const root = makeRepo({});
    const scanRoot = makeRepo({ "src/main.ts": "export const x = 1;\n", "test/main.test.ts": "export {};\n" });
    const pendingHost = responderHost(
      [
        [({ args }) => args.includes("tsrs"), { status: 0 }],
        [
          ({ args }) => args.includes("vitest"),
          {
            status: 0,
            stdout: JSON.stringify({ numTotalTests: 2, numPassedTests: 1, numPendingTests: 1, success: true }),
          },
        ],
      ],
      scanRoot,
    ).host;
    const pendingRes = await runG2TypecheckAndTests(
      baseCtx(root, pendingHost, {
        scanRoot,
        tools: { tsrs: "0.20.1-ts7.1.0-beta" },
        sourceFiles: ["src/main.ts"],
        testFiles: ["test/main.test.ts"],
      }),
    );
    expect(pendingRes.status).toBe("fail");
    expect(pendingRes.kind).toBe("policy-refusal");

    const notSuccessHost = responderHost(
      [
        [({ args }) => args.includes("tsrs"), { status: 0 }],
        [
          ({ args }) => args.includes("vitest"),
          {
            status: 0,
            stdout: JSON.stringify({ numTotalTests: 2, numPassedTests: 2, numPendingTests: 0, success: false }),
          },
        ],
      ],
      scanRoot,
    ).host;
    const notSuccessRes = await runG2TypecheckAndTests(
      baseCtx(root, notSuccessHost, {
        scanRoot,
        tools: { tsrs: "0.20.1-ts7.1.0-beta" },
        sourceFiles: ["src/main.ts"],
        testFiles: ["test/main.test.ts"],
      }),
    );
    expect(notSuccessRes.status).toBe("fail");
  });

  test("runG3Knip runs inside scanRoot and fails when top-level report.files lists unused files", async () => {
    const root = makeRepo({});
    const scanRoot = makeRepo({ "knip.json": VALID_KNIP, "src/main.ts": "export const x = 1;\n" });
    const unusedFilesHost = responderHost(
      [
        [({ args }) => args.includes("knip") && args.includes("--version"), { stdout: "6.43.0\n" }],
        [
          ({ args }) => args.includes("knip") && args.includes("--reporter"),
          { status: 0, stdout: JSON.stringify({ files: ["src/orphan.ts"], issues: [] }) },
        ],
      ],
      scanRoot,
    );
    const unusedFilesRes = await runG3Knip(
      baseCtx(root, unusedFilesHost.host, { scanRoot, sourceFiles: ["src/main.ts"] }),
    );
    expect(unusedFilesRes.status).toBe("fail");
    expect(unusedFilesRes.reason).toContain("src/orphan.ts");
    expect(unusedFilesHost.calls.every((c) => c.cwd === scanRoot)).toBe(true);
  });

  test("runG3Knip fails closed as incomplete-report on non-object entries in report.issues", async () => {
    const root = makeRepo({});
    const scanRoot = makeRepo({ "knip.json": VALID_KNIP, "src/main.ts": "export const x = 1;\n" });
    const badIssueHost = responderHost(
      [
        [({ args }) => args.includes("knip") && args.includes("--version"), { stdout: "6.43.0\n" }],
        [
          ({ args }) => args.includes("knip") && args.includes("--reporter"),
          { status: 0, stdout: JSON.stringify({ issues: ["not-an-object"] }) },
        ],
      ],
      scanRoot,
    ).host;
    const badIssueRes = await runG3Knip(baseCtx(root, badIssueHost, { scanRoot, sourceFiles: ["src/main.ts"] }));
    expect(badIssueRes.status).toBe("fail");
    expect(badIssueRes.kind).toBe("incomplete-report");
  });

  test("runG3Knip refuses a Knip version that only ends with the pinned one", async () => {
    const root = makeRepo({});
    const scanRoot = makeRepo({ "knip.json": VALID_KNIP, "src/main.ts": "export const x = 1;\n" });
    const badPinHost = responderHost(
      [[({ args }) => args.includes("knip") && args.includes("--version"), { stdout: "16.43.0\n" }]],
      scanRoot,
    ).host;
    const badPinRes = await runG3Knip(baseCtx(root, badPinHost, { scanRoot, sourceFiles: ["src/main.ts"] }));
    expect(badPinRes.status).toBe("fail");
    expect(badPinRes.kind).toBe("policy-refusal");
  });

  test("runG3Knip fails closed as incomplete-report on empty or non-string knip.json entry elements", async () => {
    const badEntryRoot = makeRepo({ "knip.json": JSON.stringify({ entry: ["", 42] }) });
    const dummyHost = responderHost([], badEntryRoot).host;
    const badEntryRes = await runG3Knip(baseCtx(badEntryRoot, dummyHost, { sourceFiles: ["src/main.ts"] }));
    expect(badEntryRes.status).toBe("fail");
    expect(badEntryRes.kind).toBe("incomplete-report");
  });

  const makeG2PassingHost = (root: string) =>
    responderHost(
      [
        [({ args }) => args.includes("tsrs") && args.includes("--version"), { stdout: "0.20.1-ts7.1.0-beta\n" }],
        [({ args }) => args.includes("tsrs") && args.includes("--noEmit"), { status: 0 }],
        [({ program, args }) => program.includes("deno") && args.includes("--version"), { stdout: "deno 2.9.8\n" }],
        [({ program, args }) => program.includes("deno") && args.includes("check"), { status: 0 }],
        [({ args }) => args.includes("vitest") && args.includes("--version"), { stdout: "vitest/5.0.5 linux-x64\n" }],
        [
          ({ args }) => args.includes("vitest") && args.includes("run"),
          {
            status: 0,
            stdout: JSON.stringify({
              numTotalTests: 1,
              numPassedTests: 1,
              numFailedTests: 0,
              numPendingTests: 0,
              success: true,
            }),
          },
        ],
      ],
      root,
    ).host;

  test("runG2TypecheckAndTests passes when tsrs, the supplemental deno check, and Vitest pass", async () => {
    const root = makeRepo({ "src/main.ts": "export const x = 1;\n", "test/main.test.ts": "export {};\n" });
    const passRes = await runG2TypecheckAndTests(
      baseCtx(root, makeG2PassingHost(root), {
        env: { PATH: "/usr/bin", SUPERMAN_DENO_BIN: "/bin/deno" },
        sourceFiles: ["src/main.ts"],
        testFiles: ["test/main.test.ts"],
      }),
    );
    expect(passRes.status).toBe("pass");
  });

  test("runG2TypecheckAndTests refuses TSRS_FAST in the environment", async () => {
    const root = makeRepo({ "src/main.ts": "export const x = 1;\n", "test/main.test.ts": "export {};\n" });
    const fastRes = await runG2TypecheckAndTests(
      baseCtx(root, makeG2PassingHost(root), {
        env: { PATH: "/usr/bin", TSRS_FAST: "1" },
        sourceFiles: ["src/main.ts"],
        testFiles: ["test/main.test.ts"],
      }),
    );
    expect(fastRes.status).toBe("fail");
    expect(fastRes.reason).toContain("TSRS_FAST");
  });

  test("runG2TypecheckAndTests fails closed when there are source files but no test files", async () => {
    const root = makeRepo({ "src/main.ts": "export const x = 1;\n", "test/main.test.ts": "export {};\n" });
    const zeroTests = await runG2TypecheckAndTests(
      baseCtx(root, makeG2PassingHost(root), {
        env: { PATH: "/usr/bin", SUPERMAN_DENO_BIN: "/bin/deno" },
        sourceFiles: ["src/main.ts"],
        testFiles: [],
      }),
    );
    expect(zeroTests.status).toBe("fail");
    expect(zeroTests.reason).toContain("without tests");
  });

  test("runG3Knip passes a clean report and fails closed on a non-JSON one, runG7Skills and runG12Wiki return their declared status, and runG12Wiki refuses an undeclared one", async () => {
    const root = makeRepo({
      "knip.json": VALID_KNIP,
      "superman.config.json": consumerConfigText(false),
      "src/main.ts": "export const x = 1;\n",
    });
    const knipOkHost = responderHost(
      [
        [({ args }) => args.includes("knip") && args.includes("--version"), { stdout: "6.43.0\n" }],
        [
          ({ args }) => args.includes("knip") && args.includes("--reporter"),
          { status: 0, stdout: JSON.stringify({ issues: [] }) },
        ],
      ],
      root,
    ).host;
    const g3Ok = await runG3Knip(baseCtx(root, knipOkHost, { sourceFiles: ["src/main.ts"] }));
    expect(g3Ok.status).toBe("pass");
    expect(g3Ok.toolVersion).toBe("6.43.0");

    const knipBadHost = responderHost(
      [
        [({ args }) => args.includes("knip") && args.includes("--version"), { stdout: "6.43.0\n" }],
        [({ args }) => args.includes("knip") && args.includes("--reporter"), { status: 0, stdout: "not-json" }],
      ],
      root,
    ).host;
    const g3Malformed = await runG3Knip(baseCtx(root, knipBadHost, { sourceFiles: ["src/main.ts"] }));
    expect(g3Malformed.status).toBe("fail");
    expect(g3Malformed.kind).toBe("incomplete-report");

    const g7Na = await runG7Skills(baseCtx(root, knipOkHost));
    expect(g7Na).toMatchObject({ gate: "G7", status: "n/a" });

    const g12Unarmed = runG12Wiki(baseCtx(root, knipOkHost));
    expect(g12Unarmed).toMatchObject({ gate: "G12", status: "unarmed" });

    const g12Undeclared = runG12Wiki(baseCtx(root, knipOkHost, { gateDeclarations: [] }));
    expect(g12Undeclared.status).toBe("fail");
    expect(g12Undeclared.reason).toContain("undeclared");
  });
});

describe("directGates exhaustive branch and error-path coverage", () => {
  test("runG1Archgate reports missing-tool on ENOENT even when scanRoot is missing", async () => {
    const missingDir = join(tmpdir(), "superman-nonexistent-scanroot-9999");
    const root = makeRepo({});
    const missingToolHost = responderHost([[() => true, { throwNotFound: true }]], root).host;
    const missingRes = await runG1Archgate(baseCtx(root, missingToolHost, { scanRoot: missingDir }));
    expect(missingRes).toMatchObject({ status: "fail", kind: "missing-tool" });
  });

  test("runG1Archgate reports failed-command on non-zero archgate --version", async () => {
    const root = makeRepo({});
    const verFailHost = responderHost([[() => true, { status: 2 }]], root).host;
    expect((await runG1Archgate(baseCtx(root, verFailHost))).kind).toBe("failed-command");
  });

  test("runG1Archgate uses ARCHGATE_BIN without a pin and reports check spawn errors", async () => {
    const root = makeRepo({});
    const spawnErrHost = responderHost(
      [
        [
          ({ program, args }) => program === "/bin/archgate" && args.includes("--version"),
          { stdout: "\x1b[32m0.61.0\x1b[0m\n" },
        ],
        [({ program, args }) => program === "/bin/archgate" && args.includes("check"), { throwNotFound: true }],
      ],
      root,
    ).host;
    const spawnErrRes = await runG1Archgate(
      baseCtx(root, spawnErrHost, { env: { PATH: "/usr/bin", ARCHGATE_BIN: "/bin/archgate" }, tools: {} }),
    );
    expect(spawnErrRes).toMatchObject({ status: "fail", kind: "failed-command", toolVersion: "0.61.0" });
  });

  test("runG1Archgate fails as incomplete-report on malformed JSON inside braces", async () => {
    const root = makeRepo({});
    const badJsonHost = responderHost(
      [
        [({ args }) => args.includes("--version"), { stdout: "0.61.0\n" }],
        [({ args }) => args.includes("check"), { status: 0, stdout: "{bad json}" }],
      ],
      root,
    ).host;
    expect((await runG1Archgate(baseCtx(root, badJsonHost))).kind).toBe("incomplete-report");
  });

  test("runG1Archgate fails as failed-command on non-zero exit even when JSON reports pass", async () => {
    const root = makeRepo({});
    const exitOneHost = responderHost(
      [
        [({ args }) => args.includes("--version"), { stdout: "0.61.0\n" }],
        [
          ({ args }) => args.includes("check"),
          { status: 1, stdout: JSON.stringify({ pass: true, totalViolations: 0 }) },
        ],
      ],
      root,
    ).host;
    expect((await runG1Archgate(baseCtx(root, exitOneHost))).kind).toBe("failed-command");
  });

  test("runG1Archgate fails as incomplete-report on non-array or invalid unarmed entries", async () => {
    const root = makeRepo({});
    for (const unarmed of ["bad", [{}], [42]]) {
      const h = responderHost(
        [
          [({ args }) => args.includes("--version"), { stdout: "0.61.0\n" }],
          [
            ({ args }) => args.includes("check"),
            { status: 0, stdout: JSON.stringify({ pass: true, totalViolations: 0, unarmed }) },
          ],
        ],
        root,
      ).host;
      expect((await runG1Archgate(baseCtx(root, h))).kind).toBe("incomplete-report");
    }
  });

  test("runG1Archgate accepts declared object unarmed entries with rule or ruleId fields", async () => {
    const root = makeRepo({});
    const objUnarmedHost = responderHost(
      [
        [({ args }) => args.includes("--version"), { stdout: "0.61.0\n" }],
        [
          ({ args }) => args.includes("check"),
          {
            status: 0,
            stdout: JSON.stringify({
              pass: true,
              totalViolations: 0,
              unarmed: [{ rule: "SUP-009" }, { ruleId: "SUP-010" }],
            }),
          },
        ],
      ],
      root,
    ).host;
    const objUnarmedRes = await runG1Archgate(
      baseCtx(root, objUnarmedHost, {
        ruleDeclarations: [
          { rule: "SUP-009", stage: "pre-pr", leg: "darwin-arm64", reason: "pending 9" },
          { rule: "SUP-010", stage: "pre-pr", leg: "darwin-arm64", reason: "pending 10" },
        ],
      }),
    );
    expect(objUnarmedRes).toMatchObject({
      status: "pass",
      evidence: {
        unarmed: [
          { rule: "SUP-009", reason: "pending 9" },
          { rule: "SUP-010", reason: "pending 10" },
        ],
      },
    });
  });

  test("runG10Biome fails as policy-refusal on missing or malformed biome.json", async () => {
    const dummy = responderHost([], tmpdir()).host;
    expect((await runG10Biome(baseCtx(makeRepo({}), dummy))).kind).toBe("policy-refusal");
    expect((await runG10Biome(baseCtx(makeRepo({ "biome.json": "{" }), dummy))).kind).toBe("policy-refusal");
  });

  test("runG10Biome refuses biome.json configs violating suspicious or complexity rules", async () => {
    const dummy = responderHost([], tmpdir()).host;
    const badConfigs = [
      { linter: { rules: {} } },
      { linter: { rules: { suspicious: { noExplicitAny: "warn", noTsIgnore: "error", noImportCycles: "error" } } } },
      { linter: { rules: { suspicious: { noExplicitAny: "error", noTsIgnore: "error", noImportCycles: "error" } } } },
      {
        linter: {
          rules: {
            suspicious: { noExplicitAny: "error", noTsIgnore: "error", noImportCycles: "error" },
            complexity: {},
          },
        },
      },
      {
        linter: {
          rules: {
            suspicious: { noExplicitAny: "error", noTsIgnore: "error", noImportCycles: "error" },
            complexity: {
              noExcessiveCognitiveComplexity: { level: "info", options: { maxAllowedComplexity: 20 } },
              noExcessiveLinesPerFunction: {
                level: "info",
                options: { maxLines: 50, skipBlankLines: false, skipIifes: false },
              },
              useMaxParams: { level: "info", options: { max: 4 } },
            },
          },
        },
      },
      {
        linter: {
          rules: {
            suspicious: { noExplicitAny: "error", noTsIgnore: "error", noImportCycles: "error" },
            complexity: {
              noExcessiveCognitiveComplexity: { level: "info", options: { maxAllowedComplexity: 15 } },
              noExcessiveLinesPerFunction: {
                level: "info",
                options: { maxLines: 50, skipBlankLines: true, skipIifes: false },
              },
              useMaxParams: { level: "info", options: { max: 4 } },
            },
          },
        },
      },
    ];
    for (const cfg of badConfigs) {
      const r = makeRepo({ "biome.json": JSON.stringify(cfg) });
      expect((await runG10Biome(baseCtx(r, dummy))).kind).toBe("policy-refusal");
    }
  });

  test("runG10Biome fails as missing-tool without Biome and as failed-command on a non-zero biome --version", async () => {
    const root = makeRepo({ "biome.json": VALID_BIOME });
    expect(
      (await runG10Biome(baseCtx(root, responderHost([[() => true, { throwNotFound: true }]], root).host))).kind,
    ).toBe("missing-tool");
    expect((await runG10Biome(baseCtx(root, responderHost([[() => true, { status: 2 }]], root).host))).kind).toBe(
      "failed-command",
    );
  });

  test("runG10Biome fails on ci spawn errors, non-JSON output, and non-zero exits with zero error diagnostics", async () => {
    const root = makeRepo({ "biome.json": VALID_BIOME });
    const ciErrHost = responderHost(
      [
        [({ args }) => args.includes("--version"), { stdout: "2.6.4\n" }],
        [({ args }) => args.includes("ci"), { throwNotFound: true }],
      ],
      root,
    ).host;
    expect((await runG10Biome(baseCtx(root, ciErrHost, { tools: {} }))).kind).toBe("failed-command");

    const badReportHost = responderHost(
      [
        [({ args }) => args.includes("--version"), { stdout: "2.6.4\n" }],
        [({ args }) => args.includes("ci"), { status: 0, stdout: "no-json" }],
      ],
      root,
    ).host;
    expect((await runG10Biome(baseCtx(root, badReportHost))).kind).toBe("incomplete-report");

    const nonzeroCleanHost = responderHost(
      [
        [({ args }) => args.includes("--version"), { stdout: "2.6.4\n" }],
        [({ args }) => args.includes("ci"), { status: 1, stdout: JSON.stringify({ diagnostics: [] }) }],
      ],
      root,
    ).host;
    expect((await runG10Biome(baseCtx(root, nonzeroCleanHost))).kind).toBe("failed-command");
  });

  test("runG10Biome extracts advisory paths, lines, spans, descriptions, and markup arrays while skipping non-advisories", async () => {
    const root = makeRepo({ "biome.json": VALID_BIOME });
    const richHost = responderHost(
      [
        [({ args }) => args.includes("--version"), { stdout: "2.6.4\n" }],
        [
          ({ args }) => args.includes("ci"),
          {
            status: 0,
            stdout: JSON.stringify({
              diagnostics: [
                { severity: "information", message: "skip me" },
                {
                  category: "lint/complexity/noExcessiveCognitiveComplexity",
                  severity: "information",
                  description: "from desc",
                  location: { path: { file: "scripts/tool.ts" }, line: 12 },
                },
                {
                  category: "lint/complexity/noExcessiveLinesPerFunction",
                  severity: "information",
                  message: [{ content: "hi " }, { content: "world" }, { other: 1 }],
                  location: { path: "pkg/test/helper.ts", start: { line: 9 } },
                },
                {
                  category: "lint/complexity/useMaxParams",
                  severity: "information",
                  location: { path: "src/x.ts", span: [4, 6], sourceCode: "a\nb\ncde" },
                },
              ],
            }),
          },
        ],
      ],
      root,
    ).host;
    const richRes = await runG10Biome(baseCtx(root, richHost));
    expect(richRes.status).toBe("pass");
    expect(richRes.advisories).toEqual({
      blocking: false,
      total: 3,
      byCohort: {
        "product-runtime": { useMaxParams: 1 },
        "bootstrap-rules": {},
        "tests-fixtures": { noExcessiveLinesPerFunction: 1 },
        other: { noExcessiveCognitiveComplexity: 1 },
      },
      findings: [
        {
          file: "scripts/tool.ts",
          line: 12,
          rule: "noExcessiveCognitiveComplexity",
          cohort: "other",
          message: "from desc",
        },
        {
          file: "pkg/test/helper.ts",
          line: 9,
          rule: "noExcessiveLinesPerFunction",
          cohort: "tests-fixtures",
          message: "hi world",
        },
        { file: "src/x.ts", line: 3, rule: "useMaxParams", cohort: "product-runtime", message: "" },
      ],
    });
  });

  test("runG11Trivy fails on missing lockfile, version command errors, and pin mismatches", async () => {
    const noLock = makeRepo({});
    expect((await runG11Trivy(baseCtx(noLock, responderHost([], noLock).host))).kind).toBe("policy-refusal");

    const root = makeRepo({ "pnpm-lock.yaml": "lockfileVersion: '9.0'\n" });
    expect((await runG11Trivy(baseCtx(root, responderHost([[() => true, { status: 2 }]], root).host))).kind).toBe(
      "failed-command",
    );
    expect(
      (await runG11Trivy(baseCtx(root, responderHost([[() => true, { stdout: "Version: 0.99.0\n" }]], root).host)))
        .kind,
    ).toBe("policy-refusal");
  });

  test("runG11Trivy strips TRIVY_SKIP_DIRS, preserves TRIVY_CACHE_DIR, honors TRIVY_BIN, and reports fs spawn errors", async () => {
    const root = makeRepo({ "pnpm-lock.yaml": "lockfileVersion: '9.0'\n" });
    const envCheck = responderHost(
      [
        [
          ({ program, args }) => program === "/bin/trivy" && args.includes("--version"),
          { stdout: "Version: 0.76.1\n" },
        ],
        [({ program, args }) => program === "/bin/trivy" && args.includes("fs"), { throwNotFound: true }],
      ],
      root,
    );
    const fsErr = await runG11Trivy(
      baseCtx(root, envCheck.host, {
        env: { PATH: "/usr/bin", TRIVY_BIN: "/bin/trivy", TRIVY_SKIP_DIRS: "src", TRIVY_CACHE_DIR: "/cache" },
      }),
    );
    expect(fsErr.kind).toBe("failed-command");
    expect(envCheck.calls[0].env?.TRIVY_CACHE_DIR).toBe("/cache");
    expect(envCheck.calls[0].env?.TRIVY_SKIP_DIRS).toBeUndefined();
  });

  test("runG11Trivy rejects non-JSON output, missing CreatedAt, non-object Results entries, unknown severity, and non-zero exit on empty Results", async () => {
    const root = makeRepo({ "pnpm-lock.yaml": "lockfileVersion: '9.0'\n" });
    const cases: Array<[number, string, string]> = [
      [0, "not-json", "incomplete-report"],
      [0, JSON.stringify({ Results: [] }), "incomplete-report"],
      [0, JSON.stringify({ CreatedAt: "2026-12-07T12:00:00.000Z", Results: ["bad"] }), "incomplete-report"],
      [0, JSON.stringify({ CreatedAt: "2026-12-07T12:00:00.000Z", Results: [{ Secrets: [{}] }] }), "failed-command"],
      [1, JSON.stringify({ CreatedAt: "2026-12-07T12:00:00.000Z", Results: [] }), "failed-command"],
    ];
    for (const [status, stdout, expectedKind] of cases) {
      const h = responderHost(
        [
          [({ args }) => args.includes("--version"), { stdout: "Version: 0.76.1\n" }],
          [({ args }) => args.includes("fs"), { status, stdout }],
        ],
        root,
      ).host;
      expect((await runG11Trivy(baseCtx(root, h))).kind).toBe(expectedKind);
    }
  });

  test("runG2TypecheckAndTests fails on tsrs ENOENT and non-zero exits", async () => {
    const root = makeRepo({ "src/main.ts": "export const x = 1;\n", "test/main.test.ts": "export {};\n" });
    expect(
      (
        await runG2TypecheckAndTests(
          baseCtx(root, responderHost([[() => true, { throwNotFound: true }]], root).host, {
            sourceFiles: ["src/main.ts"],
            testFiles: ["test/main.test.ts"],
          }),
        )
      ).kind,
    ).toBe("missing-tool");
    expect(
      (
        await runG2TypecheckAndTests(
          baseCtx(root, responderHost([[() => true, { status: 1, stderr: "type err" }]], root).host, {
            sourceFiles: ["src/main.ts"],
            testFiles: ["test/main.test.ts"],
          }),
        )
      ).kind,
    ).toBe("failed-command");
  });

  test("runG2TypecheckAndTests fails on deno ENOENT, --version errors, prerelease pin mismatch, and deno check failures", async () => {
    const root = makeRepo({ "src/main.ts": "export const x = 1;\n", "test/main.test.ts": "export {};\n" });
    for (const [verReply, checkReply, expectedKind] of [
      [{ throwNotFound: true }, { status: 0 }, "missing-tool"],
      [{ status: 1 }, { status: 0 }, "failed-command"],
      [{ stdout: "deno 2.9.8-rc.1\n" }, { status: 0 }, "policy-refusal"],
      [{ stdout: "deno 2.9.8\n" }, { status: 1, stderr: "deno err" }, "failed-command"],
    ] as const) {
      const h = responderHost(
        [
          [({ args }) => args.includes("tsrs"), { status: 0 }],
          [({ program, args }) => program.includes("deno") && args.includes("--version"), verReply],
          [({ program, args }) => program.includes("deno") && args.includes("check"), checkReply],
        ],
        root,
      ).host;
      expect(
        (
          await runG2TypecheckAndTests(
            baseCtx(root, h, {
              env: { PATH: "/usr/bin", SUPERMAN_DENO_BIN: "/bin/deno" },
              sourceFiles: ["src/main.ts"],
              testFiles: ["test/main.test.ts"],
            }),
          )
        ).kind,
      ).toBe(expectedKind);
    }
  });

  test("runG2TypecheckAndTests returns declared n/a or policy-refusal when zero tests and zero sources exist", async () => {
    const root = makeRepo({ "src/main.ts": "export const x = 1;\n", "test/main.test.ts": "export {};\n" });
    const tsrsOkHost = responderHost([[({ args }) => args.includes("tsrs"), { status: 0 }]], root).host;
    const declaredNa = await runG2TypecheckAndTests(
      baseCtx(root, tsrsOkHost, { tools: { tsrs: "0.20.1" }, sourceFiles: [], testFiles: [] }),
    );
    expect(declaredNa).toMatchObject({ gate: "G2", status: "n/a" });
    const undeclaredNa = await runG2TypecheckAndTests(
      baseCtx(root, tsrsOkHost, { tools: { tsrs: "0.20.1" }, gateDeclarations: [], sourceFiles: [], testFiles: [] }),
    );
    expect(undeclaredNa).toMatchObject({ status: "fail", kind: "policy-refusal" });
  });

  test("runG2TypecheckAndTests fails on Vitest ENOENT, a non-zero exit, and an empty JSON report, and passes a custom non-Vitest runner without adding --reporter=json", async () => {
    const root = makeRepo({ "src/main.ts": "export const x = 1;\n", "test/main.test.ts": "export {};\n" });
    const vitestMissing = responderHost(
      [
        [({ args }) => args.includes("tsrs"), { status: 0 }],
        [({ args }) => args.includes("vitest"), { throwNotFound: true }],
      ],
      root,
    ).host;
    expect(
      (
        await runG2TypecheckAndTests(
          baseCtx(root, vitestMissing, { tools: {}, sourceFiles: [], testFiles: ["test/a.test.ts"] }),
        )
      ).kind,
    ).toBe("missing-tool");

    const vitestFail = responderHost(
      [
        [({ args }) => args.includes("tsrs"), { status: 0 }],
        [({ args }) => args.includes("vitest"), { status: 1, stderr: "boom" }],
      ],
      root,
    ).host;
    expect(
      (
        await runG2TypecheckAndTests(
          baseCtx(root, vitestFail, { tools: {}, sourceFiles: [], testFiles: ["test/a.test.ts"] }),
        )
      ).kind,
    ).toBe("failed-command");

    const emptyJsonObj = responderHost(
      [
        [({ args }) => args.includes("tsrs"), { status: 0 }],
        [({ args }) => args.includes("vitest"), { status: 0, stdout: "{}" }],
      ],
      root,
    ).host;
    expect(
      (
        await runG2TypecheckAndTests(
          baseCtx(root, emptyJsonObj, { tools: {}, sourceFiles: [], testFiles: ["test/a.test.ts"] }),
        )
      ).kind,
    ).toBe("policy-refusal");

    const customRunner = responderHost(
      [
        [({ args }) => args.includes("tsrs"), { status: 0 }],
        [({ program }) => program === "node", { status: 0, stdout: "ok" }],
      ],
      root,
    );
    const customRes = await runG2TypecheckAndTests(
      baseCtx(root, customRunner.host, {
        tools: {},
        sourceFiles: [],
        testFiles: ["test/a.test.ts"],
        testArgv: ["node", "--test"],
      }),
    );
    expect(customRes.status).toBe("pass");
    expect(customRunner.calls[1].args).not.toContain("--reporter=json");
  });

  test("runG3Knip rejects a missing, malformed, or entry-less knip.json, an entry that matches no source file, and knip --version errors", async () => {
    const dummy = responderHost([], tmpdir()).host;
    expect((await runG3Knip(baseCtx(makeRepo({}), dummy))).kind).toBe("policy-refusal");
    expect((await runG3Knip(baseCtx(makeRepo({ "knip.json": "{" }), dummy))).kind).toBe("policy-refusal");
    expect((await runG3Knip(baseCtx(makeRepo({ "knip.json": JSON.stringify({ entry: [] }) }), dummy))).kind).toBe(
      "incomplete-report",
    );
    const nomatchRoot = makeRepo({ "knip.json": VALID_KNIP });
    expect((await runG3Knip(baseCtx(nomatchRoot, dummy, { sourceFiles: ["src/other.ts"] }))).kind).toBe(
      "incomplete-report",
    );

    const root = makeRepo({ "knip.json": VALID_KNIP, "src/main.ts": "export const x = 1;\n" });
    expect(
      (await runG3Knip(baseCtx(root, responderHost([[() => true, { throwNotFound: true }]], root).host))).kind,
    ).toBe("missing-tool");
    expect((await runG3Knip(baseCtx(root, responderHost([[() => true, { status: 2 }]], root).host))).kind).toBe(
      "failed-command",
    );
  });

  test("runG3Knip reports spawn errors on unpinned knip runs", async () => {
    const root = makeRepo({ "knip.json": VALID_KNIP, "src/main.ts": "export const x = 1;\n" });
    const spawnErr = responderHost(
      [
        [({ args }) => args.includes("--version"), { stdout: "6.43.0\n" }],
        [({ args }) => args.includes("--reporter"), { throwNotFound: true }],
      ],
      root,
    ).host;
    expect((await runG3Knip(baseCtx(root, spawnErr, { tools: {} }))).kind).toBe("failed-command");
  });

  test("runG3Knip classifies invalid report.files, missing issues, issue.files/exports, clean passes, and non-zero exits", async () => {
    const root = makeRepo({ "knip.json": VALID_KNIP, "src/main.ts": "export const x = 1;\n" });
    for (const [status, stdout, expectedStatus, expectedKind] of [
      [0, JSON.stringify({ files: "bad", issues: [] }), "fail", "incomplete-report"],
      [0, JSON.stringify({ files: [] }), "fail", "incomplete-report"],
      [0, JSON.stringify({ files: [], issues: [] }), "pass", undefined],
      [0, JSON.stringify({ issues: [{ files: ["a.ts"], exports: [{ name: "foo" }] }] }), "fail", "failed-command"],
      [0, JSON.stringify({ issues: [{ file: "src/a.ts", exports: [{ name: "foo" }] }] }), "fail", "failed-command"],
      [1, JSON.stringify({ issues: [] }), "fail", "failed-command"],
    ] as const) {
      const h = responderHost(
        [
          [({ args }) => args.includes("--version"), { stdout: "6.43.0\n" }],
          [({ args }) => args.includes("--reporter"), { status, stdout }],
        ],
        root,
      ).host;
      const res = await runG3Knip(baseCtx(root, h, { sourceFiles: ["src/main.ts"] }));
      expect(res.status).toBe(expectedStatus);
      if (expectedKind) expect(res.kind).toBe(expectedKind);
    }
  });

  test("runG7Skills refuses a pending config/lock pair before arming or taking a declared n/a", async () => {
    const dummy = responderHost([], tmpdir()).host;
    const reason = `superman.config.json: ${configPairPendingMessage("superman.lock.json.tmp")}`;
    for (const [label, withSkills] of [
      ["skills configured", true],
      ["stub lock without skills", false],
    ] as const) {
      const root = makeRepo({
        "knip.json": VALID_KNIP,
        "superman.config.json": consumerConfigText(withSkills),
        "superman.lock.json": "{}",
        "superman.lock.json.tmp": "{}",
        "src/main.ts": "export const x = 1;\n",
      });
      expect(await runG7Skills(baseCtx(root, dummy)), label).toEqual({
        gate: "G7",
        status: "fail",
        kind: "policy-refusal",
        reason,
      });
    }
  });

  test("runG7Skills arms on skills-config presence: a stub lock without skills is declared n/a, config errors fail closed, and a mismatched or valid skills lock behaves fail/pass", async () => {
    const dummy = responderHost([], tmpdir()).host;
    const noSkillsRoot = makeRepo({
      "knip.json": VALID_KNIP,
      "superman.config.json": consumerConfigText(false),
      "superman.lock.json": "{}",
      "skills/product-skill/SKILL.md": "# Product skill\n",
      "src/main.ts": "export const x = 1;\n",
    });
    expect(await runG7Skills(baseCtx(noSkillsRoot, dummy))).toEqual({
      gate: "G7",
      status: "n/a",
      reason: "skills catalog not activated",
    });
    expect(await runG7Skills(baseCtx(noSkillsRoot, dummy, { gateDeclarations: [] }))).toEqual({
      gate: "G7",
      status: "fail",
      kind: "policy-refusal",
      reason: "G7: undeclared n/a for pre-pr/darwin-arm64",
    });

    const missingConfigRoot = makeRepo({ "superman.lock.json": "{}" });
    expect(await runG7Skills(baseCtx(missingConfigRoot, dummy))).toMatchObject({
      gate: "G7",
      status: "fail",
      kind: "policy-refusal",
    });
    const invalidConfigRoot = makeRepo({ "superman.config.json": "{ not json", "superman.lock.json": "{}" });
    const invalidConfig = await runG7Skills(baseCtx(invalidConfigRoot, dummy));
    expect(invalidConfig).toMatchObject({ gate: "G7", status: "fail", kind: "policy-refusal" });
    expect(invalidConfig.reason).toContain("superman.config.json");
    expect(invalidConfig.reason?.endsWith("\n")).toBe(false);

    const noLockRoot = makeRepo({ "superman.config.json": consumerConfigText(true) });
    const missingLockG7 = await runG7Skills(baseCtx(noLockRoot, dummy));
    expect(missingLockG7).toMatchObject({ gate: "G7", status: "fail", kind: "policy-refusal" });
    expect(missingLockG7.reason).toContain("superman.lock.json not found");

    const badLockRoot = makeRepo({
      "superman.config.json": consumerConfigText(true),
      "superman.lock.json": "{}",
    });
    const badG7 = await runG7Skills(baseCtx(badLockRoot, dummy));
    expect(badG7).toMatchObject({ status: "fail", kind: "policy-refusal" });

    const goodLockRoot = makeConsumerSkillsRepo("a".repeat(40));
    const okG7 = await runG7Skills(baseCtx(goodLockRoot, dummy));
    expect(okG7).toEqual({ gate: "G7", status: "pass" });
  });
});

describe("directGates boundary and error-path assertions", () => {
  test("runG1Archgate and runG11Trivy refuse nested trivy.yml files under SUP-007", async () => {
    const dummy = responderHost([], tmpdir()).host;
    const ymlRoot = makeRepo({ "pnpm-lock.yaml": "lockfileVersion: '9.0'\n", "sub/trivy.yml": "severity: LOW\n" });
    const g1Yml = await runG1Archgate(baseCtx(ymlRoot, dummy));
    expect(g1Yml).toEqual({
      gate: "G1",
      status: "fail",
      kind: "policy-refusal",
      reason: "G1 (SUP-007): Trivy ignore/config files are forbidden: sub/trivy.yml",
    });
    const g11Yml = await runG11Trivy(baseCtx(ymlRoot, dummy));
    expect(g11Yml).toEqual({
      gate: "G11",
      status: "fail",
      kind: "policy-refusal",
      reason: "G11 (SUP-007): Trivy ignore/config files are forbidden: sub/trivy.yml",
    });
  });

  test("runG1Archgate reports multiple forbidden Trivy files in sorted path order", async () => {
    const dummy = responderHost([], tmpdir()).host;
    const sortedRoot = makeRepo({
      "a/trivy.yaml": "x\n",
      "a-b/trivy.yaml": "x\n",
      "b/trivy.yaml": "x\n",
      "b-a/trivy.yaml": "x\n",
      "c/trivy.yaml": "x\n",
      "c-a/trivy.yaml": "x\n",
    });
    const sortedRes = await runG1Archgate(baseCtx(sortedRoot, dummy));
    expect(sortedRes.reason).toBe(
      "G1 (SUP-007): Trivy ignore/config files are forbidden: a-b/trivy.yaml, a/trivy.yaml, b-a/trivy.yaml, b/trivy.yaml, c-a/trivy.yaml, c/trivy.yaml",
    );
  });

  test("runG1Archgate ignores non-anchored lookalike filenames, parses banner-wrapped JSON, and omits evidence on clean pass", async () => {
    const allowedRoot = makeRepo({ "notes-trivy.json": "{}\n", "sample.trivyignore": "ok\n" });
    const bannerHost = responderHost(
      [
        [({ args }) => args.includes("--version"), { stdout: "0.61.0\n" }],
        [
          ({ args }) => args.includes("check"),
          { status: 0, stdout: 'archgate: checking...\n{"pass":true,"totalViolations":0}\ndone\n' },
        ],
      ],
      allowedRoot,
    ).host;
    const cleanPass = await runG1Archgate(baseCtx(allowedRoot, bannerHost));
    expect(cleanPass).toEqual({ gate: "G1", status: "pass", toolVersion: "0.61.0" });
  });

  test("runG1Archgate trims trailing newlines in version pin mismatch diagnostics", async () => {
    const allowedRoot = makeRepo({ "notes-trivy.json": "{}\n", "sample.trivyignore": "ok\n" });
    const badPinHost = responderHost(
      [[({ args }) => args.includes("--version"), { stdout: "10.61.0\n" }]],
      allowedRoot,
    ).host;
    const badPin = await runG1Archgate(baseCtx(allowedRoot, badPinHost));
    expect(badPin).toEqual({
      gate: "G1",
      status: "fail",
      kind: "policy-refusal",
      reason: "G1: archgate pin mismatch: expected 0.61.0, actual 10.61.0",
    });
  });

  test("runG1Archgate fails closed as incomplete-report on malformed JSON shapes and brace edge cases", async () => {
    const allowedRoot = makeRepo({ "notes-trivy.json": "{}\n", "sample.trivyignore": "ok\n" });
    for (const stdout of [
      "hello}",
      "{hello",
      "}hello{",
      "[1, 2]",
      JSON.stringify({ pass: "true", totalViolations: 0 }),
      JSON.stringify({ pass: true, totalViolations: "0" }),
      JSON.stringify({ pass: true, totalViolations: -1 }),
    ]) {
      const h = responderHost(
        [
          [({ args }) => args.includes("--version"), { stdout: "0.61.0\n" }],
          [({ args }) => args.includes("check"), { status: 0, stdout }],
        ],
        allowedRoot,
      ).host;
      const res = await runG1Archgate(baseCtx(allowedRoot, h));
      expect(res).toEqual({
        gate: "G1",
        status: "fail",
        kind: "incomplete-report",
        reason: "G1: archgate produced no valid JSON report",
        toolVersion: "0.61.0",
      });
    }
  });

  test("runG1Archgate fails as failed-command when pass is false with zero totalViolations on exit 0", async () => {
    const allowedRoot = makeRepo({ "notes-trivy.json": "{}\n", "sample.trivyignore": "ok\n" });
    const passFalseHost = responderHost(
      [
        [({ args }) => args.includes("--version"), { stdout: "0.61.0\n" }],
        [
          ({ args }) => args.includes("check"),
          { status: 0, stdout: JSON.stringify({ pass: false, totalViolations: 0 }) },
        ],
      ],
      allowedRoot,
    ).host;
    const passFalseRes = await runG1Archgate(baseCtx(allowedRoot, passFalseHost));
    expect(passFalseRes).toEqual({
      gate: "G1",
      status: "fail",
      kind: "failed-command",
      reason: "G1: archgate check --strict reported pass=false, totalViolations=0",
      toolVersion: "0.61.0",
    });
  });

  const validBiomeComplexity = {
    noExcessiveCognitiveComplexity: { level: "info", options: { maxAllowedComplexity: 15 } },
    noExcessiveLinesPerFunction: {
      level: "info",
      options: { maxLines: 50, skipBlankLines: false, skipIifes: false },
    },
    useMaxParams: { level: "info", options: { max: 4 } },
  };
  const validBiomeSuspicious = { noExplicitAny: "error", noTsIgnore: "error", noImportCycles: "error" };

  test("runG10Biome emits distinct reasons for missing vs malformed biome.json", async () => {
    const dummy = responderHost([], tmpdir()).host;
    expect(await runG10Biome(baseCtx(makeRepo({}), dummy))).toEqual({
      gate: "G10",
      status: "fail",
      kind: "policy-refusal",
      reason: "G10: missing biome.json",
    });
    expect(await runG10Biome(baseCtx(makeRepo({ "biome.json": "{" }), dummy))).toEqual({
      gate: "G10",
      status: "fail",
      kind: "policy-refusal",
      reason: "G10: malformed biome.json",
    });
  });

  test("runG10Biome fails safely on non-object roots, missing linter, and missing linter.rules", async () => {
    const dummy = responderHost([], tmpdir()).host;
    for (const raw of ["[]", "{}", JSON.stringify({ linter: {} })]) {
      expect(await runG10Biome(baseCtx(makeRepo({ "biome.json": raw }), dummy))).toEqual({
        gate: "G10",
        status: "fail",
        kind: "policy-refusal",
        reason: "G10: biome.json missing linter.rules",
      });
    }
  });

  test("runG10Biome enforces suspicious rules even when complexity rules are valid", async () => {
    const dummy = responderHost([], tmpdir()).host;
    for (const rule of ["noExplicitAny", "noTsIgnore", "noImportCycles"] as const) {
      const cfg = {
        linter: {
          rules: { suspicious: { ...validBiomeSuspicious, [rule]: "warn" }, complexity: validBiomeComplexity },
        },
      };
      expect(await runG10Biome(baseCtx(makeRepo({ "biome.json": JSON.stringify(cfg) }), dummy))).toEqual({
        gate: "G10",
        status: "fail",
        kind: "policy-refusal",
        reason: `G10: Biome correctness rule suspicious.${rule} must be "error"`,
      });
    }
  });

  test("runG10Biome refuses missing complexity options and skipIifes true", async () => {
    const dummy = responderHost([], tmpdir()).host;
    const noOptsCfg = {
      linter: {
        rules: {
          suspicious: validBiomeSuspicious,
          complexity: { ...validBiomeComplexity, noExcessiveCognitiveComplexity: { level: "info" } },
        },
      },
    };
    expect(await runG10Biome(baseCtx(makeRepo({ "biome.json": JSON.stringify(noOptsCfg) }), dummy))).toEqual({
      gate: "G10",
      status: "fail",
      kind: "policy-refusal",
      reason: "G10: advisory noExcessiveCognitiveComplexity.maxAllowedComplexity must stay 15",
    });

    const skipIifesCfg = {
      linter: {
        rules: {
          suspicious: validBiomeSuspicious,
          complexity: {
            ...validBiomeComplexity,
            noExcessiveLinesPerFunction: {
              level: "info",
              options: { maxLines: 50, skipBlankLines: false, skipIifes: true },
            },
          },
        },
      },
    };
    expect(await runG10Biome(baseCtx(makeRepo({ "biome.json": JSON.stringify(skipIifesCfg) }), dummy))).toEqual({
      gate: "G10",
      status: "fail",
      kind: "policy-refusal",
      reason: "G10: advisory noExcessiveLinesPerFunction must keep skipBlankLines=false and skipIifes=false",
    });
  });

  test("runG10Biome trims pin mismatch stdout and strips ANSI escapes from unpinned versions", async () => {
    const root = makeRepo({ "biome.json": VALID_BIOME });
    const mismatchHost = responderHost(
      [[({ args }) => args.includes("--version"), { stdout: "Version: 12.6.4\n" }]],
      root,
    ).host;
    expect(await runG10Biome(baseCtx(root, mismatchHost))).toEqual({
      gate: "G10",
      status: "fail",
      kind: "policy-refusal",
      reason: "G10: biome pin mismatch: expected 2.6.4, actual Version: 12.6.4",
    });

    const unpinnedHost = responderHost(
      [
        [({ args }) => args.includes("--version"), { stdout: "\x1b[32m2.6.4\x1b[0m\n" }],
        [({ args }) => args.includes("ci"), { status: 0, stdout: JSON.stringify({ diagnostics: [] }) }],
      ],
      root,
    ).host;
    const unpinnedRes = await runG10Biome(baseCtx(root, unpinnedHost, { tools: {} }));
    expect(unpinnedRes).toMatchObject({ gate: "G10", status: "pass", toolVersion: "2.6.4" });
  });

  test("runG10Biome fails as incomplete-report when diagnostics array is missing", async () => {
    const root = makeRepo({ "biome.json": VALID_BIOME });
    const missingDiagHost = responderHost(
      [
        [({ args }) => args.includes("--version"), { stdout: "2.6.4\n" }],
        [({ args }) => args.includes("ci"), { status: 0, stdout: "{}" }],
      ],
      root,
    ).host;
    expect(await runG10Biome(baseCtx(root, missingDiagHost))).toEqual({
      gate: "G10",
      status: "fail",
      kind: "incomplete-report",
      reason: "G10: Biome produced no readable JSON report",
      toolVersion: "2.6.4",
    });
  });

  test("runG10Biome fails on fatal severity even on exit 0 with explicit diagnostic summary", async () => {
    const root = makeRepo({ "biome.json": VALID_BIOME });
    const fatalZeroHost = responderHost(
      [
        [({ args }) => args.includes("--version"), { stdout: "2.6.4\n" }],
        [
          ({ args }) => args.includes("ci"),
          {
            status: 0,
            stdout: JSON.stringify({
              diagnostics: [
                { category: "parse", severity: "fatal", message: "syntax error", location: { path: "src/x.ts" } },
              ],
            }),
          },
        ],
      ],
      root,
    ).host;
    const fatalZeroRes = await runG10Biome(baseCtx(root, fatalZeroHost));
    expect(fatalZeroRes).toMatchObject({
      gate: "G10",
      status: "fail",
      kind: "failed-command",
      reason: "G10: 1 Biome error(s): parse src/x.ts: syntax error",
    });
  });

  test("runG10Biome caps error summaries at the first 10 diagnostics while reporting total count", async () => {
    const root = makeRepo({ "biome.json": VALID_BIOME });
    const twelveDiags = Array.from({ length: 12 }, (_, idx) => ({
      category: "lint/suspicious/noExplicitAny",
      severity: "error",
      message: `err${idx}`,
      location: { path: `src/f${idx}.ts` },
    }));
    const manyErrHost = responderHost(
      [
        [({ args }) => args.includes("--version"), { stdout: "2.6.4\n" }],
        [({ args }) => args.includes("ci"), { status: 1, stdout: JSON.stringify({ diagnostics: twelveDiags }) }],
      ],
      root,
    ).host;
    const manyErrRes = await runG10Biome(baseCtx(root, manyErrHost));
    expect(manyErrRes.reason).toContain("G10: 12 Biome error(s):");
    expect(manyErrRes.reason).toContain("err9");
    expect(manyErrRes.reason).not.toContain("err10");
  });

  test("G10 classifies advisory cohorts across .archgate, test/, *.test.*, and extracts lines & markup parts strictly", async () => {
    const root = makeRepo({ "biome.json": VALID_BIOME });
    const diagnostics = [
      {
        category: "lint/complexity/useMaxParams",
        severity: "information",
        message: "archgate rule",
        location: { path: ".archgate/adrs/rule.ts" },
      },
      {
        category: "lint/complexity/useMaxParams",
        severity: "information",
        message: "backup file",
        location: { path: "scripts/foo.test.ts.bak" },
      },
      {
        category: "lint/complexity/useMaxParams",
        severity: "information",
        message: "test helper",
        location: { path: "test/helper.ts" },
      },
      {
        category: "lint/complexity/useMaxParams",
        severity: "information",
        message: "script test ts",
        location: { path: "scripts/foo.test.ts" },
      },
      {
        category: "lint/complexity/useMaxParams",
        severity: "information",
        message: "script test mts",
        location: { path: "scripts/foo.test.mts" },
      },
      {
        category: "lint/complexity/useMaxParams",
        severity: "information",
        message: "no location",
      },
      {
        category: "lint/complexity/useMaxParams",
        severity: "information",
        message: [null, { content: "hi " }, { content: 123 }, { content: "ok" }],
        location: { path: "src/l0.ts", line: 0 },
      },
      {
        category: "lint/complexity/useMaxParams",
        severity: "information",
        message: "float line",
        location: { path: "src/l15.ts", line: 1.5 },
      },
      {
        category: "lint/complexity/useMaxParams",
        severity: "information",
        message: "string line",
        location: { path: "src/ls.ts", line: "5" },
      },
      {
        category: "lint/complexity/useMaxParams",
        severity: "information",
        message: "zero start line",
        location: { path: "src/s0.ts", start: { line: 0 } },
      },
      {
        category: "lint/complexity/useMaxParams",
        severity: "information",
        message: "string span",
        location: { path: "src/spstr.ts", span: ["0"], sourceCode: "a\nb" },
      },
      {
        category: "lint/complexity/useMaxParams",
        severity: "information",
        message: "negative span",
        location: { path: "src/spneg.ts", span: [-1], sourceCode: "a\nb\nc" },
      },
      {
        category: "lint/complexity/useMaxParams",
        severity: "information",
        message: "zero span",
        location: { path: "src/sp0.ts", span: [0, 1], sourceCode: "a\nb\nc" },
      },
      {
        category: "lint/complexity/useMaxParams",
        severity: "information",
        message: "span without source",
        location: { path: "src/spnosrc.ts", span: [0, 1] },
      },
    ];
    const host = responderHost(
      [
        [({ args }) => args.includes("--version"), { stdout: "2.6.4\n" }],
        [({ args }) => args.includes("ci"), { status: 0, stdout: JSON.stringify({ diagnostics }) }],
      ],
      root,
    ).host;
    const res = await runG10Biome(baseCtx(root, host));
    expect(res.status).toBe("pass");
    const advisories = res.advisories as { findings: Array<Record<string, unknown>> };
    expect(advisories.findings).toEqual([
      {
        file: ".archgate/adrs/rule.ts",
        line: null,
        rule: "useMaxParams",
        cohort: "bootstrap-rules",
        message: "archgate rule",
      },
      { file: "scripts/foo.test.ts.bak", line: null, rule: "useMaxParams", cohort: "other", message: "backup file" },
      { file: "test/helper.ts", line: null, rule: "useMaxParams", cohort: "tests-fixtures", message: "test helper" },
      {
        file: "scripts/foo.test.ts",
        line: null,
        rule: "useMaxParams",
        cohort: "tests-fixtures",
        message: "script test ts",
      },
      {
        file: "scripts/foo.test.mts",
        line: null,
        rule: "useMaxParams",
        cohort: "tests-fixtures",
        message: "script test mts",
      },
      { file: "", line: null, rule: "useMaxParams", cohort: "other", message: "no location" },
      { file: "src/l0.ts", line: null, rule: "useMaxParams", cohort: "product-runtime", message: "hi ok" },
      { file: "src/l15.ts", line: null, rule: "useMaxParams", cohort: "product-runtime", message: "float line" },
      { file: "src/ls.ts", line: null, rule: "useMaxParams", cohort: "product-runtime", message: "string line" },
      { file: "src/s0.ts", line: null, rule: "useMaxParams", cohort: "product-runtime", message: "zero start line" },
      { file: "src/spstr.ts", line: null, rule: "useMaxParams", cohort: "product-runtime", message: "string span" },
      { file: "src/spneg.ts", line: null, rule: "useMaxParams", cohort: "product-runtime", message: "negative span" },
      { file: "src/sp0.ts", line: 1, rule: "useMaxParams", cohort: "product-runtime", message: "zero span" },
      {
        file: "src/spnosrc.ts",
        line: null,
        rule: "useMaxParams",
        cohort: "product-runtime",
        message: "span without source",
      },
    ]);
  });

  test("runG11Trivy counts repeated HIGH findings accurately and maps null entries to UNKNOWN", async () => {
    const root = makeRepo({ "pnpm-lock.yaml": "lockfileVersion: '9.0'\n" });
    const countsReport = JSON.stringify({
      CreatedAt: "2026-12-07T12:00:00.000Z",
      Results: [
        {
          Vulnerabilities: [{ Severity: "HIGH" }, { Severity: "HIGH" }],
          Secrets: [null],
        },
      ],
    });
    const countsHost = responderHost(
      [
        [({ args }) => args.includes("--version"), { stdout: "Version: 0.76.1\n" }],
        [({ args }) => args.includes("fs"), { status: 1, stdout: countsReport }],
      ],
      root,
    ).host;
    expect(await runG11Trivy(baseCtx(root, countsHost))).toEqual({
      gate: "G11",
      status: "fail",
      kind: "failed-command",
      reason: 'G11: Trivy reported 3 HIGH/CRITICAL finding(s): {"HIGH":2,"UNKNOWN":1}',
      toolVersion: "0.76.1",
    });
  });

  test("runG11Trivy rejects non-anchored Version lines without throwing", async () => {
    const root = makeRepo({ "pnpm-lock.yaml": "lockfileVersion: '9.0'\n" });
    const badVerHost = responderHost(
      [[({ args }) => args.includes("--version"), { stdout: "OtherVersion: 0.76.1\n" }]],
      root,
    ).host;
    expect(await runG11Trivy(baseCtx(root, badVerHost))).toEqual({
      gate: "G11",
      status: "fail",
      kind: "policy-refusal",
      reason: "G11: Trivy pin mismatch: expected 0.76.1, actual undefined",
    });
  });

  test("runG11Trivy accepts multi-space Version lines and exact CreatedAt lower and upper boundaries", async () => {
    const root = makeRepo({ "pnpm-lock.yaml": "lockfileVersion: '9.0'\n" });
    for (const createdAt of ["2026-12-07T11:59:59.000Z", "2026-12-07T12:01:00.000Z"]) {
      const boundaryHost = responderHost(
        [
          [({ args }) => args.includes("--version"), { stdout: "Version:  0.76.1\n" }],
          [
            ({ args }) => args.includes("fs"),
            { status: 0, stdout: JSON.stringify({ CreatedAt: createdAt, Results: [] }) },
          ],
        ],
        root,
      ).host;
      expect(await runG11Trivy(baseCtx(root, boundaryHost))).toEqual({
        gate: "G11",
        status: "pass",
        toolVersion: "0.76.1",
        metrics: { findings: 0, bySeverity: {} },
      });
    }
  });

  const passSingleVitest = JSON.stringify({ numTotalTests: 1, numPassedTests: 1, numPendingTests: 0, success: true });

  test('runG2TypecheckAndTests allows --fast false and --fast="false" variants', async () => {
    const root = makeRepo({ "src/main.ts": "export const x = 1;\n", "test/main.test.ts": "export {};\n" });
    for (const typecheckArgv of [
      ["pnpm", "exec", "tsrs", "--noEmit", "--fast", "false"],
      ["pnpm", "exec", "tsrs", "--noEmit", '--fast="false"'],
    ]) {
      const okHost = responderHost(
        [
          [({ args }) => args.includes("tsrs"), { status: 0 }],
          [({ args }) => args.includes("vitest"), { status: 0, stdout: passSingleVitest }],
        ],
        root,
      ).host;
      const res = await runG2TypecheckAndTests(
        baseCtx(root, okHost, {
          tools: { tsrs: "0.20.1" },
          ...stageResolvedG2Typecheck(typecheckArgv),
          sourceFiles: ["src/main.ts"],
          testFiles: ["test/main.test.ts"],
        }),
      );
      expect(res.status).toBe("pass");
    }
  });

  test("runG2TypecheckAndTests prefers SUPERMAN_DENO_BIN over tools.deno and accepts multi-space deno version output", async () => {
    const root = makeRepo({ "src/main.ts": "export const x = 1;\n", "test/main.test.ts": "export {};\n" });
    const customDeno = responderHost(
      [
        [({ args }) => args.includes("tsrs"), { status: 0 }],
        [
          ({ program, args }) => program === "/custom/my-deno" && args.includes("--version"),
          { stdout: "deno  2.9.8\n" },
        ],
        [({ program, args }) => program === "/custom/my-deno" && args.includes("check"), { status: 0 }],
        [({ args }) => args.includes("vitest"), { status: 0, stdout: passSingleVitest }],
      ],
      root,
    );
    const customDenoRes = await runG2TypecheckAndTests(
      baseCtx(root, customDeno.host, {
        env: { PATH: "/usr/bin", SUPERMAN_DENO_BIN: "/custom/my-deno" },
        sourceFiles: ["src/main.ts"],
        testFiles: ["test/main.test.ts"],
      }),
    );
    expect(customDenoRes.status).toBe("pass");
    expect(customDeno.calls.some((c) => c.program === "/custom/my-deno" && c.args.includes("check"))).toBe(true);
  });

  test("runG2TypecheckAndTests rejects non-anchored deno version lines without throwing", async () => {
    const root = makeRepo({ "src/main.ts": "export const x = 1;\n", "test/main.test.ts": "export {};\n" });
    const badDenoVerHost = responderHost(
      [
        [({ args }) => args.includes("tsrs"), { status: 0 }],
        [
          ({ program, args }) => program === "/custom/my-deno" && args.includes("--version"),
          { stdout: "my deno 2.9.8\n" },
        ],
      ],
      root,
    ).host;
    expect(
      await runG2TypecheckAndTests(
        baseCtx(root, badDenoVerHost, {
          env: { PATH: "/usr/bin", SUPERMAN_DENO_BIN: "/custom/my-deno" },
          sourceFiles: ["src/main.ts"],
          testFiles: ["test/main.test.ts"],
        }),
      ),
    ).toEqual({
      gate: "G2",
      status: "fail",
      kind: "policy-refusal",
      reason: "G2: deno pin mismatch: expected 2.9.8, actual undefined",
    });
  });

  test("runG2TypecheckAndTests reports trimmed deno check failure reasons in isolation", async () => {
    const root = makeRepo({ "src/main.ts": "export const x = 1;\n", "test/main.test.ts": "export {};\n" });
    const denoCheckFailHost = responderHost(
      [
        [({ args }) => args.includes("tsrs"), { status: 0 }],
        [
          ({ program, args }) => program === "/custom/my-deno" && args.includes("--version"),
          { stdout: "deno 2.9.8\n" },
        ],
        [
          ({ program, args }) => program === "/custom/my-deno" && args.includes("check"),
          { status: 1, stderr: "deno err\n" },
        ],
        [({ args }) => args.includes("vitest"), { status: 0, stdout: passSingleVitest }],
      ],
      root,
    ).host;
    expect(
      await runG2TypecheckAndTests(
        baseCtx(root, denoCheckFailHost, {
          env: { PATH: "/usr/bin", SUPERMAN_DENO_BIN: "/custom/my-deno" },
          sourceFiles: ["src/main.ts"],
          testFiles: ["test/main.test.ts"],
        }),
      ),
    ).toEqual({
      gate: "G2",
      status: "fail",
      kind: "failed-command",
      reason: "G2: deno check failed\ndeno err",
      toolVersion: "2.9.8",
    });
  });

  test("runG2TypecheckAndTests reports trimmed primary typecheck failure and missing-tool reasons in isolation", async () => {
    const root = makeRepo({ "src/main.ts": "export const x = 1;\n", "test/main.test.ts": "export {};\n" });
    const tsrsFailHost = responderHost(
      [
        [({ args }) => args.includes("tsrs"), { status: 1, stderr: "type err\n" }],
        [({ args }) => args.includes("vitest"), { status: 0, stdout: passSingleVitest }],
      ],
      root,
    ).host;
    expect(
      await runG2TypecheckAndTests(
        baseCtx(root, tsrsFailHost, {
          tools: {},
          sourceFiles: ["src/main.ts"],
          testFiles: ["test/main.test.ts"],
        }),
      ),
    ).toEqual({
      gate: "G2",
      status: "fail",
      kind: "failed-command",
      reason: "G2: typecheck failed\ntype err",
    });

    const tsrsMissingHost = responderHost([[({ args }) => args.includes("tsrs"), { throwNotFound: true }]], root).host;
    expect(
      await runG2TypecheckAndTests(
        baseCtx(root, tsrsMissingHost, { tools: {}, sourceFiles: ["src/main.ts"], testFiles: ["test/main.test.ts"] }),
      ),
    ).toEqual({ gate: "G2", status: "fail", kind: "missing-tool", reason: "G2: missing typecheck tool pnpm" });
  });

  test("runG2TypecheckAndTests does not duplicate --reporter or --reporter=... arguments", async () => {
    const root = makeRepo({ "src/main.ts": "export const x = 1;\n", "test/main.test.ts": "export {};\n" });
    for (const testArgv of [
      ["pnpm", "exec", "vitest", "run", "--reporter", "json"],
      ["pnpm", "exec", "vitest", "run", "--reporter=json"],
    ]) {
      const repHost = responderHost(
        [
          [({ args }) => args.includes("tsrs"), { status: 0 }],
          [({ args }) => args.includes("vitest"), { status: 0, stdout: passSingleVitest }],
        ],
        root,
      );
      const res = await runG2TypecheckAndTests(
        baseCtx(root, repHost.host, { tools: {}, sourceFiles: [], testFiles: ["test/main.test.ts"], testArgv }),
      );
      expect(res.status).toBe("pass");
      expect(repHost.calls[1].args).toEqual(testArgv.slice(1));
    }
  });

  test("runG2TypecheckAndTests validates Vitest JSON report numeric fields and fallback reasons", async () => {
    const root = makeRepo({ "src/main.ts": "export const x = 1;\n", "test/main.test.ts": "export {};\n" });
    const vitestCases: Array<[Record<string, unknown>, "pass" | "fail", string?]> = [
      [
        {},
        "fail",
        "G2: test report failed acceptance (total=0, passed=0, failed=0, pending=0, todo=0, success=undefined)",
      ],
      [{ numTotalTests: 0, numPassedTests: 0, numPendingTests: 0, success: true }, "fail"],
      [{ numTotalTests: 0, numPassedTests: 1, numPendingTests: 0, success: true }, "fail"],
      [{ numTotalTests: 1, numPassedTests: 0, numPendingTests: 0, success: true }, "fail"],
      [
        { numTotalTests: 2, numPassedTests: 1, numFailedTests: 0, numPendingTests: 0, numTodoTests: 0, success: true },
        "fail",
      ],
      [
        { numTotalTests: 1, numPassedTests: 1, numFailedTests: 1, numPendingTests: 0, numTodoTests: 0, success: true },
        "fail",
      ],
      [
        { numTotalTests: 1, numPassedTests: 1, numFailedTests: 0, numPendingTests: 1, numTodoTests: 0, success: true },
        "fail",
      ],
      [
        { numTotalTests: 1, numPassedTests: 1, numFailedTests: 0, numPendingTests: 0, numTodoTests: 1, success: true },
        "fail",
      ],
      [{ numTotalTests: "1", numPassedTests: 1, numPendingTests: 0, success: true }, "fail"],
      [{ numTotalTests: 1, numPassedTests: "1", numPendingTests: 0, success: true }, "fail"],
      [
        {
          numTotalTests: 1,
          numPassedTests: 1,
          numFailedTests: "1",
          numPendingTests: "1",
          numTodoTests: "1",
          success: true,
        },
        "pass",
      ],
    ];
    for (const [payload, expectedStatus, expectedReason] of vitestCases) {
      const h = responderHost(
        [
          [({ args }) => args.includes("tsrs"), { status: 0 }],
          [({ args }) => args.includes("vitest"), { status: 0, stdout: JSON.stringify(payload) }],
        ],
        root,
      ).host;
      const res = await runG2TypecheckAndTests(
        baseCtx(root, h, { tools: {}, sourceFiles: [], testFiles: ["test/main.test.ts"] }),
      );
      expect(res.status).toBe(expectedStatus);
      if (expectedReason) expect(res.reason).toBe(expectedReason);
    }
  });

  test("runG2TypecheckAndTests preserves undeclared n/a reasons and trims Vitest failure stderr", async () => {
    const root = makeRepo({ "src/main.ts": "export const x = 1;\n", "test/main.test.ts": "export {};\n" });
    const tsrsOk = responderHost([[({ args }) => args.includes("tsrs"), { status: 0 }]], root).host;
    expect(
      await runG2TypecheckAndTests(
        baseCtx(root, tsrsOk, { tools: {}, gateDeclarations: [], sourceFiles: [], testFiles: [] }),
      ),
    ).toEqual({
      gate: "G2",
      status: "fail",
      kind: "policy-refusal",
      reason: "G2: undeclared n/a for pre-pr/darwin-arm64",
    });

    const vitestTrimHost = responderHost(
      [
        [({ args }) => args.includes("tsrs"), { status: 0 }],
        [({ args }) => args.includes("vitest"), { status: 1, stderr: "boom\n" }],
      ],
      root,
    ).host;
    expect(
      await runG2TypecheckAndTests(
        baseCtx(root, vitestTrimHost, { tools: {}, sourceFiles: [], testFiles: ["test/main.test.ts"] }),
      ),
    ).toEqual({
      gate: "G2",
      status: "fail",
      kind: "failed-command",
      reason: "G2: tests failed\nboom",
    });
  });

  const projectTypecheckCmd = (name: string) => ["pnpm", "exec", "tsrs", "--noEmit", "-p", `${name}/tsconfig.json`];
  const typecheckForProject =
    (name: string) =>
    ({ args }: { args: string[] }) =>
      args.includes(`${name}/tsconfig.json`);
  const runG2TypecheckList = (commands: [string[], ...string[][]], answers: Parameters<typeof responderHost>[0]) => {
    const root = makeRepo({ "src/main.ts": "export const x = 1;\n", "test/main.test.ts": "export {};\n" });
    return runG2TypecheckAndTests(
      baseCtx(
        root,
        responderHost(
          [...answers, [({ args }) => args.includes("vitest"), { status: 0, stdout: passSingleVitest }]],
          root,
        ).host,
        {
          tools: {},
          ...stageResolvedG2Typecheck(...commands),
          sourceFiles: ["src/main.ts"],
          testFiles: ["test/main.test.ts"],
        },
      ),
    );
  };

  test("runG2TypecheckAndTests runs every command in a typecheck list and reports each failing command's output", async () => {
    expect(
      await runG2TypecheckList(
        [projectTypecheckCmd("core"), projectTypecheckCmd("app"), projectTypecheckCmd("web")],
        [
          [typecheckForProject("core"), { status: 2, stdout: "core/a.ts(1,7): error TS2322\n" }],
          [typecheckForProject("app"), { status: 0 }],
          [typecheckForProject("web"), { status: 2, stderr: "web/b.ts(2,1): error TS2304\n" }],
        ],
      ),
    ).toEqual({
      gate: "G2",
      status: "fail",
      kind: "failed-command",
      reason:
        "G2: typecheck failed\npnpm exec tsrs --noEmit -p core/tsconfig.json\ncore/a.ts(1,7): error TS2322\npnpm exec tsrs --noEmit -p web/tsconfig.json\nweb/b.ts(2,1): error TS2304",
    });
  });

  test("runG2TypecheckAndTests fails a typecheck command whose output overflows maxBytes even on exit 0", async () => {
    const overflow = await runG2TypecheckList(
      [projectTypecheckCmd("core"), projectTypecheckCmd("app")],
      [
        [typecheckForProject("core"), { status: 0 }],
        [typecheckForProject("app"), { status: 0, stdout: "x".repeat(16 * 1024 * 1024 + 1) }],
      ],
    );
    expect(overflow.kind).toBe("failed-command");
  });

  test("runG2TypecheckAndTests lets the first failing command decide kind while reporting later command failures and empty-output reasons", async () => {
    const absent = ["tsrs-absent", "--noEmit", "-p", "app/tsconfig.json"];
    expect(
      await runG2TypecheckList(
        [projectTypecheckCmd("core"), absent, projectTypecheckCmd("web")],
        [
          [typecheckForProject("core"), { status: 2, stdout: "core/a.ts(1,7): error TS2322\n" }],
          [typecheckForProject("app"), { throwNotFound: true }],
          [typecheckForProject("web"), { status: 3 }],
        ],
      ),
    ).toEqual({
      gate: "G2",
      status: "fail",
      kind: "failed-command",
      reason:
        "G2: typecheck failed\npnpm exec tsrs --noEmit -p core/tsconfig.json\ncore/a.ts(1,7): error TS2322\ntsrs-absent --noEmit -p app/tsconfig.json: missing tool: tsrs-absent\npnpm exec tsrs --noEmit -p web/tsconfig.json: exit 3",
    });
    expect(
      await runG2TypecheckList(
        [absent, projectTypecheckCmd("core")],
        [
          [typecheckForProject("app"), { throwNotFound: true }],
          [typecheckForProject("core"), { status: 2, stdout: "core/a.ts(1,7): error TS2322\n" }],
        ],
      ),
    ).toEqual({
      gate: "G2",
      status: "fail",
      kind: "missing-tool",
      reason:
        "G2: typecheck failed\ntsrs-absent --noEmit -p app/tsconfig.json: missing tool: tsrs-absent\npnpm exec tsrs --noEmit -p core/tsconfig.json\ncore/a.ts(1,7): error TS2322",
    });
  });

  test("runG2TypecheckAndTests refuses a typecheck list as a whole when a later command carries --fast", async () => {
    expect(
      await runG2TypecheckList(
        [projectTypecheckCmd("core"), [...projectTypecheckCmd("app"), "--fast"]],
        [
          [typecheckForProject("core"), { status: 0 }],
          [typecheckForProject("app"), { status: 0 }],
        ],
      ),
    ).toEqual({ gate: "G2", status: "fail", kind: "policy-refusal", reason: "G2: tsrs --fast is forbidden (SUP-006)" });
  });

  test("runG3Knip reports distinct refusal reasons for missing, malformed, and non-object knip.json", async () => {
    const dummy = responderHost([], tmpdir()).host;
    expect(await runG3Knip(baseCtx(makeRepo({}), dummy))).toEqual({
      gate: "G3",
      status: "fail",
      kind: "policy-refusal",
      reason: "G3: missing knip.json",
    });
    expect(await runG3Knip(baseCtx(makeRepo({ "knip.json": "{" }), dummy))).toEqual({
      gate: "G3",
      status: "fail",
      kind: "policy-refusal",
      reason: "G3: malformed knip.json",
    });
    expect(await runG3Knip(baseCtx(makeRepo({ "knip.json": "[]" }), dummy))).toEqual({
      gate: "G3",
      status: "fail",
      kind: "incomplete-report",
      reason: "G3: knip.json declares no entry patterns",
    });
  });

  test("runG3Knip rejects mixed valid and empty entry patterns and unmatched entry patterns", async () => {
    const dummy = responderHost([], tmpdir()).host;
    const mixedEntryRoot = makeRepo({ "knip.json": JSON.stringify({ entry: ["src/main.ts", ""] }) });
    expect(await runG3Knip(baseCtx(mixedEntryRoot, dummy, { sourceFiles: [] }))).toEqual({
      gate: "G3",
      status: "fail",
      kind: "incomplete-report",
      reason: "G3: knip.json entry patterns must be non-empty strings",
    });

    const twoEntryRoot = makeRepo({ "knip.json": JSON.stringify({ entry: ["src/main.ts", "src/missing.ts"] }) });
    expect(await runG3Knip(baseCtx(twoEntryRoot, dummy, { sourceFiles: ["src/main.ts"] }))).toEqual({
      gate: "G3",
      status: "fail",
      kind: "incomplete-report",
      reason: "G3: declared Knip entry pattern matches no source file",
    });
  });

  test("runG3Knip passes with omitted or multiple sourceFiles and trims pin mismatch stdout", async () => {
    const root = makeRepo({ "knip.json": VALID_KNIP, "src/main.ts": "export const x = 1;\n" });
    const knipPassHost = responderHost(
      [
        [({ args }) => args.includes("--version"), { stdout: "6.43.0\n" }],
        [
          ({ args }) => args.includes("--reporter"),
          { status: 0, stdout: JSON.stringify({ issues: [{ file: "src/a.ts", exports: [] }] }) },
        ],
      ],
      root,
    ).host;
    expect(await runG3Knip(baseCtx(root, knipPassHost, { sourceFiles: undefined }))).toEqual({
      gate: "G3",
      status: "pass",
      toolVersion: "6.43.0",
    });
    expect(await runG3Knip(baseCtx(root, knipPassHost, { sourceFiles: ["src/main.ts", "src/other.ts"] }))).toEqual({
      gate: "G3",
      status: "pass",
      toolVersion: "6.43.0",
    });

    const badPinHost = responderHost([[({ args }) => args.includes("--version"), { stdout: "16.43.0\n" }]], root).host;
    expect(await runG3Knip(baseCtx(root, badPinHost, { sourceFiles: ["src/main.ts"] }))).toEqual({
      gate: "G3",
      status: "fail",
      kind: "policy-refusal",
      reason: "G3: knip pin mismatch: expected 6.43.0, actual 16.43.0",
    });
  });

  test("runG3Knip slices unused files at 5 and issues at 10 while validating issue.files and project fallback", async () => {
    const root = makeRepo({ "knip.json": VALID_KNIP, "src/main.ts": "export const x = 1;\n" });
    const knipCases: Array<[Record<string, unknown>, string, string]> = [
      [
        { files: ["src/ok.ts", ""], issues: [] },
        "incomplete-report",
        "G3: knip report contains invalid top-level files list",
      ],
      [
        { files: ["src/u1.ts", "src/u2.ts", "src/u3.ts", "src/u4.ts", "src/u5.ts", "src/u6.ts"], issues: [] },
        "failed-command",
        "G3: knip reported 1 issue(s): unused files (6): src/u1.ts, src/u2.ts, src/u3.ts, src/u4.ts, src/u5.ts",
      ],
      [{ issues: [{ files: ["a.ts"] }] }, "failed-command", "G3: knip reported 1 issue(s): unused files (1)"],
      [
        { issues: [{ file: "src/a.ts", exports: [{ name: "foo" }] }, { exports: [{ name: "bar" }] }] },
        "failed-command",
        "G3: knip reported 2 issue(s): exports in src/a.ts; exports in project",
      ],
    ];
    for (const [report, expectedKind, expectedReason] of knipCases) {
      const h = responderHost(
        [
          [({ args }) => args.includes("--version"), { stdout: "6.43.0\n" }],
          [({ args }) => args.includes("--reporter"), { status: 0, stdout: JSON.stringify(report) }],
        ],
        root,
      ).host;
      expect(await runG3Knip(baseCtx(root, h, { sourceFiles: ["src/main.ts"] }))).toEqual({
        gate: "G3",
        status: "fail",
        kind: expectedKind,
        reason: expectedReason,
        toolVersion: "6.43.0",
      });
    }

    const twelveIssues = Array.from({ length: 12 }, (_, idx) => ({
      file: `src/f${idx}.ts`,
      exports: [{ name: `e${idx}` }],
    }));
    const manyKnipHost = responderHost(
      [
        [({ args }) => args.includes("--version"), { stdout: "6.43.0\n" }],
        [({ args }) => args.includes("--reporter"), { status: 0, stdout: JSON.stringify({ issues: twelveIssues }) }],
      ],
      root,
    ).host;
    const manyKnipRes = await runG3Knip(baseCtx(root, manyKnipHost, { sourceFiles: ["src/main.ts"] }));
    expect(manyKnipRes.reason).toContain("G3: knip reported 12 issue(s):");
    expect(manyKnipRes.reason).toContain("exports in src/f9.ts");
    expect(manyKnipRes.reason).not.toContain("src/f10.ts");
  });

  test("runG7Skills and runG12Wiki emit exact policy-refusal reasons for undeclared n/a or unarmed status", async () => {
    const dummy = responderHost([], tmpdir()).host;
    const root = makeRepo({
      "knip.json": VALID_KNIP,
      "superman.config.json": consumerConfigText(false),
      "src/main.ts": "export const x = 1;\n",
    });
    expect(await runG7Skills(baseCtx(root, dummy, { gateDeclarations: [] }))).toEqual({
      gate: "G7",
      status: "fail",
      kind: "policy-refusal",
      reason: "G7: undeclared n/a for pre-pr/darwin-arm64",
    });
    expect(runG12Wiki(baseCtx(root, dummy, { gateDeclarations: [] }))).toEqual({
      gate: "G12",
      status: "fail",
      kind: "policy-refusal",
      reason: "G12: undeclared unarmed for pre-pr/darwin-arm64",
    });
  });

  test("runG7Skills runs skills verify in ci mode, ignores local drift, and trims stderr", async () => {
    const dummy = responderHost([], tmpdir()).host;
    const mismatchedLockRoot = makeConsumerSkillsRepo("f".repeat(40), "fail");
    const badIntegrityG7 = await runG7Skills(baseCtx(mismatchedLockRoot, dummy, { env: { PATH: "/usr/bin" } }));
    expect(badIntegrityG7.status).toBe("fail");
    expect(badIntegrityG7.kind).toBe("policy-refusal");
    expect(badIntegrityG7.reason).toMatch(/^skills verify \(ci\):/u);
    expect(badIntegrityG7.reason?.endsWith("\n")).toBe(false);

    const localDriftRoot = makeConsumerSkillsRepo("a".repeat(40), "fail", {
      ".agents/skills/tdd/SKILL.md": "drifted local copy\n",
    });
    expect(await runG7Skills(baseCtx(localDriftRoot, dummy, { env: { PATH: "/usr/bin" } }))).toEqual({
      gate: "G7",
      status: "pass",
    });
  });

  const passTwoVitest = JSON.stringify({
    numTotalTests: 2,
    numPassedTests: 2,
    numFailedTests: 0,
    numPendingTests: 0,
    numTodoTests: 0,
    success: true,
  });

  test("runG2TypecheckAndTests fails closed as incomplete-report when Vitest exits 0 with empty or non-JSON stdout", async () => {
    const plainRoot = makeRepo({ "src/main.ts": "export const x = 1;\n", "test/main.test.ts": "export {};\n" });
    for (const badStdout of ["", "all tests passed", "{not-json"]) {
      const badVitestHost = responderHost(
        [
          [({ args }) => args.includes("tsrs"), { status: 0 }],
          [({ args }) => args.includes("vitest"), { status: 0, stdout: badStdout }],
        ],
        plainRoot,
      ).host;
      expect(
        await runG2TypecheckAndTests(
          baseCtx(plainRoot, badVitestHost, {
            tools: { tsrs: "0.20.1" },
            sourceFiles: ["src/main.ts"],
            testFiles: ["test/main.test.ts"],
          }),
        ),
      ).toEqual({
        gate: "G2",
        status: "fail",
        kind: "incomplete-report",
        reason: "G2: Vitest produced no readable JSON report",
      });
    }
  });

  test("runG2TypecheckAndTests passes a custom non-Vitest test runner exiting 0 with plain stdout", async () => {
    const plainRoot = makeRepo({ "src/main.ts": "export const x = 1;\n", "test/main.test.ts": "export {};\n" });
    const customRunner = responderHost(
      [
        [({ args }) => args.includes("tsrs"), { status: 0 }],
        [({ program }) => program === "node", { status: 0, stdout: "" }],
      ],
      plainRoot,
    ).host;
    expect(
      (
        await runG2TypecheckAndTests(
          baseCtx(plainRoot, customRunner, {
            tools: { tsrs: "0.20.1" },
            sourceFiles: ["src/main.ts"],
            testFiles: ["test/main.test.ts"],
            testArgv: ["node", "--test"],
          }),
        )
      ).status,
    ).toBe("pass");
  });

  test("runG2TypecheckAndTests fails closed when Vitest reports failed, todo, or skipped tests even with success true", async () => {
    const plainRoot = makeRepo({ "src/main.ts": "export const x = 1;\n", "test/main.test.ts": "export {};\n" });
    for (const [payload, expectedFragment] of [
      [
        { numTotalTests: 2, numPassedTests: 2, numFailedTests: 1, numPendingTests: 0, numTodoTests: 0, success: true },
        "failed=1",
      ],
      [
        { numTotalTests: 2, numPassedTests: 2, numFailedTests: 0, numPendingTests: 0, numTodoTests: 1, success: true },
        "todo=1",
      ],
      [
        { numTotalTests: 2, numPassedTests: 1, numFailedTests: 0, numPendingTests: 0, numTodoTests: 0, success: true },
        "total=2, passed=1",
      ],
    ] as const) {
      const h = responderHost(
        [
          [({ args }) => args.includes("tsrs"), { status: 0 }],
          [({ args }) => args.includes("vitest"), { status: 0, stdout: JSON.stringify(payload) }],
        ],
        plainRoot,
      ).host;
      const res = await runG2TypecheckAndTests(
        baseCtx(plainRoot, h, {
          tools: { tsrs: "0.20.1" },
          sourceFiles: ["src/main.ts"],
          testFiles: ["test/main.test.ts"],
        }),
      );
      expect(res.status).toBe("fail");
      expect(res.kind).toBe("policy-refusal");
      expect(res.reason).toContain(expectedFragment);
    }
  });

  test("runG2TypecheckAndTests resolves the Deno pin from .superman/ci/tool-assets.json when ctx.tools.deno is absent", async () => {
    const assetRoot = makeRepo({
      "src/main.ts": "export const x = 1;\n",
      "test/main.test.ts": "export {};\n",
      ".superman/ci/tool-assets.json": JSON.stringify({ deno: { version: "2.9.8" } }),
    });
    const assetHost = responderHost(
      [
        [({ args }) => args.includes("tsrs"), { status: 0 }],
        [({ program, args }) => program.includes("deno") && args.includes("--version"), { stdout: "deno 2.9.8\n" }],
        [({ program, args }) => program.includes("deno") && args.includes("check"), { status: 0 }],
        [({ args }) => args.includes("vitest"), { status: 0, stdout: passTwoVitest }],
      ],
      assetRoot,
    );
    const assetPass = await runG2TypecheckAndTests(
      baseCtx(assetRoot, assetHost.host, {
        tools: { tsrs: "0.20.1" },
        sourceFiles: ["src/main.ts"],
        testFiles: ["test/main.test.ts"],
      }),
    );
    expect(assetPass.status).toBe("pass");
    expect(assetHost.calls.some((c) => c.program.includes("deno") && c.args.includes("check"))).toBe(true);
  });

  test("runG2TypecheckAndTests fails closed as policy-refusal on a tool-assets.json Deno pin mismatch", async () => {
    const assetRoot = makeRepo({
      "src/main.ts": "export const x = 1;\n",
      "test/main.test.ts": "export {};\n",
      ".superman/ci/tool-assets.json": JSON.stringify({ deno: { version: "2.9.8" } }),
    });
    const mismatchHost = responderHost(
      [
        [({ args }) => args.includes("tsrs"), { status: 0 }],
        [({ program, args }) => program.includes("deno") && args.includes("--version"), { stdout: "deno 2.9.7\n" }],
      ],
      assetRoot,
    ).host;
    expect(
      await runG2TypecheckAndTests(
        baseCtx(assetRoot, mismatchHost, {
          tools: { tsrs: "0.20.1" },
          sourceFiles: ["src/main.ts"],
          testFiles: ["test/main.test.ts"],
        }),
      ),
    ).toEqual({
      gate: "G2",
      status: "fail",
      kind: "policy-refusal",
      reason: "G2: deno pin mismatch: expected 2.9.8, actual 2.9.7",
    });
  });

  test("runG2TypecheckAndTests gives ctx.tools.deno precedence over tool-assets.json", async () => {
    const overrideRoot = makeRepo({
      "src/main.ts": "export const x = 1;\n",
      "test/main.test.ts": "export {};\n",
      ".superman/ci/tool-assets.json": JSON.stringify({ deno: { version: "2.9.9" } }),
    });
    const overrideHost = responderHost(
      [
        [({ args }) => args.includes("tsrs"), { status: 0 }],
        [({ program, args }) => program.includes("deno") && args.includes("--version"), { stdout: "deno 2.9.8\n" }],
        [({ program, args }) => program.includes("deno") && args.includes("check"), { status: 0 }],
        [({ args }) => args.includes("vitest"), { status: 0, stdout: passTwoVitest }],
      ],
      overrideRoot,
    ).host;
    expect(
      (
        await runG2TypecheckAndTests(
          baseCtx(overrideRoot, overrideHost, {
            tools: { tsrs: "0.20.1", deno: "2.9.8" },
            sourceFiles: ["src/main.ts"],
            testFiles: ["test/main.test.ts"],
          }),
        )
      ).status,
    ).toBe("pass");
  });

  test("runG2TypecheckAndTests skips deno check on malformed, empty, or deno-less tool-assets.json", async () => {
    for (const rawAsset of ["{bad", "[]", "{}", JSON.stringify({ deno: { version: "   " } })]) {
      const noPinRoot = makeRepo({
        "src/main.ts": "export const x = 1;\n",
        "test/main.test.ts": "export {};\n",
        ".superman/ci/tool-assets.json": rawAsset,
      });
      const noDenoHost = responderHost(
        [
          [({ args }) => args.includes("tsrs"), { status: 0 }],
          [({ args }) => args.includes("vitest"), { status: 0, stdout: passTwoVitest }],
        ],
        noPinRoot,
      );
      const res = await runG2TypecheckAndTests(
        baseCtx(noPinRoot, noDenoHost.host, {
          tools: { tsrs: "0.20.1" },
          sourceFiles: ["src/main.ts"],
          testFiles: ["test/main.test.ts"],
        }),
      );
      expect(res.status).toBe("pass");
      expect(noDenoHost.calls.some((c) => c.program.includes("deno"))).toBe(false);
    }
  });

  test("runG2TypecheckAndTests runs explicit SUPERMAN_DENO_BIN without a pin and accepts valid version output", async () => {
    const plainRoot = makeRepo({ "src/main.ts": "export const x = 1;\n", "test/main.test.ts": "export {};\n" });
    const unpinnedDenoHost = responderHost(
      [
        [({ args }) => args.includes("tsrs"), { status: 0 }],
        [({ program, args }) => program === "/bin/deno" && args.includes("--version"), { stdout: "deno 2.9.8\n" }],
        [({ program, args }) => program === "/bin/deno" && args.includes("check"), { status: 0 }],
        [({ args }) => args.includes("vitest"), { status: 0, stdout: passTwoVitest }],
      ],
      plainRoot,
    );
    expect(
      (
        await runG2TypecheckAndTests(
          baseCtx(plainRoot, unpinnedDenoHost.host, {
            env: { PATH: "/usr/bin", SUPERMAN_DENO_BIN: "/bin/deno" },
            tools: { tsrs: "0.20.1" },
            sourceFiles: ["src/main.ts"],
            testFiles: ["test/main.test.ts"],
          }),
        )
      ).status,
    ).toBe("pass");
    expect(unpinnedDenoHost.calls.some((c) => c.program === "/bin/deno" && c.args.includes("check"))).toBe(true);
  });

  test("runG1Archgate refuses ARCHGATE_BIN npm shims without executing them and keeps synthetic scripts working", async () => {
    const root = makeRepo({ "src/a.ts": "export const a = 1;\n" });
    const shimRoot = mkdtempSync(join(tmpdir(), "superman-g1-shim-"));
    dirs.push(shimRoot);

    const cjsShim = join(shimRoot, "archgate", "shims", "npm", "archgate.cjs");
    mkdirSync(join(shimRoot, "archgate", "shims", "npm"), { recursive: true });
    writeFileSync(cjsShim, "#!/usr/bin/env node\n", { mode: 0o755 });
    const cjsLink = join(shimRoot, "archgate-link");
    symlinkSync(cjsShim, cjsLink);

    const pnpmShim = join(shimRoot, "pnpm-archgate");
    writeFileSync(
      pnpmShim,
      "#!/bin/sh\n# cmd-shim-target=../.pnpm/archgate@0.63.0/node_modules/archgate/shims/npm/archgate.cjs\n",
      { mode: 0o755 },
    );

    const fakeBin = join(shimRoot, "fake-archgate");
    writeFileSync(fakeBin, "#!/bin/sh\necho 0.63.0\n", { mode: 0o755 });

    const neverCalled = responderHost([], root);
    const linkRes = await runG1Archgate(
      baseCtx(root, neverCalled.host, { env: { PATH: "/usr/bin", ARCHGATE_BIN: `  ${cjsLink}  ` } }),
    );
    expect(linkRes).toMatchObject({
      gate: "G1",
      status: "fail",
      kind: "failed-command",
      reason: `G1: archgate resolves to npm shim ${realpathSync(cjsShim)}; set ARCHGATE_BIN to the native binary (for example ~/.archgate/bin/archgate)`,
    });
    expect(neverCalled.calls).toHaveLength(0);

    const pnpmRes = await runG1Archgate(
      baseCtx(root, neverCalled.host, { env: { PATH: "/usr/bin", ARCHGATE_BIN: pnpmShim } }),
    );
    expect(pnpmRes).toMatchObject({
      gate: "G1",
      status: "fail",
      kind: "failed-command",
      reason: `G1: archgate resolves to npm shim ${realpathSync(pnpmShim)}; set ARCHGATE_BIN to the native binary (for example ~/.archgate/bin/archgate)`,
    });
    expect(neverCalled.calls).toHaveLength(0);

    const fakeHost = responderHost(
      [
        [({ program, args }) => program === fakeBin && args.includes("--version"), { stdout: "0.61.0\n" }],
        [
          ({ program, args }) => program === fakeBin && args.includes("check"),
          { stdout: JSON.stringify({ pass: true, total: 1, totalViolations: 0 }) },
        ],
      ],
      root,
    );
    const fakeRes = await runG1Archgate(
      baseCtx(root, fakeHost.host, { env: { PATH: "/usr/bin", ARCHGATE_BIN: ` ${fakeBin} ` } }),
    );
    expect(fakeRes.status).toBe("pass");

    const blankHost = responderHost(
      [
        [({ program, args }) => program === "pnpm" && args.includes("--version"), { stdout: "0.61.0\n" }],
        [
          ({ program, args }) => program === "pnpm" && args.includes("check"),
          { stdout: JSON.stringify({ pass: true, total: 1, totalViolations: 0 }) },
        ],
      ],
      root,
    );
    const blankRes = await runG1Archgate(
      baseCtx(root, blankHost.host, { env: { PATH: "/usr/bin", ARCHGATE_BIN: "   " } }),
    );
    expect(blankRes.status).toBe("pass");
    expect(blankHost.calls[0]?.program).toBe("pnpm");

    const localShimBin = join(root, "node_modules", ".bin", "archgate");
    mkdirSync(join(root, "node_modules", ".bin"), { recursive: true });
    writeFileSync(
      localShimBin,
      "#!/bin/sh\n# cmd-shim-target=../.pnpm/archgate@0.63.0/node_modules/archgate/shims/npm/archgate.cjs\n",
      { mode: 0o755 },
    );
    const callerNativeDir = join(shimRoot, "caller-native");
    mkdirSync(callerNativeDir, { recursive: true });
    writeFileSync(join(callerNativeDir, "archgate"), "#!/bin/sh\necho 0.61.0\n", { mode: 0o755 });
    const bareLocalRes = await runG1Archgate(
      baseCtx(root, neverCalled.host, { env: { PATH: callerNativeDir, ARCHGATE_BIN: "archgate" } }),
    );
    expect(bareLocalRes).toMatchObject({
      gate: "G1",
      status: "fail",
      kind: "failed-command",
      reason: `G1: archgate resolves to npm shim ${realpathSync(localShimBin)}; set ARCHGATE_BIN to the native binary (for example ~/.archgate/bin/archgate)`,
    });
    expect(neverCalled.calls).toHaveLength(0);

    const relShimDir = join(root, "rel-g1-shim");
    mkdirSync(relShimDir, { recursive: true });
    const relShimPath = join(relShimDir, "archgate");
    writeFileSync(
      relShimPath,
      "#!/bin/sh\n# cmd-shim-target=../.pnpm/archgate@0.63.0/node_modules/archgate/shims/npm/archgate.cjs\n",
      { mode: 0o755 },
    );
    const relRes = await runG1Archgate(
      baseCtx(root, neverCalled.host, { env: { PATH: "/usr/bin", ARCHGATE_BIN: "./rel-g1-shim/archgate" } }),
    );
    expect(relRes).toMatchObject({
      gate: "G1",
      status: "fail",
      kind: "failed-command",
      reason: `G1: archgate resolves to npm shim ${realpathSync(relShimPath)}; set ARCHGATE_BIN to the native binary (for example ~/.archgate/bin/archgate)`,
    });

    const unreadableBin = join(shimRoot, "exec-only-archgate");
    writeFileSync(unreadableBin, "#!/bin/sh\necho 0.61.0\n", { mode: 0o111 });
    try {
      const execOnlyHost = responderHost(
        [
          [({ program, args }) => program === unreadableBin && args.includes("--version"), { stdout: "0.61.0\n" }],
          [
            ({ program, args }) => program === unreadableBin && args.includes("check"),
            { stdout: JSON.stringify({ pass: true, total: 1, totalViolations: 0 }) },
          ],
        ],
        root,
      );
      const execOnlyRes = await runG1Archgate(
        baseCtx(root, execOnlyHost.host, { env: { PATH: "/usr/bin", ARCHGATE_BIN: unreadableBin } }),
      );
      expect(execOnlyRes.status).toBe("pass");
    } finally {
      chmodSync(unreadableBin, 0o644);
    }
  });
});

describe("G1 checks that every Archgate rule ran", () => {
  function archgateReporting(root: string, report: Record<string, unknown>) {
    return responderHost(
      [
        [({ args }) => args.includes("--version"), { stdout: "0.61.0\n" }],
        [({ args }) => args.includes("check"), { status: 0, stdout: JSON.stringify(report) }],
      ],
      root,
    );
  }

  function adr(frontMatter: string): string {
    return `---\n${frontMatter}\n---\n\nA decision.\n`;
  }

  function passingReport(...adrIds: string[]) {
    const results = adrIds.map((adrId) => ({ adrId, ruleId: "holds", status: "pass" }));
    return { pass: true, totalViolations: 0, total: results.length, results };
  }

  test("a passing report without the rules of one ADR is refused and names that ADR alone", async () => {
    const root = makeRepo({
      ".archgate/adrs/FIX-001-ran.md": adr("id: FIX-001\nrules: true"),
      ".archgate/adrs/FIX-001-ran.rules.ts": "export default { rules: {} };\n",
      ".archgate/adrs/FIX-002-skipped.md": adr("id: FIX-002\nrules: true"),
      ".archgate/adrs/FIX-003-prose.md": adr("id: FIX-003\nrules: false"),
    });
    const { host } = archgateReporting(root, passingReport("FIX-001"));

    expect(await runG1Archgate(baseCtx(root, host))).toEqual({
      gate: "G1",
      status: "fail",
      kind: "incomplete-report",
      reason: "G1: archgate did not run the rules of FIX-002",
      toolVersion: "0.61.0",
    });
  });

  test("every ADR whose rules did not run is named in the order of the ids", async () => {
    const root = makeRepo({
      ".archgate/adrs/a.md": adr("id: FIX-002\nrules: true"),
      ".archgate/adrs/b.md": adr("id: FIX-001\nrules: true"),
    });
    const { host } = archgateReporting(root, passingReport("FIX-003"));

    expect(await runG1Archgate(baseCtx(root, host))).toMatchObject({
      kind: "incomplete-report",
      reason: "G1: archgate did not run the rules of FIX-001, FIX-002",
    });
  });

  test.each([
    ["rules: True", "id: FIX-001\nrules: True"],
    ["a comment after rules: true", "id: FIX-001\nrules: true # armed"],
    ["an id in double quotes", 'id: "FIX-001"\nrules: true'],
    ["an id in single quotes", "id: 'FIX-001'\nrules: true"],
    ["a comment after the id", "id: FIX-001 # the first\nrules: true"],
    ["no rules field", "id: FIX-001"],
  ])("an ADR with %s passes when its rules ran and is named when they did not", async (_form, frontMatter) => {
    const root = makeRepo({ ".archgate/adrs/FIX-001-fixture.md": adr(frontMatter) });

    const ran = archgateReporting(root, passingReport("FIX-001"));
    expect(await runG1Archgate(baseCtx(root, ran.host))).toMatchObject({ status: "pass", evidence: { rulesRun: 1 } });

    const skipped = archgateReporting(root, passingReport("FIX-002"));
    expect(await runG1Archgate(baseCtx(root, skipped.host))).toMatchObject({
      kind: "incomplete-report",
      reason: "G1: archgate did not run the rules of FIX-001",
    });
  });

  test.each([
    ["rules: false", "id: FIX-001\nrules: false"],
    ["rules: False", "id: FIX-001\nrules: False"],
    ["a comment after rules: false", "id: FIX-001\nrules: false # prose only"],
  ])("an ADR with %s is not asked for", async (_form, frontMatter) => {
    const root = makeRepo({ ".archgate/adrs/FIX-001-fixture.md": adr(frontMatter) });
    const { host } = archgateReporting(root, passingReport("FIX-002"));

    expect(await runG1Archgate(baseCtx(root, host))).toMatchObject({ status: "pass", evidence: { rulesRun: 1 } });
  });

  test.each([
    ["no id", adr("rules: true")],
    ["an empty id", adr('id: ""\nrules: true')],
    ["no front matter", "A decision.\n"],
    ["front matter that never ends", "---\nid: FIX-001\nrules: true\n"],
    ["front matter that is not YAML", adr("id: FIX-001\nrules: [")],
  ])("an ADR with %s is named by its file", async (_form, content) => {
    const root = makeRepo({ ".archgate/adrs/FIX-001-fixture.md": content });
    const { host } = archgateReporting(root, passingReport("FIX-001"));

    expect(await runG1Archgate(baseCtx(root, host))).toMatchObject({
      status: "fail",
      kind: "incomplete-report",
      reason: "G1: archgate did not run the rules of FIX-001-fixture.md",
    });
  });

  test.each([
    ["no results", {}],
    ["a result that is no object", { results: [null] }],
  ])("a passing report with %s is refused when an ADR has rules", async (_form, fields) => {
    const root = makeRepo({ ".archgate/adrs/FIX-001-fixture.md": adr("id: FIX-001\nrules: true") });
    const { host } = archgateReporting(root, { pass: true, totalViolations: 0, total: 1, ...fields });

    expect(await runG1Archgate(baseCtx(root, host))).toMatchObject({
      kind: "incomplete-report",
      reason: "G1: archgate did not run the rules of FIX-001",
    });
  });

  test("Archgate gets no Git variable of the caller and may not search above the folder that G1 reads", async () => {
    const root = makeRepo({});
    const { host, calls } = archgateReporting(root, passingReport("FIX-001"));

    await runG1Archgate(
      baseCtx(root, host, {
        env: {
          PATH: "/usr/bin",
          HOME: "/home/dev",
          GIT_DIR: "/elsewhere/.git",
          GIT_CEILING_DIRECTORIES: "/elsewhere",
          GIT_CONFIG_COUNT: "0",
        },
      }),
    );

    const check = calls.find(({ args }) => args.includes("check"));
    expect(check?.args.slice(-7)).toEqual(["check", "--base", "HEAD", "--strict", "--verbose", "--output", "json"]);
    expect(check?.env).toMatchObject({ HOME: "/home/dev", ARCHGATE_TELEMETRY: "0" });
    expect(Object.entries(check?.env ?? {}).filter(([name]) => name.startsWith("GIT_"))).toEqual([
      ["GIT_CEILING_DIRECTORIES", dirname(root)],
    ]);
  });

  test.each([
    [
      "a failed rule",
      { pass: false },
      { kind: "failed-command", reason: "G1: archgate check --strict reported pass=false, totalViolations=0" },
    ],
    [
      "an undeclared unarmed rule",
      { unarmed: ["SUP-009"] },
      { kind: "policy-refusal", reason: "G1: SUP-009: undeclared unarmed rule for pre-pr/darwin-arm64" },
    ],
  ])("%s keeps its own reason when an ADR did not run either", async (_title, fields, refusal) => {
    const root = makeRepo({ ".archgate/adrs/FIX-001-skipped.md": adr("id: FIX-001\nrules: true") });
    const { host } = archgateReporting(root, { ...passingReport("FIX-002"), ...fields });

    expect(await runG1Archgate(baseCtx(root, host))).toMatchObject({ status: "fail", ...refusal });
  });

  test("the count of rules stands beside a rule that is declared unarmed", async () => {
    const root = makeRepo({});
    const { host } = archgateReporting(root, { pass: true, totalViolations: 0, total: 24, unarmed: ["SUP-009"] });

    const result = await runG1Archgate(
      baseCtx(root, host, {
        ruleDeclarations: [{ rule: "SUP-009", stage: "pre-pr", leg: "darwin-arm64", reason: "activates in ticket 12" }],
      }),
    );

    expect(result).toEqual({
      gate: "G1",
      status: "pass",
      toolVersion: "0.61.0",
      evidence: { rulesRun: 24, unarmed: [{ rule: "SUP-009", reason: "activates in ticket 12" }] },
    });
  });
});

describe("G1 names a rule that broke off", () => {
  function archgateReporting(root: string, report: Record<string, unknown>, status = 2) {
    return responderHost(
      [
        [({ args }) => args.includes("--version"), { stdout: "0.63.0\n" }],
        [({ args }) => args.includes("check"), { status, stdout: JSON.stringify(report) }],
      ],
      root,
    );
  }

  function ctxFor(root: string, host: DirectGateContext["host"]): DirectGateContext {
    return baseCtx(root, host, { tools: { archgate: "0.63.0" } });
  }

  function archgateReport(overrides: Record<string, unknown>): Record<string, unknown> {
    return {
      pass: false,
      total: 1,
      passed: 0,
      failed: 0,
      warnings: 0,
      errors: 0,
      infos: 0,
      ruleErrors: 1,
      warningsExceeded: false,
      strictAdvisoryExceeded: false,
      truncated: false,
      suppressed: 0,
      briefingWarnings: [],
      unparsedAdrs: [],
      suppressionWarnings: [],
      results: [],
      durationMs: 30005.87,
      ...overrides,
    };
  }

  test("one rule that timed out fails as an incomplete report with Archgate's exact error", async () => {
    const root = makeRepo({});
    const { host } = archgateReporting(
      root,
      archgateReport({
        results: [
          {
            adrId: "SUP-005",
            ruleId: "no-inline-suppression",
            description: "No inline suppression",
            status: "error",
            totalViolations: 0,
            shownViolations: 0,
            violations: [],
            error: "Rule no-inline-suppression timed out after 30000ms",
            durationMs: 30005.87,
          },
        ],
      }),
    );

    expect(await runG1Archgate(ctxFor(root, host))).toEqual({
      gate: "G1",
      status: "fail",
      kind: "incomplete-report",
      reason:
        "G1: archgate did not finish SUP-005/no-inline-suppression: Rule no-inline-suppression timed out after 30000ms",
      toolVersion: "0.63.0",
    });
  });

  test("two rules that broke off are named in report order separated by a semicolon", async () => {
    const root = makeRepo({});
    const { host } = archgateReporting(
      root,
      archgateReport({
        total: 3,
        passed: 1,
        ruleErrors: 2,
        results: [
          {
            adrId: "SUP-005",
            ruleId: "no-inline-suppression",
            description: "No inline suppression",
            status: "error",
            totalViolations: 0,
            shownViolations: 0,
            violations: [],
            error: "Rule no-inline-suppression timed out after 30000ms",
            durationMs: 30005.1,
          },
          {
            adrId: "SUP-001",
            ruleId: "zero-runtime-deps",
            description: "Zero runtime deps",
            status: "pass",
            totalViolations: 0,
            shownViolations: 0,
            violations: [],
            durationMs: 1.2,
          },
          {
            adrId: "SUP-002",
            ruleId: "no-shell-true",
            description: "No shell true",
            status: "error",
            totalViolations: 0,
            shownViolations: 0,
            violations: [],
            error: "unexpected token",
            durationMs: 0.4,
          },
        ],
      }),
    );

    expect(await runG1Archgate(ctxFor(root, host))).toEqual({
      gate: "G1",
      status: "fail",
      kind: "incomplete-report",
      reason:
        "G1: archgate did not finish SUP-005/no-inline-suppression: Rule no-inline-suppression timed out after 30000ms; SUP-002/no-shell-true: unexpected token",
      toolVersion: "0.63.0",
    });
  });

  test("a rule that broke off beside a rule with a violation keeps failed-command and excludes ruleErrors from the count", async () => {
    const root = makeRepo({});
    const { host } = archgateReporting(
      root,
      archgateReport({
        total: 2,
        failed: 1,
        errors: 1,
        ruleErrors: 1,
        results: [
          {
            adrId: "FIX-001",
            ruleId: "viol-rule",
            description: "Violation rule",
            status: "fail",
            totalViolations: 1,
            shownViolations: 1,
            violations: [{ message: "bad", file: "docs.txt", line: 1, severity: "error" }],
            durationMs: 0.2,
          },
          {
            adrId: "SUP-005",
            ruleId: "no-inline-suppression",
            description: "No inline suppression",
            status: "error",
            totalViolations: 0,
            shownViolations: 0,
            violations: [],
            error: "Rule no-inline-suppression timed out after 30000ms",
            durationMs: 30005.1,
          },
        ],
      }),
    );

    expect(await runG1Archgate(ctxFor(root, host))).toEqual({
      gate: "G1",
      status: "fail",
      kind: "failed-command",
      reason:
        "G1: archgate check --strict reported pass=false, totalViolations=2; archgate did not finish SUP-005/no-inline-suppression: Rule no-inline-suppression timed out after 30000ms",
      toolVersion: "0.63.0",
    });
  });

  test("a rule that reported a violation before breaking off keeps failed-command with the violation count and rule error", async () => {
    const root = makeRepo({});
    const { host } = archgateReporting(
      root,
      archgateReport({
        total: 1,
        failed: 0,
        errors: 1,
        ruleErrors: 1,
        results: [
          {
            adrId: "FIX-001",
            ruleId: "both-rule",
            description: "Both",
            status: "error",
            totalViolations: 1,
            shownViolations: 1,
            violations: [{ message: "bad", file: "docs.txt", line: 1, severity: "error" }],
            error: "crashed after violation",
            durationMs: 0.2,
          },
        ],
      }),
    );

    expect(await runG1Archgate(ctxFor(root, host))).toEqual({
      gate: "G1",
      status: "fail",
      kind: "failed-command",
      reason:
        "G1: archgate check --strict reported pass=false, totalViolations=1; archgate did not finish FIX-001/both-rule: crashed after violation",
      toolVersion: "0.63.0",
    });
  });

  test.each([
    ["no results array", { results: undefined }],
    ["empty results", { results: [] }],
    ["a non-object entry in results", { results: [null] }],
    ["an empty error text", { results: [{ adrId: "SUP-005", ruleId: "r", status: "error", error: "" }] }],
    ["a whitespace-only error text", { results: [{ adrId: "SUP-005", ruleId: "r", status: "error", error: "   " }] }],
    ["a non-string error", { results: [{ adrId: "SUP-005", ruleId: "r", status: "error", error: 42 }] }],
    ["a missing adrId", { results: [{ ruleId: "r", status: "error", error: "boom" }] }],
    ["a missing ruleId", { results: [{ adrId: "SUP-005", status: "error", error: "boom" }] }],
  ])("a report counting ruleErrors with %s keeps today's reason and kind", async (_label, fields) => {
    const root = makeRepo({});
    const { host } = archgateReporting(root, archgateReport(fields));

    expect(await runG1Archgate(ctxFor(root, host))).toEqual({
      gate: "G1",
      status: "fail",
      kind: "failed-command",
      reason: "G1: archgate check --strict reported pass=false, totalViolations=1",
      toolVersion: "0.63.0",
    });
  });

  test("a pass=true report counting ruleErrors without naming a rule still fails with totalViolations=1", async () => {
    const root = makeRepo({});
    const { host } = archgateReporting(root, { pass: true, failed: 0, errors: 0, ruleErrors: 1 }, 0);

    expect(await runG1Archgate(ctxFor(root, host))).toEqual({
      gate: "G1",
      status: "fail",
      kind: "failed-command",
      reason: "G1: archgate check --strict reported pass=true, totalViolations=1",
      toolVersion: "0.63.0",
    });
  });
});
