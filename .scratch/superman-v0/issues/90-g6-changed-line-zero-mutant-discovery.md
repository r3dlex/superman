# 90: Allow G6 changed-line discovery from whole-file dry run when selected lines hold zero mutants

**What to build:** Separate the bounded fault-control discovery count from the routed mutant count in `src/gates/stageMutation.ts` (`runDryRunAndRouteCount` and `runChangedLineLane`) so a changed-line selection holding zero mutants still satisfies bounded fault-control discovery whenever whole-file (or ratchet-tightening full-scope) Stryker dry-run discovery instruments mutants:

1. Add an optional `discoveryMutants = totalMutantCount` parameter to `runDryRunAndRouteCount` in `src/gates/stageMutation.ts` and pass `dryRunMutants: discoveryMutants` to `evaluateFaultControls`, while continuing to pass `totalMutantCount` to `validateSlowLaneIfNeeded`, `checkBudgetRouting`, `buildFailureOutcome`, and the returned `routed.dryRunMutants`.
2. In `runChangedLineLane` (`src/gates/stageMutation.ts`), call `runDryRunAndRouteCount` with routed count `scopeDry.mutantCount + fullDryCount` and discovery count `scopeDry.mutantCount + wholeCount.count + fullDryCount`:
   - Preserves D15 routing: whole-file unselected mutants (`wholeCount.count`) never route a fast-lane PR to `g6-slow`, and `metrics.dryRunMutants` continues to record the routed count.
   - Passes `discoveryPassed` when changed-line dry run instruments `0` mutants while whole-file dry run (`countUnselectedMutants`) or ratchet-tightening whole-scope dry run (`fullDryCount`) discovers `> 0` mutants.
   - Continues to fail closed (`G6: bounded fault controls failed: dry run instrumented 0 mutants`) whenever both changed-line and whole-file (and any full-scope) dry runs instrument `0` mutants.
3. Add targeted unit tests in `test/gate.stageMutation.test.ts` covering:
   - zero changed-line mutants with positive whole-file discovery exceeding the fast mutant budget on both `pre-pr` and `ci` stages (passes bounded fault controls with real Stryker zero-mutant `files: {}` report, records `metrics: { mutants: 0, dryRunMutants: 0 }` and `selection: { selectedMutants: 0, unselectedMutants: 400 }`, and stays in the normal lane);
   - zero changed-line mutants combined with zero whole-file mutants (still fails closed with `G6: bounded fault controls failed: dry run instrumented 0 mutants` and does not invoke full mutation measurement);
   - changed-line ratchet tightening where the changed file holds `0` mutants across both changed-line and whole-file dry runs while whole-scope dry run discovers mutants (kills arithmetic mutants on both `totalMutantCount` and `discoveryMutants`);
   - new-file-only changed-line selection with positive `scopeDry` and `wholeCount === 0` under active critical campaign fault controls.

**Why this ticket exists:** When `superman gate pre-pr` ran on a burn-down ticket whose only modified `src/` line was a Biome-collapsed empty `catch` clause holding `0` Stryker mutants (`src/forge.ts`), `runChangedLineLane` ran both the changed-line dry run (`0` mutants) and `countUnselectedMutants` over the whole file (proving Stryker discovery works and instruments real mutants), then forwarded only `scopeDry.mutantCount + fullDryCount` (`0`) into `evaluateFaultControls`. Because `.superman/ci/critical-campaign.json` is non-empty and a `src/` file changed (`faultControlsTriggered === true`), G6 failed closed with `G6: bounded fault controls failed: dry run instrumented 0 mutants`. This blocked comment-policy burn-down tickets 17, 18, 19, and 20 as well as any PR whose modified `src/` lines hold zero mutants (such as type-only edits, collapsed empty `catch` blocks, or import reorderings). Empirical verification against real Stryker 10.1.1 confirmed that a zero-mutant changed-line run exits `0`, runs the initial Vitest test run, writes `.superman-ci/mutation.json` with `files: {}` and populated `testFiles`, and passes `validateStrykerReport` (`allowOmittedZeroMutantFiles: true`) and `assertInstrumentedCount` (`expected = 0`) without changes to `src/gates/mutation.ts`.

**Scope boundary:** Scoped strictly to `src/gates/stageMutation.ts`, `test/gate.stageMutation.test.ts`, and this brought ticket file. Leaves `src/gates/mutation.ts`, `src/gates/mutationEngineRunner.ts`, and all protected paths untouched, and preserves exact G13 prose-comment baselines (`18` in `src/gates/stageMutation.ts`, `46` in `test/gate.stageMutation.test.ts`).

**Blocked by:** None

**Status:** resolved

**Kind:** behavior

**Protected-path follow-up:** None.

- [x] `runDryRunAndRouteCount` in `src/gates/stageMutation.ts` accepts `discoveryMutants = totalMutantCount`, forwards `discoveryMutants` only to `evaluateFaultControls`, and keeps `totalMutantCount` for `validateSlowLaneIfNeeded`, `checkBudgetRouting`, and `routed.dryRunMutants`.
- [x] `runChangedLineLane` in `src/gates/stageMutation.ts` passes `scopeDry.mutantCount + wholeCount.count + fullDryCount` as `discoveryMutants` while retaining `scopeDry.mutantCount + fullDryCount` as the routed count (preserving D15).
- [x] Empirical real Stryker 10.1.1 zero-mutant changed-line execution confirms `.superman-ci/mutation.json` (`files: {}`, populated `testFiles`) passes `validateStrykerReport` and `assertInstrumentedCount` with zero changes to `src/gates/mutation.ts`.
- [x] New tests in `test/gate.stageMutation.test.ts` fail red on base `f098bfec` and pass green on candidate (verified via G9 behavior replay), and targeted Stryker kills 100% of mutants on every changed line of `src/gates/stageMutation.ts` (`3/3` killed, `0` survivors).
- [x] Zero prose comments added or removed (exact G13 baselines preserved), zero protected paths edited, and `tsrs --noEmit`, `biome ci --diagnostic-level=error`, `knip`, `jscpd`, `archgate check --strict`, G4, G8, G9, and G13 pass.
