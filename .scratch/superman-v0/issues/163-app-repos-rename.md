# 163: Track the opencode-agy-rust-agent rename in identity.agent.app.repos

**What to build:** In `superman.config.json`, replace the stale `r3dlex/opencode-agy-agent` entry in `identity.agent.app.repos` with `r3dlex/opencode-agy-rust-agent` — the repository was renamed and the live App installation now covers `r3dlex/opencode-agy-rust-agent` instead. No other config key, file, or declaration changes.

**Blocked by:** None

**Status:** implemented in the implementing spec-kind PR (pending merge; CI and the two axis reviews on the implementing head stay open)

**Kind:** refactor

**Kind rationale:** the fix changes no product source and no test. G4 forbids `src/**` and `test/**` on the spec-kind lane that must carry the protected `superman.config.json` edit (matched by `superman.*.json`), and a `ticket/*` lane cannot touch that protected path, so no behavior assertion seam can exist in any implementing lane and `Kind: behavior` is structurally unsatisfiable for this change. G9 therefore verifies this ticket by the refactor rule — the full suite replayed at every commit between base and candidate (non-regression) — while the intended effect, the `superman doctor` coverage verdict flipping green, is evidenced by the live-set equality record in the PR rather than by a new assertion.

**Protected-path follow-up:** this implementing spec-kind PR edits `superman.config.json` (protected path matched by `superman.*.json`; protected paths are allowed at Gate 1 on a spec-kind branch — G4 forbids `ticket/*` PRs from touching them, so the fix cannot ride a `ticket/*` branch).

**Why this ticket exists:** PR #288 declared the App installation full repository coverage in `identity.agent.app.repos` (operator decision), but the declared list still names `r3dlex/opencode-agy-agent`, which the installation no longer covers after the rename to `r3dlex/opencode-agy-rust-agent`. The exact-set coverage fence in `src/identity.ts` (`coverageProblem`, case-insensitive set equality) therefore refuses on main: the installation covers `r3dlex/opencode-agy-rust-agent` beyond the declared list and does not cover the declared `r3dlex/opencode-agy-agent`, so the coverage leg of `superman doctor` fails on the superman own CI and blocks every `superman claim` and `pr open`. André confirmed the 12-repository expansion rollout repo by repo, including this rename.

Transitional note (2026-12-28): the #296 portable-deployments contract (ADR-0028, spec §9.3) supersedes the #288 exact-list premise and schedules this list for removal via ticket 164 (blocked by PR #279, Step C), the spec-kind follow-up `spec/superman-v0-remove-repos-config`, and ticket 165. This ticket is the transitional data correction that keeps the still-enforced fence green until that removal lands; it does not amend the contract.

- [x] `identity.agent.app.repos` equals the live installation set exactly (verified against `GET /installation/repositories` at edit time: twelve repositories, no missing, no extra; re-verified 2026-12-28T11:35:43.683Z).
- [x] The only config change is the single renamed entry; the diff touches `superman.config.json`, this ticket file, and the G12-required `wiki/log.md` entry only.
- [x] `superman gate pre-commit` passes on each commit, with the verbatim command and output recorded in the PR.
- [ ] CI green on all required jobs, including the G12 wiki log entry check and the G9 refactor replay (full suite at every commit).
- [x] Zero prose comments; no protected-path edits outside the listed scope.
