# 144: Read live repo originals under Stryker inPlace in live policy-inventory tests

**What to build:** Add `liveRepoFileReader(repoRoot)` in `test/support/strykerInPlaceOriginals.ts`. It returns a reader that prefers the oldest `.stryker-tmp/backup-*` copy of a file — the original the gate's own restore order leaves on disk (`restoreStrykerBackupDirectory`, `src/gates/stageMutation.ts:1608-1632`, restores newest-first so the oldest backup wins) — and only while `isUnderStryker()` (`test/support/timingBudget.ts`) is true; outside Stryker runs it returns exactly the working-tree bytes, so an interrupted run's residue fails loudly (anchor count 0) instead of validating stale bytes silently. Anything not backed up falls back to the working-tree file, so live-repository readers keep validating real source bytes while a G6 run has instrumented `src/**` on disk. Wire it into the four live-disk readers that reach campaign-anchor validation: both live-repository tests of `test/gate.inventories.test.ts`, the `invReader` fallbacks of `test/gate.waza.test.ts` and `test/apm.g14.test.ts`, and the `makeInventoryFiles` fallback of `test/gate.mutationEngine.test.ts`.

**Blocked by:** none

**Status:** resolved

**Kind:** refactor

**Protected-path follow-up:** a workaround ADR scoping `test/support/strykerInPlaceOriginals.ts` (Stryker `--inPlace` keeps originals in `.stryker-tmp/backup-*`); `.archgate/**` is protected, so the record needs a spec-kind PR. Raised by the condition-2 standards axis on head `bb782d7b` (judgement severity; existing practice is mixed — WRK-024/WRK-026 record comparable guards while several `isUnderStryker()` guards are unrecorded).

Citations name `main` at `079f3225` and `spec/superman-v0-deno-bootstrap-retire-activate` at `4c16102f`.

**Why this ticket exists:** Every G6 run invokes Stryker with `--inPlace --force` (`buildStrykerArgs`, `src/gates/mutationScope.ts`), and Stryker instruments before the dry run (process step 2 before step 3), writing instrumented bytes to the real `src/**` paths and keeping originals in `.stryker-tmp/backup-*`. Tests that read live `src/**` bytes from disk therefore see instrumented text during the initial test run. On `main` the critical campaign anchors point at `.superman/deno-bootstrap/**`, outside the `src/**` mutate scope, so nothing breaks there. Step C (PR #279) moves the anchors into `src/exec.ts`, `src/gates/gateRunner.ts`, `src/gates/stageQuality.ts` and `src/gates/coverage/collector.ts` per spec §6.2, and its CI (run 52050144576) fails every G6 dry run — bootstrap legs and g6-slow shards 1 and 4 — with `.superman/ci/critical-campaign.json: group … (src/gates/gateRunner.ts) anchor has 0 match(es)` from the live-repository test of `test/gate.inventories.test.ts`. A spec-kind PR may not change `test/**` (G4 path policy, `src/gates/pathPolicy.ts`), so this fix lands on `main`, where it is behavior-preserving, before Step C rebases onto it and re-verifies its recorded baseline over the rebased tree.

**What proves it:** Only test files and this ticket file change, zero `src/**` changes, zero new or loosened assertions, and no test fails on `base` under normal Vitest, so the Kind is `refactor` (same as tickets 133, 137 and 139).

- **Red reproduction on `4c16102f`** (scoped `stryker run --inPlace --force --dryRunOnly --mutate src/gates/gateRunner.ts,src/gates/inventories.ts --testFiles test/gate.inventories.test.ts`): fails in the dry run with the byte-identical CI error, `group policy-selection-and-result-completeness (src/gates/gateRunner.ts) anchor has 0 match(es); expected 1`.
- **Green verification after the change on `4c16102f`** (same command widened to 9 instrumented files and the four touched test files, `--disableBail`): `Initial test run succeeded. Ran 163 tests`, the dry run completes, and Stryker restores the originals.
- **Hardening after the condition-2 spec axis (findings on head `bb782d7b`):** the backup preference is gated on `isUnderStryker()` (residue outside Stryker runs fails loudly instead of validating stale bytes silently) and prefers the oldest backup, matching `restoreStrykerBackupDirectory`'s net restore order; the axis re-reviews the delta on the new head.
- **Normal Vitest on `main` with the change:** the four touched files pass 163/163; outside Stryker runs the `isUnderStryker()` gate makes the reader return exactly the working-tree bytes, so behavior on `main` is unchanged (no policy file on `main` references `src/**`, so no read ever prefers a backup there).

**Alternatives not taken:**

- **The `isUnderStryker()` guard** (tickets 137/139 pattern, `test/exec.test.ts:547`; `test/gate.comments.tsjs.test.ts:648` uses the older inline form). It skips these tests entirely under whole-scope runs. G6's score floor is strict — a candidate measurement below the base fails (`src/gates/mutation.ts:1124`, `src/gates/mutationEngineRunner.ts:480`) — and skipping loses whatever kills these tests contribute in whole-scope measurements, on `main`'s nightly as much as on Step C's sharded refresh. The reader keeps every test running and every assertion executed, against pre-instrumentation bytes.
- **Reading git blobs instead** (the way `src/gates/gateRunner.ts` validates on spec PRs). It would make these tests validate `HEAD` rather than the working tree in G2, hiding uncommitted anchor breakage from local runs; the backup preference changes nothing outside Stryker runs.
- **Moving the anchors back out of `src/**`.** The campaign file is protected and spec §6.2 mandates the `src/` anchors; moving one takes three PRs.

**Scope boundary:** `test/support/strykerInPlaceOriginals.ts`, `test/gate.inventories.test.ts`, `test/gate.waza.test.ts`, `test/apm.g14.test.ts`, `test/gate.mutationEngine.test.ts`, and this ticket file. Zero edits under `src/**`, no protected path changes, no gate or config change.

**Where the tests enter:** the four test files directly, in G2 (plain Vitest, reader falls back to disk) and inside G6's Stryker run (reader prefers the in-place backup originals).

- [x] `liveRepoFileReader` prefers the oldest `.stryker-tmp/backup-*` original only while `isUnderStryker()` is true and falls back to the working tree otherwise; outside Stryker runs it returns exactly the working-tree bytes, so residue from an interrupted run fails loudly instead of validating stale bytes.
- [x] All four live-disk readers use it; no assertion is added, removed, or loosened.
- [x] The red reproduction and the green verification above are recorded; the broken state is never committed.
- [x] Zero edits under `src/**` or protected paths, and zero new prose comments (G13 passes).
- [x] Content-level checks pass on this machine (`tsrs --noEmit`, biome, knip); the pre-commit gate's pnpm test spawns exceed their timeouts here (external-tool network waits, the same environmental class documented on the Step C commit), so CI is authoritative for `superman gate pre-commit` and `superman gate pre-pr`.
