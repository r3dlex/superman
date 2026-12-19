---
name: ship
description: Ship one approved or brought ticket as an agent-authored PR through superman gates.
disable-model-invocation: true
---

# Ship

**Precedence:** `superman` CLI output, CI receipts, and repository code override this file; flag any drift immediately. Never waive a gate; as the agent identity, never approve, never merge (spec §9.3).

## 1. Preconditions

- Run `superman doctor` and require exit `0` (verified non-approver agent identity, pinned tools, runtime identity, `ARCHGATE_TELEMETRY=0`, push remote). Stop and report on any non-zero exit.
- Confirm `.scratch/<spec-slug>/spec.md` is merged on `origin/<baseBranch>` (Gate 1) and all ticket prerequisites are satisfied in merged-base state, not merely present as local files.
- *Done when:* `superman doctor` exits `0` and merged-base readiness is verified.

## 2. Pick and claim

- **Approved-base ticket:** Run `superman next` (reads merged-base state, excluding shared local claims and open ticket PRs). Choose one eligible ticket and run `superman claim <ticket>` to reserve it atomically across the clone's worktrees.
- **Brought ticket** (bugfix or small change request, spec §5.4): Skip `superman next`. Reserve an unused number `<NN>` (held by no base ticket in any spelling, live claim, or open PR) with `superman claim <ticket>` before drafting the ticket (or verify the existing reservation for this work). `ship` takes its brought ticket from the PR's head: one regular mode `100644` file at `.scratch/<spec-slug>/issues/<NN>-<ticket-slug>.md` with exact `<NN>` spelling matching branch `ticket/<spec-slug>-<NN>`, a single `**Kind:** behavior` or `**Kind:** refactor` line, and **no edits to any other `.scratch/` file**.
- Stop on any live claim or conflicting open PR. On failure or conflict, keep the claim visible until explicit recovery (`superman claim <ticket> --reclaim` only when proven stale, or `--release` after an explicit decision). Never steal a live claim or reserve via a `Status:` edit.
- *Done when:* the atomic shared claim succeeds under `<git-common-dir>/superman/claims/`.

## 3. Workspace and ADR context

- Create an isolated worktree from `origin/<baseBranch>` on `ticket/<spec-slug>-<NN>` (App mode: upstream repo; machine-user mode: bot fork).
- For a brought ticket, write its single regular `100644` file at `.scratch/<spec-slug>/issues/<NN>-<ticket-slug>.md` on this branch with its single `**Kind:**` line, leaving every other `.scratch/` file untouched.
- Run `archgate review-context --staged` once and keep only the listed ADR IDs and titles.
- *Done when:* the worktree is on `ticket/<spec-slug>-<NN>` and active ADR IDs are recorded.

## 4. Build and green-only commit loop

- Invoke Pocock's `implement` skill by installed name with the ticket reference (which runs `tdd` and `code-review`; for a bugfix brought ticket, run `diagnosing-bugs` first when reproducing).
- Follow the local red → implement → green cycle via `tdd` (`Kind: behavior`: observe red at the public seam before implementation, then green; `Kind: refactor`: keep tests green with no behavioral change).
- Commit green-only snapshots through the Git hook (`superman gate pre-commit`). CI G9 proves regression sensitivity via uncached red–green replay (red on approved base, green on candidate).
- Never request or create a red commit, and never pass `--no-verify` or bypass hooks.
- Leave every protected path untouched (except explicitly permitted ratchet tightening). If an enforced rule conflicts with the ticket, stop editing the rule and record the conflict under `## Rule conflict` in the handoff/PR summary for a separate spec-kind PR.
- *Done when:* every acceptance criterion is green locally, `code-review` has no open finding, and commits are green through the hook.

## 5. Draft PR and knowledge handoff (M7c slot)

- Preserved M7c sequence (ticket 29): `superman pr open <ticket> --draft` (draft-PR identity) → `wiki-ingest` (candidates, promotions, and PR-numbered log entry inside this ticket PR) → final pre-pr and review including G12.
- **Until ticket 29 activates `wiki-ingest`:** report `wiki-ingest: not installed` in Evidence (never report it as completed). Do not add or invoke a placeholder wiki skill.
- *Done when:* M7c status is explicitly reported as `not installed` (or `wiki-ingest` completes after activation).

## 6. Status, pre-PR, and PR open

- Edit only this ticket's `**Status:**` line to `**Status:** resolved` (or carry it in the brought ticket file). Treat PR-carried `Status: resolved` as completion only after verified merge to `<baseBranch>`; never write status directly to `main`.
- Run full local pre-PR gates with `superman gate pre-pr --base origin/<baseBranch>` (include G12 once M7c activates) and require a green receipt.
- Invoke Pocock's `pr` skill by installed name to compose the structured PR description containing `## Summary`, `## Agent's choices for review` (list every choice made by the agent that the human approver did not decide, or state `none`; a missing section is not `none` and blocks merge — AM11, AM16, AM18), `## Evidence` (including `wiki-ingest: not installed` until activated), `## Merge Danger`, `## Rule conflict` (stating `None` when none), and `Ticket: .scratch/<spec-slug>/issues/<NN>-<ticket-slug>.md`.
- Run `superman pr open <ticket>` (pass `--body-file <path>` on create so the PR description carries the composed body, or update an existing PR body only through an explicit agent-identity channel configured for the agent identity, never approver credentials) to push through the configured agent identity and open (or update / mark ready from draft) this ticket's single PR (`superman pr open` takes a brought ticket from the PR's head and never approves, merges, or requests a review). Never run bare `gh` commands with ambient personal credentials.
- *Done when:* the full pre-PR receipt is green, the PR is open under the configured agent identity via `superman pr open <ticket>`, and the PR description carries all required sections including `## Agent's choices for review`.

## 7. Review loop and condition 6

- **Independent two-axis code review (spec §9.3, condition 2):**
  - On the pushed head from the PR's base, run Pocock's `code-review` skill across both Spec and Standards axes, each in a fresh non-authoring context (never a fork of the authoring session; supply only the diff, governing decisions/standards, earlier findings, and answers — never the authoring conversation or argument for the change).
  - Each axis rates findings (`critical`, `high`, `medium`, `low`), verifies `## Agent's choices for review` is complete (reporting any omitted agent choice at `>= medium` severity, blocking approval — AM14), and returns `approve` only with zero open `>= medium` findings (else `request changes`).
- **Finding closure and fixes:**
  - Close every `>= medium` finding only by fixing on a new head, withdrawal by the raising axis or a fresh review of that axis on the same head, or an authoring answer accepted by a later fresh review of that axis (an answer alone closes nothing; the authoring context never withdraws a finding).
  - Address findings and review comments as the agent identity with green-only commits through the hook (`superman gate pre-commit`), re-run full pre-PR gates, re-run `superman pr open <ticket>` (idempotent push), and re-run review on the new head (including after any rebase onto a moved base).
  - Never resolve an approver's review threads and never dismiss any review.
- **Human approver's named acts and choices dialog (spec §9.3, condition 6; AM6–AM21):**
  - If the PR brings a ticket or makes any change the spec or `WORKFLOW.md` gives the human approver by name, obtain their recorded act before merging (their review or comment on the PR, or a dialog reproduced verbatim in the PR's decision record).
  - When `## Agent's choices for review` is anything other than `none`, present the list to the human approver in a dialog: only a selection accepting the whole list counts (a note on an accepting selection is recorded as a non-blocking follow-up; any other answer keeps the PR waiting until revised and re-shown).
  - Record every dialog answer word for word in an unedited comment from the agent identity (never from the human approver's account or the review identity; equal `created_at` and `updated_at` — post a new comment to correct) carrying the question, every option offered, their selection and note if any, the exact list shown, and the current head SHA, mentioning the configured human approver login (`superman.config.json` / `docs/agents/review-identity.md`) outside code so the forge notifies them (AM6–AM15).
- **Condition 6 freshness:**
  - While no dialog record exists, the human approver's `APPROVED` review on the exact current head counts for `## Agent's choices for review` only if no review, comment, or review comment from that account is newer than its `submitted_at` (`created_at` or `updated_at` for comments/review comments, `submitted_at` for reviews — AM12, AM20–AM21); without such approval, or with any newer review, comment, or review comment of theirs, whatever it says (never interpret it), wait and ask in a dialog.
  - Once a dialog record exists, the latest record counts only when unedited (equal `created_at` and `updated_at`), mentioning the configured human approver login outside code, holding an accepting selection, matching `## Agent's choices for review` as text (bullets, numbering, and quote markers ignored), and with no newer review, comment, or review comment from that account (`created_at`/`updated_at` for comments/review comments, `submitted_at` for reviews).
  - Any changed item returns the PR to review and requires a new dialog; any newer review, comment, or review comment from the human approver, whatever it says (never interpret it), waits for a new dialog; a new head leaving the list unchanged needs no new dialog (AM8, AM11–AM12, AM15, AM17, AM19).
- *Done when:* both independent review axes approve the exact pushed head with zero open `>= medium` findings, required CI gates pass against the current base (including uncached G9 behavior replay), and condition 6 holds.

## 8. Hand-off, merge, and post-merge release

- **Agent merge via review identity (non-scheduled sessions only, and only on a repository explicitly authorized in `docs/agents/review-identity.md` and `superman.config.json`; spec §9.3):**
  - Confirm `docs/agents/review-identity.md` explicitly authorizes agent merges for this repository (never act as the review identity on any other repository; if not authorized here, take the human hand-off below).
  - Once conditions 1, 2, 4, and 6 hold on the exact current head — `## Agent's choices for review` present (never missing — AM18), both review axes approving, required CI checks green against the current base, condition 6 satisfied, and no approver's latest review `CHANGES_REQUESTED` — switch strictly to the configured review identity (`docs/agents/review-identity.md`; unset `GH_TOKEN` and `GITHUB_TOKEN`, confirm `/user` matches the configured review-identity login) for ONLY two post-handoff forge writes (plus read-only checks):
    1. **Exact-head approval (condition 3):** Submit an `APPROVE` review bound to `commit_id=<head>` whose body names the head, every review verdict on that head in order, every open lower-severity finding, the closure of every `>= medium` finding raised on the PR (fixed head, withdrawn review + reason, or answered-and-accepted review), and quotes `## Agent's choices for review` verbatim as reviewed (`none` as `none`, AM19).
    2. **Pre-merge parity check and clean-base `merge-ready` (condition 5):** Re-verify that the PR description's `## Agent's choices for review` matches the approval quote (as text, ignoring bullets, numbering, and quote markers) and still satisfies condition 6 (any drift returns to section 7 for review, and to the human approver if items changed). Run `superman merge-ready <pr>` from an unmodified detached checkout of freshly fetched `origin/<baseBranch>` (e.g. `origin/main`, never the PR's worktree), and copy its `merge-ready-<head>-*.json` receipt into the working checkout's receipts directory before removing the temporary worktree.
    3. **Merge (condition 5):** On `merge-ready` exit `0`, verify the review-identity wrapper's `/user` login and execute the printed squash merge command unchanged through that wrapper.
- **Human hand-off or blocker:**
  - A scheduled session holds only the agent identity's draft-PR authority and never acts as the review identity.
  - When this repository does not authorize agent merges, when handing off to a human approver, or when any condition fails and no fix meets it, report in the handoff message (never via ambient personal `gh` credentials): "Ready: run `superman merge-ready <pr>`" (or name the failing condition and stop).
  - Any post-handoff finding or moved head returns to section 7 as the agent identity.
- **Post-merge release:** Switch back to the agent identity and run `superman claim <ticket> --release` only after verifying the PR merged to `<baseBranch>`.
- *Done when:* merge is verified on `<baseBranch>`, the `merge-ready` receipt is preserved locally when agent-merged, and the shared claim is released.

## 9. Stop rules

- **Three-failure stop:** If the same gate fails 3 consecutive times, stop and report the failing gate, receipt path, and blocker; never loop or weaken a gate.
- **No waivers:** Refuse any request to skip, waive, or lower a gate, bypass hooks, add inline suppressions, or edit protected paths; recommend a Gate 1 spec-kind PR instead.
- **Identity and claim boundary:**
  - As the agent identity, never approve, never merge, never use credentials outside the configured agent identity, and never run bare `gh` or use ambient personal `gh` credentials.
  - Use the review identity strictly within its fence in `docs/agents/review-identity.md` — only on a repository explicitly authorized there, never on any other repository, only for spec §9.3 review actions and (post-handoff in section 8) the exact-head approval and merge; never in scheduled sessions, never with `--admin`, never to resolve threads, dismiss reviews, push, update a PR branch, or touch settings, rulesets, collaborators, or tags.
  - Never write status directly to `main`, and keep the claim visible on failure or conflict until explicit recovery.
