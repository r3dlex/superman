# 19: The mutation and quality files of `src/gates/` carry no prose comment

**What to build:** An agent reading the mutation and quality files of `src/gates/` finds no prose comment. Each prose comment's meaning is where the harvest record of `spec/comment-policy-burn-src-2` sends it: a name or a type, a test of one behavior, a `GLOSSARY.md` term, a why ADR or a workaround ADR. A prose comment that only restated the code is gone. Behavior does not change. This is the first half of `src/gates/`; ticket 20 holds the second, and no file is in both. It starts once the tracer slice, ticket 15, has merged (spec *Burn-down*; C30, C31, C35; stories 43, 45 and 47).

**Blocked by:** 15, spec/comment-policy-burn-src-2

**Status:** ready-for-agent

**Kind:** refactor

**Protected-path follow-up:** If this ticket merges while its base does not declare G13 for this repository, a spec-kind baseline PR removes the entries of its 9 files from `.superman/comment-baselines.json` after it, unless `spec/comment-policy-g13-arm` merges before that baseline PR, because the arming PR records every count as it then is. If the base declares G13, none: the ticket PR removes the entries itself (C31; spec *Arming in parallel*).

**Files:** nine files of `src/gates/`. At `0afa701c` `.superman/comment-baselines.json` records 107 prose comments in them, of the folder's 211: `mutation.ts` 31, `stageMutation.ts` 18, `stageQuality.ts` 15, `mutationScope.ts` 12, `qualityRecord.ts` 9, `broadAudit.ts` 6, `qualityPolicy.ts` 6, `coverage.ts` 5, `jscpd.ts` 5. The other files of `src/gates/` that the baseline file lists are ticket 20's; the files it does not list hold no prose comment. At `0afa701c` none of them holds an example in a documentation comment, a fenced code block or an `@example` tag, so no example becomes a test (story 47). The PR also changes the test files and adds the fixtures that `.scratch/comment-policy/harvest/src-2.md` names for the tests it adds; they are not files of this ticket, so they need not measure 0 prose comments, and they gain none.

- [ ] Every file of this ticket measures 0 prose comments on the head, as `pnpm exec archgate check --strict` measures it through SUP-011, or as `superman gate pre-pr --gate G13` measures it where the base declares G13.
- [ ] Each removed prose comment's meaning is where `.scratch/comment-policy/harvest/src-2.md` sends it, or that record says the prose comment restated the code. The record names each prose comment by file and line at the commit it measured, and that commit stays the reference when the PR's base has moved on (spec *Per area*).
- [ ] Each test the PR adds checks behavior the code already has. It goes red against a deliberately broken line of that code and green on the real code; the PR's description records both runs, and the broken line is never committed (C35; spec *Burn-down*, *Tests*).
- [ ] Behavior is unchanged: G9's refactor replay passes the full suite at every commit, G6 passes (deleting the three catch-only prose comments in `src/gates/stageMutation.ts` and `src/gates/stageQuality.ts` leaves modified `} catch {}` lines holding no selected mutant; the new test adds lines only in `test/ci.template.test.ts`, outside this ticket's files), and no behavior a test checks is dropped. Code review checks that no assertion is removed or loosened, and that a case split into one case per scenario keeps every assertion of the case it replaces.
- [ ] No prose comment is added anywhere: every file the PR changes measures at most as many prose comments on the head as on the base.
- [ ] A file the PR renames is a new file to SUP-011 and to G6: it holds no prose comment at its new path, and G6 measures it whole against the mutant budget (spec *Mutation*). A file or folder that a workaround ADR names as its scope is renamed, deleted or emptied only after the spec-kind PR that re-scopes that ADR (spec *Per area*), and `pnpm exec archgate check --strict` passes, the workaround ADR check included.
- [ ] Baselines follow the base the PR is tested against (C31; spec *Arming in parallel*). Where the base does not declare G13, so that `git show <base>:superman.config.json | jq -e '.gates.comments.enabled'` exits non-zero, `git diff --quiet <base>...HEAD -- .superman/comment-baselines.json` exits 0, and SUP-011 reports each of the 9 files as `fell to 0`, or, for a file the PR renames or deletes, as `no longer exists`. Where the base declares G13, the PR removes the 9 entries, lowers or removes the entry of every other file whose count it lowers, and G13 passes.
- [ ] The PR reopens no disposition beyond those the section below names: every disposition that matches its bound bytes at the base and names as an assumption path a file that `git diff --name-only <base>...HEAD` lists is one the section names (spec *Dispositions*).

**Mutation dispositions:** none. No disposition binds the bytes of these files, so the ticket reopens none (story 46). At `0afa701c` this command prints nothing:

```sh
jq -r '.dispositions[] | select((.file | IN("src/gates/broadAudit.ts", "src/gates/coverage.ts", "src/gates/jscpd.ts", "src/gates/mutation.ts", "src/gates/mutationScope.ts", "src/gates/qualityPolicy.ts", "src/gates/qualityRecord.ts", "src/gates/stageMutation.ts", "src/gates/stageQuality.ts")) or any(.assumptions[]?; .path | IN("src/gates/broadAudit.ts", "src/gates/coverage.ts", "src/gates/jscpd.ts", "src/gates/mutation.ts", "src/gates/mutationScope.ts", "src/gates/qualityPolicy.ts", "src/gates/qualityRecord.ts", "src/gates/stageMutation.ts", "src/gates/stageQuality.ts"))) | .file + " " + (.identity | tojson)' .superman/ci/mutation-dispositions.json
```

Start with `src/gates/mutation.ts`, the largest count at 31 prose comments.
