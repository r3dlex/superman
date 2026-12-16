# 17: `src/templates/` and the top level of `src/` carry no prose comment

**What to build:** An agent reading `src/templates/` or a file directly under `src/` finds no prose comment, except in `git.ts`, `diff.ts`, `forge.ts` and `glob.ts`, which are ticket 18's. Each prose comment's meaning is where the harvest record of `spec/comment-policy-burn-src-2` sends it: a name or a type, a test of one behavior, a `GLOSSARY.md` term, a why ADR or a workaround ADR. A prose comment that only restated the code is gone. Behavior does not change. It starts once the tracer slice, ticket 15, has merged (spec *Burn-down*; C30, C31, C34, C35; stories 43, 45, 46 and 47).

**Blocked by:** 15, spec/comment-policy-burn-src-2

**Status:** blocked

**Kind:** refactor

**Protected-path follow-up:** If this ticket merges while its base does not declare G13 for this repository, a spec-kind baseline PR removes the entries of its 43 files from `.superman/comment-baselines.json` after it, unless `spec/comment-policy-g13-arm` merges before that baseline PR, because the arming PR records every count as it then is. If the base declares G13, none: the ticket PR removes the entries itself (C31; spec *Arming in parallel*). After tickets 17, 18 and 20 have merged, `spec/comment-policy-burn-src-dispositions` refreshes every disposition then stale, those below included (C34; spec *Dispositions*).

**Files:** every file under `src/templates/` and every file directly under `src/` except `src/git.ts`, `src/diff.ts`, `src/forge.ts` and `src/glob.ts`. At `0afa701c` `.superman/comment-baselines.json` records 256 prose comments in 43 of them: `templates/` 27 in 9 files and the top level 229 in 34. By file: `audit.ts` 16, `canonicalJson.ts` 1, `claim.ts` 5, `claimRecord.ts` 4, `cli.ts` 3, `codegraph.ts` 16, `codegraphProbe.ts` 9, `config.ts` 8, `doctor.ts` 8, `exec.ts` 12, `harness.ts` 4, `identity.ts` 7, `json.ts` 2, `lefthookPaths.ts` 3, `line.ts` 1, `load.ts` 3, `lock.ts` 2, `main.ts` 3, `merge-ready.ts` 34, `next.ts` 3, `pr.ts` 5, `provision.ts` 2, `receipt.ts` 13, `release-tree.ts` 4, `remote.ts` 3, `repoConfig.ts` 1, `runTool.ts` 7, `runtime.ts` 11, `schema.ts` 4, `skills-policy.ts` 3, `skills.ts` 5, `tickets.ts` 6, `toolEnv.ts` 1, `vault.ts` 20, `templates/agents.ts` 4, `templates/ci.ts` 5, `templates/config.ts` 1, `templates/gen001.ts` 1, `templates/identity.ts` 4, `templates/lefthook.ts` 4, `templates/lock.ts` 1, `templates/runtime.ts` 6, `templates/vault.ts` 1. At `0afa701c` none of them holds an example in a documentation comment, a fenced code block or an `@example` tag, so no example becomes a test (story 47). The PR also changes the test files and adds the fixtures that `.scratch/comment-policy/harvest/src-2.md` names for the tests it adds; they are not files of this ticket, so they need not measure 0 prose comments, and they gain none.

- [ ] Every file of this ticket measures 0 prose comments on the head, as `pnpm exec archgate check --strict` measures it through SUP-011, or as `superman gate pre-pr --gate G13` measures it where the base declares G13.
- [ ] Each removed prose comment's meaning is where `.scratch/comment-policy/harvest/src-2.md` sends it, or that record says the prose comment restated the code. The record names each prose comment by file and line at the commit it measured, and that commit stays the reference when the PR's base has moved on (spec *Per area*).
- [ ] Each test the PR adds checks behavior the code already has. It goes red against a deliberately broken line of that code and green on the real code; the PR's description records both runs, and the broken line is never committed (C35; spec *Burn-down*, *Tests*).
- [ ] Behavior is unchanged: G9's refactor replay passes the full suite at every commit, G6 passes or is `n/a` for a change that adds no line, and no behavior a test checks is dropped. Code review checks that no assertion is removed or loosened, and that a case split into one case per scenario keeps every assertion of the case it replaces.
- [ ] No prose comment is added anywhere: every file the PR changes measures at most as many prose comments on the head as on the base.
- [ ] A file the PR renames is a new file to SUP-011 and to G6: it holds no prose comment at its new path, and G6 measures it whole against the mutant budget (spec *Mutation*). A file or folder that a workaround ADR names as its scope is renamed, deleted or emptied only after the spec-kind PR that re-scopes that ADR (spec *Per area*), and `pnpm exec archgate check --strict` passes, the workaround ADR check included.
- [ ] Baselines follow the base the PR is tested against (C31; spec *Arming in parallel*). Where the base does not declare G13, so that `git show <base>:superman.config.json | jq -e '.gates.comments.enabled'` exits non-zero, `git diff --quiet <base>...HEAD -- .superman/comment-baselines.json` exits 0, and SUP-011 reports each of the 43 files as `fell to 0`, or, for a file the PR renames or deletes, as `no longer exists`. Where the base declares G13, the PR removes the 43 entries, lowers or removes the entry of every other file whose count it lowers, and G13 passes.
- [ ] The PR reopens no disposition beyond those the section below names: every disposition that matches its bound bytes at the base and names as an assumption path a file that `git diff --name-only <base>...HEAD` lists is one the section names (spec *Dispositions*).
- [ ] The PR renames and deletes no file that a disposition printed below names as its `file` or as an assumption path. G6 measures a path absent at the base as a new file and a disposition matches on file and identity, so the file's mutants would lose their dispositions, and a disposition whose file or assumption path is missing fails G4 on every later spec-kind PR (spec *Dispositions*).

**Mutation dispositions:** one (story 46). It belongs to `src/commands/init.ts` and also binds the bytes of `src/canonicalJson.ts`, `src/receipt.ts`, `src/templates/config.ts`, `src/templates/lock.ts` and `src/templates/runtime.ts`. It was already reopened at `0afa701c`, where the bytes of `src/commands/init.ts`, `src/receipt.ts` and the three templates no longer match it. At `0afa701c` this command prints it:

```sh
jq -r '.dispositions[] | select(any(.assumptions[]; .path | (test("^src/templates/") or test("^src/[^/]+$")) and (IN("src/git.ts", "src/diff.ts", "src/forge.ts", "src/glob.ts") | not))) | .file + " " + (.identity | tojson)' .superman/ci/mutation-dispositions.json
```

```text
src/commands/init.ts "ConditionalExpression:function:ccc29fb9577d7a4f48b1566330bc543c3012262b7154dc076ea0eb2e80c538ff+362:!isRecord(left)->false"
```

Start with `src/merge-ready.ts`, the largest count at 34 prose comments.
