# Burn-down harvest: `src/` slice 1

**Slice:** `src/mergeReady/`, `src/release/` and `src/hooks/`, measured on `origin/main` at `eef1ea1e` on 2026-12-14. **Order:** André's choice C30 (2026-12-14) makes this slice the tracer of round 1; the spec's *Per area* step puts this record, its glossary term and its workaround ADRs into one spec-kind PR before the ticket that removes the prose comments. C30 and C31 are recorded in `.scratch/comment-policy/decisions.md` by the burn-down tickets PR (#125, branch `spec/comment-policy-burn-down`), which merged before this PR as `main` `33e100a5` (spec, *Tickets*).

This record decides, for each of the 109 prose comments that `.superman/comment-baselines.json` records in these 24 files, where its meaning lives once the prose comment is gone. The burn-down ticket works from this record alone. Every line number was read at `eef1ea1e` and checked again at `33e100a5`, this PR's base on `main`: no file this record or its workaround ADRs cite by line changed between the two. Of the cited files that did change, `src/gates/stageMutation.ts` is cited by its path in the ADRs, `.superman/ci/bootstrap.json` by its path in L1's test, the two specs (the v0 spec and `.scratch/comment-policy/spec.md`) by section, ADR 0004 by its 2026-12-13 amendment, ADR 0016 by Q24 and ADR 0017 by its decision, and ADR 0021, `.scratch/comment-policy/decisions.md`, `WORKFLOW.md`, `GLOSSARY.md` and `test/fixtures/csharp-comment-source-11.0.101.json` as whole files.

The workaround ADRs this PR writes explain the code that this slice's prose comments name, and the other sites of the same loop shape inside the slice. Each is scoped to one file, the one whose code it explains, so `archgate review-context` reaches it from that file alone (ADR 0021: one record per file or folder, found from the file being changed). For Stryker's loop mutants: WRK-003 explains the line diff in `src/mergeReady/pathPolicy.ts` (P2), WRK-002 the archive decoder in `src/release/tar.ts` (TA1), WRK-004 the lexer in `src/gates/mutationScope.ts` that IA1 names, WRK-005 the import audit in `src/release/import-audit.ts` (IA1, and its queue walk, which no prose comment names), and WRK-006 the version comparison in `src/release/platform-inspect.ts`, which no prose comment names. The slice holds no other loop of that shape, and no `while` or counter loop. Whether other code under `src/` should take the same shape is not this record's question: the harvest of each later slice records its own sites, in an ADR scoped to its own file or folder.

The burn-down ticket adds each test that a row marks *missing* (H3, H5, L1, PI2, and the NaN case in A2) under André's choice C35 (2026-12-14): "A burn-down ticket may add a test of behavior the code already has. The test is shown red once against a deliberately broken line and green on the real code, and the PR records both runs." Each such row names the line to break for the red run and the change that breaks it, so that the ticket's implementer and a reviewer can reproduce that run. C35 is recorded in `.scratch/comment-policy/decisions.md` by the same burn-down tickets PR, which also writes C35's rule into `WORKFLOW.md` beside its TDD rule and its refactor rule, and words the refactor rule "a refactor needs no new assertion". Ticket 15, which removes this slice's prose comments, is part of that PR too. Its one blocker is this PR, so this PR sets its `Status:` line to `ready-for-agent` (spec, *Tickets*).

## Counts

### Per class

| Class | Prose comments | Rows | What the burn-down ticket does |
|---|---|---|---|
| restates | 24 | 14 | Deletes the prose comment |
| name | 2 | 2 | Renames the identifier the row names, then deletes the prose comment; A2 also adds the test its row marks *missing* |
| test | 73 | 28 | Deletes the prose comment; for the 4 rows marked *missing* (8 prose comments) it first adds the test the row describes |
| term | 0 | 0 | Nothing: no row is classed *term*; `GLOSSARY.md` gains **Hook receipt** in this PR as the second destination of H5 |
| why | 0 | 0 | Nothing |
| workaround | 10 | 5 | Deletes the prose comment; `WRK-001` to `WRK-006` land in this PR; P2 and TA1 also rename |
| directive | 0 | 0 | Nothing: no file in the slice holds a tool directive |
| **Total** | **109** | **49** | |

Of the 73 *test* prose comments, 65 state behavior that an existing test already states (marked *held*); the row names that test by file, line and title.

### Per file

"Scanned" is the count the repository's own scanner measured at `eef1ea1e` (see *Method*). "Rows" is the sum of the prose comments the file's rows below cover.

| File | Baseline | Scanned | Rows | Equal |
|---|---|---|---|---|
| `src/hooks/preCommit.ts` | 6 | 6 | 1+1+1+1+1+1 = 6 | yes |
| `src/mergeReady/coverageReplay.ts` | 5 | 5 | 3+1+1 = 5 | yes |
| `src/mergeReady/executionIdentities.ts` | 6 | 6 | 5+1 = 6 | yes |
| `src/mergeReady/mutationAudit.ts` | 5 | 5 | 3+1+1 = 5 | yes |
| `src/mergeReady/pathPolicy.ts` | 8 | 8 | 5+1+1+1 = 8 | yes |
| `src/mergeReady/policyLoader.ts` | 7 | 7 | 4+1+1+1 = 7 | yes |
| `src/mergeReady/qualityAccounting.ts` | 5 | 5 | 4+1 = 5 | yes |
| `src/mergeReady/runtimeIdentity.ts` | 8 | 8 | 6+1+1 = 8 | yes |
| `src/mergeReady/types.ts` | 1 | 1 | 1 = 1 | yes |
| `src/release/assemble.ts` | 4 | 4 | 3+1 = 4 | yes |
| `src/release/checksums.ts` | 2 | 2 | 2 = 2 | yes |
| `src/release/common.ts` | 2 | 2 | 2 = 2 | yes |
| `src/release/compile.ts` | 5 | 5 | 5 = 5 | yes |
| `src/release/conformance-checks.ts` | 6 | 6 | 3+2+1 = 6 | yes |
| `src/release/conformance.ts` | 4 | 4 | 4 = 4 | yes |
| `src/release/import-audit.ts` | 5 | 5 | 5 = 5 | yes |
| `src/release/manifest-types.ts` | 2 | 2 | 2 = 2 | yes |
| `src/release/manifest.ts` | 4 | 4 | 4 = 4 | yes |
| `src/release/platform-inspect.ts` | 5 | 5 | 3+2 = 5 | yes |
| `src/release/provenance-types.ts` | 2 | 2 | 2 = 2 | yes |
| `src/release/provenance-validate.ts` | 6 | 6 | 6 = 6 | yes |
| `src/release/provenance.ts` | 4 | 4 | 4 = 4 | yes |
| `src/release/startup-env.ts` | 4 | 4 | 2+2 = 4 | yes |
| `src/release/tar.ts` | 3 | 3 | 2+1 = 3 | yes |
| **24 files** | **109** | **109** | **109** | |

By folder: `src/hooks/` 6 in 1 file, `src/mergeReady/` 45 in 8, `src/release/` 58 in 15. Every file in the three folders is listed in the baseline file.

## Method

1. **Enumeration.** The prose comments were listed with G13's own TypeScript scanner, not with a pattern written for this record: `scanTsJsComments` from `src/gates/commentTsScanner.ts` with `{ jsx: false, typescript: true }`, then `filterProseComments` from `src/gates/commentDirectives.ts` with the directives of `.superman/comment-baselines.json`, which is what `src/gates/commentGate.ts` does for a TypeScript file. The throwaway script below ran under Node 26.5.0 from outside the lane, with the lane's root as its first argument and `counts` or `list` as its second. Its `counts` output ended with the line `files 24 measured 109 mismatched files 0`, its fields separated by tabs.
2. **Reading.** Each prose comment was read with the code around it, its callers and the tests that drive it. A row names a test by its file, the line of its `test(` call and its title, and, inside a test that holds several scenarios, the row or assertion that states the behavior. A long title is quoted up to a point where it is unique, then "…".
3. **Classing.** A row's class is the action its meaning needs. *restates*: the code, its names or its imports already say it, or it cites a record (the spec's *Solution* table deletes a citation; the record cites the code). *name*: an identifier must change so that the name carries the meaning. *test*: it states behavior; *held* names the existing test that states it, *missing* describes the test to add. *term*, *why*, *workaround* and *directive* as the brief defines them. A prose comment whose sentences carry several meanings takes the class of the one that needs a new home; the destination column says where the other sentences already live.
4. **Grouping.** A row groups prose comments only where they carry one meaning: a multi-line `//` header is one row unless its lines carry different meanings (M1, M2), and two prose comments in different places share a row only when they state one behavior (L1, CC2).
5. **Mutation, hangs, timeouts and loop shapes.** The listed prose comments were searched for words that name a mutation tool, a hang, a timeout, a bound, a counter or a loop. Three name a loop shape: P2 the line diff's, which WRK-003 records; TA1 the archive decoder's, which WRK-002 records; IA1 the lexer's in `src/gates/mutationScope.ts`, outside the slice, which WRK-004 records, and its reuse by the import audit, which WRK-005 records. The slice's code was then searched for the shape itself (a loop over `Array.from({ length … })` or `new Uint8Array(…)`, a `for (const _…` step loop, `while`, `for (let`): it adds the import audit's queue walk (WRK-005) and the version comparison in `src/release/platform-inspect.ts` (WRK-006), and finds no `while` or counter loop. The others name something else: the bounded `sh -c` exception (H1), the broad mutation audit (M1 to M3), a CLI timeout check (CC1), the decompression limit (A2), bounded fixture evidence (R1) and bounded metric values (PV1).

```ts
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { scanTsJsComments } from "<lane>/src/gates/commentTsScanner.ts";
import { filterProseComments, type CommentDirective } from "<lane>/src/gates/commentDirectives.ts";

const root = process.argv[2];
const prefixes = ["src/mergeReady/", "src/release/", "src/hooks/"];
const baseline = JSON.parse(readFileSync(resolve(root, ".superman/comment-baselines.json"), "utf8"));
const directives: CommentDirective[] = baseline.directives.map((d: Omit<CommentDirective, "regex">) => ({ ...d, regex: new RegExp(d.pattern, "u") }));
const files = Object.keys(baseline.counts).filter((f) => prefixes.some((p) => f.startsWith(p))).sort();
const mode = process.argv[3] ?? "counts";
let total = 0;
let mismatch = 0;
for (const file of files) {
  const text = readFileSync(resolve(root, file), "utf8");
  const prose = filterProseComments(scanTsJsComments(text, { jsx: false, typescript: true }), "typescript", directives);
  total += prose.length;
  if (baseline.counts[file] !== prose.length) mismatch++;
  if (mode === "counts") console.log(`${file}\t${prose.length}\t${baseline.counts[file]}`);
  else prose.forEach((c, i) => console.log(`${file}:${c.line}:${c.column}\t#${i + 1}\t${c.text.replace(/\n/g, "\\n")}`));
}
if (mode === "counts") console.log(`files ${files.length}\tmeasured ${total}\tmismatched files ${mismatch}`);
```

## What the burn-down ticket does

1. **Delete all 109 prose comments** in the 24 files. No tool directive remains, so each file measures 0 afterwards.
2. **Four renames** (rows H2, P2, A2, TA1):

   | Row | Now | New name | Where |
   |---|---|---|---|
   | H2 | `runGateReceipt` | `gateReceiptOfThisRun` | `src/hooks/preCommit.ts:136`, `:263` |
   | P2 | `buildUnifiedDiff` | `formatChangedSpan` | `src/mergeReady/pathPolicy.ts:127`, `:239` |
   | A2 | `maxArchiveBytes` (option, local and message) | `maxTarBytes` | `src/release/assemble.ts:83`, `:407`–`:411`; `test/release.assemble.test.ts:441`, `:449`, `:451` |
   | TA1 | `BATCH_STEPS` | `HEADERS_PER_BATCH` (the number 512) and `HEADER_BATCH` (`Array.from({ length: HEADERS_PER_BATCH })`) | `src/release/tar.ts:10`, `:136`, `:137` |

   None of the new names occurs in `src/` or `test/` at `eef1ea1e`.
3. **Five tests to add** before their prose comments go (rows H3, H5, L1, PI2, and the NaN case in A2), under C35. Each row says the file, the title, the setup, the assertion and the red run: the line to break and how. The ticket runs each new test once against that broken line, where it must fail, and once on the real code, where it must pass, records both runs in its PR, and leaves the line unchanged.
4. **Keep five paths.** `src/hooks/preCommit.ts` is the scope of `WRK-001`, `src/release/tar.ts` of `WRK-002`, `src/mergeReady/pathPolicy.ts` of `WRK-003`, `src/release/import-audit.ts` of `WRK-005` and `src/release/platform-inspect.ts` of `WRK-006`. The ticket must not rename, move, delete or empty any of them: a ticket PR may not change `.archgate/adrs/`, and a workaround ADR whose scope matches no file fails `workaround-adr-valid` (spec, *Per area*). `WRK-004`'s scope, `src/gates/mutationScope.ts`, lies outside the slice. No rename in this record moves a file.
5. **Baselines.** All 24 entries leave `.superman/comment-baselines.json` once the files measure 0. While SUP-011 runs without G13 here, it reports each lowered file as information, and a spec-kind PR removes the entries; once G13 is armed in this repository (C31), the ticket PR removes them itself (ADR 0004, 2026-12-13 amendment).
6. **Mutation.** `.superman/ci/mutation-dispositions.json` binds none of the 24 files, so the ticket reopens no disposition. Deleting a prose comment that stands on its own lines leaves no changed line in G6's scope, with five exceptions. The one prose comment that follows code, `src/hooks/preCommit.ts:148` after `continue;`, changes that code line when it goes, and no mutant lies wholly inside `continue;`. Four prose comments are the only content of a `catch` block: R2 at `src/mergeReady/runtimeIdentity.ts:131`, CC2 at `src/release/conformance-checks.ts:386` and `:409`, and CC3 at `:468`. Once each goes, the formatter joins its `} catch {` and the closing `}` into `} catch {}`, an added line that holds no mutant. The renames change lines in `src/hooks/preCommit.ts`, `src/mergeReady/pathPolicy.ts`, `src/release/assemble.ts` and `src/release/tar.ts`; under decision D15 (v0 ticket 54, merged at `fecf7440`) G6 mutates the nodes that lie wholly inside those changed lines.
7. **Files outside the slice.** Only test files change outside the slice: A2's rename and its NaN test change `test/release.assemble.test.ts`, and H3, H5, L1 and PI2 add tests under `test/` (PI2 also a fixture under `test/fixtures/`). No `src/` file outside the slice changes; L1's red run breaks a line of `src/merge-ready.ts` and restores it.
8. **No doctest.** No documentation comment in the slice holds an executable example (story 47).

## Rows

Columns: the row id, the line where the prose comment starts (with the lines a group spans), the prose comments the row covers, the first words, the class, the destination, and what the burn-down ticket does beyond deleting the prose comment.

### `src/hooks/preCommit.ts` (6)

| Row | Line | # | First words | Class | Destination | Burn-down ticket |
|---|---|---|---|---|---|---|
| H1 | 1 (1–13) | 1 | "The controlled hook adapter. The generated Git hook is an accepted-runtime entry…" | restates | The `sh -c` sentences restate three records: SUP-003's M1 amendment 4 bullet ("Its external static `sh -c` executor is the explicit ADR 0003 exception, not tracked shell glue or permission to interpolate gate arguments"), ADR 0003 § Lefthook adoption ("Lefthook executes `run` via `sh -c`, even with a runner. This is an explicit **external static-wrapper exception**…") and the v0 spec §5.6 ("Lefthook internally executes even a static `run` through `sh -c`; this bounded external-wrapper exception does not permit shell gate commands or tracked shell helpers"). SUP-003's scope covers this file, so `archgate review-context` lists it here. The other sentences are held by `test/hook.precommit.test.ts:293` "the adapter validates then runs the one static Lefthook argv" (it also asserts no install, stash or stage call and an unchanged index), `:318` "a wrong or missing Lefthook fails closed before the run", `:342` "an unexpected local or discovered config fails closed", `:351` "a hand-edited wrapper fails closed", `:361` "a mismatched effective config or masked delegation fails closed", `:411` "the actual Deno version must be the reviewed version", `:488` "a tampered runtime inventory or missing wrapper fails closed". "Rewrites Git config" restates: the adapter holds no Git config write | Keep the file's path (step 4) |
| H2 | 131 (131–135) | 1 | "The gate receipt this run produced. Names sort by HEAD sha, not time…" | name | Rename `runGateReceipt` to `gateReceiptOfThisRun`. The selection rules are held by `:555` "the gate receipt is this run's, not the lexically last HEAD's", `:569` "two gate receipts from this run are ambiguous, not a pass", `:728` "a gate receipt that starts exactly when the run starts is fresh", `:740` "a gate receipt with an array startedAt is not fresh" | Rename at `:136` and `:263` |
| H3 | 148 | 1 | "an unreadable receipt cannot be placed in time, so it vouches for no run" | test (missing) | `:581` "a malformed gate receipt is not a pass" covers only an unreadable receipt that is the sole one, which fails whether the loop skips it or not | Add to `test/hook.precommit.test.ts`: "an unreadable gate receipt beside this run's receipt is skipped and the hook passes". `fastFixture()`; before `fix.run()`, create the directory with `mkdirSync(fix.receiptDir, { recursive: true })`, as the neighboring tests do, and write `gate.pre-commit-${"f".repeat(40)}-2999-01-01T00-00-00-000Z.json` holding `not json` into it; expect exit 0 and a hook receipt with `supermanExit: 0`. Red run: replace `continue;` at `src/hooks/preCommit.ts:148` with `return { state: "invalid" };`; the hook then exits 2 |
| H4 | 194 (194–199) | 1 | "Validate, then delegate one static job. A missing/wrong tool, an unexpected config…" | workaround | `.archgate/adrs/WRK-001-hook-adapter-lefthook.md` (exit 1 for a gate failure; the hook receipt keeps superman's 1 or 2). Held by `:377` "the hook receipt keeps Superman's 1 and 2 even though Lefthook returns 1"; the exit-2 refusals before Lefthook runs by `:318` "a wrong or missing Lefthook fails closed before the run", `:331` "%s is a bypass override and fails closed", `:342` "an unexpected local or discovered config fails closed", `:361` "a mismatched effective config or masked delegation fails closed" | Keep the file's path (step 4) |
| H5 | 216 | 1 | "A fail-closed pre-run refusal still leaves the diagnostic hook receipt." | test (missing) | No test is named for the behavior: `:718` "a refusal hook receipt records a plausible duration (a ceiling, not AC 21)" reads the hook receipt a refusal wrote only to check its duration. "Still leaves" overstates: the refusals at `:211` (unexpected arguments) and `:213` (no loadable repository config) return before `refuse` exists and write no hook receipt; the test names the refusals that do. Second destination: `GLOSSARY.md` **Hook receipt** (added in this PR), which names the refused run | Add to `test/hook.precommit.test.ts`: "a refusal after the repository config loads leaves a hook receipt with supermanExit 2 and lefthookExit null". `fastFixture({ version: "2.2.1" })`, as `:319` does, then `fix.run()`; expect exit 2 and `fastHookReceipt(fix.receiptDir)` to match `{ supermanExit: 2, lefthookExit: null }`. Red run: inside `refuse`, at `src/hooks/preCommit.ts:219`, replace `supermanExit: 2,` with `supermanExit: 1,`; the new test fails and the file's 54 other tests pass (measured on 2026-12-15). Dropping the `writeHookReceipt` call at `:217`–`:224` would also fail `:718` |
| H6 | 286 | 1 | "Lefthook's exit and Superman's receipt disagree: a tool failure, not a pass." | test (held) | `:700` "Lefthook and the Superman receipt disagreeing is a tool failure", `:794` "Lefthook failing while the receipt passes is a disagreement" | None |

### `src/mergeReady/coverageReplay.ts` (5)

| Row | Line | # | First words | Class | Destination | Burn-down ticket |
|---|---|---|---|---|---|---|
| C1 | 1 (1–3) | 3 | "Four-metric coverage inventory and G9 replay/quality validators for `merge-ready`." | restates | It summarizes the two exported validators, whose rows C2 and C3 carry the behaviors; the alignment with `src/gates/coverage.ts` shows in the import of `CoverageInventoryPolicy` | None |
| C2 | 98 | 1 | "Validates receipt coverage inventories, file membership, 0/0 prohibition, and four-metric floors." | test (held) | `test/merge-ready.identities.test.ts:2599` "validates coverage inventory policy and 4-metric boundary totals" (omitted inventoried file, below the 90% floor); `:3043` "enforces Round-2 adversarial fixes: deferred ci / in-budget g6-slow, coverage inventories, …" (unexpected reported file, duplicate file across inventories, and the row "non-empty inventory cannot report 0 lines and 0 statements" at `:3297`) | None |
| C3 | 216 | 1 | "Validates G9 behavior/refactor replay bindings and receipt quality ratchet/critical survivor status." | test (held) | `test/merge-ready.identities.test.ts:2691` "validates behaviorReplay, refactorReplay, and quality ratchet/survivor boundaries" | None |

### `src/mergeReady/executionIdentities.ts` (6)

| Row | Line | # | First words | Class | Destination | Burn-down ticket |
|---|---|---|---|---|---|---|
| E1 | 1 (1–5) | 5 | "§5.5/§8 execution-identity validation for `merge-ready` (plus Ticket 07 carried requirement)." | test (held) | `test/merge-ready.identities.test.ts:533` "blocks missing, unknown, unapproved, or mismatched self-hosted profiles and missing policy files", `:566` "rejects hosted substitutions, forged env-only identities, and labels-only proof without forge runner identity", `:599` "validates existing-image immutable digests, access boundaries, GC05 candidate asset refusal, and historical/aggregator refusals". The spec and ticket citations are deleted | None |
| E2 | 447 | 1 | "Validates §5.5/§8 execution identities and complete quality accounting for all paired required legs." | test (held) | `test/merge-ready.identities.test.ts:664` "enforces complete quality accounting: G1-G11 completeness, …" runs `merge-ready` end to end and fails if the quality accounting stops running; the call of `evaluateQualityAccounting` at `:484` shows where it runs. No rename: a name with "And" would part from the module's own names (`ExecutionIdentityInput`, `ExecutionIdentityResult`, the call site's `execCheck`), and it would make the ticket change `src/merge-ready.ts`, outside the slice | None |

### `src/mergeReady/mutationAudit.ts` (5)

| Row | Line | # | First words | Class | Destination | Burn-down ticket |
|---|---|---|---|---|---|---|
| M1 | 1 (1–3) | 3 | "§5.4 / Gate 1 M07 mutation-audit consequences for `merge-ready`." | restates | Citations; the imports of `evaluateBroadAuditClock` and `verifyBroadMutationDelegation` and the path list of `loadProtectedPolicyBundle` show where the broad-audit state comes from | None |
| M2 | 4 | 1 | "Kept strictly separate from Ticket 23's optimization-safety ledger." | test (held) | `test/merge-ready.mutationAudit.test.ts:725` "enforces approver ownership, 2-working-day triage, canonical delegation proof, and rejects optimization-safety ledger substitution"; `GLOSSARY.md` already separates **Safety ledger** and **Broad audit** | None |
| M3 | 224 | 1 | "Evaluates §5.4 broad mutation-audit merge consequences against protected base-branch state." | restates | `evaluateMutationAudit` and `MutationAuditInput` | None |

### `src/mergeReady/pathPolicy.ts` (8)

| Row | Line | # | First words | Class | Destination | Burn-down ticket |
|---|---|---|---|---|---|---|
| P1 | 1 (1–5) | 5 | "Condition 5 forge-recomputed G4 path policy (spec §5.4, §9.2)." | test (held) | `test/merge-ready.pathPolicy.test.ts:655` "fails condition 5 alone when forge file list touches a protected path while CI receipt reports G4 pass". The decision is in the v0 spec, §9.2 condition 5: "recomputed from `gh api …/pulls/<n>/files`, not trusted from CI" | None |
| P2 | 126 | 1 | "Minimal exact line diff between two file revisions (zero `while`/counter loops)." | workaround | `.archgate/adrs/WRK-003-merge-ready-line-diff.md` for "zero `while`/counter loops": the function finds the common prefix and suffix with `findIndex`, which every Stryker mutant leaves finite, where `src/diff.ts` computes the same span with `while` loops and carries five temporal dispositions. WRK-003 cites the line diff by its file and by what it does, not by the function's name, because this row renames the function and a ticket PR may not change `.archgate/adrs/` (step 4). Rename `buildUnifiedDiff` to `formatChangedSpan`: for one file of the forge-backed `ExecHost`, it emits the span between the common prefix and suffix of two revisions, the old lines as `-` lines and the new ones as `+` lines, with no `diff --git`, `---`, `+++` or `@@` line. That is the part of `git diff -U0`'s output that `src/gates/pathPolicy.ts:348` and `src/gates/traceability.ts:240` read: both pass it to `onlyStatusLineChanged` (`src/gates/traceability.ts:198`), which keeps only the `-` and `+` lines. The name holds for every input: two changes far apart give one span that holds the unchanged lines between them. "Minimal" was inaccurate for the same reason. Held by `test/merge-ready.forgeGitHost.test.ts:141` "builds unified diff cleanly when file is absent on base (before === undefined)", `:168` "builds unified diff cleanly when file is absent on head (after === undefined)" | Rename at `:127` and `:239`; keep the `findIndex` shape. The two test titles and the prose comment at `test/merge-ready.pathPolicy.test.ts:1568`, which names `buildUnifiedDiff`, change with the `test/` round |
| P3 | 313 | 1 | "Fetches the PR's changed file list from the forge (including renamed `previous_filename`)." | test (held) | `test/merge-ready.pathPolicy.test.ts:686` "fails condition 5 when a ticket PR modifies an effective-config target, protected package.json field, or renames a protected file" (`previous_filename: "biome.json"` at `:718`); `:833` "fails closed on truncated forge file list, truncated tree, and forge API errors" (an unsafe `previous_filename` at `:881`) | None |
| P4 | 328 | 1 | "Recomputes full G4 path policy and ticket traceability from forge files and trees." | restates | `evaluateForgePathPolicy` and its calls of `evaluatePathPolicy` and `resolveTicketTraceability` | None |

### `src/mergeReady/policyLoader.ts` (7)

| Row | Line | # | First words | Class | Destination | Burn-down ticket |
|---|---|---|---|---|---|---|
| L1 | 1 (1–3) and 83 | 4 | "Protected base-branch policy loader for `merge-ready`…"; "Loads all governing protected policy files strictly anchored to `baseSha`…" | test (missing) | The working-tree side is held: `test/merge-ready.pathPolicy.test.ts:896` "handles brought tickets, merge-base compare errors/truncation, diff edge cases, and baseSha policy loading" (a local `bootstrap.json` does not stand in for the forge's HTTP 404, at `:1101`) and `test/merge-ready.mutationAudit.test.ts:1325` "rejects stale expectedQualityInputsHash overriding bootstrap.json and refuses local cwd fallback on forge 404". No test shows that a policy file the head changes is not read | Add to `test/merge-ready.pathPolicy.test.ts`: "merge-ready reads protected policy at the base: a bootstrap.json only the head holds is missing". `buildState({ baseOverrides: { ".superman/ci/bootstrap.json": undefined }, headOverrides: { ".superman/ci/bootstrap.json": { text: JSON.stringify(defaultBootstrapJson()) } } })`; expect exit 1 and stderr containing "protected .superman/ci/bootstrap.json is missing". The fake forge answers `contents/…?ref=` from the head's files when the ref is the head (`test/merge-ready.pathPolicy.test.ts:566`), so the test fails if the loader reads at the head. Red run: at `src/merge-ready.ts:583`, make the read fall back to the head when the base has no `bootstrap.json`: replace `await loadProtectedPolicyBundle(context, base.sha)` with `await loadProtectedPolicyBundle(context, base.sha).then(async (found) => (found.bootstrap.status === "absent" ? await loadProtectedPolicyBundle(context, pull.head.sha) : found))`. `merge-ready` then exits 0, the new test fails, and the other 215 tests of the five `test/merge-ready*.test.ts` files pass (measured on 2026-12-15). Passing `pull.head.sha` in place of `base.sha` would also fail 23 existing tests of `test/merge-ready.identities.test.ts`, whose fake forge serves no policy file at the head, so it would not show what the new test adds |
| L2 | 21 | 1 | "Encodes each path segment for GitHub's `contents/{path}` endpoint." | restates | `encodeRepoPath` and its body | None |
| L3 | 29 | 1 | "Strictly decodes a GitHub `contents` regular-file base64 payload." | test (held) | `test/merge-ready.pathPolicy.test.ts:896` "handles brought tickets, merge-base compare errors/truncation, diff edge cases, and baseSha policy loading" ("invalid base64" and "not a base64 regular file", `:1041`–`:1076`) | None |
| L4 | 55 | 1 | "Reads a protected JSON policy file strictly from `baseSha` on the forge; HTTP 404 is absent…" | test (held) | `test/merge-ready.pathPolicy.test.ts:896` "handles brought tickets, merge-base compare errors/truncation, diff edge cases, and baseSha policy loading" (HTTP 404 is absent at `:1101`; HTTP 403 and a garbled answer exit 2 at `:1110`–`:1126`) | None |

### `src/mergeReady/qualityAccounting.ts` (5)

| Row | Line | # | First words | Class | Destination | Burn-down ticket |
|---|---|---|---|---|---|---|
| Q1 | 1 (1–4) | 4 | "Complete quality accounting for `merge-ready` (spec §5.4, §5.5, §8)." | test (held) | `test/merge-ready.identities.test.ts:664` "enforces complete quality accounting: G1-G11 completeness, GC01 unarmed, GC02 G11 delegation, g6-slow resolution, coverage floor", `:2220` "validates quality accounting, declarations, G11 cross-leg proof, g6-slow, coverage boundaries, and replays", `:2510` "validates g6-slow deferred lane resolution and SHA bindings", `:2599` "validates coverage inventory policy and 4-metric boundary totals", `:2691` "validates behaviorReplay, refactorReplay, and quality ratchet/survivor boundaries". The text had drifted: it names G1–G11/G12, and the code also accepts G13 (`test/gate.comments.test.ts:997` "mergeReady qualityAccounting accepts G13 as optional or declared gate and rejects duplicate G13") | None |
| Q2 | 314 | 1 | "Validates complete §5.5 quality accounting across all paired CI leg receipts." | restates | `evaluateQualityAccounting` | None |

### `src/mergeReady/runtimeIdentity.ts` (8)

| Row | Line | # | First words | Class | Destination | Burn-down ticket |
|---|---|---|---|---|---|---|
| R1 | 1 (1–6) | 6 | "§5.10 actual runtime identity validation for `merge-ready` (plus Ticket 07 carried requirement)." | test (held) | `test/merge-ready.identities.test.ts:795` "blocks missing, non-deno, Node-compat-labeled, wrong-version, wrong-digest, and Deno-shim Node host evidence", `:846` "rejects candidate assertions, blanket permission grants, grant boundary claims, and historical Node / SUP-005 fixture evidence", `:880` "validates compiled runtime form only with accepted toolAssets.superman + denort provenance, …", `:2853` "rejects missing or invalid compiled provenance hashes in tool-assets.json", `:2946` "rejects all runtime masquerade, grant-claim, and nodeHost shim synonyms" | None |
| R2 | 131 | 1 | "Malformed file:// URI stays undefined." | test (held) | `test/merge-ready.identities.test.ts:1446` "covers runtime identity remaining edge cases", row "malformed file URI" (`:1557`), which expects "not a source file" | None |
| R3 | 371 | 1 | "Validates §5.10 actual runtime identity across every paired required CI leg." | restates | `evaluateRuntimeIdentities` | None |

### `src/mergeReady/types.ts` (1)

| Row | Line | # | First words | Class | Destination | Burn-down ticket |
|---|---|---|---|---|---|---|
| T1 | 1 | 1 | "Shared types and helpers across `src/mergeReady/*` admission modules." | restates | The file's path and exports | None |

### `src/release/assemble.ts` (4)

| Row | Line | # | First words | Class | Destination | Burn-down ticket |
|---|---|---|---|---|---|---|
| A1 | 1 (1–3) | 3 | "Unprivileged source and platform .tar.gz release bundle assembly…" | test (held) | `test/release.assemble.test.ts:314` "isAllowlistedBundlePath enforces source vs platform allowlists, forbidden exclusions, and path safety", `:377` "assembleSourceBundle, assemblePlatformBundle, extraction, and SHA256SUMS work end-to-end and fail closed on tampering", `:528` "assemble and verify fail closed on bad inputs, missing/non-MIT LICENSE, symlinks, tampering, and schema parity errors". "Unprivileged" restates: the module holds no upload or signing, and release authority is the v0 spec's §12.2, as in K1 and PR1. The spec and ADR citations are deleted | None |
| A2 | 82 | 1 | "Hard decompression bound; defaults to the release-bundle safety cap." | name | Rename the option `maxArchiveBytes` to `maxTarBytes`: it bounds gunzip's output, the tar stream (`decodeTarGz`'s `maxOutputLength`), not the archive's size, and so pairs with its default `DEFAULT_MAX_TAR_BYTES` (`src/release/tar.ts:7`, 128 MiB). "Hard" is held only in part: `test/release.assemble.test.ts:377` "assembleSourceBundle, assemblePlatformBundle, extraction, and SHA256SUMS work end-to-end…" fails extraction for `maxArchiveBytes: 1` (`:441`) and refuses `0` (`:449`). No test states that a limit which is not a positive integer is refused, and `gunzipSync` takes a `maxOutputLength` of `NaN` as no bound (measured on 2026-12-14 under Node 26.5.0: it decompressed 4096 of 4096 bytes), so a test that refuses a NaN limit is *missing* | Rename at `:83`, `:407`–`:411` and in the message "maxTarBytes must be a positive safe integer"; update `test/release.assemble.test.ts:441`, `:449`, `:451`. Add to `test/release.assemble.test.ts`: "extractVerifiedTarGz refuses a NaN maxTarBytes before decompression". `loadReleasePolicy(REPO_ROOT)`; call `extractVerifiedTarGz(Buffer.alloc(0), makeTempDir("superman-ext-nan-"), { policy, kind: "platform", overlaySkills: ["ship", "adr-rule"], maxTarBytes: Number.NaN })`; expect it to throw "maxTarBytes must be a positive safe integer". Red run: at `src/release/assemble.ts:408`, replace `!Number.isSafeInteger(maxTarBytes)` with `false`, a deliberate break; `decodeTarGz` then refuses the empty input as "archive is corrupted or exceeds decompression limit" |

### `src/release/checksums.ts` (2)

| Row | Line | # | First words | Class | Destination | Burn-down ticket |
|---|---|---|---|---|---|---|
| K1 | 1 (1–2) | 2 | "Deterministic SHA256SUMS formatting and fail-closed verification for…" | test (held) | `test/release.assemble.test.ts:377` "assembleSourceBundle, assemblePlatformBundle, extraction, and SHA256SUMS work end-to-end…" (the SHA256SUMS round trip with its input in reverse order, and the negative fixtures, from `:460`). "Without upload or signing authority" restates: the module holds no upload, and release authority is the v0 spec's §12.2 | None |

### `src/release/common.ts` (2)

| Row | Line | # | First words | Class | Destination | Burn-down ticket |
|---|---|---|---|---|---|---|
| CO1 | 1 (1–2) | 2 | "Shared fail-closed validation, hashing, and safe regular-file JSON helpers…" | restates | The exports (`failPolicy`, `sha256Hex`, `readRegularJsonFile`, `require*`) and their importers | None |

### `src/release/compile.ts` (5)

| Row | Line | # | First words | Class | Destination | Burn-down ticket |
|---|---|---|---|---|---|---|
| CP1 | 1 (1–5) | 5 | "Strict compile driver for all three documented release targets…" | test (held) | `test/release.compile.test.ts:84` "buildCompileInvocationPlan supports all 3 targets, verifies exact digests, and builds neutralized env -i argv", `:135` "buildCompileInvocationPlan rejects mismatched digests, missing files, and extraFlags", `:349` "validateCompileFlags and inspectEmbeddedCompileReport block forbidden flags and dev-module leakage", `:633` "auditCompileImportGraph accepts REPO_ROOT and rejects every forbidden import form" (`npm:`, `jsr:` and `https:` imports refused), `:1240` "compileReleaseBinary rejects compile command failures, embedded leaks, …". "Forbids compile-time downloads" is held by the `--cached-only` assertions at `:127`, inside `:84`, and at `:441`, inside `:349`. Why `env -i`: ADR 0016 (Q24) | None |

### `src/release/conformance-checks.ts` (6)

| Row | Line | # | First words | Class | Destination | Burn-down ticket |
|---|---|---|---|---|---|---|
| CC1 | 1 (1–3) | 3 | "Focused fixture and check helpers for the shared public CLI conformance suite…" | restates | The exported names `makeFixtureConfig`, `runLinkedWorktreeCheck`, `runNoninteractivePermissionCheck`, `runTimeoutSignalCleanupCheck` and `runAllThreeHarnessesSyncCheck` | None |
| CC2 | 386 and 409 | 2 | "Malformed .claude/settings.json leaves parsedClaude undefined."; "Malformed opencode.json leaves parsedOpenCode undefined." | test (held) | `test/release.conformance.test.ts:892` "conformance catches every individual CLI check violation, worktree/harness/timeout failure, and binary metadata failure/unknown", rows "harnesses sync claude corrupt JSON" (`:1201`) and "harnesses sync corrupt opencode.json" (`:1292`), each failing `all-three-harnesses-cli-sync` | None |
| CC3 | 468 | 1 | "Best-effort cleanup if the descendant exited between the probe and kill." | test (held) | `test/release.conformance.test.ts:2286` "runTimeoutSignalCleanupCheck and binary runNoninteractivePermissionCheck enforce descendant cleanup, …": a kill that throws `ESRCH` still yields `descendant=alive` (`:2447`–`:2460`) | None |

### `src/release/conformance.ts` (4)

| Row | Line | # | First words | Class | Destination | Burn-down ticket |
|---|---|---|---|---|---|---|
| CF1 | 1 (1–4) | 4 | "Shared public CLI and canonical on-disk asset conformance suite for both…" | test (held) | `test/release.conformance.test.ts:356` "TDD slice (a): public CLI conformance passes against an extracted source release from an unrelated cwd via neutralized env -i", `:534` "public CLI conformance runs identically against extracted compiled platform binary without deno on PATH"; `test/release.conformance.process.test.ts:24` "TDD slice (a): public CLI conformance passes against an extracted source release from an unrelated cwd under real Deno 2.9.8" | None |

### `src/release/import-audit.ts` (5)

| Row | Line | # | First words | Class | Destination | Burn-down ticket |
|---|---|---|---|---|---|---|
| IA1 | 1 (1–5) | 5 | "Token-aware static module import-graph auditor for release compilation." | workaround | `.archgate/adrs/WRK-005-release-import-audit.md` for "Reuses the bounded TypeScript/JavaScript lexer": the audit takes each file's tokens from that lexer, through the import of `mapBrackets`, `scanTokens` and `SourceToken` from `src/gates/mutationScope.ts` (`:8`), and holds no loop of its own over a file's characters. `.archgate/adrs/WRK-004-mutation-scope-lexer.md` for "bounded": the lexer's three loops walk `new Uint8Array(source.length)` (`src/gates/mutationScope.ts:105`, `:133`, `:242`), so each ends under every Stryker mutant. No disposition binds that file, while comparable scanners written as counter loops carry temporal dispositions (three for the quote-aware scanner of `src/gates/effectiveConfig.ts`, one for the pattern translator of `src/glob.ts`), and commit `8fe31570` (PR #72) gives the idiom's reason for another walk: "no re-entry guard can be mutated into nontermination". The commit that brought the lexer (`65c4c5ff`, ticket 06) states no reason, so this prose comment is the only text that marks the shape as deliberate. The rest is held by `test/release.compile.test.ts:633` "auditCompileImportGraph accepts REPO_ROOT and rejects every forbidden import form" (only `src/**/*.ts` outside `*.test.ts`; imports inside prose comments, strings and template literals ignored) | None |

### `src/release/manifest-types.ts` (2)

| Row | Line | # | First words | Class | Destination | Burn-down ticket |
|---|---|---|---|---|---|---|
| MT1 | 1 (1–2) | 2 | "Type definitions for the adopted release-assets manifest…" | restates | The file's path, `RELEASE_ASSETS_SCHEMA` and the type names; the manifest's path is the literal at `src/release/manifest.ts:472` | None |

### `src/release/manifest.ts` (4)

| Row | Line | # | First words | Class | Destination | Burn-down ticket |
|---|---|---|---|---|---|---|
| MF1 | 1 (1–4) | 4 | "Strict loader and validator for the adopted release-assets manifest…" | test (held) | `test/release.manifest.test.ts:75` "loadReleasePolicy loads the adopted manifest, tool-assets, and 4 runtime manifests unchanged", `:173` "loadReleasePolicy fails closed on top-level, product, distribution, toolchain, and provenance incompatibilities" and `:296` "loadReleasePolicy fails closed on targets, tool-assets, and runtime manifest drift" | None |

### `src/release/platform-inspect.ts` (5)

| Row | Line | # | First words | Class | Destination | Burn-down ticket |
|---|---|---|---|---|---|---|
| PI1 | 1 (1–3) | 3 | "Native binary platform metadata verification (macOS Mach-O LC_BUILD_VERSION…" | test (held) | `test/release.conformance.test.ts:1398` "inspectPlatformBinary rejects cross-host substitution and verifies macOS ARM64/Mach-O/codesign/quarantine and Linux ELF/GLIBC metadata"; `test/release.platform-inspect.process.test.ts:15` "inspectPlatformBinary parses a real native executable with the host platform tools" | None |
| PI2 | 229 (229–230) | 2 | "Minimal Linux hosts may ship LLVM without binutils; llvm-readelf emits the…" | test (missing) | `test/release.conformance.test.ts:1398` "inspectPlatformBinary rejects cross-host substitution and verifies …" covers `readelf` failing and absent (`:2118`–`:2136`) and never `llvm-readelf` succeeding | Add to `test/release.conformance.test.ts`: "a Linux host without readelf inspects the binary with llvm-readelf". Record the output of `llvm-readelf -h -l -d -V denort` once and keep it as `test/fixtures/llvm-readelf-23.1.7-denort-2.9.9-linux-x64.txt`, in the `<source>-<version>` form of `test/fixtures/csharp-comment-source-11.0.101.json`: `llvm-readelf` from LLVM 23.1.7 (on 2026-12-14 the Homebrew build at `/opt/homebrew/opt/llvm/bin/llvm-readelf`, not on `PATH`), and `denort` from the pinned `denort-x86_64-unknown-linux-gnu.zip` of Deno 2.9.9 (`.superman/ci/tool-assets.json`, `denort`, `linux-x64`), checked against its `sha256` there; it is the runtime the linux-x64 release binary is compiled onto. In the test, call `inspectPlatformBinary` with `platform` and `hostPlatform` `linux-x64`, as `test/release.conformance.test.ts:2128` does, with a `responderHost` that answers `readelf` with `{ throwNotFound: true }` and `llvm-readelf` with status 0 and the fixture's text; expect `minimumOsVerified` true and no unknowns. The expected interpreter and GLIBC ceiling come from the release manifest (`src/release/platform-inspect.ts:275`, `:284`), so check the recording against them before relying on it. If they disagree, stop and report; do not edit the manifest or the fixture. `LINUX_X64_READELF_OK` is GNU `readelf` output and would not show that `llvm-readelf` prints the view the parser reads. Red run: drop `"llvm-readelf"` from the list at `src/release/platform-inspect.ts:233`; the inspection then reports an unknown and `minimumOsVerified` is false |

### `src/release/provenance-types.ts` (2)

| Row | Line | # | First words | Class | Destination | Burn-down ticket |
|---|---|---|---|---|---|---|
| PT1 | 1 (1–2) | 2 | "Shared TypeScript contracts for `superman.release-provenance/1` release…" | restates | `RELEASE_PROVENANCE_SCHEMA` and the type names | None |

### `src/release/provenance-validate.ts` (6)

| Row | Line | # | First words | Class | Destination | Burn-down ticket |
|---|---|---|---|---|---|---|
| PV1 | 1 (1–6) | 6 | "Fail-closed validator for `superman.release-provenance/1` manifests consumed…" | test (held) | `test/release.provenance.test.ts:756` "validateReleaseProvenance rejects every tampered top-level, sourceArchive, sourceMeasurement, Trivy, and platform field". The ticket citation is deleted | None |

### `src/release/provenance.ts` (4)

| Row | Line | # | First words | Class | Destination | Burn-down ticket |
|---|---|---|---|---|---|---|
| PR1 | 1 (1–4) | 4 | "Data-only build, provenance, digest, and conformance manifest builder…" | test (held) | `test/release.provenance.test.ts:163` "buildReleaseProvenance emits every required manifest field, propagates source unknowns, and validates release readiness", `:380` "buildReleaseProvenance blocks on missing/skipped/cross-host legs, cross-binding mismatches, unverified denortZip, and NaN/bad source metrics". "Grants no upload/signing authority" restates; release authority is the v0 spec's §12.2 | None |

### `src/release/startup-env.ts` (4)

| Row | Line | # | First words | Class | Destination | Burn-down ticket |
|---|---|---|---|---|---|---|
| SE1 | 1 (1–2) | 2 | "Q23 forbidden-flag enforcement and Q24 pre-entry env -i startup…" | restates | `MANDATORY_Q23_FORBIDDEN_FLAGS`, `buildNeutralizedEnv`, `buildEnvILaunchArgv` and their importers `compile.ts`, `conformance.ts`, `manifest.ts` | None |
| SE2 | 56 (56–57) | 2 | "Match the flag, its `--flag=value` form, and family variants such as…" | test (held) | `test/release.manifest.test.ts:740` "assertNoForbiddenFlags, buildNeutralizedEnv, and buildEnvILaunchArgv enforce Q23/Q24 strictly" (`--allow-ffi=/tmp/x.so` and `-c=evil.json` refused) and `:386` "loadReleasePolicy enforces Q23 capabilities, Q24 startup neutralization, and compileRecipe/sourceLaunch parity", row "forbidden unstable family flag in isolationFlags" (`--unstable-kv`, `:573`) | None |

### `src/release/tar.ts` (3)

| Row | Line | # | First words | Class | Destination | Burn-down ticket |
|---|---|---|---|---|---|---|
| TA1 | 1 (1–2) | 2 | "Deterministic POSIX USTAR .tar.gz encoder and fail-closed decoder with zero…" | workaround | `.archgate/adrs/WRK-002-release-archive-codec.md`, its second entry, for "bounded iteration (no while loops)": `decodeTarFrom` nests two `for…of` loops over one 512-slot array. WRK-002 describes the loops by what they do, not by the constant's name, because this row renames the constant. Replace `BATCH_STEPS` with `HEADERS_PER_BATCH` (the number 512) and `HEADER_BATCH` (`Array.from({ length: HEADERS_PER_BATCH })`): the two nested loops read at most `HEADERS_PER_BATCH` × `HEADERS_PER_BATCH` headers, whatever the caller's `maxTarBytes`. At 512 bytes a header, that bound equals the default limit `DEFAULT_MAX_TAR_BYTES` only: a caller that raises the limit still stops the decoder at 512 × 512 headers, and the decode then fails closed (`src/release/tar.ts:176`–`:181`). The names state the batch, not that relation, so they hold for every caller. Determinism and fail-closed decoding are held by `test/release.assemble.test.ts:78` "encodeTarGz and decodeTarGz are deterministic, POSIX-tar compatible, preserve modes, and handle USTAR prefix paths" and `:150` "encodeTarGz and decodeTarGz fail closed on collisions, long unsplit paths, corrupt archives, symlinks, and hardlinks"; zero third-party runtime dependencies is SUP-001 (ADR 0003) | Replace `BATCH_STEPS` at `:10` with the two constants and use `HEADER_BATCH` at `:136` and `:137`; keep the nested `for…of` shape and the file's path (step 4) |
| TA2 | 102 | 1 | "Deterministic RFC 1952 header: zero mtime (bytes 4..7) and set Unix OS byte (byte 9)." | workaround | `.archgate/adrs/WRK-002-release-archive-codec.md`, its first entry: the OS byte, and the zeroed modification time that only guards the same digest. The outcome is also held by `test/release.assemble.test.ts:78` "encodeTarGz and decodeTarGz are deterministic, POSIX-tar compatible, preserve modes, and handle USTAR prefix paths" (bytes 4–7 are 0, byte 9 is 3) | Keep the file's path (step 4) |

## Destinations this PR writes

- **`GLOSSARY.md`, Hook receipt** (row H5, beside the test it adds). The glossary's **Receipt** is the evidence record of one gate run. The record that `hookPreCommit` writes (`schema/hook.v1.json`, `writeHookReceipt`) is of a different kind: it explains a hook run's result, also for a refusal before any gate runs (`supermanExit` 2, `lefthookExit` null), and nothing admits it as evidence. Without a term, the name "hook receipt" reads as a receipt in the glossary's sense.
- **`.archgate/adrs/WRK-001-hook-adapter-lefthook.md`** (row H4), scoped to `src/hooks/preCommit.ts`, with two Lefthook 2.3.2 entries measured with the pinned binary on darwin-arm64. A job that exits 2 makes Lefthook exit 1 (2026-12-14); the retirement condition keeps the reading of the gate receipt, because Lefthook also exits 0 without running the job when nothing is staged (measured the same day). And Lefthook hides a staged file's unstaged changes while its job runs unless the run carries `--no-stage-fixed`, which the adapter's argv does (2026-12-15; v0 spec §5.6). No prose comment of the slice states the second reason; `src/templates/lefthook.ts:1`–`:6` does, in a later slice, whose harvest finds the entry here.
- **`.archgate/adrs/WRK-002-release-archive-codec.md`** (rows TA2 and TA1), scoped to `src/release/tar.ts`, with two entries. The gzip header's OS byte from Deno 2.9.9 and Node 26.5.0 on darwin-arm64 is 19, measured on 2026-12-14; zlib writes 3 on Linux. And Stryker 10.1.1's mutants of a `while` or counter loop can run forever, while G6 counts no Timeout as Killed; the decoder's two nested `for…of` loops over one 512-slot array end under every mutant.
- **`.archgate/adrs/WRK-003-merge-ready-line-diff.md`** (row P2), scoped to `src/mergeReady/pathPolicy.ts`: the line diff finds its span with `findIndex`, where `src/diff.ts` uses `while` loops and carries five temporal dispositions.
- **`.archgate/adrs/WRK-004-mutation-scope-lexer.md`** (row IA1), scoped to `src/gates/mutationScope.ts`, outside the slice: the lexer's three loops each walk an array as long as the source.
- **`.archgate/adrs/WRK-005-release-import-audit.md`** (row IA1), scoped to `src/release/import-audit.ts`: the audit reuses that lexer, and walks the import graph over the finite list of files under `src/` (`:195`), a site no prose comment names.
- **`.archgate/adrs/WRK-006-release-platform-inspect.md`**, scoped to `src/release/platform-inspect.ts`: the comparison of a binary's GLIBC versions with the manifest's ceiling walks an array of indices (`:35`), a site no prose comment names. This site and the audit's queue walk are recorded because their loop shape is the workaround, not because a prose comment marks it.
- **One Stryker entry, five copies.** WRK-002 to WRK-006 carry the same Stryker entry: the same heading, the same five bullets in the same order and the same text, except the site's own "What the code does". Each says what the shape guarantees and what it does not: the loop ends under every mutant, and whether Stryker then reports a Timeout depends on its hit limit, 100 times the dry run's hits of the mutated code (`HIT_LIMIT_FACTOR` in `@stryker-mutator/core` 10.1.1). The other way out is a temporal disposition: on 2026-12-14 `.superman/ci/mutation-dispositions.json` holds 19 temporal dispositions, of 88 in all, 17 of them for loop mutants in six files. Each ADR's Decision says it explains the shape where the code has it and gives no reason to rewrite a correct `while` loop elsewhere (decision D11). No ADR names an identifier that this record or a later harvest may rename: each cites the code by path and by what it does.
- **No why ADR.** The candidates fail the three conditions or are already recorded: recomputing G4 from the forge (P1) is the v0 spec's §9.2 condition 5; reading protected policy at the base (L1) is stated by the test L1 adds, and the v0 spec states the same base-revision read for `.superman/ci/execution-profiles.json` (§5.5); `env -i` before runtime entry (CP1) is ADR 0016 (Q24); the release modules' lack of upload authority (K1, PR1) is the v0 spec's §12.2; Lefthook's `sh -c` (H1) is ADR 0003 and SUP-003. The loop shapes (P2, TA1, IA1) compensate for a tool, so their homes are the workaround ADRs WRK-002 to WRK-005.
