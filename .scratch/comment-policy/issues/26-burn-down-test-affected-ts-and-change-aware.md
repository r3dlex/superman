# 26: Affected TypeScript and change-aware tests carry no prose comment

**What to build:** An agent reading the affected TypeScript-provider and change-aware test suites finds no prose comment, and `test/affected.tsProvider.hardening.test.ts` is renamed by behavior to `test/affected.tsProvider.resolutionAndProjects.test.ts` under C48. Each prose comment's meaning is where the harvest record of `spec/comment-policy-burn-test-2` sends it: a single-behavior test case or `test.each` row with a title stating subject, condition and outcome, a descriptive helper or variable name, a `GLOSSARY.md` term, a why ADR, or the `WRK-017+` workaround ADR landed in `spec/comment-policy-burn-test-2` for C41's `tsrs 0.20.1` tool facts in `test/changeAware.compilerProjects.test.ts` (C41, C49). A prose comment that only restated the code is gone. Behavior does not change and no assertion is removed or loosened. It starts once the round-2 tracer slice, ticket 24, and `spec/comment-policy-burn-test-2` have merged (spec *Burn-down*, *Round 2 (`test/`, C47–C49)*; C10, C15, C31, C35, C41, C47 to C49; stories 27 to 30, 43, 45 and 47).

**Blocked by:** 24, spec/comment-policy-burn-test-2

**Status:** ready-for-agent

**Kind:** refactor

**Protected-path follow-up:** None. G13 is already armed on `main` (PR #121, `f948c03b`), so this ticket PR removes its 11 entries from `.superman/comment-baselines.json` directly (C31; spec *Arming in parallel*), and zero mutation dispositions reference `test/` (story 46).

**Files:** eleven baselined `test/` files. At `5870c90b` `.superman/comment-baselines.json` records 335 prose comments in them: `test/affected.changeModel.test.ts` 6, `test/affected.gateAndMutation.test.ts` 17, `test/affected.providersAndTypecheck.test.ts` 1, `test/affected.tsProvider.hardening.test.ts` 97 (renamed to `test/affected.tsProvider.resolutionAndProjects.test.ts` under C48), `test/affected.tsProvider.test.ts` 11, `test/affected.tsProvider.unit.test.ts` 118, `test/affected.unit.test.ts` 33, `test/changeAware.compilerProjects.test.ts` 42, `test/changeAware.gateScopes.test.ts` 7, `test/changeAware.passReuse.test.ts` 2, `test/changeAware.scopePlan.test.ts` 1. Under C48, `.unit.test.ts` is kept as an accepted in-process topic (`test/affected.tsProvider.unit.test.ts` and `test/affected.unit.test.ts` keep their names). At `5870c90b` none of them holds an example in a documentation comment, a fenced code block or an `@example` tag, so no example becomes a test (story 47).

- [ ] Every file of this ticket (all 10 unchanged paths plus the renamed `test/affected.tsProvider.resolutionAndProjects.test.ts`) measures 0 prose comments on the head, as `superman gate pre-pr --gate G13` measures it.
- [ ] `test/affected.tsProvider.hardening.test.ts` is renamed to `test/affected.tsProvider.resolutionAndProjects.test.ts` (C48), its origin-based `describe` and `test` titles (such as `Finding`, `Nit`, `Round-2`, `Cross-review`, `Ticket 14`) are rewritten to state subject, condition and outcome, and the old path no longer exists.
- [ ] Each removed prose comment's meaning is where `.scratch/comment-policy/harvest/test-2.md` sends it, or that record says the prose comment restated the code. The record names each prose comment or pure C10 scenario-label split at the commit it measured, and that commit stays the reference when the PR's base has moved on (spec *Per area*).
- [ ] Every multi-scenario test case the harvest record flags is split into one `test` case or named `test.each` row per scenario, and every rewritten title states subject, condition and outcome without naming an origin (C10, C15; stories 27 to 29).
- [ ] If the harvest record marks any row *test (missing)*, each test the PR adds checks behavior the code already has, goes red once against a deliberately broken line and green on the real code, records both runs in the PR description, and never commits the broken line (C35; spec *Burn-down*, *Tests*).
- [ ] Behavior is unchanged: G9's refactor replay passes the full suite at every commit, G6 passes or is `n/a`, and no assertion is removed or loosened. Code review checks that no assertion is removed or loosened and that every split multi-scenario case keeps every assertion of the case it replaces (spec *Further Notes*, item 22).
- [ ] No prose comment is added anywhere: every file the PR changes measures at most as many prose comments on the head as on the base.
- [ ] Every file scoped by a `WRK-017+` workaround ADR landed in `spec/comment-policy-burn-test-2` (`test/changeAware.compilerProjects.test.ts`, plus any other ADR-scoped file in the harvest) keeps its path intact, and `pnpm exec archgate check --strict` passes, the workaround ADR check included (spec *Per area*).
- [ ] Baselines (C31): the PR removes the 11 entries of these files (including `test/affected.tsProvider.hardening.test.ts`, with `test/affected.tsProvider.resolutionAndProjects.test.ts` unlisted at 0 prose comments) from `.superman/comment-baselines.json`, lowers or removes the entry of any other file whose count it lowers, and passes G4 and G13.
- [ ] Mutation dispositions: zero dispositions are touched or reopened (none reference `test/`).
- [ ] The ticket PR sets `**Status:** resolved` on this ticket file.

**Mutation dispositions:** none. No disposition binds the bytes of any `test/` file (story 46). At `5870c90b` this command prints nothing:

```sh
jq -r '.dispositions[] | select((.file | startswith("test/")) or any(.assumptions[]?; .path | startswith("test/"))) | .file + " " + (.identity | tojson)' .superman/ci/mutation-dispositions.json
```

Start with `test/affected.tsProvider.hardening.test.ts` (97 prose comments, renamed to `test/affected.tsProvider.resolutionAndProjects.test.ts`) or `test/affected.tsProvider.unit.test.ts` (largest count at 118 prose comments).
