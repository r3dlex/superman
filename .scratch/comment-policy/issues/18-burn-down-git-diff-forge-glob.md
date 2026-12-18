# 18: `src/git.ts`, `src/diff.ts`, `src/forge.ts` and `src/glob.ts` carry no prose comment

**What to build:** An agent reading `src/git.ts`, `src/diff.ts`, `src/forge.ts` or `src/glob.ts` finds no prose comment. Each prose comment's meaning is where the harvest record of `spec/comment-policy-burn-src-2` sends it: a name or a type, a test of one behavior, a `GLOSSARY.md` term, a why ADR or a workaround ADR. A prose comment that only restated the code is gone. Behavior does not change. These four files are a ticket of their own because 31 mutation dispositions belong to them. It starts once the tracer slice, ticket 15, has merged (spec *Burn-down*; C30, C31, C34, C35; stories 43, 45, 46 and 47).

**Blocked by:** 15, spec/comment-policy-burn-src-2

**Status:** ready-for-agent

**Kind:** refactor

**Protected-path follow-up:** If this ticket merges while its base does not declare G13 for this repository, a spec-kind baseline PR removes the entries of its 4 files from `.superman/comment-baselines.json` after it, unless `spec/comment-policy-g13-arm` merges before that baseline PR, because the arming PR records every count as it then is. If the base declares G13, none: the ticket PR removes the entries itself (C31; spec *Arming in parallel*). After tickets 17, 18 and 20 have merged, `spec/comment-policy-burn-src-dispositions` refreshes every disposition then stale, those below included (C34; spec *Dispositions*).

**Files:** `src/git.ts`, `src/diff.ts`, `src/forge.ts` and `src/glob.ts`. At `0afa701c` `.superman/comment-baselines.json` records 30 prose comments in them: `src/forge.ts` 20, `src/glob.ts` 5, `src/git.ts` 4, `src/diff.ts` 1. At `0afa701c` none of them holds an example in a documentation comment, a fenced code block or an `@example` tag, so no example becomes a test (story 47). The PR also changes the test files and adds the fixtures that `.scratch/comment-policy/harvest/src-2.md` names for the tests it adds; they are not files of this ticket, so they need not measure 0 prose comments, and they gain none.

- [ ] Every file of this ticket measures 0 prose comments on the head, as `pnpm exec archgate check --strict` measures it through SUP-011, or as `superman gate pre-pr --gate G13` measures it where the base declares G13.
- [ ] Each removed prose comment's meaning is where `.scratch/comment-policy/harvest/src-2.md` sends it, or that record says the prose comment restated the code. The record names each prose comment by file and line at the commit it measured, and that commit stays the reference when the PR's base has moved on (spec *Per area*).
- [ ] Each test the PR adds checks behavior the code already has. It goes red against a deliberately broken line of that code and green on the real code; the PR's description records both runs, and the broken line is never committed (C35; spec *Burn-down*, *Tests*).
- [ ] Behavior is unchanged: G9's refactor replay passes the full suite at every commit, G6 passes (deleting the catch-only prose comment in `src/forge.ts` leaves one modified `} catch {}` line holding no selected mutant; the four new tests add lines only in `test/`, outside this ticket's files), and no behavior a test checks is dropped. Code review checks that no assertion is removed or loosened, and that a case split into one case per scenario keeps every assertion of the case it replaces.
- [ ] No prose comment is added anywhere: every file the PR changes measures at most as many prose comments on the head as on the base.
- [ ] A file the PR renames is a new file to SUP-011 and to G6: it holds no prose comment at its new path, and G6 measures it whole against the mutant budget (spec *Mutation*). A file or folder that a workaround ADR names as its scope is renamed, deleted or emptied only after the spec-kind PR that re-scopes that ADR (spec *Per area*), and `pnpm exec archgate check --strict` passes, the workaround ADR check included.
- [ ] Baselines follow the base the PR is tested against (C31; spec *Arming in parallel*). Where the base does not declare G13, so that `git show <base>:superman.config.json | jq -e '.gates.comments.enabled'` exits non-zero, `git diff --quiet <base>...HEAD -- .superman/comment-baselines.json` exits 0, and SUP-011 reports each of the 4 files as `fell to 0`, or, for a file the PR renames or deletes, as `no longer exists`. Where the base declares G13, the PR removes the 4 entries, lowers or removes the entry of every other file whose count it lowers, and G13 passes.
- [ ] The PR reopens no disposition beyond those the section below names: every disposition that matches its bound bytes at the base and names as an assumption path a file that `git diff --name-only <base>...HEAD` lists is one the section names (spec *Dispositions*).
- [ ] The PR renames and deletes no file that a disposition printed below names as its `file` or as an assumption path. G6 measures a path absent at the base as a new file and a disposition matches on file and identity, so the file's mutants would lose their dispositions, and a disposition whose file or assumption path is missing fails G4 on every later spec-kind PR (spec *Dispositions*).
- [ ] G6 keeps passing because the PR changes no line that holds a mutant one of the dispositions below covers. Such a mutant on an added or modified line enters G6's pull-request selection, survives or times out as its disposition records, and blocks the PR until a reviewed disposition resolves it, which a ticket PR cannot add (v0 spec §5.3). Each identity names the mutator, the outermost enclosing function or statement by the sha256 of its source, the mutant's offset in it, and the original and replacement text, which locate its line.

**Mutation dispositions:** 33 (story 46): the 31 that belong to these four files, and two of `src/gates/protectedFields.ts` that also bind the bytes of `src/git.ts`. At `0afa701c` this command prints all 33:

```sh
jq -r '.dispositions[] | select((.file | IN("src/git.ts", "src/diff.ts", "src/forge.ts", "src/glob.ts")) or any(.assumptions[]?; .path | IN("src/git.ts", "src/diff.ts", "src/forge.ts", "src/glob.ts"))) | .file + " " + (.identity | tojson)' .superman/ci/mutation-dispositions.json
```

This ticket reopens 23 of them, which match their bound bytes at `0afa701c` (after PR #90 merged at `847278be`, changing `src/git.ts`, the 11 `src/git.ts` entries below are already reopened on `main`, leaving the 11 `src/diff.ts` entries and 1 `src/glob.ts` entry — 12 in all — newly reopened by this ticket):

```text
src/diff.ts "BlockStatement:function:0fae60910ba052b120962fd5f74dde92296a8a71b2950e589bfdc16f955617ac+485:{\n    suffix++;\n  }->{}"
src/diff.ts "ConditionalExpression:function:0fae60910ba052b120962fd5f74dde92296a8a71b2950e589bfdc16f955617ac+215:prefix < left.length && prefix < right.length->true"
src/diff.ts "ConditionalExpression:function:0fae60910ba052b120962fd5f74dde92296a8a71b2950e589bfdc16f955617ac+215:prefix < left.length->true"
src/diff.ts "ConditionalExpression:function:0fae60910ba052b120962fd5f74dde92296a8a71b2950e589bfdc16f955617ac+239:prefix < right.length->true"
src/diff.ts "EqualityOperator:function:0fae60910ba052b120962fd5f74dde92296a8a71b2950e589bfdc16f955617ac+215:prefix < left.length->prefix <= left.length"
src/diff.ts "EqualityOperator:function:0fae60910ba052b120962fd5f74dde92296a8a71b2950e589bfdc16f955617ac+239:prefix < right.length->prefix <= right.length"
src/diff.ts "LogicalOperator:function:0fae60910ba052b120962fd5f74dde92296a8a71b2950e589bfdc16f955617ac+215:prefix < left.length && prefix < right.length && left[prefix] === right[prefix]->prefix < left.length && prefix < right.length || left[prefix] === right[prefix]"
src/diff.ts "LogicalOperator:function:0fae60910ba052b120962fd5f74dde92296a8a71b2950e589bfdc16f955617ac+215:prefix < left.length && prefix < right.length->prefix < left.length || prefix < right.length"
src/diff.ts "LogicalOperator:function:0fae60910ba052b120962fd5f74dde92296a8a71b2950e589bfdc16f955617ac+338:suffix < left.length - prefix &&\n    suffix < right.length - prefix &&\n    left[left.length - 1 - suffix] === right[right.length - 1 - suffix]->suffix < left.length - prefix && suffix < right.length - prefix || left[left.length - 1 - suffix] === right[right.length - 1 - suffix]"
src/diff.ts "UpdateOperator:function:0fae60910ba052b120962fd5f74dde92296a8a71b2950e589bfdc16f955617ac+296:prefix++->prefix--"
src/diff.ts "UpdateOperator:function:0fae60910ba052b120962fd5f74dde92296a8a71b2950e589bfdc16f955617ac+491:suffix++->suffix--"
src/git.ts "ArithmeticOperator:function:0912a9f97ec4fda37f3e224b19ff4417781fb09fb690d84e15abe338d3d0da4e+343:index + 1->index - 1"
src/git.ts "AssignmentOperator:function:0912a9f97ec4fda37f3e224b19ff4417781fb09fb690d84e15abe338d3d0da4e+371:index += 2->index -= 2"
src/git.ts "ConditionalExpression:function:0912a9f97ec4fda37f3e224b19ff4417781fb09fb690d84e15abe338d3d0da4e+476:path === undefined->false"
src/git.ts "ConditionalExpression:function:8d11e00073bcef201a907d9074bfbc5b0991b9ea043a8a054b15386007506989+154:!record->false"
src/git.ts "ConditionalExpression:function:8e5d0343f1411705676f2c82babb2e22ec762f33499d61762b00ab5f39ede8e2+176:!record->false"
src/git.ts "ConditionalExpression:function:dcc3ab1fff84b3d1a821ff56ee41b88878ec0487b14113420b6a5dd3d75c01c7+177:!fact.ok->false"
src/git.ts "EqualityOperator:function:0912a9f97ec4fda37f3e224b19ff4417781fb09fb690d84e15abe338d3d0da4e+343:index + 1 < records.length->index + 1 <= records.length"
src/git.ts "EqualityOperator:function:8d11e00073bcef201a907d9074bfbc5b0991b9ea043a8a054b15386007506989+219:tab < 0->tab <= 0"
src/git.ts "EqualityOperator:function:8e5d0343f1411705676f2c82babb2e22ec762f33499d61762b00ab5f39ede8e2+241:tab < 0->tab <= 0"
src/git.ts "Regex:function:8d11e00073bcef201a907d9074bfbc5b0991b9ea043a8a054b15386007506989+412:/^100(?:644|755)$/u->/100(?:644|755)$/u"
src/git.ts "Regex:function:8d11e00073bcef201a907d9074bfbc5b0991b9ea043a8a054b15386007506989+412:/^100(?:644|755)$/u->/^100(?:644|755)/u"
src/glob.ts "AssignmentOperator:function:25361c550fa2e4c3ebbce508d2fcb7d7fb924a1e29a3572593cbe43f7d693deb+224:index += 1->index -= 1"
```

The other 10 were already reopened at `0afa701c`: the four of `src/forge.ts` by its own bytes, four of `src/git.ts` by the bytes of `.superman/ci/bootstrap.json`, and the two of `src/gates/protectedFields.ts` by that file's bytes:

```text
src/forge.ts "BlockStatement:function:a1ab2cf6e95a69e9f260e9b0484b12f492af3ff410d3bfa1600f84c893edbe07+162:{\n    const match = HEADER_BREAK.exec(rest);\n    if (!match) throw new ToolFailure(`cannot parse ${what}`);\n    headers = rest.slice(0, match.index);\n    rest = rest.slice(match.index + match[0].length);\n  }->{}"
src/forge.ts "BlockStatement:statement:037155d8f8ef75566f332e2e8ce99c7b24f4f4c76b323f7e8ea0d7066078fed7+317:{\n    const key = new URL(target, `${API_ORIGIN}/`).href;\n    if (visited.has(key) || visited.size >= MAX_PAGES) {\n      throw new ToolFailure(`pagination loop or limit while reading ${what}`);\n    }\n    visited.add(key);\n    const page: { items: T[]; next: string | undefined } = await fetchLinkedPage<T>(context, target, what);\n    all.push(...page.items);\n    if (page.items.length === 0) break;\n    const lastMs = Date.parse(timestamp(page.items[page.items.length - 1] as T) ?? \"\");\n    if (lastMs < sinceMs) break;\n    target = page.next;\n  }->{}"
src/forge.ts "MethodExpression:function:a1ab2cf6e95a69e9f260e9b0484b12f492af3ff410d3bfa1600f84c893edbe07+284:rest.slice(0, match.index)->rest"
src/forge.ts "MethodExpression:function:a1ab2cf6e95a69e9f260e9b0484b12f492af3ff410d3bfa1600f84c893edbe07+323:rest.slice(match.index + match[0].length)->rest"
src/gates/protectedFields.ts "Regex:statement:d2e0c97c365734186b6c2f783ab4e92c79b5bbefbe6ce6c23a0d46767a99f7ad+21:/^100(?:644|755)$/u->/100(?:644|755)$/u"
src/gates/protectedFields.ts "Regex:statement:d2e0c97c365734186b6c2f783ab4e92c79b5bbefbe6ce6c23a0d46767a99f7ad+21:/^100(?:644|755)$/u->/^100(?:644|755)/u"
src/git.ts "ConditionalExpression:function:0912a9f97ec4fda37f3e224b19ff4417781fb09fb690d84e15abe338d3d0da4e+652:left.path > right.path->false"
src/git.ts "ConditionalExpression:function:0912a9f97ec4fda37f3e224b19ff4417781fb09fb690d84e15abe338d3d0da4e+652:left.path > right.path->true"
src/git.ts "EqualityOperator:function:0912a9f97ec4fda37f3e224b19ff4417781fb09fb690d84e15abe338d3d0da4e+652:left.path > right.path->left.path <= right.path"
src/git.ts "EqualityOperator:function:0912a9f97ec4fda37f3e224b19ff4417781fb09fb690d84e15abe338d3d0da4e+652:left.path > right.path->left.path >= right.path"
```

Start with `src/forge.ts`, the largest count at 20 prose comments, none of whose four dispositions match its bytes at `0afa701c`.
