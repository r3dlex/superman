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
import { afterAll, describe, expect, test } from "vitest";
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

function makeConsumerSkillsRepo(lockSha: string, onDrift = "warn", extraFiles: Record<string, string> = {}): string {
  const validConfig = JSON.parse(
    readFileSync(new URL("./fixtures/config.valid.json", import.meta.url), "utf8"),
  ) as Record<string, unknown>;
  (validConfig.forge as Record<string, unknown>).repo = "acme/consumer";
  const skillsCfg = validConfig.skills as Record<string, unknown>;
  skillsCfg.pocock = ["tdd"];
  skillsCfg.overlay = ["ship"];
  skillsCfg.onDrift = onDrift;
  (skillsCfg.catalog as Record<string, unknown>).pocockSha = "a".repeat(40);
  return makeRepo({
    "superman.config.json": JSON.stringify(validConfig),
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

/** G2's typecheck commands for a context, as the stage resolves or plans them. */
function g2Typecheck(...commands: [string[], ...string[][]]): { typecheckCommands: [string[], ...string[][]] } {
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
    // The stage resolves G2's typecheck; these contexts stand in for it with the default command.
    ...g2Typecheck(["pnpm", "exec", "tsrs", "--noEmit"]),
    ...overrides,
  };
}

describe("G11 Trivy, G10 Biome, G1 Archgate (M1 amendment + GC02 + advisories)", () => {
  test("G11 fails on HIGH-severity vulnerable lockfile entry with tool version, refuses missing Trivy, and refuses .trivyignore", async () => {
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

    // Missing local Trivy blocks with missing-tool, never n/a!
    const missingHost = responderHost([[() => true, { throwNotFound: true }]], root).host;
    const missingRes = await runG11Trivy(baseCtx(root, missingHost));
    expect(missingRes.status).toBe("fail");
    expect(missingRes.kind).toBe("missing-tool");

    // Stale report rejected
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

    // .trivyignore fails G11 and G1 (SUP-007)
    const ignoreRoot = makeRepo({ "pnpm-lock.yaml": "lockfileVersion: '9.0'\n", ".trivyignore": "CVE-2026-9999\n" });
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

  test("G10 fails on Biome correctness error with tool version and keeps 15/50/4 structural findings cohort-separated", async () => {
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

    // Passing run with cohort-separated 15/50/4 advisories (non-blocking)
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

  test("G1 and G11 recursively catch nested and case-variant Trivy ignore/config files while skipping .git and node_modules", async () => {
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

    // Only inside .git and node_modules must NOT trigger refusal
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

  test("G1 parses and validates Archgate JSON stdout, enforces exact version pin, and checks unarmed rules via GC01", async () => {
    const root = makeRepo({});

    // Exact pin mismatch: 10.61.0 must NOT match 0.61.0
    const badPinHost = responderHost(
      [[({ args }) => args.includes("archgate") && args.includes("--version"), { stdout: "10.61.0\n" }]],
      root,
    ).host;
    const badPin = await runG1Archgate(baseCtx(root, badPinHost));
    expect(badPin.status).toBe("fail");
    expect(badPin.kind).toBe("policy-refusal");

    // Empty stdout / malformed JSON fails closed as incomplete-report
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

    // pass: false or totalViolations > 0 fails closed even on exit 0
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

    // Undeclared unarmed rule fails as policy-refusal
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

    // Declared unarmed rule passes and attaches verified unarmed evidence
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

  test("G11 requires Results array, rejects future-dated CreatedAt, and accepts empty Results array", async () => {
    const root = makeRepo({ "pnpm-lock.yaml": "lockfileVersion: '9.0'\n" });

    // Missing Results fails closed as incomplete-report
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

    // Future-dated CreatedAt > startedMs + 60_000 fails as stale-report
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

    // Empty Results array passes cleanly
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

  test("G10 enforces level === 'info', fails on fatal severity, rejects non-object diagnostics, and uses scanRoot + exact pin", async () => {
    // level: "off" on 15/50/4 rule must be refused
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

    // Exact pin mismatch: 12.6.4 must NOT match 2.6.4
    const scanRoot = makeRepo({ "biome.json": VALID_BIOME });
    const otherRoot = makeRepo({});
    const badPinHost = responderHost(
      [[({ args }) => args.includes("--version"), { stdout: "Version: 12.6.4\n" }]],
      scanRoot,
    ).host;
    const badPin = await runG10Biome(baseCtx(otherRoot, badPinHost, { scanRoot }));
    expect(badPin.status).toBe("fail");
    expect(badPin.kind).toBe("policy-refusal");

    // Fatal severity fails G10 and runs in scanRoot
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

    // Non-object diagnostic entry fails closed as incomplete-report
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

  test("G2 catches --fast=true, runs deno when pinned without SUPERMAN_DENO_BIN, enforces Vitest JSON report, and uses scanRoot", async () => {
    const root = makeRepo({});
    const scanRoot = makeRepo({ "src/main.ts": "export const x = 1;\n", "test/main.test.ts": "export {};\n" });

    // --fast=true caught by SUP-006 regex
    const emptyHost = responderHost([], scanRoot).host;
    const fastEq = await runG2TypecheckAndTests(
      baseCtx(root, emptyHost, {
        scanRoot,
        ...g2Typecheck(["pnpm", "exec", "tsrs", "--noEmit", "--fast=true"]),
        sourceFiles: ["src/main.ts"],
        testFiles: ["test/main.test.ts"],
      }),
    );
    expect(fastEq.status).toBe("fail");
    expect(fastEq.kind).toBe("policy-refusal");

    // Pinned tools.deno without SUPERMAN_DENO_BIN runs deno check instead of skipping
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

    // Pending tests or success !== true fails closed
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

  test("G3 inspects top-level report.files, rejects non-object issues and invalid entry elements, and enforces exact pin + scanRoot", async () => {
    const root = makeRepo({});
    const scanRoot = makeRepo({ "knip.json": VALID_KNIP, "src/main.ts": "export const x = 1;\n" });

    // Top-level report.files fails G3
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

    // Non-object entry in report.issues fails as incomplete-report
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

    // Exact pin mismatch: 16.43.0 must NOT match 6.43.0
    const badPinHost = responderHost(
      [[({ args }) => args.includes("knip") && args.includes("--version"), { stdout: "16.43.0\n" }]],
      scanRoot,
    ).host;
    const badPinRes = await runG3Knip(baseCtx(root, badPinHost, { scanRoot, sourceFiles: ["src/main.ts"] }));
    expect(badPinRes.status).toBe("fail");
    expect(badPinRes.kind).toBe("policy-refusal");

    // Non-string/empty model.entry fails closed as incomplete-report
    const badEntryRoot = makeRepo({ "knip.json": JSON.stringify({ entry: ["", 42] }) });
    const badEntryRes = await runG3Knip(baseCtx(badEntryRoot, badPinHost, { sourceFiles: ["src/main.ts"] }));
    expect(badEntryRes.status).toBe("fail");
    expect(badEntryRes.kind).toBe("incomplete-report");
  });

  test("G2 enforces tsrs without TSRS_FAST, supplemental deno check, Vitest, and refuses zero-test pass", async () => {
    const root = makeRepo({ "src/main.ts": "export const x = 1;\n", "test/main.test.ts": "export {};\n" });
    const { host } = responderHost(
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
    );
    const passRes = await runG2TypecheckAndTests(
      baseCtx(root, host, {
        env: { PATH: "/usr/bin", SUPERMAN_DENO_BIN: "/bin/deno" },
        sourceFiles: ["src/main.ts"],
        testFiles: ["test/main.test.ts"],
      }),
    );
    expect(passRes.status).toBe("pass");

    // TSRS_FAST set fails G2 immediately
    const fastRes = await runG2TypecheckAndTests(
      baseCtx(root, host, {
        env: { PATH: "/usr/bin", TSRS_FAST: "1" },
        sourceFiles: ["src/main.ts"],
        testFiles: ["test/main.test.ts"],
      }),
    );
    expect(fastRes.status).toBe("fail");
    expect(fastRes.reason).toContain("TSRS_FAST");

    // Zero tests with source fails closed (never reports pass!)
    const zeroTests = await runG2TypecheckAndTests(
      baseCtx(root, host, {
        env: { PATH: "/usr/bin", SUPERMAN_DENO_BIN: "/bin/deno" },
        sourceFiles: ["src/main.ts"],
        testFiles: [],
      }),
    );
    expect(zeroTests.status).toBe("fail");
    expect(zeroTests.reason).toContain("without tests");
  });

  test("G3 Knip, G7 Skills, and G12 Wiki enforce fail-closed reporting and GC01 declarations", async () => {
    const root = makeRepo({ "knip.json": VALID_KNIP, "src/main.ts": "export const x = 1;\n" });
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
  test("G1 handles missing scanRoot, ARCHGATE_BIN, tool errors, bad JSON, exit mismatch, and unarmed rule object forms", async () => {
    const missingDir = join(tmpdir(), "superman-nonexistent-scanroot-9999");
    const root = makeRepo({});

    // Missing scanRoot -> findTrivyIgnoreFiles returns [], then ENOENT on archgate --version
    const missingToolHost = responderHost([[() => true, { throwNotFound: true }]], root).host;
    const missingRes = await runG1Archgate(baseCtx(root, missingToolHost, { scanRoot: missingDir }));
    expect(missingRes).toMatchObject({ status: "fail", kind: "missing-tool" });

    // Non-zero archgate --version -> failed-command
    const verFailHost = responderHost([[() => true, { status: 2 }]], root).host;
    expect((await runG1Archgate(baseCtx(root, verFailHost))).kind).toBe("failed-command");

    // ARCHGATE_BIN + unpinned version + check spawn error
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

    // Malformed JSON inside braces -> incomplete-report
    const badJsonHost = responderHost(
      [
        [({ args }) => args.includes("--version"), { stdout: "0.61.0\n" }],
        [({ args }) => args.includes("check"), { status: 0, stdout: "{bad json}" }],
      ],
      root,
    ).host;
    expect((await runG1Archgate(baseCtx(root, badJsonHost))).kind).toBe("incomplete-report");

    // pass: true, totalViolations: 0, but non-zero exit status -> failed-command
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

    // Non-array unarmed -> incomplete-report; invalid unarmed element -> incomplete-report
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

    // Object unarmed entries with { rule } and { ruleId } pass when declared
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

  test("G10 covers config policy rejections, biome tool errors, and advisory path/line/message extractors", async () => {
    const dummy = responderHost([], tmpdir()).host;

    // Missing biome.json and malformed biome.json
    expect((await runG10Biome(baseCtx(makeRepo({}), dummy))).kind).toBe("policy-refusal");
    expect((await runG10Biome(baseCtx(makeRepo({ "biome.json": "{" }), dummy))).kind).toBe("policy-refusal");

    // Missing suspicious, wrong suspicious rule, missing complexity, missing rule, wrong max, wrong skipBlankLines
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

    const root = makeRepo({ "biome.json": VALID_BIOME });
    expect(
      (await runG10Biome(baseCtx(root, responderHost([[() => true, { throwNotFound: true }]], root).host))).kind,
    ).toBe("missing-tool");
    expect((await runG10Biome(baseCtx(root, responderHost([[() => true, { status: 2 }]], root).host))).kind).toBe(
      "failed-command",
    );

    // Spawn error on ci, non-JSON on ci, non-zero exit with zero errors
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

    // Rich advisory shapes: object path.file + line, start.line + /test/ path, span+sourceCode, description, markup array, empty message, non-advisory skipped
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

  test("G11 covers missing lockfile, env filtering, version/pin failures, spawn error, bad JSON, non-object Results, unknown severity, and exit mismatch", async () => {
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

    // TRIVY_SKIP_DIRS stripped, TRIVY_CACHE_DIR preserved, TRIVY_BIN used, spawn error on fs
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

    // Non-JSON, missing CreatedAt, non-object Results entry, unknown severity, non-zero exit on empty Results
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

  test("G2 covers tsrs/deno/vitest failures, deno pin mismatch, n/a declaration, custom test runner, and zero passed tests", async () => {
    const root = makeRepo({ "src/main.ts": "export const x = 1;\n", "test/main.test.ts": "export {};\n" });

    // tsrs ENOENT and non-zero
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

    // deno ENOENT, --version failure, prerelease pin mismatch, deno check failure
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

    // Zero tests & zero sources: declared n/a passes as n/a; undeclared fails as policy-refusal
    const tsrsOkHost = responderHost([[({ args }) => args.includes("tsrs"), { status: 0 }]], root).host;
    const declaredNa = await runG2TypecheckAndTests(
      baseCtx(root, tsrsOkHost, { tools: { tsrs: "0.20.1" }, sourceFiles: [], testFiles: [] }),
    );
    expect(declaredNa).toMatchObject({ gate: "G2", status: "n/a" });
    const undeclaredNa = await runG2TypecheckAndTests(
      baseCtx(root, tsrsOkHost, { tools: { tsrs: "0.20.1" }, gateDeclarations: [], sourceFiles: [], testFiles: [] }),
    );
    expect(undeclaredNa).toMatchObject({ status: "fail", kind: "policy-refusal" });

    // Vitest ENOENT, non-zero exit, JSON {} report, and custom non-vitest runner (no --reporter=json appended)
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

  test("G3 and G7 cover config errors, knip issues, exit errors, undeclared G7 n/a, and active G7 verify", async () => {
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

    // Unpinned knip + spawn error on run
    const spawnErr = responderHost(
      [
        [({ args }) => args.includes("--version"), { stdout: "6.43.0\n" }],
        [({ args }) => args.includes("--reporter"), { throwNotFound: true }],
      ],
      root,
    ).host;
    expect((await runG3Knip(baseCtx(root, spawnErr, { tools: {} }))).kind).toBe("failed-command");

    // Invalid top-level files, missing issues, issue.files + issue.exports (with/without file), empty files pass, non-zero exit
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

    // G7 undeclared n/a fails; active superman.lock.json invokes runSkillsVerify (fails on broken lock, passes on valid consumer lock)
    expect((await runG7Skills(baseCtx(root, dummy, { gateDeclarations: [] }))).kind).toBe("policy-refusal");

    const badLockRoot = makeRepo({ "superman.lock.json": "{}" });
    const badG7 = await runG7Skills(baseCtx(badLockRoot, dummy));
    expect(badG7).toMatchObject({ status: "fail", kind: "policy-refusal" });

    const goodLockRoot = makeConsumerSkillsRepo("a".repeat(40));
    const okG7 = await runG7Skills(baseCtx(goodLockRoot, dummy));
    expect(okG7).toEqual({ gate: "G7", status: "pass" });
  });
});

describe("directGates mutation-killing edge assertions", () => {
  test("G1 enforces SUP-007 yml variant, filename start anchor, sorted paths, trimmed pin mismatch, JSON slice & validation, and clean pass without evidence", async () => {
    const dummy = responderHost([], tmpdir()).host;

    // trivy.yml (without 'a') is caught by SUP-007 on both G1 and G11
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

    // Multiple nested forbidden files are reported in sorted path order ('-' < '/' while 'a' < 'a-b')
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

    // Non-anchored lookalike filenames are allowed; banner-wrapped JSON parses cleanly; clean pass omits evidence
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

    // G1 pin mismatch trims trailing newline from actual version stdout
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

    // Invalid Archgate JSON shapes & malformed brace edge cases fail closed as incomplete-report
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

    // pass: false with totalViolations: 0 fails closed as failed-command even on exit 0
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

  test("G10 verifies exact config refusal reasons, schema guards, suspicious/complexity rules, pin trims, fatal severity, and error summary slicing", async () => {
    const dummy = responderHost([], tmpdir()).host;
    const validComplexity = {
      noExcessiveCognitiveComplexity: { level: "info", options: { maxAllowedComplexity: 15 } },
      noExcessiveLinesPerFunction: {
        level: "info",
        options: { maxLines: 50, skipBlankLines: false, skipIifes: false },
      },
      useMaxParams: { level: "info", options: { max: 4 } },
    };
    const validSuspicious = { noExplicitAny: "error", noTsIgnore: "error", noImportCycles: "error" };

    // Missing vs malformed biome.json produce distinct reasons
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

    // Non-object root, missing linter, and missing linter.rules fail safely without throwing
    for (const raw of ["[]", "{}", JSON.stringify({ linter: {} })]) {
      expect(await runG10Biome(baseCtx(makeRepo({ "biome.json": raw }), dummy))).toEqual({
        gate: "G10",
        status: "fail",
        kind: "policy-refusal",
        reason: "G10: biome.json missing linter.rules",
      });
    }

    // Suspicious rule check enforced even when complexity rules are valid
    for (const rule of ["noExplicitAny", "noTsIgnore", "noImportCycles"] as const) {
      const cfg = {
        linter: { rules: { suspicious: { ...validSuspicious, [rule]: "warn" }, complexity: validComplexity } },
      };
      expect(await runG10Biome(baseCtx(makeRepo({ "biome.json": JSON.stringify(cfg) }), dummy))).toEqual({
        gate: "G10",
        status: "fail",
        kind: "policy-refusal",
        reason: `G10: Biome correctness rule suspicious.${rule} must be "error"`,
      });
    }

    // Missing options object on complexity rule and skipIifes: true are refused
    const noOptsCfg = {
      linter: {
        rules: {
          suspicious: validSuspicious,
          complexity: { ...validComplexity, noExcessiveCognitiveComplexity: { level: "info" } },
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
          suspicious: validSuspicious,
          complexity: {
            ...validComplexity,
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

    const root = makeRepo({ "biome.json": VALID_BIOME });

    // Pin mismatch trims actual stdout; unpinned version trims ANSI + whitespace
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

    // Valid JSON object missing diagnostics array fails closed as incomplete-report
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

    // Fatal severity fails even on exit 0 with explicit diagnostic summary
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

    // Error summary caps at first 10 diagnostics while reporting total count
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

  test("G11 counts severities accurately with null finding entries, checks Trivy version regex boundaries, and accepts CreatedAt window boundaries", async () => {
    const root = makeRepo({ "pnpm-lock.yaml": "lockfileVersion: '9.0'\n" });

    // Exact severity counts with repeated HIGH and null entry -> UNKNOWN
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

    // Non-anchored Version line must not match (and must not throw on null regex exec)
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

    // Multiple spaces after Version: and exact CreatedAt lower/upper boundaries pass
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

  test("G2 enforces --fast=false variants, SUPERMAN_DENO_BIN precedence, deno version regex, isolated failures, reporter dedup, Vitest fields, and exact n/a reason", async () => {
    const root = makeRepo({ "src/main.ts": "export const x = 1;\n", "test/main.test.ts": "export {};\n" });
    const passVitest = JSON.stringify({ numTotalTests: 1, numPassedTests: 1, numPendingTests: 0, success: true });

    // --fast false and --fast="false" are allowed by SUP-006 negative lookahead
    for (const typecheckArgv of [
      ["pnpm", "exec", "tsrs", "--noEmit", "--fast", "false"],
      ["pnpm", "exec", "tsrs", "--noEmit", '--fast="false"'],
    ]) {
      const okHost = responderHost(
        [
          [({ args }) => args.includes("tsrs"), { status: 0 }],
          [({ args }) => args.includes("vitest"), { status: 0, stdout: passVitest }],
        ],
        root,
      ).host;
      const res = await runG2TypecheckAndTests(
        baseCtx(root, okHost, {
          tools: { tsrs: "0.20.1" },
          ...g2Typecheck(typecheckArgv),
          sourceFiles: ["src/main.ts"],
          testFiles: ["test/main.test.ts"],
        }),
      );
      expect(res.status).toBe("pass");
    }

    // SUPERMAN_DENO_BIN takes precedence over tools.deno fallback and accepts multi-space version output
    const customDeno = responderHost(
      [
        [({ args }) => args.includes("tsrs"), { status: 0 }],
        [
          ({ program, args }) => program === "/custom/my-deno" && args.includes("--version"),
          { stdout: "deno  2.9.8\n" },
        ],
        [({ program, args }) => program === "/custom/my-deno" && args.includes("check"), { status: 0 }],
        [({ args }) => args.includes("vitest"), { status: 0, stdout: passVitest }],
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

    // Non-anchored deno version line fails safely without throwing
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

    // Isolated deno check failure (when tsrs and vitest would pass) returns trimmed deno reason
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
        [({ args }) => args.includes("vitest"), { status: 0, stdout: passVitest }],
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

    // Isolated primary typecheck failure (when vitest would pass) returns trimmed typecheck reason
    const tsrsFailHost = responderHost(
      [
        [({ args }) => args.includes("tsrs"), { status: 1, stderr: "type err\n" }],
        [({ args }) => args.includes("vitest"), { status: 0, stdout: passVitest }],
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
    // A lone command whose tool is missing reads as it always has, too
    const tsrsMissingHost = responderHost([[({ args }) => args.includes("tsrs"), { throwNotFound: true }]], root).host;
    expect(
      await runG2TypecheckAndTests(
        baseCtx(root, tsrsMissingHost, { tools: {}, sourceFiles: ["src/main.ts"], testFiles: ["test/main.test.ts"] }),
      ),
    ).toEqual({ gate: "G2", status: "fail", kind: "missing-tool", reason: "G2: missing typecheck tool pnpm" });

    // withVitestJsonReporter does not duplicate --reporter or --reporter=...
    for (const testArgv of [
      ["pnpm", "exec", "vitest", "run", "--reporter", "json"],
      ["pnpm", "exec", "vitest", "run", "--reporter=json"],
    ]) {
      const repHost = responderHost(
        [
          [({ args }) => args.includes("tsrs"), { status: 0 }],
          [({ args }) => args.includes("vitest"), { status: 0, stdout: passVitest }],
        ],
        root,
      );
      const res = await runG2TypecheckAndTests(
        baseCtx(root, repHost.host, { tools: {}, sourceFiles: [], testFiles: ["test/main.test.ts"], testArgv }),
      );
      expect(res.status).toBe("pass");
      expect(repHost.calls[1].args).toEqual(testArgv.slice(1));
    }

    // Vitest JSON field acceptance checks (types, zeros, exact fallback values in reason)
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

    // Undeclared G2 n/a preserves evaluateGateStatus reason; vitest failure trims stderr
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

  test("G2 runs every command of a typecheck list and reports each failing command with its own output", async () => {
    const root = makeRepo({ "src/main.ts": "export const x = 1;\n", "test/main.test.ts": "export {};\n" });
    const passVitest = JSON.stringify({ numTotalTests: 1, numPassedTests: 1, numPendingTests: 0, success: true });
    const project = (name: string) => ["pnpm", "exec", "tsrs", "--noEmit", "-p", `${name}/tsconfig.json`];
    const g2 = (commands: [string[], ...string[][]], answers: Parameters<typeof responderHost>[0]) =>
      runG2TypecheckAndTests(
        baseCtx(
          root,
          responderHost([...answers, [({ args }) => args.includes("vitest"), { status: 0, stdout: passVitest }]], root)
            .host,
          { tools: {}, ...g2Typecheck(...commands), sourceFiles: ["src/main.ts"], testFiles: ["test/main.test.ts"] },
        ),
      );
    const typecheckOf =
      (name: string) =>
      ({ args }: { args: string[] }) =>
        args.includes(`${name}/tsconfig.json`);

    expect(
      await g2(
        [project("core"), project("app"), project("web")],
        [
          [typecheckOf("core"), { status: 2, stdout: "core/a.ts(1,7): error TS2322\n" }],
          [typecheckOf("app"), { status: 0 }],
          [typecheckOf("web"), { status: 2, stderr: "web/b.ts(2,1): error TS2304\n" }],
        ],
      ),
    ).toEqual({
      gate: "G2",
      status: "fail",
      kind: "failed-command",
      reason:
        "G2: typecheck failed\npnpm exec tsrs --noEmit -p core/tsconfig.json\ncore/a.ts(1,7): error TS2322\npnpm exec tsrs --noEmit -p web/tsconfig.json\nweb/b.ts(2,1): error TS2304",
    });

    // A command whose output overflows the bound fails even when it exits 0.
    const overflow = await g2(
      [project("core"), project("app")],
      [
        [typecheckOf("core"), { status: 0 }],
        [typecheckOf("app"), { status: 0, stdout: "x".repeat(16 * 1024 * 1024 + 1) }],
      ],
    );
    expect(overflow.kind).toBe("failed-command");

    // The first failing command decides the kind, and a command that errors hides no other command's report:
    // each names why it failed when it errored or printed nothing.
    const absent = ["tsrs-absent", "--noEmit", "-p", "app/tsconfig.json"];
    expect(
      await g2(
        [project("core"), absent, project("web")],
        [
          [typecheckOf("core"), { status: 2, stdout: "core/a.ts(1,7): error TS2322\n" }],
          [typecheckOf("app"), { throwNotFound: true }],
          [typecheckOf("web"), { status: 3 }],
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
      await g2(
        [absent, project("core")],
        [
          [typecheckOf("app"), { throwNotFound: true }],
          [typecheckOf("core"), { status: 2, stdout: "core/a.ts(1,7): error TS2322\n" }],
        ],
      ),
    ).toEqual({
      gate: "G2",
      status: "fail",
      kind: "missing-tool",
      reason:
        "G2: typecheck failed\ntsrs-absent --noEmit -p app/tsconfig.json: missing tool: tsrs-absent\npnpm exec tsrs --noEmit -p core/tsconfig.json\ncore/a.ts(1,7): error TS2322",
    });

    // --fast in any command of the list is refused before any command runs.
    expect(
      await g2(
        [project("core"), [...project("app"), "--fast"]],
        [
          [typecheckOf("core"), { status: 0 }],
          [typecheckOf("app"), { status: 0 }],
        ],
      ),
    ).toEqual({ gate: "G2", status: "fail", kind: "policy-refusal", reason: "G2: tsrs --fast is forbidden (SUP-006)" });
  });

  test("G3, G7, and G12 enforce config reasons, entry/issue rules, slicing, G7 ci:true & trimmed stderr, and exact GC01 reasons", async () => {
    const dummy = responderHost([], tmpdir()).host;

    // Missing vs malformed vs non-object knip.json produce distinct reasons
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

    // Mixed valid + empty entry fails with entry-patterns reason even without sourceFiles
    const mixedEntryRoot = makeRepo({ "knip.json": JSON.stringify({ entry: ["src/main.ts", ""] }) });
    expect(await runG3Knip(baseCtx(mixedEntryRoot, dummy, { sourceFiles: [] }))).toEqual({
      gate: "G3",
      status: "fail",
      kind: "incomplete-report",
      reason: "G3: knip.json entry patterns must be non-empty strings",
    });

    // Entry matching uses .some: one matched + one unmatched fails closed
    const twoEntryRoot = makeRepo({ "knip.json": JSON.stringify({ entry: ["src/main.ts", "src/missing.ts"] }) });
    expect(await runG3Knip(baseCtx(twoEntryRoot, dummy, { sourceFiles: ["src/main.ts"] }))).toEqual({
      gate: "G3",
      status: "fail",
      kind: "incomplete-report",
      reason: "G3: declared Knip entry pattern matches no source file",
    });

    const root = makeRepo({ "knip.json": VALID_KNIP, "src/main.ts": "export const x = 1;\n" });

    // Omitting sourceFiles (undefined) and passing multiple sourceFiles both pass Knip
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

    // G3 pin mismatch trims actual stdout
    const badPinHost = responderHost([[({ args }) => args.includes("--version"), { stdout: "16.43.0\n" }]], root).host;
    expect(await runG3Knip(baseCtx(root, badPinHost, { sourceFiles: ["src/main.ts"] }))).toEqual({
      gate: "G3",
      status: "fail",
      kind: "policy-refusal",
      reason: "G3: knip pin mismatch: expected 6.43.0, actual 16.43.0",
    });

    // Invalid top-level files element, 6-file sample slice(0,5), issue.files only, issue.file vs "project", 12-issue slice(0,10)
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

    // Exact GC01 refusal reasons on undeclared G7 n/a and G12 unarmed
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

    // G7 runs skills verify with ci:true (prefix "(ci):", ignores local copy drift even with onDrift:"fail") and trims stderr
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

  test("G2 fails closed on unreadable Vitest JSON, rejects failed/todo/skipped tests, and resolves deno pin from tool-assets.json", async () => {
    const passVitest = JSON.stringify({
      numTotalTests: 2,
      numPassedTests: 2,
      numFailedTests: 0,
      numPendingTests: 0,
      numTodoTests: 0,
      success: true,
    });
    const plainRoot = makeRepo({ "src/main.ts": "export const x = 1;\n", "test/main.test.ts": "export {};\n" });

    // Vitest exit 0 with empty or non-JSON stdout fails closed as incomplete-report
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

    // Custom non-vitest test runner with exit 0 and empty/plain stdout still passes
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

    // Failed, todo, or skipped (passed < total) tests with success:true fail closed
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

    // Real-repo deno pin resolved from .superman/ci/tool-assets.json when ctx.tools.deno is absent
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
        [({ args }) => args.includes("vitest"), { status: 0, stdout: passVitest }],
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

    // Pin mismatch against tool-assets.json fails closed as policy-refusal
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

    // ctx.tools.deno takes precedence over tool-assets.json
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
        [({ args }) => args.includes("vitest"), { status: 0, stdout: passVitest }],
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

    // Malformed, non-object, empty, or deno-less tool-assets.json does not invoke deno
    for (const rawAsset of ["{bad", "[]", "{}", JSON.stringify({ deno: { version: "   " } })]) {
      const noPinRoot = makeRepo({
        "src/main.ts": "export const x = 1;\n",
        "test/main.test.ts": "export {};\n",
        ".superman/ci/tool-assets.json": rawAsset,
      });
      const noDenoHost = responderHost(
        [
          [({ args }) => args.includes("tsrs"), { status: 0 }],
          [({ args }) => args.includes("vitest"), { status: 0, stdout: passVitest }],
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

    // Explicit SUPERMAN_DENO_BIN without any deno pin runs deno and accepts valid version output
    const unpinnedDenoHost = responderHost(
      [
        [({ args }) => args.includes("tsrs"), { status: 0 }],
        [({ program, args }) => program === "/bin/deno" && args.includes("--version"), { stdout: "deno 2.9.8\n" }],
        [({ program, args }) => program === "/bin/deno" && args.includes("check"), { status: 0 }],
        [({ args }) => args.includes("vitest"), { status: 0, stdout: passVitest }],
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
