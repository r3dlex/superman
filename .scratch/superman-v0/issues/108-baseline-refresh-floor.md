# 108: Baseline refresh passes at or above the recorded mutation score

**What to build:** Replace the exact score comparison of a whole-scope baseline refresh with the floor of decision D27 (spec §5.3, §5.4), so one whole-scope run is enough:

```text
refresh          passes when  measured >= recorded  and  recorded >= approved
lowering         passes when  measured >= recorded  and  measured < approved
                              and gap <= 0.10 points  and  a decision is cited
first baseline   passes when  measured >= recorded  and  gap <= 0.10 points
gap = measured - recorded
```

`approved` is the score on the base, `recorded` the candidate's, `measured` the whole-scope result.

- Put the judgement in one exported pure function in `src/gates/stageMutation.ts` and call it from `runWholeScopeRatchetVerification` for `proposed`. It is the only place that knows the 0.10-point limit.
- Compare the gap as a whole number of millionths of a point: `Math.round((measured - recorded) * 1e6) <= 100_000`. A plain `99.2 - 99.1 <= 0.10` is false in JavaScript. The other comparisons use the numbers as they are.
- Show the recorded, approved and measured scores, the gap, `Killed` and the total in the receipt's `quality` on a pass and on every refusal for the score. On a single-leg run, show them also when a timeout replay fails after Stryker's report was read; in a sharded run `slow-merge` refuses the failed shard before it adds the counts, and that stays so. An unresolved critical case keeps its present receipt.
- Call the same function from `slow-merge` in `src/gates/mutationShardMerge.ts`, in place of the exact `proposed` comparison that ticket 104 landed there.

**Why this ticket exists:** `runWholeScopeRatchetVerification` refuses a refresh unless the measured score equals the recorded one to the last digit. The author cannot know that number in advance, so each refresh needs two whole-scope runs of about four hours with `main` frozen. PR #151's run also measured 90,766 mutants for 3h56m, failed on a timeout replay and reported no score.

**Scope boundary:** `src/gates/stageMutation.ts`, `src/gates/mutation.ts` only to hand the parsed counts to a failing outcome, `src/gates/mutationShardMerge.ts` only for that comparison, and tests `test/gate.stageMutation.test.ts`, `test/gate.ciParity.test.ts` and `test/gate.mutationShardMerge.test.ts`. Unchanged: the hash recipe (ticket 109), G5's exact `jscpdPct` comparison, the tightening and nightly floors, `checkEngineRatchetProfile` for muex and cargo-mutants, `.superman/deno-bootstrap/**`, and every protected path. This ticket does not edit `selectBlockingMutants`, `findWholeScopeCriticalFailures`, `checkWholeScopeCriticalFailures` or `measureWholeScopeAndCheckCriticals`; ticket 72 may.

**Order:** landing after ticket 72 is preferred, because both edit the same file. It is not a condition: readiness comes only from `Blocked by`.

**Blocked by:** 104

**Status:** ready-for-agent

**Kind:** behavior

**Cases that start green.** The base already passes a refresh whose measured score equals the recorded one and refuses every other. These verdicts therefore hold before this ticket: the equal score, each refusal for the score (single-leg and through `slow-merge`), the rules that run before Stryker, a differing `jscpdPct` in G5, and the failed timeout replay. An existing test counts if it covers the case its criterion names. Two existing refusals become passes and change with this ticket: `test/gate.ciParity.test.ts:1916` and `test/gate.stageMutation.test.ts:3550`. A new test of behavior the code already has follows the rule for such tests in `WORKFLOW.md`.

- [ ] Red-first tests at the existing `executeStageG6` seam in `test/gate.stageMutation.test.ts` prove that a refresh whose measured score is above the recorded one passes after one whole-scope measurement, and that an equal score still passes. The first case is red on base as `forged baseline metric`.
- [ ] A measured score below the recorded one is refused, at the smallest step the counts allow, for example 9,903 of 10,000 against a recorded 99.04.
- [ ] A recorded score at or above the approved one passes with any gap, for example 0.5 points.
- [ ] A recorded score below the approved one is refused when the measured score is at or above the approved one, whatever the gap: approved 99.033, measured 99.107, recorded 99.007 fails.
- [ ] A recorded score below the approved one passes when the measured score is also below it, the gap is at most 0.10 points and a decision is cited. It is refused above 0.10 points. The same limit applies to a first baseline.
- [ ] A boundary test covers floating point: measured 99.2 against recorded 99.1 is within the limit, and measured 99.2 against recorded 99.099998 is above it.
- [ ] The rules that run before Stryker stay as they are, each with a test: only a spec-kind branch may refresh, a refresh cites a decision, the recorded hash equals the computed one, and an unchanged hash with a lower score is refused.
- [ ] The receipt shows the recorded, approved and measured scores, the gap, `Killed` and the total on a pass and on each refusal for the score, single-leg and through `slow-merge`, and on a single-leg run also on a failed timeout replay after a parsed report. The failed replay still fails the gate.
- [ ] `jscpdPct` that differs from the measured value still fails a refresh in G5.
- [ ] A sharded refresh through `slow-merge` gives the same verdict as the single-leg path for the same counts, through the same function; a measured score above the recorded one is red on base there too.
- [ ] Zero new prose comments are introduced (G13 passes cleanly) and no protected path is modified.
- [ ] `superman gate pre-commit` passes cleanly.
