# 07: `superman merge-ready` and `superman audit`

**Milestone:** M8

**What to build:** Re-derive this ticket's part of spec §9.2's build order from the evidence today's CI publishes (decision 59; ticket 38 builds the rest): exact-head approval, expected agent author/repo/branch, PR kind, required workflow/job/App integration evidence (bound to each job's run window via uploaded CI receipts), fresh current base, mergeability, head-pinned squash command (noting public strict protection vs private lx best-effort limits), and `audit` (mapping squash commits to reviewed head/tested merge evidence, flagging non-approver merges/direct pushes, and supplying ticket 23's incident inputs). Optional drift checks stay optional. This runs the PR-owned checker; it is not an independent evaluator (ADR 0001).

**Blocked by:** 03

**Status:** ready-for-agent

**Kind:** behavior

**Protected-path follow-up:** `spec/superman-v0-merge-ready-config` adds (or extends if `spec/superman-v0-dogfood-init` merged first) a reviewed `superman.config.json` whose `forge.requiredChecks` name today's required checks (the three `bootstrap` legs and `g6-slow`), so merge-ready can judge this repository's own PRs (gate1-preparation decision 59).

- [ ] Fixture tests with a fake `gh` cover each of this ticket's checks in §9.2's build order failing alone.
- [ ] A push after approval (head SHA differs from the review's `commit_id`) fails.
- [ ] An empty set of check runs fails.
- [ ] Fixtures reject stale base, unrelated merge SHA, wrong workflow/App producer, missing required job and mismatched run/artifact attempt, while a non-required drift failure does not become a blocker.
- [ ] Fixtures bind each required job's receipt by job window (§9.2 condition 4): a CI re-run passes when carried-over jobs keep their prior uploads and re-run jobs upload inside their own run window (matching distinct artifacts across overlapping jobs), while an upload outside a judged job's run window fails.
- [ ] Skipped, neutral or cancelled required work fails, even when another success would hide it. A CI receipt with incomplete gate outcomes fails, and a local receipt never stands in for the CI artifact.
- [ ] The printed command pins H only; public strict-up-to-date settings and private best-effort limits are represented accurately in evidence.
- [ ] Until ticket 38 lands, the receipt and output list merge-ready's scope per §9.2's build order (naming the checks it ran and naming ticket 38 for the rest, with no status for those), and print the merge command when every check in scope holds.
- [ ] `audit` flags a fixture merge done by the App after approval and a direct push to `main`.
- [ ] The first real ticket PR after this one and `spec/superman-v0-merge-ready-config` is merged through `merge-ready`.
- [ ] **(2026-11-08)** This PR replaces every today-step that `superman merge-ready` takes over in [WORKFLOW.md](../../../WORKFLOW.md#the-three-flows)'s three flows. Once every step of a flow runs through superman, that flow's superman diagram becomes the flow and today's is deleted.

**Carried from ticket 02 (2026-11-30).** The merge-ready half of former bullet 11: incomplete gate outcomes block; local evidence is supporting, not remote admission proof. The execution-identity admission half of former bullets 9–10 moved on to ticket 38 (2026-12-04).

**Slice note (2026-12-04).** This ticket remains one PR. The checks §9.2's build order gives ticket 38 moved there, with the 2026-11-28 M07 merge consequences, because they read evidence tickets 05 and 06 produce (gate1-preparation decision 59).

Start with a passing head approval paired with a stale or unrelated tested merge; admission must fail.
