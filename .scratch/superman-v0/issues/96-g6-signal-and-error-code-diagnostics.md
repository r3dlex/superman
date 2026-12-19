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
