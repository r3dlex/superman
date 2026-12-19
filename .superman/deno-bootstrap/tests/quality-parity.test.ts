// Process suite covering remaining operational branches in `.superman/deno-bootstrap/quality.ts`.
//
// Exercises `scanTokens`/`sourceUnits` syntax coverage, changed-hunks existing-file
// overlap and non-blocking recording, critical survivor introduction, comparable-scope
// regression, corpus/nightly lane, ratchet tightening, over-budget baseline refresh
// routing, and G5 jscpd / G6 policy validation under real Deno execution.
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { type TestContext, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { fixture, fixtureEnvironment, forgeRunEnv, runOwned } from "../../ci/raw-fixture.ts";
import { DENO_LAUNCH_FLAGS, DENO_PERMISSIONS } from "../exec.ts";
import type { strykerTimeoutPolicy } from "../quality.ts";

const repository = realpathSync(resolve(dirname(fileURLToPath(import.meta.url)), "../../.."));
const denoRoot = realpathSync(join(repository, ".superman/deno-bootstrap"));
const rawEntry = join(denoRoot, "raw-gates.ts");
const isolated = fixtureEnvironment();

function explicitDeno(): string {
  const binary = process.env.SUPERMAN_DENO_BIN;
  if (!binary) throw new Error("explicit Deno path is required");
  if (binary === process.execPath) throw new Error("Node is not a Deno launch fallback");
  return binary;
}

function formatRunDiagnostic(
  res: { status: number | null; signal: NodeJS.Signals | null; errorCode: string | null; output: string },
  label?: string,
): string {
  const header = `status=${String(res.status)} signal=${String(res.signal)} error.code=${String(res.errorCode)}`;
  const body = res.output.trim() ? `\n${res.output}` : " output=<empty>";
  return label ? `${label}: ${header}${body}` : `${header}${body}`;
}

function denoChildEnv(root: string, branch: string, extra: Record<string, string | undefined> = {}) {
  return {
    ...isolated,
    PATH: `${join(root, ".tools")}${delimiter}${isolated.PATH}`,
    HEAD_REF: branch,
    NODE_TEST_CONTEXT: undefined,
    SUPERMAN_DENO_BIN: explicitDeno(),
    ...(process.env.DENO_COVERAGE_DIR ? { DENO_COVERAGE_DIR: process.env.DENO_COVERAGE_DIR } : {}),
    ...(process.env.DENO_DIR ? { DENO_DIR: process.env.DENO_DIR } : {}),
    ...extra,
  };
}

function runDenoRaw(
  repo: { root: string },
  args: string[],
  branch: string,
  extra: Record<string, string | undefined> = {},
) {
  const receiptPath = join(repo.root, ".git", "receipt-deno-quality.json");
  rmSync(receiptPath, { force: true });
  const res = runOwned(
    explicitDeno(),
    ["run", ...DENO_LAUNCH_FLAGS, ...DENO_PERMISSIONS, rawEntry, ...args, "--receipt", receiptPath],
    {
      cwd: repo.root,
      env: denoChildEnv(repo.root, branch, extra),
      encoding: "utf8",
      shell: false,
      timeout: 300_000,
    },
  );
  return {
    status: res.status,
    signal: res.signal,
    errorCode: (res.error as NodeJS.ErrnoException | undefined)?.code ?? null,
    output: `${res.stdout ?? ""}${res.stderr ?? ""}`,
    receipt: existsSync(receiptPath) ? JSON.parse(readFileSync(receiptPath, "utf8")) : undefined,
  };
}

function assertTrimmedMutants(mutants: unknown, label: string): asserts mutants is Record<string, unknown>[] {
  assert.ok(Array.isArray(mutants), `expected ${label} array`);
  assert.equal(
    mutants.some((mutant) => {
      const entry = mutant as Record<string, unknown>;
      return entry.status === "Killed" && !entry.disposition && !entry.namedFault;
    }),
    false,
    `ordinary Killed mutants must be omitted from ${label}`,
  );
}

function assertTrimmedSummary(
  summary: Record<string, unknown> | undefined,
  label: string,
): asserts summary is Record<string, unknown> & {
  counts: Record<string, number>;
  totalMutants: number;
  mutationScore: number;
  mutants: Record<string, unknown>[];
} {
  assert.ok(summary, `expected ${label} summary`);
  assertTrimmedMutants(summary.mutants, `${label}.mutants`);
  assert.ok(Array.isArray(summary.files), `${label} must preserve files`);
  assert.equal(typeof summary.mutationScore, "number", `${label} must preserve mutationScore`);
  assert.equal(typeof summary.totalMutants, "number", `${label} must preserve totalMutants`);
  assert.equal(typeof summary.excluded, "number", `${label} must preserve excluded`);
  assert.ok(summary.counts && typeof summary.counts === "object", `${label} must preserve counts`);
  assert.ok(Array.isArray(summary.survivors), `${label} must preserve survivors`);
  assert.equal(summary.restored, true, `${label} must preserve restored`);
}

function runDenoGate(
  repo: { root: string },
  gate: string,
  branch: string,
  args: string[] = [],
  extra: Record<string, string | undefined> = {},
) {
  return runDenoRaw(repo, ["--gate", gate, ...args], branch, extra);
}

function qualityFixture(
  t: TestContext,
  files: Record<string, string>,
  options: {
    branch?: string;
    mutationPolicy?: Record<string, unknown>;
    extraPolicies?: Record<string, string>;
  } = {},
) {
  const branch = options.branch ?? "ticket/demo-01";
  const repo = fixture(t, branch);
  for (const file of [".jscpd.json", "stryker.config.json", "vitest.config.stryker.ts", "pnpm-lock.yaml", ".npmrc"])
    repo.write(file, readFileSync(join(repository, file), "utf8"));
  const config = JSON.parse(readFileSync(join(repo.root, ".superman/ci/bootstrap.json"), "utf8"));
  config.policyInputs.push(
    ".jscpd.json",
    "stryker.config.json",
    "vitest.config.stryker.ts",
    ...Object.keys(options.extraPolicies ?? {}),
  );
  config.quality = {
    duplication: { corpus: "src/**/*.ts", minTokens: 50, minLines: 5 },
    mutation: { scope: ["src/**/*.ts", "!**/*.test.ts"], ...(options.mutationPolicy ?? {}) },
  };
  repo.write(".superman/ci/bootstrap.json", JSON.stringify(config));
  for (const [file, content] of Object.entries(options.extraPolicies ?? {})) repo.write(file, content);
  const pkg = JSON.parse(readFileSync(join(repository, "package.json"), "utf8"));
  repo.write(
    "package.json",
    JSON.stringify({
      name: "quality-parity-fixture",
      type: "module",
      packageManager: pkg.packageManager,
      engines: pkg.engines,
      devDependencies: pkg.devDependencies,
    }),
  );
  repo.write(".gitignore", "node_modules\n.tools/\n.superman-ci/\n.stryker-tmp/\nstryker-setup-*.js\n");
  rmSync(join(repo.root, "src/value.ts"));
  if (branch.startsWith("spec/")) {
    for (const [file, content] of Object.entries(files)) repo.write(file, content);
    repo.commit();
    repo.git("update-ref", "refs/remotes/origin/main", "HEAD");
  } else {
    repo.commit();
    repo.git("update-ref", "refs/remotes/origin/main", "HEAD");
    for (const [file, content] of Object.entries(files)) repo.write(file, content);
    repo.commit();
  }
  return repo;
}

test("Deno G6 source-unit scanner handles comments, templates, regexes, return types, methods, and arrows", (t) => {
  const repo = qualityFixture(t, {
    "src/syntax.ts": `// leading line comment
/* block comment */
export function labeled(n: number): { ok: boolean; text: string } {
  const pattern = /^[a-z]+$/u;
  const tag = \`val=\${n > 0 ? "pos" : "neg"}\\n\`;
  return { ok: pattern.test("abc") && n > 0, text: tag };
}
export class Box {
  compute(x: number): number {
    return x + 1;
  }
}
export const dbl = (x: number): number => {
  return x * 2;
};
export const id = (x: number) => {
  return x;
};
`,
    "test/syntax.test.ts": `import { expect, test } from "vitest";
import { Box, dbl, id, labeled } from "../src/syntax.ts";
test("syntax", () => {
  expect(labeled(1)).toEqual({ ok: true, text: "val=pos\\n" });
  expect(labeled(0)).toEqual({ ok: false, text: "val=neg\\n" });
  expect(new Box().compute(2)).toBe(3);
  expect(dbl(3)).toBe(6);
  expect(id(4)).toBe(4);
});
`,
  });
  const res = runDenoGate(repo, "G6", "ticket/demo-01");
  assert.equal(res.status, 0, formatRunDiagnostic(res));
  assert.equal(res.receipt?.results?.[0]?.status, "pass", formatRunDiagnostic(res));
});

test("Deno G6 changed-hunks lane handles existing-file overlap, non-blocking recording, deletion-only, no-change n/a, and relocation refusal", (t) => {
  const repo = qualityFixture(
    t,
    {
      "src/calc.ts": [
        "export function keep(x: number) {",
        "  return x > 0 ? 1 : 0;",
        "}",
        "export function target(y: number) {",
        "  return y + 1;",
        "}",
        "",
      ].join("\n"),
      "test/calc.test.ts":
        "import { expect, test } from 'vitest'; import { keep, target } from '../src/calc.ts'; test('calc', () => { expect(keep(2)).toBe(1); expect(target(1)).toBe(2); });\n",
    },
    { mutationPolicy: { pullRequestSelection: "changed-hunks", budget: 20 } },
  );
  // Unproposed !baseline + slowLane -> n/a
  const unproposedSlow = runDenoGate(repo, "G6", "ticket/demo-01", ["--mutation-lane", "slow"]);
  assert.equal(unproposedSlow.status, 0, formatRunDiagnostic(unproposedSlow));
  assert.equal(unproposedSlow.receipt?.results?.[0]?.status, "n/a", formatRunDiagnostic(unproposedSlow));
  assert.match(String(unproposedSlow.receipt?.results?.[0]?.reason ?? ""), /no changed-line selection/u);

  // Measure base and commit ratchet on origin/main
  const init = runDenoGate(repo, "G6", "ticket/demo-01");
  assert.equal(init.status, 0, formatRunDiagnostic(init));
  const denoHash = init.receipt?.results?.[0]?.evidence?.qualityInputsHash as string;
  const initScore = init.receipt?.results?.[0]?.metrics?.mutationScore as number;
  const initCounts = init.receipt?.results?.[0]?.metrics?.counts as Record<string, number> | undefined;
  const initMutants = init.receipt?.results?.[0]?.evidence?.mutants;
  assert.ok((initCounts?.Killed ?? 0) > 0, "expected killed mutants counted in initialization metrics");
  assertTrimmedMutants(initMutants, "initialization evidence.mutants");
  assert.ok(initMutants.length > 0, "expected non-Killed survivor retained in initialization evidence.mutants");
  repo.write(
    "superman.ratchet.json",
    JSON.stringify({ jscpdPct: 0, mutationScore: initScore, qualityInputsHash: denoHash }),
  );
  repo.commit();
  repo.git("update-ref", "refs/remotes/origin/main", "HEAD");

  // 1. No changed source -> n/a on fast and slow lanes
  repo.write("README.md", "docs only\n");
  repo.commit();
  const noChangeFast = runDenoGate(repo, "G6", "ticket/demo-01", ["--mutation-lane", "fast"]);
  assert.equal(noChangeFast.receipt?.results?.[0]?.status, "n/a", formatRunDiagnostic(noChangeFast));
  const noChangeSlow = runDenoGate(repo, "G6", "ticket/demo-01", ["--mutation-lane", "slow"]);
  assert.equal(noChangeSlow.receipt?.results?.[0]?.status, "n/a", formatRunDiagnostic(noChangeSlow));

  // 2. Modify target() with killed line while keep() still has untouched survivor -> passes & records non-blocking survivor
  repo.write(
    "src/calc.ts",
    [
      "export function keep(x: number) {",
      "  return x > 0 ? 1 : 0;",
      "}",
      "export function target(y: number) {",
      "  return y + 2;",
      "}",
      "",
    ].join("\n"),
  );
  repo.write(
    "test/calc.test.ts",
    "import { expect, test } from 'vitest'; import { keep, target } from '../src/calc.ts'; test('calc', () => { expect(keep(2)).toBe(1); expect(target(1)).toBe(3); });\n",
  );
  repo.commit();
  const changedOk = runDenoGate(repo, "G6", "ticket/demo-01", ["--mutation-lane", "fast"]);
  assert.equal(changedOk.status, 0, formatRunDiagnostic(changedOk));
  const comp = changedOk.receipt?.results?.[0]?.metrics?.comparison as {
    candidate?: Record<string, unknown>;
    blocking?: number;
    recorded?: unknown[];
  };
  assert.ok((comp?.blocking ?? 0) > 0, "expected blocking mutants on added line");
  assert.ok((comp?.recorded?.length ?? 0) > 0, "expected untouched survivors recorded outside added line");
  assertTrimmedSummary(comp?.candidate, "comparison.candidate");
  assert.ok((comp.candidate.counts.Killed ?? 0) > 0, "expected Killed count preserved in comparison.candidate");
  assert.ok(comp.candidate.totalMutants > 0, "expected totalMutants preserved in comparison.candidate");
  assert.ok(comp.candidate.mutants.length > 0, "expected non-Killed survivor retained in comparison.candidate.mutants");

  // 3. In-budget changed-hunks under --mutation-lane slow -> n/a
  const slowWithin = runDenoGate(repo, "G6", "ticket/demo-01", ["--mutation-lane", "slow"]);
  assert.equal(slowWithin.status, 0, formatRunDiagnostic(slowWithin));
  assert.equal(slowWithin.receipt?.results?.[0]?.status, "n/a", formatRunDiagnostic(slowWithin));

  // 4. Deletion-only change -> no mutant overlaps an added line -> pass with 0 blocking
  repo.git("switch", "--quiet", "-c", "ticket/demo-01-del", "origin/main");
  repo.write("src/calc.ts", ["export function keep(x: number) {", "  return x > 0 ? 1 : 0;", "}", ""].join("\n"));
  repo.commit();
  const delOnly = runDenoGate(repo, "G6", "ticket/demo-01", ["--mutation-lane", "fast"], {
    HEAD_REF: "ticket/demo-01",
  });
  // Running on branch ticket/demo-01-del requires branch to match HEAD_REF, so switch back to ticket/demo-01
  assert.equal(delOnly.status, 1, formatRunDiagnostic(delOnly));
  assert.match(delOnly.output, /HEAD_REF does not match the local branch/u);
  repo.git("switch", "--quiet", "ticket/demo-01");
  repo.git("reset", "--hard", "origin/main");
  repo.write("src/calc.ts", ["export function keep(x: number) {", "  return x > 0 ? 1 : 0;", "}", ""].join("\n"));
  repo.commit();
  const delPass = runDenoGate(repo, "G6", "ticket/demo-01", ["--mutation-lane", "fast"]);
  assert.equal(delPass.status, 0, formatRunDiagnostic(delPass));
  assert.match(String(delPass.receipt?.results?.[0]?.reason ?? ""), /no mutant overlaps an added line/u);

  // 5. Removing existing file and adding a new file -> ambiguous scope relocation refused
  repo.git("reset", "--hard", "origin/main");
  rmSync(join(repo.root, "src/calc.ts"));
  repo.write("src/relocated.ts", "export const r = 1;\n");
  repo.commit();
  const reloc = runDenoGate(repo, "G6", "ticket/demo-01");
  assert.equal(reloc.status, 1, formatRunDiagnostic(reloc));
  assert.match(reloc.output, /ambiguous mutation scope relocation/u);
});

test("Deno G6 compares comparable scope, detects introduced critical survivors, verifies tightening, and runs corpus nightly", (t) => {
  const campaign = JSON.stringify({
    version: 1,
    root: "src",
    groups: [
      {
        id: "crit-group",
        case: "test/crit.test.ts",
        name: "crit",
        platform: "canonical-linux-x64",
        spans: [{ module: "crit.ts", anchor: "x > 0" }],
      },
    ],
  });
  const repo = qualityFixture(
    t,
    {
      "src/crit.ts": "export function check(x: number) { return x > 0 ? 1 : 0; }\n",
      "test/crit.test.ts":
        "import { expect, test } from 'vitest'; import { check } from '../src/crit.ts'; test('crit', () => { expect(check(1)).toBe(1); expect(check(0)).toBe(0); expect(check(-1)).toBe(0); });\n",
    },
    {
      mutationPolicy: {
        critical: [{ id: "crit-group", module: "src/crit.ts", case: "test/crit.test.ts", runner: "vitest" }],
      },
      extraPolicies: { ".superman/ci/critical-campaign.json": campaign },
    },
  );
  const init = runDenoGate(repo, "G6", "ticket/demo-01");
  assert.equal(init.status, 0, formatRunDiagnostic(init));
  const hash = init.receipt?.results?.[0]?.evidence?.qualityInputsHash as string;
  const score = init.receipt?.results?.[0]?.metrics?.mutationScore as number;
  repo.write("superman.ratchet.json", JSON.stringify({ jscpdPct: 0, mutationScore: score, qualityInputsHash: hash }));
  repo.commit();
  repo.git("update-ref", "refs/remotes/origin/main", "HEAD");

  // 1. Touching test/crit.test.ts to weaken assertion -> comparable-scope / critical survivor refusal
  repo.write(
    "test/crit.test.ts",
    "import { expect, test } from 'vitest'; import { check } from '../src/crit.ts'; test('crit', () => { expect(check(1)).toBe(1); expect(check(-1)).toBe(0); });\n",
  );
  repo.commit();
  const weakCrit = runDenoGate(repo, "G6", "ticket/demo-01");
  assert.equal(weakCrit.status, 1, formatRunDiagnostic(weakCrit));
  assert.match(weakCrit.output, /unresolved mandatory critical outcome|introduced critical survivor/u);

  // 2. Comparable-scope regression on non-critical file + passing update + ratchet tightening refusal
  repo.git("reset", "--hard", "origin/main");
  repo.write("src/other.ts", "export function add(a: number) { return a + 1; }\n");
  repo.write(
    "test/other.test.ts",
    "import { expect, test } from 'vitest'; import { add } from '../src/other.ts'; test('add', () => expect(add(1)).toBe(2));\n",
  );
  repo.commit();
  const addedInit = runDenoGate(repo, "G6", "ticket/demo-01");
  assert.equal(addedInit.status, 0, formatRunDiagnostic(addedInit));
  assert.match(String(addedInit.receipt?.results?.[0]?.reason ?? ""), /new files have measured initialization/u);
  const addedInitMetrics = addedInit.receipt?.results?.[0]?.metrics?.initialization as
    | Record<string, unknown>
    | undefined;
  assertTrimmedSummary(addedInitMetrics, "metrics.initialization");
  assert.ok((addedInitMetrics.counts.Killed ?? 0) > 0);

  // Make origin/main include other.ts too, then regress other.ts and run nightly corpus
  repo.write("superman.ratchet.json", JSON.stringify({ jscpdPct: 0, mutationScore: 80, qualityInputsHash: hash }));
  repo.commit();
  repo.git("update-ref", "refs/remotes/origin/main", "HEAD");

  // Regress other.ts (add uncovered branch)
  repo.write("src/other.ts", "export function add(a: number) { return a > 0 ? a + 1 : a - 1; }\n");
  repo.commit();
  const regressed = runDenoGate(repo, "G6", "ticket/demo-01");
  assert.equal(regressed.status, 1, formatRunDiagnostic(regressed));
  assert.match(regressed.output, /comparable-scope mutation regression/u);

  // Tightening to actual score (100) passes
  repo.git("reset", "--hard", "origin/main");
  repo.write("superman.ratchet.json", JSON.stringify({ jscpdPct: 0, mutationScore: 100, qualityInputsHash: hash }));
  repo.commit();
  const tightenOk = runDenoGate(repo, "G6", "ticket/demo-01");
  assert.equal(tightenOk.status, 0, formatRunDiagnostic(tightenOk));
  assert.match(String(tightenOk.receipt?.results?.[0]?.reason ?? ""), /ratchet tightening measured/u);
  const tightenMetrics = tightenOk.receipt?.results?.[0]?.metrics?.ratchetTightening as
    | Record<string, unknown>
    | undefined;
  assertTrimmedSummary(tightenMetrics, "metrics.ratchetTightening");
  assert.equal(tightenMetrics.mutationScore, 100);

  // Corpus (nightly) lane over whole scope on main
  repo.git("switch", "--quiet", "-C", "main", "HEAD");
  repo.write("README.md", "nightly advance\n");
  const mainHead = repo.commit();
  const baseSha = repo.git("rev-parse", "origin/main").trim();
  const driverDir = realpathSync(mkdtempSync(join(tmpdir(), "superman-deno-corpus-")));
  t.after(() => rmSync(driverDir, { recursive: true, force: true }));
  const driver = join(driverDir, "corpus.ts");
  writeFileSync(
    driver,
    `import { qualityGate } from ${JSON.stringify(pathToFileURL(join(denoRoot, "quality.ts")).href)};
const res = await qualityGate("G6", ${JSON.stringify(repo.root)}, ${JSON.stringify(baseSha)}, ${JSON.stringify(mainHead)}, Deno.env.toObject(), { mutation: "corpus" });
console.log(JSON.stringify(res));
`,
  );
  const corpusRes = runOwned(explicitDeno(), ["run", ...DENO_LAUNCH_FLAGS, ...DENO_PERMISSIONS, driver], {
    cwd: repo.root,
    env: denoChildEnv(repo.root, "main", forgeRunEnv(repo.root, "schedule", "main")),
    encoding: "utf8",
    shell: false,
    timeout: 300_000,
  });
  const corpusDiag = formatRunDiagnostic({
    status: corpusRes.status,
    signal: corpusRes.signal,
    errorCode: (corpusRes.error as NodeJS.ErrnoException | undefined)?.code ?? null,
    output: `${corpusRes.stdout ?? ""}${corpusRes.stderr ?? ""}`,
  });
  assert.equal(corpusRes.status, 0, corpusDiag);
  const corpusOut = JSON.parse(corpusRes.stdout.trim().split("\n").at(-1) ?? "") as {
    status?: string;
    metrics?: {
      comparison?: { base?: Record<string, unknown>; candidate?: Record<string, unknown> };
    };
  };
  assert.equal(corpusOut.status, "pass", corpusDiag);
  assertTrimmedSummary(corpusOut.metrics?.comparison?.base, "corpus comparison.base");
  assertTrimmedSummary(corpusOut.metrics?.comparison?.candidate, "corpus comparison.candidate");
});

test("Deno G5 jscpd and G6 policy/baseline preflight enforce pins, profiles, clones, forged metrics, and over-budget refreshes", (t) => {
  // G5 jscpd profile refusals and duplication regression
  const dupBody = Array.from({ length: 12 }, (_, i) => `  const v${i} = input * ${i + 2} + ${i + 1};`).join("\n");
  const dupFile = `export function calc(input: number): number {\n${dupBody}\n  return v0 + v1 + v2 + v3 + v4 + v5 + v6 + v7 + v8 + v9 + v10 + v11;\n}\n`;
  const g5Repo = qualityFixture(t, { "src/a.ts": dupFile, "src/b.ts": dupFile });
  // First measure baseline G5 (clone present -> jscpdPct > 0)
  const g5Init = runDenoGate(g5Repo, "G5", "ticket/demo-01");
  assert.equal(g5Init.status, 0, formatRunDiagnostic(g5Init));
  const g5Hash = g5Init.receipt?.results?.[0]?.evidence?.qualityInputsHash as string;
  const pct = g5Init.receipt?.results?.[0]?.metrics?.jscpdPct as number;
  assert.ok(pct > 0, `expected clone duplication > 0, got ${pct}`);

  // Missing ratchet on spec branch with existing base sources refused
  g5Repo.git("update-ref", "refs/remotes/origin/main", "HEAD");
  g5Repo.git("switch", "--quiet", "-c", "spec/g5-check");
  assert.match(
    runDenoGate(g5Repo, "G5", "spec/g5-check").output,
    /reviewed superman\.ratchet\.json is missing; first-source baseline follow-up required/u,
  );

  // Forged proposed.jscpdPct refused
  g5Repo.write("superman.ratchet.json", JSON.stringify({ jscpdPct: 0, mutationScore: 100, qualityInputsHash: g5Hash }));
  g5Repo.commit();
  const forgedG5 = runDenoGate(g5Repo, "G5", "spec/g5-check");
  assert.equal(forgedG5.status, 1, formatRunDiagnostic(forgedG5));
  assert.match(forgedG5.output, /forged baseline metric; recorded jscpdPct/u);

  // Duplication regression against recorded 0% baseline on ticket branch
  const g5Reg = qualityFixture(t, { "src/a.ts": "export const a = 1;\n" });
  const r0 = runDenoGate(g5Reg, "G5", "ticket/demo-01");
  const r0Hash = r0.receipt?.results?.[0]?.evidence?.qualityInputsHash as string;
  g5Reg.write("superman.ratchet.json", JSON.stringify({ jscpdPct: 0, mutationScore: 100, qualityInputsHash: r0Hash }));
  g5Reg.commit();
  g5Reg.git("update-ref", "refs/remotes/origin/main", "HEAD");
  g5Reg.write("src/a.ts", dupFile);
  g5Reg.write("src/b.ts", dupFile);
  g5Reg.commit();
  const regG5 = runDenoGate(g5Reg, "G5", "ticket/demo-01");
  assert.equal(regG5.status, 1, formatRunDiagnostic(regG5));
  assert.match(regG5.output, /duplication regression/u);

  // .jscpd.json profile refusals (threshold, ignore, wrong minTokens)
  for (const [label, profile, expected] of [
    ["threshold", { minTokens: 50, minLines: 5, threshold: 5 }, /must not own a duplication threshold/u],
    ["ignore", { minTokens: 50, minLines: 5, ignore: ["src/**"] }, /must not ignore sources/u],
    ["wrong floors", { minTokens: 10, minLines: 5 }, /does not declare the reviewed clone floors/u],
  ] as const) {
    const pRepo = qualityFixture(t, {});
    pRepo.write(".jscpd.json", JSON.stringify(profile));
    pRepo.commit();
    pRepo.git("update-ref", "refs/remotes/origin/main", "HEAD");
    pRepo.write("src/a.ts", "export const a = 1;\n");
    pRepo.commit();
    const res = runDenoGate(pRepo, "G5", "ticket/demo-01");
    assert.equal(res.status, 1, formatRunDiagnostic(res, label));
    assert.match(res.output, expected);
  }

  // Empty source scope n/a and refusing ratchet tightening on empty scope
  const emptyRepo = qualityFixture(t, { "src/a.ts": "export const a = 1;\n" });
  const e0 = runDenoGate(emptyRepo, "G5", "ticket/demo-01");
  const eHash = e0.receipt?.results?.[0]?.evidence?.qualityInputsHash as string;
  emptyRepo.write(
    "superman.ratchet.json",
    JSON.stringify({ jscpdPct: 5, mutationScore: 80, qualityInputsHash: eHash }),
  );
  emptyRepo.commit();
  emptyRepo.git("update-ref", "refs/remotes/origin/main", "HEAD");
  rmSync(join(emptyRepo.root, "src/a.ts"));
  emptyRepo.commit();
  const emptyNa = runDenoGate(emptyRepo, "G5", "ticket/demo-01");
  assert.equal(emptyNa.status, 0, formatRunDiagnostic(emptyNa));
  assert.equal(emptyNa.receipt?.results?.[0]?.status, "n/a", formatRunDiagnostic(emptyNa));
  emptyRepo.write(
    "superman.ratchet.json",
    JSON.stringify({ jscpdPct: 0, mutationScore: 90, qualityInputsHash: eHash }),
  );
  emptyRepo.commit();
  assert.match(
    runDenoGate(emptyRepo, "G5", "ticket/demo-01").output,
    /empty source scope cannot prove ratchet tightening/u,
  );

  // Candidate baseline loosened on ticket -> refused
  const looseRepo = qualityFixture(t, { "src/a.ts": "export const a = 1;\n" });
  const l0 = runDenoGate(looseRepo, "G5", "ticket/demo-01");
  const lHash = l0.receipt?.results?.[0]?.evidence?.qualityInputsHash as string;
  looseRepo.write(
    "superman.ratchet.json",
    JSON.stringify({ jscpdPct: 0, mutationScore: 90, qualityInputsHash: lHash }),
  );
  looseRepo.commit();
  looseRepo.git("update-ref", "refs/remotes/origin/main", "HEAD");
  looseRepo.write(
    "superman.ratchet.json",
    JSON.stringify({ jscpdPct: 0, mutationScore: 50, qualityInputsHash: lHash }),
  );
  looseRepo.commit();
  assert.match(
    runDenoGate(looseRepo, "G5", "ticket/demo-01").output,
    /candidate baseline missing, loosened or re-scoped|mutationScore lowered/u,
  );

  // Unmodeled policy input (tsconfig.json extending unlisted local file)
  const unmodPol = qualityFixture(t, {});
  unmodPol.write("base.json", "{}\n");
  unmodPol.write("tsconfig.json", JSON.stringify({ extends: "./base.json" }));
  unmodPol.commit();
  unmodPol.git("update-ref", "refs/remotes/origin/main", "HEAD");
  unmodPol.write("src/a.ts", "export const a = 1;\n");
  unmodPol.commit();
  assert.match(runDenoGate(unmodPol, "G5", "ticket/demo-01").output, /unmodeled quality policy input/u);

  // Over-budget spec-kind baseline refresh routes to g6-slow (decision 62 parity)
  const overRepo = qualityFixture(
    t,
    {
      "src/big.ts": "export function compute(a: number, b: number) { return a > 0 ? a + b : a - b; }\n",
      "test/big.test.ts":
        "import { expect, test } from 'vitest'; import { compute } from '../src/big.ts'; test('big', () => { expect(compute(2, 3)).toBe(5); expect(compute(0, 3)).toBe(-3); expect(compute(-1, 3)).toBe(-4); });\n",
    },
    { mutationPolicy: { pullRequestSelection: "changed-hunks", budget: 2 } },
  );
  const oInit = runDenoGate(overRepo, "G6", "ticket/demo-01");
  assert.equal(oInit.status, 0, formatRunDiagnostic(oInit));
  const oHash = oInit.receipt?.results?.[0]?.evidence?.qualityInputsHash as string;
  const oScore = oInit.receipt?.results?.[0]?.metrics?.mutationScore as number;
  overRepo.write(
    "superman.ratchet.json",
    JSON.stringify({ jscpdPct: 0, mutationScore: oScore, qualityInputsHash: oHash }),
  );
  overRepo.commit();
  overRepo.git("update-ref", "refs/remotes/origin/main", "HEAD");
  overRepo.git("switch", "--quiet", "-c", "spec/refresh-over");
  const stryker = JSON.parse(readFileSync(join(overRepo.root, "stryker.config.json"), "utf8"));
  overRepo.write("stryker.config.json", JSON.stringify({ ...stryker, timeoutMS: stryker.timeoutMS + 1 }));
  overRepo.commit();
  const probe = runDenoGate(overRepo, "G6", "spec/refresh-over");
  const nextHash = /actual ([a-f0-9]{64})/u.exec(probe.output)?.[1];
  assert.ok(nextHash && nextHash !== oHash, formatRunDiagnostic(probe));
  overRepo.write(
    "superman.ratchet.json",
    JSON.stringify({ jscpdPct: 0, mutationScore: oScore, qualityInputsHash: nextHash, decision: "gate1.md#62" }),
  );
  overRepo.commit();
  const fastOver = runDenoGate(overRepo, "G6", "spec/refresh-over", ["--stage", "ci", "--mutation-lane", "fast"]);
  assert.equal(fastOver.status, 0, formatRunDiagnostic(fastOver));
  assert.equal(fastOver.receipt?.verdict, "deferred", formatRunDiagnostic(fastOver));
  assert.equal(fastOver.receipt?.results?.[0]?.kind, "slow-lane-required");
  assert.ok(
    Number.isSafeInteger(fastOver.receipt?.results?.[0]?.slowLane?.dryRunMs) &&
      (fastOver.receipt?.results?.[0]?.slowLane?.dryRunMs as number) >= 0,
  );
  const slowOver = runDenoGate(overRepo, "G6", "spec/refresh-over", ["--stage", "ci", "--mutation-lane", "slow"]);
  assert.equal(slowOver.status, 0, formatRunDiagnostic(slowOver));
  assert.equal(slowOver.receipt?.results?.[0]?.status, "pass", formatRunDiagnostic(slowOver));
  assert.ok(
    Number.isSafeInteger(slowOver.receipt?.results?.[0]?.evidence?.slowLane?.dryRunMs) &&
      (slowOver.receipt?.results?.[0]?.evidence?.slowLane?.dryRunMs as number) >= 0,
  );
  const slowOverCounts = slowOver.receipt?.results?.[0]?.metrics?.counts as Record<string, number> | undefined;
  assert.ok((slowOverCounts?.Killed ?? 0) > 0, "expected Killed count preserved in g6-slow baseline refresh metrics");
  assertTrimmedMutants(slowOver.receipt?.results?.[0]?.evidence?.mutants, "g6-slow baseline refresh evidence.mutants");
});

function runDenoDriver(t: TestContext, source: string): Record<string, unknown> {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "superman-deno-quality-driver-")));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const driver = join(dir, "driver.ts");
  writeFileSync(driver, source);
  const res = runOwned(explicitDeno(), ["run", ...DENO_LAUNCH_FLAGS, ...DENO_PERMISSIONS, driver], {
    cwd: dir,
    env: {
      ...isolated,
      HOME: dir,
      TMPDIR: dir,
      ...(process.env.DENO_COVERAGE_DIR ? { DENO_COVERAGE_DIR: process.env.DENO_COVERAGE_DIR } : {}),
      ...(process.env.DENO_DIR ? { DENO_DIR: process.env.DENO_DIR } : {}),
    },
    encoding: "utf8",
    shell: false,
    timeout: 60_000,
  });
  const errorCode = (res.error as NodeJS.ErrnoException | undefined)?.code ?? null;
  assert.equal(
    res.status,
    0,
    formatRunDiagnostic({
      status: res.status,
      signal: res.signal,
      errorCode,
      output: `${res.stdout ?? ""}${res.stderr ?? ""}`,
    }),
  );
  const last = res.stdout.trim().split("\n").at(-1) ?? "";
  return JSON.parse(last) as Record<string, unknown>;
}

test("Deno strykerTimeoutPolicy decouples fast --dryRunOnly, deducts slow --dryRunOnly, deducts replays, and applies refresh caps to proposed and tightening runs", (t) => {
  const qualityUrl = pathToFileURL(join(denoRoot, "quality.ts")).href;
  const directUrl = pathToFileURL(join(denoRoot, "direct-gates.ts")).href;
  const result = runDenoDriver(
    t,
    `import { strykerTimeoutPolicy } from ${JSON.stringify(qualityUrl)};
import { GateFailure } from ${JSON.stringify(directUrl)};
const TOOL_CALL_MS = 120_000;
const DRY_RUN_COUNT_MS = 660_000;
const strykerRun = ["stryker", "run", "stryker.config.json"];
const strykerCount = [...strykerRun, "--dryRunOnly"];
const checks = [];
for (const mode of ["proposed", "tightening"] as const) {
  for (const [slowLane, expectedCap] of [[false, 1_500_000], [true, 4_500_000]] as const) {
    const policy = strykerTimeoutPolicy({
      gate: "G6",
      lane: "pull-request",
      changedLines: true,
      slowLane,
      hasBaseline: true,
      hasProposed: mode === "proposed",
      hasTightening: mode === "tightening",
    });
    let spentError: { isGateFailure: boolean; kind?: string; message?: string } | undefined;
    const defaultTimeout = policy.defaultTimeout;
    const dryRunTimeout = policy.dryRunTimeout;
    const laneCap = policy.laneCap;
    const spentBefore = policy.deadlineSpent;
    const versionTimeout = policy.timeoutFor(["stryker", "--version"], false, () => 0);
    const vitestTimeout = policy.timeoutFor(["vitest", "--version"], false, () => 9_999_999);
    // Fast lane decouples --dryRunOnly under DRY_RUN_COUNT_MS without starting laneCap;
    // slow lane starts and deducts --dryRunOnly from laneCap while capping each dry run at DRY_RUN_COUNT_MS.
    const countTimeout = policy.timeoutFor(strykerCount, false, () => 1_000);
    const runTimeout = policy.timeoutFor(strykerRun, false, () => 101_000);
    const replayCapped = policy.timeoutFor(strykerRun, true, () => 201_000);
    const deadlineOrigin = slowLane ? 1_000 : 101_000;
    const replayRemaining = policy.timeoutFor(strykerRun, true, () => deadlineOrigin + expectedCap - 45_000);
    const spentMid = policy.deadlineSpent;
    try {
      policy.timeoutFor(strykerRun, true, () => deadlineOrigin + expectedCap);
    } catch (error) {
      spentError = {
        isGateFailure: error instanceof GateFailure,
        kind: error instanceof GateFailure ? error.kind : undefined,
        message: error instanceof Error ? error.message : String(error),
      };
    }
    checks.push({
      mode,
      slowLane,
      expectedCap,
      defaultTimeout,
      dryRunTimeout,
      laneCap,
      spentBefore,
      versionTimeout,
      vitestTimeout,
      countTimeout,
      runTimeout,
      replayCapped,
      replayRemaining,
      spentMid,
      spentAfter: policy.deadlineSpent,
      spentError,
      TOOL_CALL_MS,
      DRY_RUN_COUNT_MS,
    });
  }
}
console.log(JSON.stringify({ checks }));
`,
  );
  const checks = result.checks as Array<
    { defaultTimeout: ReturnType<typeof strykerTimeoutPolicy>["defaultTimeout"] } & Record<string, unknown>
  >;
  assert.equal(checks.length, 4);
  for (const row of checks) {
    const expectedCap = row.expectedCap as number;
    const slowLane = row.slowLane as boolean;
    assert.equal(row.defaultTimeout, expectedCap);
    assert.equal(row.dryRunTimeout, 660_000);
    assert.equal(row.laneCap, expectedCap);
    assert.equal(row.spentBefore, false);
    assert.equal(row.versionTimeout, expectedCap);
    assert.equal(row.vitestTimeout, expectedCap);
    assert.equal(row.countTimeout, 660_000);
    assert.equal(row.runTimeout, slowLane ? expectedCap - 100_000 : expectedCap);
    assert.equal(row.replayCapped, 120_000);
    assert.equal(row.replayRemaining, 45_000);
    assert.equal(row.spentMid, false);
    assert.equal(row.spentAfter, true);
    const err = row.spentError as { isGateFailure: boolean; kind?: string; message?: string };
    assert.equal(err.isGateFailure, true);
    assert.equal(err.kind, "failed-command");
    assert.match(
      err.message ?? "",
      new RegExp(`the pull-request lane's ${expectedCap} ms Stryker deadline is spent`, "u"),
    );
  }
});

test("Deno strykerTimeoutPolicy decouples fast changed-line dry-run, deducts slow changed-line dry-run from lane cap, and caps non-deadline replays at TOOL_CALL_MS", (t) => {
  const qualityUrl = pathToFileURL(join(denoRoot, "quality.ts")).href;
  const result = runDenoDriver(
    t,
    `import { strykerTimeoutPolicy } from ${JSON.stringify(qualityUrl)};
const TOOL_CALL_MS = 120_000;
const DRY_RUN_COUNT_MS = 660_000;
const WHOLE_SCOPE_MS = 6_000_000;
const strykerRun = ["stryker", "run", "stryker.config.json"];
const strykerCount = [...strykerRun, "--dryRunOnly"];

const catchMessage = (fn: () => unknown): string => {
  try { fn(); return "no-error"; } catch (error) { return error instanceof Error ? error.message : String(error); }
};

const fastChanged = strykerTimeoutPolicy({
  gate: "G6",
  lane: "pull-request",
  changedLines: true,
  slowLane: false,
  hasBaseline: true,
  hasProposed: false,
});
// A 75 s --dryRunOnly preflight on macos-15 stays within DRY_RUN_COUNT_MS (11 min) and leaves the full 60 s fast measurement cap intact.
const fastRes = {
  defaultTimeout: fastChanged.defaultTimeout,
  dryRunTimeout: fastChanged.dryRunTimeout,
  laneCap: fastChanged.laneCap,
  count: fastChanged.timeoutFor(strykerCount, false, () => 1_000),
  spentAfterCount: fastChanged.deadlineSpent,
  measure: fastChanged.timeoutFor(strykerRun, false, () => 76_000),
  replay: fastChanged.timeoutFor(strykerRun, true, () => 101_000),
  spent: catchMessage(() => fastChanged.timeoutFor(strykerRun, true, () => 136_001)),
  deadlineSpent: fastChanged.deadlineSpent,
};

const slowChanged = strykerTimeoutPolicy({
  gate: "G6",
  lane: "pull-request",
  changedLines: true,
  slowLane: true,
  hasBaseline: true,
  hasProposed: false,
});
// In g6-slow, --dryRunOnly starts and deducts from the 50-minute laneCap while each dry-run call stays capped at Math.min(DRY_RUN_COUNT_MS, remaining).
const slowRes = {
  laneCap: slowChanged.laneCap,
  count: slowChanged.timeoutFor(strykerCount, false, () => 1_000),
  measure: slowChanged.timeoutFor(strykerRun, false, () => 91_000),
  replayCapped: slowChanged.timeoutFor(strykerRun, true, () => 1_091_000),
  countRemaining: slowChanged.timeoutFor(strykerCount, false, () => 2_801_000),
  replayRemaining: slowChanged.timeoutFor(strykerRun, true, () => 2_971_000),
  spentDryRun: catchMessage(() => slowChanged.timeoutFor(strykerCount, false, () => 3_001_000)),
  deadlineSpent: slowChanged.deadlineSpent,
};

const nonDeadline = [
  [{ gate: "G6", lane: "corpus", changedLines: false, slowLane: false, hasBaseline: true, hasProposed: false }, WHOLE_SCOPE_MS],
  [{ gate: "G6", lane: "full", changedLines: false, slowLane: false, hasBaseline: true, hasProposed: true }, WHOLE_SCOPE_MS],
  [{ gate: "G6", lane: "full", changedLines: false, slowLane: true, hasBaseline: true, hasProposed: false, hasTightening: true }, WHOLE_SCOPE_MS],
  [{ gate: "G6", lane: "pull-request", changedLines: true, slowLane: false, hasBaseline: false, hasProposed: false }, WHOLE_SCOPE_MS],
  [{ gate: "G6", lane: "pull-request", changedLines: false, slowLane: false, hasBaseline: true, hasProposed: true }, 1_500_000],
  [{ gate: "G5", lane: "pull-request", changedLines: true, slowLane: false, hasBaseline: true, hasProposed: false }, TOOL_CALL_MS],
  [{ gate: "G5", lane: "pull-request", changedLines: true, slowLane: false, hasBaseline: true, hasProposed: true }, 1_500_000],
] as const;

const matrix = nonDeadline.map(([options, expectedDefault]) => {
  const policy = strykerTimeoutPolicy(options);
  return {
    expectedDefault,
    defaultTimeout: policy.defaultTimeout,
    laneCap: policy.laneCap ?? null,
    dryRunTimeout: policy.timeoutFor(strykerCount, false, () => 0),
    runTimeout: policy.timeoutFor(strykerRun, false, () => 0),
    replayTimeout: policy.timeoutFor(strykerRun, true, () => 0),
    deadlineSpent: policy.deadlineSpent,
  };
});

const defaultClock = strykerTimeoutPolicy({
  gate: "G6",
  lane: "pull-request",
  changedLines: true,
  slowLane: false,
  hasBaseline: true,
  hasProposed: false,
});
const defaultInitialCount = defaultClock.timeoutFor(strykerCount);
const defaultInitialRun = defaultClock.timeoutFor(strykerRun);
console.log(JSON.stringify({ fastRes, slowRes, matrix, defaultInitialCount, defaultInitialRun, DRY_RUN_COUNT_MS }));
`,
  );
  const fastRes = result.fastRes as Record<string, unknown>;
  assert.equal(fastRes.defaultTimeout, 120_000);
  assert.equal(fastRes.dryRunTimeout, 660_000);
  const strykerConfig = JSON.parse(readFileSync(join(repository, "stryker.config.json"), "utf8")) as {
    dryRunTimeoutMinutes?: number;
  };
  assert.equal(typeof strykerConfig.dryRunTimeoutMinutes, "number");
  assert.ok(
    (strykerConfig.dryRunTimeoutMinutes ?? Number.POSITIVE_INFINITY) * 60_000 < (fastRes.dryRunTimeout as number),
    `stryker.config.json dryRunTimeoutMinutes (${strykerConfig.dryRunTimeoutMinutes} min) must stay strictly below quality.ts dryRunTimeout (${fastRes.dryRunTimeout} ms)`,
  );
  assert.equal(fastRes.laneCap, 60_000);
  assert.equal(fastRes.count, 660_000);
  assert.equal(fastRes.spentAfterCount, false);
  assert.equal(fastRes.measure, 60_000);
  assert.equal(fastRes.replay, 35_000);
  assert.match(String(fastRes.spent), /the pull-request lane's 60000 ms Stryker deadline is spent/u);
  assert.equal(fastRes.deadlineSpent, true);

  const slowRes = result.slowRes as Record<string, unknown>;
  assert.equal(slowRes.laneCap, 3_000_000);
  assert.equal(slowRes.count, 660_000);
  assert.equal(slowRes.measure, 2_910_000);
  assert.equal(slowRes.replayCapped, 120_000);
  assert.equal(slowRes.countRemaining, 200_000);
  assert.equal(slowRes.replayRemaining, 30_000);
  assert.match(String(slowRes.spentDryRun), /the pull-request lane's 3000000 ms Stryker deadline is spent/u);
  assert.equal(slowRes.deadlineSpent, true);

  for (const row of result.matrix as Array<Record<string, unknown>>) {
    assert.equal(row.defaultTimeout, row.expectedDefault);
    assert.equal(row.laneCap, null);
    assert.equal(row.dryRunTimeout, 660_000);
    assert.equal(row.runTimeout, row.expectedDefault);
    assert.equal(row.replayTimeout, 120_000);
    assert.equal(row.deadlineSpent, false);
  }
  assert.equal(result.defaultInitialCount, 660_000);
  const defaultInitialRun = result.defaultInitialRun as number;
  assert.ok(defaultInitialRun > 0 && defaultInitialRun <= 60_000);
});
