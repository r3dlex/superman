# 02: Config, receipts and the exec boundary

**Milestone:** M3

**What to build:** Validate strict JSON using the hand-written config/schema contract in spec §5.3 and write deterministic receipts (§5.5). Cover the fields this slice can observe: version, forge/App/repository scope and required-check origins, paths/protected fields, declared test/support inputs, branches, gate argv (never shell strings; explicit test files use `gates.test`, while `gates.testRelated` is source-file selection), the declared affected typecheck/cache shape, and skills. All product spawning uses `Deno.Command` through `src/exec.ts`, with explicit argv/no shell interpolation; resolve Git metadata paths correctly in worktrees. The quality-record reader/read-back, execution identity, protected quality inventories and complete gate outcomes are carried by tickets 03, 05, 06, 07, 21, 33 and 38 (decision 59) and are not this PR.

**Blocked by:** 01, spec/superman-v0--baselines

**Status:** resolved

**Kind:** behavior

**Protected-path follow-up:** None.

- [ ] Config validator rejects unknown keys, wrong types and shell strings in gate commands (argv arrays only), with one line per error and exit code 2.
- [ ] Config/lock/receipt schemas exist and source consumers resolve identical bytes independently of cwd, without npm installation. The compiled release allowlist and compiled-artifact proof are ticket 33's.
- [ ] Receipts have sorted keys, `schema: superman.receipt/1`, and differ between two runs only in `startedAt`/`durationMs` (golden-file test).
- [ ] A writer-level disabled/inapplicable gate is recorded as `n/a`, never `pass`; missing tools or reports cannot select that outcome. Policy-defined applicability and the partial-pre-commit versus full-local/CI stage fixtures are ticket 06's.
- [ ] Only the exec module may spawn with `Deno.Command`; other product spawn APIs, including `node:child_process`, fail the already-installed SUP-002 policy. The unit seam proves explicit argv/cwd/child env, bounded output and timeout with a fake host. The real-process exec fixtures (timeout/signal/descendant cleanup and concurrent-worker isolation) move to ticket 04, where the first real gate command owns the process suite; the normal mutation lane's 120-second budget is why.
- [ ] PR receipts carry H/B/M/evaluated SHA fields and per-gate/target result/cache field shapes deterministically; worktrees with a `.git` file write only to resolved Git metadata. Command-level H/B/M computation is ticket 06's; cache behavior is ticket 21's.

**Slice note (2026-11-30).** This ticket remains one PR. The former quality-record reader/read-back bullets moved to ticket 06 (M05); the execution-identity bullets moved to tickets 03, 07 (later ticket 38, decision 59) and 33; the protected quality-inventory/complete-outcome bullet moved to tickets 05, 06 and 07 (with inventory comparison later in ticket 38, decision 59); the compiled schema allowlist and compiled identity to ticket 33; the command-level H/B/M computation to ticket 06; the cache behavior to ticket 21. The ticket PR implements the config validator, the source schema contract, the receipt writer, the exec boundary and the worktree receipt location only. The real-process exec fixtures move to ticket 04; the real B/H/M repository fixture moves to ticket 06.

Start with invalid-config through the CLI (`doctor`) and the H/B/M receipt fixture through the writer seam; the CLI gate seam arrives with ticket 06.
