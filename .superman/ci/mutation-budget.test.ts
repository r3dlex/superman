// The declared measurement's budget; a policy input, stated as a rule.
//
// The measurement's per-mutant budget must cover the contended cost of the
// suite a mutant runs, not the solo cost of its dry run. The budget is a
// policy input — it is hashed into qualityInputsHash — so it is declared
// rather than inherited from a tool's defaults, and the declaration is a rule
// over the declared concurrency: the factor covers half the workers, and the
// floor covers the per-file start-up the sequenced run pays.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { test } from "node:test";

const root = resolve(import.meta.dirname, "../..");

/** The declared mutation policy: the workers, the critical cases, the lanes. */
const mutation = (
  JSON.parse(readFileSync(join(root, ".superman/ci/bootstrap.json"), "utf8")) as {
    quality: { mutation: { concurrency: number; critical: unknown[] } };
  }
).quality.mutation;

/** The measured measurement's own configuration. */
const stryker = JSON.parse(readFileSync(join(root, "stryker.config.json"), "utf8")) as {
  timeoutFactor?: number;
  timeoutMS?: number;
  dryRunTimeoutMinutes?: number;
};

test("the measurement declares its timeout budget instead of inheriting one", () => {
  // An inherited default is not a declaration: it is the tool's number, and
  // nobody reviewed it as this repository's policy.
  assert.equal(typeof stryker.timeoutFactor, "number", "the timeout factor is not declared");
  assert.equal(typeof stryker.timeoutMS, "number", "the timeout floor is not declared");
  assert.equal(typeof stryker.dryRunTimeoutMinutes, "number", "the dry-run timeout is not declared");
  assert.ok(
    Number.isFinite(stryker.dryRunTimeoutMinutes) && (stryker.dryRunTimeoutMinutes ?? 0) >= 10,
    `the declared dryRunTimeoutMinutes ${stryker.dryRunTimeoutMinutes} must be a finite number of at least 10`,
  );
  assert.ok(
    (stryker.dryRunTimeoutMinutes ?? Number.POSITIVE_INFINITY) * 60_000 < 660_000,
    `the declared dryRunTimeoutMinutes ${stryker.dryRunTimeoutMinutes} must stay strictly below DRY_RUN_COUNT_MS (660000 ms) so Stryker times out cleanly before SIGKILL`,
  );
});

test("the declared factor covers the contention of the declared workers", () => {
  // The factor multiplies the dry run's own solo figure, so it has to cover
  // the contention ratio of the workers, not their number: four workers on the
  // measured machine stretch a suite by about 1.9x, and half the workers is
  // the declared rule that covers it. Raise the workers and the declaration
  // has to follow.
  assert.ok(
    (stryker.timeoutFactor ?? 0) >= mutation.concurrency / 2,
    `the declared factor ${stryker.timeoutFactor} does not cover half of the ${mutation.concurrency} declared workers`,
  );
});

test("the declared floor covers the start-up the sequenced run pays", () => {
  // The measurement runs the suite file by file, so it pays a process start-up
  // per declared critical case. The floor is the part of the budget that
  // covers it.
  const startUp = 1_000 * mutation.critical.length;
  assert.ok(
    (stryker.timeoutMS ?? 0) >= startUp,
    `the declared floor ${stryker.timeoutMS} does not cover the ${startUp} ms of start-up the ${mutation.critical.length} declared critical cases pay`,
  );
});

test("the measurement excludes exactly the declared literal mutators, through the option Stryker reads", () => {
  // Stryker 10.1.1 reads `mutator.excludedMutations` (its stryker-core.json
  // schema); a top-level `ignoredMutators` is not an option and is ignored
  // without a word, so the mutants it names would still be measured.
  const declared = stryker as { mutator?: { excludedMutations?: string[] }; ignoredMutators?: unknown };
  assert.equal(declared.ignoredMutators, undefined, "ignoredMutators is not a Stryker 10.1.1 option");
  assert.deepEqual([...(declared.mutator?.excludedMutations ?? [])].sort(), [
    "ArrayDeclaration",
    "ObjectLiteral",
    "StringLiteral",
  ]);
});

/** The Stryker-only config's test sequencer, over a fake Vitest context. */
async function sequenced(
  results: Record<string, { failed: boolean; duration: number } | undefined>,
  sizes: Record<string, number>,
): Promise<string[]> {
  const config = (await import("../../vitest.config.stryker.ts")).default as {
    test: {
      sequence: { sequencer: new (ctx: unknown) => { sort(files: unknown[]): Promise<{ moduleId: string }[]> } };
    };
  };
  const root = "/repo";
  const ctx = {
    config: { root },
    cache: {
      getTestSpecificationResult: (spec: { moduleId: string }) => results[spec.moduleId.slice(root.length + 1)],
      getFileStats: (key: string) => ({ size: sizes[key.slice(1)] }),
    },
  };
  const specs = Object.keys(sizes).map((file) => ({ moduleId: `${root}/${file}`, project: { name: "" } }));
  const sorted = await new config.test.sequence.sequencer(ctx).sort(specs);
  return sorted.map((spec) => spec.moduleId.slice(root.length + 1));
}

test("with a cold cache the mutant run orders its files smallest first, then by path", async () => {
  // No cached result: Vitest's own order would run the largest first.
  assert.deepEqual(await sequenced({}, { "test/slow.test.ts": 9_000, "test/b.test.ts": 300, "test/a.test.ts": 300 }), [
    "test/a.test.ts",
    "test/b.test.ts",
    "test/slow.test.ts",
  ]);
});

test("with a warm cache the mutant run buckets sub-50ms files by size, then orders >=50ms files shortest first, then smallest, then path, ignoring sticky partial-run failed flags", async () => {
  // Bucketing instant (<50ms) unit files by size prevents millisecond dry-run
  // jitter from swapping fast unit tests (e.g. test/glob.test.ts vs
  // test/gate.coverage.test.ts), while keeping exact duration ordering >=50ms
  // so small-byte subprocess tests (e.g. test/affected.process.test.ts at
  // ~5KB/998ms or test/main.test.ts at ~3KB/360ms) never jump ahead of fast
  // large-byte unit killer suites (e.g. test/affected.killers.test.ts at
  // ~113KB/274ms or test/gate.mutation.test.ts at ~102KB/89ms), and ignoring
  // Vitest 5's sticky partial-run failed flags.
  assert.deepEqual(
    await sequenced(
      {
        "test/slow-small.test.ts": { failed: true, duration: 13_000 },
        "test/process-small.test.ts": { failed: true, duration: 500 },
        "test/unit-killer-large.test.ts": { failed: false, duration: 135 },
        "test/instant-large.test.ts": { failed: true, duration: 8 },
        "test/instant-small.test.ts": { failed: false, duration: 15 },
        "test/tie-b.test.ts": { failed: true, duration: 40 },
        "test/tie-a.test.ts": { failed: false, duration: 49 },
        "test/cold.test.ts": undefined,
      },
      {
        "test/slow-small.test.ts": 15_000,
        "test/process-small.test.ts": 5_000,
        "test/unit-killer-large.test.ts": 113_000,
        "test/instant-large.test.ts": 41_000,
        "test/instant-small.test.ts": 6_000,
        "test/tie-b.test.ts": 600,
        "test/tie-a.test.ts": 600,
        "test/cold.test.ts": 100,
      },
    ),
    [
      "test/tie-a.test.ts",
      "test/tie-b.test.ts",
      "test/instant-small.test.ts",
      "test/instant-large.test.ts",
      "test/unit-killer-large.test.ts",
      "test/process-small.test.ts",
      "test/slow-small.test.ts",
      "test/cold.test.ts",
    ],
  );
});
