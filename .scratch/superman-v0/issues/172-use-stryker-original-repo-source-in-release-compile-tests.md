# 172: Use Stryker in-place original repository sources in release compile tests

**What to build:** In `test/release.compile.test.ts`, use `liveRepoFileReader(REPO_ROOT)` from `test/support/strykerInPlaceOriginals.ts` to materialize a temporary source root containing the original regular files of `src/**` and `schema/**` when `isUnderStryker()` is true, and pass that root to the three real-repository checks: the darwin-arm64 `buildCompileInvocationPlan` source root, the `auditCompileImportGraph(REPO_ROOT, "src/main.ts")` check, and the `compileReleaseBinary` `REPO_ROOT` happy path. Outside Stryker runs, keep passing `REPO_ROOT` directly. Keep every existing assertion unchanged.

**Why this ticket exists:** PR #279's whole-scope G6 dry runs on Linux x64 timed out at 60 seconds in `test/release.compile.test.ts`: run `52629359679` failed on `buildCompileInvocationPlan supports all 3 targets...` and run `52652163380` failed on `auditCompileImportGraph accepts REPO_ROOT...`. Stryker `--inPlace --force` replaces every `src/**/*.ts` file with instrumented text before the initial test run (about 10.2 MB across 215 files instead of 3.6 MB), and the live-repository tests scan and tokenize those instrumented bytes with instrumented `import-audit.ts` and `tsLexer.ts`. On the local M-series host the instrumented-root audit takes about 14.3 seconds and the original-root audit about 4.4 seconds; a full 215-file in-place dry run of the test file falls from about 42 seconds to 20 seconds and stops timing out. Reading the pre-instrumentation originals keeps every test and assertion running and reduces no timeout or checker scope.

**Blocked by:** none

**Status:** resolved

**Kind:** refactor

**Protected-path follow-up:** extend the existing workaround ADR `.archgate/adrs/WRK-018-release-compile-deno-embedded-tree.md` (already scoped to `test/release.compile.test.ts`) for Stryker `--inPlace` leaving originals in `.stryker-tmp/backup-*` and `makeLiveSourceRoot()` materializing them so the three real-repository checks scan pre-instrumentation bytes, alongside ticket 144's existing follow-up for `test/support/strykerInPlaceOriginals.ts`; `.archgate/**` is protected, so the record needs a spec-kind PR. Reuses `liveRepoFileReader` from ticket 144 (`test/support/strykerInPlaceOriginals.ts`).

Citations name `main` at `60e2e384`.

**What proves it:** Only `test/release.compile.test.ts`, this brought ticket file, and the required `wiki/log.md` PR entry change, zero `src/**` changes, zero new or changed assertions, and normal Vitest stays green on the base, so the Kind is `refactor` (same as tickets 139 and 144).

- Red reproduction on `main` at `60e2e384`: an in-place Stryker dry run over `src/**/*.ts` with `test/release.compile.test.ts` runs the three real-repository tests against 10.2 MB of instrumented source bytes and takes about 42 seconds (and about 14.3 seconds per audit on the local host); the CI dry runs above reached the 60-second per-test timeout.
- Green verification on the branch: normal `vitest run test/release.compile.test.ts` passes 22/22; an in-place Stryker dry run over all 215 `src/**/*.ts` files with `test/release.compile.test.ts` passes 22/22 in about 20 seconds and restores the originals.
- Scope boundary: `test/release.compile.test.ts`, this ticket file, and the required `wiki/log.md` PR entry. Zero edits under `src/**` or protected paths, no timeout or timeout-budget change, no new prose comments.

- [x] `test/release.compile.test.ts` copies original `src/**` and `schema/**` regular files from `liveRepoFileReader` into a temporary root only under Stryker and keeps `REPO_ROOT` otherwise.
- [x] The three real-repository tests use the temporary root under Stryker with all existing assertions unchanged.
- [x] Normal `vitest run test/release.compile.test.ts` passes 22/22.
- [x] Stryker in-place dry run over `src/**/*.ts` with `test/release.compile.test.ts` passes 22/22 without the 60-second timeout.
- [x] Zero `src/**` or protected-path edits and zero new prose comments.
