# 17: `src/templates/` and the top level of `src/` carry no prose comment

**What to build:** An agent reading `src/templates/` or a file directly under `src/` finds no prose comment, except in `git.ts`, `diff.ts`, `forge.ts` and `glob.ts`, which are ticket 18's. Each prose comment's meaning is where the harvest record of `spec/comment-policy-burn-src-2` sends it: a name or a type, a test of one behavior, a `GLOSSARY.md` term, a why ADR or a workaround ADR. A prose comment that only restated the code is gone. Behavior does not change. It starts once the tracer slice, ticket 15, has merged (spec *Burn-down*; C30, C31; stories 43, 45, 46 and 47).

**Blocked by:** 15, spec/comment-policy-burn-src-2

**Status:** blocked

**Kind:** refactor

**Protected-path follow-up:** If this ticket merges while its base does not declare G13 for this repository, a spec-kind baseline PR removes the entries of its 43 files from `.superman/comment-baselines.json` after it, unless `spec/comment-policy-g13-arm` merges first, because that PR records every count as it then is (C31); once G13 is declared here, the ticket PR removes them itself. A spec-kind PR refreshes the disposition below after this ticket merges. `src/commands/init.ts` owns it, so ticket 20 reopens it too, and a PR that changes `.superman/ci/mutation-dispositions.json` may leave no disposition with a stale assumption (`src/gates/gateRunner.ts`, `src/gates/inventories.ts`), so any such PR rebinds it.

**Files:** every file under `src/templates/` and every file directly under `src/` except `src/git.ts`, `src/diff.ts`, `src/forge.ts` and `src/glob.ts`. At `a2ec162d` `.superman/comment-baselines.json` records 256 prose comments in 43 of them: `templates/` 27 in 9 files and the top level 229 in 34. By file: `audit.ts` 16, `canonicalJson.ts` 1, `claim.ts` 5, `claimRecord.ts` 4, `cli.ts` 3, `codegraph.ts` 16, `codegraphProbe.ts` 9, `config.ts` 8, `doctor.ts` 8, `exec.ts` 12, `harness.ts` 4, `identity.ts` 7, `json.ts` 2, `lefthookPaths.ts` 3, `line.ts` 1, `load.ts` 3, `lock.ts` 2, `main.ts` 3, `merge-ready.ts` 34, `next.ts` 3, `pr.ts` 5, `provision.ts` 2, `receipt.ts` 13, `release-tree.ts` 4, `remote.ts` 3, `repoConfig.ts` 1, `runTool.ts` 7, `runtime.ts` 11, `schema.ts` 4, `skills-policy.ts` 3, `skills.ts` 5, `tickets.ts` 6, `toolEnv.ts` 1, `vault.ts` 20, `templates/agents.ts` 4, `templates/ci.ts` 5, `templates/config.ts` 1, `templates/gen001.ts` 1, `templates/identity.ts` 4, `templates/lefthook.ts` 4, `templates/lock.ts` 1, `templates/runtime.ts` 6, `templates/vault.ts` 1.

- [ ] Every file of this ticket measures 0 prose comments on the head.
- [ ] Each removed prose comment's meaning is where `.scratch/comment-policy/harvest/src-2.md` sends it, or that record says the prose comment restated the code.
- [ ] An example in a removed documentation comment, a fenced code block or an `@example` tag, is an ordinary test in the same PR (story 47). At `a2ec162d` these files hold none.
- [ ] Behavior is unchanged: G9's refactor replay passes the full suite at every commit, G6 passes, no test case is deleted, and no assertion is removed or loosened.
- [ ] No prose comment is added anywhere: every file the PR changes measures at most as many prose comments on the head as on the base.
- [ ] A file the PR renames carries no prose comment at its new path, and `pnpm exec archgate check --strict` passes, the workaround ADR check included.
- [ ] Baselines follow the base the PR is tested against (C31). If that base does not declare G13 for this repository, the PR leaves `.superman/comment-baselines.json` unchanged and SUP-011 reports `fell to 0` for each of the 43 files. If it declares G13, the PR removes the 43 entries and G13 passes.
- [ ] The PR reopens no mutation disposition beyond the one listed below: no file it changes outside this ticket's files is one that a disposition binds.

**Mutation dispositions:** one (story 46). It belongs to `src/commands/init.ts` and also binds the bytes of `src/canonicalJson.ts`, `src/receipt.ts`, `src/templates/config.ts`, `src/templates/lock.ts` and `src/templates/runtime.ts`. It was already reopened at `a2ec162d`, where the bytes of `src/commands/init.ts`, `src/receipt.ts` and the three templates no longer match it. On the base this command prints it:

```sh
jq -r '.dispositions[] | select(any(.assumptions[]; .path | (test("^src/templates/") or test("^src/[^/]+$")) and (IN("src/git.ts", "src/diff.ts", "src/forge.ts", "src/glob.ts") | not))) | .file + " " + (.identity | tojson)' .superman/ci/mutation-dispositions.json
```

```text
src/commands/init.ts "ConditionalExpression:function:ccc29fb9577d7a4f48b1566330bc543c3012262b7154dc076ea0eb2e80c538ff+362:!isRecord(left)->false"
```

Start with `src/merge-ready.ts`, the largest count at 34 prose comments.
