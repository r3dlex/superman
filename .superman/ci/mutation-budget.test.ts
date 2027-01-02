import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { test } from "node:test";

const root = resolve(import.meta.dirname, "../..");
const DRY_RUN_COUNT_MS = 1_260_000;
const PER_CRITICAL_CASE_STARTUP_MS = 1_000;

const declaredMutationPolicy = (
  JSON.parse(readFileSync(join(root, ".superman/ci/bootstrap.json"), "utf8")) as {
    quality: { mutation: { concurrency: number; critical: unknown[] } };
  }
).quality.mutation;

const strykerConfig = JSON.parse(readFileSync(join(root, "stryker.config.json"), "utf8")) as {
  timeoutFactor?: number;
  timeoutMS?: number;
  dryRunTimeoutMinutes?: number;
};

test("stryker.config.json declares timeoutFactor, timeoutMS and dryRunTimeoutMinutes explicitly", () => {
  assert.equal(typeof strykerConfig.timeoutFactor, "number", "the timeout factor is not declared");
  assert.equal(typeof strykerConfig.timeoutMS, "number", "the timeout floor is not declared");
  assert.equal(typeof strykerConfig.dryRunTimeoutMinutes, "number", "the dry-run timeout is not declared");
});

test("stryker.config.json dryRunTimeoutMinutes is at least 20 and strictly below DRY_RUN_COUNT_MS", () => {
  assert.ok(
    Number.isFinite(strykerConfig.dryRunTimeoutMinutes) && (strykerConfig.dryRunTimeoutMinutes ?? 0) >= 20,
    `the declared dryRunTimeoutMinutes ${strykerConfig.dryRunTimeoutMinutes} must be a finite number of at least 20`,
  );
  assert.ok(
    (strykerConfig.dryRunTimeoutMinutes ?? Number.POSITIVE_INFINITY) * 60_000 < DRY_RUN_COUNT_MS,
    `the declared dryRunTimeoutMinutes ${strykerConfig.dryRunTimeoutMinutes} must stay strictly below DRY_RUN_COUNT_MS (${DRY_RUN_COUNT_MS} ms) so Stryker times out cleanly before SIGKILL`,
  );
});

test("the declared factor covers the contention of the declared workers", () => {
  assert.ok(
    (strykerConfig.timeoutFactor ?? 0) >= declaredMutationPolicy.concurrency / 2,
    `the declared factor ${strykerConfig.timeoutFactor} does not cover half of the ${declaredMutationPolicy.concurrency} declared workers`,
  );
});

test("the declared floor covers the start-up the sequenced run pays", () => {
  const startUp = PER_CRITICAL_CASE_STARTUP_MS * declaredMutationPolicy.critical.length;
  assert.ok(
    (strykerConfig.timeoutMS ?? 0) >= startUp,
    `the declared floor ${strykerConfig.timeoutMS} does not cover the ${startUp} ms of start-up the ${declaredMutationPolicy.critical.length} declared critical cases pay`,
  );
});

test("the measurement excludes exactly the declared literal mutators, through the option Stryker reads", () => {
  const declared = strykerConfig as { mutator?: { excludedMutations?: string[] }; ignoredMutators?: unknown };
  assert.equal(declared.ignoredMutators, undefined, "ignoredMutators is not a Stryker 10.2.0 option");
  assert.deepEqual([...(declared.mutator?.excludedMutations ?? [])].sort(), [
    "ArrayDeclaration",
    "ObjectLiteral",
    "StringLiteral",
  ]);
});

async function sortWithStrykerSequencer(
  results: Record<string, { failed: boolean; duration: number } | undefined>,
  sizes: Record<string, number>,
): Promise<string[]> {
  const config = (await import("../../vitest.config.stryker.ts")).default as {
    test: {
      sequence: { sequencer: new (ctx: unknown) => { sort(files: unknown[]): Promise<{ moduleId: string }[]> } };
    };
  };
  const repoRoot = "/repo";
  const ctx = {
    config: { root: repoRoot },
    cache: {
      getTestSpecificationResult: (spec: { moduleId: string }) => results[spec.moduleId.slice(repoRoot.length + 1)],
      getFileStats: (key: string) => ({ size: sizes[key.slice(1)] }),
    },
  };
  const specs = Object.keys(sizes).map((file) => ({ moduleId: `${repoRoot}/${file}`, project: { name: "" } }));
  const sorted = await new config.test.sequence.sequencer(ctx).sort(specs);
  return sorted.map((spec) => spec.moduleId.slice(repoRoot.length + 1));
}

test("with a cold cache the mutant run orders its files smallest first, then by path", async () => {
  assert.deepEqual(
    await sortWithStrykerSequencer({}, { "test/slow.test.ts": 9_000, "test/b.test.ts": 300, "test/a.test.ts": 300 }),
    ["test/a.test.ts", "test/b.test.ts", "test/slow.test.ts"],
  );
});

test("with a warm cache the mutant run buckets sub-50ms files by size, then orders >=50ms files shortest first, then smallest, then path, ignoring sticky partial-run failed flags", async () => {
  assert.deepEqual(
    await sortWithStrykerSequencer(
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
