# 42: Refuse claiming blocked tickets and accept `Status: open` for GC09 derived readiness

**What to build:** Make `superman claim` refuse blocked, unknown-status, and missing-`Blocked by:` base tickets by sharing one merged-base blocker-satisfaction evaluator (`OPEN_STATUSES`, `SPEC_BLOCKER`, `resolvedNumbersBySlug`, `unsatisfiedBlockers`) in `src/tickets.ts` with `superman next`, and add `Status: open` support to `OPEN_STATUSES` and GC09 `checkDerivedReadiness` alongside legacy `blocked` and `ready-for-agent` so non-terminal ticket readiness can be derived strictly from `Blocked by:` without stale label drift.

**Blocked by:** none

**Status:** resolved

**Kind:** behavior

**Protected-path follow-up:** spec/superman-v0-gc09-status-open (flips existing ticket files from blocked/ready-for-agent to open and updates docs/triage-labels once this PR lands).

- [ ] `superman claim <ticket>` (and `--reclaim`) refuses existing base tickets that are `resolved`, `post-v0`, have an unknown or missing `Status:`, lack a valid `Blocked by:` field, or have any unsatisfied numeric, `spec/<lane>`, empty, or unknown blocker, exiting `1`, naming unsatisfied blocker(s) in stderr, and writing no claim file.
- [ ] `superman claim <ticket>` allows claiming base tickets whose status is in `OPEN_STATUSES` (`open`, `blocked`, `ready-for-agent`) when all numeric and merged `spec/<lane>` blockers are satisfied on merged base, sharing one App token when both merged activation PRs and open PRs are queried.
- [ ] `superman claim <ticket> --release` always allows releasing an existing claim cleanly even when the base ticket is blocked or resolved.
- [ ] `superman next` and `superman claim` share blocker-satisfaction logic in `src/tickets.ts` with zero duplication and accept `Status: open` alongside legacy `blocked` and `ready-for-agent`.
- [ ] GC09 `checkDerivedReadiness` accepts `Status: open` with derived readiness for both satisfied and unsatisfied blockers without reporting a status mismatch, while continuing to enforce `Blocked by:` grammar, `ticketMap` agreement, `resolved`/`post-v0` rules, and legacy `blocked`/`ready-for-agent` checks.
