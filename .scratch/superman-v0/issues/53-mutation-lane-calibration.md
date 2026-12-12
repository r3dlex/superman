# 53: Mutation-lane calibration evidence (decision D20)

**What to build:** After ticket 54 lands, run line-level-selection `--dryRunOnly` counts and measurements on a sample of recent merged PR heads, and record the calibration evidence: per-PR selected mutant counts under the D15 selection, per-mutant cost at the current and proposed concurrency settings (ticket 56's proposals), fast-lane durations against the 15 s p95 / 30 s provisional numbers, and slow-lane durations against the ≤30 min p95 target. Produce the evidence record under `.scratch/superman-v0/` with receipts in `.superman-ci/`, and propose the final values: `quality.mutation.budget`, the binding fast hard deadline (confirming or refining 30 s), and the binding slow-lane deadline (confirming or refining 50 min). The final numbers are policy (protected inputs and spec numbers), so they land through the follow-up spec-kind PR `spec/superman-v0-mutation-fast-lane-calibration`, not this ticket. VERIFY facts along the way: the spanning-node exclusion's real-Stryker behavior (ticket 54's fixture), per-mutant cost scaling at 4/8/16 workers, and which recent PR heads best represent the repo's mutation-bearing PR shape.

**Blocked by:** 54

**Status:** blocked

**Kind:** knowledge

**Protected-path follow-up:** None.

- [ ] A committed evidence record lists each sampled PR head, its selection count under D15, the measured duration per lane, the runner shape, and the sample size — with the §13 caveat that an unmeasured statistic is uncalibrated, not a guarantee.
- [ ] Proposed final values are written as recommendations with the measurements that support them, and each is marked policy (spec-kind change required).
- [ ] The record's receipts carry the same H/B/M identities and fresh-run rules as any accepted measurement; reused or stale numbers are labeled as such, never presented as fresh evidence.
- [ ] The follow-up PR name, `spec/superman-v0-mutation-fast-lane-calibration`, is stated in the record with the exact list of constants and config fields it will change.

## Comments
