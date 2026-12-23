# 114: G6 says why a static mutant's timeout stays unexplained

**What to build:** A static mutant sits in code that runs outside a test, usually while its module loads. When G6 cannot confirm the timeout of such a mutant (spec §5.4), its reason says so and names what the author can do. No verdict changes.

**Blocked by:** 72

**Status:** resolved

**Kind:** behavior

**Protected-path follow-up:** None.

1. The refusal keeps its kind, `incomplete-report`, and its text up to the number of replays. For a static mutant it goes on after a semicolon: `<today's text> after <n> replay(s); static mutant: its code runs outside a test, usually while the module loads, where Stryker counts no hits; move the call out of the module's top level and let a test run into the loop`. That advice holds whenever Stryker switches a static mutant on: after the move the mutant is no longer static. A test alone would be enough today, but only because of the late switch (third row of the table below), so the reason does not suggest it.
2. Each entry in a static mutant's `replays` evidence carries `static: true`, so that a reader does not take its `Survived` for a real survivor.
3. A test guards what the replay relies on. It starts the pinned Stryker on a small fixture whose loop hangs while the module loads and in a test, with `--testFiles`, and expects `Timeout` with the reason `Hit limit reached (<n>/<limit>)`. The test imports nothing from `src/`, so G6 does not run it for every mutant.

**Why this ticket exists:** With `--testFiles`, which a timeout replay uses since ticket 106, Stryker 10.1.1 switches a static mutant on only after the import (`mutantActivation` in `core/dist/src/mutants/mutant-test-planner.js`, `beforeAll` in the Vitest runner's `stryker-setup.js`). A mutant that a test kills is then reported as `Survived`. Stryker also starts its hit counter after the import, and G6 confirms a timeout only by the hit limit.

Measured on 2026-12-22 with Stryker 10.1.1 and Vitest 5.1.2, on three small loops that a module calls while it loads. The mutant takes away the end of the loop (`index++` becomes `index--`, or the exit check becomes `false`):

| The loop hangs | First run | Replay as on `main` | Replay that switches the mutant on before the import |
|---|---|---|---|
| while the module loads; no test runs the mutated line | `Timeout`, no reason | `Timeout`, no reason (no covering test, so no `--testFiles`) | `Timeout`, no reason |
| while the module loads; a test runs the mutated line and leaves the loop early | `Timeout`, no reason | `Survived` | `Timeout`, no reason |
| while the module loads and in a test | `Timeout`, no reason | `Timeout`, `Hit limit reached (801/800)`: confirmed | `Timeout`, no reason: not confirmed |

To reproduce, put the three loops into a project with this Stryker and Vitest, `coverageAnalysis` left at its default:

```ts
export function countTo(limit: number): number {
  let steps = 0;
  for (let index = 0; index < limit; index++) steps += 1;
  return steps;
}
export const STEPS = countTo(3);

export function firstAt(limit: number, wanted: number): number {
  let index = 0;
  for (;;) {
    if (index === wanted) return index;
    if (index >= limit) return -1;
    index += 1;
  }
}
export const MISSING = firstAt(3, -1);

export function sumTo(limit: number): number {
  let total = 0;
  for (let index = 0; index < limit; index++) total += index;
  return total;
}
export const TOTAL = sumTo(4);
```

The tests check the three constants and call `countTo(0)` (first row), `firstAt(3, 1)` (second row) and `sumTo(4)` (third row). Run `stryker run --mutate <file>:<range>` once without and once with `--testFiles <test file>`. For the last column, start Vitest from a config whose `include` holds only that test file; Stryker's own fix gives the same result.

The first two rows are refused either way, today with a reason that does not help the author. The third row passes only because of the late switch. No measurement shows yet whether `src/` holds such a mutant.

**Options compared:**

| Option | Effect |
|---|---|
| **Keep the flag and name the reason (this ticket)** | No verdict changes; the third row stays confirmed |
| A Vitest config with the test files instead of the flag | The mutant is on in time, but the third row is no longer confirmed |
| Stryker's own fix (issue 6144 of stryker-js; two open pull requests, not in 10.2.0) | The same effect as the row above, as soon as a Stryker update brings it. The guard test then fails, so the update has to settle it |
| Refuse every static mutant's timeout, as ticket 72 refuses a static named fault | The third row is refused |
| Start the hit counter before the import | Stryker reports `RuntimeError`, and G6 refuses such a report |

Ticket 72 stays right to refuse a static named fault: there the second run has to show a kill, and a late switch hides it.

**Scope boundary:** `src/gates/mutation.ts`, `src/gates/stageMutation.ts` only where it hands the mark on, `test/gate.mutation.test.ts`, `test/gate.stageMutation.test.ts`, and one new process test for the guard. Unchanged: which replays run and how often, `coveringReplayTestFiles`, `buildStrykerArgs`, the 120 s cap, ticket 72's rule for named faults, `vitest.config.stryker.ts`, `stryker.config.json` and every protected path.

**Order:** ticket 72 comes first, because it reads Stryker's `static` mark and changes the same functions. Landing before ticket 70, which renames them, is preferred. It is not a condition. Ticket 108 changes the same failing outcome: it adds the scores to the receipt of a failed timeout replay, this ticket the reason. Neither waits for the other; whoever lands second keeps both.

- [ ] Red-first tests in `test/gate.mutation.test.ts` prove that an unconfirmed timeout of a static mutant is refused with the text above, once for a replay that reports `Survived` and once for a replay that reports `Timeout` without the hit limit. Both are red on base because the reason lacks the text.
- [ ] The refusal of a mutant that is not static keeps its exact text, and a report without Stryker's `static` mark counts as not static.
- [ ] A static mutant whose replay reaches the hit limit is still confirmed, and its evidence carries `static: true`.
- [ ] Through `executeStageG6`, the receipt of a refused static timeout holds the new reason.
- [ ] The guard test passes with the pinned Stryker. The PR's Evidence shows it failing once with Stryker's own fix applied to a scratch copy (`mutantActivation: canHotSwap ? 'runtime' : 'static'`), and how long the test takes.
- [ ] Zero new prose comments are introduced (G13 passes cleanly) and no protected path is modified.
- [ ] `superman gate pre-commit` passes cleanly.
