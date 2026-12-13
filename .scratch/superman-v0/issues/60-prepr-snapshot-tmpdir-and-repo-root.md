# 60: Honor `TMPDIR` for owned snapshots and pass `SUPERMAN_REPO_ROOT` to Stryker child runs

**Milestone:** M7

**What to build:** Fix two defects in `superman gate pre-pr` owned snapshot execution so concurrent test runs never race on global `os.tmpdir()` and local G6 mutation runs pass cleanly inside `.git`-less owned snapshots:
1. Update `materializeSnapshot` in `src/gates/stageQuality.ts` to resolve its parent temp directory by trimming and resolving `nonEmptyText(target.env.TMPDIR)` (falling back to `tmpdir()` when blank/unset and returning `undefined` fail-closed if `mkdtempSync` throws on an invalid/missing `TMPDIR`), and update `test/gate.stageQuality.test.ts` to isolate its snapshot-cleanup assertion inside a dedicated `TMPDIR` rather than scanning global `os.tmpdir()`.
2. Pass `SUPERMAN_REPO_ROOT: ctx.root` in `strykerEnv` inside `executeStageG6` (`src/gates/stageMutation.ts`), overlaid after `sanitizeChildToolEnv(ctx.env)` strips any stale ambient `SUPERMAN_*` variables, and update the three live-git self-check tests (`test/gate.ciParity.test.ts`, `test/effectiveConfig.test.ts`, and `test/gate.pathPolicy.test.ts`) to resolve their Git root from `process.env.SUPERMAN_REPO_ROOT?.trim() || process.cwd()`.

**Blocked by:** None

**Status:** resolved

**Kind:** behavior

**Protected-path follow-up:** None.

- [ ] `materializeSnapshot` in `src/gates/stageQuality.ts` trims and resolves non-empty `target.env.TMPDIR` (falling back to `os.tmpdir()` when blank/unset and failing closed as `incomplete-report` when `mkdtempSync` throws on a non-existent `TMPDIR`); `test/gate.stageQuality.test.ts` verifies placement, trimming, fallback, and fail-closed cleanup inside an isolated `TMPDIR` and removes its global `os.tmpdir()` scan so concurrent test workers never flake.
- [ ] `executeStageG6` in `src/gates/stageMutation.ts` exposes `SUPERMAN_REPO_ROOT: ctx.root` in Stryker's spawned child environment (dry-run, measured, base snapshot, and timeout replay) while still stripping stale outer `SUPERMAN_*` variables through `sanitizeChildToolEnv(ctx.env)`.
- [ ] The three live-repository Git self-check tests in `test/gate.ciParity.test.ts`, `test/effectiveConfig.test.ts`, and `test/gate.pathPolicy.test.ts` resolve their repository root via `process.env.SUPERMAN_REPO_ROOT?.trim() || process.cwd()` so local `superman gate pre-pr` G6 passes inside `.git`-less owned snapshots.
- [ ] Red-first behavior tests fail with `AssertionError` against `origin/main` and pass against the candidate (G9 red–green replay); fast `superman gate pre-pr --base origin/main` passes all fast gates (with G6 `--dryRunOnly` running cleanly inside the `.git`-less owned snapshot and routing over-budget runs above the 40-mutant fast-lane budget to `slow-lane-required`), and `--gate G6 --mutation-lane slow` / CI `g6-slow` passes with zero changed-hunk mutation survivors.
