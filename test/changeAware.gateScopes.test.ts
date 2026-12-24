import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { run as superman } from "../src/cli.ts";
import { cleanAffectedEnv, gitIn } from "./support/affectedEnv.ts";
import { affectedConfig } from "./support/changeModel.ts";
import { nodeHost } from "./support/execHost.ts";
import { commitChange, createGateRepo, type GateRepo, runGate, scopeOf } from "./support/gateRepo.ts";

const repos: GateRepo[] = [];

afterEach(() => {
  for (const repo of repos.splice(0)) repo.dispose();
});

function vitestRun(dir: string): string[] {
  return ["pnpm", "exec", "vitest", "run", dir];
}

const CRITICAL_BOOTSTRAP = `${JSON.stringify({
  quality: {
    mutation: {
      critical: [
        { id: "crit-a", module: "src/a.ts", case: "test/crit-a.test.ts", runner: "vitest" },
        { id: "crit-b", module: "src/b.ts", case: "test/crit-b.mjs", runner: "node-test" },
      ],
    },
  },
})}\n`;

const CRITICAL_ARGVS = [
  [
    "pnpm",
    "exec",
    "vitest",
    "run",
    "--config",
    "vitest.config.ts",
    "--no-cache",
    "--reporter=json",
    "test/crit-a.test.ts",
  ],
  ["node", "--test", "--test-concurrency=1", "test/crit-b.mjs"],
];

function fakeArchgate(report: Record<string, unknown>): string {
  return [
    "#!/bin/sh",
    'if [ "$1" = "--version" ]; then echo 0.61.0; exit 0; fi',
    `printf '%s\\n' '${JSON.stringify(report)}'`,
    "",
  ].join("\n");
}

const CUSTOM_TYPECHECK = ["pnpm", "exec", "tsrs", "--noEmit", "-p", "tsconfig.json"];

const PER_PACKAGE_TYPECHECK_LIST = [
  ["pnpm", "exec", "tsrs", "--noEmit", "-p", "packages/a/tsconfig.json"],
  ["pnpm", "exec", "tsrs", "--noEmit", "-p", "packages/b/tsconfig.json"],
];

function twoTargetRepo(
  extra: Record<string, string> = {},
  tools: Record<string, string> = {},
  overrides: Record<string, unknown> = {},
  typecheck: string[] | string[][] = CUSTOM_TYPECHECK,
): GateRepo {
  const config = affectedConfig({
    globs: [
      { match: "packages/a/**", target: "a-tests", test: vitestRun("packages/a") },
      { match: "packages/b/**", target: "b-tests", test: vitestRun("packages/b") },
    ],
    ...overrides,
  });
  (config.gates as { typecheck: unknown }).typecheck = typecheck;
  const repo = createGateRepo(
    config,
    {
      "packages/a/x.ts": "export const x = 1;\n",
      "packages/b/y.ts": "export const y = 1;\n",
      "test/a.test.ts": "export const ok = true;\n",
      "docs/notes.md": "# notes\n",
      ...extra,
    },
    tools,
  );
  repos.push(repo);
  return repo;
}

const JSCPD_CONFIG = '{"minTokens":50,"minLines":5}\n';
const CLONE_BODY = "export function duplicated(x: number): number {\n  return x + 1;\n}\n".repeat(4);
const G5_SCOPE = {
  mode: "full",
  cache: "eligible",
  reason: "the whole approved corpus and its total-percentage ratchet, irrespective of affected test scope",
  files: ["src/**/*.ts"],
};

function sixLineCloneReport(first: string, second: string): Record<string, unknown> {
  const side = (file: string) => ({
    name: `@ROOT@/${file}`,
    start: 1,
    end: 6,
    startLoc: { line: 1, column: 1, position: 0 },
    endLoc: { line: 6, column: 1, position: 80 },
  });
  const total = {
    clones: 1,
    duplicatedLines: 6,
    duplicatedTokens: 60,
    lines: 24,
    newClones: 0,
    newDuplicatedLines: 0,
    percentage: 25,
    percentageTokens: 37.5,
    sources: 2,
    tokens: 160,
  };
  return {
    duplicates: [
      {
        firstFile: side(first),
        secondFile: side(second),
        format: "typescript",
        fragment: CLONE_BODY.slice(0, 60),
        isNew: false,
        kind: "exact",
        lines: 6,
        tokens: 60,
      },
    ],
    statistics: { detectionDate: "2100-01-01T00:00:00.000Z", formats: { typescript: total }, total },
  };
}

function changedFileConfig() {
  return affectedConfig({
    globs: [{ match: "src/changed.ts", target: "changed-tests", test: vitestRun("src/changed.ts") }],
    links: [],
  });
}

const RECORDED_QUALITY_INPUTS_HASH = "5952a8b7dc745860b17cb713570d98fe5fbb41a1675356cda2c1744f13bec45e";

const CHECKOUT_FREE_SCHEMA = "file:///superman/schema/config.v1.json";

function repoWithApprovedDuplicationBaseline(
  jscpdPct: number,
  files: Record<string, string>,
  report: Record<string, unknown>,
): GateRepo {
  const config = changedFileConfig();
  (config as unknown as { $schema: string }).$schema = CHECKOUT_FREE_SCHEMA;
  const repo = createGateRepo(
    config,
    { ".jscpd.json": JSCPD_CONFIG, ...files },
    { "jscpd-report.json": `${JSON.stringify(report)}\n` },
  );
  repos.push(repo);
  gitIn(repo.cwd, "checkout", "-q", "main");
  const ratchet = { jscpdPct, mutationScore: 0, qualityInputsHash: RECORDED_QUALITY_INPUTS_HASH };
  writeFileSync(join(repo.cwd, "superman.ratchet.json"), `${JSON.stringify(ratchet)}\n`);
  gitIn(repo.cwd, "add", "superman.ratchet.json");
  gitIn(repo.cwd, "commit", "-q", "-m", "approve the duplication baseline");
  const baseSha = gitIn(repo.cwd, "rev-parse", "HEAD");
  gitIn(repo.cwd, "checkout", "-q", "-B", "ticket/demo-13");
  return { ...repo, baseSha };
}

describe("change-aware gate scopes", () => {
  test("with two independent targets only the changed target's tests run, G2 as a whole is never reused, and the receipt lists the skipped target nowhere", async () => {
    const repo = twoTargetRepo();
    commitChange(repo.cwd, { "packages/a/x.ts": "export const x = 2;\n" });

    const run = await runGate(repo, ["pre-pr", "--affected", "--gate", "G2"]);

    expect(run.code, run.stderr).toBe(0);
    expect(run.recorded.filter((argv) => argv.startsWith("pnpm exec vitest run packages/"))).toEqual([
      expect.stringMatching(/^pnpm exec vitest run packages\/a --reporter=json --outputFile /u),
    ]);
    expect(scopeOf(run, "G2")).toMatchObject({
      cache: "never",
      tests: {
        mode: "affected",
        cache: "eligible",
        reason: "conservatively selected test targets",
        targets: ["glob:a-tests"],
        argvs: [vitestRun("packages/a")],
      },
    });
    expect(JSON.stringify(run.receipt)).not.toContain("b-tests");
    expect(JSON.stringify(run.receipt)).not.toContain("packages/b");
  });

  test("a changed file whose ownership evidence was removed forces the full suite and records why, never a narrowed pass", async () => {
    const repo = twoTargetRepo();
    commitChange(repo.cwd, { "packages/c/z.ts": "export const z = 1;\n" });

    const run = await runGate(repo, ["pre-pr", "--affected", "--gate", "G2"]);

    expect(run.code, run.stderr).toBe(0);
    expect(run.recorded.filter((argv) => argv.startsWith("pnpm exec vitest run"))).toEqual([
      expect.stringMatching(/^pnpm exec vitest run --reporter=json --outputFile /u),
    ]);
    expect(scopeOf(run, "G2")).toMatchObject({
      tests: {
        mode: "full",
        cache: "eligible",
        reason: "change model forced full selection: unclaimed non-ignored input: packages/c/z.ts",
        argvs: [["pnpm", "exec", "vitest", "run"]],
      },
    });
  });

  test("removing the dependency edge from a shared file to the tests that read it, or linking it to an undeclared target, forces the full suite", async () => {
    const shared = { "packages/shared/s.ts": "export const s = 1;\n" };
    const change = { "packages/shared/s.ts": "export const s = 2;\n" };
    const vitestRuns = (run: { recorded: string[] }) =>
      run.recorded
        .filter((argv) => argv.startsWith("pnpm exec vitest run"))
        .map((argv) => argv.replace(/ --reporter=json --outputFile \S+$/u, ""));

    const linked = twoTargetRepo(shared, {}, { links: [{ from: "packages/shared/**", to: ["a-tests"] }] });
    commitChange(linked.cwd, change);
    const narrowed = await runGate(linked, ["pre-pr", "--affected", "--gate", "G2"]);
    expect(narrowed.code, narrowed.stderr).toBe(0);
    expect(vitestRuns(narrowed)).toEqual(["pnpm exec vitest run packages/a"]);

    const unlinked = twoTargetRepo(shared);
    commitChange(unlinked.cwd, change);
    const edgeRemoved = await runGate(unlinked, ["pre-pr", "--affected", "--gate", "G2"]);
    expect(edgeRemoved.code, edgeRemoved.stderr).toBe(0);
    expect(vitestRuns(edgeRemoved)).toEqual(["pnpm exec vitest run"]);
    expect(scopeOf(edgeRemoved, "G2")).toMatchObject({
      tests: {
        mode: "full",
        reason: "change model forced full selection: unclaimed non-ignored input: packages/shared/s.ts",
      },
    });

    const misLinked = twoTargetRepo(shared, {}, { links: [{ from: "packages/shared/**", to: ["shared-tests"] }] });
    commitChange(misLinked.cwd, change);
    const incomplete = await runGate(misLinked, ["pre-pr", "--affected", "--gate", "G2"]);
    expect(incomplete.code, incomplete.stderr).toBe(0);
    expect(vitestRuns(incomplete)).toEqual(["pnpm exec vitest run"]);
    expect(scopeOf(incomplete, "G2")).toMatchObject({
      tests: {
        mode: "full",
        reason:
          "change model forced full selection: selected target glob:shared-tests has no executable test or verified typecheck command",
      },
    });
  });

  test("critical cases run fresh beside an empty ordinary selection; with neither, the configured suite runs and the record says so", async () => {
    const critical = twoTargetRepo({
      ".superman/ci/bootstrap.json": CRITICAL_BOOTSTRAP,
      "test/crit-b.mjs": 'import { test } from "node:test";\ntest("critical b", () => {});\n',
    });
    commitChange(critical.cwd, { "docs/notes.md": "# notes v2\n" });

    const docsOnly = await runGate(critical, ["pre-pr", "--affected", "--gate", "G2"]);

    expect(docsOnly.code, docsOnly.stderr).toBe(0);
    expect(docsOnly.recorded.filter((argv) => /^(pnpm exec vitest run|node --test)/u.test(argv)).sort()).toEqual([
      "node --test --test-concurrency=1 test/crit-b.mjs",
      "pnpm exec vitest run --config vitest.config.ts --no-cache --reporter=json test/crit-a.test.ts",
    ]);
    expect(scopeOf(docsOnly, "G2")).toMatchObject({
      tests: { mode: "affected", cache: "eligible", targets: [], argvs: [] },
      critical: {
        mode: "full",
        cache: "never",
        reason: "owner-governed critical cases run fresh outside affected selection",
        targets: ["crit-a", "crit-b"],
        argvs: CRITICAL_ARGVS,
      },
    });

    const bare = twoTargetRepo();
    commitChange(bare.cwd, { "docs/notes.md": "# notes v2\n" });

    const noCritical = await runGate(bare, ["pre-pr", "--affected", "--gate", "G2"]);

    expect(noCritical.code, noCritical.stderr).toBe(0);
    expect(noCritical.recorded.filter((argv) => argv.startsWith("pnpm exec vitest run"))).toEqual([
      expect.stringMatching(/^pnpm exec vitest run --reporter=json --outputFile /u),
    ]);
    expect(scopeOf(noCritical, "G2")).toMatchObject({
      tests: {
        mode: "full",
        cache: "eligible",
        reason: "no ordinary test target or critical case is selected; the configured suite runs",
        argvs: [["pnpm", "exec", "vitest", "run"]],
      },
      critical: { mode: "full", cache: "never", targets: [], argvs: [] },
    });
  });

  test("every critical case the bootstrap policy declares runs fresh beside an empty ordinary selection", async () => {
    const declared = readFileSync(new URL("../.superman/ci/bootstrap.json", import.meta.url), "utf8");
    const cases = (JSON.parse(declared) as { quality: { mutation: { critical: { id: string; case: string }[] } } })
      .quality.mutation.critical;
    expect(cases).toHaveLength(8);
    const repo = twoTargetRepo({
      ".superman/ci/bootstrap.json": declared,
      ".superman/deno-bootstrap/critical/vitest.config.mjs": "export default {};\n",
    });
    commitChange(repo.cwd, { "docs/notes.md": "# notes v2\n" });

    const docsOnly = await runGate(repo, ["pre-pr", "--affected", "--gate", "G2"]);

    expect(docsOnly.code, docsOnly.stderr).toBe(0);
    expect(scopeOf(docsOnly, "G2")).toMatchObject({
      tests: { mode: "affected", targets: [], argvs: [] },
      critical: { mode: "full", cache: "never", targets: cases.map((entry) => entry.id).sort() },
    });
    const twinCases = ".superman/deno-bootstrap/critical/";
    const criticalRuns = docsOnly.recorded.filter((argv) => argv.startsWith("pnpm exec vitest run --config "));
    expect(
      criticalRuns.map((argv) => {
        const words = argv.split(" ");
        return { config: words[5], cached: !words.includes("--no-cache"), case: words.at(-1) };
      }),
    ).toEqual(
      expect.arrayContaining(
        cases.map((entry) => ({
          config: entry.case.startsWith(twinCases) ? `${twinCases}vitest.config.mjs` : "vitest.config.ts",
          cached: false,
          case: entry.case,
        })),
      ),
    );
    expect(criticalRuns).toHaveLength(cases.length);
  });

  test("every critical case a fixture bootstrap policy declares runs fresh beside an empty ordinary selection", async () => {
    const cases = [
      {
        id: "twin-critical-case",
        module: ".superman/deno-bootstrap/raw-gates.ts",
        case: ".superman/deno-bootstrap/critical/raw-gates.critical.test.ts",
        runner: "vitest",
      },
      {
        id: "product-critical-case",
        module: "src/gates/quality.ts",
        case: "test/critical/quality.critical.test.ts",
        runner: "vitest",
      },
    ];
    const fixtureBootstrap = JSON.stringify({
      version: 1,
      quality: {
        duplication: { corpus: "src/**/*.ts", minTokens: 50, minLines: 5 },
        mutation: { scope: ["src/**/*.ts", "!**/*.test.ts"], critical: cases },
      },
    });
    const repo = twoTargetRepo({
      ".superman/ci/bootstrap.json": fixtureBootstrap,
      ".superman/deno-bootstrap/critical/vitest.config.mjs": "export default {};\n",
    });
    commitChange(repo.cwd, { "docs/notes.md": "# notes v2\n" });

    const docsOnly = await runGate(repo, ["pre-pr", "--affected", "--gate", "G2"]);

    expect(docsOnly.code, docsOnly.stderr).toBe(0);
    expect(scopeOf(docsOnly, "G2")).toMatchObject({
      tests: { mode: "affected", targets: [], argvs: [] },
      critical: { mode: "full", cache: "never", targets: cases.map((entry) => entry.id).sort() },
    });
    const twinCases = ".superman/deno-bootstrap/critical/";
    const criticalRuns = docsOnly.recorded.filter((argv) => argv.startsWith("pnpm exec vitest run --config "));
    expect(
      criticalRuns.map((argv) => {
        const words = argv.split(" ");
        return { config: words[5], cached: !words.includes("--no-cache"), case: words.at(-1) };
      }),
    ).toEqual(
      expect.arrayContaining(
        cases.map((entry) => ({
          config: entry.case.startsWith(twinCases) ? `${twinCases}vitest.config.mjs` : "vitest.config.ts",
          cached: false,
          case: entry.case,
        })),
      ),
    );
    expect(criticalRuns).toHaveLength(cases.length);
  });

  test("G1 keeps the full Archgate check under --affected, and a report that evaluated zero rules blocks instead of passing", async () => {
    const tools = {
      "archgate-full": fakeArchgate({ pass: true, total: 20, totalViolations: 0 }),
      "archgate-empty": fakeArchgate({ pass: true, total: 0, totalViolations: 0 }),
    };
    const repo = twoTargetRepo({}, tools);
    commitChange(repo.cwd, { "packages/a/x.ts": "export const x = 2;\n" });
    const bin = (name: string) => join(repo.cwd, "node_modules", ".bin", name);

    const full = await runGate(repo, ["pre-pr", "--affected", "--gate", "G1"], { ARCHGATE_BIN: bin("archgate-full") });

    expect(full.code, full.stderr).toBe(0);
    expect(full.recorded).toContain(`${bin("archgate-full")} check --base HEAD --strict --verbose --output json`);
    expect(scopeOf(full, "G1")).toEqual({
      mode: "full",
      cache: "never",
      reason:
        "archgate check <files> drops rules whose inputs reach beyond their files globs (GEN-001 reads docs/adr/**); the full check runs",
    });

    const empty = await runGate(repo, ["pre-pr", "--affected", "--gate", "G1"], {
      ARCHGATE_BIN: bin("archgate-empty"),
    });

    expect(empty.code).toBe(1);
    expect(empty.receipt.results).toEqual([
      expect.objectContaining({
        gate: "G1",
        status: "fail",
        kind: "incomplete-report",
        reason: "G1: archgate evaluated zero rules; an empty rule scope is not a pass",
      }),
    ]);
  });

  test("a gate the plan never narrows receives its full scope under --affected; G3 runs knip over the whole repository", async () => {
    const repo = twoTargetRepo({ "knip.json": '{"entry":["packages/a/x.ts"]}\n' });
    commitChange(repo.cwd, { "packages/a/x.ts": "export const x = 2;\n" });

    const run = await runGate(repo, ["pre-pr", "--affected", "--gate", "G3"]);

    expect(run.recorded.filter((argv) => argv.startsWith("pnpm exec knip")).sort()).toEqual([
      "pnpm exec knip --no-progress --reporter json",
      "pnpm exec knip --version",
    ]);
    expect(scopeOf(run, "G3")).toEqual({ mode: "full", cache: "eligible", reason: "knip checks the whole repository" });
  });

  test("a force-full trigger under --affected runs G2 with the same full argv as a run without --affected, and records why", async () => {
    const repo = twoTargetRepo({ "pnpm-lock.yaml": "lockfileVersion: 9\n" });
    commitChange(repo.cwd, { "packages/a/x.ts": "export const x = 2;\n", "pnpm-lock.yaml": "lockfileVersion: 10\n" });
    const g2Argvs = (run: { recorded: string[] }) =>
      run.recorded
        .filter((argv) => argv.startsWith("pnpm exec"))
        .map((argv) => argv.replace(/ --outputFile \S+/u, ""))
        .sort();

    const forced = await runGate(repo, ["pre-pr", "--affected", "--gate", "G2"]);
    const plain = await runGate(repo, ["pre-pr", "--gate", "G2"]);

    expect(forced.code, forced.stderr).toBe(0);
    expect(g2Argvs(forced)).toEqual([
      "pnpm exec tsrs --noEmit -p tsconfig.json",
      "pnpm exec vitest run --reporter=json",
    ]);
    expect(g2Argvs(forced)).toEqual(g2Argvs(plain));
    const reason = "change model forced full selection: lockfile or toolchain pin changed: pnpm-lock.yaml";
    expect(scopeOf(forced, "G2")).toMatchObject({
      tests: { mode: "full", cache: "eligible", reason, argvs: [["pnpm", "exec", "vitest", "run"]] },
      typecheck: { mode: "full", cache: "eligible", reason, argvs: [CUSTOM_TYPECHECK] },
    });
  });

  test("a full typecheck configured as a list of commands runs every command, with or without --affected, and records them all", async () => {
    const repo = twoTargetRepo({ "pnpm-lock.yaml": "lockfileVersion: 9\n" }, {}, {}, PER_PACKAGE_TYPECHECK_LIST);
    commitChange(repo.cwd, { "packages/a/x.ts": "export const x = 2;\n", "pnpm-lock.yaml": "lockfileVersion: 10\n" });
    const typecheckArgvs = (run: { recorded: string[] }) =>
      run.recorded.filter((argv) => argv.startsWith("pnpm exec tsrs")).sort();

    const forced = await runGate(repo, ["pre-pr", "--affected", "--gate", "G2"]);
    const plain = await runGate(repo, ["pre-pr", "--gate", "G2"]);

    expect(forced.code, forced.stderr).toBe(0);
    expect(typecheckArgvs(forced)).toEqual([
      "pnpm exec tsrs --noEmit -p packages/a/tsconfig.json",
      "pnpm exec tsrs --noEmit -p packages/b/tsconfig.json",
    ]);
    expect(typecheckArgvs(plain)).toEqual(typecheckArgvs(forced));
    expect(scopeOf(forced, "G2")).toMatchObject({ typecheck: { mode: "full", argvs: PER_PACKAGE_TYPECHECK_LIST } });
  });

  test("a typecheck fallback records, prints and runs the whole configured list of typecheck commands", async () => {
    const repo = twoTargetRepo({}, {}, {}, PER_PACKAGE_TYPECHECK_LIST);
    commitChange(repo.cwd, { "packages/a/x.ts": "export const x = 2;\n" });

    const run = await runGate(repo, ["pre-pr", "--affected", "--gate", "G2"]);

    expect(run.code, run.stderr).toBe(0);
    expect(run.receipt.affected).toMatchObject({ typecheckFallback: { command: PER_PACKAGE_TYPECHECK_LIST } });
    expect(scopeOf(run, "G2")).toMatchObject({ typecheck: { mode: "full", argvs: PER_PACKAGE_TYPECHECK_LIST } });
    expect(run.recorded.filter((argv) => argv.startsWith("pnpm exec tsrs")).sort()).toEqual([
      "pnpm exec tsrs --noEmit -p packages/a/tsconfig.json",
      "pnpm exec tsrs --noEmit -p packages/b/tsconfig.json",
    ]);
    const summary = await superman(["affected", "--base", repo.baseSha], {
      cwd: repo.cwd,
      host: nodeHost(),
      env: cleanAffectedEnv(),
    });
    expect(summary.stderr).toBe("");
    expect(summary.stdout).toContain(
      "typecheckFallback: pnpm exec tsrs --noEmit -p packages/a/tsconfig.json; pnpm exec tsrs --noEmit -p packages/b/tsconfig.json (",
    );
  });

  test("under --affected, G5 measures the whole approved corpus, including a changed-file clone of an unchanged file no selected test covers", async () => {
    const repo = createGateRepo(
      changedFileConfig(),
      { ".jscpd.json": JSCPD_CONFIG, "src/unchanged.ts": CLONE_BODY },
      { "jscpd-report.json": `${JSON.stringify(sixLineCloneReport("src/changed.ts", "src/unchanged.ts"))}\n` },
    );
    repos.push(repo);
    commitChange(repo.cwd, { "src/changed.ts": CLONE_BODY });

    const run = await runGate(repo, ["pre-pr", "--affected", "--gate", "G5"]);

    expect(run.receipt.affected).toMatchObject({ mode: "affected", targets: [{ id: "glob:changed-tests" }] });
    expect(run.recorded).toContainEqual(
      expect.stringMatching(/ jscpd .* \.\/src\/changed\.ts \.\/src\/unchanged\.ts$/u),
    );
    expect(run.code, run.stderr).toBe(0);
    expect(run.receipt.results).toEqual([
      expect.objectContaining({
        gate: "G5",
        status: "pass",
        metrics: { jscpdPct: 25, clones: 1, sources: 2 },
        evidence: { scope: G5_SCOPE },
      }),
    ]);
  });

  test("under --affected, that clone fails G5 against the approved total, and so does a total-percentage regression that adds no clone", async () => {
    const cloned = repoWithApprovedDuplicationBaseline(
      0,
      { "src/unchanged.ts": CLONE_BODY },
      sixLineCloneReport("src/changed.ts", "src/unchanged.ts"),
    );
    commitChange(cloned.cwd, { "src/changed.ts": CLONE_BODY });
    const regressed = repoWithApprovedDuplicationBaseline(
      20,
      { "src/a.ts": CLONE_BODY, "src/b.ts": CLONE_BODY, "src/changed.ts": "export const clean = 1;\n" },
      sixLineCloneReport("src/a.ts", "src/b.ts"),
    );
    commitChange(regressed.cwd, {}, ["src/changed.ts"]);

    for (const [repo, approved] of [
      [cloned, 0],
      [regressed, 20],
    ] as const) {
      const run = await runGate(repo, ["pre-pr", "--affected", "--gate", "G5"]);

      expect(run.receipt.affected).toMatchObject({ mode: "affected", targets: [{ id: "glob:changed-tests" }] });
      expect(run.code).toBe(1);
      expect(run.receipt.results).toEqual([
        expect.objectContaining({
          gate: "G5",
          status: "fail",
          kind: "policy-refusal",
          reason: `G5: full-corpus duplication regression 25% > approved ${approved}%`,
          evidence: { scope: G5_SCOPE },
        }),
      ]);
    }
  });

  test("under --affected, a scan that reports part of the corpus without its below-floor evidence blocks G5", async () => {
    const total = {
      clones: 0,
      duplicatedLines: 0,
      duplicatedTokens: 0,
      lines: 12,
      newClones: 0,
      newDuplicatedLines: 0,
      percentage: 0,
      percentageTokens: 0,
      sources: 1,
      tokens: 80,
    };
    const partial = {
      duplicates: [],
      statistics: { detectionDate: "2100-01-01T00:00:00.000Z", formats: { typescript: total }, total },
    };
    const repo = createGateRepo(
      changedFileConfig(),
      { ".jscpd.json": JSCPD_CONFIG, "src/unchanged.ts": CLONE_BODY },
      { "jscpd-report.json": `${JSON.stringify(partial)}\n` },
    );
    repos.push(repo);
    commitChange(repo.cwd, { "src/changed.ts": "export const changed = 1;\n" });

    const run = await runGate(repo, ["pre-pr", "--affected", "--gate", "G5"]);

    expect(run.receipt.affected).toMatchObject({ mode: "affected", targets: [{ id: "glob:changed-tests" }] });
    expect(run.code).toBe(1);
    expect(run.receipt.results).toEqual([
      expect.objectContaining({
        gate: "G5",
        status: "fail",
        kind: "incomplete-report",
        reason: "G5: missing jscpd complexity control report",
        evidence: { scope: G5_SCOPE },
      }),
    ]);
  });

  test("a narrowed G2 still type-checks every product source under Deno and records the full Deno and coverage scopes", async () => {
    const config = affectedConfig({
      globs: [
        { match: "src/a.ts", target: "a-tests", test: vitestRun("test/a.test.ts") },
        { match: "src/b.ts", target: "b-tests", test: vitestRun("test/b.test.ts") },
      ],
    });
    const deno = ["#!/bin/sh", 'if [ "$1" = "--version" ]; then echo "deno 2.9.8"; fi', "exit 0", ""].join("\n");
    const repo = createGateRepo(
      config,
      {
        "src/a.ts": "export const a = 1;\n",
        "src/b.ts": "export const b = 1;\n",
        "test/a.test.ts": "export const ok = true;\n",
        "test/b.test.ts": "export const ok = true;\n",
      },
      { deno },
    );
    repos.push(repo);
    commitChange(repo.cwd, { "src/a.ts": "export const a = 2;\n" });
    const denoBin = join(repo.cwd, "node_modules", ".bin", "deno");

    const run = await runGate(repo, ["pre-pr", "--affected", "--gate", "G2"], { SUPERMAN_DENO_BIN: denoBin });

    expect(run.code, run.stderr).toBe(0);
    expect(run.recorded.filter((argv) => argv.startsWith("pnpm exec vitest run test/"))).toEqual([
      expect.stringMatching(/^pnpm exec vitest run test\/a\.test\.ts /u),
    ]);
    expect(run.recorded).toContainEqual(
      expect.stringMatching(new RegExp(`^${denoBin} check .* src/a\\.ts src/b\\.ts$`, "u")),
    );
    expect(scopeOf(run, "G2")).toMatchObject({
      tests: { mode: "affected", targets: ["glob:a-tests"] },
      denoCheck: {
        mode: "full",
        cache: "eligible",
        reason: "the supplemental deno check of the entry graph covers every product source",
      },
      coverage: {
        mode: "full",
        cache: "never",
        reason: "complete combined coverage inventory, never narrowed to selected tests; bootstrap reuse is off",
      },
    });
  });
});
