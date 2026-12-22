# 119: Let the commit hook refuse `LEFTHOOK_OTEL_METRICS`

**What to build:** `superman hook pre-commit` refuses to run while the environment variable `LEFTHOOK_OTEL_METRICS` is set, whatever its value, as it already does for nine other Lefthook variables (`FORBIDDEN_ENV` in `src/hooks/preCommit.ts`). It refuses before it starts Lefthook, and the message names the variable.

**Why:** Lefthook 2.3.3 can send hook and job names, durations and outcomes to an OpenTelemetry endpoint. This is off by default and has two switches. The hook already refuses `telemetry.metrics` in a config file, because `lefthook.yml` has to equal the reviewed wrapper and other config files are not allowed. The environment variable still works, because the hook passes the caller's environment on to Lefthook. With this ticket, only the reviewed wrapper can make Lefthook send metrics. According to Lefthook's docs, the `OTEL_*` variables alone never turn the export on, so they stay allowed.

**Effect:** the refusal applies in every repository that uses superman's hook. Whoever sets the variable has to unset it to commit there.

**Blocked by:** 74

**Status:** resolved

**Kind:** behavior

- [x] With `LEFTHOOK_OTEL_METRICS=1`, `superman hook pre-commit` exits 2, names the variable on stderr and does not start Lefthook. The test is red on the base.
- [x] The same holds for `LEFTHOOK_OTEL_METRICS=0`.
- [x] The existing test cases for the other Lefthook variables pass unchanged.
- [x] The commit passes `superman hook pre-commit`, and the head passes `superman gate pre-pr`.
- [x] Only `src/hooks/preCommit.ts`, `test/hook.precommit.test.ts` and this ticket change.
