---
Status: accepted
---

# An approver approves the exact head SHA; the agent identity never approves or merges

**2026-12-14 (agent merge):** retitled; the earlier title was "A human approves the exact head SHA; agents author, never approve or merge".

Across 269 merged PRs in André's repos there were 0 real approvals: the author, approver and merger were the same account, so the human gate existed only on paper. Every merge to `main` requires an APPROVED review by an approver (`identity.approvers`, today `br4vesirrobin` and, since 2026-12-09, the review identity `glenn-the-frog`) on the exact PR head, a separate agent author, and an approver merge actor. As agreed on 2026-10-30, CI tests the integration result: receipts bind the reviewed head, tested base and tested merge commit rather than claiming they are one SHA. The forge admission checklist lives in spec §9.2.

Public Superman uses strict up-to-date protection, because `gh pr merge --match-head-commit` guards only the head, not a race with base advancement. A rebase changes the head and requires fresh approval and checks. Private legiox-workspace retains the accepted best-effort `merge-ready` plus audit posture without paid host protection.

The agent identity has two supported modes, selected by `identity.agent.mode` with no code change:

- `app` (v0 default): a GitHub App installation token, branches pushed to the upstream repo (see ADR 0005).
- `machine-user`: a separate account with Read access that opens PRs from its own fork, so it cannot merge at all.

**2026-12-14 (agent merge):** Two operator decisions change who takes the approver's acts. Since 2026-12-09 the agents hold the review identity `glenn-the-frog`, an approver, for review actions (spec §9.3). On 2026-12-14 André decided that an agent may also merge as that identity. The rule covers every PR the agent identity authored on `r3dlex/superman`. It applies only when spec §9.3's agent-merge conditions hold, including the code review that their condition 2 defines ([decisions](../../.scratch/superman-v0/agent-merge-decisions.md)). Every merge still needs what this ADR required from the start: an approver's `APPROVED` review on the exact head, an author that is not an approver, and an approver as merge actor. It no longer needs a human to take either act. The failure this ADR answers was one account that authored, approved and merged. The separation is now between the authoring identity and the review identity, and between the authoring context and contexts that did not author the change, as spec §9.3's reading rule defines them.

## Considered Options

- Same account authors and approves (status quo): rejected, it produced 0/269 real approvals.
- Agent-self approval mode, or standing "override and do not stop" waivers: rejected, see ADR 0004.
- Auto-merge by superman after the re-check (`superman merge`): out of v0, because it needs a write token in agent hands. Since 2026-12-09 the agents hold the review identity's token, and under the 2026-12-14 amendment they may run the printed command with it; `superman merge` itself stays unbuilt.
- 2026-12-14, the agent keeps handing André the merge command: offered, and not chosen; André had written "you should be able to merge the PRs as you go".
- 2026-12-14, agents merge at once on André's word and record the decision afterwards: offered, and not chosen; until that record merged, the repository's own rules would have said the opposite.
- 2026-12-14, an agent merges as `br4vesirrobin`: not chosen; the record would not tell André's merges from an agent's.
- 2026-12-14, a separate merger account, so that approver and merge actor differ: not chosen; agent merges would have waited for the account.
- 2026-12-14, André keeps the merge of every PR that changes who may approve or merge: offered as the recommendation, and not chosen. He chose every PR the agent identity authored.
- 2026-12-14, agents merge ticket PRs only, and spec-kind PRs stay André's to merge: offered, and not chosen.
- 2026-12-14, the review identity's role is lowered to `write`: offered as the recommendation, and not chosen; André chose to record `admin` (decision AM4).
- 2026-12-14, the review identity's role stays an open point: offered, and not chosen.
- 2026-12-22, a standing acceptance of the agent's own choices for a named group of PRs: chosen by André (decision AM22) over a dialog for every list and over an end of agent merges. Like the standing waivers above, it is given before the change exists. Unlike them, it waives no gate, check, review or approval, names its group and its end, and covers no PR that changes the rules for approving or merging. It covers a PR that weakens a gate, which André chose over the recommended option (AM24; spec §9.3, condition 6).
- A checker pinned independently of the candidate PR: declined on 2026-10-30. v0 runs the PR-owned checker; tests and André's review are the trust boundary for changes to that checker (2026-12-14: tests and the code review of spec §9.3 condition 2, with André's review when he gives it). Protected configuration does not make its implementation incapable of certifying itself.

## Consequences

- André does one review and one merge per PR. That cost was the point until the 2026-12-14 amendment, and `audit` measures it (spec §13). Under the 2026-12-14 amendment an approver takes both acts: André, or an agent as the review identity under spec §9.3.
- `doctor` is agent preflight, not a prohibition on the approver running read-only `merge-ready`. Before that command exists, bootstrap merges use the reviewed forge-check procedure from spec §17.
- On protected public Superman the App could press merge after approval; audit detects that accepted v0 limitation. Without host protection a contents-write App need not even wait for approval and can also push directly, whereas Read/fork machine-user mode removes that capability. Private lx's adoption must document its actual identity permissions, not inherit an inaccurate Read-only claim for an App.
- If agents share André's OS session they can reach his credentials. v0 accepts this residual risk with a separate `GH_CONFIG_DIR`/`GH_TOKEN` and `doctor` checks. The confirmed quality amendment (Q32/Q35, ADR 0017) retains this boundary; VM/identity hardening or independent admission needs a separate decision, not a promised delivery or v0 prerequisite.
- **2026-12-14:** A PR can reach `main` with no human act. That holds for every PR the agent identity authors, including one that changes this ADR, the identities or the PR-owned checker. What stands between an authoring agent and `main` is spec §9.3's agent-merge conditions and the forge's rule that someone other than the last pusher approves. The review identity holds the `admin` role (decision AM4), so the token the agents hold can also change the repository's settings, rulesets and collaborators and create, move or delete tags, the `v*` tags ADR 0006 historically reserved to André included, and only the fence in spec §9.3 holds that back. **Later packaging amendment (December 2026; ADRs 0024–0027):** the review identity's admin role remains a technical capability, and the fence in spec §9.3 forbids it from using that power; the packaging amendment supersedes André-only tag authority; except for the one-time human-authorized first-publication path defined in `spec/superman-v0-release`, the reviewed release workflow alone is authorized to create release tags for merged non-`none` PRs under spec §12.2, and no agent identity is authorized to create, update or delete tags or publish (spec §9.3, §12.2). The review identity is also an owner of the `r3dlex` organization, which makes it `admin` on every repository of the organization; spec §9.3 gives it acts on `r3dlex/superman` only, and the fence's "every other act on the forge" covers every other repository.
- **2026-12-14:** The same account approves and merges, as it did while André took both acts. The author stays another identity, and `audit` still flags a merge by the agent identity.
- **2026-12-14:** André's review stays effective whenever he gives it. His `CHANGES_REQUESTED` blocks `merge-ready` like any approver's, and he may approve and merge any PR himself. An agent may take both acts without asking André, except for the acts the spec or `WORKFLOW.md` gives him by name (spec §9.3, condition 6), and merges only when spec §9.3's agent-merge conditions hold.
- **2026-12-14:** No tool checks spec §9.3's conditions 2 and 6 or the review identity's fence; none of them is enforceable (ADR 0002), and `audit` sees a breach of none. A merge that skipped the code review shows in the PR's record only when the approval body omits the review results; a skipped `merge-ready` leaves no trace on the forge.
- **2026-12-22:** In a PR that a standing acceptance covers, no human sees the agent's own choices before the merge, weakened gates included. André learns of them from the record's notification and from the agent's message after the merge, when other work may already build on them; spec §9.3, *Residual risk*, names what this gives up.

Sources for the SHA distinction: [PR events](https://docs.github.com/en/actions/reference/workflows-and-actions/events-that-trigger-workflows#pull_request), [head matching](https://cli.github.com/manual/gh_pr_merge), and [strict required checks](https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/managing-protected-branches/about-protected-branches#require-status-checks-before-merging).
