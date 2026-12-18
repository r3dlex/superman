# 78: Make the TS provider dogfood test pass inside local pre-PR snapshots and coverage runs

**Milestone:** M7b

**What to build:** Fix two local-only failures in `test/affected.tsProvider.test.ts:501` ("dogfoods Superman's own repository under 1s: editing src/gates/jscpd.ts selects narrow unit + declared broad CLI-process tests and omits unrelated tests") that prevent `superman gate pre-pr --base origin/main` from reaching the green receipt that `WORKFLOW.md:114`, `WORKFLOW.md:196`, and `WORKFLOW.md:303` require before every push across all three flows:

1. **Failure in `.git`-less `pre-pr` owned snapshots (blocks local G6):** `superman gate pre-pr` materializes a `.git`-less owned snapshot of the evaluated commit via `materializeSnapshot` (`src/gates/stageQuality.ts:560`–`:594`, invoked for `pre-pr` at `src/gates/stageQuality.ts:2179`) and hands it as `scanRoot` to `executeStageG6` (`src/gates/stageQuality.ts:1243`). `test/affected.tsProvider.test.ts:506` runs `git ls-files` in `process.cwd()` (`test/support/affectedEnv.ts:74`), which fails with `fatal: not a git repository (or any of the parent directories): .git` (reproduced at `847278be`: exit 1 without `.git`, passing in 321 ms with `.git`), failing Stryker's initial dry run on every local `pre-pr` whose covering tests include this test. (CI passes because `ci` runs in the checkout rather than an owned snapshot at `src/gates/stageQuality.ts:2177`–`:2180` and `:2194`, and `executeStageG6` already exports `SUPERMAN_REPO_ROOT` at `src/gates/stageMutation.ts:2650` from ticket 60.)
2. **Local 1000 ms CPU budget under the coverage collector (blocks local G2 on every PR):** `expectWithinProviderBudget` (`test/affected.tsProvider.test.ts:21`–`:24`, called at `:575`) skips under Stryker and allows 6000 ms under `CI`, but enforces 1000 ms locally even under V8 coverage instrumentation. Under `.superman/deno-bootstrap/coverage.ts` on a loaded local machine, the test exceeded 1000 ms (1273.041 ms on PR #135's head, 1350.885 ms on comment-policy ticket 15's head, and 1306 ms on `f948c03b`), so the collector exited 1 without writing a receipt and `superman gate pre-pr` failed G2 with `G2: missing coverage summary report` (`src/gates/stageQuality.ts:830`) on every PR, docs-only spec-kind PRs included.

Make the dogfood test succeed reliably both inside `.git`-less `pre-pr` snapshots (whether or not `SUPERMAN_REPO_ROOT` is set) and under local unified coverage collection while preserving its dogfood behavior assertions on this repository's file graph and its protection against genuine order-of-magnitude provider slowdowns.

**Scope boundary:** Strictly test-only under `test/` (drafted as 75 in Dialog 3, renumbered to 78 because brought tickets 73–76 are taken: open PR #132 for 73, ticket claim 74, merged PR #141 (`e22f9ae9`) for 75, and merged PR #147 (`819b4c43`) for 76; matching tickets 61, 66, and 67): make no changes under `src/**` (including `src/gates/stageMutation.ts` and `src/gates/stageQuality.ts`, verified on `origin/main` at `5f394bf7`) and leave `superman.ratchet.json` unchanged. `test/affected.tsProvider.test.ts` is not yet harvested for prose comments (baseline 11 in `.superman/comment-baselines.json` at `5f394bf7`): add zero prose comments, and lower its baseline entry in `.superman/comment-baselines.json` if any existing prose comment in that file is removed.

**Blocked by:** None

**Status:** ready-for-agent

**Kind:** refactor

**Protected-path follow-up:** None.

- [ ] `test/affected.tsProvider.test.ts:501` passes when run inside a `.git`-less copy of the repository tree (matching `materializeSnapshot` at `src/gates/stageQuality.ts:560`) as well as inside a normal Git checkout, so local `superman gate pre-pr` G6 dry runs no longer fail with `not a git repository`.
- [ ] `test/affected.tsProvider.test.ts:501` passes under local unified coverage collection (`.superman/deno-bootstrap/coverage.ts`) on a loaded host without failing on coverage instrumentation overhead, allowing a coverage receipt to be written so local `superman gate pre-pr` G2 does not report `G2: missing coverage summary report`.
- [ ] All functional dogfood assertions remain intact: editing `src/gates/jscpd.ts` yields `mode: "affected"`, `forceFull: null`, selects `ts:test/gate.jscpd.test.ts` and the three declared `cli-process` targets (`version.process`, `gate.process`, `affected.process`), omits unrelated unit tests (`glob.test.ts`, `schema.test.ts`), and keeps `typecheckFallback` non-null.
- [ ] No changes are made under `src/**` (including `src/gates/stageMutation.ts` and `src/gates/stageQuality.ts`) and `superman.ratchet.json` is unchanged; zero prose comments are added (G13 passes, with `.superman/comment-baselines.json` updated only if an existing prose comment is removed).
- [ ] G9 refactor replay keeps the suite green at every commit, and `tsrs --noEmit`, `biome ci`, `knip`, `archgate check --strict`, `superman gate pre-commit`, and `superman gate pre-pr --base origin/main` pass.
