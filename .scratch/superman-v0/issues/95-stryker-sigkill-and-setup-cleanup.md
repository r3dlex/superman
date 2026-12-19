# 95: Guard nodeHost kill against PGID-0/unowned SIGKILL, isolate conformance-checks process.kill tests, and clean leftover stryker-setup files

**What to build:** Address three whole-scope Stryker mutation-testing failure mechanisms exposed by PR #151 Pass 1 `g6-slow` (run `50468328415`):

1. **Guard `nodeHost().kill` against unowned and process-group-0 signals (`test/support/execHost.ts`):**
   - Track real positive child PIDs spawned by each `nodeHost()` instance in per-host `spawnedPids` and `detachedPids` sets, pruning non-detached PIDs on child close.
   - In `nodeHost().kill(pid, signal)`, refuse non-integer PIDs, `pid === 0` (`-0` / `0`), negative `-pid` targets whose `Math.abs(pid)` was not spawned `detached: true` by that host, and positive `pid` targets not owned by that host by throwing a `RangeError` before calling `process.kill`.
   - Keep forwarding valid owned PIDs (`-child.pid` for detached children, `child.pid` for active children) directly to `process.kill`.
   - Add a regression test in `test/exec.test.ts` verifying `nodeHost().kill` refuses `0`, `-0`, `1`, `-1`, unowned, cross-host, non-detached-group, and non-integer PIDs without calling `process.kill`, while forwarding real `runOwned` `-child.pid` kills.
2. **Isolate `process.kill` in release-conformance timeout tests (`test/release.conformance.test.ts`):**
   - Replace `pidContent: \`\${process.pid}\\n\`` in the alive-descendant test with synthetic PID `"9999999\\n"` under a `vi.spyOn(process, "kill")` that permits only `(9999999, 0)` and throws on any other signal (preventing `src/release/conformance-checks.ts:486` logical-operator mutant `&&` from calling `process.kill(process.pid, "SIGKILL")` on the Vitest worker).
   - Guard the invalid-PID loop (`"0\\n"`, `"-5\\n"`, `"abc\\n"`, `"12x\\n"`, `"x12\\n"`) with a throwing `vi.spyOn(process, "kill")` so validation mutants on `src/release/conformance-checks.ts:448` cannot execute real `process.kill(0, ...)` or `process.kill(-5, ...)`.
3. **Remove leftover `stryker-setup-<worker>.js` root files in `restoreOriginalsAndCleanTemp` (`src/gates/stageMutation.ts`):**
   - Snapshot pre-existing root entries matching `entry.startsWith("stryker-setup-") && entry.endsWith(".js")` via `listStrykerSetupFiles(snapshotDir)` before invoking Stryker in both `runSingleStrykerMeasurement` and `runDryRunCount`, and pass that set to `restoreOriginalsAndCleanTemp` -> `removeStrykerSetupFiles`.
   - Delete only newly created matching entries (skipping pre-existing files, preserving directories and unrelated files, and isolating per-entry errors).
   - Add a regression test in `test/gate.stageMutation.test.ts` verifying both run and dry-run failures clean newly created `stryker-setup-*.js` files (including symlinks without mutating targets) while preserving pre-existing `stryker-setup-*.js` files, empty and non-empty directories, other extensions, and other prefixes.

**Why this ticket exists:** In PR #151 Pass 1 `g6-slow` (run `50468328415`, 185 files / 90,273 mutants), Stryker reached `src/exec.ts` and mutated `if (pid > 0)` at `src/exec.ts:361` (`runOwned`) to `if (true)` / `if (pid >= 0)` / `if (pid <= 0)`. Smaller covering test files using `nodeHost()` with `ENOENT` commands (`result.pid === undefined`, `pid = 0`) sorted ahead of `test/exec.test.ts` under `FastestFirst` and executed `nodeHost().kill(-0, "SIGKILL")` -> POSIX `kill(0, SIGKILL)`, immediately killing the entire `pnpm` + Stryker + 8-worker process group (`G6: Stryker run failed: exit null`). Because `SIGKILL` skips `@stryker-mutator/vitest-runner`'s `dispose()`, untracked `stryker-setup-<worker>.js` files remained in the repo root after `restoreOriginalsAndCleanTemp`, deterministically triggering `whole-tree mutated during gate run`. Auditing all other `process.kill` sites in `src/` also uncovered the unguarded `process.pid` / `"0\\n"` / `"-5\\n"` timeout tests in `test/release.conformance.test.ts`.

**Scope boundary:** Product cleanup in `src/gates/stageMutation.ts`, test harness guard in `test/support/execHost.ts`, regression and isolation tests in `test/gate.stageMutation.test.ts`, `test/exec.test.ts`, and `test/release.conformance.test.ts`, and this brought ticket file. Zero protected paths are modified and zero prose comments are added or removed.

**Blocked by:** None

**Status:** resolved

**Kind:** behavior

**Protected-path follow-up:** None.

- [x] `nodeHost().kill` refuses `0`, `-0`, non-integer, unowned, cross-host, and non-detached-group PIDs with `RangeError` without calling `process.kill`, while forwarding real spawned detached child kills; covered by `test/exec.test.ts`.
- [x] `test/release.conformance.test.ts` isolates `process.kill` in its alive-descendant and invalid-PID timeout cases so mutants in `src/release/conformance-checks.ts` cannot signal `process.pid`, PGID `0`, or negative PGIDs.
- [x] `restoreOriginalsAndCleanTemp` in `src/gates/stageMutation.ts` removes newly created `stryker-setup-*.js` root files while preserving pre-existing `stryker-setup-*.js` files, directories, and unrelated files; covered by a regression test in `test/gate.stageMutation.test.ts` that fails on base `3286864d` and passes on head.
- [x] Targeted Stryker achieves 100.00% mutation kills on every changed line of `src/gates/stageMutation.ts`, and `tsrs`, `biome ci`, `knip`, `jscpd`, `archgate check --strict`, G4, G8, G9, and G13 pass cleanly.
