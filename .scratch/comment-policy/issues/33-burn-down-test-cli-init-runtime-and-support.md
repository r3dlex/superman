# 33: CLI, init, runtime and test-support files carry no prose comment

**What to build:** An agent reading the CLI, claim, config, doctor, exec, git, hook, init, main, next, pr-open, provision, receipt, runtime, templates and `test/support/` files finds no prose comment, and `test/init.hardening.test.ts` is renamed by behavior to `test/init.validation.test.ts` under C48. Each prose comment's meaning is where the harvest record of `spec/comment-policy-burn-test-2` sends it: a single-behavior test case or `test.each` row with a title stating subject, condition and outcome, a descriptive helper or variable name, a `GLOSSARY.md` term, a why ADR, or the `WRK-017+` workaround ADR landed in `spec/comment-policy-burn-test-2` for `test/support/execHost.ts`'s G9 base-replay constraint (C49). A prose comment that only restated the code is gone. Behavior does not change and no assertion is removed or loosened. It starts once the round-2 tracer slice, ticket 24, and `spec/comment-policy-burn-test-2` have merged (spec *Burn-down*, *Round 2 (`test/`, C47–C49)*; C10, C15, C31, C35, C47 to C49; stories 27 to 30, 43, 45 and 47).

**Blocked by:** 24, spec/comment-policy-burn-test-2

**Status:** ready-for-agent

**Kind:** refactor

**Protected-path follow-up:** None. G13 is already armed on `main` (PR #121, `f948c03b`), so this ticket PR removes its 25 entries from `.superman/comment-baselines.json` directly (C31; spec *Arming in parallel*), and zero mutation dispositions reference `test/` (story 46).

**Files:** twenty-five baselined `test/` files (twenty test suites and five `test/support/` helpers). At `5870c90b` `.superman/comment-baselines.json` records 138 prose comments in them: `test/ci.template.test.ts` 5, `test/claim.test.ts` 23, `test/cli.test.ts` 8, `test/config.test.ts` 3, `test/doctor.elixir.test.ts` 6, `test/doctor.test.ts` 5, `test/exec.test.ts` 7, `test/git.test.ts` 2, `test/hook.precommit.test.ts` 5, `test/init.complete.test.ts` 6, `test/init.hardening.test.ts` 3 (renamed to `test/init.validation.test.ts` under C48), `test/init.mutation.test.ts` 4, `test/init.test.ts` 1, `test/main.test.ts` 4, `test/next.test.ts` 2, `test/pr.open.test.ts` 6, `test/provision.test.ts` 2, `test/receipt.ci.test.ts` 2, `test/runtime.test.ts` 21, `test/templates.test.ts` 3, `test/support/affectedEnv.ts` 2, `test/support/changeModel.ts` 3, `test/support/execHost.ts` 7, `test/support/gateRepo.ts` 6, `test/support/git.ts` 2. Under C48, `test/claim.test.ts` and `test/init.complete.test.ts` stay in place as two of the six mixed-tier files not split in round 2. At `5870c90b` none of them holds an example in a documentation comment, a fenced code block or an `@example` tag, so no example becomes a test (story 47).

- [ ] Every file of this ticket (all 24 unchanged paths plus the renamed `test/init.validation.test.ts`) measures 0 prose comments on the head, as `superman gate pre-pr --gate G13` measures it.
- [ ] `test/init.hardening.test.ts` is renamed to `test/init.validation.test.ts` (C48), its multi-scenario `.npmrc` case is split per C10, and the old path no longer exists.
- [ ] All five `test/support/` helpers (`affectedEnv.ts`, `changeModel.ts`, `execHost.ts`, `gateRepo.ts`, `git.ts`) keep their exported APIs intact so no test suite outside this ticket breaks, and `test/support/execHost.ts` preserves its G9 base-replay independence (no import of `src/toolEnv.ts`; C49).
- [ ] Each removed prose comment's meaning is where `.scratch/comment-policy/harvest/test-2.md` sends it, or that record says the prose comment restated the code. The record names each prose comment or pure C10 scenario-label split at the commit it measured, and that commit stays the reference when the PR's base has moved on (spec *Per area*).
- [ ] Every multi-scenario test case the harvest record flags is split into one `test` case or named `test.each` row per scenario, and every rewritten title states subject, condition and outcome without naming an origin (C10, C15; stories 27 to 29).
- [ ] If the harvest record marks any row *test (missing)*, each test the PR adds checks behavior the code already has, goes red once against a deliberately broken line and green on the real code, records both runs in the PR description, and never commits the broken line (C35; spec *Burn-down*, *Tests*).
- [ ] Behavior is unchanged: G9's refactor replay passes the full suite at every commit, G6 passes or is `n/a`, and no assertion is removed or loosened. Code review checks that no assertion is removed or loosened and that every split multi-scenario case keeps every assertion of the case it replaces (spec *Further Notes*, item 22).
- [ ] No prose comment is added anywhere: every file the PR changes measures at most as many prose comments on the head as on the base.
- [ ] Every file scoped by a `WRK-017+` workaround ADR landed in `spec/comment-policy-burn-test-2` (`test/support/execHost.ts`, plus any other ADR-scoped file in the harvest) keeps its path intact, and `pnpm exec archgate check --strict` passes, the workaround ADR check included (spec *Per area*).
- [ ] Baselines (C31): the PR removes the 25 entries of these files (including `test/init.hardening.test.ts`, with `test/init.validation.test.ts` unlisted at 0 prose comments) from `.superman/comment-baselines.json`, lowers or removes the entry of any other file whose count it lowers, and passes G4 and G13.
- [ ] Mutation dispositions: zero dispositions are touched or reopened (none reference `test/`).
- [ ] The ticket PR sets `**Status:** resolved` on this ticket file.

**Mutation dispositions:** none. No disposition binds the bytes of any `test/` file (story 46). At `5870c90b` this command prints nothing:

```sh
jq -r '.dispositions[] | select((.file | startswith("test/")) or any(.assumptions[]?; .path | startswith("test/"))) | .file + " " + (.identity | tojson)' .superman/ci/mutation-dispositions.json
```

Start with `test/init.hardening.test.ts` (3 prose comments, renamed to `test/init.validation.test.ts`) and `test/support/execHost.ts` (7 prose comments), then `test/claim.test.ts` (largest count at 23 prose comments).
