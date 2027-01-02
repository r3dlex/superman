# 170: Raise the PR slow-shard internal deadline and modeled job cap to 120/135 minutes

**What to build:** Raise the PR slow-shard budgets again from ticket 169's values, based on PR #300 run `52373632257` still exceeding them on loaded runners, without changing verdict, scope or routing:

- `src/gates/mutationShard.ts`: `SLOW_SHARD_STRYKER_MS` `4_500_000` (75 min) → `7_200_000` (120 min); `SLOW_SHARD_JOB_CAP_MS` `5_400_000` (90 min) → `8_100_000` (135 min). PR #303 already raised the deployed `.github/workflows/ci.yml` `g6-slow-shard` `timeout-minutes` to 135, so the new 135-minute modeled cap matches the deployed cap and the internal 120-minute deadline keeps the 15-minute flush margin.
- Update the five tests that pin these values: `test/gate.mutationShard.test.ts`, `test/gate.mutationShardMerge.test.ts`, `test/gate.runner.test.ts`, `test/gate.stageMutation.test.ts`, `test/receipt.ci.test.ts`.
- Keep every other runtime constant unchanged (`DRY_RUN_COUNT_MS = 1_260_000`, `FAST_*`, `SLOW_REFRESH_*`, `WHOLE_SCOPE_MS`, `NIGHTLY_SHARD_STRYKER_MS`, changed-line lanes).

**Why this ticket exists:** PR #300's whole-scope refresh run `52373632257` on the renewed budgets showed every shard takes about 75–76 minutes under current runner load: shard 0 passed just under the 75-minute deadline, while shards 4 and 7 hit the deadline at about 76 minutes (`G6: Stryker run failed: ... ETIMEDOUT` at the internal deadline). Raising the internal deadline to 120 minutes inside the 135-minute deployed job cap gives loaded shards room to finish and flush receipts while keeping the 15-minute flush margin.

**Scope boundary:** `src/gates/mutationShard.ts`, the five named test files, the brought ticket file, and the G12 `wiki/log.md` entry. Zero protected paths.

**Blocked by:** None

**Status:** resolved

**Kind:** behavior

**Protected-path follow-up:** `spec/superman-v0-mutation-budget-retune` (PR #300) aligns `spec.md`, `WORKFLOW.md`, `docs/adr/0015`, and `.scratch/superman-v0/mutation-fast-lane-decisions.md` to the 120-minute internal deadline inside the deployed/modeled 135-minute job cap (PR #303 `ci.yml` 135 + this ticket's constants), while keeping the 20-minute Stryker clean timeout and 21-minute `DRY_RUN_COUNT_MS` budgets and the refreshed `superman.ratchet.json` hash.

- [x] `src/gates/mutationShard.ts` `SLOW_SHARD_STRYKER_MS` is `7_200_000` and `SLOW_SHARD_JOB_CAP_MS` is `8_100_000`; every other runtime constant is byte-identical.
- [x] The five test files above pin the new values; slow-merge validation uses the 135-minute slow cap while nightly merge keeps its 60-minute cap; red-first and candidate evidence is recorded in the PR body.
- [x] No prose comments, no protected-path edit, and no policy, scope, verdict or routing change; CI is authoritative.
