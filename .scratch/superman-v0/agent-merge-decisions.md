# Agent merge: decisions record

**Status:** proposed at Gate 1 on `spec/superman-v0-agent-merge`. André merges this PR himself (AM1). The rule it records takes effect when the PR is on `main`.

This file records what André decided on 2026-12-14 about who presses merge, in his words, with the facts that were put to him. The rule is in [spec §9.3](spec.md), the rationale in [ADR 0001](../../docs/adr/0001-human-approval-on-head-sha.md), the operating steps in [`docs/agents/review-identity.md`](../../docs/agents/review-identity.md).

## The request

On 2026-12-13 an agent session brought a PR to an approved, green head and handed André the merge command, as ADR 0001 then required. On 2026-12-14 he wrote to that session, verbatim:

> Ensuring that the code review process is taking place and that the PR is approved and a full green, you should be able to merge the PRs as you go (by using the profiles from Glenn, Grace, Robin, or the Super App or Superman App from GitHub to properly be able to merge it with a second reviewer)

## Facts put to him

- Three texts on `main` said that an agent never merges: ADR 0001's title ("agents author, never approve or merge"), spec §9.3 ("A merge still runs through the `merge-ready` command, pressed by hand") and `docs/agents/review-identity.md` ("It never pushes branches, opens PRs […], or merges"). ADR 0004 lets a rule change only through a spec-kind PR.
- `identity.approvers` holds `br4vesirrobin` and `glenn-the-frog`. No account named Grace is a collaborator on `r3dlex/superman` or configured on the machine.
- `audit` flags a merge by the agent identity even after approval, and accepts an approver as merge actor (spec §9.2 condition 7).

## Decisions

Each question was a dialog with the options listed below it. The answer column holds the label André selected, verbatim.

| # | Question | André's answer | Effect |
|---|---|---|---|
| AM1 | "How do you want the merge authority changed?" | "Record it first (Recommended)" | This spec-kind PR records the rule. André merges it by hand. Until it is on `main`, agents keep handing him the merge command. |
| AM2 | "Which identity presses merge when I do it?" | "glenn-the-frog (Recommended)" | The review identity is the merge actor. The same account approves and merges; the author stays the agent identity. |
| AM3 | "Which PRs may I merge as glenn-the-frog under the new rule?" | "Every PR the App authored" | No exception by kind or by path. A PR that changes the approval and merge rules is covered. |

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

**A stale reference in the questions.** Two option texts name PR #75 as a PR still to merge. It had merged on 2026-12-13; the session that asked had not yet read that. No answer depends on it.

## What the agent wrote and André did not

- **The wording of the five conditions in spec §9.3.** AM3's question names them in one sentence. The spec spells out the review as Matt's `code-review` skill run in contexts that did not author the change, with every finding fixed or answered, and requires the approval's body to name the reviewed head.
- **André's objection still blocks.** No answer says so. It follows from spec §9.2 condition 3, which `merge-ready` already checks for every approver, and AM3's conditions keep `merge-ready`.
- **Sentences about approval that the decision of 2026-12-09 left unchanged.** ADR 0001 named `br4vesirrobin` as the only approver, and spec §13 measured "André's approval". Where a sentence this PR rewrites for the merge also named the approver, it now reads "an approver".
- **A stale clause removed.** `WORKFLOW.md` said that André checks part of spec §9.2 by hand "until ticket 38 lands". Ticket 38 is `resolved` on `main`, and `merge-ready` reports that it checked conditions 1 to 6, the execution and runtime identities, the quality accounting and the mutation-audit consequences. The rewritten sentences no longer carry the clause.

## Open

- **The review identity's role on the forge.** Spec §9.3 says `glenn-the-frog` is a `write` collaborator. On 2026-12-14 the forge reports `admin` for it (`repos/r3dlex/superman/collaborators/glenn-the-frog/permission`). The `main` ruleset lists no bypass actor, so an admin merges under the same rules, but an admin can change a ruleset. This PR leaves §9.3's `write` as it is. The role is André's to set: lower it to `write`, or record `admin` in §9.3.
