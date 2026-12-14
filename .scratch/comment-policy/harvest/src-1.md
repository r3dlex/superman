# Burn-down harvest: `src/` slice 1

**Slice:** `src/mergeReady/`, `src/release/` and `src/hooks/`, measured on `origin/main` at `eef1ea1e` on 2026-12-14. **Order:** André's choice C30 (2026-12-14) makes this slice the tracer of round 1; the spec's *Per area* step puts this record, its glossary term and its workaround ADRs into one spec-kind PR before the ticket that removes the prose comments.

This record decides, for each of the 109 prose comments that `.superman/comment-baselines.json` records in these 24 files, where its meaning lives once the prose comment is gone. The removal ticket works from this record alone. Every line number is a line at `eef1ea1e`.

## Counts

### Per class

| Class | Prose comments | Rows | What the removal ticket does |
|---|---|---|---|
| restates | 23 | 13 | Deletes the prose comment |
| name | 6 | 5 | Renames the identifier the row names, then deletes the prose comment |
| test | 76 | 27 | Deletes the prose comment; for the 3 rows marked *missing* (7 prose comments) it first adds the test the row describes |
| term | 1 | 1 | Deletes the prose comment; `GLOSSARY.md` gains **Hook receipt** in this PR |
| why | 0 | 0 | Nothing |
| workaround | 3 | 3 | Deletes the prose comment; `WRK-001` and `WRK-002` land in this PR |
| directive | 0 | 0 | Nothing: no file in the slice holds a tool directive |
| **Total** | **109** | **49** | |

Of the 76 *test* prose comments, 69 state behavior that an existing test already states (marked *held*); the row names that test by file and line.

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

1. **Enumeration.** The prose comments were listed with G13's own TypeScript scanner, not with a pattern written for this record: `scanTsJsComments` from `src/gates/commentTsScanner.ts` with `{ jsx: false, typescript: true }`, then `filterProseComments` from `src/gates/commentDirectives.ts` with the directives of `.superman/comment-baselines.json`, which is what `src/gates/commentGate.ts` does for a TypeScript file. The throwaway script below ran under Node 26.5.0 from outside the lane, with the lane's root as its first argument and `counts` or `list` as its second. Its `counts` output ended `files 24  measured 109  baseline 109  mismatched files 0`.
2. **Reading.** Each prose comment was read with the code around it, its callers and the tests that drive it. A row names a test by its file and the line of its `test(` call, and, inside a test that holds several scenarios, the row or assertion that states the behavior.
3. **Classing.** A row's class is the action its meaning needs. *restates*: the code, its names or its imports already say it, or it cites a record (the spec's *Solution* table deletes a citation; the record cites the code). *name*: an identifier must change so that the name carries the meaning. *test*: it states behavior; *held* names the existing test that states it, *missing* describes the test to add. *term*, *why*, *workaround* and *directive* as the brief defines them. A prose comment whose sentences carry several meanings takes the class of the one that needs a new home; the destination column says where the other sentences already live.
4. **Grouping.** A row groups prose comments only where they carry one meaning: a multi-line `//` header is one row, and two prose comments in different places share a row only when they state one behavior (L1, CC2).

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

## What the removal ticket does

1. **Delete all 109 prose comments** in the 24 files. No tool directive remains, so each file measures 0 afterwards.
2. **Five renames** (rows H2, E2, P2, A2, TA1):

   | Row | Now | New name | Where |
   |---|---|---|---|
   | H2 | `runGateReceipt` | `gateReceiptOfThisRun` | `src/hooks/preCommit.ts:136`, `:263` |
   | E2 | `evaluateExecutionIdentities` | `evaluateExecutionIdentitiesAndQuality` | `src/mergeReady/executionIdentities.ts:448`; `src/merge-ready.ts:26`, `:584` |
   | P2 | `buildUnifiedDiff` | `zeroContextLineDiff` | `src/mergeReady/pathPolicy.ts:127`, `:239` |
   | A2 | `maxArchiveBytes` (option, local and message) | `maxDecompressedBytes` | `src/release/assemble.ts:83`, `:407`–`:411`; `test/release.assemble.test.ts:441`, `:449`, `:451` |
   | TA1 | `BATCH_STEPS` | `SQRT_MAX_TAR_ENTRIES` | `src/release/tar.ts:10`, `:136`, `:137` |

   None of the new names occurs in `src/` or `test/` at `eef1ea1e`.
3. **Three tests to add** before their prose comments go (rows H3, L1, PI2). Each row says the file, the title, the setup and the assertion, and why the test fails if the behavior changes.
4. **Keep two paths.** `src/hooks/preCommit.ts` is the scope of `WRK-001` and `src/release/tar.ts` the scope of `WRK-002`. The ticket must not rename, move, delete or empty either file: a ticket PR may not change `.archgate/adrs/`, and a workaround ADR whose scope matches no file fails `workaround-adr-valid` (spec, *Per area*). No rename in this record moves a file.
5. **Baselines.** All 24 entries leave `.superman/comment-baselines.json` once the files measure 0. While SUP-011 runs without G13 here, it reports each lowered file as information, and a spec-kind PR removes the entries; once G13 is armed in this repository (C31), the ticket PR removes them itself (ADR 0004, 2026-12-13 amendment).
6. **Mutation.** `.superman/ci/mutation-dispositions.json` binds none of the 24 files and not `src/merge-ready.ts`, so the ticket reopens no disposition. A line that is only deleted enters no G6 scope. The renames change lines in `src/hooks/preCommit.ts`, `src/mergeReady/executionIdentities.ts`, `src/mergeReady/pathPolicy.ts`, `src/release/assemble.ts`, `src/release/tar.ts` and `src/merge-ready.ts`; under decision D15 (v0 ticket 54, merged at `fecf7440`) G6 mutates the nodes that lie wholly inside those changed lines.
7. **One file outside the slice.** E2 changes `src/merge-ready.ts`, which belongs to the slice of a later ticket (`src` top level). Its prose comments stay for that ticket.
8. **No doctest.** No documentation comment in the slice holds an executable example (story 47).

## Rows

Columns: the row id, the line where the prose comment starts (with the lines a group spans), the prose comments the row covers, the first words, the class, the destination, and what the removal ticket does beyond deleting the prose comment.

### `src/hooks/preCommit.ts` (6)

| Row | Line | # | First words | Class | Destination | Removal ticket |
|---|---|---|---|---|---|---|
| H1 | 1 (1–13) | 1 | "The controlled hook adapter. The generated Git hook is an accepted-runtime entry…" | workaround | `.archgate/adrs/WRK-001-hook-adapter-lefthook.md`, entry "Lefthook runs even a static command through `sh`" (the `sh -c` sentences). The other sentences are held by `test/hook.precommit.test.ts:293` "the adapter validates then runs the one static Lefthook argv" (it also asserts no install, stash or stage call and an unchanged index), `:318`, `:342`, `:351`, `:361`, `:411`, `:488`. "Rewrites Git config" restates: the adapter holds no Git config write | Keep the file's path (step 4) |
| H2 | 131 (131–135) | 1 | "The gate receipt this run produced. Names sort by HEAD sha, not time…" | name | Rename `runGateReceipt` to `gateReceiptOfThisRun`. The selection rules are held by `:555` "the gate receipt is this run's, not the lexically last HEAD's", `:569` "two gate receipts from this run are ambiguous, not a pass", `:728` "a gate receipt that starts exactly when the run starts is fresh", `:740` "a gate receipt with an array startedAt is not fresh"; the reason (names sort by SHA) is also in `WRK-001` | Rename at `:136` and `:263` |
| H3 | 148 | 1 | "an unreadable receipt cannot be placed in time, so it vouches for no run" | test (missing) | `:581` "a malformed gate receipt is not a pass" covers only an unreadable receipt that is the sole one, which fails whether the loop skips it or not | Add to `test/hook.precommit.test.ts`: "an unreadable gate receipt beside this run's receipt is skipped and the hook passes". `fastFixture()`; before `fix.run()`, write `gate.pre-commit-${"f".repeat(40)}-2999-01-01T00-00-00-000Z.json` holding `not json` into `fix.receiptDir`; expect exit 0 and a hook receipt with `supermanExit: 0`. It fails if the `continue` at `:148` becomes an invalid or ambiguous result |
| H4 | 194 (194–199) | 1 | "Validate, then delegate one static job. A missing/wrong tool, an unexpected config…" | workaround | `WRK-001`, entry "Lefthook exits 1 for every failed job" (exit 1 for a gate failure; the hook receipt keeps Superman's 1 or 2). Held by `:377` "the hook receipt keeps Superman's 1 and 2 even though Lefthook returns 1"; the exit-2 refusals before Lefthook runs by `:318`, `:331`, `:342`, `:361` | None |
| H5 | 216 | 1 | "A fail-closed pre-run refusal still leaves the diagnostic hook receipt." | term | `GLOSSARY.md` **Hook receipt** (added in this PR). The behavior is held by `:718` "a refusal hook receipt records a plausible duration (a ceiling, not AC 21)", which reads the hook receipt a refusal wrote | None |
| H6 | 286 | 1 | "Lefthook's exit and Superman's receipt disagree: a tool failure, not a pass." | test (held) | `:700` "Lefthook and the Superman receipt disagreeing is a tool failure", `:794` "Lefthook failing while the receipt passes is a disagreement" | None |

### `src/mergeReady/coverageReplay.ts` (5)

| Row | Line | # | First words | Class | Destination | Removal ticket |
|---|---|---|---|---|---|---|
| C1 | 1 (1–3) | 3 | "Four-metric coverage inventory and G9 replay/quality validators for `merge-ready`." | restates | It summarizes the two exported validators, whose rows C2 and C3 carry the behaviors; the alignment with `src/gates/coverage.ts` shows in the import of `CoverageInventoryPolicy` | None |
| C2 | 98 | 1 | "Validates receipt coverage inventories, file membership, 0/0 prohibition, and four-metric floors." | test (held) | `test/merge-ready.identities.test.ts:2599` "validates coverage inventory policy and 4-metric boundary totals" (omitted inventoried file, below the 90% floor); `:3043` (unexpected reported file, duplicate file across inventories, "non-empty inventory cannot report 0 lines and 0 statements" at `:3297`) | None |
| C3 | 216 | 1 | "Validates G9 behavior/refactor replay bindings and receipt quality ratchet/critical survivor status." | test (held) | `test/merge-ready.identities.test.ts:2691` "validates behaviorReplay, refactorReplay, and quality ratchet/survivor boundaries" | None |

### `src/mergeReady/executionIdentities.ts` (6)

| Row | Line | # | First words | Class | Destination | Removal ticket |
|---|---|---|---|---|---|---|
| E1 | 1 (1–5) | 5 | "§5.5/§8 execution-identity validation for `merge-ready` (plus Ticket 07 carried requirement)." | test (held) | `test/merge-ready.identities.test.ts:533` (missing, unknown, unapproved or mismatched profiles), `:566` (hosted substitutions, forged env-only identities, labels-only proof without forge runner identity), `:599` (GC05 candidate asset refusal, historical and aggregator refusals). The spec and ticket citations are deleted | None |
| E2 | 447 | 1 | "Validates §5.5/§8 execution identities and complete quality accounting for all paired required legs." | name | Rename `evaluateExecutionIdentities` to `evaluateExecutionIdentitiesAndQuality`, so that the call in `src/merge-ready.ts` says it also runs `evaluateQualityAccounting`. Held by `:664` "enforces complete quality accounting: …" | Rename at `executionIdentities.ts:448` and `src/merge-ready.ts:26`, `:584` (step 7) |

### `src/mergeReady/mutationAudit.ts` (5)

| Row | Line | # | First words | Class | Destination | Removal ticket |
|---|---|---|---|---|---|---|
| M1 | 1 (1–3) | 3 | "§5.4 / Gate 1 M07 mutation-audit consequences for `merge-ready`." | restates | Citations; the imports of `evaluateBroadAuditClock` and `verifyBroadMutationDelegation` and the path list of `loadProtectedPolicyBundle` show where the broad-audit state comes from | None |
| M2 | 4 | 1 | "Kept strictly separate from Ticket 23's optimization-safety ledger." | test (held) | `test/merge-ready.mutationAudit.test.ts:725` "… rejects optimization-safety ledger substitution"; `GLOSSARY.md` already separates **Safety ledger** and **Broad audit** | None |
| M3 | 224 | 1 | "Evaluates §5.4 broad mutation-audit merge consequences against protected base-branch state." | restates | `evaluateMutationAudit` and `MutationAuditInput` | None |

### `src/mergeReady/pathPolicy.ts` (8)

| Row | Line | # | First words | Class | Destination | Removal ticket |
|---|---|---|---|---|---|---|
| P1 | 1 (1–5) | 5 | "Condition 5 forge-recomputed G4 path policy (spec §5.4, §9.2)." | test (held) | `test/merge-ready.pathPolicy.test.ts:655` "fails condition 5 alone when forge file list touches a protected path while CI receipt reports G4 pass". The decision is in the v0 spec, §9.2 condition 5: "recomputed from `gh api …/pulls/<n>/files`, not trusted from CI" | None |
| P2 | 126 | 1 | "Minimal exact line diff between two file revisions (zero `while`/counter loops)." | name | Rename `buildUnifiedDiff` to `zeroContextLineDiff`: it answers, for one file of the forge-backed `ExecHost`, the `git diff -U0` that `src/gates/pathPolicy.ts:348` and `src/gates/traceability.ts:240` run. "Minimal" was inaccurate: it emits one span between the common prefix and suffix. The `while` remark goes: `src/diff.ts:11` and `src/forge.ts:192` hold `while` loops, and G6 confirms a timeout whose isolated replay reaches Stryker's hit limit (`confirmTimeouts`, `src/gates/mutation.ts:922`), so no rule requires the shape. Held by `test/merge-ready.forgeGitHost.test.ts:141`, `:168` | Rename at `:127` and `:239`. The prose comment at `test/merge-ready.pathPolicy.test.ts:1568` names `buildUnifiedDiff` and leaves with the `test/` round |
| P3 | 313 | 1 | "Fetches the PR's changed file list from the forge (including renamed `previous_filename`)." | test (held) | `test/merge-ready.pathPolicy.test.ts:686` "… or renames a protected file" (`previous_filename: "biome.json"` at `:718`); `:833` (an unsafe `previous_filename` at `:881`) | None |
| P4 | 328 | 1 | "Recomputes full G4 path policy and ticket traceability from forge files and trees." | restates | `evaluateForgePathPolicy` and its calls of `evaluatePathPolicy` and `resolveTicketTraceability` | None |

### `src/mergeReady/policyLoader.ts` (7)

| Row | Line | # | First words | Class | Destination | Removal ticket |
|---|---|---|---|---|---|---|
| L1 | 1 (1–3) and 83 | 4 | "Protected base-branch policy loader for `merge-ready`…"; "Loads all governing protected policy files strictly anchored to `baseSha`…" | test (missing) | The working-tree side is held: `test/merge-ready.pathPolicy.test.ts:896` (a local `bootstrap.json` does not stand in for the forge's HTTP 404, at `:1101`) and `test/merge-ready.mutationAudit.test.ts:1325`. No test shows that a policy file the head changes is not read | Add to `test/merge-ready.pathPolicy.test.ts`: "merge-ready reads protected policy at the base: a bootstrap.json only the head holds is missing". `buildState({ baseOverrides: { ".superman/ci/bootstrap.json": undefined }, headOverrides: { ".superman/ci/bootstrap.json": { text: JSON.stringify(defaultBootstrapJson()) } } })`; expect exit 1 and stderr containing "protected .superman/ci/bootstrap.json is missing". The fake forge answers `contents/…?ref=` from the head's files when the ref is the head (`:566`), so the test fails if the loader reads at the head |
| L2 | 21 | 1 | "Encodes each path segment for GitHub's `contents/{path}` endpoint." | restates | `encodeRepoPath` and its body | None |
| L3 | 29 | 1 | "Strictly decodes a GitHub `contents` regular-file base64 payload." | test (held) | `test/merge-ready.pathPolicy.test.ts:896` ("invalid base64" and "not a base64 regular file", `:1041`–`:1076`) | None |
| L4 | 55 | 1 | "Reads a protected JSON policy file strictly from `baseSha` on the forge; HTTP 404 is absent…" | test (held) | `test/merge-ready.pathPolicy.test.ts:896` (HTTP 404 is absent at `:1101`; HTTP 403 and a garbled answer exit 2 at `:1110`–`:1126`) | None |

### `src/mergeReady/qualityAccounting.ts` (5)

| Row | Line | # | First words | Class | Destination | Removal ticket |
|---|---|---|---|---|---|---|
| Q1 | 1 (1–4) | 4 | "Complete quality accounting for `merge-ready` (spec §5.4, §5.5, §8)." | test (held) | `test/merge-ready.identities.test.ts:664` "enforces complete quality accounting: G1-G11 completeness, GC01 unarmed, GC02 G11 delegation, g6-slow resolution, coverage floor", `:2220`, `:2510`, `:2599`, `:2691`. The text had drifted: it names G1–G11/G12, and the code also accepts G13 (`test/gate.comments.test.ts:997`) | None |
| Q2 | 314 | 1 | "Validates complete §5.5 quality accounting across all paired CI leg receipts." | restates | `evaluateQualityAccounting` | None |

### `src/mergeReady/runtimeIdentity.ts` (8)

| Row | Line | # | First words | Class | Destination | Removal ticket |
|---|---|---|---|---|---|---|
| R1 | 1 (1–6) | 6 | "§5.10 actual runtime identity validation for `merge-ready` (plus Ticket 07 carried requirement)." | test (held) | `test/merge-ready.identities.test.ts:795` (missing, non-deno, Node-compat-labeled, wrong-version, wrong-digest and Deno-shim Node host evidence), `:846` (candidate assertions, blanket grants, grant boundary claims, historical Node and SUP-005 fixture evidence), `:880` (compiled launch form and its provenance), `:2853`, `:2946` | None |
| R2 | 131 | 1 | "Malformed file:// URI stays undefined." | test (held) | `test/merge-ready.identities.test.ts:1446` "covers runtime identity remaining edge cases", row "malformed file URI" (`:1557`), which expects "not a source file" | None |
| R3 | 371 | 1 | "Validates §5.10 actual runtime identity across every paired required CI leg." | restates | `evaluateRuntimeIdentities` | None |

### `src/mergeReady/types.ts` (1)

| Row | Line | # | First words | Class | Destination | Removal ticket |
|---|---|---|---|---|---|---|
| T1 | 1 | 1 | "Shared types and helpers across `src/mergeReady/*` admission modules." | restates | The file's path and exports | None |

### `src/release/assemble.ts` (4)

| Row | Line | # | First words | Class | Destination | Removal ticket |
|---|---|---|---|---|---|---|
| A1 | 1 (1–3) | 3 | "Unprivileged source and platform .tar.gz release bundle assembly…" | test (held) | `test/release.assemble.test.ts:314` (source and platform allowlists, forbidden exclusions, path safety), `:377` (assembly, verified extraction and SHA256SUMS end to end, failing closed on tampering), `:528`. The spec and ADR citations are deleted | None |
| A2 | 82 | 1 | "Hard decompression bound; defaults to the release-bundle safety cap." | name | Rename the option `maxArchiveBytes` to `maxDecompressedBytes`: it bounds gunzip's output (`decodeTarGz`'s `maxOutputLength`), not the archive's size, and its default is `DEFAULT_MAX_TAR_BYTES` (`src/release/tar.ts:7`, 128 MiB). Held by `test/release.assemble.test.ts:377` (`maxArchiveBytes: 1` fails extraction at `:441`; `0` is refused at `:449`) | Rename at `:83`, `:407`–`:411` and in the message "maxDecompressedBytes must be a positive safe integer"; update `test/release.assemble.test.ts:441`, `:449`, `:451` |

### `src/release/checksums.ts` (2)

| Row | Line | # | First words | Class | Destination | Removal ticket |
|---|---|---|---|---|---|---|
| K1 | 1 (1–2) | 2 | "Deterministic SHA256SUMS formatting and fail-closed verification for…" | test (held) | `test/release.assemble.test.ts:377` (the SHA256SUMS round trip with its input in reverse order, and the negative fixtures, from `:460`). "Without upload or signing authority" restates: the module holds no upload, and release authority is the v0 spec's §12.2 | None |

### `src/release/common.ts` (2)

| Row | Line | # | First words | Class | Destination | Removal ticket |
|---|---|---|---|---|---|---|
| CO1 | 1 (1–2) | 2 | "Shared fail-closed validation, hashing, and safe regular-file JSON helpers…" | restates | The exports (`failPolicy`, `sha256Hex`, `readRegularJsonFile`, `require*`) and their importers | None |

### `src/release/compile.ts` (5)

| Row | Line | # | First words | Class | Destination | Removal ticket |
|---|---|---|---|---|---|---|
| CP1 | 1 (1–5) | 5 | "Strict compile driver for all three documented release targets…" | test (held) | `test/release.compile.test.ts:84` (all three targets, exact digests, neutralized `env -i` argv), `:135` (mismatched digests, missing files, `extraFlags`), `:349` (forbidden flags, dev-module leakage), `:633` (`npm:`, `jsr:` and `https:` imports refused, so nothing downloads at compile time), `:1240`. Why `env -i`: ADR 0016 (Q24) | None |

### `src/release/conformance-checks.ts` (6)

| Row | Line | # | First words | Class | Destination | Removal ticket |
|---|---|---|---|---|---|---|
| CC1 | 1 (1–3) | 3 | "Focused fixture and check helpers for the shared public CLI conformance suite…" | restates | The exported names `makeFixtureConfig`, `runLinkedWorktreeCheck`, `runNoninteractivePermissionCheck`, `runTimeoutSignalCleanupCheck` and `runAllThreeHarnessesSyncCheck` | None |
| CC2 | 386 and 409 | 2 | "Malformed .claude/settings.json leaves parsedClaude undefined."; "Malformed opencode.json leaves parsedOpenCode undefined." | test (held) | `test/release.conformance.test.ts:892`, rows "harnesses sync claude corrupt JSON" (`:1201`) and "harnesses sync corrupt opencode.json" (`:1292`), each failing `all-three-harnesses-cli-sync` | None |
| CC3 | 468 | 1 | "Best-effort cleanup if the descendant exited between the probe and kill." | test (held) | `test/release.conformance.test.ts:2286`: a kill that throws `ESRCH` still yields `descendant=alive` (`:2447`–`:2460`) | None |

### `src/release/conformance.ts` (4)

| Row | Line | # | First words | Class | Destination | Removal ticket |
|---|---|---|---|---|---|---|
| CF1 | 1 (1–4) | 4 | "Shared public CLI and canonical on-disk asset conformance suite for both…" | test (held) | `test/release.conformance.test.ts:356` (extracted source release, unrelated cwd, neutralized `env -i`), `:534` (extracted compiled binary without deno on PATH); `test/release.conformance.process.test.ts:24` | None |

### `src/release/import-audit.ts` (5)

| Row | Line | # | First words | Class | Destination | Removal ticket |
|---|---|---|---|---|---|---|
| IA1 | 1 (1–5) | 5 | "Token-aware static module import-graph auditor for release compilation." | test (held) | `test/release.compile.test.ts:633` "auditCompileImportGraph accepts REPO_ROOT and rejects every forbidden import form" (only `src/**/*.ts` outside `*.test.ts`; imports inside prose comments, strings and template literals ignored). The reuse of the lexer shows in the import from `src/gates/mutationScope.ts` | None |

### `src/release/manifest-types.ts` (2)

| Row | Line | # | First words | Class | Destination | Removal ticket |
|---|---|---|---|---|---|---|
| MT1 | 1 (1–2) | 2 | "Type definitions for the adopted release-assets manifest…" | restates | The file's path, `RELEASE_ASSETS_SCHEMA` and the type names; the manifest's path is the literal at `src/release/manifest.ts:472` | None |

### `src/release/manifest.ts` (4)

| Row | Line | # | First words | Class | Destination | Removal ticket |
|---|---|---|---|---|---|---|
| MF1 | 1 (1–4) | 4 | "Strict loader and validator for the adopted release-assets manifest…" | test (held) | `test/release.manifest.test.ts:75` (loads the manifest, `tool-assets.json` and the four runtime manifests unchanged), `:173` and `:296` (fails closed on incompatibilities and drift) | None |

### `src/release/platform-inspect.ts` (5)

| Row | Line | # | First words | Class | Destination | Removal ticket |
|---|---|---|---|---|---|---|
| PI1 | 1 (1–3) | 3 | "Native binary platform metadata verification (macOS Mach-O LC_BUILD_VERSION…" | test (held) | `test/release.conformance.test.ts:1398` "inspectPlatformBinary rejects cross-host substitution and verifies macOS ARM64/Mach-O/codesign/quarantine and Linux ELF/GLIBC metadata"; `test/release.platform-inspect.process.test.ts:15` | None |
| PI2 | 229 (229–230) | 2 | "Minimal Linux hosts may ship LLVM without binutils; llvm-readelf emits the…" | test (missing) | `test/release.conformance.test.ts:1398` covers `readelf` failing and absent (`:2118`–`:2136`) and never `llvm-readelf` succeeding | Add to `test/release.conformance.test.ts`: "a Linux host without readelf inspects the binary with llvm-readelf". `responderHost` with `readelf` answering `{ throwNotFound: true }` and `llvm-readelf` answering status 0 with stdout recorded from a real `llvm-readelf -h -l -d -V` run on a linux-x64 binary; expect `minimumOsVerified` true and no unknowns. Use recorded `llvm-readelf` output: `LINUX_X64_READELF_OK` is GNU `readelf` output and would not show that `llvm-readelf` prints the view the parser reads |

### `src/release/provenance-types.ts` (2)

| Row | Line | # | First words | Class | Destination | Removal ticket |
|---|---|---|---|---|---|---|
| PT1 | 1 (1–2) | 2 | "Shared TypeScript contracts for `superman.release-provenance/1` release…" | restates | `RELEASE_PROVENANCE_SCHEMA` and the type names | None |

### `src/release/provenance-validate.ts` (6)

| Row | Line | # | First words | Class | Destination | Removal ticket |
|---|---|---|---|---|---|---|
| PV1 | 1 (1–6) | 6 | "Fail-closed validator for `superman.release-provenance/1` manifests consumed…" | test (held) | `test/release.provenance.test.ts:756` "validateReleaseProvenance rejects every tampered top-level, sourceArchive, sourceMeasurement, Trivy, and platform field". The ticket citation is deleted | None |

### `src/release/provenance.ts` (4)

| Row | Line | # | First words | Class | Destination | Removal ticket |
|---|---|---|---|---|---|---|
| PR1 | 1 (1–4) | 4 | "Data-only build, provenance, digest, and conformance manifest builder…" | test (held) | `test/release.provenance.test.ts:163` (every required field), `:380` (missing, skipped and cross-host legs, cross-binding mismatches, unverified `denortZip`, NaN source metrics). "Grants no upload/signing authority" restates; release authority is the v0 spec's §12.2 | None |

### `src/release/startup-env.ts` (4)

| Row | Line | # | First words | Class | Destination | Removal ticket |
|---|---|---|---|---|---|---|
| SE1 | 1 (1–2) | 2 | "Q23 forbidden-flag enforcement and Q24 pre-entry env -i startup…" | restates | `MANDATORY_Q23_FORBIDDEN_FLAGS`, `buildNeutralizedEnv`, `buildEnvILaunchArgv` and their importers `compile.ts`, `conformance.ts`, `manifest.ts` | None |
| SE2 | 56 (56–57) | 2 | "Match the flag, its `--flag=value` form, and family variants such as…" | test (held) | `test/release.manifest.test.ts:740` (`--allow-ffi=/tmp/x.so` and `-c=evil.json` refused) and `:386`, row "forbidden unstable family flag in isolationFlags" (`--unstable-kv`, `:573`) | None |

### `src/release/tar.ts` (3)

| Row | Line | # | First words | Class | Destination | Removal ticket |
|---|---|---|---|---|---|---|
| TA1 | 1 (1–2) | 2 | "Deterministic POSIX USTAR .tar.gz encoder and fail-closed decoder with zero…" | name | Rename `BATCH_STEPS` to `SQRT_MAX_TAR_ENTRIES`: the two nested loops of `decodeTarFrom` read at most 512 × 512 headers, which at 512 bytes each is exactly `DEFAULT_MAX_TAR_BYTES`. Determinism and fail-closed decoding are held by `test/release.assemble.test.ts:78` and `:150`; zero third-party runtime dependencies is SUP-001 (ADR 0003). The "no while loops" remark goes, as in P2 | Rename at `:10`, `:136`, `:137`; keep the file's path (step 4) |
| TA2 | 102 | 1 | "Deterministic RFC 1952 header: zero mtime (bytes 4..7) and set Unix OS byte (byte 9)." | workaround | `.archgate/adrs/WRK-002-release-tar-gzip-header.md`. The outcome is also held by `test/release.assemble.test.ts:78` (bytes 4–7 are 0, byte 9 is 3) | Keep the file's path (step 4) |

## Destinations this PR writes

- **`GLOSSARY.md`, Hook receipt** (row H5). The glossary's **Receipt** is the evidence record of one gate run. The record that `hookPreCommit` writes (`schema/hook.v1.json`, `writeHookReceipt`) is of a different kind: it explains a hook run's result beside the receipt of the gate run it delegated to, and nothing admits it as evidence. Without a term, the name "hook receipt" reads as a receipt in the glossary's sense.
- **`.archgate/adrs/WRK-001-hook-adapter-lefthook.md`** (rows H1, H4), scoped to `src/hooks/preCommit.ts`. Two Lefthook 2.3.2 behaviors, each measured on 2026-12-14 with the pinned binary on darwin-arm64: a job that exits 2 makes Lefthook exit 1, and a job's `run` string runs under `sh`.
- **`.archgate/adrs/WRK-002-release-tar-gzip-header.md`** (row TA2), scoped to `src/release/tar.ts`. The gzip header's OS byte from Deno 2.9.9 and Node 26.5.0 on darwin-arm64 is 19, measured on 2026-12-14; zlib writes 3 on Linux.
- **No why ADR.** The candidates fail the three conditions or are already recorded: recomputing G4 from the forge (P1) is the v0 spec's §9.2 condition 5; reading protected policy at the base (L1) applies the rule ADR 0004 states for a ticket's Kind, read from the approved base so that a PR cannot choose its own route, and had no alternative worth recording; `env -i` before runtime entry (CP1) is ADR 0016 (Q24); the release modules' lack of upload authority (K1, PR1) is the v0 spec's §12.2; and the loop shape without `while` (P2, TA1) is easy to reverse, and `src/diff.ts` and `src/forge.ts` do not follow it.
