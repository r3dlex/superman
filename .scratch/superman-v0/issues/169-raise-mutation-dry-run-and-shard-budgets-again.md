# 169: Raise Stryker dry-run count budget and PR slow-shard budgets to cover observed runs

**What to build:** Raise the runtime budgets again from ticket 167's values, based on the observed runs still exceeding them on loaded self-hosted runners, without changing verdict, scope or routing:

- `src/gates/stageMutation.ts`: `DRY_RUN_COUNT_MS` `960_000` (16 min) → `1_260_000` (21 min).
- `src/gates/mutationShard.ts`: `SLOW_SHARD_STRYKER_MS` `3_300_000` (55 min) → `4_500_000` (75 min); `SLOW_SHARD_JOB_CAP_MS` `3_600_000` (60 min) → `5_400_000` (90 min). PR #301 already raised the deployed `.github/workflows/ci.yml` `g6-slow-shard` `timeout-minutes` to 90, so the new 90-minute modeled cap matches the deployed cap and the internal 75-minute deadline keeps the 15-minute flush margin.
- Update the six tests that pin these values: `test/gate.stageMutation.test.ts`, `test/gate.ciParity.test.ts`, `test/gate.mutationShard.test.ts`, `test/gate.mutationShardMerge.test.ts`, `test/receipt.ci.test.ts`, `test/gate.runner.test.ts`.
- `src/gates/mutationShardMerge.ts`: slow-merge receipt validation uses `SLOW_SHARD_JOB_CAP_MS` (90 min) while nightly corpus merge keeps its fixed 60-minute `SHARD_JOB_CAP_MS`.
- Keep every other runtime constant unchanged (`FAST_*`, `SLOW_REFRESH_*`, `WHOLE_SCOPE_MS`, `NIGHTLY_SHARD_STRYKER_MS`, changed-line lanes).

**Why this ticket exists:** ticket 167's retune was not sufficient under load. PR #300's whole-scope refresh (run `52341290295`) hit the 15-minute Stryker dry-run timeout on ubuntu-24.04 x64 while 8 shards ran; and 55-minute internal shard deadline cancelled shards (e.g. shard 5 17:10:18→18:06:32, shard 3 17:07:37→18:03:33). Raising the count budget to 21 minutes supports the follow-up Stryker clean timeout of 20 minutes; 75 minutes internal inside the 90-minute deployed job cap gives loaded shards room to finish and flush receipts.

**Scope boundary:** `src/gates/stageMutation.ts`, `src/gates/mutationShard.ts`, `src/gates/mutationShardMerge.ts`, the six named test files, the brought ticket file, and the G12 `wiki/log.md` entry. Zero protected paths.

**Blocked by:** None

**Status:** resolved

**Kind:** behavior

**Protected-path follow-up:** `spec/superman-v0-mutation-budget-retune` (PR #300) updates `stryker.config.json` `dryRunTimeoutMinutes` 15→20, `.superman/ci/mutation-budget.test.ts` `DRY_RUN_COUNT_MS` pin `960_000`→`1_260_000` and floor 20, the legacy `.superman/deno-bootstrap/quality.ts` twin and its parity pins to `1_260_000`, `spec.md`/`WORKFLOW.md`/`docs/adr/0015` numbers (20-minute Stryker, 21-minute count, 75-minute internal shard deadline inside the 90-minute job cap), `mutation-fast-lane-decisions.md` Round 10, and refreshes `superman.ratchet.json` hash.

- [x] `src/gates/stageMutation.ts` `DRY_RUN_COUNT_MS` is `1_260_000`; `src/gates/mutationShard.ts` `SLOW_SHARD_STRYKER_MS` is `4_500_000` and `SLOW_SHARD_JOB_CAP_MS` is `5_400_000`; every other runtime constant is byte-identical.
- [x] The six test files above pin the new values; slow-merge accepts the 90-minute slow-shard cap while nightly merge keeps its 60-minute cap; red-first and candidate evidence is recorded in the PR body.
- [x] No prose comments, no protected-path edit, and no policy, scope, verdict or routing change; CI is authoritative.
