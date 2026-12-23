# 125: Split nightly-merge tests out of `test/gate.mutationShardMerge.test.ts` for parallel Vitest execution

**What to build:** Extract the shared fixture helpers (`L1–659`) from `test/gate.mutationShardMerge.test.ts` into `test/support/mutationShardMergeFixtures.ts` and move the `nightly-merge` test suites (`L660–5325`, 102 tests) into three parallel Vitest files (`test/gate.mutationShardMerge.nightly.test.ts`, `test/gate.mutationShardMerge.nightlyChunkA.test.ts`, and `test/gate.mutationShardMerge.nightlyChunkB.test.ts`) while keeping all `slow-merge` helpers and tests (`L5326–8186`, 37 tests) in `test/gate.mutationShardMerge.test.ts` so active Ticket 108/109 scopes remain intact. No test assertions, test titles, or product `src/` files change.

**Why:** `test/gate.mutationShardMerge.test.ts` has grown to 8,186 lines / 139 serial tests (~109s locally and 84.4s on CI `macos-15`), exceeding `src/gates/replay.ts`'s `DEFAULT_REPLAY_TIMEOUT_MS = 90_000` (decision 61) whenever a `Kind: behavior` PR updates `USAGE` or any test in that file (such as Ticket 24). Splitting the `nightly-merge` suites into parallel Vitest files keeps every individual test file well under 40s and isolates `nightly-merge` CLI `USAGE` tests into a fast ~15s suite.

**Blocked by:** None

**Status:** resolved

**Kind:** refactor

- [x] All 139 tests previously in `test/gate.mutationShardMerge.test.ts` execute unchanged across `test/gate.mutationShardMerge.test.ts` (37 `slow-merge` tests), `test/gate.mutationShardMerge.nightly.test.ts` (22 `nightly-merge` + CLI tests), `test/gate.mutationShardMerge.nightlyChunkA.test.ts` (46 `nightly-merge` survivor tests), and `test/gate.mutationShardMerge.nightlyChunkB.test.ts` (34 `nightly-merge` survivor + leg tests), with zero `src/` changes.
- [x] Running all four split files together via `vitest run` passes all 139 tests in parallel well under 60s, and `test/gate.mutationShardMerge.nightly.test.ts` alone completes well under 30s.
- [x] `biome ci`, `tsrs --noEmit`, `knip`, `jscpd`, `archgate check --strict`, `superman gate pre-commit`, and `superman gate pre-pr --base origin/main` all pass with zero prose comments added and zero protected paths touched.
