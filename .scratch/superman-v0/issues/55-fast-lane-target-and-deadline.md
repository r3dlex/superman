# 55: Fast-lane 15 s p95 target and 30 s provisional hard deadline (decisions D16/D17)

**What to build:** Enforce the amended §5.4 fast-lane numbers in the live evaluator and the legacy Deno twin: the changed-line Stryker part's p95 target becomes ≤15 s (D16, was ≤20 s) and the hard deadline becomes 30 s provisional. Change `FAST_LANE_STRYKER_MS` 60 000 → 30 000 in `.superman/deno-bootstrap/quality.ts`, and VERIFY which constant bounds the changed-line measurement-and-replay deadline in the live driver (`src/gates/stageMutation.ts` / `src/gates/mutation.ts`) and change it there too (D17, was 60 s). Missing the target emits `performanceDebt`; reaching the deadline remains incomplete/failed evidence with the existing fail-closed policy. The `--dryRunOnly` routing count stays decoupled under bounded `DRY_RUN_COUNT_MS` (decision 67). Deferral semantics (decision 52) are untouched: this ticket changes numbers, not routing. The 30 s value is provisional until ticket 53's calibration evidence lands through the follow-up `spec/superman-v0-mutation-fast-lane-calibration`.

**Blocked by:** none

**Status:** ready-for-agent

**Kind:** behavior

**Protected-path follow-up:** None.

- [ ] Red-first test: a fast-lane changed-line Stryker measurement whose measure-and-replay phase exceeds 30 s fails as incomplete/failed evidence (fails on `origin/main` with the 60 s constant, passes after the change, using the existing clock-fixture seams).
- [ ] `FAST_LANE_STRYKER_MS` reads 30 000 in `.superman/deno-bootstrap/quality.ts`, the live driver's equivalent changed-line Stryker deadline reads 30 s in `src/gates/`, and the twin parity tests agree; the deadline-arithmetic policy (`strykerTimeoutPolicy`) is unchanged.
- [ ] A measurement between the 15 s p95 target and the 30 s deadline emits `performanceDebt` and still passes; below target it does not (threshold fixture).
- [ ] The receipt records the measured duration against the target and the provisional deadline, so §13's p95 reporting has its sample (spec §13: "Report observed p95 with its sample size").
- [ ] `qualityInputsHash` implications are recorded: the provisional deadline change is a spec-kind refresh carried by this amendment's PR, and the follow-up calibration PR is the only later place these constants move.

## Comments
