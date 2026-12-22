# 24: Release and version tests carry no prose comment

**What to build:** An agent reading the release and version test suites finds no prose comment. Each prose comment's meaning is where the harvest record of `spec/comment-policy-burn-test-1` sends it: a single-behavior test case or `test.each` row with a title stating subject, condition and outcome, a descriptive helper or variable name, a `GLOSSARY.md` term, a why ADR, or one of the `WRK-017+` workaround ADRs landed in `spec/comment-policy-burn-test-1` (covering Deno 2.9.9 exit/panic handling and compile-tree collapsing, and macOS/Linux `codesign`/`readelf` tool facts under C49). A prose comment that only restated the code is gone. Behavior does not change and no assertion is removed or loosened. This is round 2's tracer slice: it takes the `test/` burn-down end to end on 8 files and 155 prose comments with zero open-PR overlap before tickets 25 to 33 start (spec *Burn-down*, *Round 2 (`test/`, C47–C49)*; C10, C15, C31, C35, C47 to C49; stories 27 to 30, 43, 45 and 47).

**Blocked by:** spec/comment-policy-burn-test-1

**Status:** ready-for-agent

**Kind:** refactor

**Protected-path follow-up:** None. G13 is already armed on `main` (PR #121, `f948c03b`), so this ticket PR removes its 8 entries from `.superman/comment-baselines.json` directly (C31; spec *Arming in parallel*), and zero mutation dispositions reference `test/` (story 46).

**Files:** eight baselined `test/` files. At `5870c90b` `.superman/comment-baselines.json` records 155 prose comments in them: `test/release-tree.test.ts` 17, `test/release.assemble.test.ts` 25, `test/release.compile.test.ts` 22, `test/release.conformance.test.ts` 38, `test/release.manifest.test.ts` 3, `test/release.platform-inspect.process.test.ts` 9, `test/release.provenance.test.ts` 19, `test/version.process.test.ts` 22. Under C48, `test/release.assemble.test.ts` stays in place as one of the six mixed-tier files not split in round 2, and no file in this ticket is renamed. At `5870c90b` none of them holds an example in a documentation comment, a fenced code block or an `@example` tag, so no example becomes a test (story 47).

- [ ] Every file of this ticket (all 8 paths above) measures 0 prose comments on the head, as `superman gate pre-pr --gate G13` measures it.
- [ ] Each removed prose comment's meaning is where `.scratch/comment-policy/harvest/test-1.md` sends it, or that record says the prose comment restated the code. The record names each prose comment or pure C10 scenario-label split at the commit it measured, and that commit stays the reference when the PR's base has moved on (spec *Per area*).
- [ ] Every multi-scenario test case the harvest record flags is split into one `test` case or named `test.each` row per scenario, and every rewritten title states subject, condition and outcome without naming an origin (such as a review round, finding ID, AC number or mutant campaign) (C10, C15; stories 27 to 29).
- [ ] If the harvest record marks any row *test (missing)*, each test the PR adds checks behavior the code already has, goes red once against a deliberately broken line and green on the real code, records both runs in the PR description, and never commits the broken line (C35; spec *Burn-down*, *Tests*).
- [ ] Behavior is unchanged: G9's refactor replay passes the full suite at every commit, G6 passes or is `n/a`, and no assertion is removed or loosened. Code review checks that no assertion is removed or loosened and that every split multi-scenario case keeps every assertion of the case it replaces (spec *Further Notes*, item 22).
- [ ] No prose comment is added anywhere: every file the PR changes measures at most as many prose comments on the head as on the base.
- [ ] Every file scoped by a `WRK-017+` workaround ADR landed in `spec/comment-policy-burn-test-1` (`test/version.process.test.ts`, `test/release.compile.test.ts`, `test/release.conformance.test.ts`, `test/release.platform-inspect.process.test.ts`, plus any other ADR-scoped file in the harvest) keeps its path intact, and `pnpm exec archgate check --strict` passes, the workaround ADR check included (spec *Per area*).
- [ ] Baselines (C31): the PR removes the 8 entries of these files from `.superman/comment-baselines.json`, lowers or removes the entry of any other file whose count it lowers, and passes G4 and G13.
- [ ] Mutation dispositions: zero dispositions are touched or reopened (none reference `test/`).
- [ ] The ticket PR sets `**Status:** resolved` on this ticket file.

**Mutation dispositions:** none. No disposition binds the bytes of any `test/` file (story 46). At `5870c90b` this command prints nothing:

```sh
jq -r '.dispositions[] | select((.file | startswith("test/")) or any(.assumptions[]?; .path | startswith("test/"))) | .file + " " + (.identity | tojson)' .superman/ci/mutation-dispositions.json
```

Start with `test/release.manifest.test.ts` (3 prose comments) to take the round-2 tracer path through the suite, G4, G9's refactor replay and G13 before burning down the remaining 7 files.
