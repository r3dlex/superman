# 121: A mutant that breaks a shared release fixture is killed, not an error

**What to build:** Prepare the shared fixtures of the three release test files so that a failure in the preparation fails the tests of the file:

- Add `prepareOnce(prepare)` in `test/support/prepareOnce.ts`. It runs `prepare` once in `beforeAll`, keeps an error that it throws, and throws the same error in `beforeEach`, so every test of the file fails with it.
- Use it in place of `beforeAll` in `test/release.provenance.test.ts`, `test/release.assemble.test.ts` and `test/release.conformance.test.ts`. Each fixture is still built once per file, and no assertion changes.

**Why this ticket exists:** The hooks in these three files build their fixtures with the code under test. When a mutant breaks that code, `beforeAll` throws, Vitest skips every test of the file, and no single test fails. If no other test file notices the mutant, Stryker's Vitest runner (10.1.1) reports an error, which becomes `RuntimeError`, and G6 refuses a measurement with any `RuntimeError` (`finalizeMeasurement` in `src/gates/mutation.ts`). Measured on `4a7fa85a`, with all mutants of `src/release/provenance.ts` and the mutants in the other release code that the hooks execute:

| File | `RuntimeError` |
| --- | --- |
| `src/release/assemble.ts` | 24 |
| `src/release/provenance.ts` | 10 |
| `src/release/common.ts`, `manifest.ts`, `startup-env.ts`, `tar.ts` | 0 |

The 10 are the same on the x64 laptop next to three other shards and on a Mac without other shards, so load is not the cause.

**What it blocks:** Every whole-scope measurement contains these two files, sharded or not. Until this ticket merges, the first complete sharded nightly, the activation of the PR sharding (`spec/superman-v0-corpus-sharding-activate`), Step C's baseline refresh and any other whole-scope refresh fail.

**Origin:** The three hooks came with PR #198 (`79a91790`, 22 December). Before, the tests built their fixtures themselves. The last whole-scope run, 50658491704 on 20 December, had no `RuntimeError`: it got as far as the timeout replay (ticket 106), which only starts after that check. PR #198 changed tests only, so its `g6-slow` was `n/a`.

**What proves it:** Only tests change, and no test is red on the base, so the Kind is `refactor`. The proof is a Stryker run over both files before and after (973 mutants, on `d86acb90` and on this change): the 34 errors become kills, no other result changes, and the three test files keep their 95 tests and their 547 `expect` calls.

**Alternatives not taken**

- **Building the fixture on first use inside a test.** It removes the errors too, but it loses two kills in `src/release/assemble.ts` (lines 276 and 295). Stryker then counts the fixture code as covered by the test that builds the fixture first, and does not run the later test that notices the mutant. With `prepareOnce` every test of the file still runs against it, and both mutants stay killed.
- **Configuration.** Stryker's Vitest runner has no option for this. A Vitest setup file or a custom runner would also turn real environment errors in other hooks into kills, and a change of `vitest.config.stryker.ts` moves `qualityInputsHash`, which needs the whole-scope refresh that is blocked.
- **Accepting `RuntimeError` in G6.** It would hide real errors. The refusal stays as strict as it is.

**Scope boundary:** `test/support/prepareOnce.ts`, its test `test/prepareOnce.test.ts`, the three test files above, and this ticket file. Unchanged: `src/**`, every protected path, `vitest.config*.ts`, `stryker.config.json`, and the three other files with a `beforeAll`:

- `test/gateCache.remote.process.test.ts`: its hook calls no product code in the test process, so no mutant is active there.
- `test/wiki.cli.test.ts` and `test/wiki.process.test.ts`: their hooks call only template functions, and none of those mutants ends in an error. Like the first file, they were already part of run 50658491704.

**Blocked by:** None

**Status:** resolved

**Kind:** refactor

- [x] `prepareOnce` has its own tests: a preparation that succeeds runs once for several tests, and one that throws or rejects makes each test fail with that same error.
- [x] The three files use `prepareOnce`, and none of them calls `beforeAll` directly. No assertion is removed or loosened, and each fixture is still built once per file.
- [x] The PR description records Stryker runs before and after on `src/release/provenance.ts` and `src/release/assemble.ts`: the 34 `RuntimeError` results are `Killed` afterwards, and no mutant that was killed before survives.
- [x] G9's refactor replay passes the suite at every commit.
- [x] No new prose comment is introduced (G13 passes) and no protected path changes.
- [x] `superman gate pre-commit` and `superman gate pre-pr` pass.

**Possible follow-up, not part of this ticket:** Nothing catches such a hook in a PR that changes only tests, because G6 measures changed source files. An Archgate rule could refuse a `beforeAll` in `test/**` that calls something imported from `src/`. It needs its own decision and a spec PR.
