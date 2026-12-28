# 167: Raise the Stryker dry-run count budget and PR slow-shard internal deadline

**What to build:** Raise the two runtime budgets that PR #279's Step C whole-scope refresh exceeds on the current self-hosted runners, without changing any gate verdict, scope or routing:

- In `src/gates/stageMutation.ts`, raise `DRY_RUN_COUNT_MS` from `660_000` (11 minutes) to `960_000` (16 minutes).
- In `src/gates/mutationShard.ts`, raise `SLOW_SHARD_STRYKER_MS` from `2_700_000` (45 minutes) to `3_300_000` (55 minutes). `SLOW_SHARD_JOB_CAP_MS` stays `3_600_000` (60 minutes): the deployed `.github/workflows/ci.yml` `g6-slow-shard` `timeout-minutes: 60` is unchanged, and the 5-minute flush margin keeps the internal deadline strictly below the existing job cap, so no protected-path job-cap change is needed.
- Update the five tests that pin these values: `test/gate.stageMutation.test.ts` (dry-run timeout expectation and sharded deadline fixtures/clock advances), `test/gate.ciParity.test.ts` (660s dry-run expectations), `test/gate.mutationShard.test.ts` (exported deadline constants and 45m/60m title and 5m margin), `test/receipt.ci.test.ts`, and `test/gate.runner.test.ts` (shard receipt deadline fixtures; job cap stays 60 minutes).
- Keep every other constant unchanged: changed-line fast/slow lanes, `FAST_REFRESH_STRYKER_MS`, `SLOW_REFRESH_STRYKER_MS`/`SLOW_REFRESH_JOB_CAP_MS`, `WHOLE_SCOPE_MS`, `NIGHTLY_SHARD_STRYKER_MS`, `SLOW_SHARD_JOB_CAP_MS`, and all critical-case and routing semantics.

**Why this ticket exists:** PR #279's Step C whole-scope baseline refresh (run `52280619911`, head `22ad7d2b`) shows the two budgets are below observed runner time. On the bootstrap legs Stryker's own 10-minute `dryRunTimeoutMinutes` fired before `DRY_RUN_COUNT_MS`, failing `G6: Stryker dry run failed ... Initial test run timed out!` (macOS/ARM attempt 1, x64 both attempts; ARM passed just under the limit on attempt 2). On the PR `g6-slow-shard` matrix, seven of eight shards failed at the 45-minute internal deadline (`G6: Stryker run failed: spawn pnpm ETIMEDOUT`, e.g. shard 0 11:49:07Z→12:34:10Z); the one success in run `52244436517` took 40m20s. Raising the count budget to 16 minutes gives room for the fast-lane `--dryRunOnly` preflight to finish and route once the follow-up raises Stryker's clean timeout to 15 minutes; raising the shard deadline to 55 minutes gives 10 more minutes while staying inside the existing 60-minute job cap. No verdict or scope is relaxed; the committed internal deadline still flushes partial receipts before the unchanged job cap.

**Scope boundary:** `src/gates/stageMutation.ts`, `src/gates/mutationShard.ts`, the five named test files, the brought ticket file, and the G12 `wiki/log.md` entry. Zero protected paths.

**Blocked by:** None

**Status:** resolved

**Kind:** behavior

**Protected-path follow-up:** `spec/superman-v0-mutation-budget-retune` raises `stryker.config.json` `dryRunTimeoutMinutes` 10→15, updates `.superman/ci/mutation-budget.test.ts` `DRY_RUN_COUNT_MS` 660_000→960_000 and its minimum assertion to 15, refreshes `superman.ratchet.json` `qualityInputsHash` for the changed input, records the retune in `.scratch/superman-v0/mutation-fast-lane-decisions.md`, aligns `spec.md`/`WORKFLOW.md` numbers, aligns `docs/adr/0015` (if it still states the old 45-minute deadline), and aligns the legacy `.superman/deno-bootstrap/quality.ts` constant and its parity pins if that twin still exists. `.github/workflows/ci.yml` `g6-slow-shard` `timeout-minutes` stays 60 and `.superman/ci/ci-workflow.test.ts` is unchanged.

- [x] `src/gates/stageMutation.ts` `DRY_RUN_COUNT_MS` is `960_000`; `src/gates/mutationShard.ts` `SLOW_SHARD_STRYKER_MS` is `3_300_000`; `SLOW_SHARD_JOB_CAP_MS` stays `3_600_000`; every other runtime constant is byte-identical.
- [x] The five test files above pin the new values and no occurrence of the old `660_000` dry-run expectation or `2_700_000` slow-shard deadline remains in them; red-first evidence is recorded in the PR body.
- [x] No prose comments, no protected-path edit, and no policy, scope, verdict or routing change; CI is authoritative.
