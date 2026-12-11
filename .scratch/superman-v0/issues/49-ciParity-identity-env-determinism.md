# 49: Strip outer SUPERMAN_* and RUNNER_* CI identity vars in sanitizeChildToolEnv

**Milestone:** M7

**What to build:** Extend `sanitizeChildToolEnv` in `src/exec.ts` so child Vitest, Stryker (`--dryRunOnly` and measured), and fresh critical-case runs never inherit outer `SUPERMAN_*` or `RUNNER_*` CI execution/control variables (`SUPERMAN_WORKFLOW`, `SUPERMAN_JOB`, `SUPERMAN_LEG`, `SUPERMAN_APPROVER`, `SUPERMAN_SLOW_REASON`, `SUPERMAN_PRIOR_FAILURES`, `SUPERMAN_ORIGINATING_*`, `SUPERMAN_COVERAGE_REPORT`, `SUPERMAN_ALLOW_CANDIDATE_ASSETS`, `RUNNER_NAME`, `RUNNER_OS`, `RUNNER_ARCH`, `RUNNER_TEMP`, alongside existing `GIT_*`, `GITHUB_*`, `GH_*`, `HEAD_SHA`, `BASE_SHA`, `HEAD_REF`, `BASE_REF`), while preserving pinned tool binary paths (`SUPERMAN_DENO_BIN`, `SUPERMAN_NODE_BIN`) and non-prefixed keys. Also clear ambient `SUPERMAN_WORKFLOW`/`SUPERMAN_JOB` (`undefined`) in the ticket-45 CI parity identity fixture in `test/gate.ciParity.test.ts` so it continues to exercise the `GITHUB_WORKFLOW`/`GITHUB_JOB` fallback deterministically even when run directly under `.superman/deno-bootstrap/coverage.ts` in PR #61.

**Blocked by:** 45

**Status:** resolved

**Kind:** behavior

**Protected-path follow-up:** `spec/superman-v0-gate-ci` (PR #61) switches `.github/workflows/ci.yml` to `superman gate ci` / `superman gate nightly` and exports `SUPERMAN_WORKFLOW`, `SUPERMAN_JOB`, and `RUNNER_NAME`; child test and mutation runs must remain isolated from those outer CI identity variables.

- [ ] `sanitizeChildToolEnv` (`src/exec.ts`) strips outer `RUNNER_*` and `SUPERMAN_*` variables (including `SUPERMAN_WORKFLOW`, `SUPERMAN_JOB`, `SUPERMAN_LEG`, `SUPERMAN_APP_*`, `SUPERMAN_APPROVER`, `SUPERMAN_SLOW_REASON`, `SUPERMAN_PRIOR_FAILURES`, `SUPERMAN_ORIGINATING_*`, `SUPERMAN_COVERAGE_REPORT`, `SUPERMAN_ALLOW_CANDIDATE_ASSETS`, `RUNNER_NAME`, `RUNNER_OS`, `RUNNER_ARCH`, `RUNNER_TEMP`) while preserving `SUPERMAN_DENO_BIN`, `SUPERMAN_NODE_BIN`, `DENO_BIN`, `ARCHGATE_BIN`, `TRIVY_BIN`, `PNPM_HOME`, `PATH`, `HOME`, `TMPDIR`, `CI`, and non-prefixed keys (`X_RUNNER_SAFE`, `X_SUPERMAN_SAFE`, etc.), and continues to pin hermetic `GIT_CONFIG_*` / `GIT_OPTIONAL_LOCKS` overrides.
- [ ] Red-first behavior tests in `test/exec.test.ts` (direct `sanitizeChildToolEnv` unit test) and `test/gate.ciParity.test.ts` (direct + G2 Vitest + G6 Stryker `--dryRunOnly`/measured + G6 fresh critical cases) fail with `AssertionError` against `origin/main` and pass against the candidate (G9 red–green replay).
- [ ] The ticket-45 CI parity identity fixture in `test/gate.ciParity.test.ts` clears `SUPERMAN_WORKFLOW: undefined` and `SUPERMAN_JOB: undefined` so it still verifies the `GITHUB_WORKFLOW`/`GITHUB_JOB` fallback and passes under ambient CI env (both `bootstrap` coverage/G2 and `g6-slow`).
