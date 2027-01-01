# 185: CI doctor requires no GitHub App private key and CI templates guard fork PRs off self-hosted runners (D9)

**What to build:** Today `runDoctor` (`f603233:src/doctor.ts:555-645`) unconditionally runs `gh auth status`, push-remote/credential checks, and GitHub App private key (`SUPERMAN_APP_KEY_PATH`) / token checks even when invoked inside GitHub Actions CI (`GITHUB_ACTIONS=true`), forcing CI PR jobs either to fail `superman doctor` or to violate spec §8.5/§9.3 by placing the App private key on runners. In addition, the generated CI workflow (`f603233:src/templates/ci.ts:1079-1097` and `1303-1325`) renders `pull_request`-eligible self-hosted jobs (`gates` and `g6-slow-<slug>`) without a same-repository guard, allowing fork PRs to execute on self-hosted runners.

After this ticket:
1. In GitHub Actions CI (`env.GITHUB_ACTIONS === "true"`), `runDoctor` (`src/doctor.ts`) does not require `SUPERMAN_APP_KEY_PATH`, `gh auth status`, `push-remote`, or `push-credential`:
   - It records `auth-status`, `push-remote`, `push-credential`, and `identity` as `n/a` (with a clear CI reason citing spec §8.5/§9.3) when `SUPERMAN_APP_KEY_PATH` is absent.
   - If `SUPERMAN_APP_KEY_PATH` is set in a GitHub Actions CI environment (`GITHUB_ACTIONS=true`), `runDoctor` fails closed on `identity` (`GitHub App private key must not be present in CI jobs (spec §8.5/§9.3)`).
   - All CI-applicable checks (`config`, `tsrs`, `archgate`, `lock`, `pins`, `mutation-engines`, `trivy`, `runtime`, `affected`, `cache`, `elixir`, `codegraph`) remain unchanged and blocking as before.
   - Outside GitHub Actions CI (local agent environments where `GITHUB_ACTIONS !== "true"`), every existing `auth-status`, `push-remote`, `push-credential`, and `identity` check (including requiring `SUPERMAN_APP_KEY_PATH` in app mode and refusing approver identities) remains completely unchanged.
2. In `src/templates/ci.ts`, every `pull_request`-eligible self-hosted job guards execution with `github.event.pull_request.head.repo.full_name == github.repository` so fork PRs never run on self-hosted runners:
   - `gates`: `if: github.event_name != 'schedule' && (github.event_name != 'pull_request' || github.event.pull_request.head.repo.full_name == github.repository)`
   - `g6-slow-<slug>`: `if: github.event_name == 'pull_request' && github.event.pull_request.head.repo.full_name == github.repository`

**Why this ticket exists:** Resolves D9 ([deno-only-gate-decisions.md](../deno-only-gate-decisions.md)) so adopting repositories (such as `r3dlex/rea-crabify`) can run `exec superman doctor` in PR CI jobs without placing the GitHub App private key on self-hosted runners (spec §8.5/§9.3), and closes the self-hosted fork-PR execution gap in generated CI workflows.

**Scope boundary:** `src/doctor.ts`, `src/templates/ci.ts`, and their tests (`test/doctor.test.ts`, `test/ci.template.test.ts`, and a focused D9 test file). Unchanged: local (non-CI) `doctor` identity/approver/App-key enforcement, `merge-ready`, and all protected paths (`.github/workflows/ci.yml` and `.superman/ci/ci-workflow.test.ts` are updated directly by `spec/superman-v0-d9-ci-doctor-no-app-key`).

Citations name `main` at `f603233`, because in this ticket's own PR G8 checks a citation without a commit against the changed tree.

**Blocked by:** none

**Status:** ready-for-agent

**Kind:** behavior

**Protected-path follow-up:** None (`.github/workflows/ci.yml` and `.superman/ci/ci-workflow.test.ts` are updated in `spec/superman-v0-d9-ci-doctor-no-app-key`).

- [ ] Red-first unit test of `runDoctor` proves that with `GITHUB_ACTIONS=true` and no `SUPERMAN_APP_KEY_PATH`, no `gh` auth, and no git push credential helper, `doctor` passes (exit 0) while recording `auth-status`, `push-remote`, `push-credential`, and `identity` as `n/a` and still running lock, pins, `ARCHGATE_TELEMETRY`, `TSRS_FAST`, and runtime checks; red on base.
- [ ] Red-first unit test of `runDoctor` proves that with `GITHUB_ACTIONS=true` and `SUPERMAN_APP_KEY_PATH` set, `doctor` fails closed on `identity` (exit 1) because the App key must never enter CI jobs; red on base.
- [ ] Unit test confirms that outside CI (`GITHUB_ACTIONS` unset or `"false"`), `runDoctor` still requires `SUPERMAN_APP_KEY_PATH`, `gh auth status`, and push credentials and refuses approver identities unchanged.
- [ ] Red-first template test of `ciTemplate` proves both `gates` and `g6-slow-<slug>` carry the same-repository fork guard `github.event.pull_request.head.repo.full_name == github.repository` so fork PRs never execute on self-hosted runners; red on base.
- [ ] G9 red–green replay fails on the approved base and passes on the candidate, and all mutants on the changed lines are killed.
- [ ] Zero new prose comments are introduced (G13 passes cleanly) and no protected path is modified.
- [ ] `superman gate pre-commit` passes cleanly.
