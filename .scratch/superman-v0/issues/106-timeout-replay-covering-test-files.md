# 106: Scope isolated timeout replays to the timeout mutant's covering test files

**What to build:** Scope each isolated G6 timeout-confirmation Stryker replay to the covering test files recorded for that timeout mutant in the preserved primary Stryker report:

- In `src/gates/mutationScope.ts`, extend `StrykerArgOptions` / `buildStrykerArgs` with optional `testFiles?: readonly string[]` that appends `--testFiles <comma-separated sorted unique paths>` only for usable non-empty relative test file paths (no leading `-`, comma, absolute path, or `..` segment). Omitted, empty, or unusable-only lists add no `--testFiles` argument; all existing argument order and compatibility stay unchanged.
- In `src/gates/stageMutation.ts`, parse the preserved primary `.superman-ci/mutation.json` report once before the first timeout replay, build the test-id to test-file map from `report.testFiles`, and for the specific timeout mutant map its `coveredBy` IDs to sorted unique covering test file paths. Thread those through `runTimeoutReplay` and `runSingleStrykerMeasurement` to `buildStrykerArgs` with `--mutate <range>` and `--concurrency 1`.
- Fall back to the current unscoped replay (no `--testFiles`) whenever covering test files are unavailable: missing/unparseable report bytes, no `coveredBy`, IDs mapping to no test files, or an unusable path. A failure to read the primary report still returns the existing `incomplete-report` failure.
- Keep `SINGLE_REPLAY_CAP_MS = 120_000`, the two-attempt confirmation loop, `replays` / `nontermination: "confirmed"` evidence semantics, and primary report preservation/restore behavior unchanged.
- Cover the scoped replay, fallback cases, report preservation, 120s cap, and `buildStrykerArgs` test-file validation with red-first regression tests before changing `src/**`.

**Why this ticket exists:** In PR `#151` `g6-slow` run `50658491704`, the whole-scope Stryker candidate measurement of 90,766 mutants completed successfully in 3h56m33s (dry run 7m56s), but the job failed after 4h06m55s because the first isolated timeout-confirmation replay hit the fixed `SINGLE_REPLAY_CAP_MS` (120,000 ms) while Stryker was still in its initial Vitest test run (`spawn pnpm ETIMEDOUT`). `runTimeoutReplay` reruns Stryker with only the file+range selector and `concurrency: 1` and no test-file filter, so Stryker's Vitest runner selects and runs the file's full related test suite in its initial test run. There are ~19 reviewed `"kind": "temporal"` dispositions in `.superman/ci/mutation-dispositions.json`, so per-mutant replays without a covering-test-file filter can burn the 120s replay cap on unrelated tests instead of confirming the timeout.

**Scope boundary:** `src/gates/stageMutation.ts`, `src/gates/mutationScope.ts`, `src/gates/mutation.ts` only to pass the timeout mutant to the replay callback, tests `test/gate.stageMutation.test.ts` and `test/gate.mutationScope.test.ts`, and this brought ticket file. Zero protected paths, zero changes to `.superman/**`, `stryker.config.json`, workflows, or unrelated `src/**`, and zero new prose comments.

**Blocked by:** None

**Status:** resolved

**Kind:** behavior

- [x] Red-first regression tests fail on unmodified `src/**` for scoped timeout replay (`--testFiles` with sorted unique covering test files, `--mutate <range>`, `--concurrency 1`) and `buildStrykerArgs` `testFiles` handling.
- [x] Timeout replay falls back to no `--testFiles` when the primary report is unparseable, the timeout mutant has no `coveredBy`, or a covering test file path is unusable, while timeout confirmation still passes.
- [x] Scoped replay preserves the primary `.superman-ci/mutation.json` and retains the 120s `SINGLE_REPLAY_CAP_MS` cap with unchanged replay evidence semantics.
- [x] `pnpm exec vitest run test/gate.stageMutation.test.ts test/gate.mutationScope.test.ts test/gate.mutation.test.ts` passes (157 tests), `pnpm exec tsrs --noEmit` passes, `biome check` on changed files passes, and `.superman/comment-baselines.json` is unchanged with zero new prose comments.
- [x] Zero protected paths changed; pre-commit/pre-pr gate receipts remain for the parent commit flow.
