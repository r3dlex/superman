# 155: Align integration-test and helper timeouts with tool budgets

**What to build:** Align integration-suite waits with the tool budgets they actually invoke. Each changed real-gate integration suite declares a per-suite timeout of at least its largest invoked tool budget plus 60 seconds of scheduling margin; the global 60-second unit-test timeout stays unchanged. Helper waits change by exact value: claim spawnAsync 15 s → 120 s; Archgate version probe 10 s → 120 s and check 15 s → 300 s; the gate.process Deno driver 120 s → 300 s; synchronous test Git spawns from no timeout to a 300 s default with per-call overrides and kill signals. The implementation PR records the suite-to-budget mapping before editing. Ticket 142's `src/gates/replay.ts` path is excluded; any overlap with PR #275 is resolved by rebasing after that PR rather than by a tracker blocker.

**Blocked by:** None

**Status:** ready-for-agent

**Kind:** refactor

**Protected-path follow-up:** None.

**Why this ticket exists:** The 2026-12-27 verbose suite log shows four timeout classes: outer 60-second Vitest deadlines shorter than inner 120–1200-second gate budgets; synchronous test spawns that block the worker event loop and fire timers late; too-tight Deno/Archgate helper timeouts; and signal-timing assertions that may be load flakes but are not proven product defects. Raising every timeout globally would hide regressions, while leaving the mismatch guarantees opaque failures on loaded machines. **2026-12-29 Gate 1 Kind reclassification (`spec/superman-v0-ticket-155-kind`):** this ticket was originally marked `Kind: behavior` while forbidding `src/**` edits, which conflicts with `superman.config.json`'s `"testSupport": ["test/**"]` during G9 behavior replay (`src/gates/replay.ts` overlays all changed `test/**` paths onto `baseSnap`, leaving base and candidate identical and failing closed with `G9: tests already pass on base` as verified on draft PR #310). Reclassifying to `Kind: refactor` preserves `"testSupport": ["test/**"]` and G9 without waivers while requiring refactor-replay verification on every changed suite and keeping the deterministic delayed-child proofs required below.

**Scope boundary:** `test/**` and this ticket file only. Zero `src/**` edits, zero protected-path edits, no product assertion removed or loosened, and no change to `src/gates/replay.ts` or the global `vitest.config.ts` timeout.

- [ ] The implementation PR body includes a suite-to-budget table naming every changed integration file and its largest invoked tool budget; each per-suite override is at least that budget plus 60 seconds, and the global unit-test timeout remains 60 seconds.
- [ ] Synchronous Git spawns in `test/support/affectedEnv.ts`, `test/support/git.ts`, `test/gate.runner.test.ts` and `test/gate.ciParity.test.ts` change from no timeout to a 300 s default with explicit per-call overrides and kill signals.
- [ ] `test/claim.test.ts` spawnAsync changes 15 s → 120 s; `test/overlay-skills.process.test.ts` changes Archgate version 10 s → 120 s and check 15 s → 300 s; `test/gate.process.test.ts` changes its Deno driver 120 s → 300 s; signal tests keep their zero-survivor assertions.
- [ ] Deterministic delayed-child fixtures prove a named tool error before the outer suite deadline and no surviving child; the proof does not depend on the host's current load.
- [ ] Every changed file passes normal Vitest and the delayed-host fixtures, with zero `src/**` or protected-path edits, zero new prose comments, and a clean `superman gate pre-commit`.

Next action: after this spec merges, claim ticket 155 on `ticket/superman-v0-155` and start with the deterministic delayed-child reproduction; rebase after PR #275 if their files overlap.
