---
name: ship
description: Ship one approved or brought ticket as an agent-authored PR through superman gates.
disable-model-invocation: true
---

# Ship

**Precedence:** `superman` CLI output, CI receipts, and repository code override this file; flag any drift immediately. Never approve, never merge, never waive a gate.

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
- Run full local pre-PR gates using today's working bootstrap command from `WORKFLOW.md` (`.superman/deno-bootstrap/raw-gates.ts --stage pre-pr --base origin/<baseBranch>` under pinned Deno, becoming `superman gate pre-pr --base origin/<baseBranch>` once ticket 06 lands; include G12 once M7c activates) and require a green receipt.
- Invoke Pocock's `pr` skill by installed name to compose the structured handoff/PR summary containing `## Summary`, `## Evidence` (including `wiki-ingest: not installed` until activated), `## Merge Danger`, `## Rule conflict` (stating `None` when none), and `Ticket: .scratch/<spec-slug>/issues/<NN>-<ticket-slug>.md`.
- Run `superman pr open <ticket>` to push through the configured agent identity and open (or update / mark ready from draft) this ticket's single PR (`superman pr open` seeds the PR body from the ticket file on create, takes a brought ticket from the PR's head, and never approves, merges, or requests a review). Never run bare `gh` commands with ambient personal credentials; deliver the composed `pr` summary in the handoff report (or update the PR body only through an explicit agent-identity channel configured for the bot, never approver credentials).
- *Done when:* the full pre-PR receipt is green, the PR is open under the configured agent identity via `superman pr open <ticket>`, and the structured `pr` handoff summary is ready.

## 7. Review loop

- Address review comments on the same branch with green-only commits through the hook (`superman gate pre-commit`), re-run full pre-PR gates, and re-run `superman pr open <ticket>` (idempotent: pushes the updated head to the existing open PR under the configured agent identity).
- Leave review-thread resolution to the approver; never resolve the approver's threads.
- *Done when:* every comment is addressed, full pre-PR gates pass, and the updated head is pushed via `superman pr open <ticket>`.

## 8. Hand-off and post-merge release

- When required CI gates pass on the exact head (including uncached G9 behavior replay), report in the handoff message (never via ambient personal `gh` credentials): "Ready: run `superman merge-ready <pr>`". Stop for the approver.
- Only the approver approves the exact head, runs `superman merge-ready <pr>`, and merges.
- Run `superman claim <ticket> --release` only after verifying the PR merged to `<baseBranch>`.
- *Done when:* merge is verified on `<baseBranch>` and the shared claim is released.

## 9. Stop rules

- **Three-failure stop:** If the same gate fails 3 consecutive times, stop and report the failing gate, receipt path, and blocker; never loop or weaken a gate.
- **No waivers:** Refuse any request to skip, waive, or lower a gate, bypass hooks, add inline suppressions, or edit protected paths; recommend a Gate 1 spec-kind PR instead.
- **Identity and claim boundary:** Never approve, merge, or use ambient personal `gh` credentials; never use credentials outside the configured agent identity; never write status directly to `main`; and keep the claim visible on failure or conflict until explicit recovery.
