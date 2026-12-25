# 139: Skip live src disk scan in exec spawn-host test under Stryker in-place instrumentation

**What to build:** Guard the live-repository disk scan in `test("only the exec seam may resolve a product spawn host")` (`test/exec.test.ts:547`) with `if (isUnderStryker()) return;` via `test/support/timingBudget.ts`, mirroring the `--inPlace` skip pattern of `test/gate.comments.tsjs.test.ts:648` and `test/affected.tsProvider.test.ts:551`.

**Blocked by:** none

**Status:** resolved

**Kind:** refactor

**Protected-path follow-up:** None.

Citations name `main` at `e63430b1`.

**Why this ticket exists:** Ticket 85 (`b6f4aebf`, PR `#263`) added `npmLauncherFindings` (`test/exec.test.ts:500-532`), called via `spawnHostFindings` from `test("only the exec seam may resolve a product spawn host")` (`test/exec.test.ts:546-553`), which reads `src/templates/npmLauncher.ts` from disk and rejects `parsed.comments.length > 0` as well as `globalThis`, `Function`, and `process` references (`FORBIDDEN_LAUNCHER_REFS`). During whole-scope Stryker `--inPlace` runs (`spec/*` baseline refreshes such as PR `#262` and `gate nightly`), Stryker rewrites `src/templates/npmLauncher.ts` on disk with `// @ts-nocheck` and `stryNS_9fa48` / `stryMutAct_9fa48` instrumentation before executing Vitest's dry-run. Because `test/exec.test.ts` reads `src/templates/npmLauncher.ts` via `readFileSync` rather than importing it, PR `#263`'s changed-line Vitest selection did not execute `test/exec.test.ts`, while every whole-scope G6 run fails immediately in Stryker's dry-run (`only the exec seam may resolve a product spawn host: templates/npmLauncher.ts: expected [ Array(1) ] to deeply equal []`).

**What proves it:** Only `test/exec.test.ts` and this ticket file change, with zero `src/**` changes, zero new assertions of existing behavior (respecting AO7/C35), and no test failing on `base` under normal Vitest, so the Kind is `refactor` (same as tickets `133` and `137`).

- **Red reproduction on `e63430b1` (`stryker run --inPlace --dryRunOnly --mutate src/templates/npmLauncher.ts` running `test/exec.test.ts`):** failed in dry-run with `only the exec seam may resolve a product spawn host: templates/npmLauncher.ts: expected [ Array(1) ] to deeply equal []`.
- **Green verification after change:** the same Stryker `--inPlace --dryRunOnly` run completes `50/50` tests cleanly (`Initial test run succeeded`), and normal Vitest `test/exec.test.ts` passes `50/50` tests (running the full `src/` disk scan and all existing `REJECTED_NPM_LAUNCHER_CASES` assertions when not under Stryker).

**Scope boundary:** `test/exec.test.ts` and `.scratch/superman-v0/issues/139-exec-test-stryker-inplace-guard.md`. Zero edits under `src/**` or protected paths, and zero weakening of `spawnHostFindings` or `npmLauncherFindings`.

**Where the tests enter:** `test/exec.test.ts` directly via `spawnHostFindings` / `npmLauncherFindings` and Stryker `--inPlace --dryRunOnly` over `src/templates/npmLauncher.ts`.

- [x] `test("only the exec seam may resolve a product spawn host")` returns early at `test/exec.test.ts:547` when `isUnderStryker()` is true, mirroring the `--inPlace` skip pattern of `test/gate.comments.tsjs.test.ts:648` and `test/affected.tsProvider.test.ts:551`, so Stryker `--inPlace --dryRunOnly` over `src/templates/npmLauncher.ts` passes all `50/50` tests in `test/exec.test.ts`.
- [x] Under normal Vitest (non-Stryker), `test("only the exec seam may resolve a product spawn host")` still scans every `.ts` file under `src/` with unchanged assertions, and all existing `REJECTED_NPM_LAUNCHER_CASES` assertions remain untouched.
- [x] Zero edits under `src/**` or protected paths, and zero new prose comments (G13 passes).
- [x] `superman gate pre-commit` and `superman gate pre-pr` pass cleanly.
