# Agent merge: decisions record

**Date:** 2026-12-14. **Status:** decisions AM1 to AM4, not implementation. The spec-kind PR on `spec/superman-v0-agent-merge` records them and is André's to merge by hand (AM1); the rule takes effect when that PR is on `main`.

This file records what André decided on 2026-12-14 about who presses merge and about the review identity's role, in his words, with the facts that were put to him. The rule is in [spec §9.3](spec.md), the rationale in [ADR 0001](../../docs/adr/0001-human-approval-on-head-sha.md), the operating steps in [`docs/agents/review-identity.md`](../../docs/agents/review-identity.md).

## The request

On 2026-12-13 an agent session brought a PR to an approved, green head and handed André the merge command, as ADR 0001 then required. On 2026-12-14 he wrote to that session, verbatim:

> Ensuring that the code review process is taking place and that the PR is approved and a full green, you should be able to merge the PRs as you go (by using the profiles from Glenn, Grace, Robin, or the Super App or Superman App from GitHub to properly be able to merge it with a second reviewer)

## Facts put to him

- Three texts on `main` said that an agent never merges: ADR 0001's title ("agents author, never approve or merge"), spec §9.3 ("A merge still runs through the `merge-ready` command, pressed by hand") and `docs/agents/review-identity.md` ("It never pushes branches, opens PRs […], or merges"). ADR 0004 lets a rule change only through a spec-kind PR.
- `identity.approvers` holds `br4vesirrobin` and `glenn-the-frog`. No account named Grace is a collaborator on `r3dlex/superman` or configured on the machine.
- `audit` flags a merge by the agent identity even after approval, and accepts an approver as merge actor (spec §9.2 condition 7).

ADR 0004's clause reads in full: "A gate, rule, protected policy input or ticket `Kind:` changes only in a spec-kind (Gate 1) PR that André reviews." It was not put to André verbatim; the fact above leaves out "that André reviews".

Further texts on `main` said the same and were not named to him: `README.md` ("The workflow forbids agent approval and merging"); `WORKFLOW.md` ("the merge itself stays the command André (or a delegated operator) runs by hand", the three flows' steps in which "**André** approves the exact head, runs `superman merge-ready <pr>` and merges", and "The human merges."); `GLOSSARY.md`'s Gate 1 ("André's review and merge of a spec-kind PR") and Gate 2 ("André's review, approval on the exact head, and merge of a ticket PR after its applicable admission evidence passes"); spec §2 goal 1 ("André merges"), §5.4 ("**Every PR kind** needs André's approval."), §6.1's `ship` outline ("Never approve, never merge, never waive." and "André merges"), §7's diagram ("André reviews, approves, merges"), §9.3's App trade-off ("`merge-ready` prints the merge command for André") and §13's first kill criterion ("André merges without a passing `merge-ready`"); ADR 0005 ("`merge-ready` prints the merge command for André"); and the overlay skills `skills/ship/SKILL.md` and `skills/adr-rule/SKILL.md` ("Never approve, never merge").

## Decisions

Each question was a dialog with the options listed below it. The answer column holds the label André selected, verbatim.

| # | Question | André's answer | Effect |
|---|---|---|---|
| AM1 | "How do you want the merge authority changed?" | "Record it first (Recommended)" | This spec-kind PR records the rule. André merges it by hand. Until it is on `main`, agents keep handing him the merge command. |
| AM2 | "Which identity presses merge when I do it?" | "glenn-the-frog (Recommended)" | The review identity is the merge actor. The same account approves and merges; the author stays the agent identity. |
| AM3 | "Which PRs may I merge as glenn-the-frog under the new rule?" | "Every PR the App authored" | No exception by kind or by path. A PR that changes who may approve or merge is covered. |
| AM4 | "Spec §9.3 says the review identity glenn-the-frog is a `write` collaborator, but GitHub reports `admin` for it. An admin can change the `main` ruleset. PR #115 lets agents merge as glenn-the-frog. What should hold?" | "Record admin in the spec" | Spec §9.3 and `docs/agents/review-identity.md` say `admin` and name what the role allows. The role stays as it is. |

**AM1, the options as shown.**

- "Record it first (Recommended)": "I open a spec-kind PR that records your decision in ADR 0001, spec §9.2 and §9.3, the review-identity page and WORKFLOW.md. You merge that one PR by hand. From then on I merge each PR as glenn-the-frog once an independent review approved its exact head and its required checks are green."
- "Merge now on my word": "I merge reviewed, approved and green PRs as glenn-the-frog from now on, starting with #75, and record the decision in a spec-kind PR afterwards. Until that PR merges, the repository's own rules say the opposite."
- "Keep handing me the command": "Nothing changes. I bring each PR to approved and green and hand you the head-pinned merge command."

**AM2, the options as shown.**

- "glenn-the-frog (Recommended)": "It is already an approver in `identity.approvers`, so `audit` accepts it as merge actor, and its credentials are held apart from yours. The same account then approves and merges; the author stays the App."
- "br4vesirrobin (Robin)": "Your personal account, through the ambient `gh` on this machine. Every agent merge then shows as yours, and nothing in the record tells your own merges from mine."
- "A new account": "You create a separate merger account (for example Grace) and I set it up like glenn-the-frog. Approver and merger stay two identities; merging by an agent waits until the account exists."

**AM3, the question in full and the options as shown.** "Which PRs may I merge as glenn-the-frog under the new rule? Every such merge would need: the PR authored by the App, an independent review that approved its exact head, green required checks, `superman merge-ready` passing, and the head-pinned squash command it prints."

- "All but the merge rules (Recommended)": "Ticket PRs and spec-kind PRs alike. A PR that changes who may approve or merge (ADR 0001, ADR 0004, spec §9, the `identity` config, the review-identity page) stays yours to merge, so an agent cannot widen its own authority."
- "Every PR the App authored": "No exception. A PR that changes the approval and merge rules could then merge with no human involved."
- "Ticket PRs only": "Spec-kind PRs (Gate 1: specs, policy, protected paths) stay yours to merge, so #75 and the v0 amendment would still wait for you."

**AM4, the options as shown.** It was asked in a later dialog on 2026-12-14, once the state of `main` was known; that dialog's other two questions concern other work and are not recorded here.

- "Lower it to write (Recommended)": "You change the role in the repository's settings; I do not change collaborator roles. `write` is enough to approve and to merge under the ruleset, and it matches the spec."
- "Record admin in the spec": "PR #115 changes §9.3 to say `admin` and names the consequence: whoever holds the token could change the ruleset."
- "Leave it open": "PR #115 keeps listing it as an open point and nothing changes."

**What the AM4 question did not name.** The question named the `main` ruleset and not the tag ruleset. The fact check that followed found that the tag ruleset (`tag-protection`, `repos/r3dlex/superman/rulesets/26121851`) covers every tag, blocks creating, updating and deleting them, and lists the admin role (`RepositoryRole` 5) as an `always` bypass actor. So the review identity can create, move or delete tags, including the `v*` tags that ADR 0006 reserves to André. The `main` ruleset (`main-protection`, 26119791) lists no bypass actor. Both were read on 2026-12-14, with `repos/r3dlex/superman/collaborators/glenn-the-frog/permission` reporting `admin`.

**A stale reference in the questions.** Two option texts name PR #75 as a PR still to merge. It had merged on 2026-12-13; the session that asked had not yet read that. No answer depends on it.

## What the agent wrote and André did not

- **The wording of the conditions in spec §9.3.** AM3's question names them in one sentence. The spec spells out the review as Pocock's `code-review` skill run on the pushed head before the approval, each axis in a context that did not author the change, with fixes pushed as the agent identity and the review run again on the new head, and binds the approval to the reviewed head.
- **What ends the code review.** AM3's question says "an independent review that approved its exact head" and does not say which findings stop an approval. Condition 2 says it: each axis gives a verdict on the head, approve or request changes, and approves only when it holds no finding of medium severity or above; a finding it rates lower stays listed. Pocock's `code-review` gives neither a severity nor a verdict: the scale (critical, high, medium, low) and the verdict per axis are this repository's addition, which each axis's brief asks for. A finding of medium severity or above is closed by a fix on a new head, or withdrawn by the axis that raised it or by a fresh review of the same axis on the same head; the authoring context never withdraws one. The approval is submitted only when every axis approves that head, and its body names the head, each axis's verdict, every finding left open and every withdrawn finding with its reason.
- **A context that did not author the change.** André's message asks for "a second reviewer", and the options shown to him for "an independent review". Spec §9.3's reading rule defines the term that condition 2 and ADR 0001 use: a model conversation that starts without the authoring conversation, a fresh subagent or a fresh session, and that is given the diff, the decisions and standards it is judged by and the earlier findings, not the author's argument for the change. A fork of the authoring session is the authoring context.
- **Where `merge-ready` runs.** AM3's question names "`superman merge-ready` passing". Condition 5 adds that it runs from an unmodified checkout of the current `main`, never from the PR's worktree: `merge-ready` reads its checker and `superman.config.json` from the working directory, so in the PR's worktree the PR's own code and config would judge the PR.
- **The `merge-ready` receipt.** `merge-ready` writes its receipt into the git directory of the `main` worktree it runs from, and removing that worktree deletes the receipt. The review-identity page copies it into the receipts directory of the checkout the agent works from before the worktree is removed; the receipt then survives there only, as a local file.
- **André's objection still blocks.** No answer says so. It follows from spec §9.2 condition 3, which `merge-ready` already checks for every approver, and AM3's conditions keep `merge-ready`.
- **The review identity's fence.** No answer sets it. As the review identity an agent reads, takes the review actions §9.3 listed on 2026-12-09 (approve, request changes, comment and re-request review), and, since the 2026-12-14 amendment, merges with the printed command. Every other act on the forge is the agent identity's or André's. As the review identity it never resolves another reviewer's thread, never updates a PR's branch, never merges with `--admin`, and never changes settings, rulesets, collaborators or tags. No agent, under either identity, dismisses a review, so André's `CHANGES_REQUESTED` stands until André changes it. With AM4 this fence is the only thing that holds back what the `admin` role allows.
- **A wider kill criterion.** Spec §13's first kill criterion counted only merges without a passing `merge-ready`. It now also counts an agent's merge outside §9.3's agent-merge conditions. Its diagnosis, that the process is too heavy, stays for André's merges. The first agent merge outside the conditions stops agent merges until André decides, and merges return to André; the count the criterion already had stays as it is. `audit` finds a merge actor that is not an approver and a missing exact-head approval; a skipped code review shows in the PR's record only when the approval body omits the review results; a skipped `merge-ready` leaves no trace on the forge.
- **`ship` and the session that merges.** André's message addresses the session that authored the PR ("you should be able to merge the PRs as you go"). Spec §9.3 says that in a `ship` run the code review of condition 2 sits in step 8, the review loop, before the hand-off, and that a PR prepared without `ship` gets the same review in the same order; that after the hand-off the session takes, besides reading, only two forge writes as the review identity, the approval and the merge; and that a finding raised after the hand-off, or a head that moved, returns the PR to that loop. It defines a session as the conversation that the user or a schedule started, and reads every "never approve, never merge", and `ship`'s credential rule ("never use credentials outside the configured agent identity"), as binding the acts taken as the agent identity.
- **Scheduled sessions.** No answer covers them. Spec §9.3 says that a scheduled session holds the agent identity and its draft-PR authority only and never acts as the review identity; its PR is merged by a session that meets the agent-merge conditions, or by André. The `wiki-lint` contract (spec §6.5) keeps its own words.
- **Reviews the spec names for André.** AM3's chosen option reads: "No exception. A PR that changes the approval and merge rules could then merge with no human involved." The agent reads it as not repealing the reviews the spec names for André (spec §5.4's accepted clauses of ADRs 0015 to 0017, the later promotion of the advisory calibration, updates to the fresh critical acceptance cases and first-measurement treatment; §17's review of the campaign's raw outcomes). Spec §9.3 says so: an agent merges a PR that carries such a review only after André has recorded it on that PR.
- **The repository.** AM3's answer is "Every PR the App authored". The spec and ADR 0001 say "on `r3dlex/superman`": the review identity is a collaborator there, and `identity.approvers` is that repository's configuration.
- **Sentences about approval and merge that the decisions left unchanged.** ADR 0001 named `br4vesirrobin` as the only approver, and spec §13 measured "André's approval". AM3 covers spec-kind, knowledge and wiki PRs, so the sentences that named André or a human as the one who reviews, approves or merges a PR kind now say "an approver", with a dated marker: in ADR 0004, ADR 0012, ADR 0016, `GLOSSARY.md`, `WORKFLOW.md`, `README.md`, ticket 32 and the spec. Where a sentence concerns the approval, its marker also names 2026-12-09, the day the review identity's approval began to count.
- **A stale clause removed.** `WORKFLOW.md` said that André checks part of spec §9.2 by hand "until ticket 38 lands". Ticket 38 is `resolved` on `main`, and `merge-ready` reports that it checked conditions 1 to 6, the execution and runtime identities, the quality accounting and the mutation-audit consequences. `WORKFLOW.md` no longer carries the clause, and spec §9.2's build order notes that ticket 38 is resolved.

## Follow-up

- **`chore/skills-ship-handoff`.** A PR that rewrites the hand-off lines of `skills/ship/SKILL.md` (lines 62 to 63 and 71) so that they match spec §9.3. It also checks lines 9 and 52 of `skills/adr-rule/SKILL.md` ("Never approve, never merge"). `skills/**` is not a spec-kind path (spec §5.4), so this PR cannot change them. Until that PR merges, the overlay's hand-off text is read with spec §9.3, and the `adr-rule` lines are read by spec §9.3's reading rule: they bind the acts taken as the agent identity. `test/overlay-skills.test.ts` pins `ship`'s text: it requires "never approve, merge" or "never approve … never merge" (line 483) and forbids `gh pr merge` in `ship` (line 490). A `chore/skills-*` PR may not touch `test/**` (spec §5.4), so a rewrite those assertions refuse needs a ticket PR (`ticket/*`, Gate 2) that may edit the test.
- **`package.json`.** Its description (line 6) still promises "a human approval on the head SHA". It is not among the files this PR changes; a later PR gives it the approver wording.

## Open

- **What does spec §13 measure once approvals come from two approvers?** Should its rubber-stamping trigger and review-effort metric count André's approvals apart from the review identity's? And since `merge-ready` receipts are local, is an agent's merge counted from the forge by its merge actor, `glenn-the-frog`? No decision asks for either; the question is André's.
- **A skipped `merge-ready` leaves no trace on the forge.** Its receipt survives only as a local file, in the receipts directory of the checkout the agent works from, where the review-identity page copies it; and the approval comes before it. Should an agent's merge put `merge-ready`'s output on the PR, so that a merge without it can be found afterwards? No decision asks for it; the question is André's.
