# 160: Wire nightly G12 execution step and contract-test entry

**What to build:** Add a "Nightly G12 via superman gate nightly" scoped step to `.github/workflows/ci.yml` mirroring the G13 nightly step (ci.yml:524-564), add "G12" to `NIGHTLY_BOOTSTRAP_GATES` in `.superman/ci/ci-workflow.test.ts:27`, and remove the 2026-12-27 nightly-deferral amendment from `.scratch/superman-v0/spec.md` (restoring the nightly clauses it superseded). No other workflow, config, or declaration change.

**Blocked by:** None

**Status:** ready-for-agent

**Kind:** behavior

**Protected-path follow-up:** the implementing spec-kind PR edits `.github/workflows/ci.yml` and `.superman/ci/ci-workflow.test.ts` (protected paths allowed at Gate 1 on a spec-kind branch; G4 forbids `ticket/*` PRs from touching them).

**Why this ticket exists:** PR #276 armed G12 through `gates.wiki.enabled` and its spec amendment claims post-merge nightly execution ("runs uncached full in nightly"), but every nightly invocation is a scoped `--gate` step and `selectStageGates` returns only the scoped gate (`src/gates/stageQuality.ts:2026-2035`), so no nightly step selects config-armed G12 and nightly accounting covers selected gates only (`assertCompleteAccounting(selected, …)`, `src/gates/stageQuality.ts:1885`). The 2026-12-27 deferral amendment corrected the claim; this ticket wires the execution so the original nightly claim can be restored. Note: #276's policy test (`.superman/ci/repository-policy.test.ts:25`) asserts no G12 `unarmed` declaration for any stage including nightly, so the wiring must not reintroduce declarations — it wires the step instead.

**Scope boundary:** `.github/workflows/ci.yml`, `.superman/ci/ci-workflow.test.ts`, `.scratch/superman-v0/spec.md` and this ticket file only. Must be a spec-kind PR (G4 forbids `ticket/*` PRs from touching `.github/workflows/**`); no `src/` or `test/` changes.

- [ ] Red-first: a contract-test or dry-run proof that nightly currently records no G12 result (scoped steps only) fails before the change and passes after.
- [ ] The Nightly G12 step mirrors the G13 nightly step (ci.yml:524-564) with its own job name, leg matrix and receipt.
- [ ] `NIGHTLY_BOOTSTRAP_GATES` includes "G12" and the protected contract test passes.
- [ ] The 2026-12-27 deferral amendment is removed and the nightly clauses restored in spec.md.
- [ ] CI green on all required jobs; a scheduled or dispatched nightly run on main records a G12 result.
- [ ] Zero prose comments or protected-path edits outside the listed scope; `superman gate pre-commit` passes cleanly.

Next action: open a spec-kind PR (e.g. `spec/superman-v0-g12-nightly-wire`) implementing the step and contract-test change — a `ticket/*` branch cannot touch `.github/workflows/**` under G4.
