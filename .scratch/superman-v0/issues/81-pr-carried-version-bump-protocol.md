# 81: PR-carried version-bump protocol declared in the PR body

**Milestone:** M10d

**What to build:** Implement Scenario A so every consumer-visible PR bumps the canonical release version inside the same PR and no separate bump PR or post-merge bot commit exists. The PR body carries a `Version-Bump: major|minor|patch|none` declaration plus a short rationale. CI/gate compares the PR head's canonical version against the base's canonical version and requires exactly `next(baseVersion, declaredClass)` (`none` requires no change), validates every derived field equals canonical, and rejects skipped/decreased/unsupported versions. The approver validates the class against the change at Gate 2; `merge-ready` binds the declaration and rationale into its receipt and re-verifies the current PR body so a post-approval body edit cannot change the class or version. Local `pre-pr` validates synced fields and a single valid forward SemVer step without needing the PR body.

**Blocked by:** 80

**Status:** resolved

**Kind:** behavior

**Order (2026-12-23):** ticket 127 moves the check of the PR body and ticket 132 moves `merge-ready`. This ticket runs before or after each of them, not at the same time.

**Protected-path follow-up:** `spec/superman-v0-release-version-rule` (shared with ticket 80) — owns the SUP-014 version-lockstep Archgate rule, release allowlist/protected inventory entries and protected-policy documentation after tickets 80 and 81 merge; ticket 81 implements and tests the product path-policy behavior that makes the ticket-PR and `chore/skills-*` atomic version-field allowance effective in the gate (so tickets 82–85 need only their 80/81 blockers) and edits no protected policy.

- [ ] Strict SemVer mapping is enforced with no pre-1.0 special case: `major` is an incompatible public-contract change (`0.1.0` → `1.0.0`), `minor` a backward-compatible capability, `patch` a compatible fix or shipped wording/tool-pin/metadata change, and `none` leaves the canonical version untouched; invalid/missing/duplicate declarations fail closed.
- [ ] The gate checks base and head canonical versions from the PR's recorded base/head, rejects any delta other than the exact declared next step, verifies all derived fields are atomically equal to canonical, and treats `none` as requiring zero version-field drift; local `pre-pr` performs the body-independent field/single-forward-step checks.
- [ ] `merge-ready` records the declared class, rationale, declaration digest and base/head version comparison in its receipt and fails when the current PR body differs from the reviewed declaration or when the head/base no longer satisfy the declared step; a fresh-base update recomputes the version and requires fresh exact-head approval.
- [ ] Ticket-PR and `chore/skills-*` path-policy behavior permits the complete atomic set of canonical and derived version fields to change without relaxing any other protected path or field and makes this atomic version-field allowance effective in the gate (tickets 82–85 need only their 80/81 blockers); the shared `spec/superman-v0-release-version-rule` follow-up owns the SUP-014 rule, release allowlist/protected inventory entries and protected-policy documentation after tickets 80 and 81 merge; tests prove one missing/split derived field, a wrong class, a post-approval body edit and a stale-base version are all rejected.
- [ ] Public gate and `merge-ready` process/fixture tests observe the behavior without new private-helper seams; applicable quality gates, behavior replay, Archgate checks and zero-prose-comment rules pass.
