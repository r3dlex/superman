# 54: Line-level pull-request mutation selection (decision D15)

**What to build:** Change the Stryker pull-request lane's selection from changed-file/changed-hunk to the lines the candidate added or modified against the merge-base (spec §5.4 *PR mutation* profile and the fast-lane amendment header, decision D15 superseding decision 55). Stryker mutates a node only when it lies wholly inside a selected range, so the `--mutate` ranges are the added/modified line ranges per changed file: a node spanning past a changed line is **not** selected, not measured, and not budget-counted in this lane — the corpus lane (60-minute fail-closed, D19) and the broad audit cover spanning nodes and unchanged lines. Every selected changed-file mutant blocks until killed or resolved by a reviewed disposition; every new source file is still measured whole and every new-file mutant blocks. The `--dryRunOnly` pre-count uses the same selection, and the budget stays 40 provisionally (D20). The receipt records the selected population, the per-file changed-line ranges, and the unselected spanning-node count so ticket 53's calibration and Gate 1 review can see what was excluded.

**Blocked by:** none

**Status:** ready-for-agent

**Kind:** behavior

**Protected-path follow-up:** None.

- [ ] Red-first fixture: a changed file whose mutation spans an added line into hunk context is excluded from the measured population and listed in the receipt as an unselected spanning node; a mutant lying wholly inside an added line is selected, measured, and blocks when it survives (test written at the receipt-observing seam before the selection changes).
- [ ] The pull-request lane's `--mutate` ranges equal the added/modified line ranges per changed file against the merge-base, in both the fast lane and `g6-slow` (the slow lane keeps measuring the same scope on the same head, decision 52).
- [ ] New source files stay whole-file in this lane; no new-file mutant enters the line selection; the receipt says so per file.
- [ ] The `--dryRunOnly` mutant count uses the identical selection; the budget comparison, `slow-lane-required` routing and `deferred` semantics are unchanged (decisions 46, 52, 62, 67).
- [ ] The receipt names the selection rule (`changed-line (D15)`) and carries the per-file changed-line ranges plus the unselected spanning-node count; existing receipt-schema tests still pass and the new fields are validated.
- [ ] Existing critical-campaign and baseline fixtures still pass unchanged (their scope is not the PR lane); no protected path is modified, and spec §5.4 citations match the implemented behavior.
- [ ] A recorded fixture pins the spanning-node exclusion against a real Stryker 10.1.1 run, proving the range semantics VERIFY claim (node wholly inside range ⇒ selected; node spanning ⇒ unselected).

## Comments
