# 19: The mutation and quality files of `src/gates/` carry no prose comment

**What to build:** An agent reading the mutation and quality files of `src/gates/` finds no prose comment. Each prose comment's meaning is where the harvest record of `spec/comment-policy-burn-src-2` sends it: a name or a type, a test of one behavior, a `GLOSSARY.md` term, a why ADR or a workaround ADR. A prose comment that only restated the code is gone. Behavior does not change. This is the first half of `src/gates/`; ticket 20 holds the second, and no file is in both. It starts once the tracer slice, ticket 15, has merged (spec *Burn-down*; C30, C31; stories 43, 45 and 47).

**Blocked by:** 15, spec/comment-policy-burn-src-2

**Status:** blocked

**Kind:** refactor

**Protected-path follow-up:** If this ticket merges while its base does not declare G13 for this repository, a spec-kind baseline PR removes the entries of its 9 files from `.superman/comment-baselines.json` after it, unless `spec/comment-policy-g13-arm` merges first, because that PR records every count as it then is (C31). Once G13 is declared here, none: the ticket PR removes the entries itself.

**Files:** nine files of `src/gates/`. At `a2ec162d` `.superman/comment-baselines.json` records 107 prose comments in them, of the folder's 211: `mutation.ts` 31, `stageMutation.ts` 18, `stageQuality.ts` 15, `mutationScope.ts` 12, `qualityRecord.ts` 9, `broadAudit.ts` 6, `qualityPolicy.ts` 6, `coverage.ts` 5, `jscpd.ts` 5. The other files of `src/gates/` that the baseline file lists are ticket 20's; the files it does not list hold no prose comment.

- [ ] The nine files measure 0 prose comments on the head.
- [ ] Each removed prose comment's meaning is where `.scratch/comment-policy/harvest/src-2.md` sends it, or that record says the prose comment restated the code.
- [ ] An example in a removed documentation comment, a fenced code block or an `@example` tag, is an ordinary test in the same PR (story 47). At `a2ec162d` these files hold none.
- [ ] Behavior is unchanged: G9's refactor replay passes the full suite at every commit, G6 passes, no test case is deleted, and no assertion is removed or loosened.
- [ ] No prose comment is added anywhere: every file the PR changes measures at most as many prose comments on the head as on the base.
- [ ] A file the PR renames carries no prose comment at its new path, and `pnpm exec archgate check --strict` passes, the workaround ADR check included.
- [ ] Baselines follow the base the PR is tested against (C31). If that base does not declare G13 for this repository, the PR leaves `.superman/comment-baselines.json` unchanged and SUP-011 reports `fell to 0` for each of the 9 files. If it declares G13, the PR removes the 9 entries and G13 passes.
- [ ] The PR reopens no mutation disposition beyond those listed below: no file it changes outside this ticket's files is one that a disposition binds.

**Mutation dispositions:** none. No disposition binds the bytes of these files, so the ticket reopens none (story 46). On the base this command prints nothing:

```sh
jq -r '.dispositions[] | select(any(.assumptions[]; .path | IN("src/gates/broadAudit.ts", "src/gates/coverage.ts", "src/gates/jscpd.ts", "src/gates/mutation.ts", "src/gates/mutationScope.ts", "src/gates/qualityPolicy.ts", "src/gates/qualityRecord.ts", "src/gates/stageMutation.ts", "src/gates/stageQuality.ts"))) | .file + " " + (.identity | tojson)' .superman/ci/mutation-dispositions.json
```

Start with `src/gates/mutation.ts`, the largest count at 31 prose comments.
