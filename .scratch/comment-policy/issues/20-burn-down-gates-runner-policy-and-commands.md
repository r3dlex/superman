# 20: The other files of `src/gates/` and `src/commands/` carry no prose comment

**What to build:** An agent reading `src/commands/` or the gate runner, policy and replay files of `src/gates/` finds no prose comment. Each prose comment's meaning is where the harvest record of `spec/comment-policy-burn-src-2` sends it: a name or a type, a test of one behavior, a `GLOSSARY.md` term, a why ADR or a workaround ADR. A prose comment that only restated the code is gone. Behavior does not change. This is the second half of `src/gates/`; ticket 19 holds the first, and no file is in both. It starts once the tracer slice, ticket 15, has merged (spec *Burn-down*; C30, C31, C34, C35; stories 43, 45, 46 and 47).

**Blocked by:** 15, spec/comment-policy-burn-src-2

**Status:** ready-for-agent

**Kind:** refactor

**Protected-path follow-up:** If this ticket merges while its base does not declare G13 for this repository, a spec-kind baseline PR removes the entries of its 16 files from `.superman/comment-baselines.json` after it, unless `spec/comment-policy-g13-arm` merges before that baseline PR, because the arming PR records every count as it then is. If the base declares G13, none: the ticket PR removes the entries itself (C31; spec *Arming in parallel*). After tickets 17, 18 and 20 have merged, `spec/comment-policy-burn-src-dispositions` refreshes every disposition then stale, those below included (C34; spec *Dispositions*).

**Files:** `src/commands/init.ts` and fifteen files of `src/gates/`. At `0afa701c` `.superman/comment-baselines.json` records 116 prose comments in them: `src/commands/init.ts` 12, and 104 of `src/gates/`'s 211 in `gateScopes.ts` 16, `effectiveConfig.ts` 13, `directGates.ts` 11, `executionProfiles.ts` 10, `traceability.ts` 8, `gateRunner.ts` 7, `preCommit.ts` 7, `protectedFields.ts` 7, `ciAccounting.ts` 5, `scope.ts` 5, `pathPolicy.ts` 4, `replay.ts` 4, `toolAssets.ts` 3, `inventories.ts` 2, `ratchetPolicy.ts` 2. The other files of `src/gates/` that the baseline file lists are ticket 19's; the files it does not list hold no prose comment. At `0afa701c` none of them holds an example in a documentation comment, a fenced code block or an `@example` tag, so no example becomes a test (story 47). The PR also changes the test files and adds the fixtures that `.scratch/comment-policy/harvest/src-2.md` names for the tests it adds; they are not files of this ticket, so they need not measure 0 prose comments, and they gain none.

- [ ] Every file of this ticket measures 0 prose comments on the head, as `pnpm exec archgate check --strict` measures it through SUP-011, or as `superman gate pre-pr --gate G13` measures it where the base declares G13.
- [ ] Each removed prose comment's meaning is where `.scratch/comment-policy/harvest/src-2.md` sends it, or that record says the prose comment restated the code. The record names each prose comment by file and line at the commit it measured, and that commit stays the reference when the PR's base has moved on (spec *Per area*).
- [ ] Each test the PR adds checks behavior the code already has. It goes red against a deliberately broken line of that code and green on the real code; the PR's description records both runs, and the broken line is never committed (C35; spec *Burn-down*, *Tests*).
- [ ] Behavior is unchanged: G9's refactor replay passes the full suite at every commit, G6 passes (deleting the four catch-only prose comments in `src/gates/directGates.ts`, `src/gates/gateRunner.ts`, `src/gates/inventories.ts` and `src/gates/replay.ts` leaves modified `} catch {}` lines holding no selected mutant, while `src/gates/pathPolicy.ts:466` before `else if` adds no modified line; the seven new tests add lines only in `test/`, outside this ticket's files), and no behavior a test checks is dropped. Code review checks that no assertion is removed or loosened, and that a case split into one case per scenario keeps every assertion of the case it replaces.
- [ ] No prose comment is added anywhere: every file the PR changes measures at most as many prose comments on the head as on the base.
- [ ] A file the PR renames is a new file to SUP-011 and to G6: it holds no prose comment at its new path, and G6 measures it whole against the mutant budget (spec *Mutation*). A file or folder that a workaround ADR names as its scope is renamed, deleted or emptied only after the spec-kind PR that re-scopes that ADR (spec *Per area*), and `pnpm exec archgate check --strict` passes, the workaround ADR check included.
- [ ] Baselines follow the base the PR is tested against (C31; spec *Arming in parallel*). Where the base does not declare G13, so that `git show <base>:superman.config.json | jq -e '.gates.comments.enabled'` exits non-zero, `git diff --quiet <base>...HEAD -- .superman/comment-baselines.json` exits 0, and SUP-011 reports each of the 16 files as `fell to 0`, or, for a file the PR renames or deletes, as `no longer exists`. Where the base declares G13, the PR removes the 16 entries, lowers or removes the entry of every other file whose count it lowers, and G13 passes.
- [ ] The PR reopens no disposition beyond those the section below names: every disposition that matches its bound bytes at the base and names as an assumption path a file that `git diff --name-only <base>...HEAD` lists is one the section names (spec *Dispositions*).
- [ ] The PR renames and deletes no file that a disposition printed below names as its `file` or as an assumption path. G6 measures a path absent at the base as a new file and a disposition matches on file and identity, so the file's mutants would lose their dispositions, and a disposition whose file or assumption path is missing fails G4 on every later spec-kind PR (spec *Dispositions*).
- [ ] G6 keeps passing because the PR changes no line that holds a mutant one of the dispositions below covers. Such a mutant on an added or modified line enters G6's pull-request selection, survives or times out as its disposition records, and blocks the PR until a reviewed disposition resolves it, which a ticket PR cannot add (v0 spec §5.3). Each identity names the mutator, the outermost enclosing function or statement by the sha256 of its source, the mutant's offset in it, and the original and replacement text, which locate its line.

**Mutation dispositions:** 57 (story 46), every disposition that belongs to these files: `src/gates/effectiveConfig.ts` 44, five of them also bound to `.superman/ci/bootstrap.json` and `.superman/ci/tool-assets.json`; `src/commands/init.ts` 8, one of them also bound to five of ticket 17's files; `src/gates/protectedFields.ts` 4, two of them also bound to `src/git.ts`; `src/gates/scope.ts` 1. Each was already reopened at `0afa701c` by the bytes of the file it belongs to, so this ticket reopens none that was valid there. At `0afa701c` this command prints all 57:

```sh
jq -r '.dispositions[] | select((.file | test("^src/(gates|commands)/") and (IN("src/gates/broadAudit.ts", "src/gates/coverage.ts", "src/gates/jscpd.ts", "src/gates/mutation.ts", "src/gates/mutationScope.ts", "src/gates/qualityPolicy.ts", "src/gates/qualityRecord.ts", "src/gates/stageMutation.ts", "src/gates/stageQuality.ts") | not)) or any(.assumptions[]?; .path | test("^src/(gates|commands)/") and (IN("src/gates/broadAudit.ts", "src/gates/coverage.ts", "src/gates/jscpd.ts", "src/gates/mutation.ts", "src/gates/mutationScope.ts", "src/gates/qualityPolicy.ts", "src/gates/qualityRecord.ts", "src/gates/stageMutation.ts", "src/gates/stageQuality.ts") | not))) | .file + " " + (.identity | tojson)' .superman/ci/mutation-dispositions.json
```

```text
src/commands/init.ts "BlockStatement:function:ccc29fb9577d7a4f48b1566330bc543c3012262b7154dc076ea0eb2e80c538ff+542:{\n    return false;\n  }->{}"
src/commands/init.ts "BlockStatement:function:ccf30da894c0637994cb7ba92aa3cabc64dca0dd76f27aa4a41162ac490aa934+107:{\n    return undefined;\n  }->{}"
src/commands/init.ts "ConditionalExpression:function:92d29f76e49ab46ba7bcc006caeba10a1a07b9d5ff8cd06d81e3d67bc09f6e3c+116:existing === undefined->false"
src/commands/init.ts "ConditionalExpression:function:caf52c764450c5e9d0fd77605d24c1bed37dbcdcd8643411ce82cd6fa3e403b2+104:isRecord(value) && Object.hasOwn(value, \"gates\")->true"
src/commands/init.ts "ConditionalExpression:function:ccc29fb9577d7a4f48b1566330bc543c3012262b7154dc076ea0eb2e80c538ff+101:existing === undefined->false"
src/commands/init.ts "ConditionalExpression:function:ccc29fb9577d7a4f48b1566330bc543c3012262b7154dc076ea0eb2e80c538ff+362:!isRecord(left)->false"
src/commands/init.ts "LogicalOperator:function:caf52c764450c5e9d0fd77605d24c1bed37dbcdcd8643411ce82cd6fa3e403b2+104:isRecord(value) && Object.hasOwn(value, \"gates\")->isRecord(value) || Object.hasOwn(value, \"gates\")"
src/commands/init.ts "UpdateOperator:function:e87beffd7c6a6bdfdf531593ef2cac8ebec112490c94ac431b48c81530477af1+161:index++->index--"
src/gates/effectiveConfig.ts "ArithmeticOperator:function:13d994b25961a5e36e7dd1e148496dc2350c56d8cce85d6fe9eb7c2e4497f7df+176:index + 1->index - 1"
src/gates/effectiveConfig.ts "ArithmeticOperator:function:13d994b25961a5e36e7dd1e148496dc2350c56d8cce85d6fe9eb7c2e4497f7df+239:index + 1->index - 1"
src/gates/effectiveConfig.ts "ArithmeticOperator:function:7c6356de32bea3aaa9379bff38351236f18d03275782f98502906d6f5567f2ca+329:index + 1->index - 1"
src/gates/effectiveConfig.ts "ArithmeticOperator:function:eae109f0ae80580dc5c5a5f2532bf5ffe3cdaf6771ea7b1c03ac2196f90ee01f+200:index + 1->index - 1"
src/gates/effectiveConfig.ts "ArithmeticOperator:function:eae109f0ae80580dc5c5a5f2532bf5ffe3cdaf6771ea7b1c03ac2196f90ee01f+270:index + 1->index - 1"
src/gates/effectiveConfig.ts "AssignmentOperator:function:2947e154ef8f74b91f068fd0890103eeaed848c6a5262441a843076a391be3a2+141:index += 1->index -= 1"
src/gates/effectiveConfig.ts "AssignmentOperator:function:2947e154ef8f74b91f068fd0890103eeaed848c6a5262441a843076a391be3a2+239:index += 1->index -= 1"
src/gates/effectiveConfig.ts "AssignmentOperator:function:7c6356de32bea3aaa9379bff38351236f18d03275782f98502906d6f5567f2ca+177:index += 1->index -= 1"
src/gates/effectiveConfig.ts "AssignmentOperator:function:7c6356de32bea3aaa9379bff38351236f18d03275782f98502906d6f5567f2ca+355:index += 1->index -= 1"
src/gates/effectiveConfig.ts "AssignmentOperator:function:ba0616315cb0ea36e23c9505a3ba3d4cc46ec6bde8bc340ad8cb93a730ce9cb1+1166:index += 1->index -= 1"
src/gates/effectiveConfig.ts "BlockStatement:function:eae109f0ae80580dc5c5a5f2532bf5ffe3cdaf6771ea7b1c03ac2196f90ee01f+1249:{\n    return undefined;\n  }->{}"
src/gates/effectiveConfig.ts "CallExpression:function:b4dd1aa6a24d3f588d7b479870af255ff49072dd37ee47d170b022d641a8a750+667:visited.add(visitKey);->;"
src/gates/effectiveConfig.ts "ConditionalExpression:function:313bb9f63dfc5e4a143f7d829779fd3504f475cc87f1e1e180633ff2858f5fcb+171:item !== \"//\"->true"
src/gates/effectiveConfig.ts "ConditionalExpression:function:313bb9f63dfc5e4a143f7d829779fd3504f475cc87f1e1e180633ff2858f5fcb+320:typeof ref === \"object\"->true"
src/gates/effectiveConfig.ts "ConditionalExpression:function:313bb9f63dfc5e4a143f7d829779fd3504f475cc87f1e1e180633ff2858f5fcb+803:typeof vitest === \"object\"->true"
src/gates/effectiveConfig.ts "ConditionalExpression:function:7631b785aad6befd016dd93fc39add181b6c3b2ad1bbefdd76a45053becdf8d4+89:left > right->false"
src/gates/effectiveConfig.ts "ConditionalExpression:function:7631b785aad6befd016dd93fc39add181b6c3b2ad1bbefdd76a45053becdf8d4+89:left > right->true"
src/gates/effectiveConfig.ts "ConditionalExpression:function:7c6356de32bea3aaa9379bff38351236f18d03275782f98502906d6f5567f2ca+580:value->true"
src/gates/effectiveConfig.ts "ConditionalExpression:function:7c6356de32bea3aaa9379bff38351236f18d03275782f98502906d6f5567f2ca+713:value->true"
src/gates/effectiveConfig.ts "ConditionalExpression:function:8bdd1fb53d2dc77a112a45fe99241dfea123ca1aa1f5ff47897574e1cdf68a80+399:/\\.cjs$/iu.test(relative)->true"
src/gates/effectiveConfig.ts "ConditionalExpression:function:aed5a6aa861ed4769ebe3e4756ff81eeb9ef06fb824263efffa6bc21c2a877da+489:specifier->true"
src/gates/effectiveConfig.ts "ConditionalExpression:function:b4dd1aa6a24d3f588d7b479870af255ff49072dd37ee47d170b022d641a8a750+632:visited.has(visitKey)->false"
src/gates/effectiveConfig.ts "ConditionalExpression:function:ba0616315cb0ea36e23c9505a3ba3d4cc46ec6bde8bc340ad8cb93a730ce9cb1+1604:!errors.has(error.file)->true"
src/gates/effectiveConfig.ts "ConditionalExpression:function:d082efac9ad0698967b967549f4c9b245ad3448f80766f0850449b47f1503793+1398:value->true"
src/gates/effectiveConfig.ts "ConditionalExpression:function:d082efac9ad0698967b967549f4c9b245ad3448f80766f0850449b47f1503793+655:blockIndent !== undefined->true"
src/gates/effectiveConfig.ts "ConditionalExpression:function:d082efac9ad0698967b967549f4c9b245ad3448f80766f0850449b47f1503793+832:value->true"
src/gates/effectiveConfig.ts "ConditionalExpression:function:de06ec0305dd9f6af928b4b53c19e7227c3e4e915131ecbd8b4de45097878042+500:/^\\.superman\\/deno\\.json$/iu.test(normalized)->false"
src/gates/effectiveConfig.ts "ConditionalExpression:function:eae109f0ae80580dc5c5a5f2532bf5ffe3cdaf6771ea7b1c03ac2196f90ee01f+847:end < 0->false"
src/gates/effectiveConfig.ts "EqualityOperator:function:13d994b25961a5e36e7dd1e148496dc2350c56d8cce85d6fe9eb7c2e4497f7df+138:index < text.length->index <= text.length"
src/gates/effectiveConfig.ts "EqualityOperator:function:13d994b25961a5e36e7dd1e148496dc2350c56d8cce85d6fe9eb7c2e4497f7df+647:newline < 0->newline <= 0"
src/gates/effectiveConfig.ts "EqualityOperator:function:13d994b25961a5e36e7dd1e148496dc2350c56d8cce85d6fe9eb7c2e4497f7df+817:end < 0->end <= 0"
src/gates/effectiveConfig.ts "EqualityOperator:function:2947e154ef8f74b91f068fd0890103eeaed848c6a5262441a843076a391be3a2+121:index < raw.length->index <= raw.length"
src/gates/effectiveConfig.ts "EqualityOperator:function:2947e154ef8f74b91f068fd0890103eeaed848c6a5262441a843076a391be3a2+121:index < raw.length->index >= raw.length"
src/gates/effectiveConfig.ts "EqualityOperator:function:7631b785aad6befd016dd93fc39add181b6c3b2ad1bbefdd76a45053becdf8d4+69:left < right->left <= right"
src/gates/effectiveConfig.ts "EqualityOperator:function:7631b785aad6befd016dd93fc39add181b6c3b2ad1bbefdd76a45053becdf8d4+89:left > right->left <= right"
src/gates/effectiveConfig.ts "EqualityOperator:function:7631b785aad6befd016dd93fc39add181b6c3b2ad1bbefdd76a45053becdf8d4+89:left > right->left >= right"
src/gates/effectiveConfig.ts "EqualityOperator:function:ba0616315cb0ea36e23c9505a3ba3d4cc46ec6bde8bc340ad8cb93a730ce9cb1+1143:index < merged.length->index <= merged.length"
src/gates/effectiveConfig.ts "EqualityOperator:function:d082efac9ad0698967b967549f4c9b245ad3448f80766f0850449b47f1503793+1234:close >= 0->close > 0"
src/gates/effectiveConfig.ts "EqualityOperator:function:eae109f0ae80580dc5c5a5f2532bf5ffe3cdaf6771ea7b1c03ac2196f90ee01f+700:newline < 0->newline <= 0"
src/gates/effectiveConfig.ts "EqualityOperator:function:eae109f0ae80580dc5c5a5f2532bf5ffe3cdaf6771ea7b1c03ac2196f90ee01f+847:end < 0->end <= 0"
src/gates/effectiveConfig.ts "LogicalOperator:function:7c6356de32bea3aaa9379bff38351236f18d03275782f98502906d6f5567f2ca+321:content[index + 1] ?? \"\"->content[index + 1] && \"\""
src/gates/effectiveConfig.ts "Regex:function:8bdd1fb53d2dc77a112a45fe99241dfea123ca1aa1f5ff47897574e1cdf68a80+399:/\\.cjs$/iu->/\\.cjs/iu"
src/gates/effectiveConfig.ts "Regex:function:de06ec0305dd9f6af928b4b53c19e7227c3e4e915131ecbd8b4de45097878042+500:/^\\.superman\\/deno\\.json$/iu->/\\.superman\\/deno\\.json$/iu"
src/gates/effectiveConfig.ts "Regex:statement:9781a7f4c409d4dce7ae719b5d8bef4e997cd3b4c1a538da3f33cef4a1aaae35+20:/(?:^|[;\\r\\n\\u2028\\u2029}])\\s*(?:import\\s+(?:[^;]*?\\sfrom\\s*)?|export\\s+[^;]*?\\sfrom\\s*)[\"']([^\"']+)[\"']|\\b(?:require|import)\\s*\\(\\s*[\"']([^\"']+)[\"']\\s*\\)/gu->/(?:^|[;\\r\\n\\u2028\\u2029}])\\s*(?:import\\s+(?:[^;]*?\\sfrom\\s*)?|export\\s[^;]*?\\sfrom\\s*)[\"']([^\"']+)[\"']|\\b(?:require|import)\\s*\\(\\s*[\"']([^\"']+)[\"']\\s*\\)/gu"
src/gates/protectedFields.ts "ConditionalExpression:function:954de12fa35af41543e27a10b64e4fe66e0aff8b36f0c56dee2656f35e7e3a0e+1456:after.state === \"object\"->true"
src/gates/protectedFields.ts "ConditionalExpression:function:954de12fa35af41543e27a10b64e4fe66e0aff8b36f0c56dee2656f35e7e3a0e+2169:before.state === \"object\"->true"
src/gates/protectedFields.ts "Regex:statement:d2e0c97c365734186b6c2f783ab4e92c79b5bbefbe6ce6c23a0d46767a99f7ad+21:/^100(?:644|755)$/u->/100(?:644|755)$/u"
src/gates/protectedFields.ts "Regex:statement:d2e0c97c365734186b6c2f783ab4e92c79b5bbefbe6ce6c23a0d46767a99f7ad+21:/^100(?:644|755)$/u->/^100(?:644|755)/u"
src/gates/scope.ts "OptionalChaining:function:2a608b3aa3c39bfe7e11da2eef754811e4e9f11aeff61f76d214b9a2b909659b+446:config.gates.testRelated?.length->config.gates.testRelated.length"
```

Start with `src/gates/effectiveConfig.ts`, 13 prose comments and 44 of the 57 dispositions.
