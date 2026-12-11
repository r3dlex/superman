# 49: Pin the ticket-45 CI parity identity fixture against ambient SUPERMAN_WORKFLOW/SUPERMAN_JOB

**Milestone:** M7

**What to build:** Make `test/gate.ciParity.test.ts`'s "G4 allows pre-existing reopened disposition assumptions on unrelated spec PRs, resolves CI BASE_SHA, and records rich executionIdentity/runtimeIdentity" fixture deterministic under the ambient CI env that `spec/superman-v0-gate-ci` (PR #61) introduces. That workflow exports `SUPERMAN_WORKFLOW=".github/workflows/ci.yml"` and `SUPERMAN_JOB="bootstrap (${{ matrix.os }})"` (or `"g6-slow"`), and the test spreads `...process.env` while overriding only `GITHUB_*`/`RUNNER_*`. Since `buildExecutionIdentity` prefers `SUPERMAN_WORKFLOW`/`SUPERMAN_JOB` over `GITHUB_WORKFLOW`/`GITHUB_JOB`, the fixture records the ambient values and fails its `workflow: "ci"` / `job: "bootstrap"` assertion on every CI leg. Pin the fixture's own overrides in the env it constructs; no product behavior changes.

**Blocked by:** 45

**Status:** resolved

**Kind:** refactor

**Protected-path follow-up:** `spec/superman-v0-gate-ci` (PR #61) switches `.github/workflows/ci.yml` to `superman gate ci` and exports the real `SUPERMAN_WORKFLOW`/`SUPERMAN_JOB`; this fixture must keep passing under them.

- [ ] Red: with `SUPERMAN_WORKFLOW=".github/workflows/ci.yml" SUPERMAN_JOB="bootstrap (ubuntu-24.04)"`, `test/gate.ciParity.test.ts` "G4 allows pre-existing reopened disposition assumptions on unrelated spec PRs, resolves CI BASE_SHA, and records rich executionIdentity/runtimeIdentity" fails at its `executionIdentity` assertion (received `workflow: ".github/workflows/ci.yml"`, `job: "bootstrap (ubuntu-24.04)"`), and fails the same way with `SUPERMAN_JOB="g6-slow"`.
- [ ] The test's constructed env pins `SUPERMAN_WORKFLOW: "ci"` and `SUPERMAN_JOB: "bootstrap"`, matching its own `GITHUB_WORKFLOW: "ci"` / `GITHUB_JOB: "bootstrap"` overrides, so the recorded identity and its assertion do not depend on ambient `SUPERMAN_*` values.
- [ ] Full `pnpm exec vitest run` passes (1759 tests) both with the ambient vars exported and with them absent; no assertion is weakened and no `src/**` file changes.
