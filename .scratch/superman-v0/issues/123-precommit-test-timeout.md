# 123: Raise pre-commit test command timeout to match Vitest gate timeout

**What to build:** Give `test` and `testRelated` invocations inside `superman gate pre-commit` (`testToolOptions` / `testRun` in `src/gates/preCommit.ts`) a `600_000` ms default timeout (`TEST_TIMEOUT_MS`, matching `VITEST_TIMEOUT_MS = 600_000` in `src/gates/directGates.ts`) when the caller does not supply an explicit `options.timeoutMs`. Keep `DEFAULT_TIMEOUT_MS = 120_000` for non-test pre-commit tools (`G1`, `G2 typecheck`, `G3`, `G5`, `G10`, `G13`), and preserve explicit `options.timeoutMs` overrides for every tool including tests.

**Why:** `src/gates/preCommit.ts` currently applies `DEFAULT_TIMEOUT_MS = 120_000` to every staged tool, including `vitest run` and `vitest related --run`. Because `test/gate.mutationShardMerge.test.ts` alone takes ~109s (and >120s under parallel worker load when `vitest related` runs 60–167 related test suites for changes touching shared modules such as `src/cli.ts`, `src/config.ts`, `src/json.ts`, or `src/templates/config.ts`), `superman gate pre-commit` fails with `exit 2` (`spawn pnpm ETIMEDOUT`) on valid green commits even though all tests pass. `src/gates/directGates.ts` already sets `VITEST_TIMEOUT_MS = 600_000` for `pre-pr`, `ci`, and `nightly`.

**Blocked by:** None

**Status:** resolved

**Kind:** behavior

- [x] When `options.timeoutMs` is omitted, `preCommit` schedules `test` and `testRelated` commands with a `600_000` ms timeout while keeping `120_000` ms for non-test tools (`typecheck`, `lint`, `archgate`). The test fails on `origin/main` (red) and passes after the fix (green).
- [x] When `options.timeoutMs` is explicitly provided, `preCommit` honors that value for `test`, `testRelated`, and non-test tools alike.
- [x] Existing pre-commit tests (`test/gate.precommit.test.ts` and `test/gate.precommit.env.test.ts`) pass unchanged.
- [x] Only `src/gates/preCommit.ts`, `test/gate.precommit.env.test.ts`, and this ticket file change; no protected paths or prose-comment baselines change.
