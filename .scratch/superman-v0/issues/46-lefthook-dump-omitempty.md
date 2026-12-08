# 46: Accept Lefthook 2.2.2 `dump --format json` omitting `stage_fixed: false` and isolate pre-commit test env from Git hook `GIT_*` overrides

**What to build:** Fix two real-hook failures in the `superman hook pre-commit` -> `lefthook 2.2.2` -> `superman gate pre-commit` chain:
1. Update effective hook wrapper validation in `src/templates/lefthook.ts` and `src/hooks/preCommit.ts` so `lefthook dump --format json` output from real `lefthook 2.2.2` — which serializes `stage_fixed` with Go `json:"stage_fixed,omitempty"` and therefore omits `"stage_fixed": false` — is accepted alongside an explicit `"stage_fixed": false`, while still strictly rejecting `"stage_fixed": true`, non-boolean `stage_fixed`, extra commands or fields, wrong `run` or `min_version`, or missing/`false` `no_auto_install` / `assert_lefthook_installed`, and keeping `lefthookTemplate()` byte-identical to `lefthook.yml`.
2. Strip Git hook repo-override environment variables (`GIT_DIR`, `GIT_WORK_TREE`, `GIT_INDEX_FILE`, `GIT_COMMON_DIR`, `GIT_OBJECT_DIRECTORY`, `GIT_ALTERNATE_OBJECT_DIRECTORIES`, `GIT_PREFIX`) from the child environment passed to `testRun` in `src/gates/preCommit.ts` (while preserving them for `git` inspection and `stagedSnapshotPreflight`), so test suites that initialize temporary Git repositories do not mutate the host repository's `.git/config`, branches, or index when invoked inside a real Git `pre-commit` hook.

**Blocked by:** none

**Status:** resolved

**Kind:** behavior

**Protected-path follow-up:** None.

- [ ] Red-first regression test in `test/hook.precommit.test.ts` (`the adapter accepts real Lefthook 2.2.2 dump output that omits stage_fixed: false`) reproduces real `lefthook 2.2.2` `dump --format json` output omitting `stage_fixed: false`, fails on `origin/main` with exit `2` (`effective Lefthook config is not the reviewed wrapper`), and passes after the fix by running `lefthook run pre-commit --no-auto-install --no-stage-fixed`.
- [ ] `hookPreCommit` accepts both `{ run: "superman gate pre-commit" }` (real `lefthook 2.2.2` `omitempty`) and `{ run: "superman gate pre-commit", stage_fixed: false }` as the reviewed effective hook wrapper via `lefthookEffectiveVariants()` in `src/templates/lefthook.ts`.
- [ ] `hookPreCommit` still fails closed with exit `2` without invoking `lefthook run` when the effective config contains `stage_fixed: true`, non-boolean `stage_fixed`, extra fields on `superman`, extra commands, a different `run` command, `no_auto_install: false` or omitted `no_auto_install`, `assert_lefthook_installed: false` or omitted `assert_lefthook_installed`, extra top-level fields, or a wrong `min_version`.
- [ ] Red-first regression test in `test/gate.precommit.env.test.ts` (`preCommit strips Git hook repo-override env vars when running test commands`) proves `preCommit` strips `GIT_DIR`, `GIT_WORK_TREE`, `GIT_INDEX_FILE`, `GIT_COMMON_DIR`, `GIT_OBJECT_DIRECTORY`, `GIT_ALTERNATE_OBJECT_DIRECTORIES`, and `GIT_PREFIX` from `test` and `testRelated` child environments (for both explicit `options.env` and inherited `process.env`) while preserving other environment variables and keeping the Git hook variables intact for `git` inspection calls.
- [ ] `lefthookTemplate()` remains byte-identical to `lefthook.yml` on `main`, no protected path is modified, and committing through the real `.superman/hooks/pre-commit` -> real `lefthook 2.2.2` -> `superman gate pre-commit` hook passes cleanly without modifying `.git/config`.
