# 155: Align integration-test and helper timeouts with tool budgets

**What to build:** A test-only refactor that aligns integration-suite waits with the tool budgets they actually invoke. Each changed real-gate integration suite declares a per-suite timeout of at least its largest invoked tool budget plus 60 seconds of scheduling margin; the global 60-second unit-test timeout stays unchanged. Synchronous Git and process helpers in tests receive finite timeouts and kill signals. Ticket 142's replay-specific override lands first and its `src/gates/replay.ts` path is not edited here.

**Blocked by:** 142

**Status:** blocked

**Kind:** refactor

**Protected-path follow-up:** None.

**Why this ticket exists:** The 2026-12-27 verbose suite log shows four timeout classes: outer 60-second Vitest deadlines shorter than inner 120–1200-second gate budgets; synchronous test spawns that block the worker event loop and fire timers late; too-tight Deno/Archgate helper timeouts; and signal-timing assertions that may be load flakes but are not proven product defects. Raising every timeout globally would hide regressions, while leaving the mismatch guarantees opaque failures on loaded machines.

**Scope boundary:** `test/**` and this ticket file only. Zero `src/**` edits, zero protected-path edits, no product assertion removed or loosened, and no change to `src/gates/replay.ts` or the global `vitest.config.ts` timeout.

- [ ] The implementation PR body includes a suite-to-budget table naming every changed integration file and its largest invoked tool budget; each per-suite override is at least that budget plus 60 seconds, and the global unit-test timeout remains 60 seconds.
- [ ] Synchronous Git spawns in `test/support/affectedEnv.ts`, `test/support/git.ts`, `test/gate.runner.test.ts` and `test/gate.ciParity.test.ts` have finite timeouts and kill signals.
- [ ] Deno/Archgate helper timeouts in `test/claim.test.ts`, `test/overlay-skills.process.test.ts` and `test/gate.process.test.ts` match their declared tool budgets; signal tests keep their zero-survivor assertions.
- [ ] Deterministic delayed-child fixtures prove a named tool error before the outer suite deadline and no surviving child; the proof does not depend on the host's current load.
- [ ] Every changed file passes normal Vitest and the delayed-host fixtures, with zero `src/**` or protected-path edits, zero new prose comments, and a clean `superman gate pre-commit`.

Next action: after ticket 142 merges, claim ticket 155 on `ticket/superman-v0-155` and start with the deterministic delayed-child reproduction.
