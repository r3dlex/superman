# 137: Remove machine-speed timing dependencies from runTool and affected tsProvider tests

**What to build:** Eliminate two remaining tests that fail depending on host CPU speed or parallel runner load, strictly under `test/`:

**Blocked by:** none

**Status:** ready-for-agent

**Kind:** refactor

**Protected-path follow-up:** None.

Citations name `main` at `78182946`.

1. **Deterministic timeout tests in `test/runTool.test.ts` (`78182946:test/runTool.test.ts:84-94`).** The two `ETIMEDOUT` tests pit a `5 ms` `runTool` timeout against a fake child that resolves after `40 ms` using real wall-clock `setTimeout`. Under V8 coverage, Stryker instrumentation, or event-loop preemption, a stall over 35 ms lets the fake child finish first with `code: 0` instead of `ETIMEDOUT`. Replace real timers in those two tests with Vitest fake timers (`vi.useFakeTimers()` / `vi.advanceTimersByTimeAsync(...)`, always restoring `vi.useRealTimers()` in `finally` or `afterEach`). Keep the fake child's `afterMs: 40` settlement so that mutating `timeoutMs: options.timeoutMs ?? fallbackTimeoutMs` (`78182946:src/runTool.ts:23`) to `fallbackTimeoutMs` (`1000`) or omitting the timeout still causes the fake child to exit cleanly before the fallback timeout and kills every Stryker mutant deterministically.
2. **Unbounded live-repository CPU ceiling in `test/affected.tsProvider.test.ts` (`78182946:test/affected.tsProvider.test.ts:75-85`, `:548`, `:561-647`).** `expectWithinProviderBudget` enforces a `1,000 ms` local / `6,000 ms` CI-or-coverage CPU ceiling on both the 7-file synthetic fixture (`:548`) and the live-repository dogfood test (`:561-647`). Because the dogfood test scans every tracked TS/JS file in the live repository, its CPU cost grows with the codebase: on the x64 CI runner it ran at 4.4–5.1 s CPU in green runs and failed at 6.2 s and 7.6 s CPU under parallel CI load on PRs #225 and #226, and it exceeds 1,000 ms locally on a warm laptop without `CI` set. Remove the absolute CPU ceiling from the live-repository dogfood test (and drop `"under 1s"` from its test title at `:561`) while keeping every functional assertion unchanged (`mode === "affected"`, `forceFull === null`, expected narrow and declared broad `cli-process` targets included, unrelated narrow tests omitted, `typecheckFallback !== null`). On the 7-file synthetic fixture (`:548`), whose input size does not grow with the repository, replace the local helper with `expectWithinCpuBudget(providerCpuMs, { localMs: 1000, ciOrCoverageMs: 6000, skipUnderStryker: true })` from `test/support/timingBudget.ts`.

**Why this ticket exists:** Machine-speed-dependent test timers cause spurious CI and local gate failures unrelated to the change under test, forcing reruns or blocking merges under parallel CI load. Ticket 88 hardened five timing-sensitive suites; these two cases remained.

**Scope boundary:** `test/runTool.test.ts` and `test/affected.tsProvider.test.ts` (plus optional permitted downward tightening of `test/affected.tsProvider.test.ts`'s prose-comment count in `.superman/comment-baselines.json` if removing the JSDoc comment at `78182946:test/affected.tsProvider.test.ts:75-80` lowers its count). Zero edits under `src/**`, no other protected path changes, and no functional assertions weakened on `src/runTool.ts` or `src/affected/ts.ts`.

**Where the tests enter:** `test/runTool.test.ts` directly at `runTool` with its fake `ExecHost`, and `test/affected.tsProvider.test.ts` at `computeAffectedForRepo` / `evaluateChangeModel`.

- [ ] Both `ETIMEDOUT` tests in `test/runTool.test.ts` drive timers with `vi.useFakeTimers()` / `vi.advanceTimersByTimeAsync(...)` and always restore real timers (`vi.useRealTimers()`), eliminating the real-clock `5 ms` vs `40 ms` race.
- [ ] Mutating `options.timeoutMs ?? fallbackTimeoutMs` in `src/runTool.ts` to `fallbackTimeoutMs` or `undefined` still fails `test/runTool.test.ts` (preserving Stryker mutation kills on `src/runTool.ts`; broken line never committed).
- [ ] The live-repository dogfood test in `test/affected.tsProvider.test.ts` drops `"under 1s"` from its title (`:561`) and retains all functional assertions without an absolute CPU millisecond ceiling that grows with repository size, while the 7-file synthetic fixture test (`:548`) enforces `expectWithinCpuBudget(providerCpuMs, { localMs: 1000, ciOrCoverageMs: 6000, skipUnderStryker: true })` via `test/support/timingBudget.ts`.
- [ ] Zero edits under `src/**` or protected paths (except optional permitted downward comment-baseline tightening in `.superman/comment-baselines.json`), and zero new prose comments (G13 passes cleanly).
- [ ] `superman gate pre-commit` passes cleanly.
