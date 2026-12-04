# 07: `superman merge-ready` and `superman audit`

**Milestone:** M8

**What to build:** Re-derive the §9.2 forge checklist from the evidence today's CI publishes: exact-head approval, expected agent author/repo/branch, the PR kind its branch names, mandatory workflow/job/App evidence for the tested H/B/M integration (bound through the uploaded CI receipts and checked against the forge), fresh current base and mergeability. Optional drift checks stay optional. Print the head-matched squash command but do not claim that flag pins the base; public strict host protection is separate, private lx best-effort limitations remain explicit. Audit maps final squash commits to reviewed head/tested merge evidence rather than equating their SHAs, flags non-approver merges/direct pushes, and supplies ticket 23's incident inputs. This runs the PR-owned checker; it is not an independent evaluator (ADR 0001). Condition 5's path-policy recomputation, the execution and runtime identities and the mutation-audit consequences are ticket 38's (2026-12-04, decision 59).

**Blocked by:** 03

**Status:** ready-for-agent

**Kind:** behavior

**Protected-path follow-up:** None.

- [ ] Fixture tests with a fake `gh` cover each §9.2 condition this ticket arms failing alone: conditions 1–4 and 6, condition 5's kind check and `audit`'s condition 7.
- [ ] A push after approval (head SHA differs from the review's `commit_id`) fails.
- [ ] An empty set of check runs fails.
- [ ] Fixtures reject stale base, unrelated merge SHA, wrong workflow/App producer, missing required job and mismatched run/artifact attempt, while a non-required drift failure does not become a blocker.
- [ ] Skipped, neutral or cancelled required work fails, even when another success would hide it. A CI receipt with incomplete gate outcomes fails, and a local receipt never stands in for the CI artifact.
- [ ] The printed command pins H only; public strict-up-to-date settings and private best-effort limits are represented accurately in evidence.
- [ ] Until ticket 38 lands, the receipt reports condition 5's path recomputation and the identity, runtime and mutation-audit checks as `unarmed` with the reason `ticket 38`, never `pass`, and the output names them beside the printed command.
- [ ] `audit` flags a fixture merge done by the App after approval and a direct push to `main`.
- [ ] The first real ticket PR after this one is merged through `merge-ready`.
- [ ] **(2026-11-08)** This PR replaces every today-step that `superman merge-ready` takes over in [WORKFLOW.md](../../../WORKFLOW.md#the-three-flows)'s three flows. Once every step of a flow runs through superman, that flow's superman diagram becomes the flow and today's is deleted.

**Carried from ticket 02 (2026-11-30).** The merge-ready half of former bullet 11: incomplete gate outcomes block; local evidence is supporting, not remote admission proof. The execution-identity admission half of former bullets 9–10 moved on to ticket 38 (2026-12-04).

**Moved to ticket 38 (2026-12-04, decision 59).** Condition 5's path recomputation, §5.4's mutation-audit consumption with M07's merge consequences, the §5.5/§8 profile and identity checks, and the §5.10 runtime evidence. They read evidence tickets 05 and 06 produce.

Start with a passing head approval paired with a stale or unrelated tested merge; admission must fail.
