# 124: Quick tests for mutants that only slow tests kill

**What to build:** Seven small test files that check lines the full mutation run spends most time on, through functions `src/` already exports and without starting a process:

| New test file | What it checks |
| --- | --- |
| `test/schema.unit.test.ts` | 29 open mutants of `src/schema.ts` |
| `test/gate.stageMutation.unit.test.ts` | the patterns at the top of `src/gates/stageMutation.ts` |
| `test/gate.replay.unit.test.ts` | that ordinary output fits the size limit, and the patterns at the top of `src/gates/replay.ts` |
| `test/gate.receiptPath.unit.test.ts` | the receipt path patterns of `src/gates/gateRunner.ts` and `src/gates/mutationShardMerge.ts` |
| `test/gate.runner.unit.test.ts` | the commit id pattern of `src/gates/gateRunner.ts` |
| `test/gate.mutationShardMerge.unit.test.ts` | the SHA-256 pattern of `src/gates/mutationShardMerge.ts` |
| `test/affected.rust.unit.test.ts` | that ordinary output fits the size limit, the crate order and the two gate rules of `src/affected/rust.ts` |

**Why this ticket exists:** The complete trial of the sharded corpus on `6624b93c` (16 parts, 71,542 mutants, 59,078 worker seconds on the x64 laptop) had one part of 47 minutes, and the limit is 45. More parts hardly help, because a few places in the code cost most of the time:

- **Code at the top level of a file.** Stryker runs every related test for such a mutant, the quickest file first, and stops at the first failure. For 137 mutants in five files the first failure came from a large, slow test file, up to about 4,000 tests later. They took 10,370 seconds.
- **Mutants that no test kills.** They run every test that covers them. The 41 open mutants of `src/schema.ts` took 5,172 seconds, because almost every receipt test covers that file.

Together these 178 mutants take 26 % of the time. The lines are those of `6624b93c`.

| Line | Mutants | Seconds |
| --- | --- | --- |
| `src/gates/stageMutation.ts` 214, 215, 216 (cited decision, spec branch, SHA-256) | 7 | 489 |
| `src/gates/stageMutation.ts` 228, 230 (files a policy input loads) | 41 | 3,409 |
| `src/gates/replay.ts` 131, 133, 134 (size limit, tree records) | 19 | 707 |
| `src/gates/replay.ts` 135, 136, 137, 139 (missing file, missing export) | 34 | 1,764 |
| `src/gates/mutationShardMerge.ts` 143, 144, 145 (SHA-256, receipt paths) | 13 | 1,724 |
| `src/gates/gateRunner.ts` 105, 106, 107 (commit id, receipt paths) | 17 | 1,397 |
| `src/affected/rust.ts` 24, 116, 1840, 1841 | 5 | 860 |

**What it blocks:** The activation of the sharded PR run (`spec/superman-v0-corpus-sharding-activate`), and with it Step C. The activation waits for ticket 133 too. Without this ticket, 5 of the last 13 states of `main` would have had a part over the limit with 12 parts (calculated).

**Exception from AO7 (André's act):** A refactor ticket may add a test of behavior the code already has only if code it moves has a surviving mutant (WORKFLOW.md, the TDD rule; v0 AO7). This ticket moves no code, and 136 of its 165 mutants do not survive today but are only killed late, so it needs an exception. The exception covers this ticket and its seven new test files only; it changes no rule, and no other ticket may refer to it. The PR merges only if André approves the ticket together with the exception, and the PR lists the exception as an item of its own among the agent's choices. The rest of the rule holds: every new test goes red against a deliberately broken line and is green on the real code, the PR's description records both, and the broken line is never committed.

**What proves it:** Only tests change, and no test is red on the base, so the Kind is `refactor`. The proof is a Stryker run over the six source files before and after, all 13,033 mutants (3,741 of them excluded by the project's settings):

| | Before (trial on `6624b93c`) | After (first version of the new tests on `6624b93c`) |
| --- | --- | --- |
| Killed, timed out | 9,242, 7 | 9,271, 7 |
| Not killed | 43 | 14 |
| Time of the 165 mutants | 14,809 s | 9 s |

The 29 surviving mutants of `src/schema.ts` are killed, each of the 165 is killed by one of the new files, and no other result changes for the worse. The run before was on the x64 laptop, the run after on an Apple laptop, which needs about twice as long for the other mutants. So the two totals cannot be compared, but the time of the 165 can. The other 2 of the 14 are in `src/gates/stageMutation.ts`, survived before too, and cost little.

The review then changed four of the seven files: clearer names, one title, and one more check (that the receipt file exists). The 160 mutants outside `src/affected/rust.ts` were planted again, one at a time, and each is killed.

**What stays open**

- `WHOLE_SCOPE_MS` (`src/gates/stageMutation.ts` 207), 1 mutant, 21 seconds: only a whole G6 run reads it, so there is no quick way to it.
- 12 mutants of `src/schema.ts`, 713 seconds, change nothing that a test can see. In 300,000 random calls of `validateSchema` none of them gave another result than the real code, and each of the 29 others did:
  - 139, 141: `Number.isFinite` and `Number.isInteger` are already false for a value that is no number.
  - 146: without the default case the function returns `undefined`, which counts as false.
  - 184: `split` always returns at least one part, so `?.` never applies.
  - 275, 276: a single matching branch has no errors, so the line below returns the same empty list; and `>= 1` sees only counts other than 1.
  - 300, 301 (six mutants): line 300 compares two pointers only when they differ, so `<=` is the same as `<` there. In line 301, `<=` in place of `<` differs only for two errors with the same pointer and the same message, and these cannot be told apart. The other four only swap the answers 0 and 1, and V8's sort asks only whether the answer is negative.

**Alternatives not taken**

- **Simpler code in `src/schema.ts`** (139, 141, 184 and 275 could lose a condition). It would save the last 713 seconds, but this ticket changes no product code.
- **Dispositions for the 12.** They change `.superman/ci/mutation-dispositions.json`, which moves `qualityInputsHash` and needs the baseline refresh this ticket is meant to make possible.
- **Another order of the test files in `vitest.config.stryker.ts`.** It moves `qualityInputsHash` too, and the quickest file already runs first.
- **Faster large tests.** The merge tests get their own ticket, 133.
- **Leaving seven of the 29 open** (`src/schema.ts` 215, 218, 227, 230, 239, 264 and 272, 1,438 seconds). Only a test that fixes today's behavior kills them: the validator ignores a limit of the wrong kind in a schema, such as a text as `minLength`. None of the five schemas has one, and whether the validator should refuse it is not decided.

**Scope boundary:** The seven new test files above and this ticket file. Unchanged: `src/**`, every existing test file and every protected path.

**Blocked by:** None

**Status:** resolved

**Kind:** refactor

- [x] Each of the 165 mutants is killed by one of the seven new files alone.
- [x] Every new test has failed at least once against a broken line; the PR's description records it together with the green run.
- [x] The PR description records Stryker runs before and after over the six source files: the 29 mutants are killed, no mutant that was killed before survives, and the time of the 136 is given.
- [x] No new test starts a process.
- [x] G9's refactor replay passes the suite at every commit.
- [x] No new prose comment is introduced (G13 passes) and no protected path changes.
- [x] `superman gate pre-commit` and `superman gate pre-pr` pass.
