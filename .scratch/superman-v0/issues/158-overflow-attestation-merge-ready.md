# 158: Report overflow attestation separately in `merge-ready`

**Milestone:** M8

**What to build:** Make `merge-ready` classify evidence before required pairing or accounting, validate required checks only against required-self-hosted evidence, and report valid overflow attestation in a separate output section. An overflow pass must never satisfy, replace, or reclassify failed, missing, skipped, cancelled, or queued required evidence.

**Why this ticket exists:** Spec §8.6 and §9.2 make overflow useful as independently reviewed evidence without giving it admission authority. Without an early classification and separate reporting seam, an overflow receipt could be mistaken for the required result.

**Scope boundary:** The current `merge-ready` entry and its focused execution-identity, type, and overflow-report modules under the source layout selected by §8.6's restructuring-coexistence rule, focused tests, and this ticket's `Status:` line. **Ticket-file scope:** `Status line only`. Before M7e these paths are `src/merge-ready.ts` and the focused files under `src/mergeReady/`. If M7e has fully merged first, use their reviewed `src/admission/` successors without editing this ticket. In a partially merged M7e state, each seam uses its layout on the approved base at implementation time. Use the classification API and overflow-only validator from ticket 157. Lower-layer placement is required for both; do not add composition-root wiring for them. Do not relax required-evidence validators or edit protected files, workflows, required-check manifests, operator profiles, required cache code, coverage code, mutation code, or release-version code.

**Blocked by:** 157, spec/superman-v0-runner-inventory

**Status:** blocked

**Kind:** behavior

**Protected-path follow-up:** The same one-lane activation PRs named in ticket 157. Each activation proves the separate report for its own lane, proves that required evidence remains authoritative, and makes the `WORKFLOW.md` and ADR 0015 updates needed for that lane.

**Required design:**

1. **Classify first.** Apply ticket 157's classification at the current `merge-ready` entry before candidate selection, artifact pairing, carried-receipt handling, or any outcome, coverage, mutation, ratchet, cache, version, or branch-protection accounting. Overflow artifacts leave every required candidate pool with a named reason and remain available only to the separate report. Evidence matching neither protected manifest is `unknown` and follows §8.6's exclusion rule.
2. **Required authority.** §9.2 condition 4 continues to accept only existing required-self-hosted profiles and receipts. Required check names and App `15368` stay unchanged. An overflow attestation's `satisfiesFullBar` flag never substitutes for required-evidence satisfaction.
3. **Separate forge-bound report.** Validate every attestation identity required by spec §8.6. Independently bind the forge-returned artifact identity and digest as §8.6 requires, and report the result outside required-check verification.
4. **Fail closed on confusion.** Reject an overflow receipt offered as required evidence with a named reason. Reject artifact collisions, duplicate jobs, conflicting satisfaction flags, and candidate-only budget claims. A capped, blocked, unmatched, budget-exhausted, queued, or cancelled overflow lane reports its actual state and never fails over.
5. **No silent spend or state change.** Reporting an overflow attestation does not approve spend, change org settings, read or write required caches, write quality state, or alter required-check names.
6. **Coexist with restructuring.** Apply §8.6's restructuring-coexistence rule and use each seam's layout on the approved base at implementation time, including a partially merged M7e state. If M7e has fully merged first, use its reviewed successor seams without editing this ticket. For each pending layout-affecting M7e ticket that merges after this ticket, that ticket owns preserving and moving the new modules in its scope. Those tickets recompute mutant counts per [architecture-restructuring.md](../architecture-restructuring.md) §5.4 rule 4 on live `main` and record them in the PR description; document-pin updates belong to the follow-up spec PR. The implementing PR records each new module's logical layer and either its owning layout ticket or the applicable later-file rule using §8.6's policy, gate, admission, and CLI mapping. Every merge order preserves the overflow behavior and evidence checks. The `admission` layer may not import the matcher, classification API, or overflow-only validator from `gates` (SUP-013.6).

**Acceptance:**

- [ ] Red-first fixture proves the candidate prints a separate overflow attestation report after forge identity verification.
- [ ] Stay-green parameterized counterparts prove failed, missing, skipped, cancelled, and queued required legs plus a passing overflow leg are refused on both base and candidate.
- [ ] Red-first fixture proves overflow evidence offered for a required check is rejected with a named reason before pairing or accounting.
- [ ] Negative fixtures prove artifact collisions, duplicate jobs, conflicting flags, candidate-only budget claims, capped or budget-blocked lanes, queue-bound and cancellation handling, unknown evidence, and `GCP_ALLOW_UNPINNED_OVERFLOW=true` cannot produce an admitted pass.
- [ ] Existing required-check fixtures, required profile hashes, and required cache identities remain unchanged.
- [ ] G9 replay is red on the approved base and green on the candidate. Mutants on changed lines are killed.
- [ ] No protected path changes beyond this ticket's permitted `Status:` line, and `superman gate pre-commit` passes.
