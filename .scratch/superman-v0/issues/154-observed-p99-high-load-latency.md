# 154: Report observed P99 and high-load tail latency

**What to build:** Add observed, high-load-aware tail-latency evidence without changing the existing p95 series or any gate target. `MutationCostRecordInput` gains optional `observedWallMs`, `normalizedLoad` and `timedOut` fields with backward-compatible defaults for existing fixtures. `observedWallMs` is actual elapsed time and is never capped; `normalizedLoad` is the one-minute load average divided by logical CPU count at attempt start; missing OS load data is nonfatal. `summarizeMutationRoi` reports overall `observedP99Ms`, `highLoadObservedP99Ms` for samples with `normalizedLoad >= 1`, timeout and missing-load counts, subset sample sizes and calibration. Existing `wallMs`, p95 values, costs and review triggers stay unchanged.

**Blocked by:** None

**Status:** ready-for-agent

**Kind:** behavior

**Protected-path follow-up:** None.

**Why this ticket exists:** The repository currently computes only p95 from budget-capped `wallMs`. Failed and timed-out attempts are sampled, but a lane cap can hide the high-load tail, and no sample records machine load. The 2026-12-27 full-suite investigation found hundreds of 60-second timeouts across unrelated integration suites and no ratchet-content assertion mismatch. The current evidence cannot distinguish a product slowdown from a loaded-machine tail or report that tail as P99.

**Scope boundary:** `src/gates/broadAudit.ts`, `src/gates/stageMutation.ts`, `src/gates/mutation.ts`, `test/gate.broadAudit.test.ts`, `test/gate.stageMutation.test.ts`, `test/gate.mutationEngineRunner.test.ts` only where its fixtures require the new optional fields, and this ticket file. No config schema, target, protected path or workflow changes.

- [ ] Red-first validation tests prove finite nonnegative `observedWallMs` and `normalizedLoad`, boolean `timedOut`, and `observedWallMs >= wallMs`; omitted new fields preserve every existing fixture and p95 result byte-for-byte.
- [ ] Nearest-rank tests with 100 known samples prove `ceil(0.99 * n) - 1`, inclusion at `normalizedLoad == 1`, exclusion below 1, failed/timeout inclusion, PR `n/a` exclusion, missing-load counting, and calibration only at the existing minimum sample size.
- [ ] Stage-mutation tests prove observed time is captured before budget capping, timeout outcomes set `timedOut`, load is sampled at attempt start, and unavailable OS load data does not fail the gate.
- [ ] Existing p95, cost and review-trigger assertions remain unchanged; new P99 fields add evidence and no target, waiver or automatic trigger.
- [ ] G9 red–green replay passes, zero prose comments or protected-path edits are introduced, and `superman gate pre-commit` passes cleanly.

Next action: after this spec merges, claim ticket 154 on `ticket/superman-v0-154` and implement the red-first evidence tests before the product changes.
