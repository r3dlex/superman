# 138: Decouple tests from hardcoded 0.1.0 release version

**Milestone:** M10d (SemVer & packaging)

**What to build:** Replace hardcoded `"0.1.0"`, `"superman 0.1.0"`, and `"superman 0.1.0\n"` assertions and live-repo release-fixture defaults in 26 existing test files with `RELEASE_VERSION` / `RELEASE_VERSION_LINE` from `src/version.ts` (and `src/releaseVersion.ts`), while preserving isolated temp-directory fixtures that construct synthetic `"0.1.0"` repositories. Update negative version-mismatch assertions against `REPO_ROOT` (`test/apm.g14.test.ts`, `test/release.provenance.test.ts`, `test/releaseVersion.test.ts`) to pick a version guaranteed distinct from live `RELEASE_VERSION` (`"0.3.0"` when live is `"0.2.0"`, else `"0.2.0"`; `"0.5.0"` when live is `"0.4.0"`, else `"0.4.0"`).

**Why this ticket exists:** Ticket 81 (`#259`, merged as `6c92542d`) activated the PR-carried `Version-Bump:` protocol (ADR 0024, spec §12.3). A `0.1.0 -> 0.2.0` probe showed 24 of 224 Vitest files on `941b5b28` plus `test/release.npmLauncher.test.ts` (Ticket 85 `#263`) and `test/apm.g14.test.ts` (Ticket 82 `#265`, 26 of 230 files on `17d7517b`) failing solely because they assert hardcoded `"0.1.0"` against the live repository's `RELEASE_VERSION` / `plugin.json`. Decoupling these 26 test files unblocks every subsequent `Version-Bump: minor|patch|major` PR.

**Scope boundary:** The 26 existing files under `test/**` (`test/affected.{changeModelBoundaries,elixir,haskell,providersAndTypecheck,python,rust,tsProvider}.test.ts`, `test/apm.g14.test.ts`, `test/support/csharpFixture.ts`, `test/cli.test.ts`, `test/codegraph.smoke.test.ts`, `test/doctor.test.ts`, `test/gate.{precommit,runner}.test.ts`, `test/main.test.ts`, `test/release-tree.test.ts`, `test/release.{assemble,conformance,conformance.process,npmLauncher,provenance}.test.ts`, `test/releaseVersion.test.ts`, `test/skills.test.ts`, `test/templates.test.ts`, `test/version.process.test.ts`, `test/wiki.cli.test.ts`) and this brought ticket file. Unchanged: `src/**`, all 7 release version files (canonical `0.1.0` stays unchanged; `Version-Bump: none`), and all protected paths.

**Blocked by:** 80, 81

**Status:** resolved

**Kind:** refactor

- [x] All 26 test files read live `RELEASE_VERSION` / `RELEASE_VERSION_LINE` instead of hardcoded `"0.1.0"` where asserting against the live repository.
- [x] Isolated synthetic `"0.1.0"` temp-directory fixtures remain intact and pass unchanged.
- [x] Full Vitest suite passes (`230/230` files) both on `0.1.0` (`main`) and under a temporary `0.1.0 -> 0.2.0` probe across all 7 release version files (reverted before commit).
- [x] Zero `src/**` edits, zero protected-path edits, zero prose comments added (`G13` pass), and `superman gate pre-commit` + `superman gate pre-pr` pass (`G6: n/a`, `G9` refactor replay passes).
