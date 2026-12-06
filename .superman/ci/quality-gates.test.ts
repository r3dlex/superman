// Approved raw-gates process seam; coverage depends on all product source src/**.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync, renameSync, rmSync, symlinkSync, utimesSync } from "node:fs";
import { delimiter, join, resolve } from "node:path";
import { type TestContext, test } from "node:test";
import { GateFailure } from "./direct-gates.ts";
import { fixtureEnvironment } from "./fixture-env.ts";
import { introducedSurvivors, qualityGate, strykerTimeoutPolicy } from "./quality.ts";
import { fixture, interceptPnpm } from "./raw-fixture.ts";

test("the critical survivor rule compares identities, not counts", () => {
  // The counterexample a count comparison misses: the approved base had one
  // survivor, the candidate killed it and a different mutant survived. The
  // counts match, so a count comparison reports nothing — and an introduced
  // critical survivor goes unreported.
  const base = [{ file: "src/critical.ts", identity: "ArithmeticOperator:a + b->a - b" }];
  const candidate = [{ file: "src/critical.ts", identity: "ArithmeticOperator:a * b->a / b" }];
  assert.equal(introducedSurvivors(base, candidate).length, 1);
  assert.equal(introducedSurvivors(base, candidate)[0]?.identity, "ArithmeticOperator:a * b->a / b");
  // The same survivor on both sides is not introduced.
  assert.equal(introducedSurvivors(base, base).length, 0);
  // With no approved base, every survivor is introduced.
  assert.equal(introducedSurvivors([], candidate).length, 1);
});

function qualityFixture(t: TestContext, branch = "ticket/demo-01", setup?: (repo: ReturnType<typeof fixture>) => void) {
  const repo = fixture(t, branch);
  const root = resolve(import.meta.dirname, "../..");
  for (const file of [".jscpd.json", "stryker.config.json", "vitest.config.stryker.ts", "pnpm-lock.yaml", ".npmrc"])
    repo.write(file, readFileSync(join(root, file), "utf8"));
  const config = JSON.parse(readFileSync(join(repo.root, ".superman/ci/bootstrap.json"), "utf8"));
  config.policyInputs.push(".jscpd.json", "stryker.config.json", "vitest.config.stryker.ts");
  config.quality = {
    ...(config.quality ?? {}),
    mutation: {
      ...(config.quality?.mutation ?? {}),
      pullRequestSelection: "changed-hunks",
      // The reviewed fast-lane budget, as the repository declares it.
      budget: JSON.parse(readFileSync(join(root, ".superman/ci/bootstrap.json"), "utf8")).quality.mutation.budget,
    },
  };
  repo.write(".superman/ci/bootstrap.json", JSON.stringify(config));
  const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  repo.write(
    "package.json",
    JSON.stringify({
      name: "quality-fixture",
      type: "module",
      packageManager: pkg.packageManager,
      engines: pkg.engines,
      devDependencies: pkg.devDependencies,
    }),
  );
  repo.write(".gitignore", "node_modules\n.tools/\n.superman-ci/\n.stryker-tmp/\nstryker-setup-*.js\n");
  rmSync(join(repo.root, "src/value.ts"));
  setup?.(repo);
  repo.commit();
  repo.git("update-ref", "refs/remotes/origin/main", "HEAD");
  return repo;
}

function repeatedSource() {
  return `export function repetitive(value: number) {\n${Array.from({ length: 15 }, (_, i) => `  value = value + ${i + 1};`).join("\n")}\n  return value;\n}\n`;
}

function reviewedMutationFixture(t: TestContext, budget?: number, setup?: (repo: ReturnType<typeof fixture>) => void) {
  const repo = qualityFixture(t, "ticket/demo-01", (repo) => {
    setup?.(repo);
    if (budget === undefined) return;
    const config = JSON.parse(readFileSync(join(repo.root, ".superman/ci/bootstrap.json"), "utf8"));
    config.quality.mutation.budget = budget;
    repo.write(".superman/ci/bootstrap.json", JSON.stringify(config));
  });
  repo.write(
    "src/classify.ts",
    "export function classify(value: number) { return value > 0 ? 'positive' : 'other'; }\n",
  );
  repo.write("src/weak.ts", "export function unused(value: number) { return value > 10 ? 'high' : 'low'; }\n");
  repo.write(
    "test/classify.test.ts",
    "import { test, expect } from 'vitest'; import { classify } from '../src/classify.ts'; import { unused } from '../src/weak.ts'; test('boundary and both sides', () => { expect(typeof unused).toBe('function'); expect(classify(1)).toBe('positive'); expect(classify(0)).toBe('other'); expect(classify(-1)).toBe('other'); });\n",
  );
  repo.commit();
  // The fixture's own initialization measures a real Stryker report; under
  // the declared four-file test concurrency its child needs the product's
  // own mutation budget, not the 45 s fixture default.
  const measured = repo.runGate("G6", [], {}, 120_000);
  assert.equal(measured.status, 0, measured.output);
  const initial = measured.receipt.results[0];
  assert.ok(initial.metrics.mutationScore > 0 && initial.metrics.mutationScore < 100);
  assert.ok(initial.metrics.counts.NoCoverage > 0);
  repo.write(
    "superman.ratchet.json",
    JSON.stringify({
      jscpdPct: 0,
      mutationScore: initial.metrics.mutationScore,
      qualityInputsHash: initial.evidence.qualityInputsHash,
    }),
  );
  repo.commit();
  repo.git("update-ref", "refs/remotes/origin/main", "HEAD");
  return { ...repo, initial };
}

/** `reviewedMutationFixture` with a registered mutation-dispositions input. */
function dispositionMutationFixture(t: TestContext, dispositions: Record<string, unknown>[] | string = []) {
  const raw = typeof dispositions === "string" ? dispositions : JSON.stringify({ version: 1, dispositions });
  return reviewedMutationFixture(t, undefined, (repo) => {
    const config = JSON.parse(readFileSync(join(repo.root, ".superman/ci/bootstrap.json"), "utf8"));
    config.policyInputs.push(".superman/ci/mutation-dispositions.json");
    repo.write(".superman/ci/mutation-dispositions.json", raw);
    repo.write(".superman/ci/bootstrap.json", JSON.stringify(config));
  });
}

function measuredCandidate(t: TestContext, gate: string, mismatchedDeclaration?: string) {
  const repo = qualityFixture(t);
  if (mismatchedDeclaration) {
    const pkg = JSON.parse(readFileSync(join(repo.root, "package.json"), "utf8"));
    pkg.devDependencies[mismatchedDeclaration] = "0.0.0";
    repo.write("package.json", JSON.stringify(pkg));
    // The reviewed Vitest helpers resolve only under the reviewed pin, so the
    // Stryker-only config is an import-free stand-in that runs the fixture's
    // own Vitest configuration: the gate under test, not the policy
    // preflight, refuses the mismatched declaration.
    repo.write("vitest.config.stryker.ts", 'export { default } from "./vitest.config.ts";\n');
    repo.commit();
    repo.git("update-ref", "refs/remotes/origin/main", "HEAD");
  }
  if (gate === "G5") repo.write("src/clone-a.ts", repeatedSource());
  else {
    repo.write(
      "src/classify.ts",
      "export function classify(value: number) { return value > 0 ? 'positive' : 'other'; }\n",
    );
    repo.write(
      "test/classify.test.ts",
      "import { test, expect } from 'vitest'; import { classify } from '../src/classify.ts'; test('boundary', () => { expect(classify(1)).toBe('positive'); expect(classify(0)).toBe('other'); expect(classify(-1)).toBe('other'); });\n",
    );
  }
  repo.commit();
  return repo;
}

test("raw quality gates explicitly report no source as n/a without invented metrics", (t) => {
  const repo = qualityFixture(t);
  repo.commit();
  for (const gate of ["G5", "G6"]) {
    const result = repo.runGate(gate);
    assert.equal(result.status, 0, `${gate}\n${result.output}\n${repo.git("status", "--short")}`);
    const outcome = result.receipt.results.find((entry: { gate: string }) => entry.gate === gate);
    assert.equal(outcome.status, "n/a");
    assert.match(outcome.reason, /no .*source/u);
    assert.equal(outcome.metrics, undefined);
  }
});

test("G5 measures a real first-source corpus as initialization, not an invented zero baseline", (t) => {
  const repo = qualityFixture(t);
  repo.write("src/clone-a.ts", repeatedSource());
  repo.write("src/clone-b.ts", repeatedSource());
  repo.commit();
  const result = repo.runGate("G5");
  assert.equal(result.status, 0, result.output);
  const outcome = result.receipt.results.find((entry: { gate: string }) => entry.gate === "G5");
  assert.equal(outcome.status, "pass");
  assert.match(outcome.reason, /measured initialization/u);
  assert.equal(outcome.metrics.jscpdPct, 50);
  assert.equal(outcome.metrics.clones, 1);
  assert.equal(outcome.metrics.sources, 2);
  assert.deepEqual(outcome.evidence.files, ["src/clone-a.ts", "src/clone-b.ts"]);
  assert.match(outcome.evidence.qualityInputsHash, /^[a-f0-9]{64}$/u);
  assert.equal(outcome.evidence.baseline, undefined);
});

test("G5 clone locations are repository-relative and stable across owned snapshots", (t) => {
  const repo = qualityFixture(t);
  repo.write("src/clone-a.ts", repeatedSource());
  repo.write("src/clone-b.ts", repeatedSource());
  repo.commit();
  const first = repo.runGate("G5");
  const second = repo.runGate("G5");
  assert.equal(first.status, 0, first.output);
  assert.equal(second.status, 0, second.output);
  const a = first.receipt.results[0];
  const b = second.receipt.results[0];
  assert.deepEqual(a.metrics, b.metrics);
  assert.deepEqual(a.evidence.clones, b.evidence.clones);
  assert.equal(a.evidence.clones.length, 1);
  assert.deepEqual([a.evidence.clones[0].firstFile.name, a.evidence.clones[0].secondFile.name].sort(), [
    "src/clone-a.ts",
    "src/clone-b.ts",
  ]);
});

test("a mutant run orders its covering test files shortest-first, so a fast killer runs before a slow non-killer", (t) => {
  // The reviewed vitest configuration is the one under test, at the base.
  const repo = qualityFixture(t, "ticket/demo-01", (repo) =>
    repo.write("vitest.config.ts", readFileSync(join(import.meta.dirname, "../../vitest.config.ts"), "utf8")),
  );
  repo.write("src/sign.ts", "export function positive(value: number) {\n  return value > 0;\n}\n");
  // The fast file kills `value > 0 -> true`. The slow file covers it without
  // asserting, and it is the larger file and the slower one, so Vitest's
  // default order (larger first while the cache is cold, longer first once it
  // is warm) runs it first.
  repo.write(
    "test/fast.test.ts",
    "import { expect, test } from 'vitest'; import { positive } from '../src/sign.ts'; test('zero is not positive', () => { expect(positive(0)).toBe(false); expect(positive(1)).toBe(true); });\n",
  );
  repo.write(
    "test/slow.test.ts",
    `import { test } from 'vitest'; import { positive } from '../src/sign.ts';\n${Array.from(
      { length: 3 },
      (_, i) =>
        `test('slow ${i}', () => { positive(${i}); Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1_000); });`,
    ).join("\n")}\n// ${"padding ".repeat(200)}\n`,
  );
  repo.commit();
  const result = repo.runGate("G6", [], {}, 180_000);
  assert.equal(result.status, 0, result.output);
  const mutant = (
    result.receipt.results[0].evidence.mutants as { identity: string; status: string; testsCompleted?: number }[]
  ).find((candidate) => candidate.identity.endsWith("value > 0->true"));
  assert.ok(mutant, JSON.stringify(result.receipt.results[0].evidence.mutants));
  assert.equal(mutant.status, "Killed");
  // Bail stops at the first failing test: the fast file's, run first.
  assert.equal(mutant.testsCompleted, 1);
});

test("G6 measures first-source mutants with real pinned Stryker and leaves caller source untouched", (t) => {
  const repo = qualityFixture(t);
  const source = "export function classify(value: number) { return value > 0 ? 'positive' : 'other'; }\n";
  repo.write("src/classify.ts", source);
  repo.write(
    "src/classify.test.ts",
    "import { test, expect } from 'vitest'; import { classify } from './classify.ts'; test('boundary and both sides', () => { expect(classify(1)).toBe('positive'); expect(classify(0)).toBe('other'); expect(classify(-1)).toBe('other'); });\n",
  );
  const head = repo.commit();
  const result = repo.runGate("G6");
  assert.equal(result.status, 0, result.output);
  const outcome = result.receipt.results.find((entry: { gate: string }) => entry.gate === "G6");
  assert.match(outcome.reason, /measured initialization/u);
  assert.equal(outcome.metrics.mutationScore, 100);
  // Seven instrumented; the two string literals are declared exclusions.
  assert.equal(outcome.metrics.totalMutants, 5);
  assert.equal(outcome.metrics.excluded, 2);
  assert.equal(outcome.metrics.counts.Killed, 5);
  assert.deepEqual(outcome.metrics.survivors, []);
  assert.deepEqual(outcome.evidence.files, ["src/classify.ts"]);
  assert.equal(outcome.evidence.restored, true);
  assert.match(outcome.evidence.qualityInputsHash, /^[a-f0-9]{64}$/u);
  assert.equal(readFileSync(join(repo.root, "src/classify.ts"), "utf8"), source);
  assert.equal(repo.git("rev-parse", "HEAD").trim(), head);
  assert.equal(repo.git("status", "--porcelain"), "");
});

/**
 * The approved base shaped like Gate 1's final head: this checkout's reviewed
 * quality policy and every input it registers, no ratchet (Gate 1 deletes it)
 * and no product source. Each declared critical
 * module and case is present and each case passes: what the head proves is
 * which cases G6 runs, not what they assert.
 */
function reviewedHeadFixture(t: TestContext, branch = "ticket/demo-01") {
  const checkout = resolve(import.meta.dirname, "../..");
  return qualityFixture(t, branch, (repo) => {
    const copy = (file: string) => repo.write(file, readFileSync(join(checkout, file), "utf8"));
    const policy = JSON.parse(readFileSync(join(checkout, ".superman/ci/bootstrap.json"), "utf8"));
    for (const file of [".superman/ci/bootstrap.json", ...policy.policyInputs]) copy(file);
    for (const declared of policy.quality.mutation.critical) {
      repo.write(declared.module, "export {};\n");
      repo.write(declared.case, "import { test } from 'vitest'; test('declared case', () => {});\n");
    }
  });
}

/** The eight critical-contract groups the reviewed policy declares. */
const REVIEWED_CRITICAL_GROUPS = [
  "policy-selection-and-result-completeness",
  "hbm-artifact-identity-and-receipt-safety",
  "policy-preflight-and-tool-routing",
  "coverage-inventory-and-floor-safety",
  "duplication-and-mutation-evidence",
  "protected-path-and-traceability-policy",
  "approval-and-credential-boundaries",
  "path-and-process-safety",
];

/**
 * The bound of a gate run over the reviewed head. Its G6 runs eight declared
 * cases before it measures, so it needs more than the default child bound; a
 * hung child still ends well inside the collector's run.
 */
const REVIEWED_HEAD_GATE_TIMEOUT = 120_000;

test("the reviewed head mutates no bootstrap source and still runs its eight critical cases fresh", (t) => {
  // The input: a scoped G6 run over Gate 1's head, which holds the bootstrap's
  // own sources and no product source. The outcome: the declared mutation
  // scope is the product's, so there is nothing to mutate and nothing to
  // baseline, and the eight declared critical cases still execute fresh.
  const repo = reviewedHeadFixture(t, "spec/demo");
  repo.commit();
  const result = repo.runGate("G6", [], {}, REVIEWED_HEAD_GATE_TIMEOUT);
  assert.equal(result.status, 0, result.output);
  const outcome = result.receipt.results[0];
  assert.equal(outcome.status, "n/a");
  assert.equal(
    outcome.reason,
    "no TypeScript source in the applied mutation scope; the declared critical cases executed fresh",
  );
  assert.equal(outcome.metrics, undefined);
  assert.deepEqual(
    outcome.evidence.criticalCases.map(({ id, status }: { id: string; status: string }) => [id, status]),
    REVIEWED_CRITICAL_GROUPS.map((id) => [id, "pass"]),
  );
});

test("ticket 01's first product source over the reviewed head is a first measurement, not a refusal", (t) => {
  // The input: the first ticket adds the first product source and its test
  // over Gate 1's head. The outcome: no baseline exists before this source,
  // so G5 and G6 measure it with no comparison; the spec-kind baselines
  // follow-up records the first ratchet from these measurements. The source
  // is over jscpd's 50-token floor, below which jscpd does not count a file.
  const repo = reviewedHeadFixture(t);
  repo.write("src/repetitive.ts", repeatedSource());
  repo.write(
    "test/repetitive.test.ts",
    "import { test, expect } from 'vitest'; import { repetitive } from '../src/repetitive.ts'; test('sums', () => { expect(repetitive(0)).toBe(120); });\n",
  );
  repo.commit();
  const measured = Object.fromEntries(
    ["G5", "G6"].map((gate) => {
      const result = repo.runGate(gate, [], {}, REVIEWED_HEAD_GATE_TIMEOUT);
      assert.equal(result.status, 0, `${gate}\n${result.output}`);
      return [gate, result.receipt.results[0]];
    }),
  );
  for (const outcome of Object.values(measured)) {
    assert.equal(outcome.status, "pass");
    assert.equal(outcome.reason, "measured initialization; no approved-base source comparison");
    assert.deepEqual(outcome.evidence.files, ["src/repetitive.ts"]);
    assert.equal(outcome.evidence.baseline, undefined);
  }
  // One source and no clone; fifteen additions and the body, each killed.
  assert.deepEqual([measured.G5.metrics.sources, measured.G5.metrics.jscpdPct], [1, 0]);
  assert.deepEqual([measured.G6.metrics.totalMutants, measured.G6.metrics.counts.Killed], [16, 16]);
});

test("a spec-kind follow-up can commit the exact measured duplication baseline", (t) => {
  const repo = qualityFixture(t);
  repo.write("src/clone-a.ts", repeatedSource());
  repo.write("src/clone-b.ts", repeatedSource());
  repo.commit();
  const measured = repo.runGate("G5");
  assert.equal(measured.status, 0, measured.output);
  const initial = measured.receipt.results[0];
  repo.git("update-ref", "refs/remotes/origin/main", "HEAD");
  repo.git("switch", "--quiet", "-c", "spec/baseline-init");
  repo.write(
    "superman.ratchet.json",
    JSON.stringify({
      jscpdPct: initial.metrics.jscpdPct,
      mutationScore: 0,
      qualityInputsHash: initial.evidence.qualityInputsHash,
    }),
  );
  repo.commit();
  const followUp = repo.runGate("G5", [], { HEAD_REF: "spec/baseline-init" });
  assert.equal(followUp.status, 0, followUp.output);
  const outcome = followUp.receipt.results[0];
  assert.match(outcome.reason, /verified first-baseline initialization/u);
  assert.equal(outcome.metrics.jscpdPct, initial.metrics.jscpdPct);
  assert.equal(outcome.evidence.baseline.jscpdPct, initial.metrics.jscpdPct);
  assert.equal(outcome.evidence.baseline.qualityInputsHash, initial.evidence.qualityInputsHash);
});

function measuredDuplication(t: TestContext) {
  const repo = qualityFixture(t);
  repo.write("src/clone-a.ts", repeatedSource());
  repo.write("src/clone-b.ts", repeatedSource());
  repo.commit();
  const measured = repo.runGate("G5");
  assert.equal(measured.status, 0, measured.output);
  const initial = measured.receipt.results[0];
  repo.git("update-ref", "refs/remotes/origin/main", "HEAD");
  return { repo, initial };
}

test("forged baseline metrics and hashes are rejected before they become the ratchet", (t) => {
  const forgedHash = measuredDuplication(t);
  forgedHash.repo.git("switch", "--quiet", "-c", "spec/forged-hash");
  forgedHash.repo.write(
    "superman.ratchet.json",
    JSON.stringify({
      jscpdPct: forgedHash.initial.metrics.jscpdPct,
      mutationScore: 0,
      qualityInputsHash: "0".repeat(64),
    }),
  );
  forgedHash.repo.commit();
  const hash = forgedHash.repo.runGate("G5", [], { HEAD_REF: "spec/forged-hash" });
  assert.equal(hash.status, 1, hash.output);
  assert.match(hash.output, /forged qualityInputsHash/u);

  const forgedMetric = measuredDuplication(t);
  forgedMetric.repo.git("switch", "--quiet", "-c", "spec/forged-metric");
  forgedMetric.repo.write(
    "superman.ratchet.json",
    JSON.stringify({
      jscpdPct: 0,
      mutationScore: 0,
      qualityInputsHash: forgedMetric.initial.evidence.qualityInputsHash,
    }),
  );
  forgedMetric.repo.commit();
  const metric = forgedMetric.repo.runGate("G5", [], { HEAD_REF: "spec/forged-metric" });
  assert.equal(metric.status, 1, metric.output);
  assert.match(metric.output, /forged baseline metric/u);
});

test("the corpus lane measures the whole declared scope, not only the change", (t) => {
  // The nightly's lane is the uncached full run: it measures the whole
  // declared scope, where every other lane measures the change alone. The
  // difference is visible in what the measurement covers.
  const repo = reviewedMutationFixture(t);
  const head = repo.git("rev-parse", "HEAD").trim();
  const outcome = qualityGate("G6", repo.root, head, head, fixtureEnvironment(), {
    scope: "full",
    changedFiles: [],
    mutation: "corpus",
  });
  assert.equal(outcome.status, "pass", JSON.stringify(outcome));
  const metrics = outcome.metrics as { comparison?: { files: string[]; candidate: { totalMutants: number } } };
  assert.deepEqual(metrics.comparison?.files, ["src/classify.ts", "src/weak.ts"]);
  assert.equal(metrics.comparison?.candidate.totalMutants > 0, true);
});

test("the declared scope excludes the test files it declares", (t) => {
  // A "no test files" exclusion must reach the hidden directories: Node's
  // globstar does not match one, so the exclusion reaches nothing under
  // `.superman/` and the measurement mutates the tests it was written to
  // exclude — twenty test files beside the twelve implementation files, and
  // a population more than twice the one the scope declares.
  const repo = qualityFixture(t);
  const base = repo.git("rev-parse", "HEAD").trim();
  const config = JSON.parse(readFileSync(join(repo.root, ".superman/ci/bootstrap.json"), "utf8"));
  config.quality = { mutation: { scope: ["src/**/*.ts", ".superman/ci/**/*.ts", "!**/*.test.ts"] } };
  repo.write(".superman/ci/bootstrap.json", JSON.stringify(config));
  repo.write(
    "src/classify.ts",
    "export function classify(value: number) { return value > 0 ? 'positive' : 'other'; }\n",
  );
  repo.write(
    "test/classify.test.ts",
    "import { test, expect } from 'vitest'; import { classify } from '../src/classify.ts'; test('boundary', () => { expect(typeof classify(1)).toBe('string'); });\n",
  );
  repo.write(".superman/ci/case.test.ts", "export const value = 1;\n");
  const head = repo.commit();

  const outcome = qualityGate("G6", repo.root, base, head, fixtureEnvironment(), {
    scope: "full",
    changedFiles: [],
    mutation: "corpus",
  });

  assert.equal(outcome.status, "pass", JSON.stringify(outcome));
  const evidence = outcome.evidence as { files: string[] };
  assert.deepEqual(evidence.files, ["src/classify.ts"]);
});

test("a candidate that drops a reviewed measurement input is refused by name", (t) => {
  // The measured inputs are the candidate's own: a candidate that does not
  // carry one of them cannot be measured against the recorded identity, and
  // the refusal names the input rather than reporting a mismatch.
  const repo = qualityFixture(t);
  const base = repo.git("rev-parse", "HEAD").trim();
  repo.git("rm", "--quiet", ".jscpd.json");
  repo.write("src/clone-a.ts", repeatedSource());
  repo.commit();
  const candidate = repo.git("rev-parse", "HEAD").trim();
  assert.throws(
    () => qualityGate("G5", repo.root, base, candidate, fixtureEnvironment()),
    /quality policy input is missing from the candidate: \.jscpd\.json/u,
  );
});

test("a first-baseline follow-up cannot change measurement inputs", (t) => {
  const { repo, initial } = measuredDuplication(t);
  repo.git("switch", "--quiet", "-c", "spec/changed-inputs");
  const jscpd = JSON.parse(readFileSync(join(repo.root, ".jscpd.json"), "utf8"));
  jscpd.minTokens = 40;
  repo.write(".jscpd.json", JSON.stringify(jscpd));
  repo.write(
    "superman.ratchet.json",
    JSON.stringify({
      jscpdPct: initial.metrics.jscpdPct,
      mutationScore: 0,
      qualityInputsHash: initial.evidence.qualityInputsHash,
    }),
  );
  repo.commit();
  const result = repo.runGate("G5", [], { HEAD_REF: "spec/changed-inputs" });
  assert.equal(result.status, 1, result.output);
  assert.match(result.output, /changed measurement inputs/u);
});

test("a first-baseline follow-up may change a measurement input when it records the candidate's own identity", (t) => {
  // The Gate-1 baseline refresh is the one change a spec-kind pull request
  // may make to the measurement inputs themselves. What it may not do is
  // record the identity from before the change: the recorded identity must
  // be the candidate's own measured one, and the gate names that identity
  // when the recorded one is not it.
  const { repo, initial } = measuredDuplication(t);
  repo.git("switch", "--quiet", "-c", "spec/changed-input");
  const tsconfig = JSON.parse(readFileSync(join(repo.root, "tsconfig.json"), "utf8"));
  tsconfig.compilerOptions.noImplicitOverride = true;
  repo.write("tsconfig.json", JSON.stringify(tsconfig));
  repo.write(
    "superman.ratchet.json",
    JSON.stringify({
      jscpdPct: initial.metrics.jscpdPct,
      mutationScore: 0,
      qualityInputsHash: "0".repeat(64),
    }),
  );
  repo.commit();
  const refused = repo.runGate("G5", [], { HEAD_REF: "spec/changed-input" });
  assert.equal(refused.status, 1, refused.output);
  const identity = /actual ([a-f0-9]{64})/u.exec(refused.output)?.[1];
  assert.ok(identity, refused.output);
  assert.notEqual(identity, initial.evidence.qualityInputsHash);
  repo.write(
    "superman.ratchet.json",
    JSON.stringify({
      jscpdPct: initial.metrics.jscpdPct,
      mutationScore: 0,
      qualityInputsHash: identity,
    }),
  );
  repo.commit();
  const accepted = repo.runGate("G5", [], { HEAD_REF: "spec/changed-input" });
  assert.equal(accepted.status, 0, accepted.output);
  assert.match(accepted.receipt.results[0].reason, /verified first-baseline initialization/u);
});

test("ordinary ticket work cannot initialize the baseline even with exact measured values", (t) => {
  const { repo, initial } = measuredDuplication(t);
  repo.write(
    "superman.ratchet.json",
    JSON.stringify({
      jscpdPct: initial.metrics.jscpdPct,
      mutationScore: 0,
      qualityInputsHash: initial.evidence.qualityInputsHash,
    }),
  );
  repo.commit();
  const result = repo.runGate("G5");
  assert.equal(result.status, 1, result.output);
  assert.match(result.output, /Creating or deleting the ratchet file needs a spec-kind PR/u);
});

test("an initialized duplication ratchet still rejects a later regression", (t) => {
  const { repo, initial } = measuredDuplication(t);
  repo.git("switch", "--quiet", "-c", "spec/initialize-ratchet");
  repo.write(
    "superman.ratchet.json",
    JSON.stringify({
      jscpdPct: initial.metrics.jscpdPct,
      mutationScore: 0,
      qualityInputsHash: initial.evidence.qualityInputsHash,
    }),
  );
  repo.commit();
  const initialized = repo.runGate("G5", [], { HEAD_REF: "spec/initialize-ratchet" });
  assert.equal(initialized.status, 0, initialized.output);
  repo.git("update-ref", "refs/remotes/origin/main", "HEAD");
  repo.git("switch", "--quiet", "-C", "ticket/demo-01");
  repo.write("src/clone-c.ts", repeatedSource());
  repo.commit();
  const regression = repo.runGate("G5");
  assert.equal(regression.status, 1, regression.output);
  assert.match(regression.output, /duplication regression/u);
});

test("G6 rejects a forged proposed baseline even when the selected base has no measured source", (t) => {
  const repo = qualityFixture(t, "spec/demo", (repo) => {
    const config = JSON.parse(readFileSync(join(repo.root, ".superman/ci/bootstrap.json"), "utf8"));
    config.quality = { mutation: { scope: [".superman/ci/classify.ts"] } };
    repo.write(".superman/ci/bootstrap.json", JSON.stringify(config));
    repo.write(
      "vitest.config.ts",
      "export default { test: { include: ['.superman/ci/critical/*.critical.test.ts'] } };\n",
    );
  });
  repo.write(
    ".superman/ci/classify.ts",
    "export function classify(value: number) { return value > 0 ? 'positive' : 'other'; }\n",
  );
  repo.write(
    ".superman/ci/critical/classify.critical.test.ts",
    "import { test, expect } from 'vitest'; import { classify } from '../classify.ts'; test('boundary', () => { expect(classify(1)).toBe('positive'); expect(classify(0)).toBe('other'); expect(classify(-1)).toBe('other'); });\n",
  );
  const sourceBase = repo.commit();
  repo.write(
    "superman.ratchet.json",
    JSON.stringify({ jscpdPct: 0, mutationScore: 0, qualityInputsHash: "0".repeat(64) }),
  );
  repo.commit();
  for (const base of [sourceBase, "origin/main"]) {
    const result = repo.runGate("G6", ["--base", base]);
    assert.equal(result.receipt.policyPreflight.status, "pass", result.output);
    assert.equal(result.status, 1, `${base}: ${result.output}`);
    assert.match(result.output, /forged qualityInputsHash/u);
  }
});

test("a spec-kind follow-up can commit the exact measured mutation baseline and rejects a forged score", (t) => {
  const source = "export function classify(value: number) { return value > 0 ? 'positive' : 'other'; }\n";
  const testFile =
    "import { test, expect } from 'vitest'; import { classify } from '../src/classify.ts'; test('boundary and both sides', () => { expect(classify(1)).toBe('positive'); expect(classify(0)).toBe('other'); expect(classify(-1)).toBe('other'); });\n";
  const measure = () => {
    const repo = qualityFixture(t);
    repo.write("src/classify.ts", source);
    repo.write("test/classify.test.ts", testFile);
    repo.commit();
    const measured = repo.runGate("G6");
    assert.equal(measured.status, 0, measured.output);
    const initial = measured.receipt.results[0];
    repo.git("update-ref", "refs/remotes/origin/main", "HEAD");
    return { repo, initial };
  };
  const exact = measure();
  exact.repo.git("switch", "--quiet", "-c", "spec/mutation-baseline");
  exact.repo.write(
    "superman.ratchet.json",
    JSON.stringify({
      jscpdPct: 0,
      mutationScore: exact.initial.metrics.mutationScore,
      qualityInputsHash: exact.initial.evidence.qualityInputsHash,
    }),
  );
  exact.repo.commit();
  const followUp = exact.repo.runGate("G6", [], { HEAD_REF: "spec/mutation-baseline" });
  assert.equal(followUp.status, 0, followUp.output);
  assert.match(followUp.receipt.results[0].reason, /verified first-baseline initialization/u);
  assert.equal(followUp.receipt.results[0].metrics.mutationScore, exact.initial.metrics.mutationScore);

  const forged = measure();
  forged.repo.git("switch", "--quiet", "-c", "spec/forged-mutation");
  forged.repo.write(
    "superman.ratchet.json",
    JSON.stringify({
      jscpdPct: 0,
      mutationScore: 0,
      qualityInputsHash: forged.initial.evidence.qualityInputsHash,
    }),
  );
  forged.repo.commit();
  const rejected = forged.repo.runGate("G6", [], { HEAD_REF: "spec/forged-mutation" });
  assert.equal(rejected.status, 1, rejected.output);
  assert.match(rejected.output, /forged baseline metric/u);
});

test("later source work is blocked until the measured baseline has been reviewed on base", (t) => {
  const repo = qualityFixture(t);
  repo.write("src/value.ts", repeatedSource());
  repo.commit();
  repo.git("update-ref", "refs/remotes/origin/main", "HEAD");
  repo.write("src/value.ts", `${repeatedSource()}\nexport const changed = 1;\n`);
  repo.commit();
  for (const gate of ["G5", "G6"]) {
    const result = repo.runGate(gate);
    assert.equal(result.status, 1, result.output);
    assert.match(result.output, /reviewed.*superman\.ratchet\.json.*missing/u);
  }
});

test("G5 enforces the reviewed measured percentage over the real full corpus", (t) => {
  const repo = qualityFixture(t);
  repo.write("src/clone-a.ts", repeatedSource());
  repo.commit();
  const measured = repo.runGate("G5");
  assert.equal(measured.status, 0, measured.output);
  const initial = measured.receipt.results.find((entry: { gate: string }) => entry.gate === "G5");
  assert.equal(initial.metrics.jscpdPct, 0);
  repo.write(
    "superman.ratchet.json",
    JSON.stringify({ jscpdPct: 0, mutationScore: 0, qualityInputsHash: initial.evidence.qualityInputsHash }),
  );
  repo.commit();
  repo.git("update-ref", "refs/remotes/origin/main", "HEAD");
  repo.write("README.md", "later change, no duplicate source\n");
  repo.commit();
  const control = repo.runGate("G5");
  assert.equal(control.status, 0, control.output);
  assert.equal(control.receipt.results[0].metrics.jscpdPct, 0);
  assert.equal(control.receipt.results[0].evidence.baseline.jscpdPct, 0);
  repo.write("src/clone-b.ts", repeatedSource());
  repo.commit();
  const regression = repo.runGate("G5");
  assert.equal(regression.status, 1, regression.output);
  assert.match(regression.output, /duplication regression.*50.*0/u);
  assert.equal(regression.receipt.verdict, "fail");
});

/** A pull-request candidate over the reviewed fixture: one killed line added to weak.ts, plus `extra` files. */
function changedLineCandidate(repo: ReturnType<typeof reviewedMutationFixture>, extra: Record<string, string>) {
  repo.write(
    "src/weak.ts",
    "export function unused(value: number) { return value > 10 ? 'high' : 'low'; }\n" +
      "export const marker = 2 + 3;\n",
  );
  repo.write(
    "test/weak.test.ts",
    "import { test, expect } from 'vitest'; import { marker } from '../src/weak.ts'; test('marker', () => { expect(marker).toBe(5); });\n",
  );
  for (const [path, text] of Object.entries(extra)) repo.write(path, text);
  return repo.commit();
}

test("G6 measures changed files and new files whole, judging a changed file's added lines", (t) => {
  const repo = reviewedMutationFixture(t);
  const base = repo.git("rev-parse", "HEAD").trim();
  // The unchanged `unused` function (NoCoverage in the base) must not be
  // re-measured; the new file is measured whole, in this lane.
  const head = changedLineCandidate(repo, {
    "src/new.ts": "export function added(value: number) { return value + 20; }\n",
    "test/new.test.ts":
      "import { test, expect } from 'vitest'; import { added } from '../src/new.ts'; test('added', () => { expect(added(1)).toBe(21); });\n",
  });
  const outcome = qualityGate("G6", repo.root, base, head, fixtureEnvironment(), {
    scope: "full",
    changedFiles: [],
    mutation: "pull-request",
  });
  assert.equal(outcome.status, "pass", JSON.stringify(outcome));
  const metrics = outcome.metrics as {
    comparison?: { files: string[]; base?: unknown; blocking: number; candidate: { totalMutants: number } };
    initialization?: unknown;
  };
  assert.deepEqual(metrics.comparison?.files, ["src/new.ts", "src/weak.ts"]);
  assert.equal(metrics.comparison?.base, undefined);
  // Both files are measured whole: weak.ts's five measured mutants (four on
  // the untouched NoCoverage line) and its added line's one, and new.ts's two
  // (the body and the +). Only the added line's and new.ts's three block.
  assert.equal(metrics.comparison?.candidate.totalMutants, 8);
  assert.equal(metrics.comparison?.blocking, 3);
  assert.equal(metrics.initialization, undefined);
  assert.equal(outcome.notChecked, undefined);
});

test("a new file's survivor fails the pull-request lane instead of being deferred", (t) => {
  const repo = reviewedMutationFixture(t);
  const base = repo.git("rev-parse", "HEAD").trim();
  const head = changedLineCandidate(repo, {
    "src/new.ts": "export function added(value: number) { return value > 20 ? 'yes' : 'no'; }\n",
  });
  assert.throws(
    () =>
      qualityGate("G6", repo.root, base, head, fixtureEnvironment(), {
        scope: "full",
        changedFiles: [],
        mutation: "pull-request",
      }),
    (error: unknown) => {
      assert.ok(error instanceof GateFailure);
      assert.equal(error.kind, "mutation-survivor");
      assert.ok(changedLineSurvivors(error).every(({ file }) => file === "src/new.ts"));
      return true;
    },
  );
});

test("G5 rejects unknown JSON schemas even when real jscpd exits successfully", (t) => {
  const repo = qualityFixture(t);
  repo.write("src/clone-a.ts", repeatedSource());
  repo.commit();
  interceptPnpm(
    repo.root,
    "if (args.includes('jscpd') && args.includes('--config')) { const path = process.cwd() + '/.superman-ci/duplication/jscpd-report.json'; const report = JSON.parse(readFileSync(path, 'utf8')); report.unknownSchema = 2; writeFileSync(path, JSON.stringify(report)); }",
  );
  const result = repo.runGate("G5");
  assert.equal(result.status, 1, result.output);
  assert.match(result.output, /unknown jscpd.*schema/u);
});

test("quality snapshots never treat source aliases as owned mutation or scan inputs", (t) => {
  const repo = qualityFixture(t);
  repo.write("src/clone-a.ts", repeatedSource());
  symlinkSync(join(repo.root, "src/clone-a.ts"), join(repo.root, "src/alias.ts"));
  repo.commit();
  const before = readFileSync(join(repo.root, "src/clone-a.ts"), "utf8");
  const result = repo.runGate("G5");
  assert.equal(result.status, 1, result.output);
  assert.match(result.output, /regular committed source/u);
  assert.equal(readFileSync(join(repo.root, "src/clone-a.ts"), "utf8"), before);
});

/** The changed-line survivors a refused pull-request G6 run reports. */
function changedLineSurvivors(error: GateFailure): { file: string; identity: string; status: string }[] {
  const match = /changed-line mutation survivor\(s\): (\[.*\])$/u.exec(error.message);
  assert.ok(match, error.message);
  return JSON.parse(match[1]);
}

/** A candidate whose selection (one weak.ts line, two new.ts mutants) is three instrumented mutants. */
function overBudgetCandidate(repo: ReturnType<typeof reviewedMutationFixture>) {
  return changedLineCandidate(repo, {
    "src/new.ts": "export function added(value: number) { return value + 20; }\n",
    "test/new.test.ts":
      "import { test, expect } from 'vitest'; import { added } from '../src/new.ts'; test('added', () => { expect(added(1)).toBe(21); });\n",
  });
}

test("the ci stage hands a slow-lane-required G6 to g6-slow as deferred, never pass and never a job failure", (t) => {
  const repo = reviewedMutationFixture(t, 2);
  overBudgetCandidate(repo);
  const ci = repo.runGate("G6", ["--stage", "ci", "--mutation-lane", "fast"], {}, 120_000);
  assert.equal(ci.status, 0, ci.output);
  const result = ci.receipt.results[0];
  assert.equal(result.status, "deferred");
  assert.equal(result.reason, "slow lane: g6-slow carries the verdict");
  assert.equal(result.kind, "slow-lane-required");
  assert.deepEqual(result.slowLane, { required: true, mutants: 10, budget: 2 });
  assert.equal(ci.receipt.verdict, "deferred");
  // A local stage has no g6-slow job to carry the verdict: it stays a failure.
  const local = repo.runGate("G6", ["--mutation-lane", "fast"], {}, 120_000);
  assert.equal(local.status, 1, local.output);
  assert.equal(local.receipt.results[0].status, "fail");
  assert.equal(local.receipt.verdict, "fail");
});

const headRefRestored = new WeakSet<TestContext>();

/**
 * Set `process.env.HEAD_REF` for the current test context and restore its
 * original value once when that context finishes. Guarding registration with a
 * WeakSet prevents Node's FIFO `t.after()` hooks from restoring an intermediate
 * value when a helper runs more than once in the same context.
 */
function withHeadRef(t: TestContext, ref: string): void {
  if (!headRefRestored.has(t)) {
    headRefRestored.add(t);
    const previousRef = process.env.HEAD_REF;
    t.after(() => {
      if (previousRef === undefined) delete process.env.HEAD_REF;
      else process.env.HEAD_REF = previousRef;
    });
  }
  process.env.HEAD_REF = ref;
}

/**
 * The environment the driver hands the quality module: the fixture's pinned
 * pnpm on PATH and no inherited Git state.
 */
function stagedEnvironment(root: string): NodeJS.ProcessEnv {
  const isolated = fixtureEnvironment();
  return { ...isolated, PATH: `${join(root, ".tools")}${delimiter}${isolated.PATH ?? ""}` };
}

/** A spec-kind baseline refresh over `reviewedMutationFixture`, with its candidate `qualityInputsHash`. */
function mutationRefreshFixture(t: TestContext, budget?: number) {
  withHeadRef(t, "spec/demo");
  const repo = reviewedMutationFixture(t, budget);
  const base = repo.git("rev-parse", "HEAD").trim();
  const floor = repo.initial.metrics.mutationScore as number;
  repo.git("switch", "--quiet", "-c", "spec/demo");
  const config = JSON.parse(readFileSync(join(repo.root, "stryker.config.json"), "utf8"));
  repo.write("stryker.config.json", JSON.stringify({ ...config, timeoutMS: config.timeoutMS + 1 }));
  const record = (fields: Record<string, unknown>) => {
    repo.write("superman.ratchet.json", JSON.stringify({ jscpdPct: 0, mutationScore: floor, ...fields }));
    return repo.commit();
  };
  let identity: string | undefined;
  assert.throws(
    () =>
      qualityGate(
        "G6",
        repo.root,
        base,
        record({ qualityInputsHash: repo.initial.evidence.qualityInputsHash }),
        fixtureEnvironment(),
        {
          scope: "full",
          changedFiles: [],
          mutation: "pull-request",
        },
      ),
    (error: unknown) => {
      identity = /actual ([a-f0-9]{64})/u.exec(String(error))?.[1];
      return identity !== undefined;
    },
  );
  assert.ok(identity);
  return { repo, base, floor, identity, record };
}

test("a recorded mutation refresh is measured whole, cites its decision and shows the floor it moves", (t) => {
  const { repo, base, floor, identity, record } = mutationRefreshFixture(t);
  const run = (head: string) =>
    qualityGate("G6", repo.root, base, head, fixtureEnvironment(), {
      scope: "full",
      changedFiles: [],
      mutation: "pull-request",
    });
  // Without a cited decision the refresh is refused before it is measured.
  assert.throws(
    () => run(record({ qualityInputsHash: identity })),
    /baseline refresh must cite the decision that approves it/u,
  );
  const outcome = run(record({ qualityInputsHash: identity, decision: "gate1-preparation.md#49" }));
  assert.equal(outcome.status, "pass", JSON.stringify(outcome));
  assert.deepEqual((outcome.evidence as { floor?: unknown }).floor, {
    from: floor,
    to: floor,
    decision: "gate1-preparation.md#49",
  });
  assert.match(
    outcome.reason ?? "",
    /verified baseline refresh: mutation floor .* -> .* \(decision gate1-preparation\.md#49\)/u,
  );
  // The same record on an ordinary branch is refused: the candidate's own
  // identity is not proof that a spec-kind PR reviewed the change.
  withHeadRef(t, "ticket/demo-01");
  assert.throws(
    () => run(record({ qualityInputsHash: identity, decision: "gate1-preparation.md#49" })),
    /only a spec-kind PR can refresh a recorded baseline/u,
  );
});

test("an over-budget mutation refresh fails the fast lane as slow-lane-required before measuring and defers in ci", (t) => {
  const { repo, base, identity, record } = mutationRefreshFixture(t, 2);
  const head = record({ qualityInputsHash: identity, decision: "gate1-preparation.md#62" });
  interceptPnpm(
    repo.root,
    "if (args.includes('stryker') && args.includes('run') && !args.includes('--dryRunOnly')) throw new Error('fast lane must not execute full Stryker measurement for an over-budget refresh');",
  );
  const env = stagedEnvironment(repo.root);
  assert.throws(
    () => qualityGate("G6", repo.root, base, head, env, { scope: "full", changedFiles: [], mutation: "pull-request" }),
    (error: unknown) => {
      assert.ok(error instanceof GateFailure, String(error));
      assert.equal(error.kind, "slow-lane-required");
      assert.match(
        error.message,
        /slow lane required: the baseline refresh instruments 14 mutant\(s\), over the declared fast-lane budget of 2/u,
      );
      assert.deepEqual(error.evidence, { slowLane: { required: true, mutants: 14, budget: 2 } });
      return true;
    },
  );
  const ci = repo.runGate("G6", ["--stage", "ci", "--mutation-lane", "fast"], { HEAD_REF: "spec/demo" }, 120_000);
  assert.equal(ci.status, 0, ci.output);
  const result = ci.receipt.results[0];
  assert.equal(result.status, "deferred");
  assert.equal(result.reason, "slow lane: g6-slow carries the verdict");
  assert.equal(result.kind, "slow-lane-required");
  assert.deepEqual(result.slowLane, { required: true, mutants: 14, budget: 2 });
  assert.equal(ci.receipt.verdict, "deferred");
  const local = repo.runGate("G6", ["--mutation-lane", "fast"], { HEAD_REF: "spec/demo" }, 120_000);
  assert.equal(local.status, 1, local.output);
  assert.equal(local.receipt.results[0].status, "fail");
  assert.equal(local.receipt.verdict, "fail");
});

test("the slow lane measures an over-budget mutation refresh whole, records slowLane and floor, and refuses a forged score", (t) => {
  const { repo, base, floor, identity, record } = mutationRefreshFixture(t, 2);
  const head = record({ qualityInputsHash: identity, decision: "gate1-preparation.md#62" });
  const outcome = qualityGate("G6", repo.root, base, head, fixtureEnvironment(), {
    scope: "full",
    changedFiles: [],
    mutation: "pull-request",
    slowLane: true,
  });
  assert.equal(outcome.status, "pass", JSON.stringify(outcome));
  assert.deepEqual((outcome.evidence as { slowLane?: unknown }).slowLane, {
    required: true,
    mutants: 14,
    budget: 2,
  });
  assert.deepEqual((outcome.evidence as { floor?: unknown }).floor, {
    from: floor,
    to: floor,
    decision: "gate1-preparation.md#62",
  });
  assert.match(
    outcome.reason ?? "",
    /verified baseline refresh: mutation floor .* -> .* \(decision gate1-preparation\.md#62\)/u,
  );
  const forged = record({ qualityInputsHash: identity, mutationScore: 0, decision: "gate1-preparation.md#62" });
  assert.throws(
    () =>
      qualityGate("G6", repo.root, base, forged, fixtureEnvironment(), {
        scope: "full",
        changedFiles: [],
        mutation: "pull-request",
        slowLane: true,
      }),
    (error: unknown) => {
      assert.ok(error instanceof GateFailure, String(error));
      assert.equal(error.kind, "policy-refusal");
      assert.match(error.message, /forged baseline metric/u);
      return true;
    },
  );
});

test("the slow lane is n/a for an in-budget mutation refresh at the exact budget boundary while the fast lane measures it", (t) => {
  const { repo, base, floor, identity, record } = mutationRefreshFixture(t, 14);
  const head = record({ qualityInputsHash: identity, decision: "gate1-preparation.md#62" });
  const slow = qualityGate("G6", repo.root, base, head, fixtureEnvironment(), {
    scope: "full",
    changedFiles: [],
    mutation: "pull-request",
    slowLane: true,
  });
  assert.equal(slow.status, "n/a", JSON.stringify(slow));
  assert.match(slow.reason ?? "", /within the fast lane's budget/u);
  assert.deepEqual((slow.evidence as { slowLane?: unknown }).slowLane, { required: false });
  const fast = qualityGate("G6", repo.root, base, head, fixtureEnvironment(), {
    scope: "full",
    changedFiles: [],
    mutation: "pull-request",
    slowLane: false,
  });
  assert.equal(fast.status, "pass", JSON.stringify(fast));
  assert.deepEqual((fast.evidence as { slowLane?: unknown }).slowLane, {
    required: false,
    mutants: 14,
    budget: 14,
  });
  assert.deepEqual((fast.evidence as { floor?: unknown }).floor, {
    from: floor,
    to: floor,
    decision: "gate1-preparation.md#62",
  });
});

test("a baseline refresh fails closed as incomplete-report when measured mutants differ from the routing count", (t) => {
  const { repo, base, identity, record } = mutationRefreshFixture(t);
  const head = record({ qualityInputsHash: identity, decision: "gate1-preparation.md#62" });
  interceptPnpm(
    repo.root,
    "if (args.includes('stryker') && args.includes('run') && args.includes('--dryRunOnly')) { result.stdout = (result.stdout ?? '').replace(/with \\d+ mutant\\(s\\)/u, 'with 13 mutant(s)'); }",
  );
  const env = stagedEnvironment(repo.root);
  assert.throws(
    () => qualityGate("G6", repo.root, base, head, env, { scope: "full", changedFiles: [], mutation: "pull-request" }),
    (error: unknown) => {
      assert.ok(error instanceof GateFailure, String(error));
      assert.equal(error.kind, "incomplete-report");
      assert.match(error.message, /the measurement instrumented 14 mutant\(s\), not the 13 the routing counted/u);
      return true;
    },
  );
});

test("a first-baseline initialization routes over-budget work to g6-slow and skips it when within budget", (t) => {
  withHeadRef(t, "spec/init-baseline");
  const initRepo = (budget: number) => {
    const repo = qualityFixture(t, "ticket/demo-01", (r) => {
      const config = JSON.parse(readFileSync(join(r.root, ".superman/ci/bootstrap.json"), "utf8"));
      config.quality.mutation.budget = budget;
      r.write(".superman/ci/bootstrap.json", JSON.stringify(config));
    });
    repo.write(
      "src/classify.ts",
      "export function classify(value: number) { return value > 0 ? 'positive' : 'other'; }\n",
    );
    repo.write(
      "test/classify.test.ts",
      "import { test, expect } from 'vitest'; import { classify } from '../src/classify.ts'; test('boundary', () => { expect(classify(1)).toBe('positive'); expect(classify(0)).toBe('other'); expect(classify(-1)).toBe('other'); });\n",
    );
    const base = repo.commit();
    const measured = repo.runGate("G6", [], {}, 120_000);
    assert.equal(measured.status, 0, measured.output);
    const initial = measured.receipt.results[0];
    repo.git("update-ref", "refs/remotes/origin/main", "HEAD");
    repo.git("switch", "--quiet", "-c", "spec/init-baseline");
    repo.write(
      "superman.ratchet.json",
      JSON.stringify({
        jscpdPct: 0,
        mutationScore: initial.metrics.mutationScore,
        qualityInputsHash: initial.evidence.qualityInputsHash,
      }),
    );
    const head = repo.commit();
    return { repo, base, head };
  };
  const over = initRepo(2);
  assert.throws(
    () =>
      qualityGate("G6", over.repo.root, over.base, over.head, fixtureEnvironment(), {
        scope: "full",
        changedFiles: [],
        mutation: "pull-request",
      }),
    (error: unknown) => {
      assert.ok(error instanceof GateFailure, String(error));
      assert.equal(error.kind, "slow-lane-required");
      assert.match(
        error.message,
        /slow lane required: the first-baseline initialization instruments 7 mutant\(s\), over the declared fast-lane budget of 2/u,
      );
      assert.deepEqual(error.evidence, { slowLane: { required: true, mutants: 7, budget: 2 } });
      return true;
    },
  );
  const slowPass = qualityGate("G6", over.repo.root, over.base, over.head, fixtureEnvironment(), {
    scope: "full",
    changedFiles: [],
    mutation: "pull-request",
    slowLane: true,
  });
  assert.equal(slowPass.status, "pass", JSON.stringify(slowPass));
  assert.equal(slowPass.reason, "verified first-baseline initialization");
  assert.deepEqual((slowPass.evidence as { slowLane?: unknown }).slowLane, { required: true, mutants: 7, budget: 2 });
  assert.equal((slowPass.evidence as { floor?: unknown }).floor, undefined);
  const under = initRepo(40);
  const slowSkip = qualityGate("G6", under.repo.root, under.base, under.head, fixtureEnvironment(), {
    scope: "full",
    changedFiles: [],
    mutation: "pull-request",
    slowLane: true,
  });
  assert.equal(slowSkip.status, "n/a", JSON.stringify(slowSkip));
  assert.match(slowSkip.reason ?? "", /within the fast lane's budget/u);
});

test("the slow lane is n/a for an unproposed first-source initialization", (t) => {
  const repo = qualityFixture(t);
  const base = repo.git("rev-parse", "HEAD").trim();
  repo.write(
    "src/classify.ts",
    "export function classify(value: number) { return value > 0 ? 'positive' : 'other'; }\n",
  );
  const head = repo.commit();
  const outcome = qualityGate("G6", repo.root, base, head, fixtureEnvironment(), {
    scope: "full",
    changedFiles: [],
    mutation: "pull-request",
    slowLane: true,
  });
  assert.equal(outcome.status, "n/a", JSON.stringify(outcome));
  assert.equal(outcome.reason, "slow lane: no changed-line selection; the whole-scope measurement is the fast job's");
  assert.deepEqual((outcome.evidence as { slowLane?: unknown }).slowLane, { required: false });
});

test("a manual scoped baseline refresh runs directly in the full lane without pull-request slow-lane routing", (t) => {
  const { repo, base, floor, identity, record } = mutationRefreshFixture(t, 2);
  const head = record({ qualityInputsHash: identity, decision: "gate1-preparation.md#62" });
  interceptPnpm(
    repo.root,
    "if (args.includes('stryker') && args.includes('--dryRunOnly')) throw new Error('full lane must not run pull-request routing count');",
  );
  const env = stagedEnvironment(repo.root);
  const outcome = qualityGate("G6", repo.root, base, head, env, {
    scope: "full",
    changedFiles: [],
    mutation: "full",
  });
  assert.equal(outcome.status, "pass", JSON.stringify(outcome));
  assert.equal((outcome.evidence as { slowLane?: unknown }).slowLane, undefined);
  assert.deepEqual((outcome.evidence as { floor?: unknown }).floor, {
    from: floor,
    to: floor,
    decision: "gate1-preparation.md#62",
  });
});

test("withHeadRef restores process.env.HEAD_REF cleanly across repeated calls and subtests", async (t) => {
  const original = process.env.HEAD_REF;
  await t.test("repeated calls on one context restore original", (st) => {
    withHeadRef(st, "spec/demo");
    withHeadRef(st, "spec/demo-2");
    withHeadRef(st, "ticket/demo-01");
    assert.equal(process.env.HEAD_REF, "ticket/demo-01");
  });
  assert.equal(process.env.HEAD_REF, original);
  await t.test("nested restoration preserves a non-undefined outer value", async (st) => {
    withHeadRef(st, "spec/outer");
    await st.test("inner subtest restores outer", (inner) => {
      withHeadRef(inner, "spec/inner-1");
      withHeadRef(inner, "spec/inner-2");
      assert.equal(process.env.HEAD_REF, "spec/inner-2");
    });
    assert.equal(process.env.HEAD_REF, "spec/outer");
  });
  assert.equal(process.env.HEAD_REF, original);
});

test("a pull-request baseline refresh shares one Stryker deadline across its count and measurement in both fast and slow lanes", async (t) => {
  const beforeRef = process.env.HEAD_REF;
  for (const [budget, slowLane, expectedCap] of [
    [40, false, 1_500_000],
    [2, true, 4_500_000],
  ] as const) {
    await t.test(slowLane ? "slow lane" : "fast lane", (st) => {
      const { repo, base, identity, record } = mutationRefreshFixture(st, budget);
      const head = record({ qualityInputsHash: identity, decision: "gate1-preparation.md#62" });
      interceptPnpm(
        repo.root,
        "if (args.includes('stryker') && args.includes('run') && !args.includes('--dryRunOnly')) throw new Error('spent deadline must prevent mutate() from spawning');",
      );
      const env = stagedEnvironment(repo.root);
      const originalNow = performance.now.bind(performance);
      let calls = 0;
      performance.now = () => {
        calls += 1;
        return calls === 1 ? 1_000 : 1_000 + expectedCap + 1;
      };
      try {
        assert.throws(
          () =>
            qualityGate("G6", repo.root, base, head, env, {
              scope: "full",
              changedFiles: [],
              mutation: "pull-request",
              slowLane,
            }),
          (error: unknown) => {
            assert.ok(error instanceof GateFailure, String(error));
            assert.equal(error.kind, "failed-command");
            assert.match(
              error.message,
              new RegExp(`the pull-request lane's ${expectedCap} ms Stryker deadline is spent`, "u"),
            );
            return true;
          },
        );
      } finally {
        performance.now = originalNow;
      }
    });
    assert.equal(process.env.HEAD_REF, beforeRef);
  }
});

test("isolated timeout replays during a pull-request refresh fail closed before spawning when the lane deadline is spent", async (t) => {
  const beforeRef = process.env.HEAD_REF;
  for (const [budget, slowLane, expectedCap] of [
    [40, false, 1_500_000],
    [2, true, 4_500_000],
  ] as const) {
    await t.test(slowLane ? "slow lane" : "fast lane", (st) => {
      const { repo, base, identity, record } = mutationRefreshFixture(st, budget);
      const head = record({ qualityInputsHash: identity, decision: "gate1-preparation.md#62" });
      interceptPnpm(
        repo.root,
        "if (args.includes('stryker') && args.includes('run') && !args.includes('--dryRunOnly')) { const mutateArg = args[args.indexOf('--mutate') + 1] ?? ''; if (mutateArg.includes(':')) throw new Error('spent deadline must prevent isolated replay from spawning'); const path = process.cwd() + '/.superman-ci/mutation.json'; const report = JSON.parse(readFileSync(path, 'utf8')); const firstFile = Object.keys(report.files).sort()[0]; const mutant = report.files[firstFile].mutants.find((m) => m.status !== 'Ignored'); mutant.status = 'Timeout'; mutant.statusReason = 'Hit limit reached (501/500)'; delete mutant.killedBy; writeFileSync(path, JSON.stringify(report)); }",
      );
      const env = stagedEnvironment(repo.root);
      const originalNow = performance.now.bind(performance);
      let calls = 0;
      // Call 1 is countMutants and call 2 is mutate(); advance past the lane
      // deadline before the isolated replay loop runs.
      performance.now = () => {
        calls += 1;
        return calls <= 2 ? 1_000 : 1_000 + expectedCap + 1;
      };
      try {
        assert.throws(
          () =>
            qualityGate("G6", repo.root, base, head, env, {
              scope: "full",
              changedFiles: [],
              mutation: "pull-request",
              slowLane,
            }),
          (error: unknown) => {
            assert.ok(error instanceof GateFailure, String(error));
            assert.equal(error.kind, "incomplete-report");
            assert.match(error.message, /invalid measurement after 1 isolated replay\(s\)/u);
            assert.match(
              error.message,
              new RegExp(`the pull-request lane's ${expectedCap} ms Stryker deadline is spent`, "u"),
            );
            assert.doesNotMatch(error.message, /spent deadline must prevent isolated replay from spawning/u);
            return true;
          },
        );
      } finally {
        performance.now = originalNow;
      }
    });
    assert.equal(process.env.HEAD_REF, beforeRef);
  }
});

test("strykerTimeoutPolicy deducts isolated replays from pull-request refresh deadlines and fails closed when spent", () => {
  const TOOL_CALL_MS = 120_000;
  const strykerRun = ["stryker", "run", "stryker.config.json"];
  const strykerCount = [...strykerRun, "--dryRunOnly"];

  for (const [slowLane, expectedCap] of [
    [false, 1_500_000],
    [true, 4_500_000],
  ] as const) {
    const policy = strykerTimeoutPolicy({
      gate: "G6",
      lane: "pull-request",
      changedLines: true,
      slowLane,
      hasBaseline: true,
      hasProposed: true,
    });
    assert.equal(policy.defaultTimeout, expectedCap);
    assert.equal(policy.laneCap, expectedCap);
    assert.equal(policy.deadlineSpent, false);
    assert.equal(
      policy.timeoutFor(["stryker", "--version"], false, () => 0),
      expectedCap,
    );
    assert.equal(
      policy.timeoutFor(["vitest", "--version"], false, () => 9_999_999),
      expectedCap,
    );
    assert.equal(
      policy.timeoutFor(strykerCount, false, () => 1_000),
      expectedCap,
    );
    assert.equal(
      policy.timeoutFor(strykerRun, false, () => 101_000),
      expectedCap - 100_000,
    );
    // Remaining >= TOOL_CALL_MS caps replay at TOOL_CALL_MS, never SLOW_REFRESH / WHOLE_SCOPE.
    assert.equal(
      policy.timeoutFor(strykerRun, true, () => 201_000),
      TOOL_CALL_MS,
    );
    // 0 < remaining < TOOL_CALL_MS caps replay at remaining.
    assert.equal(
      policy.timeoutFor(strykerRun, true, () => 1_000 + expectedCap - 45_000),
      45_000,
    );
    assert.equal(policy.deadlineSpent, false);
    // remaining <= 0 fails closed before spawnSync.
    assert.throws(
      () => policy.timeoutFor(strykerRun, true, () => 1_000 + expectedCap),
      (error: unknown) => {
        assert.ok(error instanceof GateFailure, String(error));
        assert.equal(error.kind, "failed-command");
        assert.match(
          error.message,
          new RegExp(`the pull-request lane's ${expectedCap} ms Stryker deadline is spent`, "u"),
        );
        return true;
      },
    );
    assert.equal(policy.deadlineSpent, true);
  }
});

test("strykerTimeoutPolicy enforces changed-line replay deadlines and caps non-deadline replays at TOOL_CALL_MS", () => {
  const TOOL_CALL_MS = 120_000;
  const WHOLE_SCOPE_MS = 6_000_000;
  const strykerRun = ["stryker", "run", "stryker.config.json"];
  const strykerCount = [...strykerRun, "--dryRunOnly"];

  const fastChanged = strykerTimeoutPolicy({
    gate: "G6",
    lane: "pull-request",
    changedLines: true,
    slowLane: false,
    hasBaseline: true,
    hasProposed: false,
  });
  assert.equal(fastChanged.defaultTimeout, TOOL_CALL_MS);
  assert.equal(fastChanged.laneCap, 60_000);
  assert.equal(
    fastChanged.timeoutFor(strykerCount, false, () => 1_000),
    60_000,
  );
  assert.equal(
    fastChanged.timeoutFor(strykerRun, true, () => 36_000),
    25_000,
  );
  assert.throws(
    () => fastChanged.timeoutFor(strykerRun, true, () => 61_001),
    /the pull-request lane's 60000 ms Stryker deadline is spent/u,
  );

  const slowChanged = strykerTimeoutPolicy({
    gate: "G6",
    lane: "pull-request",
    changedLines: true,
    slowLane: true,
    hasBaseline: true,
    hasProposed: false,
  });
  assert.equal(slowChanged.laneCap, 3_000_000);
  assert.equal(
    slowChanged.timeoutFor(strykerCount, false, () => 1_000),
    3_000_000,
  );
  assert.equal(
    slowChanged.timeoutFor(strykerRun, true, () => 1_001_000),
    TOOL_CALL_MS,
  );
  assert.equal(
    slowChanged.timeoutFor(strykerRun, true, () => 2_971_000),
    30_000,
  );
  assert.throws(
    () => slowChanged.timeoutFor(strykerRun, true, () => 3_001_000),
    /the pull-request lane's 3000000 ms Stryker deadline is spent/u,
  );

  for (const [options, expectedDefault] of [
    [
      { gate: "G6", lane: "corpus", changedLines: false, slowLane: false, hasBaseline: true, hasProposed: false },
      WHOLE_SCOPE_MS,
    ],
    [
      { gate: "G6", lane: "full", changedLines: false, slowLane: false, hasBaseline: true, hasProposed: true },
      WHOLE_SCOPE_MS,
    ],
    [
      { gate: "G6", lane: "pull-request", changedLines: true, slowLane: false, hasBaseline: false, hasProposed: false },
      WHOLE_SCOPE_MS,
    ],
    [
      { gate: "G6", lane: "pull-request", changedLines: false, slowLane: false, hasBaseline: true, hasProposed: true },
      1_500_000,
    ],
    [
      { gate: "G5", lane: "pull-request", changedLines: true, slowLane: false, hasBaseline: true, hasProposed: false },
      TOOL_CALL_MS,
    ],
    [
      { gate: "G5", lane: "pull-request", changedLines: true, slowLane: false, hasBaseline: true, hasProposed: true },
      1_500_000,
    ],
  ] as const) {
    const policy = strykerTimeoutPolicy(options);
    assert.equal(policy.defaultTimeout, expectedDefault);
    assert.equal(policy.laneCap, undefined);
    assert.equal(
      policy.timeoutFor(strykerRun, false, () => 0),
      expectedDefault,
    );
    assert.equal(
      policy.timeoutFor(strykerRun, true, () => 0),
      TOOL_CALL_MS,
    );
    assert.equal(policy.deadlineSpent, false);
  }

  const defaultClock = strykerTimeoutPolicy({
    gate: "G6",
    lane: "pull-request",
    changedLines: true,
    slowLane: false,
    hasBaseline: true,
    hasProposed: false,
  });
  const initial = defaultClock.timeoutFor(strykerCount);
  assert.ok(initial > 0 && initial <= 60_000);
});

test("the CI workflow keeps a 75-minute PR bootstrap ceiling, 120-minute nightly ceiling, and 90-minute g6-slow ceiling", () => {
  const root = resolve(import.meta.dirname, "../..");
  const workflow = readFileSync(join(root, ".github/workflows/ci.yml"), "utf8");
  const bootstrapStart = workflow.indexOf("\n  bootstrap:\n");
  const g6SlowStart = workflow.indexOf("\n  g6-slow:\n");
  assert.ok(bootstrapStart > 0 && g6SlowStart > bootstrapStart);
  const bootstrapJob = workflow.slice(bootstrapStart, g6SlowStart);
  const g6SlowJob = workflow.slice(g6SlowStart);
  assert.match(
    bootstrapJob,
    /^\s*timeout-minutes:\s*\$\{\{\s*\(github\.event_name == 'schedule' \|\| github\.event_name == 'workflow_dispatch'\)\s*&&\s*120\s*\|\|\s*75\s*\}\}\s*$/mu,
  );
  assert.match(g6SlowJob, /^\s*timeout-minutes:\s*90\s*$/mu);
});

test("a selection over the declared budget fails the fast lane as slow-lane-required before measuring", (t) => {
  const repo = reviewedMutationFixture(t, 2);
  const base = repo.git("rev-parse", "HEAD").trim();
  const head = overBudgetCandidate(repo);
  assert.throws(
    () =>
      qualityGate("G6", repo.root, base, head, fixtureEnvironment(), {
        scope: "full",
        changedFiles: [],
        mutation: "pull-request",
      }),
    (error: unknown) => {
      assert.ok(error instanceof GateFailure);
      assert.equal(error.kind, "slow-lane-required");
      assert.match(error.message, /slow lane required/u);
      assert.deepEqual(error.evidence, { slowLane: { required: true, mutants: 10, budget: 2 } });
      return true;
    },
  );
});

test("the fast lane's 60 s bounds its whole Stryker part, the count and the measurement together", (t) => {
  const repo = reviewedMutationFixture(t);
  const base = repo.git("rev-parse", "HEAD").trim();
  const head = changedLineCandidate(repo, {});
  // Each Stryker call stays well inside 60 s on its own (40 s and 30 s of
  // added wait); together they spend more than the fast lane's 60 s.
  interceptPnpm(
    repo.root,
    "if (args.includes('stryker') && args.includes('run')) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, args.includes('--dryRunOnly') ? 40_000 : 30_000);",
  );
  const env = stagedEnvironment(repo.root);
  assert.throws(
    () => qualityGate("G6", repo.root, base, head, env, { scope: "full", changedFiles: [], mutation: "pull-request" }),
    (error: unknown) => {
      assert.ok(error instanceof GateFailure, String(error));
      assert.equal(error.kind, "failed-command");
      return true;
    },
  );
});

test("the slow lane measures the over-budget selection under the same rule", (t) => {
  const repo = reviewedMutationFixture(t, 2);
  const base = repo.git("rev-parse", "HEAD").trim();
  const head = overBudgetCandidate(repo);
  const outcome = qualityGate("G6", repo.root, base, head, fixtureEnvironment(), {
    scope: "full",
    changedFiles: [],
    mutation: "pull-request",
    slowLane: true,
  });
  assert.equal(outcome.status, "pass", JSON.stringify(outcome));
  const comparison = (outcome.metrics as { comparison?: { blocking: number; candidate: { totalMutants: number } } })
    .comparison;
  assert.equal(comparison?.candidate.totalMutants, 8);
  assert.equal(comparison?.blocking, 3);
  assert.deepEqual((outcome.evidence as { slowLane?: unknown }).slowLane, { required: true, mutants: 10, budget: 2 });
});

test("the slow lane is n/a when the fast lane's budget covers the selection", (t) => {
  const repo = reviewedMutationFixture(t, 10);
  const base = repo.git("rev-parse", "HEAD").trim();
  const head = overBudgetCandidate(repo);
  const outcome = qualityGate("G6", repo.root, base, head, fixtureEnvironment(), {
    scope: "full",
    changedFiles: [],
    mutation: "pull-request",
    slowLane: true,
  });
  assert.equal(outcome.status, "n/a", JSON.stringify(outcome));
  assert.match(outcome.reason ?? "", /within the fast lane's budget/u);
});

test("the receipt names a slow-lane-required G6 with its count and budget", (t) => {
  const repo = reviewedMutationFixture(t, 2);
  overBudgetCandidate(repo);
  const fast = repo.runGate("G6", ["--mutation-lane", "fast"], {}, 120_000);
  assert.equal(fast.status, 1, fast.output);
  const result = fast.receipt.results[0];
  assert.equal(result.kind, "slow-lane-required");
  assert.deepEqual(result.slowLane, { required: true, mutants: 10, budget: 2 });
  const slow = repo.runGate("G6", ["--mutation-lane", "slow"], {}, 120_000);
  assert.equal(slow.status, 0, slow.output);
  assert.equal(slow.receipt.mutationLane, "slow");
  assert.equal(slow.receipt.results[0].status, "pass");
});

test("G6 rejects a changed-line survivor even when the candidate exceeds the global floor", (t) => {
  const repo = reviewedMutationFixture(t);
  const base = repo.git("rev-parse", "HEAD").trim();
  // Change a code line (`>` becomes `>=`) and drop the boundary assertion that
  // would kill the `>=` -> `>` mutant: it survives on the changed line.
  repo.write(
    "src/classify.ts",
    "export function classify(value: number) { return value >= 0 ? 'positive' : 'other'; }\n",
  );
  const originalTests = readFileSync(join(repo.root, "test/classify.test.ts"), "utf8");
  repo.write("test/classify.test.ts", originalTests.replace("expect(classify(0)).toBe('other');", ""));
  const head = repo.commit();
  assert.throws(
    () =>
      qualityGate("G6", repo.root, base, head, fixtureEnvironment(), {
        scope: "full",
        changedFiles: [],
        mutation: "pull-request",
      }),
    (error: unknown) => {
      assert.ok(error instanceof GateFailure);
      assert.equal(error.kind, "mutation-survivor");
      assert.match(error.message, /src\/classify\.ts/);
      return true;
    },
  );
});

test("G6 keeps the whole-file comparable-scope rejection in the full lane", (t) => {
  const repo = reviewedMutationFixture(t);
  const base = repo.git("rev-parse", "HEAD").trim();
  repo.write(
    "src/classify.ts",
    "// changed existing file\nexport function classify(value: number) { return value > 0 ? 'positive' : 'other'; }\n",
  );
  const originalTests = readFileSync(join(repo.root, "test/classify.test.ts"), "utf8");
  repo.write("test/classify.test.ts", originalTests.replace("expect(classify(0)).toBe('other');", ""));
  const head = repo.commit();
  assert.throws(
    () =>
      qualityGate("G6", repo.root, base, head, fixtureEnvironment(), {
        scope: "full",
        changedFiles: [],
        mutation: "full",
      }),
    /comparable-scope mutation regression/u,
  );
});

test("a NoCoverage changed-line mutant fails the pull-request lane", (t) => {
  const repo = reviewedMutationFixture(t);
  const base = repo.git("rev-parse", "HEAD").trim();
  repo.write(
    "src/classify.ts",
    "export function classify(value: number) { return value > 0 ? 'positive' : 'other'; }\n" +
      "export const marker = 1 + 1;\n",
  );
  const head = repo.commit();
  // The marker's changed-line mutant is measured; force its raw outcome to
  // NoCoverage so the lane must still refuse it as a survivor.
  interceptPnpm(
    repo.root,
    "if (args.includes('stryker') && args.includes('run') && !args.includes('--dryRunOnly')) { const path = process.cwd() + '/.superman-ci/mutation.json'; const report = JSON.parse(readFileSync(path, 'utf8')); for (const entry of Object.values(report.files)) for (const m of entry.mutants) if (m.status === 'Survived') { m.status = 'NoCoverage'; delete m.coveredBy; delete m.killedBy; } writeFileSync(path, JSON.stringify(report)); }",
  );
  const env = stagedEnvironment(repo.root);
  assert.throws(
    () =>
      qualityGate("G6", repo.root, base, head, env, {
        scope: "full",
        changedFiles: [],
        mutation: "pull-request",
      }),
    (error: unknown) => {
      assert.ok(error instanceof GateFailure);
      assert.equal(error.kind, "mutation-survivor");
      assert.ok(changedLineSurvivors(error).some(({ status }) => status === "NoCoverage"));
      return true;
    },
  );
});

test("a reviewed disposition resolves a changed-line survivor in the pull-request lane", (t) => {
  const classifySource =
    "export function classify(value: number) { return value > 0 ? 'positive' : 'other'; }\n" +
    "export const marker = 1 + 1;\n";
  // Measure the survivor's identity in a fixture with no disposition.
  const probe = reviewedMutationFixture(t);
  const probeBase = probe.git("rev-parse", "HEAD").trim();
  probe.write("src/classify.ts", classifySource);
  const probeHead = probe.commit();
  let identity: string | undefined;
  try {
    qualityGate("G6", probe.root, probeBase, probeHead, fixtureEnvironment(), {
      scope: "full",
      changedFiles: [],
      mutation: "pull-request",
    });
  } catch (error) {
    assert.ok(error instanceof GateFailure);
    assert.equal(error.kind, "mutation-survivor");
    identity = changedLineSurvivors(error)[0].identity;
  }
  assert.ok(identity, "expected a changed-line survivor");
  // A fresh fixture records the reviewed equivalence alongside its baseline,
  // so the exact changed-line survivor resolves in the pull-request lane.
  const repo = dispositionMutationFixture(t, [
    {
      identity,
      file: "src/classify.ts",
      kind: "equivalent",
      status: "Survived",
      behaviour: "the marker sum",
      domain: "no caller reads marker",
      argument: "marker is exported for a later ticket and has no observer",
      evidence: "src/classify.ts at the bound bytes",
      approved: "2026-11-26",
      assumptions: [
        {
          path: "src/classify.ts",
          sha256: createHash("sha256").update(classifySource).digest("hex"),
        },
      ],
    },
  ]);
  const base = repo.git("rev-parse", "HEAD").trim();
  repo.write("src/classify.ts", classifySource);
  const head = repo.commit();
  const outcome = qualityGate("G6", repo.root, base, head, fixtureEnvironment(), {
    scope: "full",
    changedFiles: [],
    mutation: "pull-request",
  });
  assert.equal(outcome.status, "pass", JSON.stringify(outcome));
  const candidate = (
    outcome.metrics as {
      comparison?: {
        candidate: { mutants: { status: string; disposition?: unknown }[] };
      };
    }
  ).comparison?.candidate;
  const resolved = candidate?.mutants.filter((mutant) => mutant.disposition) ?? [];
  assert.equal(resolved.length, 1);
  assert.equal(resolved[0].status, "Survived");
});

test("a change inside a multi-line expression is measured: the pull-request lane mutates the changed file whole", (t) => {
  const repo = reviewedMutationFixture(t);
  repo.write(
    "src/logic.ts",
    "export function either(a: boolean, b: boolean) {\n  return (\n    a\n    && b\n  );\n}\n",
  );
  repo.write(
    "test/logic.test.ts",
    "import { test, expect } from 'vitest'; import { either } from '../src/logic.ts'; test('both', () => { expect(either(true, true)).toBe(true); });\n",
  );
  const base = repo.commit();
  // The change touches one line of a two-line logical expression. Every node
  // it changes spans both lines, so a line-range selector measures nothing;
  // the whole file is measured, and the weak test leaves `||` -> `&&` alive.
  repo.write(
    "src/logic.ts",
    "export function either(a: boolean, b: boolean) {\n  return (\n    a\n    || b\n  );\n}\n",
  );
  const head = repo.commit();
  assert.throws(
    () =>
      qualityGate("G6", repo.root, base, head, fixtureEnvironment(), {
        scope: "full",
        changedFiles: [],
        mutation: "pull-request",
      }),
    (error: unknown) => {
      assert.ok(error instanceof GateFailure, String(error));
      assert.equal(error.kind, "mutation-survivor");
      assert.ok(changedLineSurvivors(error).some(({ file }) => file === "src/logic.ts"));
      return true;
    },
  );
});

test("a survivor on an untouched line of a changed file is recorded, not blocking", (t) => {
  const repo = reviewedMutationFixture(t);
  const base = repo.git("rev-parse", "HEAD").trim();
  // weak.ts's first line has NoCoverage mutants in the base; the candidate
  // adds one killed line below it. The file is measured whole, and only the
  // added line's mutants block.
  const head = changedLineCandidate(repo, {});
  const outcome = qualityGate("G6", repo.root, base, head, fixtureEnvironment(), {
    scope: "full",
    changedFiles: [],
    mutation: "pull-request",
  });
  assert.equal(outcome.status, "pass", JSON.stringify(outcome));
  const comparison = (
    outcome.metrics as {
      comparison?: { blocking: number; recorded: { file: string; status: string }[] };
    }
  ).comparison;
  assert.equal(comparison?.blocking, 1);
  assert.ok(comparison?.recorded.length, JSON.stringify(comparison));
  assert.ok(comparison?.recorded.every(({ file, status }) => file === "src/weak.ts" && status === "NoCoverage"));
});

test("a mutant of an enclosing block that spans an added line blocks", (t) => {
  const repo = reviewedMutationFixture(t);
  repo.write("src/body.ts", "export function body(value: number) {\n  return value;\n}\n");
  repo.write(
    "test/body.test.ts",
    "import { test } from 'vitest'; import { body } from '../src/body.ts'; test('called', () => { body(1); });\n",
  );
  const base = repo.commit();
  // The added line is a comment inside the body: no mutant lies on it alone,
  // but the function body's BlockStatement mutant spans it and survives.
  repo.write("src/body.ts", "export function body(value: number) {\n  // the value, unchanged\n  return value;\n}\n");
  const head = repo.commit();
  assert.throws(
    () =>
      qualityGate("G6", repo.root, base, head, fixtureEnvironment(), {
        scope: "full",
        changedFiles: [],
        mutation: "pull-request",
      }),
    (error: unknown) => {
      assert.ok(error instanceof GateFailure, String(error));
      assert.equal(error.kind, "mutation-survivor");
      assert.ok(changedLineSurvivors(error).some(({ identity }) => identity.startsWith("BlockStatement:")));
      return true;
    },
  );
});

test("G6 changed lines are the candidate's own, read from the merge-base when the base moved on", (t) => {
  const repo = reviewedMutationFixture(t);
  const fork = repo.git("rev-parse", "HEAD").trim();
  // The candidate adds one killed line to weak.ts and keeps its first line,
  // whose mutants have no coverage.
  repo.write(
    "src/weak.ts",
    "export function unused(value: number) { return value > 10 ? 'high' : 'low'; }\nexport const marker = 2 + 3;\n",
  );
  repo.write(
    "test/weak.test.ts",
    "import { test, expect } from 'vitest'; import { marker } from '../src/weak.ts'; test('marker', () => { expect(marker).toBe(5); });\n",
  );
  const head = repo.commit();
  // The base then rewrites that first line. Read against the base, the
  // candidate's untouched first line looks added; read against the
  // merge-base, it is not the candidate's change.
  repo.git("checkout", "--quiet", "-b", "base-advance", fork);
  repo.write("src/weak.ts", "export function unused(value: number) { return value > 11 ? 'high' : 'low'; }\n");
  const base = repo.commit();
  const outcome = qualityGate("G6", repo.root, base, head, fixtureEnvironment(), {
    scope: "full",
    changedFiles: [],
    mutation: "pull-request",
  });
  assert.equal(outcome.status, "pass", JSON.stringify(outcome));
  const candidate = (outcome.metrics as { comparison?: { blocking: number; recorded: { status: string }[] } })
    .comparison;
  // Only the candidate's added line blocks; the base's rewrite of the first
  // line is not the candidate's, so its NoCoverage outcomes are recorded.
  assert.equal(candidate?.blocking, 1);
  assert.ok(candidate?.recorded.length);
});

test("a declared excluded mutator's mutants leave the measured population instead of refusing it as Ignored", (t) => {
  const repo = reviewedMutationFixture(t);
  const base = repo.git("rev-parse", "HEAD").trim();
  // The added line carries only a string literal, which the reviewed
  // stryker.config.json excludes: Stryker still instruments the mutant and
  // reports it Ignored, and the gate counts it as excluded, not as an
  // ambiguous outcome and not in the denominator.
  repo.write(
    "src/weak.ts",
    "export function unused(value: number) { return value > 10 ? 'high' : 'low'; }\nexport const label = 'added';\n",
  );
  const head = repo.commit();
  const outcome = qualityGate("G6", repo.root, base, head, fixtureEnvironment(), {
    scope: "full",
    changedFiles: [],
    mutation: "pull-request",
  });
  assert.equal(outcome.status, "pass", JSON.stringify(outcome));
  const comparison = (outcome.metrics as { comparison?: { blocking: number; candidate: { excluded: number } } })
    .comparison;
  // weak.ts's two literals and the added label: all three excluded, none judged.
  assert.equal(comparison?.candidate.excluded, 3);
  assert.equal(comparison?.blocking, 0);
});

/** A measured first source whose Stryker report the interceptor rewrites before the gate reads it. */
function rewrittenReport(t: TestContext, rewrite: string) {
  const repo = qualityFixture(t);
  repo.write(
    "src/classify.ts",
    "export function classify(value: number) { return value > 0 ? 'positive' : 'other'; }\n",
  );
  repo.write(
    "src/classify.test.ts",
    "import { test, expect } from 'vitest'; import { classify } from './classify.ts'; test('sides', () => { expect(classify(1)).toBe('positive'); expect(classify(0)).toBe('other'); });\n",
  );
  repo.commit();
  interceptPnpm(
    repo.root,
    `if (args.includes('stryker') && args.includes('run') && !args.includes('--dryRunOnly')) { const path = process.cwd() + '/.superman-ci/mutation.json'; const report = JSON.parse(readFileSync(path, 'utf8')); ${rewrite} writeFileSync(path, JSON.stringify(report)); }`,
  );
  return repo.runGate("G6");
}

test("an Ignored mutant no declared exclusion caused is refused as an ambiguous outcome", (t) => {
  // A Killed mutant rewritten to Ignored under an undeclared mutator's reason.
  const result = rewrittenReport(
    t,
    "const m = Object.values(report.files)[0].mutants.find((m) => m.replacement === 'value >= 0'); m.status = 'Ignored'; m.statusReason = 'Ignored because of excluded mutation \"EqualityOperator\"'; delete m.killedBy; delete m.coveredBy; delete m.testsCompleted;",
  );
  assert.equal(result.status, 1, result.output);
  assert.match(result.receipt.results[0].reason, /incomplete or ambiguous mutation outcomes/u);
});

test("a declared exclusion the report's configuration did not apply is refused", (t) => {
  const result = rewrittenReport(t, "report.config.mutator = { ...report.config.mutator, excludedMutations: [] };");
  assert.equal(result.status, 1, result.output);
  assert.match(result.receipt.results[0].reason, /Stryker ran a different excluded-mutator set/u);
});

test("a deletion-only or comment-only change passes with no changed-line comparison", (t) => {
  const repo = reviewedMutationFixture(t);
  const base = repo.git("rev-parse", "HEAD").trim();
  // Only a comment is added to the existing file: no mutatable changed line.
  repo.write(
    "src/weak.ts",
    "// a comment, no code change\nexport function unused(value: number) { return value > 10 ? 'high' : 'low'; }\n",
  );
  const head = repo.commit();
  const outcome = qualityGate("G6", repo.root, base, head, fixtureEnvironment(), {
    scope: "full",
    changedFiles: [],
    mutation: "pull-request",
  });
  assert.equal(outcome.status, "pass", JSON.stringify(outcome));
  assert.match(outcome.reason ?? "", /no mutant overlaps an added line/u);
  assert.equal((outcome.metrics as { comparison?: { blocking: number } }).comparison?.blocking, 0);
});

test("G6 keeps caller work and indexes intact under inherited Git overrides and withholds runner credentials", (t) => {
  const repo = reviewedMutationFixture(t);
  const external = fixture(t);
  external.write("caller.txt", "staged work\n");
  external.git("add", "caller.txt");
  external.write("caller.txt", "unstaged work\n");
  const externalIndex = readFileSync(join(external.root, ".git/index"));
  const externalHead = external.git("rev-parse", "HEAD");
  repo.write(
    "src/classify.ts",
    "// changed existing file\nexport function classify(value: number) { return value > 0 ? 'positive' : 'other'; }\n",
  );
  repo.write(
    "test/classify.test.ts",
    `${readFileSync(join(repo.root, "test/classify.test.ts"), "utf8")}\ntest('runner receives no credentials', () => expect(process.env.QUALITY_SECRET_TOKEN).toBeUndefined());\n`,
  );
  const head = repo.commit();
  utimesSync(join(repo.root, "src/classify.ts"), new Date(), new Date(Date.now() + 10_000));
  const index = readFileSync(join(repo.root, ".git/index"));
  const refs = repo.git("show-ref");
  const source = readFileSync(join(repo.root, "src/classify.ts"), "utf8");
  const result = repo.runGate("G6", [], {
    GIT_DIR: join(external.root, ".git"),
    GIT_WORK_TREE: external.root,
    GIT_INDEX_FILE: join(external.root, ".git/index"),
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: "core.hooksPath",
    GIT_CONFIG_VALUE_0: "/not-real",
    QUALITY_SECRET_TOKEN: "must-not-reach-project-tests",
  });
  assert.equal(result.status, 0, result.output);
  assert.deepEqual(readFileSync(join(repo.root, ".git/index")), index);
  assert.equal(repo.git("rev-parse", "HEAD").trim(), head);
  assert.equal(repo.git("show-ref"), refs);
  assert.equal(readFileSync(join(repo.root, "src/classify.ts"), "utf8"), source);
  assert.deepEqual(readFileSync(join(external.root, ".git/index")), externalIndex);
  assert.equal(external.git("rev-parse", "HEAD"), externalHead);
  assert.equal(readFileSync(join(external.root, "caller.txt"), "utf8"), "unstaged work\n");
});

test("G6 rejects unknown mutant schemas in a real successful Stryker report", (t) => {
  const repo = qualityFixture(t);
  repo.write(
    "src/classify.ts",
    "export function classify(value: number) { return value > 0 ? 'positive' : 'other'; }\n",
  );
  repo.write(
    "test/classify.test.ts",
    "import { test, expect } from 'vitest'; import { classify } from '../src/classify.ts'; test('boundary', () => { expect(classify(1)).toBe('positive'); expect(classify(0)).toBe('other'); expect(classify(-1)).toBe('other'); });\n",
  );
  repo.commit();
  interceptPnpm(
    repo.root,
    "if (args.includes('stryker') && args.includes('run')) { const path = process.cwd() + '/.superman-ci/mutation.json'; const report = JSON.parse(readFileSync(path, 'utf8')); report.files['src/classify.ts'].mutants[0].unknownSchema = true; writeFileSync(path, JSON.stringify(report)); }",
  );
  const result = repo.runGate("G6");
  assert.equal(result.status, 1, result.output);
  assert.match(result.output, /unknown or invalid Stryker mutant.*schema/u);
});

test("G6 does not silently promote an unmeasured whole-repo ratchet tightening", (t) => {
  const repo = reviewedMutationFixture(t);
  const baseline = JSON.parse(readFileSync(join(repo.root, "superman.ratchet.json"), "utf8"));
  baseline.mutationScore = 100;
  repo.write("superman.ratchet.json", JSON.stringify(baseline));
  repo.commit();
  const result = repo.runGate("G6");
  assert.equal(result.status, 1, result.output);
  assert.match(result.output, /whole-repo mutation ratchet.*below.*100/u);
});

test("malformed real quality reports identify unavailable JSON evidence", (t) => {
  for (const gate of ["G5", "G6"]) {
    const repo = measuredCandidate(t, gate);
    const tool = gate === "G5" ? "jscpd" : "stryker";
    const suffix = gate === "G5" ? "/.superman-ci/duplication/jscpd-report.json" : "/.superman-ci/mutation.json";
    const marker = gate === "G5" ? "--config" : "run";
    interceptPnpm(
      repo.root,
      `if (args.includes('${tool}') && args.includes('${marker}')) writeFileSync(process.cwd() + '${suffix}', '{invalid json');`,
    );
    const result = repo.runGate(gate);
    assert.equal(result.status, 1, result.output);
    assert.match(result.output, /invalid .* report JSON/u);
  }
});

test("reviewed tool/config/scope identity changes require a fresh Gate 1 baseline", (t) => {
  const repo = measuredCandidate(t, "G5");
  const measured = repo.runGate("G5");
  assert.equal(measured.status, 0, measured.output);
  repo.write(
    "superman.ratchet.json",
    JSON.stringify({
      jscpdPct: 0,
      mutationScore: 0,
      qualityInputsHash: measured.receipt.results[0].evidence.qualityInputsHash,
    }),
  );
  const config = JSON.parse(readFileSync(join(repo.root, ".jscpd.json"), "utf8"));
  config.minTokens = 51;
  repo.write(".jscpd.json", JSON.stringify(config));
  repo.commit();
  repo.git("update-ref", "refs/remotes/origin/main", "HEAD");
  repo.write("README.md", "later work under changed quality policy\n");
  repo.commit();
  for (const gate of ["G5", "G6"]) {
    const result = repo.runGate(gate);
    assert.equal(result.status, 1, result.output);
    assert.match(result.output, /qualityInputsHash scope\/tool\/config mismatch.*Gate 1/u);
  }
});

test("a mutation ratchet tightening is accepted only after a real whole-repo measurement", (t) => {
  const repo = reviewedMutationFixture(t);
  const baseline = JSON.parse(readFileSync(join(repo.root, "superman.ratchet.json"), "utf8"));
  baseline.mutationScore = 100;
  repo.write("superman.ratchet.json", JSON.stringify(baseline));
  repo.write(
    "test/classify.test.ts",
    `${readFileSync(join(repo.root, "test/classify.test.ts"), "utf8")}\ntest('previously uncovered boundaries', () => { expect(unused(11)).toBe('high'); expect(unused(10)).toBe('low'); expect(unused(9)).toBe('low'); });\n`,
  );
  repo.commit();
  const result = repo.runGate("G6");
  assert.equal(result.status, 0, result.output);
  const outcome = result.receipt.results[0];
  assert.equal(outcome.metrics.ratchetTightening.mutationScore, 100);
  assert.deepEqual(outcome.metrics.ratchetTightening.files, ["src/classify.ts", "src/weak.ts"]);
  assert.equal(outcome.metrics.comparison, undefined);
  assert.match(outcome.reason, /whole-repo mutation ratchet tightening measured/u);
});

test("nonempty quality scopes verify declared package pins and actual executable versions", async (t) => {
  for (const [gate, name, tool] of [
    ["G5", "jscpd", "jscpd"],
    ["G6", "@stryker-mutator/core", "stryker"],
    ["G6", "@stryker-mutator/vitest-runner", ""],
    ["G6", "vitest", "vitest"],
    ["G6", "typescript", "tsc"],
  ]) {
    await t.test(`${gate} declared ${name}`, (t) => {
      const repo = measuredCandidate(t, gate, name);
      const result = repo.runGate(gate);
      assert.equal(result.status, 1, result.output);
      assert.match(result.output, /pin mismatch/u);
    });
    if (tool)
      await t.test(`${gate} executable ${tool}`, (t) => {
        const repo = measuredCandidate(t, gate);
        interceptPnpm(
          repo.root,
          `if (args.includes('${tool}') && args.includes('--version')) result.stdout = 'wrong executable 0.0.0';`,
        );
        const result = repo.runGate(gate);
        assert.equal(result.status, 1, result.output);
        assert.match(result.output, /executable pin mismatch/u);
      });
  }
});

// These rejection paths were introduced in the preceding red/green slices.
// Each corruption is applied after the real pinned tool process has run.
test("quality gates fail closed on tool failures, missing reports and inconsistent counters/statuses", async (t) => {
  const cases = [
    ["G5", "missing report", "rmSync(path);"],
    ["G5", "tool exit", "result.status = 2;"],
    [
      "G5",
      "counters",
      "const report = JSON.parse(readFileSync(path, 'utf8')); report.statistics.total.sources = 99; writeFileSync(path, JSON.stringify(report));",
    ],
    ["G6", "missing report", "rmSync(path);"],
    ["G6", "tool exit", "result.status = 2;"],
    [
      "G6",
      "counters",
      "const report = JSON.parse(readFileSync(path, 'utf8')); report.files['src/classify.ts'].mutants.pop(); writeFileSync(path, JSON.stringify(report));",
    ],
    [
      "G6",
      "zero mutants",
      "const report = JSON.parse(readFileSync(path, 'utf8')); report.files['src/classify.ts'].mutants = []; writeFileSync(path, JSON.stringify(report));",
    ],
    [
      "G6",
      "unknown status",
      "const report = JSON.parse(readFileSync(path, 'utf8')); report.files['src/classify.ts'].mutants[0].status = 'UnknownStatus'; writeFileSync(path, JSON.stringify(report));",
    ],
    [
      "G6",
      "pending execution",
      "const report = JSON.parse(readFileSync(path, 'utf8')); const mutant = report.files['src/classify.ts'].mutants[0]; mutant.status = 'Pending'; mutant.testsCompleted = 0; delete mutant.coveredBy; delete mutant.killedBy; writeFileSync(path, JSON.stringify(report));",
    ],
  ];
  for (const [gate, scenario, action] of cases)
    await t.test(`${gate} ${scenario}`, (t) => {
      const repo = measuredCandidate(t, gate);
      const tool = gate === "G5" ? "jscpd" : "stryker";
      const suffix = gate === "G5" ? "/.superman-ci/duplication/jscpd-report.json" : "/.superman-ci/mutation.json";
      const marker = gate === "G5" ? "--config" : "run";
      interceptPnpm(
        repo.root,
        `if (args.includes('${tool}') && args.includes('${marker}')) { const path = process.cwd() + '${suffix}'; ${action} }`,
      );
      const result = repo.runGate(gate);
      assert.equal(result.status, 1, result.output);
      assert.equal(result.receipt.verdict, "fail");
      assert.match(result.output, /quality tool failed|missing|counter|unknown|ambiguous/iu);
    });
});

test("quality identities refuse unlisted local compiler inputs instead of silently omitting their contents", (t) => {
  const repo = qualityFixture(t);
  const compiler = JSON.parse(readFileSync(join(repo.root, "tsconfig.json"), "utf8"));
  compiler.extends = "./settings/strict.json";
  repo.write("tsconfig.json", JSON.stringify(compiler));
  repo.write("settings/strict.json", '{"compilerOptions":{"strict":true}}\n');
  repo.commit();
  repo.git("update-ref", "refs/remotes/origin/main", "HEAD");
  repo.write("src/clone-a.ts", repeatedSource());
  repo.commit();
  const result = repo.runGate("G5");
  assert.equal(result.status, 1, result.output);
  assert.match(result.output, /unmodeled quality policy input.*Gate 1/u);
});

test("explicit local policy inputs are hashed transitively and changes invalidate the reviewed baseline", (t) => {
  const repo = qualityFixture(t);
  const compiler = JSON.parse(readFileSync(join(repo.root, "tsconfig.json"), "utf8"));
  compiler.extends = "./settings/strict.json";
  repo.write("tsconfig.json", JSON.stringify(compiler));
  repo.write("settings/strict.json", '{"compilerOptions":{"strict":true}}\n');
  const config = JSON.parse(readFileSync(join(repo.root, ".superman/ci/bootstrap.json"), "utf8"));
  config.policyInputs.push("settings/strict.json");
  repo.write(".superman/ci/bootstrap.json", JSON.stringify(config));
  repo.commit();
  repo.git("update-ref", "refs/remotes/origin/main", "HEAD");
  repo.write("src/clone-a.ts", repeatedSource());
  repo.commit();
  const measured = repo.runGate("G5");
  assert.equal(measured.status, 0, measured.output);
  repo.write(
    "superman.ratchet.json",
    JSON.stringify({
      jscpdPct: 0,
      mutationScore: 0,
      qualityInputsHash: measured.receipt.results[0].evidence.qualityInputsHash,
    }),
  );
  repo.write("settings/strict.json", '{"compilerOptions":{"strict":false}}\n');
  repo.commit();
  repo.git("update-ref", "refs/remotes/origin/main", "HEAD");
  repo.commit();
  const result = repo.runGate("G5");
  assert.equal(result.status, 1, result.output);
  assert.match(result.output, /qualityInputsHash scope\/tool\/config mismatch/u);
});

test("G5 scans all tracked source even when a tracked path matches gitignore", (t) => {
  const repo = qualityFixture(t);
  repo.write(".gitignore", `${readFileSync(join(repo.root, ".gitignore"), "utf8")}src/clone-b.ts\n`);
  repo.commit();
  repo.git("update-ref", "refs/remotes/origin/main", "HEAD");
  repo.write("src/clone-a.ts", repeatedSource());
  repo.write("src/clone-b.ts", repeatedSource());
  repo.git("add", "-f", "src/clone-b.ts");
  repo.commit();
  const result = repo.runGate("G5");
  assert.equal(result.status, 0, result.output);
  assert.equal(result.receipt.results[0].metrics.sources, 2);
  assert.equal(result.receipt.results[0].metrics.jscpdPct, 50);
});

test("G6 does not silently reclassify an existing mutation scope as new through a rename", (t) => {
  const repo = reviewedMutationFixture(t);
  renameSync(join(repo.root, "src/classify.ts"), join(repo.root, "src/moved.ts"));
  repo.write(
    "test/classify.test.ts",
    readFileSync(join(repo.root, "test/classify.test.ts"), "utf8")
      .replace("../src/classify.ts", "../src/moved.ts")
      .replace("expect(classify(0)).toBe('other');", ""),
  );
  repo.commit();
  const result = repo.runGate("G6");
  assert.equal(result.status, 1, result.output);
  assert.match(result.output, /scope relocation.*Gate 1/u);
});

test("removing the final reviewed source scope reports n/a, not fabricated zero or perfect scores", (t) => {
  const repo = measuredCandidate(t, "G5");
  const measured = repo.runGate("G5");
  assert.equal(measured.status, 0, measured.output);
  repo.write(
    "superman.ratchet.json",
    JSON.stringify({
      jscpdPct: 0,
      mutationScore: 0,
      qualityInputsHash: measured.receipt.results[0].evidence.qualityInputsHash,
    }),
  );
  repo.commit();
  repo.git("update-ref", "refs/remotes/origin/main", "HEAD");
  rmSync(join(repo.root, "src/clone-a.ts"));
  repo.commit();
  for (const gate of ["G5", "G6"]) {
    const result = repo.runGate(gate);
    assert.equal(result.status, 0, result.output);
    const outcome = result.receipt.results[0];
    assert.equal(outcome.status, "n/a");
    assert.equal(outcome.metrics, undefined);
    assert.deepEqual(outcome.evidence.removed, ["src/clone-a.ts"]);
  }
});

test("G5 full-corpus scans cannot silently omit source above jscpd's default size cutoff", (t) => {
  const repo = qualityFixture(t);
  const source = `/* ${"padding".repeat(160_000)} */\n${repeatedSource()}`;
  repo.write("src/large-a.ts", source);
  repo.write("src/large-b.ts", source);
  repo.commit();
  const result = repo.runGate("G5");
  assert.equal(result.status, 0, result.output);
  assert.equal(result.receipt.results[0].metrics.sources, 2);
  assert.ok(result.receipt.results[0].metrics.clones > 0);
  assert.ok(result.receipt.results[0].metrics.jscpdPct > 0);
});

test("G5 rejects source-level jscpd exclusions instead of accepting a hidden duplication regression", (t) => {
  const repo = measuredCandidate(t, "G5");
  const measured = repo.runGate("G5");
  assert.equal(measured.status, 0, measured.output);
  repo.write(
    "superman.ratchet.json",
    JSON.stringify({
      jscpdPct: 0,
      mutationScore: 0,
      qualityInputsHash: measured.receipt.results[0].evidence.qualityInputsHash,
    }),
  );
  repo.commit();
  repo.git("update-ref", "refs/remotes/origin/main", "HEAD");
  repo.write(
    "src/clone-b.ts",
    `// jscpd:ignore-start\n${repeatedSource()}// jscpd:ignore-end\nexport const distinct = 2;\n`,
  );
  repo.commit();
  const result = repo.runGate("G5");
  assert.equal(result.status, 1, result.output);
  assert.match(result.output, /G5: source-level jscpd ignore range is forbidden/u);
});

test("G5 distinguishes inert directive names from effective block-comment exclusion ranges", (t) => {
  const repo = measuredCandidate(t, "G5");
  repo.write(
    "src/names.ts",
    `${repeatedSource()}export const examples = ["jscpd:ignore-start", "jscpd:ignore-end"];\n`,
  );
  repo.commit();
  const inert = repo.runGate("G5");
  assert.equal(inert.status, 0, inert.output);
  repo.write("src/clone-b.ts", `/* jscpd:ignore-start */\n${repeatedSource()}/* jscpd:ignore-end */\n`);
  repo.commit();
  const effective = repo.runGate("G5");
  assert.equal(effective.status, 1, effective.output);
  assert.match(effective.output, /G5: source-level jscpd ignore range is forbidden/u);
});

test("an empty source base does not erase the retained reviewed duplication baseline", (t) => {
  const repo = measuredCandidate(t, "G5");
  const measured = repo.runGate("G5");
  assert.equal(measured.status, 0, measured.output);
  repo.write(
    "superman.ratchet.json",
    JSON.stringify({
      jscpdPct: 0,
      mutationScore: 0,
      qualityInputsHash: measured.receipt.results[0].evidence.qualityInputsHash,
    }),
  );
  rmSync(join(repo.root, "src/clone-a.ts"));
  repo.commit();
  repo.git("update-ref", "refs/remotes/origin/main", "HEAD");
  repo.write("src/clone-a.ts", repeatedSource());
  repo.write("src/clone-b.ts", repeatedSource());
  repo.commit();
  const result = repo.runGate("G5");
  assert.equal(result.status, 1, result.output);
  assert.match(result.output, /duplication regression 50 > approved 0/u);
});

test("G5 counts a file jscpd leaves out below the token floor as a zero-duplication source beside the scanned corpus", (t) => {
  const repo = measuredCandidate(t, "G5");
  repo.write("src/small.ts", "export const small = 1;\n");
  repo.commit();
  const result = repo.runGate("G5");
  assert.equal(result.status, 0, result.output);
  const outcome = result.receipt.results[0];
  // jscpd scans clone-a alone (18 lines, 103 tokens); small.ts is 6 tokens on 1 line.
  assert.deepEqual(outcome.metrics, { jscpdPct: 0, clones: 0, sources: 2, lines: 18, tokens: 103 });
  assert.deepEqual(outcome.evidence.belowCloneFloor, [{ file: "src/small.ts", tokens: 6, lines: 1 }]);
});

test("G5 refuses a scan whose left-out file count matches the small files but whose totals name another set", (t) => {
  const repo = measuredCandidate(t, "G5");
  repo.write("src/small.ts", "export const small = 1;\n");
  repo.commit();
  // One source, as expected, but with small.ts's totals: the scan left out
  // clone-a, which is above both floors, and kept the file below them.
  interceptPnpm(
    repo.root,
    "if (args.includes('jscpd') && args.includes('--config') && !args.includes('--complexity')) { const path = process.cwd() + '/.superman-ci/duplication/jscpd-report.json'; const report = JSON.parse(readFileSync(path, 'utf8')); for (const total of [report.statistics.total, report.statistics.formats.typescript]) { total.tokens = 6; total.lines = 1; } writeFileSync(path, JSON.stringify(report)); }",
  );
  const result = repo.runGate("G5");
  assert.equal(result.status, 1, result.output);
  assert.match(result.output, /G5: the scanned corpus is not the files above the clone floors/u);
});

test("G5 counts a file jscpd leaves out below the line floor as a zero-duplication source, whatever its tokens", (t) => {
  const repo = measuredCandidate(t, "G5");
  // 56 tokens on one line: above the token floor, below the 5-line floor.
  repo.write("src/wide.ts", `export const wide = [${Array.from({ length: 25 }, (_, i) => i).join(", ")}];\n`);
  repo.commit();
  const result = repo.runGate("G5");
  assert.equal(result.status, 0, result.output);
  assert.equal(result.receipt.results[0].metrics.sources, 2);
  assert.deepEqual(result.receipt.results[0].evidence.belowCloneFloor, [{ file: "src/wide.ts", tokens: 56, lines: 1 }]);
});

test("G5 counts an empty file, which jscpd's per-file count cannot list, as a zero-duplication source", (t) => {
  const repo = measuredCandidate(t, "G5");
  repo.write("src/blank.ts", "");
  repo.commit();
  const result = repo.runGate("G5");
  assert.equal(result.status, 0, result.output);
  assert.equal(result.receipt.results[0].metrics.sources, 2);
  assert.deepEqual(result.receipt.results[0].evidence.belowCloneFloor, [{ file: "src/blank.ts", tokens: 0, lines: 0 }]);
});

test("G5 accepts a report without formats only from a scan that counted no source", (t) => {
  const repo = measuredCandidate(t, "G5");
  // clone-a is scanned, so the report must carry its format.
  interceptPnpm(
    repo.root,
    "if (args.includes('jscpd') && args.includes('--config') && !args.includes('--complexity')) { const path = process.cwd() + '/.superman-ci/duplication/jscpd-report.json'; const report = JSON.parse(readFileSync(path, 'utf8')); report.statistics.formats = {}; writeFileSync(path, JSON.stringify(report)); }",
  );
  const result = repo.runGate("G5");
  assert.equal(result.status, 1, result.output);
  assert.match(result.output, /G5: unknown jscpd reporter schema/u);
});

test("G5 refuses a per-file control count it cannot read, that omits a file with code, or that names a file twice", async (t) => {
  const scenarios = [
    ["unknown schema", "report.summary.by = 'tokens';", /unknown jscpd control count schema/u],
    [
      "an omitted file with code",
      "report.summary.files = report.summary.files.filter((entry) => !entry.path.endsWith('/src/small.ts')); report.summary.totalFiles -= 1;",
      /control count does not list src\/small\.ts, which is not whitespace-only/u,
    ],
    [
      "a file named twice",
      "report.summary.files.push(report.summary.files[0]); report.summary.totalFiles += 1;",
      /control count names src\/[a-z-]+\.ts outside or twice/u,
    ],
  ] as const;
  for (const [scenario, change, expected] of scenarios)
    await t.test(scenario, (t) => {
      const repo = measuredCandidate(t, "G5");
      repo.write("src/small.ts", "export const small = 1;\n");
      repo.commit();
      interceptPnpm(
        repo.root,
        `if (args.includes('--complexity')) { const path = process.cwd() + '/.superman-ci/duplication/control/jscpd-complexity.json'; const report = JSON.parse(readFileSync(path, 'utf8')); ${change} writeFileSync(path, JSON.stringify(report)); }`,
      );
      const result = repo.runGate("G5");
      assert.equal(result.status, 1, result.output);
      assert.match(result.output, expected);
    });
});

// --- G5: files below a clone floor --------------------------------------------
// jscpd 5.4.2 leaves a file out of `sources` when it has fewer than 50 tokens
// or fewer than 5 lines; such a file cannot hold a clone, so it counts as a
// source with zero duplication once jscpd's own per-file counts prove it small.

test("G5 counts a corpus whose every file is below the clone floor as zero-duplication sources", (t) => {
  const repo = qualityFixture(t);
  // Ticket 01's thin first module: 6 tokens on 1 line.
  repo.write("src/version.ts", 'export const version = "1.0.0";\n');
  repo.commit();
  const result = repo.runGate("G5");
  assert.equal(result.status, 0, result.output);
  const outcome = result.receipt.results[0];
  assert.equal(outcome.reason, "measured initialization; no approved-base source comparison");
  assert.deepEqual(outcome.metrics, { jscpdPct: 0, clones: 0, sources: 1, lines: 0, tokens: 0 });
  assert.deepEqual(outcome.evidence.belowCloneFloor, [{ file: "src/version.ts", tokens: 6, lines: 1 }]);
});

test("quality n/a cannot hide an unmodeled aliased filesystem policy input", (t) => {
  const repo = qualityFixture(t);
  repo.write(
    "vitest.config.ts",
    'import { readFileSync as load } from "node:fs";\nexport default JSON.parse(load(new URL("./settings/test-policy.json", import.meta.url), "utf8"));\n',
  );
  repo.write("settings/test-policy.json", '{"test":{"passWithNoTests":false}}\n');
  repo.commit();
  repo.git("update-ref", "refs/remotes/origin/main", "HEAD");
  repo.write("settings/test-policy.json", '{"test":{"passWithNoTests":true}}\n');
  repo.commit();
  for (const gate of ["G5", "G6"]) {
    const result = repo.runGate(gate);
    assert.equal(result.status, 1, result.output);
    assert.match(result.output, /G4: Cannot establish effective policy.*Filesystem/u);
    assert.equal(result.receipt.results[0].metrics, undefined);
  }
});

test("a retained mutation baseline cannot silently restart after its whole source scope was removed", (t) => {
  const repo = measuredCandidate(t, "G6");
  const measured = repo.runGate("G6");
  assert.equal(measured.status, 0, measured.output);
  repo.write(
    "superman.ratchet.json",
    JSON.stringify({
      jscpdPct: 0,
      mutationScore: 100,
      qualityInputsHash: measured.receipt.results[0].evidence.qualityInputsHash,
    }),
  );
  const source = readFileSync(join(repo.root, "src/classify.ts"), "utf8");
  rmSync(join(repo.root, "src/classify.ts"));
  rmSync(join(repo.root, "test/classify.test.ts"));
  repo.commit();
  repo.git("update-ref", "refs/remotes/origin/main", "HEAD");
  repo.write("src/classify.ts", source);
  repo.write(
    "test/classify.test.ts",
    'import { test, expect } from "vitest"; import { classify } from "../src/classify.ts"; test("export", () => expect(typeof classify).toBe("function"));\n',
  );
  repo.commit();
  const result = repo.runGate("G6");
  assert.equal(result.status, 1, result.output);
  assert.match(result.output, /retained mutation baseline.*empty base scope/u);
});

// --- Row 10: full-corpus G5 and fresh critical G6 evidence ------------------

test("G5 refuses a reviewed profile that raises the >5-line clone floor", (t) => {
  const repo = qualityFixture(t, "ticket/demo-01", (repo) => {
    const profile = JSON.parse(readFileSync(join(repo.root, ".jscpd.json"), "utf8"));
    profile.minLines = 10;
    repo.write(".jscpd.json", JSON.stringify(profile));
  });
  repo.write("src/clone-a.ts", repeatedSource());
  repo.commit();
  const result = repo.runGate("G5");
  assert.equal(result.status, 1, result.output);
  assert.match(result.output, /does not declare the reviewed clone floors \(50 tokens, 5 lines\)/u);
});

test("G5 refuses a reviewed profile that owns the duplication threshold", (t) => {
  const repo = qualityFixture(t, "ticket/demo-01", (repo) => {
    const profile = JSON.parse(readFileSync(join(repo.root, ".jscpd.json"), "utf8"));
    profile.threshold = 100;
    repo.write(".jscpd.json", JSON.stringify(profile));
  });
  repo.write("src/clone-a.ts", repeatedSource());
  repo.commit();
  const result = repo.runGate("G5");
  assert.equal(result.status, 1, result.output);
  assert.match(result.output, /must not own a duplication threshold/u);
});

test("G5 refuses a reviewed profile that ignores sources", (t) => {
  const repo = qualityFixture(t, "ticket/demo-01", (repo) => {
    const profile = JSON.parse(readFileSync(join(repo.root, ".jscpd.json"), "utf8"));
    profile.ignore = ["**/clone-*.ts"];
    repo.write(".jscpd.json", JSON.stringify(profile));
  });
  repo.write("src/clone-a.ts", repeatedSource());
  repo.commit();
  const result = repo.runGate("G5");
  assert.equal(result.status, 1, result.output);
  assert.match(result.output, /must not ignore sources/u);
});

test("G5 cannot be reduced to a changed-only scan", (t) => {
  const repo = qualityFixture(t);
  repo.write("src/clone-a.ts", repeatedSource());
  repo.write("src/clone-b.ts", repeatedSource());
  repo.write("src/clone-c.ts", repeatedSource());
  repo.commit();
  const captured = join(repo.root, ".git/jscpd-argv.json");
  interceptPnpm(
    repo.root,
    `if (args.includes('jscpd')) writeFileSync(${JSON.stringify(captured)}, JSON.stringify(args));`,
  );
  const result = repo.runGate("G5");
  assert.equal(result.status, 0, result.output);
  const argv = JSON.parse(readFileSync(captured, "utf8")) as string[];
  // The scan names every file of the declared corpus explicitly. There is no
  // changed-only switch to reach for and no way to narrow the corpus: the
  // invocation itself is the proof that a changed-only scan is impossible.
  assert.ok(argv.includes("./src/clone-a.ts"));
  assert.ok(argv.includes("./src/clone-b.ts"));
  assert.ok(argv.includes("./src/clone-c.ts"));
  assert.equal(
    argv.some((argument) => argument.startsWith("--changed")),
    false,
    "the declared corpus is explicit; a changed-only switch must never appear",
  );
});

test("G5 refuses a scan that covered fewer sources than the declared corpus", (t) => {
  const repo = qualityFixture(t);
  repo.write("src/clone-a.ts", repeatedSource());
  repo.write("src/clone-b.ts", repeatedSource());
  repo.commit();
  // A changed-only scan covers fewer sources than the declared corpus. The
  // corpus-completeness guard refuses it by name, whatever produced it.
  interceptPnpm(
    repo.root,
    "if (args.includes('jscpd') && args.includes('--config')) { const path = process.cwd() + '/.superman-ci/duplication/jscpd-report.json'; const report = JSON.parse(readFileSync(path, 'utf8')); report.statistics.total.sources = 1; writeFileSync(path, JSON.stringify(report)); }",
  );
  const result = repo.runGate("G5");
  assert.equal(result.status, 1, result.output);
  assert.match(result.output, /G5: incomplete jscpd corpus counters.*expected 2.*actual 1/u);
});

test("G5 refuses a clipped duplication percentage", (t) => {
  const repo = qualityFixture(t);
  repo.write("src/clone-a.ts", repeatedSource());
  repo.write("src/clone-b.ts", repeatedSource());
  repo.commit();
  interceptPnpm(
    repo.root,
    "if (args.includes('jscpd') && args.includes('--config')) { const path = process.cwd() + '/.superman-ci/duplication/jscpd-report.json'; const report = JSON.parse(readFileSync(path, 'utf8')); report.statistics.total.percentage = 0; report.statistics.formats.typescript.percentage = 0; writeFileSync(path, JSON.stringify(report)); }",
  );
  const result = repo.runGate("G5");
  assert.equal(result.status, 1, result.output);
  assert.match(result.output, /clipped duplication percentage 0 does not match the measured 50/u);
});

test("G6 blocks a missing critical case", (t) => {
  const repo = qualityFixture(t, "ticket/demo-01", (repo) => {
    const config = JSON.parse(readFileSync(join(repo.root, ".superman/ci/bootstrap.json"), "utf8"));
    config.quality = {
      mutation: {
        scope: ["src/**/*.ts", "!src/**/*.test.ts"],
        critical: [
          {
            id: "critical-classification",
            module: "src/critical.ts",
            case: "test/critical.test.ts",
            runner: "vitest",
          },
        ],
      },
    };
    repo.write(".superman/ci/bootstrap.json", JSON.stringify(config));
  });
  repo.write(
    "src/critical.ts",
    "export function classify(value: number) { return value > 0 ? 'positive' : 'other'; }\n",
  );
  repo.commit();
  const result = repo.runGate("G6");
  assert.equal(result.status, 1, result.output);
  assert.match(result.output, /missing critical case test\/critical\.test\.ts/u);
});

test("G6 blocks a missing critical module", (t) => {
  const repo = qualityFixture(t, "ticket/demo-01", (repo) => {
    const config = JSON.parse(readFileSync(join(repo.root, ".superman/ci/bootstrap.json"), "utf8"));
    config.quality = {
      mutation: {
        scope: ["src/**/*.ts", "!src/**/*.test.ts"],
        critical: [
          {
            id: "critical-classification",
            module: "src/absent.ts",
            case: "test/critical.test.ts",
            runner: "vitest",
          },
        ],
      },
    };
    repo.write(".superman/ci/bootstrap.json", JSON.stringify(config));
  });
  repo.write(
    "src/critical.ts",
    "export function classify(value: number) { return value > 0 ? 'positive' : 'other'; }\n",
  );
  repo.write(
    "test/critical.test.ts",
    "import { expect, test } from 'vitest'; import { classify } from '../src/critical.ts'; test('both sides', () => { expect(classify(1)).toBe('positive'); expect(classify(0)).toBe('other'); });\n",
  );
  repo.commit();
  const result = repo.runGate("G6");
  assert.equal(result.status, 1, result.output);
  assert.match(result.output, /missing critical module src\/absent\.ts/u);
});

function criticalMutationFixture(t: TestContext, budget?: number) {
  const repo = qualityFixture(t, "ticket/demo-01", (repo) => {
    const config = JSON.parse(readFileSync(join(repo.root, ".superman/ci/bootstrap.json"), "utf8"));
    config.quality = {
      mutation: {
        scope: ["src/**/*.ts", "!src/**/*.test.ts"],
        ...(budget === undefined ? {} : { pullRequestSelection: "changed-hunks", budget }),
        critical: [
          {
            id: "critical-classification",
            module: "src/critical.ts",
            case: "test/critical.test.ts",
            runner: "vitest",
          },
        ],
      },
    };
    repo.write(".superman/ci/bootstrap.json", JSON.stringify(config));
  });
  repo.write(
    "src/critical.ts",
    "export function classify(value: number) { return value > 0 ? 'positive' : 'other'; }\n",
  );
  repo.write(
    "test/critical.test.ts",
    "import { expect, test } from 'vitest'; import { classify } from '../src/critical.ts'; test('both sides', () => { expect(classify(1)).toBe('positive'); expect(classify(0)).toBe('other'); expect(classify(-1)).toBe('other'); });\n",
  );
  repo.write("src/other.ts", "export function other(value: number) { return value > 10 ? 'high' : 'low'; }\n");
  repo.write(
    "test/other.test.ts",
    "import { expect, test } from 'vitest'; import { other } from '../src/other.ts'; test('other', () => { expect(other(11)).toBe('high'); expect(other(9)).toBe('low'); });\n",
  );
  repo.commit();
  // The fixture's own baseline initialization is a real Stryker measurement;
  // under the declared four-file test concurrency its child needs the
  // product's own mutation budget, not the 45 s fixture default.
  const measured = repo.runGate("G6", [], {}, 120_000);
  assert.equal(measured.status, 0, measured.output);
  const initial = measured.receipt.results[0];
  repo.write(
    "superman.ratchet.json",
    JSON.stringify({
      jscpdPct: 0,
      mutationScore: initial.metrics.mutationScore,
      qualityInputsHash: initial.evidence.qualityInputsHash,
    }),
  );
  repo.commit();
  repo.git("update-ref", "refs/remotes/origin/main", "HEAD");
  return { repo, initial };
}

test("G6 blocks an introduced critical survivor even when the aggregate improves", (t) => {
  const { repo, initial } = criticalMutationFixture(t);
  // The comparable scope improves: the non-critical module gains a boundary
  // assertion and a fully covered export.
  repo.write(
    "src/other.ts",
    "export function other(value: number) { return value > 10 ? 'high' : 'low'; }\nexport function doubled(value: number) { return value * 2; }\n",
  );
  repo.write(
    "test/other.test.ts",
    "import { expect, test } from 'vitest'; import { doubled, other } from '../src/other.ts'; test('other', () => { expect(other(11)).toBe('high'); expect(other(9)).toBe('low'); }); test('doubled', () => { expect(doubled(2)).toBe(4); });\n",
  );
  // The critical case loses an assertion: the critical module gains a survivor.
  repo.write(
    "test/critical.test.ts",
    "import { expect, test } from 'vitest'; import { classify } from '../src/critical.ts'; test('both sides', () => { expect(classify(1)).toBe('positive'); });\n",
  );
  repo.commit();
  const result = repo.runGate("G6");
  assert.equal(result.status, 1, result.output);
  assert.match(result.output, /introduced critical survivor in src\/critical\.ts/u);
  assert.equal(result.receipt.results[0].kind, "critical-survivor");
  assert.ok(initial.metrics.counts.Survived + initial.metrics.counts.NoCoverage > 0);
});

/** A candidate that changes only the declared critical case: one more assertion, no source. */
function criticalCaseOnly(repo: ReturnType<typeof criticalMutationFixture>["repo"]) {
  const base = repo.git("rev-parse", "HEAD").trim();
  repo.write(
    "test/critical.test.ts",
    "import { expect, test } from 'vitest'; import { classify } from '../src/critical.ts'; test('both sides', () => { expect(classify(1)).toBe('positive'); expect(classify(0)).toBe('other'); expect(classify(-1)).toBe('other'); expect(classify(2)).toBe('positive'); });\n",
  );
  return { base, head: repo.commit() };
}

test("a critical module the lane measures counts against the fast-lane budget", (t) => {
  // classify instruments seven mutants (two of them excluded literals), and
  // the lane measures it at candidate and at base: fourteen, over a budget of
  // two, so the fast lane routes the change to g6-slow before it measures.
  const { repo } = criticalMutationFixture(t, 2);
  const { base, head } = criticalCaseOnly(repo);
  const run = (slowLane: boolean) =>
    qualityGate("G6", repo.root, base, head, fixtureEnvironment(), {
      scope: "full",
      changedFiles: [],
      mutation: "pull-request",
      slowLane,
    });
  assert.throws(
    () => run(false),
    (error: unknown) => {
      assert.ok(error instanceof GateFailure, String(error));
      assert.equal(error.kind, "slow-lane-required");
      assert.deepEqual(error.evidence, { slowLane: { required: true, mutants: 14, budget: 2 } });
      return true;
    },
  );
  const slow = run(true);
  assert.equal(slow.status, "pass", JSON.stringify(slow));
  assert.deepEqual((slow.metrics as { critical?: { modules: string[] } }).critical?.modules, ["src/critical.ts"]);
});

test("g6-slow is n/a for a critical-case-only change the fast-lane budget covers", (t) => {
  const { repo } = criticalMutationFixture(t, 40);
  const { base, head } = criticalCaseOnly(repo);
  const outcome = qualityGate("G6", repo.root, base, head, fixtureEnvironment(), {
    scope: "full",
    changedFiles: [],
    mutation: "pull-request",
    slowLane: true,
  });
  assert.equal(outcome.status, "n/a", JSON.stringify(outcome));
  assert.match(outcome.reason ?? "", /within the fast lane's budget/u);
});

test("G6 blocks a critical module the candidate deleted", (t) => {
  const repo = qualityFixture(t, "ticket/demo-01", (repo) => {
    const config = JSON.parse(readFileSync(join(repo.root, ".superman/ci/bootstrap.json"), "utf8"));
    config.quality = {
      mutation: {
        scope: ["src/**/*.ts", "!src/**/*.test.ts"],
        critical: [
          { id: "critical-classification", module: "src/critical.ts", case: "test/critical.test.ts", runner: "vitest" },
        ],
      },
    };
    repo.write(".superman/ci/bootstrap.json", JSON.stringify(config));
  });
  repo.write(
    "src/critical.ts",
    "export function classify(value: number) { return value > 0 ? 'positive' : 'other'; }\n",
  );
  repo.write(
    "test/critical.test.ts",
    "import { expect, test } from 'vitest'; import { classify } from '../src/critical.ts'; test('both sides', () => { expect(classify(1)).toBe('positive'); expect(classify(0)).toBe('other'); });\n",
  );
  repo.commit();
  repo.git("update-ref", "refs/remotes/origin/main", "HEAD");
  // The candidate deletes the declared critical module.
  rmSync(join(repo.root, "src/critical.ts"));
  repo.commit();
  const result = repo.runGate("G6");
  assert.equal(result.status, 1, result.output);
  assert.match(result.output, /missing critical module src\/critical\.ts/u);
  assert.equal(result.receipt.results[0].kind, "skipped-required-work");
});

test("G6 executes the declared critical case fresh and blocks a failing case", (t) => {
  const repo = qualityFixture(t, "ticket/demo-01", (repo) => {
    const config = JSON.parse(readFileSync(join(repo.root, ".superman/ci/bootstrap.json"), "utf8"));
    config.quality = {
      mutation: {
        scope: ["src/**/*.ts", "!src/**/*.test.ts"],
        critical: [
          { id: "critical-classification", module: "src/critical.ts", case: "test/critical.test.ts", runner: "vitest" },
        ],
      },
    };
    repo.write(".superman/ci/bootstrap.json", JSON.stringify(config));
  });
  repo.write(
    "src/critical.ts",
    "export function classify(value: number) { return value > 0 ? 'positive' : 'other'; }\n",
  );
  repo.write(
    "test/critical.test.ts",
    "import { expect, test } from 'vitest'; import { classify } from '../src/critical.ts'; test('both sides', () => { expect(classify(1)).toBe('positive'); expect(classify(0)).toBe('other'); });\n",
  );
  repo.commit();
  // The declared case fails at the candidate: it exists, and it does not pass.
  repo.write(
    "test/critical.test.ts",
    "import { expect, test } from 'vitest'; import { classify } from '../src/critical.ts'; test('both sides', () => { expect(classify(1)).toBe('negative'); });\n",
  );
  repo.commit();
  const result = repo.runGate("G6");
  assert.equal(result.status, 1, result.output);
  assert.match(result.output, /declared critical case critical-classification failed/u);
  assert.equal(result.receipt.results[0].kind, "failed-command");
});

test("G6 measures a declared critical module outside src/ and blocks its introduced survivor", (t) => {
  const repo = qualityFixture(t, "ticket/demo-01", (repo) => {
    const config = JSON.parse(readFileSync(join(repo.root, ".superman/ci/bootstrap.json"), "utf8"));
    config.quality = {
      mutation: {
        // The declared scope is the applied scope: it reaches outside
        // `src/`, so a declared critical module outside `src/` is measured.
        scope: ["src/**/*.ts", "lib/**/*.ts", "!**/*.test.ts"],
        critical: [
          {
            id: "critical-classification",
            module: "lib/critical-module.ts",
            case: "test/critical.test.ts",
            runner: "vitest",
          },
        ],
      },
    };
    repo.write(".superman/ci/bootstrap.json", JSON.stringify(config));
  });
  repo.write(
    "lib/critical-module.ts",
    "export function classify(value: number) { return value > 0 ? 'positive' : 'other'; }\n",
  );
  repo.write(
    "test/critical.test.ts",
    "import { expect, test } from 'vitest'; import { classify } from '../lib/critical-module.ts'; test('both sides', () => { expect(classify(1)).toBe('positive'); expect(classify(0)).toBe('other'); expect(classify(-1)).toBe('other'); });\n",
  );
  repo.commit();
  const measured = repo.runGate("G6");
  assert.equal(measured.status, 0, measured.output);
  const initial = measured.receipt.results[0];
  // The declared case covers the module completely: the base has no survivor.
  assert.equal(initial.metrics.counts.Survived + initial.metrics.counts.NoCoverage, 0);
  assert.deepEqual(initial.evidence.criticalCases, [
    {
      id: "critical-classification",
      case: "test/critical.test.ts",
      runner: "vitest",
      status: "pass",
    },
  ]);
  repo.write(
    "superman.ratchet.json",
    JSON.stringify({
      jscpdPct: 0,
      mutationScore: initial.metrics.mutationScore,
      qualityInputsHash: initial.evidence.qualityInputsHash,
    }),
  );
  repo.commit();
  repo.git("update-ref", "refs/remotes/origin/main", "HEAD");
  // The declared case loses an assertion: the declared critical module gains
  // a survivor, and the rule fires on it.
  repo.write(
    "test/critical.test.ts",
    "import { expect, test } from 'vitest'; import { classify } from '../lib/critical-module.ts'; test('both sides', () => { expect(classify(1)).toBe('positive'); });\n",
  );
  repo.commit();
  const result = repo.runGate("G6");
  assert.equal(result.status, 1, result.output);
  assert.match(result.output, /introduced critical survivor in lib\/critical-module\.ts/u);
  assert.equal(result.receipt.results[0].kind, "critical-survivor");
});

// --- The staged (pre-commit) form of G5 -------------------------------------

/** The approved base a staged run compares against. */
function approvedBase(repo: ReturnType<typeof fixture>): string {
  return repo.git("rev-parse", "refs/remotes/origin/main").trim();
}

/**
 * The staged scope's G5, called the way the driver calls it: the scope the
 * stage declared and the changed files the index carries.
 */
function stagedG5(repo: ReturnType<typeof fixture>, changedFiles: string[]) {
  return qualityGate(
    "G5",
    repo.root,
    approvedBase(repo),
    repo.git("rev-parse", "HEAD").trim(),
    stagedEnvironment(repo.root),
    { scope: "staged", changedFiles, mutation: "full" },
  );
}

test("a staged change with no corpus file staged reports n/a, not an invented pass", (t) => {
  const repo = qualityFixture(t);
  repo.write("README.md", "staged documentation\n");
  repo.git("add", "README.md");
  const result = stagedG5(repo, ["README.md"]);
  assert.equal(result.status, "n/a");
  assert.equal(result.scope, "staged");
  assert.match(result.reason ?? "", /no changed file.*declared duplication corpus/u);
  assert.equal(result.metrics, undefined);
  assert.equal(result.evidence, undefined);
  // The result says what it did not check, so a partial result is never read
  // as the merge bar.
  assert.match(result.notChecked ?? "", /merge bar/u);
});

test("a staged change that introduces a clone fails and names the clone", (t) => {
  const repo = qualityFixture(t);
  repo.write("src/clone-a.ts", repeatedSource());
  repo.commit();
  repo.git("update-ref", "refs/remotes/origin/main", "HEAD");
  // The base owns clone-a alone. The staged change gives it a partner.
  repo.write("src/clone-a.ts", `${repeatedSource()}\nexport const extra = 1;\n`);
  repo.write("src/clone-b.ts", repeatedSource());
  repo.git("add", "src/clone-a.ts", "src/clone-b.ts");
  assert.throws(
    () => stagedG5(repo, ["src/clone-a.ts", "src/clone-b.ts"]),
    /introduce 1 duplicate clone.*src\/clone-a\.ts <-> src\/clone-b\.ts/u,
  );
});

test("a staged change whose clone already existed at the base passes", (t) => {
  const repo = qualityFixture(t);
  repo.write("src/clone-a.ts", repeatedSource());
  repo.write("src/clone-b.ts", repeatedSource());
  repo.commit();
  repo.git("update-ref", "refs/remotes/origin/main", "HEAD");
  // Both files move on, but the pair they clone with was already at the base.
  repo.write("src/clone-a.ts", `${repeatedSource()}\nexport const extraA = 1;\n`);
  repo.write("src/clone-b.ts", `${repeatedSource()}\nexport const extraB = 2;\n`);
  repo.git("add", "src/clone-a.ts", "src/clone-b.ts");
  const result = stagedG5(repo, ["src/clone-a.ts", "src/clone-b.ts"]);
  assert.equal(result.status, "pass");
  assert.equal(result.scope, "staged");
  assert.equal(result.metrics?.clones, 1);
  assert.deepEqual(result.evidence?.files, ["src/clone-a.ts", "src/clone-b.ts"]);
  assert.equal(result.evidence?.preexistingClones, 1);
  assert.equal(result.evidence?.baseClones, 1);
  assert.deepEqual(result.evidence?.introduced, []);
});

test("a staged file below the clone floor passes as a named zero-duplication source", (t) => {
  const repo = qualityFixture(t);
  repo.write("src/version.ts", 'export const version = "1.0.0";\n');
  repo.git("add", "src/version.ts");
  const result = stagedG5(repo, ["src/version.ts"]);
  assert.equal(result.status, "pass");
  assert.equal(result.metrics?.sources, 1);
  assert.deepEqual(result.evidence?.belowCloneFloor, [{ file: "src/version.ts", tokens: 6, lines: 1 }]);
});

test("the staged scope refuses a gate that declares no staged form", (t) => {
  const repo = qualityFixture(t);
  assert.throws(
    () =>
      qualityGate(
        "G6",
        repo.root,
        approvedBase(repo),
        repo.git("rev-parse", "HEAD").trim(),
        stagedEnvironment(repo.root),
        { scope: "staged", changedFiles: [], mutation: "full" },
      ),
    /the staged scope declares no form of this gate/u,
  );
});

test("the staged scope refuses a changed-file list that is not a list of paths", (t) => {
  const repo = qualityFixture(t);
  assert.throws(
    () =>
      qualityGate(
        "G5",
        repo.root,
        approvedBase(repo),
        repo.git("rev-parse", "HEAD").trim(),
        stagedEnvironment(repo.root),
        { scope: "staged", changedFiles: [42] as unknown as string[], mutation: "full" },
      ),
    /the staged scope needs the changed file paths/u,
  );
});

test("the staged scope refuses a reviewed profile that is not the reviewed measurement profile", async (t) => {
  const cases: [string, (profile: Record<string, unknown>) => void, RegExp][] = [
    [
      "raised clone floors",
      (profile) => {
        profile.minTokens = 40;
      },
      /does not declare the reviewed clone floors \(50 tokens, 5 lines\)/u,
    ],
    [
      "an owned threshold",
      (profile) => {
        profile.threshold = 100;
      },
      /must not own a duplication threshold/u,
    ],
    [
      "ignored sources",
      (profile) => {
        profile.ignore = ["**/clone-*.ts"];
      },
      /must not ignore sources/u,
    ],
  ];
  for (const [name, mutate, expected] of cases)
    await t.test(name, (t) => {
      const repo = qualityFixture(t, "ticket/demo-01", (repo) => {
        const profile = JSON.parse(readFileSync(join(repo.root, ".jscpd.json"), "utf8"));
        mutate(profile);
        repo.write(".jscpd.json", JSON.stringify(profile));
      });
      repo.write("src/clone-a.ts", repeatedSource());
      repo.git("add", "src/clone-a.ts");
      assert.throws(() => stagedG5(repo, ["src/clone-a.ts"]), expected);
    });
  await t.test("an unreadable profile", (t) => {
    const repo = qualityFixture(t, "ticket/demo-01", (repo) => {
      repo.write(".jscpd.json", "{ not json");
    });
    repo.write("src/clone-a.ts", repeatedSource());
    repo.git("add", "src/clone-a.ts");
    assert.throws(() => stagedG5(repo, ["src/clone-a.ts"]), /no readable reviewed jscpd profile/u);
  });
  await t.test("a base without a reviewed profile", (t) => {
    const repo = qualityFixture(t);
    // The fixture's approved base predates the reviewed profile.
    repo.git("update-ref", "refs/remotes/origin/main", repo.baseSha);
    repo.write("src/clone-a.ts", repeatedSource());
    repo.git("add", "src/clone-a.ts");
    assert.throws(() => stagedG5(repo, ["src/clone-a.ts"]), /no regular reviewed jscpd profile/u);
  });
});

test("the staged scope refuses a staged jscpd profile that differs from the reviewed base profile", (t) => {
  const repo = qualityFixture(t);
  const profile = JSON.parse(readFileSync(join(repo.root, ".jscpd.json"), "utf8"));
  profile.minTokens = 40;
  repo.write(".jscpd.json", JSON.stringify(profile));
  repo.git("add", ".jscpd.json");
  repo.write("src/clone-a.ts", repeatedSource());
  repo.git("add", "src/clone-a.ts");
  assert.throws(
    () => stagedG5(repo, [".jscpd.json", "src/clone-a.ts"]),
    /the staged jscpd profile differs from the reviewed base profile/u,
  );
});

test("the staged scope verifies the declared package pins and the actual executable version", async (t) => {
  await t.test("a declared pin mismatch", (t) => {
    const repo = qualityFixture(t);
    const pkg = JSON.parse(readFileSync(join(repo.root, "package.json"), "utf8"));
    pkg.devDependencies.jscpd = "0.0.0";
    repo.write("package.json", JSON.stringify(pkg));
    repo.git("add", "package.json");
    repo.write("src/clone-a.ts", repeatedSource());
    repo.git("add", "src/clone-a.ts");
    assert.throws(() => stagedG5(repo, ["package.json", "src/clone-a.ts"]), /jscpd pin mismatch/u);
  });
  await t.test("an executable pin mismatch", (t) => {
    const repo = qualityFixture(t);
    repo.write("src/clone-a.ts", repeatedSource());
    repo.git("add", "src/clone-a.ts");
    interceptPnpm(
      repo.root,
      "if (args.includes('jscpd') && args.includes('--version')) result.stdout = 'wrong executable 0.0.0';",
    );
    assert.throws(() => stagedG5(repo, ["src/clone-a.ts"]), /jscpd executable pin mismatch/u);
  });
});

test("the staged scope refuses a staged source-level jscpd exclusion", (t) => {
  const repo = qualityFixture(t);
  repo.write(
    "src/clone-a.ts",
    `// jscpd:ignore-start\n${repeatedSource()}// jscpd:ignore-end\nexport const distinct = 2;\n`,
  );
  repo.git("add", "src/clone-a.ts");
  assert.throws(() => stagedG5(repo, ["src/clone-a.ts"]), /source-level jscpd ignore range is forbidden/u);
});

test("the staged scope refuses an unknown jscpd report schema", (t) => {
  const repo = qualityFixture(t);
  repo.write("src/clone-a.ts", repeatedSource());
  repo.write("src/clone-b.ts", repeatedSource());
  repo.git("add", "src/clone-a.ts", "src/clone-b.ts");
  interceptPnpm(
    repo.root,
    "if (args.includes('jscpd') && args.includes('--config')) { const path = process.cwd() + '/.superman-ci/duplication/jscpd-report.json'; const report = JSON.parse(readFileSync(path, 'utf8')); report.unknownSchema = 2; writeFileSync(path, JSON.stringify(report)); }",
  );
  assert.throws(() => stagedG5(repo, ["src/clone-a.ts", "src/clone-b.ts"]), /unknown jscpd reporter schema/u);
});

test("the staged scope materialises the index without writing into the repository", (t) => {
  const repo = qualityFixture(t);
  repo.write("src/clone-a.ts", repeatedSource());
  repo.git("add", "src/clone-a.ts");
  const index = readFileSync(join(repo.root, ".git/index"));
  const status = repo.git("status", "--porcelain");
  const result = stagedG5(repo, ["src/clone-a.ts"]);
  assert.equal(result.status, "pass");
  assert.deepEqual(readFileSync(join(repo.root, ".git/index")), index);
  assert.equal(repo.git("status", "--porcelain"), status);
});

test("the full-scope G5 needs no scope argument and keeps its result shape", (t) => {
  const repo = qualityFixture(t);
  repo.write("src/clone-a.ts", repeatedSource());
  repo.write("src/clone-b.ts", repeatedSource());
  repo.commit();
  const result = qualityGate(
    "G5",
    repo.root,
    approvedBase(repo),
    repo.git("rev-parse", "HEAD").trim(),
    stagedEnvironment(repo.root),
  );
  assert.equal(result.status, "pass");
  assert.equal(result.scope, undefined);
  assert.equal(result.checked, undefined);
  assert.equal(result.notChecked, undefined);
  assert.equal(result.metrics?.jscpdPct, 50);
  assert.deepEqual(result.evidence?.files, ["src/clone-a.ts", "src/clone-b.ts"]);
});

// --- Critical outcomes and reviewed dispositions (MP3, spec §5.4, M04) ------

/** A declared critical module whose case leaves survivors, with its ratchet reviewed on base. */
function survivingCriticalFixture(
  t: TestContext,
  source: string,
  caseSource = "import { expect, test } from 'vitest'; import { classify } from '../src/critical.ts'; test('positive', () => { expect(classify(1)).toBe('positive'); });\n",
) {
  const repo = qualityFixture(t, "ticket/demo-01", (repo) => {
    const config = JSON.parse(readFileSync(join(repo.root, ".superman/ci/bootstrap.json"), "utf8"));
    config.quality = {
      mutation: {
        scope: ["src/**/*.ts", "!src/**/*.test.ts"],
        critical: [
          { id: "critical-classification", module: "src/critical.ts", case: "test/critical.test.ts", runner: "vitest" },
        ],
      },
    };
    repo.write(".superman/ci/bootstrap.json", JSON.stringify(config));
  });
  repo.write("src/critical.ts", source);
  repo.write("test/critical.test.ts", caseSource);
  repo.commit();
  const measured = repo.runGate("G6");
  assert.equal(measured.status, 0, measured.output);
  const initial = measured.receipt.results[0];
  assert.ok(initial.metrics.counts.Survived > 0, "the base must carry a critical survivor");
  repo.write(
    "superman.ratchet.json",
    JSON.stringify({
      jscpdPct: 0,
      mutationScore: initial.metrics.mutationScore,
      qualityInputsHash: initial.evidence.qualityInputsHash,
    }),
  );
  repo.commit();
  repo.git("update-ref", "refs/remotes/origin/main", "HEAD");
  return repo;
}

test("a survivor's identity is its enclosing function's source, not the rest of its line", (t) => {
  const repo = survivingCriticalFixture(
    t,
    "export function classify(value: number) { return value > 0 ? 'positive' : 'other'; } // reviewed\n",
  );
  // Text after the function on the same line changes; the function does not.
  // The line-based identity read the rest of the line, so every survivor
  // looked introduced (GC04's finding).
  repo.write(
    "src/critical.ts",
    "export function classify(value: number) { return value > 0 ? 'positive' : 'other'; } // reviewed again\n",
  );
  repo.commit();
  const unchanged = repo.runGate("G6");
  assert.equal(unchanged.status, 0, unchanged.output);
  assert.deepEqual(unchanged.receipt.results[0].metrics.critical.introduced, { "src/critical.ts": [] });
  // An edit inside the enclosing function makes its survivors different mutants.
  repo.write(
    "src/critical.ts",
    "export function classify(value: number) { return value > 0 ? 'positive' : 'other' ; } // reviewed again\n",
  );
  repo.commit();
  const edited = repo.runGate("G6");
  assert.equal(edited.status, 1, edited.output);
  assert.equal(edited.receipt.results[0].kind, "critical-survivor");
  assert.match(edited.output, /introduced critical survivor in src\/critical\.ts/u);
});

const CLASSIFY = "export function classify(value: number) { return value > 0 ? 'positive' : 'other'; }\n";
const CLASSIFY_ALL_SIDES =
  "import { expect, test } from 'vitest'; import { classify } from '../src/critical.ts'; test('both sides', () => { expect(classify(1)).toBe('positive'); expect(classify(0)).toBe('other'); expect(classify(-1)).toBe('other'); });\n";
const CLASSIFY_POSITIVE_ONLY =
  "import { expect, test } from 'vitest'; import { classify } from '../src/critical.ts'; test('both sides', () => { expect(classify(1)).toBe('positive'); });\n";

/**
 * One critical-campaign group, in the campaign's declared shape (root `src`),
 * with one decision span over `src/critical.ts` unless others are given.
 */
function campaignGroup(
  overrides: {
    anchor?: string;
    occurrence?: number;
    spans?: Record<string, unknown>[];
    name?: string;
    case?: string;
  } = {},
) {
  const { anchor = "value > 0", occurrence, spans, ...group } = overrides;
  return {
    id: "classification-decision",
    case: "test/critical.test.ts",
    name: "both sides",
    platform: "canonical-linux-x64",
    spans: spans ?? [{ module: "critical.ts", anchor, ...(occurrence === undefined ? {} : { occurrence }) }],
    ...group,
  };
}

/**
 * A fixture whose reviewed policy declares a critical campaign (and,
 * optionally, reviewed dispositions) over `src/critical.ts`, registered as
 * quality policy inputs. `src/critical.ts` and its case are committed with
 * the given test source.
 */
function campaignFixture(
  t: TestContext,
  testSource: string,
  options: {
    groups?: Record<string, unknown>[];
    dispositions?: Record<string, unknown>[];
    source?: string;
    files?: Record<string, string>;
    unregistered?: boolean;
  } = {},
) {
  const repo = qualityFixture(t, "ticket/demo-01", (repo) => {
    const config = JSON.parse(readFileSync(join(repo.root, ".superman/ci/bootstrap.json"), "utf8"));
    if (!options.unregistered) config.policyInputs.push(".superman/ci/critical-campaign.json");
    repo.write(
      ".superman/ci/critical-campaign.json",
      JSON.stringify({ version: 1, root: "src", groups: options.groups ?? [campaignGroup()] }),
    );
    if (options.dispositions) {
      config.policyInputs.push(".superman/ci/mutation-dispositions.json");
      repo.write(
        ".superman/ci/mutation-dispositions.json",
        JSON.stringify({ version: 1, dispositions: options.dispositions }),
      );
    }
    repo.write(".superman/ci/bootstrap.json", JSON.stringify(config));
  });
  for (const [file, content] of Object.entries(options.files ?? {})) repo.write(file, content);
  repo.write("src/critical.ts", options.source ?? CLASSIFY);
  repo.write("test/critical.test.ts", testSource);
  repo.commit();
  return repo;
}

test("an unresolved mandatory critical survivor fails initialization, with its raw outcome and denominator", (t) => {
  const repo = campaignFixture(t, CLASSIFY_ALL_SIDES);
  // Healthy control: every mutant on the declared span is killed.
  const healthy = repo.runGate("G6");
  assert.equal(healthy.status, 0, healthy.output);
  const measured = healthy.receipt.results[0];
  const critical = measured.evidence.mutants.filter((mutant: { critical?: string }) => mutant.critical);
  assert.equal(critical.length, 4, JSON.stringify(measured.evidence.mutants));
  assert.ok(critical.every((mutant: { status: string }) => mutant.status === "Killed"));
  // The case loses its boundary assertions: two span mutants survive.
  repo.write("test/critical.test.ts", CLASSIFY_POSITIVE_ONLY);
  repo.commit();
  const first = repo.runGate("G6");
  assert.equal(first.status, 1, first.output);
  assert.equal(first.receipt.results[0].kind, "critical-survivor");
  assert.match(first.output, /unresolved mandatory critical outcome/u);
  assert.match(first.output, /classification-decision/u);
  assert.match(first.output, /"status":"Survived"/u);
  // The raw denominator is reported as measured, not relabelled: 5 measured
  // mutants (the two string literals are declared exclusions), 3 Killed: the
  // block, `false` and `<=`.
  assert.match(first.output, /Killed\/totalMutants 3\/5/u);
  // A spec-kind first-baseline follow-up over that measured source cannot record it either.
  repo.git("update-ref", "refs/remotes/origin/main", "HEAD");
  repo.git("switch", "--quiet", "-c", "spec/critical-baseline");
  repo.write(
    "superman.ratchet.json",
    JSON.stringify({
      jscpdPct: 0,
      mutationScore: (100 * 3) / 5,
      qualityInputsHash: measured.evidence.qualityInputsHash,
    }),
  );
  repo.commit();
  const followUp = repo.runGate("G6", [], { HEAD_REF: "spec/critical-baseline" });
  assert.equal(followUp.status, 1, followUp.output);
  assert.equal(followUp.receipt.results[0].kind, "critical-survivor");
});

const CLASSIFY_NONZERO =
  "import { expect, test } from 'vitest'; import { classify } from '../src/critical.ts'; test('both sides', () => { expect(classify(1)).toBe('positive'); expect(classify(-1)).toBe('other'); });\n";
/** The domain assumption: the only caller never passes zero. */
const CALLER = "import { classify } from './critical.ts';\nexport const signs = [3, -3].map(classify);\n";

/** The unresolved critical outcomes a refused G6 run reports. */
function unresolvedOutcomes(output: string): { group: string; file: string; identity: string; status: string }[] {
  const match = /unresolved mandatory critical outcome\(s\), whatever the aggregate score: (\[.*?\]); Killed/u.exec(
    output.replaceAll("\\n", "\n"),
  );
  assert.ok(match, output);
  return JSON.parse(match[1]);
}

/** A reviewed equivalence for one mutant, bound to its domain assumption's bytes. */
function equivalence(identity: string, overrides: Record<string, unknown> = {}) {
  return {
    identity,
    file: "src/critical.ts",
    kind: "equivalent",
    status: "Survived",
    behaviour: "classify's returned label",
    domain: "value is a non-zero number: src/caller.ts, the only caller, passes 3 and -3",
    argument: "value > 0 and value >= 0 differ only at 0, which the domain excludes",
    evidence: "src/caller.ts at the bound bytes; the case asserts both signs",
    approved: "2026-11-26",
    assumptions: [{ path: "src/caller.ts", sha256: createHash("sha256").update(CALLER).digest("hex") }],
    ...overrides,
  };
}

test("a reviewed equivalence resolves only its exact mutant under its bound domain, keeping raw status and denominator", (t) => {
  const files = { "src/caller.ts": CALLER };
  // Without a disposition, `>=` is the one unresolved span survivor.
  const open = campaignFixture(t, CLASSIFY_NONZERO, { files }).runGate("G6");
  assert.equal(open.status, 1, open.output);
  const [survivor, ...others] = unresolvedOutcomes(open.output);
  assert.deepEqual(others, []);
  assert.match(survivor.identity, /^EqualityOperator:function:[a-f0-9]{64}\+49:value > 0->value >= 0$/u);
  // A disposition for another operator on the same span resolves nothing.
  const otherOperator = campaignFixture(t, CLASSIFY_NONZERO, {
    files,
    dispositions: [equivalence(survivor.identity.replace(/->value >= 0$/u, "->value <= 0"))],
  }).runGate("G6");
  assert.equal(otherOperator.status, 1, otherOperator.output);
  assert.deepEqual(unresolvedOutcomes(otherOperator.output), [survivor]);
  // A temporal disposition cannot be approved on a survivor, and an
  // equivalence cannot be approved without a domain assumption.
  for (const invalid of [
    equivalence(survivor.identity, { kind: "temporal" }),
    equivalence(survivor.identity, { assumptions: [] }),
  ]) {
    const refused = campaignFixture(t, CLASSIFY_NONZERO, { files, dispositions: [invalid] }).runGate("G6");
    assert.equal(refused.status, 1, refused.output);
    assert.equal(refused.receipt.results[0].kind, "policy-refusal");
    assert.match(refused.output, /invalid reviewed disposition/u);
  }
  // An equivalence approved on another raw outcome does not hold for this one.
  const otherOutcome = campaignFixture(t, CLASSIFY_NONZERO, {
    files,
    dispositions: [equivalence(survivor.identity, { status: "NoCoverage" })],
  });
  const reopenedOutcome = otherOutcome.runGate("G6");
  assert.equal(reopenedOutcome.status, 1, reopenedOutcome.output);
  assert.deepEqual(unresolvedOutcomes(reopenedOutcome.output), [survivor]);
  // The exact reviewed equivalence resolves it; the raw outcome stays Survived
  // and the score stays Killed/totalMutants. By hand: src/critical.ts has 5
  // measured mutants (its two string literals are declared exclusions), 4
  // Killed and `>=` Survived; src/caller.ts has 1 (the unary minus; the array
  // is a declared exclusion), NoCoverage. So 4 Killed of 6.
  const reviewed = campaignFixture(t, CLASSIFY_NONZERO, { files, dispositions: [equivalence(survivor.identity)] });
  const resolved = reviewed.runGate("G6");
  assert.equal(resolved.status, 0, resolved.output);
  const outcome = resolved.receipt.results[0];
  assert.deepEqual(outcome.metrics.counts, {
    Killed: 4,
    Survived: 1,
    NoCoverage: 1,
    CompileError: 0,
    RuntimeError: 0,
    Timeout: 0,
    Ignored: 0,
    Pending: 0,
  });
  assert.equal(outcome.metrics.totalMutants, 6);
  assert.equal(outcome.metrics.mutationScore, (100 * 4) / 6);
  const disposed = outcome.evidence.mutants.filter((mutant: { disposition?: unknown }) => mutant.disposition);
  assert.equal(disposed.length, 1);
  assert.equal(disposed[0].identity, survivor.identity);
  assert.equal(disposed[0].status, "Survived");
  assert.equal(disposed[0].critical, "classification-decision");
  assert.deepEqual(disposed[0].disposition, { kind: "equivalent", approved: "2026-11-26" });
  // The domain assumption's bytes change: the decision is reopened.
  reviewed.write("src/caller.ts", CALLER.replace("[3, -3]", "[3, 0]"));
  reviewed.commit();
  const reopened = reviewed.runGate("G6");
  assert.equal(reopened.status, 1, reopened.output);
  assert.deepEqual(unresolvedOutcomes(reopened.output), [survivor]);
});

test("merge refuses a reopened critical equivalence even when the aggregate improves", (t) => {
  const files = { "src/caller.ts": CALLER };
  const label = "export function label(value: number) { return value > 9 ? 'big' : 'small'; }\n";
  const source = `${CLASSIFY}${label}`;
  const [survivor] = unresolvedOutcomes(campaignFixture(t, CLASSIFY_NONZERO, { files, source }).runGate("G6").output);
  const repo = campaignFixture(t, CLASSIFY_NONZERO, { files, source, dispositions: [equivalence(survivor.identity)] });
  const measured = repo.runGate("G6");
  assert.equal(measured.status, 0, measured.output);
  repo.write(
    "superman.ratchet.json",
    JSON.stringify({
      jscpdPct: 0,
      mutationScore: measured.receipt.results[0].metrics.mutationScore,
      qualityInputsHash: measured.receipt.results[0].evidence.qualityInputsHash,
    }),
  );
  repo.commit();
  repo.git("update-ref", "refs/remotes/origin/main", "HEAD");
  // Control: the candidate kills `label`'s mutants and touches the module; the
  // comparable score rises and the reviewed equivalence still holds.
  const labelled = CLASSIFY_NONZERO.replace(
    "});\n",
    "}); test('label', () => { expect(label(10)).toBe('big'); expect(label(9)).toBe('small'); });\n",
  ).replace("import { classify }", "import { classify, label }");
  repo.write("test/critical.test.ts", labelled);
  repo.write("src/critical.ts", `${source}// labelled\n`);
  repo.commit();
  const control = repo.runGate("G6");
  assert.equal(control.status, 0, control.output);
  const comparison = control.receipt.results[0].metrics.comparison;
  assert.ok(comparison.candidate.mutationScore > comparison.base.mutationScore, JSON.stringify(comparison));
  // The same improvement plus an edit inside `classify`: the equivalence was
  // bound to the function's old bytes, so its survivor is unresolved again.
  repo.write("src/critical.ts", `${CLASSIFY.replace("? 'positive'", "?  'positive'")}${label}// labelled\n`);
  repo.commit();
  const merge = repo.runGate("G6");
  assert.equal(merge.status, 1, merge.output);
  assert.equal(merge.receipt.results[0].kind, "critical-survivor");
  const [reopened, ...others] = unresolvedOutcomes(merge.output);
  assert.deepEqual(others, []);
  assert.equal(reopened.status, "Survived");
  assert.match(reopened.identity, /->value >= 0$/u);
  assert.notEqual(reopened.identity, survivor.identity);
});

test("G6 refuses critical records it cannot bind: unregistered, malformed, missing or ambiguous", (t) => {
  // A record outside qualityInputsHash could change without a Gate 1 refresh.
  const unregistered = campaignFixture(t, CLASSIFY_ALL_SIDES, { unregistered: true }).runGate("G6");
  assert.equal(unregistered.status, 1, unregistered.output);
  assert.equal(unregistered.receipt.results[0].kind, "policy-refusal");
  assert.match(unregistered.output, /critical-campaign\.json is not a declared quality policy input/u);
  // A disposition without its argument is not a reviewed decision.
  const { argument: _argument, ...unargued } = equivalence("EqualityOperator:x");
  const malformed = campaignFixture(t, CLASSIFY_ALL_SIDES, { dispositions: [unargued] }).runGate("G6");
  assert.equal(malformed.status, 1, malformed.output);
  assert.equal(malformed.receipt.results[0].kind, "policy-refusal");
  assert.match(malformed.output, /invalid reviewed disposition/u);
  // A span whose text is gone, or repeats without an occurrence, is refused.
  const missing = campaignFixture(t, CLASSIFY_ALL_SIDES, { groups: [campaignGroup({ anchor: "value >= 0" })] });
  const refusedMissing = missing.runGate("G6");
  assert.equal(refusedMissing.status, 1, refusedMissing.output);
  assert.match(refusedMissing.output, /anchor is missing in src\/critical\.ts \(0 occurrence\(s\)\)/u);
  // A group's second span is resolved as strictly as its first.
  const second = campaignFixture(t, CLASSIFY_ALL_SIDES, {
    groups: [
      campaignGroup({
        spans: [
          { module: "critical.ts", anchor: "value > 0" },
          { module: "critical.ts", anchor: "value < 0" },
        ],
      }),
    ],
  }).runGate("G6");
  assert.equal(second.status, 1, second.output);
  assert.match(second.output, /anchor is missing in src\/critical\.ts \(0 occurrence\(s\)\)/u);
  const ambiguous = campaignFixture(t, CLASSIFY_ALL_SIDES, { groups: [campaignGroup({ anchor: "value" })] });
  const refusedAmbiguous = ambiguous.runGate("G6");
  assert.equal(refusedAmbiguous.status, 1, refusedAmbiguous.output);
  assert.match(refusedAmbiguous.output, /anchor is ambiguous in src\/critical\.ts \(2 occurrence\(s\)\)/u);
  // The occurrence index selects one of a repeated decision: the second is
  // an untested twin, so exactly its four span mutants are unresolved NoCoverage.
  const twin = `${CLASSIFY}export function same(value: number) { return value > 0; }\n`;
  const indexed = campaignFixture(t, CLASSIFY_ALL_SIDES, {
    source: twin,
    groups: [campaignGroup({ occurrence: 1 })],
  }).runGate("G6");
  assert.equal(indexed.status, 1, indexed.output);
  const selected = unresolvedOutcomes(indexed.output);
  assert.deepEqual(selected.map((outcome) => [outcome.status, outcome.identity.replace(/^.*->/u, "")]).sort(), [
    ["NoCoverage", "false"],
    ["NoCoverage", "true"],
    ["NoCoverage", "value <= 0"],
    ["NoCoverage", "value >= 0"],
  ]);
});

test("G6 refuses a campaign or dispositions record outside its versioned document shape", (t) => {
  // A record's document names its version and its one list. Any other shape
  // is not a reviewed record, whatever its groups or dispositions would say.
  const refused = (path: string, document: Record<string, unknown>) => {
    const repo = qualityFixture(t, "ticket/demo-01", (repo) => {
      const config = JSON.parse(readFileSync(join(repo.root, ".superman/ci/bootstrap.json"), "utf8"));
      config.policyInputs.push(path);
      repo.write(".superman/ci/bootstrap.json", JSON.stringify(config));
      repo.write(path, JSON.stringify(document));
    });
    repo.write("src/critical.ts", CLASSIFY);
    repo.write("test/critical.test.ts", CLASSIFY_ALL_SIDES);
    repo.commit();
    const result = repo.runGate("G6");
    assert.equal(result.status, 1, result.output);
    const { kind, reason } = result.receipt.results[0];
    return { kind, reason };
  };
  assert.deepEqual(
    refused(".superman/ci/critical-campaign.json", { version: 2, root: "src", groups: [campaignGroup()] }),
    { kind: "policy-refusal", reason: "G6: invalid reviewed .superman/ci/critical-campaign.json" },
  );
  assert.deepEqual(refused(".superman/ci/mutation-dispositions.json", { version: 1, dispositions: {} }), {
    kind: "policy-refusal",
    reason: "G6: invalid reviewed .superman/ci/mutation-dispositions.json",
  });
});

/** Log every Stryker run the gate starts, so a test can count its replays. */
function logStrykerRuns(repo: ReturnType<typeof fixture>, afterRun = ""): () => string[][] {
  const log = join(repo.root, ".git", "stryker-runs.log");
  interceptPnpm(
    repo.root,
    `if (args.includes('stryker') && args.includes('run')) writeFileSync(${JSON.stringify(log)}, JSON.stringify(args) + '\\n', { flag: 'a' });\n${afterRun}`,
  );
  return () =>
    readFileSync(log, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
}

/** The `--mutate` argument of a logged Stryker run. */
const mutateArgument = (args: string[]) => args[args.indexOf("--mutate") + 1];

const COUNTDOWN =
  "export function countdown(start: number) { let left = start; while (left > 0) { left = left - 1; } return left; }\n";
const COUNTDOWN_TEST =
  "import { expect, test } from 'vitest'; import { countdown } from '../src/countdown.ts'; test('counts down', () => { expect(countdown(3)).toBe(0); });\n";

test("an induced loop is confirmed nontermination only by an isolated replay on Stryker's hit limit", (t) => {
  const repo = qualityFixture(t);
  repo.write("src/countdown.ts", COUNTDOWN);
  repo.write("test/countdown.test.ts", COUNTDOWN_TEST);
  repo.commit();
  const runs = logStrykerRuns(repo);
  const result = repo.runGate("G6");
  assert.equal(result.status, 0, result.output);
  const outcome = result.receipt.results[0];
  // By hand: 6 mutants (Stryker mutates a loop condition only to `false`).
  // The emptied loop body and `left - 1` → `left + 1` never terminate; the
  // other four are killed.
  assert.equal(outcome.metrics.totalMutants, 6);
  assert.equal(outcome.metrics.counts.Timeout, 2);
  assert.equal(outcome.metrics.counts.Killed, 4);
  // A confirmed timeout keeps its raw status and its place in the denominator.
  assert.equal(outcome.metrics.mutationScore, (100 * 4) / 6);
  const timeouts = outcome.evidence.mutants.filter((mutant: { status: string }) => mutant.status === "Timeout");
  assert.equal(timeouts.length, 2);
  for (const mutant of timeouts) {
    assert.equal(mutant.nontermination, "confirmed", JSON.stringify(mutant));
    assert.equal(mutant.replays.length, 1, JSON.stringify(mutant));
    assert.equal(mutant.replays[0].status, "Timeout");
    assert.match(mutant.replays[0].statusReason, /^Hit limit reached \(\d+\/\d+\)$/u);
    assert.ok(Number.isFinite(mutant.replays[0].durationMs) && mutant.replays[0].durationMs > 0);
  }
  // One measurement, then one isolated replay per timeout: the exact mutant's
  // range, one worker.
  const logged = runs();
  assert.equal(logged.length, 3, JSON.stringify(logged));
  assert.equal(mutateArgument(logged[0]), "src/countdown.ts");
  for (const replay of logged.slice(1)) {
    assert.match(mutateArgument(replay), /^src\/countdown\.ts:1:\d+-1:\d+$/u);
    assert.equal(replay[replay.indexOf("--concurrency") + 1], "1");
  }
});

test("a temporal disposition resolves only a confirmed critical hang", (t) => {
  const source = COUNTDOWN;
  const testSource = COUNTDOWN_TEST.replace("../src/countdown.ts", "../src/critical.ts");
  const loopAnchor = "while (left > 0) { left = left - 1; }";
  const loop = campaignGroup({ anchor: loopAnchor });
  // Two span mutants hang and are confirmed on the hit limit; confirmed or
  // not, a critical hang is unresolved until its termination contract is reviewed.
  const open = campaignFixture(t, testSource, { source, groups: [loop] }).runGate("G6");
  assert.equal(open.status, 1, open.output);
  const hangs = unresolvedOutcomes(open.output);
  assert.deepEqual(hangs.map((outcome) => [outcome.status, outcome.identity.replace(/^.*->/u, "")]).sort(), [
    ["Timeout", "left + 1"],
    ["Timeout", "{}"],
  ]);
  const temporal = hangs.map((outcome) =>
    equivalence(outcome.identity, {
      kind: "temporal",
      status: "Timeout",
      behaviour: "countdown terminates for every start",
      domain: "start is a non-negative integer",
      argument: "the loop's contract includes termination; this mutant breaks only termination",
      evidence: "isolated replay on Stryker's hit limit",
      assumptions: [],
    }),
  );
  const resolved = campaignFixture(t, testSource, { source, groups: [loop], dispositions: temporal }).runGate("G6");
  assert.equal(resolved.status, 0, resolved.output);
  const disposed = resolved.receipt.results[0].evidence.mutants.filter(
    (mutant: { disposition?: unknown }) => mutant.disposition,
  );
  assert.deepEqual(
    disposed.map((mutant: { status: string; nontermination: string }) => [mutant.status, mutant.nontermination]),
    [
      ["Timeout", "confirmed"],
      ["Timeout", "confirmed"],
    ],
  );
  // Declared as the span's named fail-open fault, the same hang needs its
  // intended kill: the temporal disposition does not resolve it.
  const named = campaignGroup({
    spans: [
      {
        module: "critical.ts",
        anchor: loopAnchor,
        faults: [
          { replaced: "left - 1", mutatorName: "ArithmeticOperator", replacement: "left + 1", case: "counts down" },
        ],
      },
    ],
  });
  const refused = campaignFixture(t, testSource, { source, groups: [named], dispositions: temporal }).runGate("G6");
  assert.equal(refused.status, 1, refused.output);
  assert.deepEqual(
    unresolvedOutcomes(refused.output).map((outcome) => [outcome.status, outcome.identity.replace(/^.*->/u, "")]),
    [["Timeout", "left + 1"]],
  );
});

/**
 * The replays an unexplained-timeout refusal records in the receipt. The
 * reason is read decoded: the replayed mutant is whichever timeout Stryker
 * reported first, and its identity may carry quotes (a StringLiteral's `""`)
 * that no hand-unescaping of stdout restores.
 */
function refusedReplays(receipt: { results: { reason: string }[] }): {
  attempt: number;
  durationMs: number;
  status: string;
  failure?: string;
}[] {
  const { reason } = receipt.results[0];
  const match =
    /^G6: unexplained mutant timeout; invalid measurement after (\d) isolated replay\(s\): (\{.*\})$/su.exec(reason);
  assert.ok(match, reason);
  const { replays } = JSON.parse(match[2]);
  assert.equal(replays.length, Number(match[1]));
  return replays;
}

test("a slowdown under a fixture-local timeoutMS is unexplained after exactly two replays", (t) => {
  const repo = qualityFixture(t, "ticket/demo-01", (repo) => {
    const config = JSON.parse(readFileSync(join(repo.root, "stryker.config.json"), "utf8"));
    repo.write("stryker.config.json", JSON.stringify({ ...config, timeoutMS: 1000, timeoutFactor: 1 }));
  });
  // The slow branch busy-waits three seconds without re-entering any mutant's
  // switch, so it outlives the per-mutant budget without reaching the hit limit.
  repo.write("src/delay.ts", "export function delayFor(mode: string) { return mode === 'fast' ? 5 : 3000; }\n");
  repo.write(
    "test/delay.test.ts",
    "import { expect, test } from 'vitest'; import { delayFor } from '../src/delay.ts'; test('fast', () => { const ms = delayFor('fast'); const end = Date.now() + ms; while (Date.now() < end) { /* wait */ } expect(ms).toBe(5); });\n",
  );
  repo.commit();
  const runs = logStrykerRuns(repo);
  const result = repo.runGate("G6");
  assert.equal(result.status, 1, result.output);
  assert.equal(result.receipt.results[0].kind, "incomplete-report");
  const replays = refusedReplays(result.receipt);
  assert.deepEqual(
    replays.map((replay) => [replay.attempt, replay.status]),
    [
      [1, "Timeout"],
      [2, "Timeout"],
    ],
  );
  for (const replay of replays) assert.ok(replay.durationMs > 1000, JSON.stringify(replay));
  // The measurement and exactly two isolated replays of one mutant; no third.
  const logged = runs();
  assert.equal(logged.length, 3, JSON.stringify(logged));
  assert.equal(mutateArgument(logged[1]), mutateArgument(logged[2]));
  assert.match(mutateArgument(logged[1]), /^src\/delay\.ts:1:\d+-1:\d+$/u);
});

test("setup and resource timeouts, rewritten in the report, receive no confirmed-mutant credit", (t) => {
  // Rewrites one mutant of the measurement, or every mutant of a replay, to a
  // timeout with a given reason; nothing else in the report changes.
  const rewrite = (target: "measurement" | "replay", reason: string) =>
    `if (args.includes('stryker') && args.includes('run') && args[args.indexOf('--mutate') + 1].includes(':') === ${target === "replay"}) { const path = process.cwd() + '/.superman-ci/mutation.json'; const report = JSON.parse(readFileSync(path, 'utf8')); const mutants = report.files['src/classify.ts'].mutants.filter((mutant) => mutant.status !== 'Ignored'); for (const mutant of ${target === "replay" ? "mutants" : "mutants.slice(0, 1)"}) { mutant.status = 'Timeout'; mutant.statusReason = ${JSON.stringify(reason)}; delete mutant.killedBy; } writeFileSync(path, JSON.stringify(report)); }`;
  const measure = (afterRun: string) => {
    const repo = qualityFixture(t);
    repo.write("src/classify.ts", CLASSIFY);
    repo.write("test/classify.test.ts", CLASSIFY_ALL_SIDES.replace("../src/critical.ts", "../src/classify.ts"));
    repo.commit();
    const runs = logStrykerRuns(repo, afterRun);
    const result = repo.runGate("G6");
    return { result, logged: runs() };
  };
  // Setup: the measurement's worker never ran the mutant; an isolated replay
  // kills it twice, so the timeout is not the mutant's.
  const setup = measure(rewrite("measurement", "the test runner did not start"));
  assert.equal(setup.result.status, 1, setup.result.output);
  assert.equal(setup.result.receipt.results[0].kind, "incomplete-report");
  assert.deepEqual(
    refusedReplays(setup.result.receipt).map((replay) => replay.status),
    ["Killed", "Killed"],
  );
  assert.equal(setup.logged.length, 3);
  // Resource: the replays time out too, but on exhausted memory, not on the
  // hit limit, so nontermination is never established.
  const resource = measure(
    `${rewrite("measurement", "worker exited: ENOMEM")}\n${rewrite("replay", "worker exited: ENOMEM")}`,
  );
  assert.equal(resource.result.status, 1, resource.result.output);
  assert.equal(resource.result.receipt.results[0].kind, "incomplete-report");
  assert.deepEqual(
    refusedReplays(resource.result.receipt).map((replay) => replay.status),
    ["Timeout", "Timeout"],
  );
  assert.equal(resource.logged.length, 3);
});

test("a replay that fails, or regenerates no mutant of the identity, records why and leaves the timeout unexplained", (t) => {
  const repo = qualityFixture(t);
  repo.write("src/classify.ts", CLASSIFY);
  repo.write("test/classify.test.ts", CLASSIFY_ALL_SIDES.replace("../src/critical.ts", "../src/classify.ts"));
  repo.commit();
  // The measurement reports one mutant as a resource timeout. Its first
  // replay leaves no report; its second changes every replacement, so no
  // mutant of the timed-out identity is regenerated.
  const marker = JSON.stringify(join(repo.root, ".git", "replayed"));
  const runs = logStrykerRuns(
    repo,
    `if (args.includes('stryker') && args.includes('run')) { const path = process.cwd() + '/.superman-ci/mutation.json'; const report = JSON.parse(readFileSync(path, 'utf8')); const mutants = report.files['src/classify.ts'].mutants; if (!args[args.indexOf('--mutate') + 1].includes(':')) { mutants[0].status = 'Timeout'; mutants[0].statusReason = 'worker exited: ENOMEM'; delete mutants[0].killedBy; writeFileSync(path, JSON.stringify(report)); } else if (!existsSync(${marker})) { writeFileSync(${marker}, ''); rmSync(path); } else { for (const mutant of mutants) mutant.replacement += ' '; writeFileSync(path, JSON.stringify(report)); } }`,
  );
  const result = repo.runGate("G6");
  assert.equal(result.status, 1, result.output);
  assert.equal(result.receipt.results[0].kind, "incomplete-report");
  assert.deepEqual(
    refusedReplays(result.receipt).map(({ attempt, status, failure }) => [attempt, status, failure]),
    [
      [1, "failed", "G6: missing Stryker mutation report"],
      [2, "not regenerated", undefined],
    ],
  );
  assert.equal(runs().length, 3);
});

// --- G6: one outcome order on every platform ----------------------------------
// Stryker writes a file's mutants in the order they finish, which differs by
// platform and load; G6's receipt and the timeout it replays first must not.

/** Two identical functions: their mutants share identities, and only location orders them. */
const TWIN_SIGNS =
  "export const positive = (value: number) => { return value > 0; };\nexport const alsoPositive = (value: number) => { return value > 0; };\n";

test("G6 reports the same receipt and replays the same timeouts whichever order Stryker lists its mutants in", (t) => {
  const repo = qualityFixture(t);
  repo.write("src/countdown.ts", COUNTDOWN);
  repo.write("src/sign.ts", TWIN_SIGNS);
  repo.write(
    "test/order.test.ts",
    "import { expect, test } from 'vitest'; import { countdown } from '../src/countdown.ts'; import { alsoPositive, positive } from '../src/sign.ts'; test('outcomes', () => { expect(countdown(3)).toBe(0); for (const sign of [positive, alsoPositive]) { expect(sign(1)).toBe(true); expect(sign(0)).toBe(false); } });\n",
  );
  repo.commit();
  // The measurement's report lists each file's mutants by Stryker id, in the
  // direction the test writes before each run: one interceptor, never wrapped twice.
  const direction = join(repo.root, ".git", "mutant-order");
  const runs = logStrykerRuns(
    repo,
    `if (args.includes('stryker') && args.includes('run') && !args[args.indexOf('--mutate') + 1].includes(':')) { const sign = Number(readFileSync(${JSON.stringify(direction)}, 'utf8')); const path = process.cwd() + '/.superman-ci/mutation.json'; const report = JSON.parse(readFileSync(path, 'utf8')); for (const entry of Object.values(report.files)) entry.mutants.sort((a, b) => sign * (Number(a.id) - Number(b.id))); writeFileSync(path, JSON.stringify(report)); }`,
  );
  const measure = (sign: number) => {
    rmSync(join(repo.root, ".git", "stryker-runs.log"), { force: true });
    repo.write(".git/mutant-order", String(sign));
    const result = repo.runGate("G6");
    assert.equal(result.status, 0, result.output);
    // A replay's duration is wall-clock time, not an outcome.
    const receipt = JSON.parse(
      JSON.stringify(result.receipt.results[0], (key, value) => (key === "durationMs" ? undefined : value)),
    );
    return { receipt, replayed: runs().slice(1).map(mutateArgument) };
  };
  const ascending = measure(1);
  const descending = measure(-1);
  // By hand: countdown hangs on its emptied loop body and on `left + 1`.
  assert.equal(ascending.receipt.metrics.counts.Timeout, 2);
  assert.equal(ascending.replayed.length, 2);
  assert.deepEqual(descending.replayed, ascending.replayed);
  assert.deepEqual(descending.receipt, ascending.receipt);
});

test("a source the identity scanner cannot read binds every mutant to the whole file's bytes", (t) => {
  const repo = qualityFixture(t);
  // A regular expression after `)` reads to the scanner as a division, and its
  // quote then never closes: it fails closed instead of guessing a unit.
  repo.write(
    "src/unreadable.ts",
    "export function shout(value: string) { if (value) /a\"/.test(value); return value.length > 1 ? 'long' : 'short'; }\n",
  );
  repo.write("src/classify.ts", CLASSIFY);
  repo.write(
    "test/units.test.ts",
    "import { expect, test } from 'vitest'; import { classify } from '../src/classify.ts'; import { shout } from '../src/unreadable.ts'; test('units', () => { expect(classify(1)).toBe('positive'); expect(shout('ab')).toBe('long'); });\n",
  );
  repo.commit();
  const result = repo.runGate("G6");
  assert.equal(result.status, 0, result.output);
  const units = (file: string) =>
    new Set(
      result.receipt.results[0].evidence.mutants
        .filter((mutant: { file: string }) => mutant.file === file)
        .map((mutant: { unit: string; identity: string }) => `${mutant.unit}:${mutant.identity.split(":")[1]}`),
    );
  assert.deepEqual([...units("src/unreadable.ts")], ["file:file"]);
  assert.deepEqual([...units("src/classify.ts")], ["function:function"]);
});

/** The distinct units the measured mutants bind to, as `kind:sha256` of each unit's bytes. */
function boundUnits(result: { receipt: { results: { evidence: { mutants: { identity: string }[] } }[] } }) {
  const units = result.receipt.results[0].evidence.mutants.map(
    (mutant) => mutant.identity.split(":").slice(1, 3).join(":").split("+")[0],
  );
  return [...new Set(units)].sort();
}

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

test("the identity scanner delimits functions and statements through templates, comments, escapes and regular expressions", (t) => {
  // Each unit is written out, so the bytes its mutants bind to are known here.
  // An arrow with a return type, a function type and a bare-parameter arrow
  // with nothing before it are not units the scanner can see: their mutants
  // bind to the enclosing statement.
  const bare = "value => { return value; };";
  const greeting = "export const greeting = 'it\\'s';";
  const label = `export function label(value: string): { text: string } | string[] {\n  return { text: \`it\\\`s \${value.trim()} $5\` };\n}`;
  const pairs = "export function* pairs(...values: number[]) {\n  for (const value of values) yield [value, value];\n}";
  const measure = "measure(text: string) {\n    return /[/]\\./u.test(text) ? check(text) : 'none';\n  }";
  const sizes = `export const sizes = {\n  ${measure},\n};`;
  const check = "async (text: string) => {\n  return text.split(',').map(part => { return part; });\n}";
  const apply =
    "export const apply = (make: (a: number) => { n: number }, value: number): number => {\n  return make(value).n;\n};";
  const done = "export const done = /x/.test('x')";
  // Three of these statements carry only literal mutants, so the fixture
  // measures without the reviewed literal exclusions: the scanner's binding
  // is what this case pins, not the mutator set.
  const repo = qualityFixture(t, "ticket/demo-01", (repo) => {
    const { mutator: _mutator, ...config } = JSON.parse(readFileSync(join(repo.root, "stryker.config.json"), "utf8"));
    repo.write("stryker.config.json", JSON.stringify(config));
  });
  repo.write(
    "src/shapes.ts",
    `#!/usr/bin/env node\n/* Neither the leading line nor this comment is code. */\n${bare}\n${greeting}\n${label}\n${pairs}\n${sizes}\nexport const check = ${check};\n${apply}\n${done} // the end, with no newline`,
  );
  repo.write(
    "test/shapes.test.ts",
    "import { expect, test } from 'vitest'; import * as shapes from '../src/shapes.ts'; test('loads', () => { expect(Object.keys(shapes)).toHaveLength(7); });\n",
  );
  repo.commit();
  const result = repo.runGate("G6");
  assert.equal(result.status, 0, result.output);
  assert.deepEqual(
    boundUnits(result),
    [
      `statement:${sha256(bare)}`,
      `statement:${sha256(greeting)}`,
      `function:${sha256(label)}`,
      `function:${sha256(pairs)}`,
      `statement:${sha256(sizes)}`,
      `function:${sha256(measure)}`,
      `function:${sha256(check)}`,
      `statement:${sha256(apply)}`,
      `statement:${sha256(done)}`,
    ].sort(),
  );
});

test("each way the identity scanner can fail to read a source binds that file's mutants to its whole bytes", (t) => {
  // Valid TypeScript the scanner misreads: after `)` it takes a regular
  // expression for a division, after `++` a division for a regular
  // expression. Each file fails on a different read: a block comment, a
  // template, a regular expression, a mismatched and an unclosed bracket.
  const sources = {
    "src/comment.ts": "export function a(value: string) { if (value) /\\/*/.test(value); return 'a'; }\n",
    "src/template.ts": "export function b(value: string) { if (value) /`/.test(value); return 'b'; }\n",
    "src/regex.ts": "export function c(value: number) { let n = value; return n++ / 2; }\n",
    "src/mismatched.ts": "export function d(value: string) { if (value) /[(]/.test(value); return 'd'; }\n",
    "src/unclosed.ts": "export const e = 'e';\nif (e) /\\[e/.test(e);\n",
  };
  const repo = qualityFixture(t);
  for (const [file, source] of Object.entries(sources)) repo.write(file, source);
  const modules = Object.keys(sources).map((file, index) => `import * as m${index} from '../${file}';`);
  repo.write(
    "test/sources.test.ts",
    `import { expect, test } from 'vitest'; ${modules.join(" ")} test('loads', () => { expect([m0, m1, m2, m3, m4]).toHaveLength(5); });\n`,
  );
  repo.commit();
  const result = repo.runGate("G6");
  assert.equal(result.status, 0, result.output);
  assert.deepEqual(
    boundUnits(result),
    Object.values(sources)
      .map((source) => `file:${sha256(source)}`)
      .sort(),
  );
});

test("a mutant in a closure is bound to its outermost enclosing function, guards included", (t) => {
  // The case kills every mutant of the outer guard and leaves survivors in the
  // closure (`>=` and `true`).
  const source =
    "export function classify(values: number[], strict: boolean) { if (!strict) return []; return values.map((value) => { return value > 0 ? 'positive' : 'other'; }); }\n";
  const repo = survivingCriticalFixture(
    t,
    source,
    "import { expect, test } from 'vitest'; import { classify } from '../src/critical.ts'; test('positive', () => { expect(classify([1], true)).toEqual(['positive']); expect(classify([1], false)).toEqual([]); });\n",
  );
  // The guard changes, with the same behaviour and every guard mutant still
  // killed; the closure's text does not change. Bound to the innermost
  // function, its survivors would keep their identities.
  repo.write("src/critical.ts", source.replace("if (!strict)", "if (strict === false)"));
  repo.commit();
  const edited = repo.runGate("G6");
  assert.equal(edited.status, 1, edited.output);
  assert.equal(edited.receipt.results[0].kind, "critical-survivor");
  assert.match(edited.output, /introduced critical survivor in src\/critical\.ts/u);
  assert.match(edited.output, /EqualityOperator:function:[a-f0-9]{64}\+\d+:value > 0->value >= 0/u);
});

const FLOORS =
  "export function floors(a: number, b: number) { if (a !== 50 || b !== 5) return 'changed'; return 'reviewed'; }\n";
const FLOORS_CASE =
  "import { expect, test } from 'vitest'; import { floors } from '../src/critical.ts'; test('floors', () => { expect(floors(51, 5)).toBe('changed'); expect(floors(50, 6)).toBe('changed'); expect(floors(50, 5)).toBe('reviewed'); });\n";

/** A floors group whose one span declares the given named faults. */
function floorsGroup(faults: Record<string, unknown>[]) {
  return campaignGroup({ name: "floors", spans: [{ module: "critical.ts", anchor: "a !== 50 || b !== 5", faults }] });
}

/** A named fault on the floors decision: `ConditionalExpression → false` over the given text. */
const floorsFault = (replaced: string, overrides: Record<string, unknown> = {}) => ({
  replaced,
  mutatorName: "ConditionalExpression",
  replacement: "false",
  case: "floors",
  ...overrides,
});

test("a declared named fault is resolved only by its declared case's kill, matched by its exact replaced text", (t) => {
  // Two faults share mutator and replacement and start at the same column;
  // only the replaced text tells the whole condition from its left operand.
  const both = [floorsFault("a !== 50 || b !== 5"), floorsFault("a !== 50")];
  const killed = campaignFixture(t, FLOORS_CASE, { source: FLOORS, groups: [floorsGroup(both)] }).runGate("G6");
  assert.equal(killed.status, 0, killed.output);
  const named = killed.receipt.results[0].evidence.mutants.filter(
    (mutant: { namedFault?: unknown }) => mutant.namedFault,
  );
  assert.deepEqual(
    named.map((mutant: { status: string; namedFault: { replaced: string; case: string } }) => [
      mutant.status,
      mutant.namedFault.replaced,
      mutant.namedFault.case,
    ]),
    [
      ["Killed", "a !== 50 || b !== 5", "floors"],
      ["Killed", "a !== 50", "floors"],
    ],
  );
  // Killed, but not by the declared case: unresolved.
  const otherCase = campaignFixture(t, FLOORS_CASE, {
    source: FLOORS,
    groups: [floorsGroup([floorsFault("a !== 50", { case: "another case" })])],
  }).runGate("G6");
  assert.equal(otherCase.status, 1, otherCase.output);
  assert.deepEqual(
    unresolvedOutcomes(otherCase.output).map((outcome) => [outcome.status, outcome.identity.replace(/^.*\d:/u, "")]),
    [["Killed", "a !== 50->false"]],
  );
  // A fault that names no mutant on its span is refused, not ignored.
  const unmatched = campaignFixture(t, FLOORS_CASE, {
    source: FLOORS,
    groups: [floorsGroup([floorsFault("b !== 5", { replacement: "b === 5" })])],
  }).runGate("G6");
  assert.equal(unmatched.status, 1, unmatched.output);
  assert.equal(unmatched.receipt.results[0].kind, "policy-refusal");
  assert.match(unmatched.output, /named fault ConditionalExpression b !== 5 -> b === 5 matches 0 mutants/u);
  // A fault outside its span's anchor is not a declaration of that span.
  const outside = campaignFixture(t, FLOORS_CASE, {
    source: FLOORS,
    groups: [floorsGroup([floorsFault("return 'changed'")])],
  }).runGate("G6");
  assert.equal(outside.status, 1, outside.output);
  assert.match(outside.output, /invalid reviewed \.superman\/ci\/critical-campaign\.json group/u);
});

test("a reviewed equivalence never resolves a surviving named fault", (t) => {
  const fault = {
    replaced: "value > 0",
    mutatorName: "EqualityOperator",
    replacement: "value >= 0",
    case: "both sides",
  };
  const groups = [campaignGroup({ spans: [{ module: "critical.ts", anchor: "value > 0", faults: [fault] }] })];
  const files = { "src/caller.ts": CALLER };
  const [survivor] = unresolvedOutcomes(campaignFixture(t, CLASSIFY_NONZERO, { files, groups }).runGate("G6").output);
  assert.equal(survivor.status, "Survived");
  const disposed = campaignFixture(t, CLASSIFY_NONZERO, {
    files,
    groups,
    dispositions: [equivalence(survivor.identity)],
  }).runGate("G6");
  assert.equal(disposed.status, 1, disposed.output);
  assert.deepEqual(unresolvedOutcomes(disposed.output), [survivor]);
});

test("the reviewed dispositions record passes G6 read-back and binds runtime pins when engine-dependent", (t) => {
  const root = resolve(import.meta.dirname, "../..");
  const config = JSON.parse(readFileSync(join(root, ".superman/ci/bootstrap.json"), "utf8"));
  // Registered, so its bytes are inside qualityInputsHash and G6 reads it.
  assert.ok(config.policyInputs.includes(".superman/ci/mutation-dispositions.json"));
  const rawDispositions = readFileSync(join(root, ".superman/ci/mutation-dispositions.json"), "utf8");
  const record = JSON.parse(rawDispositions) as {
    dispositions: {
      file: string;
      identity: string;
      kind: string;
      behaviour: string;
      domain: string;
      argument: string;
      evidence: string;
      assumptions: { path: string; sha256: string }[];
    }[];
  };
  assert.ok(Array.isArray(record.dispositions) && record.dispositions.length > 0);
  // Exercise quality.ts's real reviewedDispositions() through the public G6
  // process seam rather than duplicating its schema checks here.
  dispositionMutationFixture(t, rawDispositions);
  // Any equivalent disposition whose rationale depends on a JS engine or
  // runtime implementation (e.g. V8 TimSort comparator calls) must bind both
  // protected runtime pin files at HEAD so a runtime upgrade mechanically
  // reopens it. Product src/** assumptions are intentionally left to
  // quality.ts's G6 reopening logic so later ticket PRs never deadlock G4.
  const runtimeSpecific = /\b(?:v8|timsort|ecmascript engine)\b/iu;
  const runtimePinDigests = new Map(
    [".superman/ci/bootstrap.json", ".superman/ci/tool-assets.json"].map((pin) => [
      pin,
      createHash("sha256")
        .update(readFileSync(join(root, pin), "utf8"))
        .digest("hex"),
    ]),
  );
  for (const entry of record.dispositions) {
    if (
      entry.kind === "equivalent" &&
      runtimeSpecific.test(`${entry.behaviour}\n${entry.domain}\n${entry.argument}\n${entry.evidence}`)
    ) {
      const bound = new Map(entry.assumptions.map((item) => [item.path, item.sha256]));
      for (const [pin, digest] of runtimePinDigests) {
        assert.ok(
          bound.has(pin),
          `runtime-dependent equivalent disposition ${entry.file} ${entry.identity} must bind ${pin}`,
        );
        assert.equal(bound.get(pin), digest, `runtime pin assumption hash mismatch for ${pin} in ${entry.identity}`);
      }
    }
  }
});

test("where two groups' spans overlap, a named fault is judged against the case of the group that declares it", (t) => {
  const fault = {
    replaced: "value > 0",
    mutatorName: "EqualityOperator",
    replacement: "value >= 0",
    case: "both sides",
  };
  // The first group covers the same decision from another case file and
  // declares no fault; the second declares the fault, killed in its own case.
  const groups = [
    campaignGroup({ case: "test/elsewhere.test.ts" }),
    { ...campaignGroup({ spans: [{ module: "critical.ts", anchor: "value > 0", faults: [fault] }] }), id: "declaring" },
  ];
  const result = campaignFixture(t, CLASSIFY_ALL_SIDES, { groups }).runGate("G6");
  assert.equal(result.status, 0, result.output);
  const named = result.receipt.results[0].evidence.mutants.filter(
    (mutant: { namedFault?: unknown }) => mutant.namedFault,
  );
  assert.deepEqual(
    named.map((mutant: { critical: string; namedFault: { intendedKill: boolean } }) => [
      mutant.critical,
      mutant.namedFault.intendedKill,
    ]),
    [["declaring", true]],
  );
});
