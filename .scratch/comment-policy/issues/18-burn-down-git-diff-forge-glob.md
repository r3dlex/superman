# 18: `src/git.ts`, `src/diff.ts`, `src/forge.ts` and `src/glob.ts` carry no prose comment

**What to build:** An agent reading `src/git.ts`, `src/diff.ts`, `src/forge.ts` or `src/glob.ts` finds no prose comment. Each prose comment's meaning is where the harvest record of `spec/comment-policy-burn-src-2` sends it: a name or a type, a test of one behavior, a `GLOSSARY.md` term, a why ADR or a workaround ADR. A prose comment that only restated the code is gone. Behavior does not change. These four files are a ticket of their own because 31 mutation dispositions belong to them. It starts once the tracer slice, ticket 15, has merged (spec *Burn-down*; C30, C31; stories 43, 45, 46 and 47).

**Blocked by:** 15, spec/comment-policy-burn-src-2

**Status:** blocked

**Kind:** refactor

**Protected-path follow-up:** If this ticket merges while its base does not declare G13 for this repository, a spec-kind baseline PR removes the entries of its 4 files from `.superman/comment-baselines.json` after it, unless `spec/comment-policy-g13-arm` merges first, because that PR records every count as it then is (C31); once G13 is declared here, the ticket PR removes them itself. A spec-kind PR refreshes the 33 dispositions below after this ticket merges. A PR that changes `.superman/ci/mutation-dispositions.json` may leave no disposition with a stale assumption (`src/gates/gateRunner.ts`, `src/gates/inventories.ts`), so that PR rebinds every disposition stale at its head, not only these.

**Files:** `src/git.ts`, `src/diff.ts`, `src/forge.ts` and `src/glob.ts`. At `a2ec162d` `.superman/comment-baselines.json` records 30 prose comments in them: `src/forge.ts` 20, `src/glob.ts` 5, `src/git.ts` 4, `src/diff.ts` 1.

- [ ] The four files measure 0 prose comments on the head.
- [ ] Each removed prose comment's meaning is where `.scratch/comment-policy/harvest/src-2.md` sends it, or that record says the prose comment restated the code.
- [ ] An example in a removed documentation comment, a fenced code block or an `@example` tag, is an ordinary test in the same PR (story 47). At `a2ec162d` these files hold none.
- [ ] Behavior is unchanged: G9's refactor replay passes the full suite at every commit, G6 passes, no test case is deleted, and no assertion is removed or loosened.
- [ ] No prose comment is added anywhere: every file the PR changes measures at most as many prose comments on the head as on the base.
- [ ] A file the PR renames carries no prose comment at its new path, and `pnpm exec archgate check --strict` passes, the workaround ADR check included.
- [ ] Baselines follow the base the PR is tested against (C31). If that base does not declare G13 for this repository, the PR leaves `.superman/comment-baselines.json` unchanged and SUP-011 reports `fell to 0` for each of the 4 files. If it declares G13, the PR removes the 4 entries and G13 passes.
- [ ] The PR reopens no mutation disposition beyond the 33 listed below: no file it changes outside this ticket's files is one that a disposition binds.
- [ ] The PR adds or modifies no line that holds a mutant one of the dispositions below covers. Such a mutant on a changed line enters G6's pull-request selection, where it survives or times out as its disposition records, and blocks the PR until a reviewed disposition resolves it (v0 spec §5.3), which a ticket PR cannot add.

**Mutation dispositions:** 33 (story 46): the 31 that belong to these four files, and two of `src/gates/protectedFields.ts` that also bind the bytes of `src/git.ts`. On the base this command prints all 33:

```sh
jq -r '.dispositions[] | select(any(.assumptions[]; .path | IN("src/git.ts", "src/diff.ts", "src/forge.ts", "src/glob.ts"))) | .file + " " + (.identity | tojson)' .superman/ci/mutation-dispositions.json
```

This ticket reopens 23 of them, which match their bound bytes at `a2ec162d`:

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

The other 10 were already reopened at `a2ec162d`: the four of `src/forge.ts` by its own bytes, four of `src/git.ts` by the bytes of `.superman/ci/bootstrap.json`, and the two of `src/gates/protectedFields.ts` by that file's bytes:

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

Start with `src/forge.ts`, the largest count at 20 prose comments, none of whose four dispositions match its bytes at `a2ec162d`.
