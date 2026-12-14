# 15: `src/mergeReady/`, `src/release/` and `src/hooks/` carry no prose comment

**What to build:** An agent reading `src/mergeReady/`, `src/release/` or `src/hooks/` finds no prose comment. Each prose comment's meaning is where the harvest record of `spec/comment-policy-burn-src-1` sends it: a name or a type, a test of one behavior, a `GLOSSARY.md` term, a why ADR or a workaround ADR. A prose comment that only restated the code is gone. Behavior does not change. This is round 1's tracer slice: it takes the burn-down end to end on 109 prose comments before the rest of `src/` starts (spec *Burn-down*; C30, C31; stories 43, 45 and 47).

**Blocked by:** spec/comment-policy-burn-src-1

**Status:** blocked

**Kind:** refactor

**Protected-path follow-up:** If this ticket merges while its base does not declare G13 for this repository, a spec-kind baseline PR removes the entries of its 24 files from `.superman/comment-baselines.json` after it, unless `spec/comment-policy-g13-arm` merges first, because that PR records every count as it then is (C31). Once G13 is declared here, none: the ticket PR removes the entries itself.

**Files:** every file under `src/mergeReady/`, `src/release/` and `src/hooks/`. At `a2ec162d` `.superman/comment-baselines.json` records 109 prose comments in 24 of them: `src/release/` 58 in 15 files, `src/mergeReady/` 45 in 8, `src/hooks/` 6 in 1.

- [ ] Every file under `src/mergeReady/`, `src/release/` and `src/hooks/` measures 0 prose comments on the head.
- [ ] Each removed prose comment's meaning is where `.scratch/comment-policy/harvest/src-1.md` sends it, or that record says the prose comment restated the code.
- [ ] An example in a removed documentation comment, a fenced code block or an `@example` tag, is an ordinary test in the same PR (story 47). At `a2ec162d` these files hold none.
- [ ] Behavior is unchanged: G9's refactor replay passes the full suite at every commit, G6 passes, no test case is deleted, and no assertion is removed or loosened.
- [ ] No prose comment is added anywhere: every file the PR changes measures at most as many prose comments on the head as on the base.
- [ ] A file the PR renames carries no prose comment at its new path, and `pnpm exec archgate check --strict` passes, the workaround ADR check included.
- [ ] Baselines follow the base the PR is tested against (C31). If that base does not declare G13 for this repository, the PR leaves `.superman/comment-baselines.json` unchanged and SUP-011 reports `fell to 0` for each of the 24 files. If it declares G13, the PR removes the 24 entries and G13 passes.
- [ ] The PR reopens no mutation disposition beyond those listed below: no file it changes outside this ticket's files is one that a disposition binds.

**Mutation dispositions:** none. No disposition binds the bytes of these files, so the ticket reopens none (story 46). On the base this command prints nothing:

```sh
jq -r '.dispositions[] | select(any(.assumptions[]; .path | test("^src/(mergeReady|release|hooks)/"))) | .file + " " + (.identity | tojson)' .superman/ci/mutation-dispositions.json
```

Start with `src/hooks/preCommit.ts`, 6 prose comments, one of them after code on line 148, and take it through the suite, SUP-011 and G9's refactor replay before the other 23 files.
