# 57: Slow-lane ≤30 min p95 target (decision D18)

**What to build:** Emit and report the `g6-slow` changed-line Stryker part against a ≤30 min p95 target (D18), with `performanceDebt` on a miss. The binding 50-minute deadline (`SLOW_LANE_STRYKER_MS`) and the 135-minute over-budget refresh lane (decision 68) are unchanged until ticket 53's calibration derives the binding numbers. This ticket adds a target where the slow lane today only reports, so §13's cost dimension ("Report normal-lane and all-PR latency") has a slow-lane statistic to track against the new target.

**Blocked by:** none

**Status:** ready-for-agent

**Kind:** behavior

**Protected-path follow-up:** None.

- [ ] Red-first test: a recorded slow-lane measurement exceeding the ≤30 min p95 target emits `performanceDebt` in its receipt; below target it does not (fixture with the existing clock seams).
- [ ] The receipt records the slow-lane duration against the target; the target's sample-size caveat appears where §13 requires observed p95 to carry its sample size.
- [ ] `SLOW_LANE_STRYKER_MS` stays 3 000 000 and the refresh-lane constants stay decision 68's values; a test pins that this ticket does not move them.
- [ ] Fast-lane routing, `n/a` reasons and `deferred` semantics are untouched (decision 52); existing slow-lane fixtures pass unchanged.

## Comments
