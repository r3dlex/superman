# 96: Name the killing signal and the error code in a G6 Stryker failure reason

**What to build:** In `src/gates/stageMutation.ts`, let `StrykerRunOutput` carry `signal` and let `buildStrykerFailureResult` read `run.error.code`, so a Stryker child killed by a signal reports `exit signal <SIGNAL>` instead of `exit null` and an errored run names its error code next to the spawn message.

**Why this ticket exists:** `StrykerRunOutput` narrowed `signal` away although both call sites pass a full `ExecResult`, and `buildStrykerFailureResult` read only `run.error?.message`. `src/exec.ts` already sets `status: null` with `signal: status.signal` for a killed child and sets `error.code` on a timeout, so a G6 receipt said `G6: Stryker run failed: exit null` and an OOM/SIGKILL was indistinguishable from any other failure. The sibling engine already names both: `src/gates/cargoMutantsEngine.ts` reports `exit signal <signal>` and `src/runTool.ts` reads `run.error.code`.

**Blocked by:** none

**Status:** ready-for-agent

**Kind:** behavior

- [ ] The red-first test `ticket 96: names the killing signal in the reason of a signal-killed Stryker run` in `test/gate.stageMutation.test.ts` fails on base `3286864d` with `G6: Stryker run failed: exit null` and passes on head with `G6: Stryker run failed: exit signal SIGKILL`.
- [ ] The red-first test `ticket 96: names the error code in the reason of an errored Stryker run` in `test/gate.stageMutation.test.ts` fails on base `3286864d` with `G6: Stryker run failed: spawn pnpm ETIMEDOUT` and passes on head with `G6: Stryker run failed: spawn pnpm ETIMEDOUT (ETIMEDOUT)`.
- [ ] `buildStrykerFailureResult` keeps every other reason shape unchanged: the sanitized `stderr` headline, the `DryRunExecutor` summary join and the bounded `strykerTail` evidence are untouched.
- [ ] Zero new prose comments in the changed files, and `tsrs --noEmit`, `biome ci`, `knip` and `superman gate pre-commit` pass.

## Comments

### Spec §9.3 condition 6 dialog record (AM6–AM21)

- **PR:** #179 (`ticket/superman-v0-96`)
- **Head commit at dialog:** `e4cde34b5aec8dc364685cd0c74ceae2a30f9212`
- **Agent session role:** the agent session is the only witness of this dialog; `@br4vesirrobin` was notified on PR #179 and can object.

#### Question shown (verbatim)

PR #179 (`ticket/superman-v0-96`, head `e4cde34b5aec8dc364685cd0c74ceae2a30f9212`, base `6b4f425f`) — spec §9.3 condition 6 sign-off. Do you approve brought Ticket 96 (`.scratch/superman-v0/issues/96-g6-signal-and-error-code-diagnostics.md`, `Kind: behavior`) and accept the full `## Agent's choices for review` list below?

- **Reason shapes:** an `error` takes precedence as `<error.message> (<error.code>)`; otherwise the sanitized `stderr` headline; otherwise `exit signal <SIGNAL>` when `status === null`, else `exit <status>`. Only the reason string changes.
- **Signal named in the `exit` slot:** `exit signal SIGKILL` replaces `exit null`, mirroring `cargoMutantsEngine.ts`'s `exit signal <signal>` rather than appending a new field.
- **Existing ETIMEDOUT expectations updated:** the two existing tests that asserted `spawn pnpm ETIMEDOUT` now assert `spawn pnpm ETIMEDOUT (ETIMEDOUT)`, because the error code is now part of the reason as the ticket requires.
- **Rebased onto current main (`ebee3c17`, after #175/#172/#176/#169/#173)**, which also carries PR #177's cleanup changes in the same file; no conflict.

#### Options offered (verbatim)

1. `Approve Ticket 96 and accept all choices (Recommended)` — Approve brought Ticket 96 and accept all 4 choices verbatim; I will record this dialog in PR #179's ticket decision record and bot comment mentioning @br4vesirrobin, then rebase/review/approve/merge when all §9.3 conditions hold.
2. `Reject or request changes` — Keep PR #179 unmerged; tell me what to change or ask me again after revisions.

#### André's selection (verbatim)

- **Selected:** `Approve Ticket 96 and accept all choices (Recommended)`
- **Note:** None.

#### Agent's choices for review (verbatim from PR description)

- **Reason shapes:** an `error` takes precedence as `<error.message> (<error.code>)`; otherwise the sanitized `stderr` headline; otherwise `exit signal <SIGNAL>` when `status === null`, else `exit <status>`. Only the reason string changes.
- **Signal named in the `exit` slot:** `exit signal SIGKILL` replaces `exit null`, mirroring `cargoMutantsEngine.ts`'s `exit signal <signal>` rather than appending a new field.
- **Existing ETIMEDOUT expectations updated:** the two existing tests that asserted `spawn pnpm ETIMEDOUT` now assert `spawn pnpm ETIMEDOUT (ETIMEDOUT)`, because the error code is now part of the reason as the ticket requires.
- **Rebased onto current main (`ebee3c17`, after #175/#172/#176/#169/#173)**, which also carries PR #177's cleanup changes in the same file; no conflict.

