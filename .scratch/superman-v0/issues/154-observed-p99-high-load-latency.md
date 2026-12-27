# 154: Report P99 and high-load tail latency

**What to build:** Add high-load-aware P99 evidence without changing the existing p95 values, costs, review triggers or gate targets. `MutationCostRecordInput` gains optional `normalizedLoad` and `timedOut` fields with backward-compatible defaults for existing fixtures. `normalizedLoad` is the one-minute load average divided by logical CPU count at attempt start; missing OS load data is nonfatal. Existing `wallMs` remains the actual elapsed value, `max(wall, phaseSum)`, and is not capped. `summarizeMutationRoi` adds nearest-rank `p99Ms` to the existing latency summaries and reports `highLoadP99Ms` for samples with `normalizedLoad >= 1`, plus timeout and missing-load counts, subset sample sizes and calibration.

**Blocked by:** None

**Status:** ready-for-agent

**Kind:** behavior

**Protected-path follow-up:** None.

**Why this ticket exists:** The repository currently computes only p95. Failed and timed-out attempts are already sampled with actual elapsed `wallMs`, but no sample records machine load and no P99 shows the tail. The 2026-12-27 full-suite investigation found hundreds of 60-second timeouts across unrelated integration suites and no ratchet-content assertion mismatch. The current evidence cannot report the loaded-machine tail as P99.

**Scope boundary:** `src/gates/broadAudit.ts`, `src/gates/stageMutation.ts`, `test/gate.broadAudit.test.ts`, `test/gate.stageMutation.test.ts`, `test/gate.mutationEngineRunner.test.ts` only where its fixtures require the new optional fields, and this ticket file. No config schema, target, protected path, workflow or `src/gates/mutation.ts` change.

- [ ] Red-first validation tests prove finite nonnegative `normalizedLoad` and boolean `timedOut` when present; omitted fields preserve existing fixtures, and existing `wallMs` validation and phase-sum checks remain unchanged.
- [ ] Nearest-rank tests with 100 known `wallMs` samples prove `ceil(0.99 * n) - 1`, inclusion at `normalizedLoad == 1`, exclusion below 1, failed/timeout inclusion, PR `n/a` exclusion, missing-load counting, and calibration only at the existing minimum sample size.
- [ ] Stage-mutation tests prove timeout outcomes set `timedOut`, load is sampled at attempt start, and unavailable OS load data does not fail the gate or alter `wallMs`.
- [ ] Existing p95 values, costs and review-trigger assertions remain unchanged; new P99 fields add evidence and no target, waiver or automatic trigger.
- [ ] G9 red–green replay passes, zero prose comments or protected-path edits are introduced, and `superman gate pre-commit` passes cleanly.

Next action: after this spec merges, claim ticket 154 on `ticket/superman-v0-154` and implement the red-first P99 and load-sample tests before the product changes.
