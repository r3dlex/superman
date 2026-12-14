---
Status: accepted
---

# An approver approves the exact head SHA; the authoring identity never approves or merges

Across 269 merged PRs in André's repos there were 0 real approvals: the author, approver and merger were the same account, so the human gate existed only on paper. Every merge to `main` requires an APPROVED review by an approver (`identity.approvers`, today `br4vesirrobin` and the review identity `glenn-the-frog`) on the exact PR head, a separate agent author, and an approver merge actor. As agreed on 2026-10-30, CI tests the integration result: receipts bind the reviewed head, tested base and tested merge commit rather than claiming they are one SHA. The forge admission checklist lives in spec §9.2.

Public Superman uses strict up-to-date protection, because `gh pr merge --match-head-commit` guards only the head, not a race with base advancement. A rebase changes the head and requires fresh approval and checks. Private legiox-workspace retains the accepted best-effort `merge-ready` plus audit posture without paid host protection.

The agent identity has two supported modes, selected by `identity.agent.mode` with no code change:

- `app` (v0 default): a GitHub App installation token, branches pushed to the upstream repo (see ADR 0005).
- `machine-user`: a separate account with Read access that opens PRs from its own fork, so it cannot merge at all.

**2026-12-14 (agent merge):** Two operator decisions change who takes the approver's acts. Since 2026-12-09 the agents hold the review identity `glenn-the-frog`, an approver, for the review loop (spec §9.3). On 2026-12-14 André decided that an agent may also merge as that identity. The rule covers every PR the agent identity authored. It applies once a code review that the authoring context did not run has passed on the exact head, the review identity's `APPROVED` review is on that head, every required check is successful and `superman merge-ready` passes, and the merge is the command `merge-ready` prints (spec §9.3, [decisions](../../.scratch/superman-v0/agent-merge-decisions.md)). Every merge still needs what this ADR required from the start: an approver's `APPROVED` review on the exact head, an author that is not an approver, and an approver as merge actor. It no longer needs a human to take either act. The failure this ADR answers was one account that authored, approved and merged. The separation is now between the authoring identity and context and the reviewing identity and context. Until this amendment the title read "A human approves the exact head SHA; agents author, never approve or merge".

## Considered Options

- Same account authors and approves (status quo): rejected, it produced 0/269 real approvals.
- Agent-self approval mode, or standing "override and do not stop" waivers: rejected, see ADR 0004.
- Auto-merge by superman after the re-check (`superman merge`): out of v0, because it needs a write token in agent hands. Since 2026-12-09 the agents hold the review identity's token, and since 2026-12-14 they may run the printed command with it; `superman merge` itself stays unbuilt.
- 2026-12-14, the agent keeps handing André the merge command: offered, and not chosen.
- 2026-12-14, an agent merges as `br4vesirrobin`: not chosen; the record would not tell André's merges from an agent's.
- 2026-12-14, a separate merger account, so that approver and merge actor differ: not chosen; agent merges would have waited for the account.
- 2026-12-14, André keeps the merge of every PR that changes the approval and merge rules: offered as the recommendation, and not chosen. He chose every PR the agent identity authored.
- A checker pinned independently of the candidate PR: declined on 2026-10-30. v0 runs the PR-owned checker; tests and André's review are the trust boundary for changes to that checker. Protected configuration does not make its implementation incapable of certifying itself.

## Consequences

- André does one review and one merge per PR. That cost is the point, and `audit` measures it (spec §13).
- `doctor` is agent preflight, not a prohibition on the approver running read-only `merge-ready`. Before that command exists, bootstrap merges use the reviewed forge-check procedure from spec §17.
- On protected public Superman the App could press merge after approval; audit detects that accepted v0 limitation. Without host protection a contents-write App need not even wait for approval and can also push directly, whereas Read/fork machine-user mode removes that capability. Private lx's adoption must document its actual identity permissions, not inherit an inaccurate Read-only claim for an App.
- If agents share André's OS session they can reach his credentials. v0 accepts this residual risk with a separate `GH_CONFIG_DIR`/`GH_TOKEN` and `doctor` checks. The confirmed quality amendment (Q32/Q35, ADR 0017) retains this boundary; VM/identity hardening or independent admission needs a separate decision, not a promised delivery or v0 prerequisite.
- **2026-12-14:** A PR can reach `main` with no human act. That holds for every PR the agent identity authors, including one that changes this ADR, the identities or the PR-owned checker. What stands between an authoring agent and `main` is the code review in a separate context, the required checks, `merge-ready` and the forge's rule that someone other than the last pusher approves.
- **2026-12-14:** The same account approves and merges, as it did while André took both acts. The author stays another identity, and `audit` still flags a merge by the agent identity.
- **2026-12-14:** André's review stays effective whenever he gives it. His `CHANGES_REQUESTED` blocks `merge-ready` like any approver's, and he may approve and merge any PR himself. The cost the first consequence names is now his choice per PR.

Sources for the SHA distinction: [PR events](https://docs.github.com/en/actions/reference/workflows-and-actions/events-that-trigger-workflows#pull_request), [head matching](https://cli.github.com/manual/gh_pr_merge), and [strict required checks](https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/managing-protected-branches/about-protected-branches#require-status-checks-before-merging).
