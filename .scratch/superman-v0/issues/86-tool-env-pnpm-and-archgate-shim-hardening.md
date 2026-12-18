# 86: Harden toolEnvironment pnpm guards, snapshot node_modules isolation, and Archgate npm-shim refusal

**What to build:** Fix two tool-environment and binary-resolution defects uncovered during local pre-PR execution and diagnosis:

1. **Tool environment pnpm guards and per-entry snapshot `node_modules` isolation:**
   - In `src/toolEnv.ts` (`toolEnvironment`), unconditionally set `PNPM_CONFIG_VERIFY_DEPS_BEFORE_RUN: "false"`, `PNPM_CONFIG_IGNORE_SCRIPTS: "true"`, `PNPM_CONFIG_IGNORE_PNPMFILE: "true"`, and `PNPM_CONFIG_MANAGE_PACKAGE_MANAGER_VERSIONS: "false"` (overriding conflicting caller-supplied values) so `pnpm exec` inside owned snapshots or symlinked-`node_modules` worktrees never triggers pnpm 12's automatic reinstall.
   - In `src/gates/stageQuality.ts` (`materializeSnapshot`), replace the whole-directory `symlinkSync(nodeModules, join(snap, "node_modules"))` with a per-entry `linkSnapshotNodeModules` helper that creates a real `<snap>/node_modules` directory, symlinks the realpath of each non-dot entry and `.pnpm`, and creates a real `<snap>/node_modules/.bin` directory containing symlinks to the realpath of each `.bin/*` entry (skipping dangling symlinks cleanly and checking that `node_modules` and `.bin` are directories). This keeps Vite/Vitest caches (`.vite`, `.vite-temp`, `.vitest-cache`) confined to the ephemeral snapshot rather than leaking writes into `<repo>/node_modules`.
2. **Archgate npm-shim refusal and diagnostic hardening:**
   - In `src/toolEnv.ts`, add shared command-resolution and npm-shim detection helpers (`resolveCommandPath`, `findArchgateNpmShim`, and `archgateNpmShimMessage`) that resolve relative paths against execution `cwd`, prefer executable `X_OK` files on `PATH` (falling back to the first regular file when none is executable), handle `EACCES`/`ELOOP`/unreadable binaries without throwing, and specifically identify `shims/npm/archgate.cjs` targets and pnpm/npm shell or command shims referencing `shims/npm/archgate.cjs` without rejecting synthetic `#!/bin/sh` or `#!/usr/bin/env node` test fixtures or virtual paths.
   - In `src/doctor.ts` (`checkPins`), refuse when `archgate` resolves to an npm shim (via `ARCHGATE_BIN` or `PATH`, resolved against `cwd`) with an actionable message naming the resolved shim path and directing the caller to point `ARCHGATE_BIN` at the native binary (for example `~/.archgate/bin/archgate`). When any pinned tool `--version` fails (spawn error, timeout/buffer error, signal, or non-zero exit), include the resolved path and errno/signal/exit detail while preserving the `<tool> --version failed` prefix.
   - In `src/gates/directGates.ts` (`runG1Archgate`), trim `ARCHGATE_BIN`, resolve it against `toolEnvironment(ctx.scanRoot, ctx.env).PATH` and `ctx.scanRoot`, and fail fast with a `failed-command` tool error when it resolves to an npm archgate shim.
   - In `src/gates/preCommit.ts`, honor `ARCHGATE_BIN` (trimmed, defaulting from `options.env ?? process.env`), resolve explicit `ARCHGATE_BIN` against `toolEnvironment(root, sourceEnv).PATH` and `root`, pass `ARCHGATE_TELEMETRY: "0"`, and fail fast with a G1 tool error (exit 2) when `ARCHGATE_BIN` resolves to an npm archgate shim. Isolate existing fake-archgate and stub-host `preCommit` fixture tests (including `test/wiki.check.test.ts` and `test/vault.test.ts`) from ambient `ARCHGATE_BIN`.
   - In `test/overlay-skills.test.ts` (`resolvePinnedArchgate`), require `isNativeArchgate` on explicit `ARCHGATE_BIN` as well as `PATH` candidates so an npm shim in `ARCHGATE_BIN` is never executed under isolated `HOME`.

**Why this ticket exists:** When `superman gate pre-pr` ran `pnpm exec ...` inside an owned snapshot whose `node_modules` was a directory symlink to `<repo>/node_modules`, omitting `PNPM_CONFIG_VERIFY_DEPS_BEFORE_RUN=false` caused pnpm 12.29.0 to fail moved-tree workspace-state validation and auto-run an install through the directory symlink, rewriting every top-level package symlink in `<repo>/node_modules` to broken relative paths targeting the deleted snapshot. Even with the pnpm guards set, a whole-directory symlink still leaked `.vite-temp`/`.vitest-cache` writes into `<repo>/node_modules`. Separately, pointing `ARCHGATE_BIN` (or resolving `archgate` on `PATH`) at an npm `archgate.cjs` shim caused silent version masking under a cached `HOME` and indefinite `ETIMEDOUT` hangs under isolated `HOME` (due to leaked redirect TLS handles in `archgate.cjs`), while `preCommit` ignored `ARCHGATE_BIN` altogether.

**Scope boundary:** Product code in `src/toolEnv.ts`, `src/gates/stageQuality.ts`, `src/doctor.ts`, `src/gates/directGates.ts`, `src/gates/preCommit.ts`, and tests under `test/**`. Leaves `src/gates/replay.ts` untouched (owned by a separate ticket) and modifies zero protected paths or prose-comment baselines.

**Blocked by:** None

**Status:** resolved

**Kind:** behavior

**Protected-path follow-up:** None.

- [x] `toolEnvironment` in `src/toolEnv.ts` sets all four `PNPM_CONFIG_*` guards and overrides caller-supplied conflicting values.
- [x] `materializeSnapshot` in `src/gates/stageQuality.ts` creates a real `<snap>/node_modules` directory with per-entry realpath symlinks (non-dot entries, `.pnpm`, and real `.bin/*` symlinks, skipping dangling symlinks cleanly) so snapshot caches never write into `<repo>/node_modules`.
- [x] `runDoctor` (`src/doctor.ts`), `runG1Archgate` (`src/gates/directGates.ts`), and `preCommit` (`src/gates/preCommit.ts`) refuse `shims/npm/archgate.cjs` and pnpm/npm shims referencing it with an actionable diagnostic (resolving against execution `cwd` and `toolEnvironment` `PATH`, and tolerating `EACCES`/`ELOOP`/execute-only files) while remaining compatible with synthetic test fakes and virtual paths.
- [x] `runDoctor` (`src/doctor.ts`) includes resolved command path and errno/signal/exit detail in pinned tool `--version` failure diagnostics.
- [x] `preCommit` (`src/gates/preCommit.ts`) honors trimmed `ARCHGATE_BIN` and sets `ARCHGATE_TELEMETRY: "0"`, and existing fake-archgate / stub-host `preCommit` fixture tests (including `test/wiki.check.test.ts` and `test/vault.test.ts`) isolate ambient `ARCHGATE_BIN`.
- [x] `test/overlay-skills.test.ts` applies `isNativeArchgate` to `ARCHGATE_BIN` and proves a fake `.cjs` shim in `ARCHGATE_BIN` is never executed.
- [x] New and updated tests fail on approved base `34deb6b8` with genuine completed assertion failures and pass on head, with zero new prose comments and clean `tsrs`, `biome ci`, `knip`, G4, G5, G8, and G13 checks.
