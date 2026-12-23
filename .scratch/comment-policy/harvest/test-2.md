# Burn-down harvest: `test/` slice 2 (Affected, Merge-Ready, Audit & Platform)

**Slice:** Tickets `25`, `26`, `27`, `32`, and `33` — 57 baselined `test/` files (51 test suites, `test/fixtures/elixirXref.ts`, and 5 `test/support/` helpers; 1,240 prose comments measured on `892cbf2b`, 1,237 baselined on `7dee0354` after PR `#213` / `0fca017c` removed 3 comments from `test/affected.tsProvider.unit.test.ts` — see *Method* #6), reconciled and verified on `origin/main` at `892cbf2b` on 2026-12-20 and audited against `7dee0354` on 2026-12-23 (54 of the 57 files were byte-identical between `5870c90b` and `892cbf2b`; the 3 Ticket `33` files that changed between `5870c90b` and `892cbf2b` — `test/claim.test.ts`, `test/next.test.ts`, and `test/pr.open.test.ts` — were re-measured on `892cbf2b` with zero baseline drift and updated line numbers and `expect(` counts). **Order:** André's choice C47 (2026-12-19) places this 57-file thematic harvest after round 2's tracer slice (`spec/comment-policy-burn-test-1` + Ticket `24`, 8 files / 155 prose comments, now merged and `resolved` via PR `#198` / `79a91790`); `spec/comment-policy-burn-test-2` lands this harvest record and eleven single-file workaround ADRs (`WRK-021` through `WRK-030` plus `WRK-032`, continuing sequentially after `test-1`'s `WRK-017` through `WRK-020`, with `WRK-013` through `WRK-016` reserved for Round 3 and `WRK-031` reserved for parallel `spec/comment-policy-burn-test-3`, C49–C50), and flips Tickets `25`, `26`, `27`, `32`, and `33` (`Status: blocked` → `ready-for-agent`).

This record decides, for every one of the 1,240 prose comment tokens that `.superman/comment-baselines.json` records across these 57 files at `892cbf2b`, where its meaning lives once the prose comment is gone. Tickets `25`, `26`, `27`, `32`, and `33` work from this record alone. Under Round 2's compact per-case format (spec *Round 2 (`test/`, C47–C49)*; *Further Notes*, item 25), every `workaround`, `name`, `fixture-metadata`, `restates`, `why`, `term`, or `test (missing)` comment gets an individual row, while pure C10 scenario-label comments inside multi-scenario test cases are grouped cleanly per test case with exact line numbers at `892cbf2b`, token counts, existing titles, proposed split case titles (subject, condition, outcome; zero origin/process/record markers), and exact `expect(` assertion counts so code review can verify zero assertions are removed or loosened (spec *Further Notes*, item 22).

Under C48, four files in this slice are renamed by behavior or process tier in their ticket PRs (`test/affected.tsProvider.hardening.test.ts` → `test/affected.tsProvider.resolutionAndProjects.test.ts` in Ticket `26`; `test/affected.killers.test.ts` → `test/affected.changeModelBoundaries.test.ts` in Ticket `27`; `test/overlay-skills.test.ts` → `test/overlay-skills.process.test.ts` in Ticket `32`; `test/init.hardening.test.ts` → `test/init.validation.test.ts` in Ticket `33`), `.unit.test.ts` filenames stay intact, and three mixed-tier files (`test/codegraph.smoke.test.ts`, `test/claim.test.ts`, and `test/init.complete.test.ts`) stay in place rather than splitting in Round 2. Under C49, eleven single-file workaround ADRs (`WRK-021` through `WRK-030` and `WRK-032`, one existing non-renamed file each per `SUP-011` `workaround-adr-valid`, reserving `WRK-031` for parallel `spec/comment-policy-burn-test-3`) capture tool and runner facts for `test/audit.test.ts`, `test/merge-ready.test.ts`, `test/changeAware.compilerProjects.test.ts`, `test/affected.tsProvider.test.ts`, `test/affected.monorepo.test.ts`, `test/support/execHost.ts`, `test/runtime.test.ts`, `test/main.test.ts`, `test/init.complete.test.ts`, `test/skills-policy.test.ts`, and `test/skills.test.ts`, while Ticket `27` moves all seven capture-metadata JSDoc comments from `test/fixtures/elixirXref.ts` into a sibling `test/fixtures/MANIFEST.json` without changing any exported constant or value. No file in this slice needs a new `GLOSSARY.md` term, a why ADR, or a C35 red-once missing test: every behavioral invariant named in a comment is already asserted in place.

## Counts

### Per class

| Class | Prose comments | Rows | T25 | T26 | T27 | T32 | T33 | Action across Tickets 25, 26, 27, 32, and 33 |
|---|---:|---:|---:|---:|---:|---:|---:|---|
| c10-split | 1,016 | 208 | 139 | 290 | 294 | 220 | 73 | Split each multi-scenario test case into single-behavior `test` cases (or named `test.each` rows) with subject-condition-outcome titles, preserving every assertion and deleting the scenario-label comments |
| restates | 140 | 73 | 73 | 11 | 11 | 1 | 44 | Delete comments that restate adjacent code, test titles, fixture types, section banners, exported `test/support/*` APIs, or obsolete historical G9 base-replay notes |
| workaround | 60 | 29 | 12 | 28 | 2 | 5 | 13 | Delete prose comments after landing `WRK-021` through `WRK-030` and `WRK-032` in `spec/comment-policy-burn-test-2`; split enclosing monoliths where noted (`CP-W2`–`CP-W3`, `CP-W5`–`CP-W9`, `SP-W1`–`SP-W2`, `SK-W2`) |
| name | 17 | 17 | 0 | 6 | 1 | 2 | 8 | Rename 17 private test helpers/constants (verified 0 collisions in `src/` and `test/`; zero exported `test/support/*` API changes), then delete the prose comments |
| fixture-metadata | 7 | 7 | 0 | 0 | 7 | 0 | 0 | Move all 7 capture-metadata JSDoc comments from `test/fixtures/elixirXref.ts` into sibling `test/fixtures/MANIFEST.json` (C49) in Ticket `27` |
| why | 0 | 0 | 0 | 0 | 0 | 0 | 0 | Nothing |
| term | 0 | 0 | 0 | 0 | 0 | 0 | 0 | Nothing |
| test (missing) | 0 | 0 | 0 | 0 | 0 | 0 | 0 | Nothing: every behavioral invariant named in a comment is already asserted |
| directive | 0 | 0 | 0 | 0 | 0 | 0 | 0 | Nothing: zero tool directives across all 57 files |
| **Total** | **1,240** | **334** | **224** | **335** | **315** | **228** | **138** | |

### Per file

"Scanned" is the count measured on `892cbf2b` with G13's scanner (see *Method*). "Rows" is the sum of prose comments across each file's rows below. "Expects" is the static `\bexpect\(` count on `892cbf2b` (including helper `expect(` calls; 6,540 static matches = 6,538 AST `expect(...)` call expressions plus 2 embedded fixture string literals in `test/affected.tsProvider.test.ts` at `:217` and `:220`) that Tickets `25`, `26`, `27`, `32`, and `33` must preserve without dropping or loosening any assertion.

| Ticket | File | Baseline | Scanned | Rows (token sum) | Equal | Expects | JSDoc |
|---|---|---:|---:|---|---|---:|---:|
| 25 | `test/audit.test.ts` | 41 | 41 | 1+1+3+3+15+2+7+1+1+1+1+2+1+2 = 41 | yes | 167 | 15 |
| 25 | `test/merge-ready.forgeGitHost.test.ts` | 3 | 3 | 3 = 3 | yes | 26 | 0 |
| 25 | `test/merge-ready.identities.test.ts` | 73 | 73 | 3+1+1+1+1+1+2+2+8+3+3+2+2+5+3+10+2+2+21 = 73 | yes | 288 | 0 |
| 25 | `test/merge-ready.mutationAudit.test.ts` | 45 | 45 | 7+5+6+3+8+11+1+4 = 45 | yes | 113 | 0 |
| 25 | `test/merge-ready.pathPolicy.test.ts` | 30 | 30 | 2+10+6+12 = 30 | yes | 162 | 0 |
| 25 | `test/merge-ready.test.ts` | 32 | 32 | 2+4+1+1+2+7+9+1+1+4 = 32 | yes | 254 | 9 |
| *T25* | *6 files* | *224* | *224* | *224* | *yes* | *1,010* | *24* |
| 26 | `test/affected.changeModel.test.ts` | 6 | 6 | 3+3 = 6 | yes | 75 | 0 |
| 26 | `test/affected.gateAndMutation.test.ts` | 17 | 17 | 1+2+2+7+4+1 = 17 | yes | 116 | 1 |
| 26 | `test/affected.providersAndTypecheck.test.ts` | 1 | 1 | 1 = 1 | yes | 32 | 0 |
| 26 | `test/affected.tsProvider.hardening.test.ts` *(→ `test/affected.tsProvider.resolutionAndProjects.test.ts`)* | 97 | 97 | 5+4+3+8+10+6+5+25+4+5+1+8+4+9 = 97 | yes | 288 | 0 |
| 26 | `test/affected.tsProvider.test.ts` | 11 | 11 | 1+1+1+1+4+2+1 = 11 | yes | 109 | 1 |
| 26 | `test/affected.tsProvider.unit.test.ts` | 118 | 118 | 2+14+5+33+7+10+6+29+8+4 = 118 | yes | 432 | 0 |
| 26 | `test/affected.unit.test.ts` | 33 | 33 | 7+4+8+2+8+4 = 33 | yes | 125 | 0 |
| 26 | `test/changeAware.compilerProjects.test.ts` | 42 | 42 | 1+1+1+2+4+1+3+4+4+4+4+1+1+2+2+1+4+2 = 42 | yes | 109 | 2 |
| 26 | `test/changeAware.gateScopes.test.ts` | 7 | 7 | 1+1+1+1+1+1+1 = 7 | yes | 61 | 7 |
| 26 | `test/changeAware.passReuse.test.ts` | 2 | 2 | 1+1 = 2 | yes | 18 | 2 |
| 26 | `test/changeAware.scopePlan.test.ts` | 1 | 1 | 1 = 1 | yes | 11 | 1 |
| *T26* | *11 files* | *335* | *335* | *335* | *yes* | *1,376* | *14* |
| 27 | `test/affected.elixir.test.ts` | 15 | 15 | 6+2+1+1+1+2+2 = 15 | yes | 82 | 0 |
| 27 | `test/affected.elixir.unit.test.ts` | 93 | 93 | 1+3+6+15+23+11+18+16 = 93 | yes | 234 | 0 |
| 27 | `test/affected.killers.test.ts` *(→ `test/affected.changeModelBoundaries.test.ts`)* | 80 | 80 | 3+1+1+2+9+6+5+14+7+6+14+8+4 = 80 | yes | 301 | 0 |
| 27 | `test/affected.monorepo.test.ts` | 12 | 12 | 1+1+1+2+1+3+3 = 12 | yes | 81 | 1 |
| 27 | `test/affected.monorepo.unit.test.ts` | 108 | 108 | 1+1+1+1+1+4+2+5+4+4+7+6+7+5+13+4+6+5+9+4+3+8+2+1+4 = 108 | yes | 297 | 1 |
| 27 | `test/fixtures/elixirXref.ts` *(+ sibling `test/fixtures/MANIFEST.json`)* | 7 | 7 | 1+1+1+1+1+1+1 = 7 | yes | 0 | 7 |
| *T27* | *6 files* | *315* | *315* | *315* | *yes* | *995* | *9* |
| 32 | `test/codegraph.doctor.test.ts` | 25 | 25 | 3+1+1+5+13+2 = 25 | yes | 195 | 0 |
| 32 | `test/codegraph.init.test.ts` | 8 | 8 | 1+2+5 = 8 | yes | 61 | 0 |
| 32 | `test/codegraph.smoke.test.ts` | 9 | 9 | 3+4+2 = 9 | yes | 42 | 0 |
| 32 | `test/codegraph.test.ts` | 47 | 47 | 3+3+3+4+4+10+19+1 = 47 | yes | 231 | 0 |
| 32 | `test/harness.test.ts` | 24 | 24 | 2+1+3+4+3+5+6 = 24 | yes | 249 | 0 |
| 32 | `test/overlay-skills.test.ts` *(→ `test/overlay-skills.process.test.ts`)* | 1 | 1 | 1 = 1 | yes | 96 | 0 |
| 32 | `test/skills-policy.test.ts` | 25 | 25 | 1+1+1+2+5+5+5+1+3+1 = 25 | yes | 145 | 0 |
| 32 | `test/skills.test.ts` | 35 | 35 | 2+1+1+2+6+5+1+1+1+3+4+3+5 = 35 | yes | 192 | 0 |
| 32 | `test/vault.test.ts` | 54 | 54 | 1+7+2+1+13+4+1+9+3+2+2+2+1+6 = 54 | yes | 234 | 1 |
| *T32* | *9 files* | *228* | *228* | *228* | *yes* | *1,445* | *1* |
| 33 | `test/ci.template.test.ts` | 5 | 5 | 1+1+3 = 5 | yes | 103 | 0 |
| 33 | `test/claim.test.ts` *(re-measured on `892cbf2b`)* | 23 | 23 | 3+3+8+3+5+1 = 23 | yes | 220 | 0 |
| 33 | `test/cli.test.ts` | 8 | 8 | 1+3+2+2 = 8 | yes | 66 | 0 |
| 33 | `test/config.test.ts` | 3 | 3 | 2+1 = 3 | yes | 20 | 0 |
| 33 | `test/doctor.elixir.test.ts` | 6 | 6 | 6 = 6 | yes | 25 | 0 |
| 33 | `test/doctor.test.ts` | 5 | 5 | 2+1+1+1 = 5 | yes | 220 | 0 |
| 33 | `test/exec.test.ts` | 7 | 7 | 1+3+3 = 7 | yes | 125 | 1 |
| 33 | `test/git.test.ts` | 2 | 2 | 1+1 = 2 | yes | 67 | 1 |
| 33 | `test/hook.precommit.test.ts` | 5 | 5 | 1+1+2+1 = 5 | yes | 129 | 2 |
| 33 | `test/init.complete.test.ts` | 6 | 6 | 1+1+1+2+1 = 6 | yes | 143 | 1 |
| 33 | `test/init.hardening.test.ts` *(→ `test/init.validation.test.ts`)* | 3 | 3 | 3 = 3 | yes | 28 | 0 |
| 33 | `test/init.mutation.test.ts` | 4 | 4 | 1+2+1 = 4 | yes | 52 | 1 |
| 33 | `test/init.test.ts` | 1 | 1 | 1 = 1 | yes | 17 | 1 |
| 33 | `test/main.test.ts` | 4 | 4 | 4 = 4 | yes | 7 | 0 |
| 33 | `test/next.test.ts` *(re-measured on `892cbf2b`)* | 2 | 2 | 2 = 2 | yes | 61 | 0 |
| 33 | `test/pr.open.test.ts` *(re-measured on `892cbf2b`)* | 6 | 6 | 2+1+1+1+1 = 6 | yes | 213 | 0 |
| 33 | `test/provision.test.ts` | 2 | 2 | 2 = 2 | yes | 17 | 0 |
| 33 | `test/receipt.ci.test.ts` | 2 | 2 | 2 = 2 | yes | 36 | 0 |
| 33 | `test/runtime.test.ts` | 21 | 21 | 3+1+17 = 21 | yes | 96 | 0 |
| 33 | `test/templates.test.ts` | 3 | 3 | 3 = 3 | yes | 69 | 0 |
| 33 | `test/support/affectedEnv.ts` | 2 | 2 | 1+1 = 2 | yes | 0 | 2 |
| 33 | `test/support/changeModel.ts` | 3 | 3 | 1+1+1 = 3 | yes | 0 | 3 |
| 33 | `test/support/execHost.ts` | 7 | 7 | 1+1+1+1+1+1+1 = 7 | yes | 0 | 7 |
| 33 | `test/support/gateRepo.ts` | 6 | 6 | 1+1+1+1+1+1 = 6 | yes | 0 | 6 |
| 33 | `test/support/git.ts` | 2 | 2 | 1+1 = 2 | yes | 0 | 2 |
| *T33* | *25 files* | *138* | *138* | *138* | *yes* | *1,714* | *27* |
| **Total** | **57 files** | **1,240** | **1,240** | **1,240** | **yes** | **6,540** | **75** |

## Method

1. **Enumeration and `892cbf2b` reconciliation.** Every prose comment across all 57 files was enumerated on `892cbf2b` with G13's own TypeScript scanner — `scanTsJsComments(text, { jsx: false, typescript: true })` (`src/gates/commentTsScanner.ts`) followed by `filterProseComments(..., "typescript", directives)` (`src/gates/commentDirectives.ts`) with `.superman/comment-baselines.json` — yielding `files=57 measured=1240 baselined=1240 mismatched=0` and zero tool directives (`all === measured` on every file). Fifty-four of the 57 files are byte-identical between `5870c90b` and `892cbf2b`; the three Ticket `33` files that changed between `5870c90b` and `892cbf2b` were re-measured on `892cbf2b` with zero baseline count drift:
   - `test/claim.test.ts` (23 comments, 220 expects): `CL-C5` shifted `+2` lines (`:1357`, comment lines `1378, 1395, 1410, 1422, 1438`) and updated its title and `:1438` scenario from `open/blocked/ready-for-agent` to `blocked and ready-for-agent`; `CL-C6` shifted `+2` lines (`:1460`, comment line `1519`).
   - `test/next.test.ts` (2 comments, 61 expects): `NX-C1` stayed at `:621` (comment lines `641, 662`); comment-free case `:689` updated its title to `"next uses derived readiness from blockers for ready-for-agent and rejects Status: open"` (still clean, 2 expects).
   - `test/pr.open.test.ts` (6 comments, 213 expects, `+3` from `5870c90b`'s 210): inserting `validBody` after `:24` shifted `PRO-R2` (`:251`), `PRO-R3` (`:268`), `PRO-R4` (`:272`), `PRO-R5` (`:870`, enclosing single-behavior test `:865`), C40 `hangingChild`/`vi.useFakeTimers` (`:145, 1408, 1641`), and all comment-free cases (`:323`–`:1966`, now 80 comment-free cases including the new 3-expect case at `:1747`).
   Every row's line set across all 57 files was cross-checked mechanically against the `892cbf2b` scanner line list (`missing: 0`, `duplicate: 0`, `extra: 0`, `errors: 0`).
2. **Reading and origin-title audit.** Every `describe`, `test`, `test.each`, and `it` title across all 57 files (including all comment-free cases) was audited for C6/C10 origin, process, and record citations (`Ticket N`, `AC N`, `§N`, `Finding N`, `Nit N`, `Round-2`, `Cross-review`, `Polish`, `B1`–`B8`, `NB1`–`NB4`, `GC01`/`GC02`/`GC05`, `M07`, `kills ... mutants`, `Stryker mutant killers`, `regressions`, `hardening`).
3. **Cross-file citation check.** `git grep` across `src/`, `docs/`, `.archgate/`, `superman.config.json`, `package.json`, `.superman/`, `.github/`, `test/`, and `.scratch/` on `892cbf2b` established:
   - **Zero imports or runtime references to any of the four C48-renamed files:** none of `test/affected.tsProvider.hardening.test.ts`, `test/affected.killers.test.ts`, `test/overlay-skills.test.ts`, or `test/init.hardening.test.ts` is imported or referenced by `src/`, `docs/`, `.archgate/`, `superman.config.json`, `package.json`, or `.github/`. (Round 3's `spec/comment-policy-burn-superman-ci` already merged as PR `#187` / `8d54d885`, removing the prose comment in `.superman/ci/mutation-budget.test.ts` that mentioned `test/affected.killers.test.ts`; separately, PR `#188` / `bf9950b6` added `.archgate/adrs/WRK-016-ci-workflow-workarounds.md:26` citing `test/affected.killers.test.ts` in prose — non-mechanical, `files: [".github/workflows/ci.yml"]`, for post-Ticket-`27` spec-kind tidy-up.) `test/affected.tsProvider.test.ts:821` (through `:847`) holds in-memory fixture strings naming `test/overlay-skills.test.ts` (stays untouched), `.scratch/superman-v0/agent-merge-decisions.md:212` cites `skills/ship/SKILL.md` assertions preserved verbatim in `OS-C1`, and historical `.scratch/` records (including `.scratch/comment-policy/harvest/src-2.md:791`, `:892`, `:999`, `:1187`, `:1295`, `:1587`) stay anchored to their commits.
   - **`test/fixtures/elixirXref.ts` (3 importers):** imported at `test/affected.elixir.test.ts:21`, `test/affected.elixir.unit.test.ts:15`, and `test/doctor.elixir.test.ts:12`. All exported constants and values stay byte-for-byte unchanged in Ticket `27`.
   - **`test/affected.tsProvider.test.ts`:** named by path at `test/support/auditFixtures.ts:772`; path stays intact (`WRK-024`).
   - **Pinned ADR paths and exact test titles (`WRK-001`, `WRK-007`–`WRK-010`):**
     - `.archgate/adrs/WRK-010-forge-gh-cli.md:19` and `:26` name `test/merge-ready.test.ts` (also `WRK-022`) and quote 7 test titles (`:1445`, `:1482`, `:1733`, `:1863`, `:1972`, `:1991`, `:2149`) — all 7 are clean single-behavior cases and remain verbatim intact in Ticket `25`.
     - `.archgate/adrs/WRK-007-affected-bounded-walks.md:21`–`:23` name `test/changeAware.compilerProjects.test.ts` (`:394`, `CP-C2`), `test/affected.monorepo.unit.test.ts` (`:305`, `MU-C3`), and `test/affected.tsProvider.unit.test.ts` (`:2908`, 0 comments — keep verbatim intact). All 3 file paths stay intact (`WRK-023` also scopes `test/changeAware.compilerProjects.test.ts`).
     - `.archgate/adrs/WRK-008-deno-entry-host-type.md:19` pins `test/main.test.ts` (also `WRK-028`) and all 3 exact test titles (`:46`, `:50`, `:59`) — **MUST stay verbatim intact** in Ticket `33`.
     - `.archgate/adrs/WRK-009-lefthook-dump-stage-fixed.md:19` pins `test/hook.precommit.test.ts` (also cited by path in `.archgate/adrs/WRK-001-hook-adapter-lefthook.md:26`) and names 3 cases (`:877`, `:898`, `:920` on `892cbf2b`, with the first updated from Lefthook `2.3.2` to `2.3.3` on `7dee0354` and referred to generically by `WRK-009:19` as the test that accepts real Lefthook dump output without `stage_fixed`, while the other two quoted titles **MUST stay verbatim intact** in Ticket `33`).
   - **Other path-only references (all paths stay unchanged):** `.superman/ci/mutation-budget.test.ts` (`test/main.test.ts`), `test/version.process.test.ts:62` (`test/cli.test.ts`, `test/main.test.ts`), `test/gate.ciParity.test.ts:9052` (`test/config.test.ts`), `test/release-tree.test.ts:74` (`test/harness.test.ts` fixture), `test/release.compile.test.ts:604` and `:869` (`test/cli.test.ts` fixture).
   - **Zero `WRK-021`–`WRK-030` / `WRK-032` overlap with C48 renames:** none of the eleven new workaround ADRs scopes any of the four C48-renamed files, keeping `SUP-011` (`workaround-adr-valid`) green before and after every ticket PR.
   - **`test/support/*` API stability:** all five `test/support/` modules are widely imported across `test/`; Ticket `33` keeps every exported type and function name/signature intact (only private `readReceipt` in `test/support/gateRepo.ts:88` is renamed).
4. **Comment-free tool-shaped sites (C40 — no new ADR; preserve verbatim during splits):**
   - `test/audit.test.ts:1085` (and `:1111`) and `test/merge-ready.test.ts:1745` (and `:1772`): `vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })` fakes only timeout timers so `fs`/temp-dir work and real `Date` stay unblocked while exercising `exec` timeouts via `vi.advanceTimersByTimeAsync`.
   - `test/affected.tsProvider.hardening.test.ts:2216` and `:2225` (renamed `test/affected.tsProvider.resolutionAndProjects.test.ts`): `measureCpuMs(...)` + `expectWithinCpuBudget(dagCpuMs, { localMs: 1000, ciOrCoverageMs: 6000, skipUnderStryker: true })` compensates for Vitest V8 `--coverage` and Stryker overhead on the 24-level diamond DAG test.
   - `test/affected.monorepo.test.ts:46`, `:250`, `:267`: `execFileSync("which", ["git"], { encoding: "utf8" }).trim()` isolates host `git` into a `git`-only `binDir`, and `:250`/`:267` set a `1500` ms stdin timeout guard inside the generated fake `moon` Node script.
   - `test/codegraph.doctor.test.ts:211` (through `:216`), `test/harness.test.ts:1404`, and `test/skills-policy.test.ts:47` (through `:57`): `/tmp/cg-`, `/tmp/sm-sock-`, and `/tmp/sp-` keep Unix socket paths below macOS's 104-byte `AF_UNIX` limit.
   - `test/codegraph.smoke.test.ts:478` (through `:510`): `execFileSync(denoBin, ..., { timeout: 30_000 })` real pinned Deno subprocess in C48 mixed-tier file left in place (same synchronous-spawn timeout behavior recorded in `WRK-017`).
   - `test/overlay-skills.test.ts:73` (through `:147`, renamed `test/overlay-skills.process.test.ts`): `isNativeArchgate` checks extension and `#!` 2-byte magic to avoid executing npm `.cjs` shims under isolated `HOME`, and `spawnSync(..., { timeout: 10_000 / 15_000 })` bounds synchronous child execution.
   - `test/claim.test.ts:56` (through `:113`): `pinnedDeno()` and `spawnAsync()` check `stderr.startsWith("error: ") || stderr.includes("Deno has panicked")` (same Deno 2.9.9 stderr heuristic recorded in `WRK-017`, in C48 mixed-tier file left in place).
   - `test/exec.test.ts:881`: `vi.spyOn(process, "kill")` guard prevents real signals during `nodeHost().kill` unowned-PID tests.
   - `test/init.complete.test.ts:646`: `execFileSync(join(cwd, ".superman", "hooks", "pre-commit"), [], { cwd, env, timeout: 30_000 })` real Deno hook execution with explicit timeout (C48 mixed-tier file left in place).
   - `test/doctor.test.ts:140`, `:1172`, `:1807`; `test/pr.open.test.ts:145`, `:1408`, `:1641`; `test/runtime.test.ts:168`, `:520`: `hangingChild()` + `vi.useFakeTimers()` deterministic timeout tests.
5. **Doctest check (story 47).** `75` JSDoc comments exist across the 57 files on `892cbf2b`, with `0` `@example` tags and `0` fenced code blocks (` ``` `) → zero doctests to convert.
6. **`892cbf2b` → `7dee0354` drift notes (measured-commit baseline anchor preserved per spec *Per area*):**
   - **`test/affected.tsProvider.unit.test.ts` (`TU-C10`, `118 → 115`, slice total `1,240 → 1,237`):** commit `0fca017c` (PR `#213`, Ticket `72`) removed `.superman/deno-bootstrap/` from `bootstrap-process`'s default prefixes (`4 → 3`: `src/`, `.superman/ci/`, `.superman/hooks/`) and deleted 3 of `TU-C10`'s 4 prose comments (`:2700`, `:2712`, `:2740` on `892cbf2b`, leaving only `:2723` on `7dee0354`). All other 56 slice files have unchanged baseline counts on `7dee0354`.
   - **Static `expect(` floor growth across 6 slice files (`+473`, slice total `6,540 → 7,013` on `7dee0354`):** `test/merge-ready.identities.test.ts` (`288 → 590`), `test/merge-ready.test.ts` (`254 → 363`), `test/cli.test.ts` (`66 → 106`), `test/receipt.ci.test.ts` (`36 → 48`), `test/hook.precommit.test.ts` (`129 → 138`), and `test/changeAware.gateScopes.test.ts` (`61 → 62`). Assertion-preservation checks compare against each ticket's own base (`>= 7dee0354`).
   - **Four new origin-cited `describe` titles in `test/merge-ready.identities.test.ts` (`7dee0354`):** Ticket `25` also renames `:4810` (`"merge-ready Ticket 105 quality accounting mutation coverage"`), `:5644` (`"merge-ready Ticket 105 forge tree mutation coverage"`), `:6012` (`"merge-ready Ticket 105 execution identity and slow claim mutation coverage"`), and `:6268` (`"merge-ready ticket 116 retired coverage inventories"`) to subject-condition-outcome wording per C6/C10/Story 29.
   - **New exported constant in `test/support/gateRepo.ts`:** commit `0fca017c` (PR `#213`, Ticket `72`) exported `VITEST_PASS`; Ticket `33` keeps `VITEST_PASS` intact alongside the rest of `test/support/gateRepo.ts`'s exported API.

## What Tickets 25, 26, 27, 32, and 33 do

1. **Delete all 1,240 prose comments** across the 57 files so every file measures 0 under `superman gate pre-pr --gate G13`. Recommended starter files per ticket:
   - Ticket `25` (6 files, 224 comments, 1,010 expects): start with `test/merge-ready.identities.test.ts` (73).
   - Ticket `26` (11 files, 335 comments, 1,376 static / 1,374 AST expects): start with `test/affected.tsProvider.hardening.test.ts` (97, renamed) or `test/affected.tsProvider.unit.test.ts` (118).
   - Ticket `27` (6 files, 315 comments, 995 expects): start with `test/fixtures/elixirXref.ts` (7 → `test/fixtures/MANIFEST.json`) and `test/affected.killers.test.ts` (80, renamed), then `test/affected.monorepo.unit.test.ts` (108).
   - Ticket `32` (9 files, 228 comments, 1,445 expects): start with `test/overlay-skills.test.ts` (1, renamed), then `test/vault.test.ts` (54).
   - Ticket `33` (25 files, 138 comments, 1,714 expects): start with `test/init.hardening.test.ts` (3, renamed) and `test/support/execHost.ts` (7), then `test/claim.test.ts` (23).

2. **Four C48 file renames** (no `WRK-*` ADR targets any old path; three mixed-tier files — `test/codegraph.smoke.test.ts`, `test/claim.test.ts`, and `test/init.complete.test.ts` — stay in place; `.unit.test.ts` stays):

   | Ticket | Old path (removed from `.superman/comment-baselines.json`) | New path (unlisted at 0 comments) |
   |---|---|---|
   | 26 | `test/affected.tsProvider.hardening.test.ts` | `test/affected.tsProvider.resolutionAndProjects.test.ts` |
   | 27 | `test/affected.killers.test.ts` | `test/affected.changeModelBoundaries.test.ts` |
   | 32 | `test/overlay-skills.test.ts` | `test/overlay-skills.process.test.ts` |
   | 33 | `test/init.hardening.test.ts` | `test/init.validation.test.ts` |

3. **Seventeen private helper/constant renames (`name` rows — all 17 verified 0 collisions in `src/` and `test/` on `892cbf2b`; zero exported `test/support/*` API changes):**

   | Ticket | Row | Now | New name | File & Line |
   |---|---|---|---|---|
   | 26 | `GM-N1` | `blobOid` | `gitBlobOid` | `test/affected.gateAndMutation.test.ts:21` |
   | 26 | `GS-N1` | `LIST_TYPECHECK` | `PER_PACKAGE_TYPECHECK_LIST` | `test/changeAware.gateScopes.test.ts:58` |
   | 26 | `GS-N2` | `cloneReport` | `sixLineCloneReport` | `test/changeAware.gateScopes.test.ts:103` |
   | 26 | `GS-N3` | `APPROVED_INPUTS_HASH` | `RECORDED_QUALITY_INPUTS_HASH` | `test/changeAware.gateScopes.test.ts:153` |
   | 26 | `GS-N4` | `approvedRepo` | `repoWithApprovedDuplicationBaseline` | `test/changeAware.gateScopes.test.ts:162` |
   | 26 | `PR-N1` | `PLANTED` | `PLANTED_CACHED_PASS` | `test/changeAware.passReuse.test.ts:12` |
   | 27 | `MU-N1` | `compilerProjectsReadBlob` | `compositeTsconfigReadBlob` | `test/affected.monorepo.unit.test.ts:57` |
   | 32 | `SP-N1` | `multiLock` (local inside `:602`) | `unsortedSkillLock` | `test/skills-policy.test.ts:607` |
   | 32 | `VL-N1` | `gitOnlyHost` | `realGitWithStubbedToolsHost` | `test/vault.test.ts:341` |
   | 33 | `DR-N1` | `receiptText` | `assertAndReadReceipt` | `test/doctor.test.ts:277` |
   | 33 | `EX-N1` | `GENERATED_TEXT` | `RUNTIME_HOOK_TEMPLATE_ALLOWANCE` | `test/exec.test.ts:228` |
   | 33 | `HP-N1` | `receiptlessHost` | `failingReceiptDirHost` | `test/hook.precommit.test.ts:263` |
   | 33 | `HP-N2` | `DURATION_CEILING_MS` | `SANITY_DURATION_CEILING_MS` | `test/hook.precommit.test.ts:291` |
   | 33 | `IC-N1` | `inputs` | `withExternalProfileInputs` | `test/init.complete.test.ts:39` |
   | 33 | `IM-N1` | `fakeHost` | `strictSequentialGitHost` | `test/init.mutation.test.ts:25` |
   | 33 | `IN-N1` | `profilePath` | `writeExternalCiProfilePath` | `test/init.test.ts:29` |
   | 33 | `SGR-N1` | `readReceipt` (private) | `readReceiptOrEmpty` | `test/support/gateRepo.ts:88` |

4. **Origin, process, and record-citation title rewrites (including comment-free `test` cases and `describe` blocks):**

   #### Ticket 25 title rewrites
   | File & Line | Kind (cmts) | Current title | Target title |
   |---|---|---|---|
   | `test/audit.test.ts:673` | `test` (1 restates) | `audit supplies structured per-PR incident inputs for ticket 23` | `runAudit emits structured per-PR incident inputs for a verified merge` |
   | `test/audit.test.ts:1286` | `test` (2 c10) | `earliest valid run created_at decides the §9.3 rapid-approval heuristic regardless of run order or invalid timestamps` | Replaced by 2 split titles in `AU-C6` |
   | `test/merge-ready.forgeGitHost.test.ts:62` | `describe` (0) | `ForgeGitHost defensive behaviors (Polish 2)` | `createForgeGitHost tree caching, diff, and error handling` |
   | `test/merge-ready.identities.test.ts:519` | `describe` (4) | `merge-ready §5.5/§8 execution identities and complete quality accounting` | `merge-ready execution identities and complete quality accounting` |
   | `test/merge-ready.identities.test.ts:599` | `test` (0) | `validates existing-image immutable digests, access boundaries, GC05 candidate asset refusal, and historical/aggregator refusals` | `validates existing-image immutable digests, access boundaries, candidate asset refusal, and historical or aggregator refusals` |
   | `test/merge-ready.identities.test.ts:664` | `test` (2 c10) | `enforces complete quality accounting: G1-G11 completeness, GC01 unarmed, GC02 G11 delegation, g6-slow resolution, coverage floor` | Replaced by 3 split titles in `MI-C2` |
   | `test/merge-ready.identities.test.ts:794` | `describe` (66) | `merge-ready §5.10 actual runtime identity validation` | `merge-ready actual runtime identity validation` |
   | `test/merge-ready.identities.test.ts:1446` | `test` (2 c10) | `covers runtime identity remaining edge cases` | Replaced by 2 split titles in `MI-C6` |
   | `test/merge-ready.identities.test.ts:3043` | `test` (21 c10) | `enforces Round-2 adversarial fixes: deferred ci / in-budget g6-slow, ... Polish-4, and G9 required replay` | Replaced by 13 split titles in `MI-C13` |
   | `test/merge-ready.mutationAudit.test.ts:564` | `describe` (38) | `merge-ready §5.4 mutation-audit consequences (Gate 1 M07)` | `merge-ready broad mutation-audit consequences` |
   | `test/merge-ready.mutationAudit.test.ts:1068` | `test` (11 c10) | `validates bootstrap activation flags, ticket-23 markers, invalid JSON, profiles, and delegation refresh` | Replaced by 11 split titles in `MA-C5` (keeps literal `{ contract: "ticket-23" }` in fixture payload) |
   | `test/merge-ready.test.ts:936` | `test` (0) | `the output lists full merge-ready scope beside the command and no longer names ticket 38 or by-hand checks` | `merge-ready output lists full checked scope before the merge command without legacy placeholder text` (keeps `not.toContain("ticket 38")` and `not.toContain("by hand")` assertions verbatim) |
   | `test/merge-ready.test.ts:1156` | `test` (0) | `another PR's run on the same head does not count, like PR #15's beside PR #16` | `another pull request's workflow run on the same head commit does not count for the target pull request` |
   | `test/merge-ready.test.ts:1289` | `test` (0) | `without configured branch templates the spec's defaults apply` | `without configured branch templates the default spec and ticket branch templates apply` |

   *(Note: `test/merge-ready.identities.test.ts:846` mentions `SUP-005` as an Archgate rule fixture ID and stays intact; `test/merge-ready.mutationAudit.test.ts:1248` mentions `finding` as the broad-audit domain field and is split in `MA-C6`.)*

   #### Ticket 26 title rewrites
   | File & Line | Kind (cmts) | Current title | Target title |
   |---|---|---|---|
   | `test/affected.changeModel.test.ts:112` | `describe` (6) | `affected change model — glob baseline, force-full, unclaimed/ignore, shallow & failing providers (AC 1–4)` | `affected change model: glob baseline, force-full triggers, doc ignores, and provider failure fallbacks` |
   | `test/affected.changeModel.test.ts:113` | `test` (3 c10) | `AC 1/2/3/4 real-git integration: ...` | Replaced by 3 split titles in `CM-C1` |
   | `test/affected.changeModel.test.ts:271` | `test.each(10)` (0) | `AC 2: changing %s (%s) yields mode full with forceFull group %s naming the file` | `changing %s (%s) yields mode full with forceFull group %s naming the file` |
   | `test/affected.changeModel.test.ts:308` | `test` (3 c10) | `AC 3: protected/global/unclaimed-skill win over doc ignores, ...` | Replaced by 4 split titles in `CM-C2` |
   | `test/affected.gateAndMutation.test.ts:190` | `describe` (15) | `gate ci --affected push-on-base, H/B/M diff separation, nightly refusal, critical acceptance, fail-closed errors, and CLI-receipt parity (AC 7, AC 8)` | `gate ci --affected push-on-base, H/B/M diff separation, nightly refusal, critical acceptance, fail-closed errors, and CLI-receipt parity` |
   | `test/affected.gateAndMutation.test.ts:424` | `test` (7 c10) | `gate pre-pr --affected --gate G2 ... mixed typecheck-only ownership (B2)` | Replaced by 6 split titles in `GM-C2` |
   | `test/affected.gateAndMutation.test.ts:860` | `test` (2 restates) | `B4: loadGitTreesAndDiff does NOT reuse affectedModel.changedFiles when evaluatedSha = M !== H and diffs baseSha..evaluatedSha instead` | `evaluateFullStageQuality diffs baseSha to evaluatedSha and broadens G6 to Stryker when evaluatedSha differs from PR head` |
   | `test/affected.gateAndMutation.test.ts:954` | `describe` (1) | `G6 mutation consumer on the shared change model (AC 13)` | `G6 mutation consumer on the shared change model` |
   | `test/affected.providersAndTypecheck.test.ts:42` | `describe` (1) | `deletions and renames merge base and candidate ownership (AC 5)` | `deletions and renames merge base and candidate ownership` |
   | `test/affected.providersAndTypecheck.test.ts:104` | `describe` (0) | `multi-provider merging and byte stability (AC 6)` | `multi-provider merging and byte stability` |
   | `test/affected.providersAndTypecheck.test.ts:187` | `describe` (0) | `verified compiler-project typechecks, fallback, and distinct test/typecheck identities (AC 9)` | `verified compiler-project typechecks, fallback, and distinct test/typecheck identities` |
   | `test/affected.tsProvider.hardening.test.ts:76` | `describe` (97) | `Ticket 14 adversarial review hardening — Findings 1–12 & Nits 1–6` | `TypeScript affected provider resolution, lexing, and compiler-project boundaries` |
   | `test/affected.tsProvider.hardening.test.ts:1212` | `test` (0) | `Round-2 Finding 2: concrete project referencing solution-only tsconfig fails closed without TypeError` | `evaluateTsCompilerProjects fails closed without TypeError when a concrete project references a solution-only tsconfig` |
   | `test/affected.tsProvider.hardening.test.ts` (14 commented tests) | `test` (97 c10) | All 14 titles carry `Finding`/`Nit`/`Round-2`/`Ticket 12`/`Cross-review`/`kills exact hardening boundary mutants` | Replaced by clean split titles in `TH-C1`–`TH-C14` |
   | `test/affected.tsProvider.test.ts:208` (and `:274, :381, :402, :450, :497, :650, :812, :854`) | `describe` ×9 | All 9 `describe` titles start with `Ticket 14 AC <N>:` (and `:854` includes `§5.10`) | Strip `Ticket 14 AC <N>:` prefixes and `§5.10`: `:208` `reverse import closure and explicit gates.test argv`; `:274` `paths alias, extends, exports conditions, workspaces, and .js to .ts resolution`; `:381` `type-only imports create edges`; `:402` `non-literal dynamic import forces full required-test selection`; `:450` `deleting or renaming a source file selects base-graph importers`; `:497` `gate-module change selects narrow unit tests and declared broad CLI-process tests within CPU budget`; `:650` `verified compiler-project references and full typecheck fallback`; `:812` `runtime skill and template Markdown changes reach declared tests`; `:854` `Deno runtime inputs, unsupported specifier fallback, process non-import dependencies, and supplemental compiler-entry safety` |
   | `test/affected.tsProvider.unit.test.ts:188` (and `:593, :1267, :1763`) | `test` (86 c10) | Four titles start with `kills exact ... mutants` | Replaced by clean split titles in `TU-C2`, `TU-C4`, `TU-C6`, `TU-C8` |
   | `test/affected.unit.test.ts:524` | `describe` (12) | `runtimeIdentity, provider safety, evaluateChangeModel, and mutationConsumer regressions` | `runtimeIdentity, provider safety, evaluateChangeModel, and mutationConsumer behavior` |
   | `test/changeAware.compilerProjects.test.ts:73` | `describe` (40) | `verified compiler-project typecheck scope (ticket 13 AC 8)` | `verified compiler-project typecheck scope` |
   | `test/changeAware.gateScopes.test.ts:181` | `describe` (0) | `change-aware gate scopes (ticket 13)` | `change-aware gate scopes` |
   | `test/changeAware.gateScopes.test.ts:182` (and `:206, :226, :266, :311, :335, :370, :383, :408, :426, :450, :476, :510, :550`) | `test` ×14 (0) | All 14 comment-free test titles start with `AC <N>:` / `AC 4/5:` | Strip the `AC <N>:` prefix from all 14 titles verbatim (each body already states subject, condition, and outcome) |
   | `test/changeAware.passReuse.test.ts:44` | `describe` (0) | `cached-pass reuse seam (ticket 13 AC 9)` | `cached-pass reuse seam` |
   | `test/changeAware.scopePlan.test.ts:63` | `describe` (0) | `per-gate scope plan (ticket 13)` | `per-gate scope plan` |
   | `test/changeAware.scopePlan.test.ts:64` (and `:106, :178, :197, :229`) | `test` ×5 (0) | All 5 comment-free test titles start with `AC 9:`, `AC 4:`, `AC 8:`, `AC 10:`, `AC 7:` | Strip the `AC <N>:` prefix from all 5 titles verbatim |

   *(Note: `test/changeAware.passReuse.test.ts:129` mentions `"Stryker budget"` as the product's G6 mutation-engine budget, not an origin marker — stays intact.)*

   #### Ticket 27 title rewrites
   | File & Line | Kind (cmts) | Current title | Target title |
   |---|---|---|---|
   | `test/affected.elixir.test.ts:217` | `describe` (15) | `Ticket 16: Elixir provider — umbrella graph, reverse dependents, conservative selection` | `Elixir provider: umbrella graph, reverse dependents, and conservative selection` |
   | `test/affected.elixir.unit.test.ts:880` (and `:1427, :1772, :2356`) | `test` (68 c10) | `kills remaining ... mutants`, `review findings: ...`, `kills elixirMix ... mutants`, `round-2 hardening (B1–B5, NB1–NB3): ...` | Replaced by clean split titles in `EU-C5`, `EU-C6`, `EU-C7`, `EU-C8` |
   | `test/affected.elixir.unit.test.ts:2311` | `test` (0) | `preserves B2 invariant: testless umbrella app without runnable tests forces full mode in evaluateChangeModel` | `evaluateChangeModel forces full mode when an affected umbrella app has no runnable tests` |
   | `test/affected.killers.test.ts:97` (and `:302, :689, :1174, :1670, :1867, :2013`) | `describe` ×7 | `affected/<mod> exact branch/edge/hashing/changed-line coverage` and `B1-B3 gate integration exact changed-line coverage` | `:97` `affected/forceFull classification, normalization, and record ordering`; `:302` `affected/gitDiff parsing, staged diffs, and branch diff resolution`; `:689` `affected/providers glob, projects, links, and provider resolution`; `:1174` `affected/model bootstrap parsing, ownership merge, safety ledger, and fallbacks`; `:1670` `affected/mutationConsumer path categories, reverse imports, and lane selection`; `:1867` `affected/runtimeIdentity input hashing, host versions, and model reuse`; `:2013` `gate integration with affected selection and typecheck/test execution` |
   | `test/affected.killers.test.ts:2122` (and `:2717, :2949`) | `test` (26 c10) | `B1: stageQuality ...`, `B2: runStageGate ...`, `B3: runG2TypecheckAndTests ...` | Replaced by clean split titles in `AK-C11`, `AK-C12`, `AK-C13` |
   | `test/affected.monorepo.test.ts:234` (and `:515, :583, :675`) | `describe` ×4 | `Ticket 15 AC 1–3 & AC 7: ...`, `Ticket 15 AC 4 & AC 5: ...`, `Ticket 15 AC 6: ...`, `Ticket 15 AC 7 & AC 8: ...` | `:234` `monorepo providers replay recorded tool graphs via fake PATH executables`; `:515` `monorepo providers force full mode on missing binaries and root config changes`; `:583` `monorepo provider passes files outside project roots to downstream TS provider`; `:675` `monorepo provider typecheck fallback and conservative closure across moon, nx, and turbo` |
   | `test/affected.monorepo.unit.test.ts:1507` (and `:2241, :3267, :3656`) | `describe` ×4 | `Stryker mutant killers for ...`, `Ticket 15 adversarial cross-review regressions (Findings 1–7 + polish)`, `Ticket 15 Round-2 cross-review surgical regressions (Findings 1–3 + polish)`, `Ticket 15 Round-3 adversarial cross-review regressions (B1–B4 + NB1–NB4)` | `:1507` `monorepoShared, moonProvider, nxProvider, and turboProvider boundary behavior`; `:2241` `monorepo typecheck fallback, runner guard, graph extraction, and process targets`; `:3267` `monorepo non-root claim fallthrough, verified pairing, and turbo fallback`; `:3656` `monorepo case-variant configs, glob guards, runner flags, and config formats` |
   | `test/affected.monorepo.unit.test.ts:2242` | `test` (1 restates) | `Finding 1: projects provider cannot override monorepo typecheckGraph unavailable when a reverse dependent lacks typecheck argv` | `evaluateChangeModel keeps full typecheck fallback when monorepo marks typecheck unavailable even if projects or a custom verifier claims the changed file` |
   | `test/affected.monorepo.unit.test.ts:2342` | `test` (0) | `Finding 2: isForbiddenMonorepoRunnerArgv blocks all 16 reproduced SUP-008 bypasses while permitting non-monorepo tools` | `isForbiddenMonorepoRunnerArgv blocks monorepo runner wrapper bypasses while permitting non-monorepo tools` |
   | `test/affected.monorepo.unit.test.ts:2382` | `test` (0) | `Finding 3: dependent target.files and nonImportInputs include transitive dependency project files and workspace configs` | `evaluateMonorepoGraph includes transitive dependency project files and workspace configs in dependent target files and nonImportInputs` |
   | `test/affected.monorepo.unit.test.ts:2751` | `test` (0) | `Finding 6: duplicate moon node indices/ids, unindexed moon data keys, and duplicate turbo package names fail closed` | `moon and turbo providers fail closed on duplicate node indices or ids, unindexed data keys, and duplicate package names` |
   | `test/affected.monorepo.unit.test.ts:3475` | `test` (0) | `Round-2 Finding 2: non-monorepo ts + projects (and python + projects) verified typecheck pairing is preserved` | `evaluateChangeModel preserves verified typecheck pairing for non-monorepo ts and python providers with projects` |
   | `test/affected.monorepo.unit.test.ts:3971` | `test` (0) | `B3: SUP-008 runner refusal blocks filter/workspace/unset/chdir flags, corepack, yarn workspace, env -S, and versioned/scoped CLI packages` | `isForbiddenMonorepoRunnerArgv blocks filter, workspace, unset, chdir, corepack, yarn workspace, env -S, and versioned or scoped CLI runner invocations` |
   | `test/affected.monorepo.unit.test.ts:2443` (and `:2594, :2798, :2922, :3268, :3561, :3657, :3860, :4061, :4146`) | `test` (46 c10) | Carry `Finding 4/5/7`, `Round 2 Stryker mutant killers`, `Round-2 Finding 1/3`, `B1/B2/B4`, `NB1/NB2/NB4` | Replaced by clean split titles in `MU-C14`–`MU-C23` |

   #### Tickets 32 & 33 title rewrites
   | File & Line | Ticket | Kind (cmts) | Current title | Target title |
   |---|---|---|---|---|
   | `test/codegraph.doctor.test.ts:294` | 32 | `describe` (—) | `Ticket 31 — warning-only superman doctor CodeGraph diagnostics` | `warning-only superman doctor CodeGraph diagnostics` |
   | `test/codegraph.doctor.test.ts:639` | 32 | `test` (0) | `Finding 1: doctor stays warning-only (exit 0) on EACCES spawn errors, directories at config/.gitignore, unreadable configs, and relative cwd` | `doctor stays warning-only (exit 0) on EACCES spawn errors, directories at config/.gitignore, unreadable configs, and relative cwd` |
   | `test/codegraph.doctor.test.ts:755` | 32 | `test` (0) | `Finding 2: refuses to spawn untrusted or misconfigured host executables and conflicting multi-host commands` | `doctor refuses to spawn untrusted or misconfigured host executables and conflicting multi-host commands` |
   | `test/codegraph.doctor.test.ts:821` | 32 | `test` (0) | `Finding 3 & nit: detects real Unix daemon.sock socket, ignores .codegraph/.gitignore for index count, scrubs CODEGRAPH_DAEMON_INTERNAL/FORCE_WATCH, and rejects dirty version suffixes` | `doctor detects real Unix daemon.sock socket, ignores .codegraph/.gitignore for index count, scrubs CODEGRAPH_DAEMON_INTERNAL/FORCE_WATCH, and rejects dirty version suffixes` |
   | `test/codegraph.doctor.test.ts:882` | 32 | `test` (0) | `Finding 6: doctor surfaces symlinked or malformed host MCP configs even when lock.tools.codegraph is absent` | `doctor surfaces symlinked or malformed host MCP configs even when lock.tools.codegraph is absent` |
   | `test/codegraph.doctor.test.ts:1460` | 32 | `test` (2 c10) | `B-1: doctor probes codegraph with clearEnv=true and strict allowlisted env while still warning on ambient conflicts` | Replaced by 2 split titles in `CGD-C6` |
   | `test/codegraph.init.test.ts:93` | 32 | `describe` (—) | `Ticket 31 — superman init CodeGraph wiring` | `superman init CodeGraph wiring` |
   | `test/codegraph.smoke.test.ts:152` | 32 | `describe` (—) | `Ticket 31 — fake-executable stdio session smoke and gate non-participation` | `fake-executable stdio session smoke and gate non-participation` |
   | `test/codegraph.smoke.test.ts:376` | 32 | `test` (2 c10) | `B-1 process seam: spawned codegraph subprocess runs with cleared environment under both Node and real Deno hosts` | Replaced by 2 split titles in `CGS-C3` |
   | `test/codegraph.test.ts:19` | 32 | `describe` (—) | `Ticket 31 — pinned CodeGraph launcher, license metadata, and host MCP dialects` | `pinned CodeGraph launcher, license metadata, and host MCP dialects` |
   | `test/codegraph.test.ts:525` | 32 | `test` (10 c10) | `hardens executable validation, probe env scrubbing, JSONC literals, OpenCode $schema, and Codex TOML edge cases` | Replaced by 10 split titles in `CG-C6` |
   | `test/codegraph.test.ts:1416` | 32 | `test` (1 c10) | `B-1: buildCodegraphProbeEnv enforces a strict OS/runtime allowlist and strips daemon overrides, secrets, and runtime-hijack env vars` | Replaced by 2 split titles in `CG-C8` |
   | `test/overlay-skills.test.ts:445` | 32 | `test` (1 c10) | `ship follows spec §6.1, preserves M7c handoff as not installed, respects App identity, and forbids bypasses and agent merge` | Replaced by 3 split titles in `OS-C1` |
   | `test/vault.test.ts:166` | 32 | `describe` (—) | `Ticket 27 — governed vault and wiki scaffold (starting slice)` | `governed vault and wiki scaffold` |
   | `test/vault.test.ts:413` | 32 | `describe` (—) | `Ticket 27 — vault policy schema and validator` | `vault policy schema and validator` |
   | `test/vault.test.ts:524` | 32 | `describe` (—) | `Ticket 27 — governed write model and escape enforcement` | `governed write model and escape enforcement` |
   | `test/vault.test.ts:908` | 32 | `describe` (—) | `Ticket 27 — AGENTS budget, privacy, and G12 n/a (not installed)` | `AGENTS budget, privacy, and G12 n/a (not installed)` |
   | `test/vault.test.ts:909` | 32 | `test` (0) | `generated AGENTS block is <=25 lines with precedence first and all adopted §5.8 directives` | `generated AGENTS block is <=25 lines with precedence first and all governed vault directives` |
   | `test/vault.test.ts:1075` | 32 | `describe` (—) | `Ticket 27 — security and spec hardening` | `governed vault file-mode, symlink, and alias enforcement` |
   | `test/vault.test.ts:1152` | 32 | `test` (3 c10) | `1. rejects non-.md files under wiki/** and candidates/** on ticket/* and chore/wiki-* while keeping spec/* .gitkeep valid` | Replaced by 3 split titles in `VL-C8` |
   | `test/vault.test.ts:1232` | 32 | `test` (2 c10) | `2. rejects executable (100755) governed vault/wiki files in G4 and pre-commit while allowing 100755 hooks` | Replaced by 3 split titles in `VL-C9` |
   | `test/vault.test.ts:1292` | 32 | `test` (2 c10) | `3. rejects .superman root symlink or non-directory replacement (and case/traversal aliases) everywhere` | Replaced by 3 split titles in `VL-C10` |
   | `test/vault.test.ts:1361` | 32 | `test` (2 c10) | `4. catches reserved wiki case aliases (wiki/INDEX.md, wiki/Log.md) even when replacing canonical files in one commit` | Replaced by 3 split titles in `VL-C11` |
   | `test/vault.test.ts:1428` | 32 | `test` (1 c10) | `5. normalizes leading slashes, backslashes, and NFC in governed identity checks and pre-commit collisions` | Replaced by 2 split titles in `VL-C12` |
   | `test/vault.test.ts:1494` | 32 | `test` (6 c10) | `6. findSymlinkSegment fails closed on non-ENOENT/ENOTDIR lstat errors in loadVaultPolicy and init` | Replaced by 6 split titles in `VL-C13` |
   | `test/doctor.elixir.test.ts:157` | 33 | `describe` (—) | `Ticket 16: doctor note for Elixir < 1.19` | `doctor note for Elixir < 1.19` |
   | `test/hook.precommit.test.ts:655` | 33 | `test` (0) | `the hook receipt records a plausible duration (a ceiling, not AC 21)` | `the hook receipt records a bounded non-negative duration below the sanity ceiling` |
   | `test/hook.precommit.test.ts:727` | 33 | `test` (0) | `a refusal hook receipt records a plausible duration (a ceiling, not AC 21)` | `a refusal hook receipt records a bounded non-negative duration below the sanity ceiling` |
   | `test/templates.test.ts:63` | 33 | `test` (0) | `the generated protected list and fields cover the full §5.3 inventory` | `the generated protected list and fields cover the full protected path inventory` |

   *(Note: `test/pr.open.test.ts:1253` (`spec/demo-03 ... ticket 03`) and `test/vault.test.ts:421` (`v0.3`) are domain fixture values, not origin citations.)*

5. **Keep all ADR-scoped paths and `WRK-007`–`WRK-010` pinned test titles intact:**
   - **Eleven new `WRK-021`–`WRK-030` and `WRK-032` scoped paths (must stay intact for `SUP-011`):** `test/audit.test.ts` (`WRK-021`), `test/merge-ready.test.ts` (`WRK-022`), `test/changeAware.compilerProjects.test.ts` (`WRK-023`), `test/affected.tsProvider.test.ts` (`WRK-024`), `test/affected.monorepo.test.ts` (`WRK-025`), `test/support/execHost.ts` (`WRK-026`), `test/runtime.test.ts` (`WRK-027`), `test/main.test.ts` (`WRK-028`), `test/init.complete.test.ts` (`WRK-029`), `test/skills-policy.test.ts` (`WRK-030`), `test/skills.test.ts` (`WRK-032`).
   - **Exact test titles pinned by existing `WRK-*` ADRs (keep verbatim):**
     - `WRK-008` (`test/main.test.ts`): `:46` `"the Deno entry writes the reviewed version through its host and exits 0"`, `:50` `"the Deno entry writes a refused argument's usage to stderr and exits 2"`, `:59` `"the Deno entry passes its cwd into doctor"`.
     - `WRK-009` (`test/hook.precommit.test.ts`, also cited by `WRK-001`): `:877` (on `892cbf2b`; updated to `"the adapter accepts real Lefthook 2.3.3 dump output that omits stage_fixed: false"` on `7dee0354`, referenced by description in `WRK-009:19`), `:898` `"the adapter accepts an explicit stage_fixed: false effective dump"`, `:920` `"the effective Lefthook config rejects %s"`.
     - `WRK-010` (`test/merge-ready.test.ts`): `:1445`, `:1482`, `:1733`, `:1863`, `:1972`, `:1991`, `:2149` (all 7 clean single-behavior titles).
     - `WRK-007`: `test/affected.tsProvider.unit.test.ts:2908` (`"a self-referencing tsconfig is reported as a cycle instead of dereferencing forever"`, 0 comments) stays verbatim intact; `WRK-007:21` and `:22` cite pre-split titles in `test/changeAware.compilerProjects.test.ts:394` (`CP-C2`) and `test/affected.monorepo.unit.test.ts:305` (`MU-C3`) as non-mechanical prose notes.

6. **Sibling fixture manifest `test/fixtures/MANIFEST.json` (Ticket `27`, C49):**
   Ticket `27` writes `test/fixtures/MANIFEST.json` beside `test/fixtures/elixirXref.ts` (following `test/fixtures/cargo-mutants-27.1.0/MANIFEST.json`), preserving 100% of all seven capture-metadata prose comments while keeping every exported constant and value in `test/fixtures/elixirXref.ts` unchanged for its three importers:

   ```json
   {
     "elixir_version": "1.20.5",
     "erlang_otp_version": "Erlang/OTP 29 [erts-17.1.2]",
     "source_file": "elixirXref.ts",
     "command": ["mix", "xref", "graph", "--format", "json", "--output", "-"],
     "minimum_elixir_version": "1.19.0",
     "capture_environment": {
       "fixture_kind": "local Mix umbrella fixture",
       "compile_duration_ms": 822,
       "xref_duration_ms": 447
     },
     "schema": {
       "verified_via": ["mix", "help", "xref"],
       "top_level": "JSON object mapping source .ex file path to object mapping sink .ex file path to edge label (\"compile\" | \"export\" | \"runtime\")",
       "umbrella_root_paths": "When invoked at an umbrella root, Mix emits unprefixed app-relative paths (lib/...).",
       "uncompiled_banners": "Uncompiled runs may precede the JSON line with \"==> <app>\", \"Compiling ...\", and \"Generated ...\" banners."
     },
     "lx_adoption_milestone": {
       "live_recording_status": "pending",
       "note": "Live lx adoption milestone recording remains pending the lx adoption milestone."
     },
     "fixtures": {
       "RECORDED_UMBRELLA_XREF_JSON": {
         "files": ["elixirXref.ts"],
         "command": ["mix", "xref", "graph", "--format", "json", "--output", "-"],
         "elixir_version": "1.20.5",
         "description": "Exact stdout recorded from Elixir 1.20.5 on the three-app umbrella fixture (core, web, billing)."
       },
       "RECORDED_UNCOMPILED_UMBRELLA_XREF_STDOUT": {
         "files": ["elixirXref.ts"],
         "command": ["mix", "xref", "graph", "--format", "json", "--output", "-"],
         "elixir_version": "1.20.5",
         "description": "Uncompiled mix xref graph --format json --output - output with Mix compile banners preceding the recorded JSON."
       },
       "RECORDED_TWO_APP_XREF_JSON": {
         "files": ["elixirXref.ts"],
         "command": ["mix", "xref", "graph", "--format", "json", "--output", "-"],
         "description": "Recorded two-app umbrella graph (core <- web) with lib/core/calc.ex -> lib/web/handler.ex."
       },
       "RECORDED_TWO_APP_XREF_EDGE_REMOVED_JSON": {
         "files": ["elixirXref.ts"],
         "description": "Miss-fixture graph removing the lib/web/handler.ex -> lib/core/calc.ex edge from the two-app graph."
       },
       "RECORDED_SINGLE_APP_XREF_JSON": {
         "files": ["elixirXref.ts"],
         "command": ["mix", "xref", "graph", "--format", "json", "--output", "-"],
         "description": "Recorded single-app (non-umbrella) mix xref graph --format json --output - output."
       },
       "UMBRELLA_FIXTURE_FILES": {
         "files": ["elixirXref.ts"],
         "description": "Umbrella fixture files (core <- web, plus independent billing and process-mediated tests)."
       }
     }
   }
   ```

7. **Split multi-scenario monoliths without dropping assertions or regressing runtime.** Follow the per-case split tables below so every single one of the `6,540` static (`6,538` AST) `expect(` assertions stays intact and unloosened. Where several split cases share an expensive read-only fixture, cache the read-only fixture in `beforeAll` (cleaning its temp dirs in `afterAll`) and clone before mutating so split cases remain isolated without multiplying runtime under Vitest and Stryker.
8. **Baselines, `test/support/*` stability, and mutation dispositions.** Each ticket PR removes its own entries from `.superman/comment-baselines.json` directly under C31 (including the four C48-renamed old paths, leaving the renamed paths and `test/fixtures/MANIFEST.json` unlisted at 0 prose comments). Ticket `33` keeps all exported APIs of all five `test/support/` helpers intact and preserves `test/support/execHost.ts`'s G9 base-replay independence (no import of `src/toolEnv.ts`, `WRK-026`, C49). Zero mutation dispositions reference `test/` (story 46).

## Rows

Individual rows list exact `892cbf2b` line numbers, token count (`#`), first words, class, destination, and ticket action. Pure C10 scenario-label rows group all scenario-label comment lines inside one existing `test(...)` case, naming the case start line, comment lines, token count, existing title, exact `expect(` count, and target single-behavior split titles (each stating subject, condition, and outcome).

### Ticket 25 — Merge-ready and audit (6 files; 224 prose comments; 1,010 expects)

#### `test/audit.test.ts` (41 prose comments; 167 expects)

Keep file path intact (`WRK-021`). Keep `vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })` at `:1085` intact (C40). *Comment-free cases left intact:* all 52 other `test`/`test.each` cases (zero origin citations).

##### Individual rows (33 tokens)

| Row | Line | # | First words | Class | Destination | Ticket 25 action |
|---|---:|---:|---|---|---|---|
| `AU-W1` | 148 | 1 | "Real GitHub `/activity` strictly uses cursor pagination (`after=cursorN`) and ignores `?page=`." | workaround | `.archgate/adrs/WRK-021-audit-github-api-and-gh-cli.md` | Delete prose comment; keep file path |
| `AU-W2` | 169 | 1 | "GitHub's closed-PR list endpoint omits `merged_by`; only GET /pulls/{number} includes it." | workaround | `.archgate/adrs/WRK-021-audit-github-api-and-gh-cli.md` (C41 `17-AU16`) | Delete prose comment; keep file path |
| `AU-W3` | 224 (224–226) | 3 | "`gh api` answers from the forge state, wrapping pages for `--slurp` or HTTP headers for `--include`…" | workaround | `.archgate/adrs/WRK-021-audit-github-api-and-gh-cli.md` | Delete prose comments; keep file path |
| `AU-R1` | 24 (24–26) | 3 | "One forge state, shaped like the REST answers for r3dlex/superman's merged PRs…" | restates | Restates `type Forge` fields at `:27–67` | Delete prose comments |
| `AU-R2` | 31, 33, 35, 39, 41, 43, 45, 47, 49, 51, 53, 55, 58, 60, 65 | 15 | JSDoc field comments on `type Forge` (`receipts` through `spawn`; `:41` diff-bearing `/commits/` behavior also recorded in `WRK-021`; `:60` fake-timer site noted under C40) | restates | Field names, types, and `route`/`answer`/`fakeHost` usage carry each meaning | Delete all 15 JSDoc comments |
| `AU-R3` | 97 (97–98) | 2 | "PR #40: approved on its head 1…, tested as the merge c…, squash-merged…" | restates | Restates `cleanForge()` object literal at `:99–131` | Delete prose comments |
| `AU-R4` | 463, 521, 571, 762, 1119, 1185, 1310 | 7 | Section banners (`The window:`, `Failures of the forge...`, `Which run maps a squash:`, `HIGH-1:`, `HIGH-4:`, `MEDIUM-6:`, `MEDIUM-7:`) | restates | Enclosing test titles carry each topic; finding IDs deleted (C6) | Delete all 7 banner comments |
| `AU-R5` | 700 | 1 | "When run/receipt/approval are absent, optional fields are omitted rather than set to undefined." | restates | Stray comment at end of `:673` restating next test title `:703` | Delete prose comment; rewrite `:673` title to `runAudit emits structured per-PR incident inputs for a verified merge` (2 expects) |

##### Per-case C10 split rows (8 tokens)

| Row | Case line | Comment lines | # | Existing title (expects) | Target split cases (subject, condition, outcome) |
|---|---:|---|---:|---|---|
| `AU-C1` | 703 | 724 | 1 | "audit omits absent optional fields from incident inputs" (6) | 1. `runAudit omits run, receipt, and approval fields from incident inputs when runs and reviews are absent` (2)<br>2. `runAudit omits runAttempt and testedMergeSha from incident inputs when run_attempt and summary receipt lack them` (2)<br>3. `runAudit omits baseSha from incident inputs when the carried receipt baseSha is not a string` (2) |
| `AU-C2` | 846 | 861 | 1 | "exact 100 items with no Link rel=next terminates cleanly after 1 request" (3) | Single case, title rewritten: `runAudit stops after one request on a 100-item page without Link rel=next even when Link rel=prev is present` (3) |
| `AU-C3` | 874 | 890 | 1 | "a duplicate or looping Link rel=next URL fails closed instead of looping forever" (7) | 1. `runAudit fails closed with exit 2 when Link rel=next loops back to a previously fetched URL` (3)<br>2. `runAudit reads all 100 unique paginated activity pages and flags a direct push on page 100` (2)<br>3. `runAudit fails closed with exit 2 when paginated activity exceeds the 100-page cap` (2) |
| `AU-C4` | 1021 | 1046, 1054 | 2 | "HTTP 100 Continue, multi-space status, LF headers, HTTP-like body text, relative Link, and empty pages work cleanly" (6) | 1. `runAudit parses HTTP 100 Continue, LF headers, and relative Link rel=next URLs across activity pages` (3)<br>2. `runAudit parses multi-space HTTP status lines and JSON bodies containing HTTP status text` (1)<br>3. `runAudit stops pagination immediately on an empty JSON array even when Link rel=next is present` (2) |
| `AU-C5` | 1215 | 1220 | 1 | "an approver whose latest pre-merge review requests changes flags the merge even beside another approver's later approval" (4) | 1. `runAudit passes when a second configured approver has submitted no review on the PR` (1)<br>2. `runAudit flags a merge when an approver's latest pre-merge review requests changes despite another approver's approval` (2)<br>3. `runAudit passes when an approver who requested changes later submits a pre-merge approval` (1) |
| `AU-C6` | 1286 | 1287, 1298 | 2 | "earliest valid run created_at decides the §9.3 rapid-approval heuristic regardless of run order or invalid timestamps" (4) | 1. `runAudit uses the earliest run created_at for the rapid-approval heuristic even when a later re-run is listed first` (2)<br>2. `runAudit ignores non-string and unparseable run created_at entries so a valid rapid run triggers the heuristic` (2) |

---

#### `test/merge-ready.forgeGitHost.test.ts` (3 prose comments; 26 expects)

*Describe title rewrite:* `:62` drops `(Polish 2)` → `createForgeGitHost tree caching, diff, and error handling`. *All 5 test cases (`:63`, `:109`, `:122`, `:141`, `:168`, 26 expects total) have 0 prose comments and stay intact.*

##### Individual rows (3 tokens)

| Row | Line | # | First words | Class | Destination | Ticket 25 action |
|---|---:|---:|---|---|---|---|
| `FG-R1` | 1 (1–3) | 3 | "Direct unit tests for Polish 2 defensive ForgeGitHost behaviors in `src/mergeReady/pathPolicy.ts`…" | restates | Restates the 5 test titles; `Polish 2` origin marker deleted (C6) | Delete prose comments; rewrite `:62` describe title |

---

#### `test/merge-ready.identities.test.ts` (73 prose comments; 288 expects)

*Describe & comment-free title rewrites:* `:519` drops `§5.5/§8`; `:599` drops `GC05`; `:794` drops `§5.10`. *Comment-free cases left intact:* `:520` (4), `:533` (11), `:599` (12, title cleaned), `:795` (12), `:846` (8).

##### Individual rows (8 tokens)

| Row | Line | # | First words | Class | Destination | Ticket 25 action |
|---|---:|---:|---|---|---|---|
| `MI-R1` | 1 (1–3) | 3 | "Ticket 38 AC3, AC4 & Ticket 07 carried requirement: §5.5/§8 execution identities…" | restates | Restates file's two `describe` blocks; origin/spec citations deleted (C6) | Delete prose comments |
| `MI-R2` | 1655 | 1 | "Profile top-level & entry validation" | restates | Verbatim restatement of test title at `:1654` (5 expects in 2 labeled loops) | Delete prose comment (keep or convert loops to `test.each`) |
| `MI-R3` | 2511 | 1 | "Slow-lane g6-slow validation: G6 not pass, headSha/baseSha/testedMergeSha mismatches individually" | restates | Restates test title at `:2510` (2 expects in labeled loop) | Delete prose comment |
| `MI-R4` | 2692 | 1 | "Behavior replay, refactor replay, and quality ratchet/criticalSurvivors pass & fail boundaries" | restates | Verbatim restatement of test title at `:2691` (4 expects) | Delete prose comment |
| `MI-R5` | 2854 | 1 | "Missing denort, missing superman approval, or invalid/missing compiled hashes reject compiled form" | restates | Verbatim restatement of test title at `:2853` (2 expects in labeled loop) | Delete prose comment |
| `MI-R6` | 2947 | 1 | "All masquerade/claim/nodeHost synonym flags + file://execPath + missing digests" | restates | Restates test title at `:2946` (2 expects in labeled loop); expand title to `rejects runtime masquerade, grant-claim, and nodeHost shim synonyms, file:// execPath, and missing digests` | Delete prose comment; expand `:2946` title |

##### Per-case C10 split rows (65 tokens)

| Row | Case line | Comment lines | # | Existing title (expects) | Target split cases (subject, condition, outcome) |
|---|---:|---|---:|---|---|
| `MI-C1` | 566 | 581, 590 | 2 | "rejects hosted substitutions, forged env-only identities, and labels-only proof without forge runner identity" (9) | 1. `merge-ready rejects hosted runner substitutions and forged env-only runner identities` (4)<br>2. `merge-ready rejects a receipt whose runner_id disagrees with forge runner evidence even when labels match` (3)<br>3. `merge-ready rejects jobs with matching labels when forge runner metadata is absent` (2) |
| `MI-C2` | 664 | 694, 768 | 2 | "enforces complete quality accounting: G1-G11 completeness, GC01 unarmed, GC02 G11 delegation, g6-slow resolution, coverage floor" (12) | 1. `merge-ready enforces G1–G11 completeness, declared unarmed rules, and cross-leg G11 delegation` (6)<br>2. `merge-ready fails deferred G6 without g6-slow and passes when g6-slow resolves G6` (4)<br>3. `merge-ready fails when any of the four coverage metrics drops below the floor` (2) |
| `MI-C3` | 880 | 928, 932, 947, 976, 986, 1005, 1052, 1070 | 8 | "validates compiled runtime form only with accepted toolAssets.superman + denort provenance, compares executableSha256 against compiled binary, and makes v8/typescript optional on compiled binaries" (20) | 1. `merge-ready rejects unapproved compiled form without emitting spurious deno digest or v8/typescript errors` (4)<br>2. `merge-ready rejects legacy toolAssets.deno compiled entries lacking superman and denort provenance` (2)<br>3. `merge-ready admits an approved compiled binary matching superman artifactSha256 without v8 or typescript fields` (2)<br>4. `merge-ready rejects a compiled receipt claiming the deno CLI digest instead of the compiled binary digest` (2)<br>5. `merge-ready rejects a source receipt claiming the compiled superman binary digest` (4)<br>6. `merge-ready rejects compiled provenance field mismatches across compilerVersion, denortSha256, buildRecipeSha256, measuredSourceSha, and nativeConformance` (2)<br>7. `merge-ready admits compiled form when superman and denort approval and status are inherited at platform level` (2)<br>8. `merge-ready rejects unaccepted or malformed superman and denort policy entries in tool-assets.json` (2) |
| `MI-C4` | 1099 | 1100, 1260, 1277 | 3 | "covers profile parsing, forge runner/env/tool mismatches, quality accounting, coverage, replay, and runtime edge cases" (29) | 1. `merge-ready rejects missing or schema-invalid bootstrap, tool-assets, and execution-profiles policy files` (16)<br>2. `merge-ready rejects forge jobs with missing labels, mismatched label count, missing or mismatched runner_group, or mismatched runner id` (4)<br>3. `merge-ready rejects receipt executionIdentity mismatches across runId, workflow, platform, routing, trustProfile, envKind, imageDigest, inventory, and tools` (9) |
| `MI-C5` | 1312 | 1313, 1357, 1419 | 3 | "covers quality accounting, coverage, and replay edge cases" (25) | 1. `merge-ready rejects invalid bootstrap declarations, ruleDeclarations, delegations, undeclared G11 n/a, and deferred non-G6 gates` (7)<br>2. `merge-ready rejects partial feedback, duplicate G12, invalid unarmed rules, and invalid replay, quality, or coverage fields` (15)<br>3. `merge-ready rejects non-object receipt coverage and invalid coverage.json policy` (3) |
| `MI-C6` | 1446 | 1447, 1607 | 2 | "covers runtime identity remaining edge cases" (8) | 1. `merge-ready rejects missing deno digests, invalid URI forms, forbidden permission flags, and malformed runtimeIdentity fields` (6)<br>2. `merge-ready reports missing runtimeIdentity even when executionIdentity references an unknown profile` (2) |
| `MI-C7` | 1619 | 1620, 1632 | 2 | "validates execution-profiles schema, sha256/positive-int/platform boundaries, and malformed policy files" (12) | 1. `merge-ready reports invalid status when any protected policy JSON file is malformed` (2)<br>2. `merge-ready reports explicit missing errors for absent tool-assets.json and bootstrap.json and surfaces tool-assets schema errors` (10) |
| `MI-C8` | 1922 | 1923, 1933, 1936, 1945, 1952 | 5 | "validates forge runner matching, receipt bindings, environments, tools, and routing options" (6) | 1. `merge-ready accepts a non-hosted runner label containing ubuntu- mid-string, falls back to run.run_attempt, and allows omitted optional leg` (2)<br>2. `merge-ready rejects a runner label set with the same length but a differing label` (2)<br>3. `merge-ready rejects forge jobs missing runner_id or runner_name or mismatching runner_group_id, runner_group_name, runner id, or runner name individually` (2) |
| `MI-C9` | 2006 | 2007, 2186, 2212 | 3 | "validates receipt executionIdentity binding, environment, access, and tool mismatches" (6) | 1. `merge-ready rejects individual receipt executionIdentity mismatches across runner, binding, environment, access, historical, aggregator, and routing fields` (2)<br>2. `merge-ready rejects existing-image profiles on digest mismatch alone and on provenance mismatch alone` (2)<br>3. `merge-ready requires accepted trivy asset on G11-local linux-x64 and skips darwin-arm64 trivy when macos-arm64 delegates G11` (2) |
| `MI-C10` | 2220 | 2221, 2237, 2251, 2260, 2315, 2320, 2334, 2423, 2445, 2476 | 10 | "validates quality accounting, declarations, G11 cross-leg proof, g6-slow, coverage boundaries, and replays" (24) | 1. `merge-ready allows G6 and G9 n/a under dynamic declarations for a knowledge ticket PR` (2)<br>2. `merge-ready allows a matching unarmed rule when declared in bootstrap ruleDeclarations` (2)<br>3. `merge-ready accepts an optional single G12 entry when omitted from expectedGates` (2)<br>4. `merge-ready rejects invalid bootstrap declaration and delegation shapes` (2)<br>5. `merge-ready rejects macOS G11 n/a as undeclared when bootstrap delegations is empty` (2)<br>6. `merge-ready rejects delegated G11 when the target linux-x64 leg does not pass G11` (2)<br>7. `merge-ready rejects invalid feedback, satisfiesFullBar, result entries, unarmed entries, and missing gates` (4)<br>8. `merge-ready allows dynamic G8 and G9 n/a declarations for spec and chore/wiki PRs` (2)<br>9. `merge-ready passes when bootstrap omits optional declarations, ruleDeclarations, and delegations and both legs pass G11` (4)<br>10. `merge-ready accepts declared n/a and unarmed gates, expected G12 in stages.ci.gates, and filters null result entries` (2) |
| `MI-C11` | 2599 | 2600, 2637 | 2 | "validates coverage inventory policy and 4-metric boundary totals" (8) | 1. `merge-ready rejects invalid coverage.json policy and enforces exact 4-metric coverage floor boundaries` (4)<br>2. `merge-ready fails closed when coverage inventory omits reportedFiles or expectedFiles` (4) |
| `MI-C12` | 2800 | 2801, 2838 | 2 | "validates runtimeIdentity policy parsing, source URI edge cases, compiled hashes, and all masquerade flags" (9) | 1. `merge-ready rejects missing deno policy block, empty deno config, missing tools, and invalid digest or binary entries` (7)<br>2. `merge-ready fails closed when any malformed deno.digests entry sits alongside valid entries` (2) |
| `MI-C13` | 3043 | 3044, 3080, 3101, 3116, 3132, 3175, 3327, 3360, 3401, 3425, 3484, 3499, 3511, 3520, 3532, 3554, 3555, 3556, 3587, 3596, 3631 | 21 | "enforces Round-2 adversarial fixes: deferred ci / in-budget g6-slow, coverage inventories, runnerEnvironment/tools/profile routing, runtime schemes/flags/standalone/grantClaims/Polish-4, and G9 required replay" (58) | 1. `merge-ready passes when deferred ci with satisfiesFullBar false pairs with a passing g6-slow receipt` (2)<br>2. `merge-ready passes when in-budget ci passes G6 and g6-slow records reasoned n/a` (2)<br>3. `merge-ready fails when g6-slow reports a failed quality ratchet or critical survivors` (3)<br>4. `merge-ready fails when satisfiesFullBar is false or omitted without a valid G6 deferral` (2)<br>5. `merge-ready enforces exact 1:1 declared coverage inventories and forbids duplicate, unexpected, cross-inventory, and 0/0 non-empty entries` (4)<br>6. `merge-ready validates runnerEnvironment and rejects hosted runner names` (6)<br>7. `merge-ready rejects missing receipt tools, missing pinned tools on local or delegated legs, and invalid bootstrap tool pins` (5)<br>8. `merge-ready fails when an unavailable g6-slow profile shares platform, runnerGroup, and runsOn with an available profile` (3)<br>9. `merge-ready rejects omitted launchFlags, non-file runtime URI schemes, omitted standalone, and non-array grantClaims` (2)<br>10. `merge-ready fails both execution identities and runtime identities when an unknown profile reports host node` (4)<br>11. `merge-ready keeps runtime identity validation passing without crashing when an unknown profile carries a valid Deno runtime` (2)<br>12. `merge-ready requires behaviorReplay for behavior tickets with passing G9, omits spurious replay errors when G9 fails, and requires refactorReplay for refactor tickets` (8)<br>13. `merge-ready accepts darwin-arm64 leg on macos-arm64 profile, rejects mismatched legs, reconciles runtime version/denoVersion, and rejects non-string SHA values` (15) |

---

#### `test/merge-ready.mutationAudit.test.ts` (45 prose comments; 113 expects)

*Describe title rewrite:* `:564` drops `§5.4` and `(Gate 1 M07)` → `merge-ready broad mutation-audit consequences`. *Comment-free cases left intact:* `:565` (6), `:585` (7).

##### Individual rows (7 tokens)

| Row | Line | # | First words | Class | Destination | Ticket 25 action |
|---|---:|---:|---|---|---|---|
| `MA-R1` | 1 (1–7) | 7 | "Ticket 38 AC2 (Gate 1 M07 merge consequences): §5.4 mutation-audit consequences in `merge-ready`…" | restates | Restates file's tests; `Ticket 38 AC2`, `Gate 1 M07`, `§5.4`, `Ticket 23` citations deleted (C6) | Delete prose comments; rewrite `:564` describe title |

##### Per-case C10 split rows (38 tokens)

| Row | Case line | Comment lines | # | Existing title (expects) | Target split cases (subject, condition, outcome) |
|---|---:|---|---:|---|---|
| `MA-C1` | 645 | 672, 681, 690, 699, 711 | 5 | "unresolved critical findings block affected source work and all source work when attribution is unbounded; recovery needs BOTH fresh audit and resolved criticals" (10) | 1. `merge-ready blocks an affected source PR when an unresolved critical finding maps to its contract even with a fresh audit` (2)<br>2. `merge-ready allows a bounded unaffected source PR when an unresolved critical finding maps only to another contract` (2)<br>3. `merge-ready blocks an unmapped source file under unbounded attribution when an unresolved critical exists` (2)<br>4. `merge-ready keeps blocking recovery when critical findings are resolved but the last accepted audit is older than 14 days` (2)<br>5. `merge-ready recovers and passes when both a fresh accepted broad audit and resolved critical findings are present` (2) |
| `MA-C2` | 725 | 729, 753, 777, 794, 811, 825 | 6 | "enforces approver ownership, 2-working-day triage, canonical delegation proof, and rejects optimization-safety ledger substitution" (12) | 1. `merge-ready blocks an open broad-audit finding that is unowned or owned by a non-approver` (2)<br>2. `merge-ready blocks an open broad-audit finding past its two-working-day triage deadline` (2)<br>3. `merge-ready blocks and refuses to reset the 14-day clock when an accepted audit lacks canonical delegation` (2)<br>4. `merge-ready blocks when canonical delegation records a failed native bridge` (2)<br>5. `merge-ready rejects an optimization-safety ledger attempting to substitute for broad-audit state` (2)<br>6. `merge-ready ignores a separate unrelated optimization-safety-ledger.json file during a clean broad-audit pass` (2) |
| `MA-C3` | 842 | 843, 859, 883 | 3 | "handles chore/wiki docs exemption, root docs, explicit canonical profiles, and malformed broad-audit state fields" (17) | 1. `merge-ready exempts a chore/wiki docs PR during an active 14-day mutation-audit stop` (2)<br>2. `merge-ready validates explicit approvedCanonicalProfiles against execution-profiles.json and platformClassificationChanged` (2)<br>3. `merge-ready rejects invalid broad-audit-state.json version, kind, activatedAt, bootstrap mismatch, contractMap, attempts, findings, and delegation fields` (13) |
| `MA-C4` | 941 | 949, 959, 969, 978, 1006, 1015, 1025, 1055 | 8 | "enforces docs-only boundaries, contract-map filtering, and receipt pass/fail reporting" (16) | 1. `merge-ready exempts a spec PR touching only Markdown spec docs during a 14-day stop` (2)<br>2. `merge-ready blocks a chore/skills PR touching a skill Markdown file during a 14-day stop` (2)<br>3. `merge-ready blocks a ticket PR mixing docs and source files during a 14-day stop` (2)<br>4. `merge-ready blocks a PR with empty changedFiles as unbounded when a contract-scoped critical exists` (2)<br>5. `merge-ready blocks a ticket PR with zero changed files during a 14-day stop` (2)<br>6. `merge-ready does not treat a branch ending in chore/wiki- as a chore/wiki docs exemption` (2)<br>7. `merge-ready passes a ticket PR touching docs plus an unaffected bounded source file and records explicit mutation-audit pass and fail results in receipts` (4) |
| `MA-C5` | 1068 | 1069, 1078, 1087, 1104, 1113, 1133, 1141, 1151, 1178, 1186, 1226 | 11 | "validates bootstrap activation flags, ticket-23 markers, invalid JSON, profiles, and delegation refresh" (28) | 1. `merge-ready requires broad-audit-state.json when bootstrap sets activatedAt alone without activated true` (2)<br>2. `merge-ready requires broad-audit-state.json when bootstrap sets activated true alone without activatedAt` (2)<br>3. `merge-ready applies bootstrap expectedQualityInputsHash fallback when bootstrap and state activatedAt match` (3)<br>4. `merge-ready handles absent bootstrap.json without crashing during mutation-audit evaluation` (2)<br>5. `merge-ready ignores malformed delegatedLegs entries missing boundaryControls without throwing` (2)<br>6. `merge-ready reports invalid status when broad-audit-state.json is malformed JSON` (2)<br>7. `merge-ready rejects broad-audit state carrying optimization-safety ledgerKind or contract markers` (2)<br>8. `merge-ready rejects broad-audit state with invalid version alone or invalid kind alone` (4)<br>9. `merge-ready rejects numeric activatedAt values rather than coercing them through Date.parse` (2)<br>10. `merge-ready rejects non-linux-x64 canonical broad-mutation profiles and handles missing or null profiles` (5)<br>11. `merge-ready blocks when platformClassificationChanged is true without delegationProofRefreshed` (2) |
| `MA-C6` | 1248 | 1279 | 1 | "validates individual attempt, finding, and contractMap field errors and unconfirmed criticals" (8) | 1. `merge-ready rejects invalid attempt, finding, and contractMap field entries individually` (2)<br>2. `merge-ready does not block source PRs on an unconfirmed critical finding` (6) |
| `MA-C7` | 1325 | 1331, 1349, 1367, 1385 | 4 | "rejects stale expectedQualityInputsHash overriding bootstrap.json and refuses local cwd fallback on forge 404" (9) | 1. `merge-ready rejects stale broad-audit-state expectedQualityInputsHash when bootstrap.json updated expectedQualityInputsHash` (2)<br>2. `merge-ready enforces bootstrap expectedQualityInputsHash when broad-audit-state omits it and blocks stale attempts after 14 days` (3)<br>3. `merge-ready passes when bootstrap and broad-audit-state expectedQualityInputsHash match the accepted attempt` (2)<br>4. `merge-ready never falls back to a local cwd broad-audit-state.json when the forge returns HTTP 404` (2) |

---

#### `test/merge-ready.pathPolicy.test.ts` (30 prose comments; 162 expects)

*Comment-free cases left intact:* `:655` (8), `:686` (9), `:727` (2), `:759` (14), `:833` (21), `:1159` (2), `:1170` (8). `describe` at `:654` is clean.

##### Individual rows (2 tokens)

| Row | Line | # | First words | Class | Destination | Ticket 25 action |
|---|---:|---:|---|---|---|---|
| `PP-R1` | 1 (1–2) | 2 | "Ticket 38 AC1: Condition 5 recomputed from the forge's file list (spec §9.2), never trusting CI's G4 pass." | restates | Restates `describe` at `:654` and test `:655`; `Ticket 38 AC1` and `spec §9.2` deleted (C6) | Delete prose comments |

##### Per-case C10 split rows (28 tokens)

| Row | Case line | Comment lines | # | Existing title (expects) | Target split cases (subject, condition, outcome) |
|---|---:|---|---:|---|---|
| `PP-C1` | 896 | 898, 919, 936, 967, 986, 1012, 1026, 1100, 1128, 1146 | 10 | "handles brought tickets, merge-base compare errors/truncation, diff edge cases, and baseSha policy loading" (39) | 1. `merge-ready passes a valid brought ticket verified against a separate merge-base tree` (2)<br>2. `merge-ready fails condition 5 when a brought ticket's merge-base tree is truncated` (2)<br>3. `merge-ready exits 2 on merge-base tree failure, compare failure, or malformed compare payload` (5)<br>4. `merge-ready exits 2 on contents read failures and non-base64 contents payloads` (2)<br>5. `merge-ready fails Status-only ticket checks on identical content and newline-only diffs` (3)<br>6. `merge-ready passes Status-only edits on empty-line diffs and files without a trailing newline` (1)<br>7. `merge-ready loads forge-hosted policy JSON and fails closed on invalid base64, non-file, malformed JSON, and array payloads` (12)<br>8. `merge-ready never falls back to local cwd policy on forge HTTP 404 and exits 2 on HTTP 403 or garbled 200` (6)<br>9. `merge-ready succeeds on HTTP 200 with HTTP 404 warning stderr and exits 2 on spawn errors` (4)<br>10. `merge-ready fails strict base64 validation on non-multiple-of-4 encoded policy content` (2) |
| `PP-C2` | 1228 | 1247, 1256, 1266, 1281, 1301, 1318 | 6 | "validates forge tree schema, submodules, truncation per side, and tree/blob caching" (24) | 1. `merge-ready fails closed on malformed forge tree schema responses` (2)<br>2. `merge-ready parses submodule commit mode 160000 cleanly outside ticket paths` (1)<br>3. `merge-ready rejects a submodule commit entry on a ticket path under G8 mode 100644 validation` (2)<br>4. `merge-ready returns early on baseTreeTruncated alone and on headTreeTruncated alone without invoking G8 or G4` (8)<br>5. `merge-ready caches a brought ticket's merge-base tree so it is fetched once` (3)<br>6. `merge-ready skips ticket traceability on a passing spec PR and falls back safely when config.branches is omitted` (4)<br>7. `merge-ready memoizes base tree, head tree, and ticket blob fetches to one read per revision` (4) |
| `PP-C3` | 1345 | 1346, 1363, 1381, 1406, 1434, 1444, 1463, 1515, 1564, 1579, 1596, 1614 | 12 | "covers diff edge cases, tracker filtering, missing blobs, traceability errors, and compare failures" (35) | 1. `merge-ready rejects a ticket PR modifying another ticket through G8 tracker filtering` (2)<br>2. `merge-ready prefixes invalid ticket Kind traceability errors with condition 5` (2)<br>3. `merge-ready exits 2 when a tree-verified blob returns forge HTTP 404 or HTTP 403` (6)<br>4. `merge-ready emits a receipted exit-1 condition 5 finding when a symlink replaces superman.config.json` (5)<br>5. `merge-ready rejects a mode 100644 regular file returning a GitHub symlink payload` (2)<br>6. `merge-ready forwards custom config.tracker.root to ticket traceability validation` (2)<br>7. `merge-ready computes unified diffs cleanly for trailing insertions, leading deletions, and Status-only edits without trailing newlines` (3)<br>8. `merge-ready computes unified diffs cleanly for middle Status insertions, trailing insertions, and deletions` (6)<br>9. `merge-ready computes a pure addition diff when an empty ticket file receives a Status-only line` (2)<br>10. `merge-ready fails condition 5 without crashing when a ticket file is absent from the base tree` (2)<br>11. `merge-ready exits 2 on null, missing-commit, non-string, or array-wrapped compare responses` (2)<br>12. `merge-ready exits 2 on fatal package.json blob decode errors during path-policy evaluation` (1) |

---

#### `test/merge-ready.test.ts` (32 prose comments; 254 expects)

Keep file path intact (`WRK-022`, plus existing `WRK-010` citations). Keep `vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })` at `:1745` intact (C40). Keep all 7 `WRK-010`-cited test titles (`:1445`, `:1482`, `:1733`, `:1863`, `:1972`, `:1991`, `:2149`) verbatim intact. Rewrite 3 comment-free origin titles (`:936`, `:1156`, `:1289`) per title-rewrite table above. Zero multi-scenario comment splits needed in this file (all 110 cases are already focused single-behavior tests or `test.each` tables).

##### Individual rows (32 tokens)

| Row | Line | # | First words | Class | Destination | Ticket 25 action |
|---|---:|---:|---|---|---|---|
| `MR-W1` | 261, 264 | 2 | "`gh api` resources (paths without the query) that exit 1…" and "Resources GitHub hides or lacks: exit 1 with an HTTP 404, or refuses: an HTTP 403, on stderr." | workaround | `.archgate/adrs/WRK-022-merge-ready-github-api-and-gh-cli.md` (paired with `WRK-010`) | Delete JSDoc comments; keep file path |
| `MR-W2` | 535 (535–538) | 4 | "`gh api` answers from the forge state, wrapping pages for `--slurp`; an unknown resource exits 1 like a 404. `gh run download`…" | workaround | `.archgate/adrs/WRK-022-merge-ready-github-api-and-gh-cli.md` (paired with `WRK-010` + C41 `17-MR30`) | Delete prose comments; keep file path |
| `MR-W3` | 1871 | 1 | "Internal subdirectories from real bootstrap artifacts must not be descended into." | workaround | `.archgate/adrs/WRK-022-merge-ready-github-api-and-gh-cli.md` | Delete prose comment; keep `:1863` title verbatim intact (`WRK-010:26`) |
| `MR-R1` | 24 | 1 | "The fixture config requires two jobs of one workflow, both from GitHub Actions." | restates | Restates `test/fixtures/config.valid.json` | Delete prose comment |
| `MR-R2` | 236 (236–237) | 2 | "One forge state, shaped like the REST answers for r3dlex/superman PR #16…" | restates | Restates `type Forge` fields at `:238–281`; `PR #16` historical reference deleted (C6) | Delete prose comments |
| `MR-R3` | 248, 252, 255, 259, 273, 279, 283 | 7 | JSDoc comments on `Forge` and `Seen` fields (`:252` `/commits/` behavior also recorded in `WRK-022`; `:273` fake-timer site noted under C40) | restates | Field names, types, and fake-host usage carry each meaning | Delete all 7 JSDoc comments |
| `MR-R4` | 1081, 1143, 1352, 1403, 1731, 1796, 1896, 2001, 2100 | 9 | Section banners (`Failures of the forge...`, `The run, review and receipt...`, `The receipt:`, `Re-runs...`, `HIGH-1:`, `HIGH-2:`, `HIGH-3:`, `MEDIUM-5:`, `LOW-9:`) | restates | Following test titles carry each behavior; finding IDs deleted (C6) | Delete all 9 banner comments |
| `MR-R5` | 1700 | 1 | "Job 0 runs 10:05-10:20 (overlaps both artifacts); Job 1 runs 10:00-10:10 (only artifact 0)." | restates | Restates timestamps directly below at `:1701–1708` inside single-behavior test `:1698` (2 expects) | Delete prose comment |
| `MR-R6` | 2249 | 1 | "Pass 1 pairs ubuntu -> a-multi (preserving both receipt.json and z-wrong.json); Pass 2 falls back mac -> b-unlabeled." | restates | Restates assertions at `:2250–2253` and test title `:2228` (5 expects) | Delete prose comment |
| `MR-R7` | 2258 (2258–2261) | 4 | "mac runs 10:01–10:25 (overlaps BOTH shared-early and mac-only-late)…" | restates | Restates test title `:2256` and timestamp setup at `:2262–2274` (4 expects) | Delete prose comments |

---

### Ticket 26 — Affected TypeScript and change-aware (11 files; 335 prose comments; 1,376 static / 1,374 AST expects)

#### `test/affected.changeModel.test.ts` (6 prose comments; 75 expects: 1 helper `runAffectedJson` + 74 in tests)

*Describe & comment-free title rewrites:* `:112` drops `(AC 1–4)`; `:271` (`test.each(10)`, 6 expects) drops `AC 2: ` prefix per title-rewrite table above.

##### Per-case C10 split rows (6 tokens)

| Row | Case line | Comment lines | # | Existing title (expects) | Target split cases (subject, condition, outcome) |
|---|---:|---|---:|---|---|
| `CM-C1` | 113 | 140, 189, 259 | 3 | "AC 1/2/3/4 real-git integration: glob baseline, human summary, flags, protected, unclaimed, runtime Markdown, failing providers, and shallow clone" (33) | 1. `superman affected selects glob-mapped targets, renders human summary, and validates CLI flags on a real git repository` (20)<br>2. `evaluateChangeModel falls back to full mode with provider-error when a provider fails during affected or detect` (9)<br>3. `superman affected falls back to full mode when an orphan branch has no merge-base against main` (4) |
| `CM-C2` | 308 | 405, 437, 450 | 3 | "AC 3: protected/global/unclaimed-skill win over doc ignores, plain docs ignore cleanly, and blanket **/*.md is not emitted" (35) | 1. `evaluateChangeModel lets protected, global, and unclaimed skill files override doc ignores while ignoring plain docs` (23)<br>2. `evaluateChangeModel prevents case-alias runtime assets and packaged skills from bypassing precedence under doc ignores` (6)<br>3. `evaluateChangeModel refuses programmatic blanket Markdown ignores even when passed directly` (3)<br>4. `superman config validation and CLI reject blanket Markdown ignores with exit 2` (3) |

---

#### `test/affected.gateAndMutation.test.ts` (17 prose comments; 116 expects)

*Describe & comment-free title rewrites:* `:190` drops `(AC 7, AC 8)`; `:954` drops `(AC 13)`. *Comment-free cases left intact:* `:191` (3), `:198` (9), `:243` (14), `:1067` (9).

##### Individual rows (3 tokens)

| Row | Line | # | First words | Class | Destination | Ticket 26 action |
|---|---:|---:|---|---|---|---|
| `GM-N1` | 20 | 1 | "Git's blob object id for `content`, so `ls-tree` names the content a reader would verify against the worktree." | name | Rename helper `blobOid` (`:21`) to `gitBlobOid` (0 collisions in `src/` and `test/`) | Rename helper and all call sites; delete JSDoc |
| `GM-R1` | 936, 949 | 2 | "Ticket 13 AC 4: under --affected G6 keeps the scope of the lane that ran…" and "Because B..M changed pnpm-lock.yaml…, G6 MUST invoke stryker!" | restates | Both restate assertions at `:937–944` and `:950` inside single-behavior test `:860` (5 expects); `Ticket 13 AC 4` and `B4:` deleted (C6) | Delete both comments; rewrite `:860` title to `evaluateFullStageQuality diffs baseSha to evaluatedSha and broadens G6 to Stryker when evaluatedSha differs from PR head` |

##### Per-case C10 split rows (14 tokens)

| Row | Case line | Comment lines | # | Existing title (expects) | Target split cases (subject, condition, outcome) |
|---|---:|---|---:|---|---|
| `GM-C1` | 335 | 369, 406 | 2 | "superman affected --json equals gate pre-pr --affected receipt affected block, and --staged matches gate pre-commit receipt" (9) | 1. `superman affected --json matches the gate pre-pr --affected receipt affected block byte for byte` (5)<br>2. `superman affected --staged --json matches the gate pre-commit receipt affected block` (4) |
| `GM-C2` | 424 | 501, 502, 546, 572, 596, 620, 641 | 7 | "gate pre-pr --affected --gate G2 executes critical acceptance fresh, runs verified compiler targets without recomputing git diff, and forces full tests on single-file and 2-file mixed typecheck-only ownership (B2)" (33) | 1. `gate pre-pr --affected --gate G2 runs full tests when two changed files have mixed test and typecheck-only ownership` (6)<br>2. `gate pre-pr --affected --gate G2 narrows verified compiler targets, runs critical acceptance fresh, and reuses one git diff` (8)<br>3. `gate pre-pr --affected --gate G2 runs critical acceptance fresh when docs-only changes select zero ordinary targets` (6)<br>4. `gate pre-pr --affected --gate G2 runs both full tests and fresh critical acceptance under force-full mode` (6)<br>5. `gate pre-pr --affected --gate G2 runs full tests when a single changed file has typecheck-only ownership` (3)<br>6. `gate pre-pr --affected --gate G2 falls back to full configured typecheck without guessed file args when no verified compiler graph exists` (4) |
| `GM-C3` | 673 | 686, 726, 749, 831 | 4 | "gate pre-pr --affected and gate pre-commit fail closed (exit 2) when change-model computation fails" (12) | 1. `gate pre-pr --affected exits 2 when ls-tree fails during change-model collection` (2)<br>2. `gate pre-commit exits 2 when git diff --cached -M fails during change-model collection` (2)<br>3. `gate pre-commit refuses staged protected paths in policy preflight before computing affected targets` (4)<br>4. `gate pre-commit fallback preflight without origin/main refuses staged protected paths before computing affected targets` (4) |
| `GM-C4` | 955 | 1045 | 1 | "retains product and operational enforcement inputs, preserves base/candidate vs new populations, requires proof for function narrowing, and stays fresh" (22) | 1. `selectMutationFromChangeModel preserves base/candidate vs new populations, requires proof for function narrowing, and stays fresh` (18)<br>2. `selectMutationFromChangeModel broadens under policy-change when protected operational enforcement code changes` (4) |

---

#### `test/affected.providersAndTypecheck.test.ts` (1 prose comment; 32 expects)

*Describe title rewrites:* `:42` drops `(AC 5)`; `:104` drops `(AC 6)`; `:187` drops `(AC 9)`. *Comment-free cases left intact:* `:105` (4), `:188` (9), `:301` (8).

##### Per-case C10 split rows (1 token)

| Row | Case line | Comment lines | # | Existing title (expects) | Target split cases (subject, condition, outcome) |
|---|---:|---|---:|---|---|
| `PT-C1` | 43 | 90 | 1 | "a deleted file and a renamed file appear with status D/R and select targets owning the old paths, including via --staged" (11) | 1. `superman affected reports deleted and renamed files with D/R status and selects targets owning the old paths` (8)<br>2. `superman affected --staged reports staged renames with R status and selects targets owning both old and new paths` (3) |

---

#### `test/affected.tsProvider.hardening.test.ts` → `test/affected.tsProvider.resolutionAndProjects.test.ts` (97 prose comments; 288 expects)

Under C48, Ticket `26` renames `test/affected.tsProvider.hardening.test.ts` to `test/affected.tsProvider.resolutionAndProjects.test.ts` (0 imports in repo; 0 `WRK-*` ADRs scope this path). *Describe & comment-free title rewrites:* `:76` → `TypeScript affected provider resolution, lexing, and compiler-project boundaries`; `:1212` (0 comments, 2 expects) → `evaluateTsCompilerProjects fails closed without TypeError when a concrete project references a solution-only tsconfig`. Preserve C40 CPU-budget call (`measureCpuMs` + `expectWithinCpuBudget` at `:2216, :2225`) verbatim when splitting `TH-C14`.

##### Per-case C10 split rows (97 tokens)

| Row | Case line | Comment lines | # | Existing title (expects) | Target split cases (subject, condition, outcome) |
|---|---:|---|---:|---|---|
| `TH-C1` | 77 | 90, 116, 131, 145, 158 | 5 | "Finding 1: top-level referencing project, root project with sources, unreferenced sibling tsconfig, unloaded ref target, and owned<->unowned edges" (15) | 1. `evaluateTsCompilerProjects verifies a top-level referencing project chain without a root solution tsconfig` (4)<br>2. `evaluateTsCompilerProjects treats a root tsconfig with its own include sources and references as concrete rather than solution-only` (2)<br>3. `evaluateTsCompilerProjects marks compiler projects unavailable when an unreferenced sibling tsconfig exists` (2)<br>4. `evaluateTsCompilerProjects fails closed without crashing when a reference targets an unloaded non-tsconfig filename` (2)<br>5. `evaluateTsCompilerProjects fails closed on owned-to-unowned and unowned-to-owned TS/JS edges while permitting owned-to-JSON edges` (5) |
| `TH-C2` | 192 | 204, 229, 239, 253 | 4 | "Finding 2: directory include/exclude expansion, inherited include/exclude/files, disableSourceOfProjectReferenceRedirect, and strict tsrs argv validation" (10) | 1. `evaluateTsCompilerProjects expands directory include and exclude entries and inherits include/exclude from extended tsconfigs` (4)<br>2. `buildResolutionEnv records a configIssue when tsconfig include, exclude, or files contains a non-string entry` (3)<br>3. `evaluateTsCompilerProjects fails unavailable when a project sets disableSourceOfProjectReferenceRedirect true` (2)<br>4. `evaluateTsCompilerProjects rejects typecheck argvs omitting --noEmit or passing --fast, -b, --build, -p=, or --project=` (1 in loop) |
| `TH-C3` | 278 | 282, 304, 323 | 3 | "Finding 3 & Finding 4: diverged base never reuses stale parse, and unreadable blobs fail closed across ts.ts and tsResolve.ts" (8) | 1. `ts affected provider re-parses base files when main diverged from merge-base instead of reusing stale candidate parses` (2)<br>2. `ts affected provider fails closed with heuristic confidence and forceFullReasons when a source blob is unreadable` (3)<br>3. `buildResolutionEnv records config and deno issues when package.json, deno.json, or pnpm-workspace.yaml is unreadable` (3) |
| `TH-C4` | 333 | 334, 341, 345, 354, 365, 369, 382, 385 | 8 | "Finding 5 & Nit 6: multi-char operators (++/--/?.), JSX closing tags, regex after } / if(...), createRequire / aliased require, and triple-slash types" (16) | 1. `parseTsModule treats slash after postfix ++ or -- as division and optional chaining ?.import as property access` (3)<br>2. `parseTsModule parses JSX closing tags and fragments without starting a regex literal that swallows imports` (3)<br>3. `parseTsModule parses regex literals after statement blocks and control headers while keeping parenthesized expressions as division` (5)<br>4. `parseTsModule flags createRequire and aliased require as dynamic-require while ignoring object property keys and interface members` (4)<br>5. `parseTsModule extracts triple-slash reference types directives as type specifiers` (1) |
| `TH-C5` | 392 | 424, 434, 449, 454, 465, 471, 476, 482, 492, 501 | 10 | "Finding 6, 7, 8, 9 & Nits 3, 4: arbitrary extends basenames, workspace/file/link deps, flow-style pnpm-workspace, custom deno importMap, multi-condition exports, trailing slash, root baseUrl, and longest-prefix/duplicate deno aliases" (15) | 1. `buildResolutionEnv resolves tsconfig extends targeting arbitrary non-tsconfig JSON basenames` (1)<br>2. `resolveSpecifier resolves repo-root baseUrl ../.. and trailing-slash directory imports` (3)<br>3. `resolveSpecifier treats workspace:, file:, link:, and portal: dependencies as local and parses flow-style pnpm-workspace.yaml` (2)<br>4. `buildResolutionEnv parses custom-named deno importMap files and flags scopes and jsr specifiers` (2)<br>5. `resolveSpecifier prefers the longest matching deno import alias prefix` (1)<br>6. `resolveSpecifier emits all matching package.json export condition targets without mixing require into import` (2)<br>7. `buildResolutionEnv fails closed on unmodeled pnpm-workspace.yaml syntax, non-string deno importMap, and duplicate deno aliases across configs` (4) |
| `TH-C6` | 511 | 515, 525, 549, 578, 613, 632 | 6 | "Finding 10, 11, 12 & Nits 1, 5: ambient .d.ts top-level/augmentation detection, >1 JSON leaf transitive inputs, links claiming & missing ts: target, deterministic BFS order, and candidateFiles-only ruleTestArgv" (14) | 1. `parseTsModule ignores export inside declare namespace and import as an interface property when checking hasModuleSyntax` (4)<br>2. `ts affected provider forces full on referenced ambient .d.ts files and modular .d.ts files containing declare global` (2)<br>3. `ts affected provider retains all transitive non-TS JSON leaf inputs in target.files when more than one is imported` (2)<br>4. `ts affected provider does not claim paths when affected.links emits zero targets and forces full when a linked ts: target is missing` (4)<br>5. `ts affected provider produces deterministic BFS reason chains regardless of reverse-edge insertion order` (1)<br>6. `ts affected provider builds ruleTestArgv from candidateFiles only and never emits deleted test paths` (1) |
| `TH-C7` | 664 | 722, 726, 731, 735, 739 | 5 | "Nit 2: gitDiff readVerifiedWorktreeBlob uses lstatSync (rejects symlinks and >16MiB blobs, accepts exact 16MiB blob)" (13) | 1. `collectBranchDiff rejects a worktree symlink via lstatSync and falls back to git show even when target OID matches` (3)<br>2. `collectBranchDiff serves an exact 16 MiB file via the verified worktree fast path without git show` (2)<br>3. `collectBranchDiff falls back to git show for a 16 MiB plus 1 byte worktree file` (2)<br>4. `collectBranchDiff falls back to git show when lstatSync fails on a missing worktree file` (2)<br>5. `collectBranchDiff passes exact revision to showBlob and empty prefix for STAGED when a file is absent from revObjects` (4) |
| `TH-C8` | 746 | 750, 778, 794, 819, 831, 839, 862, 870, 906, 925, 926, 947, 962, 980, 1000, 1001, 1009, 1029, 1045, 1072, 1084, 1088, 1097, 1132, 1137 | 25 | "kills exact hardening boundary mutants across ts, tsParser, tsProjects, and tsResolve" (59) | 1. `ts affected provider fails closed on partial deletion of a multi-target export and visits multiple unimported test roots in reverse BFS` (4)<br>2. `parseTsModule handles open parens at BOF, string keywords before parens, postfix --, and operator boundaries` (13)<br>3. `evaluateTsCompilerProjects reports unresolvable tsconfig references, rejects all four project flags when disallowed, and permits unowned-to-unowned edges` (4)<br>4. `evaluateTsCompilerProjects expands trailing-slash and dot directory patterns without auto-expanding wildcard * or ? patterns` (10)<br>5. `evaluateTsCompilerProjects distinguishes solution-only root tsconfigs from concrete empty, sibling, files-bearing, and include-bearing tsconfigs` (8)<br>6. `buildResolutionEnv validates unclosed and trailing flow-style pnpm-workspace.yaml syntax and local dependency protocol strings` (7)<br>7. `buildResolutionEnv preserves multi-parent tsconfig specs, deduplicates diamond extends and shared deno importMaps, and resolves single-file deno repos` (8)<br>8. `resolveSpecifier resolves duplicate deno alias matrices and prefers longer matching prefixes while falling back to shorter prefixes` (5) |
| `TH-C9` | 1144 | 1148, 1170, 1186, 1198 | 4 | "Round-2 Finding 1: base-ambient -> candidate-modular .d.ts transition forces full (and modular -> modular stays narrow)" (7) | 1. `ts affected provider forces full when an ambient .d.ts in base is converted to a modular .d.ts in candidate` (2)<br>2. `ts affected provider forces full when a declare global augmentation in base is removed in candidate` (2)<br>3. `ts affected provider forces full when a modular .d.ts becomes ambient or a new ambient .d.ts is added` (2)<br>4. `ts affected provider keeps selection narrow when a modular .d.ts changes without ambient declarations` (1) |
| `TH-C10` | 1238 | 1239, 1244, 1251, 1265, 1266 | 5 | "Round-2 Finding 3 & polish: JSX/expression brace division vs statement-block regex, @types type refs, and legacy main+types" (11) | 1. `parseTsModule treats slash around JSX interpolation expressions as division rather than a regex literal` (2)<br>2. `parseTsModule tracks expression braces after = and return as non-regex-permitting while keeping statement blocks regex-permitting` (4)<br>3. `resolveSpecifier resolves @types packages as external only for type references and emits both main and types entries for legacy packages without exports` (5) |
| `TH-C11` | 1306 | 1413 | 1 | "Ticket 12 B2 & NB1 invariants preserved with TS provider: untested project file forces full and process targets seed full source inputs" (13) | 1. `ts affected provider seeds process targets with full source inputs when a source file changes` (6)<br>2. `evaluateChangeModel forces full mode under unknown-ownership when a changed file belongs to a verified compiler project without a covering test` (7) |
| `TH-C12` | 1479 | 1480, 1501, 1522, 1530, 1581, 1607, 1645, 1662 | 8 | "Cross-review B1, B2, NB2: import.meta.resolve, multi-tpl/default/arrow/colon lexing, bounded JSX scanning, triple-slash path norm, and ASI regex" (41) | 1. `parseTsModule extracts literal import.meta.resolve, flags dynamic or aliased calls, and ignores other import.meta properties` (7)<br>2. `parseTsModule lexes multiple template interpolations, default, =>, and colons while preserving generic arrows when jsx is false` (4)<br>3. `parseTsModule scans bounded JSX syntax when jsx is true and fails closed on unclosed, mismatched, or ambiguous JSX` (17)<br>4. `ts affected provider enables JSX lexing only for .tsx and .jsx files and not for .tsx.ts files` (4)<br>5. `parseTsModule normalizes non-dot triple-slash paths to ./ and distinguishes ASI regexes after import/export strings from division` (9) |
| `TH-C13` | 1697 | 1715, 1741, 1751, 1783 | 4 | "Cross-review B3, B6, NB1: non-.d.ts ambient augmentation, statically imported .json changes, and transitive files on links/runtimeAssets" (16) | 1. `ts affected provider forces full when declare global or declare module is added, edited, or removed in a non-.d.ts file` (6)<br>2. `ts affected provider narrows to importing tests when only a statically imported .json file changes` (7)<br>3. `ts affected provider seeds transitive static imports into target.files for linked and runtimeAssets test targets` (3) |
| `TH-C14` | 1815 | 1816, 1883, 1946, 1990, 2031, 2056, 2111, 2135, 2190 | 9 | "Cross-review B4, B5, B7, B8, NB3: sibling JS/.d.ts/.ts pairs, structural exports/imports, anchored globs, configured -p verification, config issues, and diamond DAG speed" (48) | 1. `resolveSpecifier resolves bidirectional JS, TS, .d.ts, .mjs/.d.mts, .cjs/.d.cts, and directory index sibling pairs` (11)<br>2. `resolveSpecifier evaluates structural exports and imports fallback arrays and active condition branches` (12)<br>3. `evaluateTsCompilerProjects and buildResolutionEnv anchor globs for root tsconfig include/exclude and package.json workspaces` (7)<br>4. `evaluateTsCompilerProjects verifies configured affected.typecheck.projects -p/--project flags, rejects empty or dash-prefixed paths, and falls back when a project is missing` (8)<br>5. `buildResolutionEnv and evaluateTsCompilerProjects fail closed on invalid extends, non-object deno imports, duplicate workspaces, and escaping excludes, and sort reverse BFS chains deterministically` (8)<br>6. `evaluateTsCompilerProjects verifies a 24-level diamond DAG of 73 projects within the CPU budget` (2; preserve `measureCpuMs` and `expectWithinCpuBudget` at `:2216, :2225` verbatim) |

---

#### `test/affected.tsProvider.test.ts` (11 prose comments; 109 static / 107 AST expects: 2 in helpers + 105 in tests + 2 fixture string literals at `:217, :220`)

Keep file path intact (`WRK-024`, plus `test/support/auditFixtures.ts:772`). Strip `Ticket 14 AC <N>:` prefixes (and `§5.10`) from all 9 `describe` titles (`:208, :274, :381, :402, :450, :497, :650, :812, :854`) per title-rewrite table above. *Comment-free cases left intact:* `:245` (5), `:275` (3), `:297` (6), `:334` (3), `:362` (3), `:382` (3), `:451` (5), `:475` (2), `:498` (6), `:651` (6), `:813` (6).

##### Individual rows (3 tokens)

| Row | Line | # | First words | Class | Destination | Ticket 26 action |
|---|---:|---:|---|---|---|---|
| `TP-W1` | 75 (75–80) | 1 | "Asserts AC 6's `< 1 s` provider budget, measured as CPU time on reference hardware…" | workaround | `.archgate/adrs/WRK-024-affected-tsprovider-cpu-budget.md`; `AC 6` citation deleted (C6) | Delete JSDoc comment; keep file path |
| `TP-R1` | 240 | 1 | "Test import graph alone never scopes a typecheck" | restates | Restates assertions `:241–242` inside single-behavior test `:209` (9 AST expects); expand `:209` title to `ts provider selects only b.test.ts for a.ts -> b.ts -> b.test.ts while leaving typecheck fallback full` | Delete prose comment; expand `:209` title |
| `TP-R2` | 611 | 1 | "Skip unreadable entries" | restates | Empty catch body inside single-behavior test `:561` (10 expects) | Delete prose comment, leaving `} catch {}` |

##### Per-case C10 split rows (8 tokens)

| Row | Case line | Comment lines | # | Existing title (expects) | Target split cases (subject, condition, outcome) |
|---|---:|---|---:|---|---|
| `TP-C1` | 403 | 429 | 1 | "non-literal import(name) forces full mode and selects all required tests with explicit reason; literal import retains narrow selection" (13) | 1. `ts affected provider forces full mode with explicit reason when a module uses non-literal import(name)` (9)<br>2. `ts affected provider keeps selection narrow for static literal import("./a.ts") and import(name) inside strings or comments` (4) |
| `TP-C2` | 709 | 710, 729, 754, 781 | 4 | "single-root-project, missing composite option, unreferenced cross-project import, and invalid tsrs argv each fall back to full typecheck" (9) | 1. `ts affected provider falls back to full typecheck for a single-root-project tsconfig` (3)<br>2. `ts affected provider falls back to full typecheck when a referenced project omits composite true` (2)<br>3. `ts affected provider falls back to full typecheck on an unreferenced cross-project import` (2)<br>4. `ts affected provider falls back to full typecheck when configured gates.typecheck is incompatible with per-project tsrs` (2) |
| `TP-C3` | 855 | 894, 908 | 2 | "adopted Deno module + source/compiled process targets with non-import deps select declared targets; config/declaration/launch inputs force full" (7) | 1. `ts affected provider selects declared source and compiled process targets when a non-import schema asset changes` (4)<br>2. `ts affected provider forces full mode under deno-runtime when Deno launch, config, or declaration inputs change` (3) |
| `TP-C4` | 919 | 938 | 1 | "unsupported third-party Deno specifiers (jsr:/npm:/https:) and Deno scopes force all required targets and full typecheck" (9) | 1. `ts affected provider forces all required targets and full typecheck on unsupported jsr:, npm:, and https: specifiers` (5)<br>2. `ts affected provider forces all required targets and disables compiler-project narrowing on Deno scopes or remote import maps` (4) |

---

#### `test/affected.tsProvider.unit.test.ts` (118 prose comments; 432 expects)

*Comment-free cases left intact:* `:77` (3), `:566` (9), `:2784` (3), `:2796` (2), `:2810` (2), `:2826` (2), `:2842` (1), `:2867` (2), `:2908` (2 — **verbatim cited in `WRK-007:23`, keep title intact**), `:2932` (2), `:2982` (2), `:3001` (2), `:3035` (5), `:3069` (3).

##### Per-case C10 split rows (118 tokens)

| Row | Case line | Comment lines | # | Existing title (expects) | Target split cases (subject, condition, outcome) |
|---|---:|---|---:|---|---|
| `TU-C1` | 139 | 182, 184 | 2 | "detects non-literal dynamic import/require, dynamic templates, require.resolve(expr), and unterminated lexical errors" (10) | 1. `parseTsModule flags non-literal dynamic import, require, dynamic templates, require.resolve, and unterminated strings or comments` (8)<br>2. `parseTsModule reports unterminated regex literals without hanging` (1)<br>3. `parseTsModule ignores export * or export { statements without a from clause` (1) |
| `TU-C2` | 188 | 189, 196, 206, 219, 230, 236, 244, 251, 258, 264, 289, 314, 347, 348 | 14 | "kills exact lexical and parser boundary mutants in tsParser" (39) | 1. `parseTsModule distinguishes regex literals at BOF, after flags, and after => from division after return and identifiers` (2)<br>2. `parseTsModule tokenizes ASCII identifier, digit, decimal, and @ boundaries accurately` (2)<br>3. `parseTsModule detects unterminated strings and decodes escapes in strings and static templates` (3)<br>4. `parseTsModule handles lone $, nested braces, and dynamic imports inside template interpolations` (2)<br>5. `parseTsModule detects unterminated regexes, escaped slashes, character classes, division inside import(), block comments, and EOF comments` (4)<br>6. `parseTsModule handles triple-slash directive spacing, quotes, non-directives, and dynamic snippet truncation` (2)<br>7. `parseTsModule parses import type = require, braced from, malformed require, require.other, and trailing EOF keywords` (12)<br>8. `parseTsModule handles tab/newline separators, string-literal import, import.meta, multi-expression templates, escaped quotes, and regex flags inside import()` (12) |
| `TU-C3` | 371 | 461, 480, 495, 505, 519 | 5 | "covers dirOf, joinRepo, package exports forms, #imports, workspaces object, tsconfig paths/baseUrl/extends, and Deno aliases" (41) | 1. `dirOf and joinRepo normalize repository-relative paths cleanly` (13)<br>2. `resolveSpecifier resolves relative, extension-rewritten, extensionless, and directory index imports` (5)<br>3. `resolveSpecifier resolves package.json #imports subpath patterns` (4)<br>4. `resolveSpecifier resolves local Deno import map aliases` (2)<br>5. `resolveSpecifier resolves tsconfig paths with longest-prefix preference and baseUrl` (3)<br>6. `resolveSpecifier resolves workspace package.json exports across string, conditional, and subpath forms` (14) |
| `TU-C4` | 593 | 594, 608, 696, 708, 710, 715, 721, 733, 746, 759, 767, 768, 769, 860, 867, 884, 897, 908, 914, 917, 918, 919, 920, 921, 922, 923, 924, 1047, 1055, 1056, 1083, 1087, 1089 | 33 | "kills exact tsResolve boundary, regex, workspace, tsconfig extends/baseUrl, exports wildcard, and Deno edge mutants" (110) | 1. `isTsJsFile and isDeclFile match exact TS/JS and declaration extensions without partial matches` (12)<br>2. `buildResolutionEnv records unreadable manifests, ignores node_modules/.scratch, handles diamond extends, and shifts pathsBaseDir on child baseUrl override` (10)<br>3. `resolveSpecifier handles jsconfig fallback, standalone self-reference, workspace inclusions/exclusions, and exports wildcard longest-prefix/suffix ordering` (10)<br>4. `resolveSpecifier handles relative dot/dotdot, http:, embedded npm:, external bare extends, and missing #import package.json` (9)<br>5. `buildResolutionEnv and resolveSpecifier handle manifest variants, malformed configs, nested 2-level extends without .json, and non-object exports fallback to main/types` (36)<br>6. `resolveSpecifier handles quote stripping, bare/escaping extends, mixed/empty paths arrays, wildcard overlaps, empty deno configs, and absent vs unreadable pnpm-workspace.yaml` (33) |
| `TU-C5` | 1101 | 1120, 1129, 1137, 1144, 1152, 1192, 1207 | 7 | "rejects cycles, missing refs, malformed refs, <2 projects, noEmit, typeRoots, rootDirs, path escapes, overlaps, ambient .d.ts, and bad configured commands" (21) | 1. `evaluateTsCompilerProjects rejects cyclic references, missing referenced tsconfigs, malformed references, and fewer than two concrete projects` (8)<br>2. `evaluateTsCompilerProjects rejects noEmit, typeRoots, rootDirs, path escapes, overlapping project ownership, and outside ambient .d.ts files` (7)<br>3. `evaluateTsCompilerProjects validates alignment between discovered tsconfigs and configured affected.typecheck.projects` (6) |
| `TU-C6` | 1267 | 1280, 1316, 1374, 1384, 1393, 1412, 1417, 1454, 1529, 1555 | 10 | "kills exact tsProjects verification, transitive refs, diamond cycles, sorting, and Deno/config guard mutants" (34) | 1. `evaluateTsCompilerProjects blocks verified narrowing when deno configs or denoIssues are present` (5)<br>2. `evaluateTsCompilerProjects traverses transitive diamond references, handles non-default tsconfig names, and selects directly edited tsconfigs` (8)<br>3. `evaluateTsCompilerProjects fails closed on unreferenced cross-project imports and leaf branches feeding into a cycle` (4)<br>4. `evaluateTsCompilerProjects returns not-applicable for single-root or empty-references configs and fails unavailable on missing composite, nested missing refs, and non-array child refs` (8)<br>5. `evaluateTsCompilerProjects rejects malformed gates.typecheck argvs, escaping or invalid includes/references, and handles explicit files-only projects with internal ambient .d.ts` (9) |
| `TU-C7` | 1585 | 1588, 1595, 1608, 1677, 1695, 1734 | 6 | "covers detect(), docs-only no-op, cyclic imports, ambient .d.ts fail-closed, links, unborn base, and rule fallback argv" (24) | 1. `ts affected provider detect returns true only when manifests exist in auto mode or TS files exist in explicit mode` (4)<br>2. `ts affected provider returns empty verified targets on docs-only changes without parsing broken TS files` (2)<br>3. `ts affected provider terminates cleanly on cyclic imports with tail graphs and forces full on ambient .d.ts files` (15)<br>4. `evaluateChangeModel falls back to heuristic reason when forceFullReasons are blank and falls back to full typecheck when any verified target lacks a command` (3) |
| `TU-C8` | 1763 | 1766, 1795, 1810, 1885, 1909, 1919, 1955, 1986, 2016, 2017, 2061, 2100, 2116, 2168, 2207, 2216, 2224, 2240, 2241, 2242, 2290, 2327, 2342, 2354, 2389, 2426, 2491, 2525, 2531 | 29 | "kills exact ts.ts provider mutants: exclusions, process/asset/link rules, base+candidate deletions, dynamic/syntax issues, ambient vs modular .d.ts, and verified projects" (85) | 1. `ts affected provider excludes node_modules, .git, .archgate, .superman, and docs while keeping tests and testSupport` (9)<br>2. `ts affected provider handles runtimeAssets, nonImportInputs, bootstrap-process rules, direct process edits, and ts: links` (7)<br>3. `ts affected provider keeps deleted source imports exact via base graph and claims deleted test files without emitting dead test commands` (5)<br>4. `ts affected provider fails closed on dynamic import, dynamic require, syntax error, unresolved import, and unsupported specifiers` (6)<br>5. `ts affected provider keeps modular .d.ts imports exact, omits commands on empty gates.test, and merges verified compiler project claims` (7)<br>6. `ts affected provider handles undefined config.affected, sharedParsed cache reuse, unreadable blobs, renames, and sorted fail-closed issues` (20)<br>7. `ts affected provider detect distinguishes mixed manifest/excluded sets, ignores unreferenced modular .d.ts, and responds to direct link/glob asset edits` (5)<br>8. `ts affected provider sorts reversed base/candidate files, runs custom rule.test argv, excludes src/ tests from cli-process, handles broken aliases, minimal cycles, unborn/referenced ambient .d.ts, and non-relevant changes` (26) |
| `TU-C9` | 2550 | 2566, 2579, 2581, 2585, 2590, 2596, 2612, 2625 | 8 | "gitDiff blob reader uses OID-verified worktree fast path, caches identical OIDs, falls back on mismatch, and reads STAGED blobs" (20) | 1. `collectBranchDiff serves OID-matched worktree files without git show and reuses cached OID promises across subsequent disk mutations` (6)<br>2. `collectBranchDiff falls back to git show on dirty worktree OID mismatch and caches evaluatedSha distinct from headSha` (7)<br>3. `collectStagedDiff reads STAGED blobs even after further working-tree edits and verifies 64-character SHA-256 OIDs` (7) |
| `TU-C10` | 2653 | 2700, 2712, 2731, 2740 *(on `7dee0354` after PR `#213` / `0fca017c`, `:2700`, `:2712`, `:2740` are already deleted, leaving only `:2723`; file baseline `118 → 115`)* | 4 | "bootstrap-process rule with omitted sourceDependencies defaults to src/, .superman/deno-bootstrap/, .superman/ci/, and .superman/hooks/" *(on `7dee0354`: `src/`, `.superman/ci/`, and `.superman/hooks/`)* (8) | 1. `ts affected provider populates default three-prefix files when editing a bootstrap-process test directly` (2)<br>2. `ts affected provider selects bootstrap-process targets when editing any file under src/, .superman/ci/, or .superman/hooks/` (3)<br>3. `ts affected provider scopes default cli-process rules to src/ only and excludes .superman/deno-bootstrap/, tests, testSupport, vault, and scripts from bootstrap-process defaults` (3) |

---

#### `test/affected.unit.test.ts` (33 prose comments; 125 expects)

*Describe title rewrite:* `:524` drops `regressions` → `runtimeIdentity, provider safety, evaluateChangeModel, and mutationConsumer behavior`. *Comment-free cases left intact:* `:172` (3), `:196` (1), `:221` (3), `:525` (13), `:792` (18).

##### Per-case C10 split rows (33 tokens)

| Row | Case line | Comment lines | # | Existing title (expects) | Target split cases (subject, condition, outcome) |
|---|---:|---|---:|---|---|
| `AU2-C1` | 70 | 79, 83, 107, 126, 136, 159, 167 | 7 | "knowledge exceptions allow only Markdown, while protectedFields, custom policy dirs, path traversal, and case-insensitive globs force full" (25) | 1. `classifyForceFullPath allows canonical lowercase Markdown knowledge exceptions and blocks non-Markdown and case-alias paths` (8)<br>2. `normalizeRepoPath rejects dot-dot, repeated slashes, leading ././, backslashes, and escapes` (8)<br>3. `classifyForceFullPath matches affected.global, affected.forceFull, custom protectedFields, and custom ADR/rule dirs case-insensitively` (5)<br>4. `collectForceFullTriggers triggers force-full when a renamed file's oldPath was protected and applies default ignores when config.affected is absent` (4) |
| `AU2-C2` | 272 | 278, 292, 306, 320 | 4 | "collectStagedDiff and collectBranchDiff fail closed on git errors instead of returning empty arrays or falling back from M to H" (5) | 1. `collectStagedDiff fails closed when git diff --cached fails` (2)<br>2. `collectStagedDiff fails closed when git ls-files -s fails` (1)<br>3. `collectStagedDiff fails closed when git ls-tree for HEAD fails` (1)<br>4. `collectBranchDiff fails closed when git ls-tree fails for base, head, or evaluated merge M without falling back from M to H` (1) |
| `AU2-C3` | 348 | 357, 364, 371, 387, 388, 389, 410, 424 | 8 | "explicit --base overrides GITHUB_EVENT_PATH base.sha, empty-string env vars fall through, and evaluatedFiles comes from M" (10) | 1. `collectBranchDiff prefers explicit baseRef over GITHUB_EVENT_PATH base.sha, ignores empty HEAD_REF env vars, reads evaluatedFiles from M, and feeds them to resolveRuntimeIdentity` (7)<br>2. `collectBranchDiff falls through empty-string env vars to GITHUB_REF on a detached-HEAD push` (3) |
| `AU2-C4` | 445 | 471, 512 | 2 | "handles unborn repo staged diff, malformed GITHUB_EVENT_PATH, and diff command errors cleanly" (9) | 1. `collectStagedDiff handles an unborn repository with no HEAD commit cleanly` (4)<br>2. `collectBranchDiff yields shallow-clone fallback on malformed GITHUB_EVENT_PATH with failing git diff` (3)<br>3. `superman affected exits 2 cleanly outside a git repository` (2) |
| `AU2-C5` | 591 | 592, 623, 644, 688, 691, 745, 754, 772 | 8 | "vacuous-truth verified typecheck bypass, command-less targets, cli-process scoping, link provider preference, empty error fallbacks, and duplicate projects" (21) | 1. `evaluateChangeModel emits typecheckFallback when a verified provider returns empty targets with non-empty claimed files` (3)<br>2. `evaluateChangeModel emits unknown-ownership force-full for unresolved affected.links stubs and command-less glob rules` (3)<br>3. `evaluateChangeModel prefers a matching provider's commands over a glob link stub and fills empty unavailable reasons` (5)<br>4. `evaluateChangeModel keeps default cli-process rules from claiming outside src/** while honoring explicit sourceDependencies` (6)<br>5. `evaluateChangeModel triggers affected-disabled when config.affected is omitted, normalizes empty provider errors, and rejects duplicate project ids` (4) |
| `AU2-C6` | 920 | 933, 985, 999, 1018 | 4 | "selectMutationFromChangeModel broadens on ALL forceFull groups & secondary triggers, treats .gitignore as broadening, and follows deleted/renamed reverse dependents" (17) | 1. `selectMutationFromChangeModel broadens on every forceFull group including secondary triggers behind affected-disabled` (3)<br>2. `selectMutationFromChangeModel treats .gitignore changes as broadening rather than ignorable documentation` (2)<br>3. `selectMutationFromChangeModel selects surviving reverse dependents when a base source file is deleted or renamed` (4)<br>4. `selectMutationFromChangeModel handles reverse import graphs, criticalModules, broad lanes, and invalid or valid project configs` (8) |

---

#### `test/changeAware.compilerProjects.test.ts` (42 prose comments; 109 expects)

Keep file path intact (`WRK-023`, plus existing `WRK-007:21` note). *Describe title rewrite:* `:73` drops `(ticket 13 AC 8)` → `verified compiler-project typecheck scope`. *Comment-free cases left intact:* `:74` (11), `:208` (4), `:226` (7), `:324` (3), `:357` (4), `:465` (2), `:482` (2), `:498` (3), `:811` (2), `:871` (5).

##### Individual rows (29 tokens)

| Row | Line | # | First words | Class | Destination | Ticket 26 action |
|---|---:|---:|---|---|---|---|
| `CP-R1` | 28 | 1 | "Three packages: `core` and `util` are independent; `app` references `core`." | restates | Restates `PROJECTS` declaration at `:29` | Delete JSDoc comment |
| `CP-R2` | 32 | 1 | "The configured full typecheck: one `tsrs --noEmit -p` command per declared project…" | restates | Restates `LIST` declaration at `:33` | Delete JSDoc comment |
| `CP-W1` | 106 | 1 | "tsrs 0.20.1 (TypeScript 7.1.0-beta) reports TS6307 for that import only when the importer is composite" | workaround | `.archgate/adrs/WRK-023-compiler-projects-tsrs.md` | Delete prose comment; keep `:105` (4 expects) or split non-composite vs composite |
| `CP-W2` | 132 (132–133) | 2 | "tsrs 0.20.1: `tsrs --noEmit` over the root config compiles app's import of core's source without TS6307…" | workaround | `.archgate/adrs/WRK-023-compiler-projects-tsrs.md` | Split `:131` (7 expects across `CP-W2`–`CP-W3`):<br>1. `evaluateChangeModel narrows verified typecheck when gates.typecheck matches every declared project command` (`:134–136`, 2)<br>2. `evaluateChangeModel runs full typecheck when configured gates.typecheck adds, omits, or replaces a declared project command` (`:138–157`, 2 in loop of 4) |
| `CP-W3` | 159 (159–162) | 4 | "A project's command is exactly `tsrs --noEmit -p\|--project <config>`, alone or after `pnpm exec`…" | workaround | `.archgate/adrs/WRK-023-compiler-projects-tsrs.md` | Split `:131` case 3: `evaluateChangeModel accepts exact tsrs --noEmit -p/--project commands and rejects extra flags or non-tsrs launchers` (`:163–194`, 3 in 2 loops) |
| `CP-W4` | 198 | 1 | "tsrs 0.20.1 accepts both imports across composite projects without TS6307" | workaround | `.archgate/adrs/WRK-023-compiler-projects-tsrs.md` | Delete prose comment; keep single-behavior `:197` (2 expects) intact |
| `CP-W5` | 524 (524–526) | 3 | "tsrs 0.20.1: `tsrs --noEmit -p packages/app/tsconfig.json` reads core's emitted dist/a.d.ts…" | workaround | `.archgate/adrs/WRK-023-compiler-projects-tsrs.md` | Delete prose comments; split `:523` (6 expects total) with `CP-C3` |
| `CP-W6` | 577 (577–580) | 4 | "tsrs 0.20.1, with app composite and no reference importing `@p/core`, a link to packages/core…" | workaround | `.archgate/adrs/WRK-023-compiler-projects-tsrs.md` | Delete prose comments; split `:576` (4 expects total) with `CP-C4` |
| `CP-W7` | 638 (638–641) | 4 | "tsrs 0.20.1, pnpm store peer link node_modules/.pnpm/ext@1.0.0/node_modules/@p/core…" | workaround | `.archgate/adrs/WRK-023-compiler-projects-tsrs.md` | Delete prose comments; split `:637` (6 expects total) with `CP-C5` |
| `CP-W8` | 703 (703–706) | 4 | "tsrs 0.20.1, packages/app/src/linked -> ../../core/src with app and core composite…" | workaround | `.archgate/adrs/WRK-023-compiler-projects-tsrs.md` | Delete prose comments; split `:702` (12 expects total) with `CP-W9` and `CP-C6` |
| `CP-W9` | 755 (755–758) | 4 | "A declared input outside a project's root is read the same way, from its directory up to the first wildcard…" | workaround | `.archgate/adrs/WRK-023-compiler-projects-tsrs.md` | Delete prose comments; split `:702` case 3 (`:759–785`, 4 expects) |

##### Per-case C10 split rows (13 tokens)

| Row | Case line | Comment lines | # | Existing title (expects) | Target split cases (subject, condition, outcome) |
|---|---:|---|---:|---|---|
| `CP-C1` | 259 | 283 | 1 | "an ambient compiler input outside the project root must be a declared input, or the full typecheck runs" (9) | 1. `evaluateChangeModel requires external relative extends, include, files, and root tsconfig inputs to be declared inputs` (7)<br>2. `evaluateChangeModel refuses narrowing for non-relative package extends even when listed in project inputs` (2) |
| `CP-C2` | 394 | 446 | 1 | "a tsconfig a project extends by relative path is verified as the project's own: its path inputs, its outputs and its composite setting" (10; note `WRK-007:21` cites this pre-split title) | 1. `evaluateChangeModel verifies relative-path extended tsconfigs for cyclic extends, outside inputs, composite override, missing files, and non-JSON syntax` (8)<br>2. `evaluateChangeModel resolves extended tsconfig output paths relative to the extended config unless prefixed with ${configDir}` (2) |
| `CP-C3` | 523 | 562, 566 | 2 | "outputs an earlier build or typecheck of any declared project left in the working tree, untracked or ignored, are not proof, so the full typecheck runs" (6 total with `CP-W5`) | 1. `evaluateChangeModel falls back to full typecheck when untracked declarations or tsbuildinfo files exist in working-tree output directories` (3)<br>2. `evaluateChangeModel treats ENOENT and ENOTDIR on outDir as absent outputs while failing closed on unlistable ELOOP symlinks` (3) |
| `CP-C4` | 576 | 623, 624 | 2 | "a workspace package linked into any node_modules a declared project resolves through is an edge with no reference and no TS6307, so the full typecheck runs" (4 total with `CP-W6`) | 1. `evaluateChangeModel falls back to full typecheck when any resolved node_modules contains an in-repo workspace symlink or unlistable entry` (2)<br>2. `evaluateChangeModel allows pnpm store links, external symlinks outside the repository, and stale links inside dot-cache directories` (2) |
| `CP-C5` | 637 | 691 | 1 | "a local package any lockfile or package.json declares may be linked or copied at any depth of node_modules, so the full typecheck runs" (6 total with `CP-W7`) | 1. `evaluateChangeModel falls back to full typecheck when any lockfile or package.json declares a local package link or is unreadable` (4)<br>2. `evaluateChangeModel narrows cleanly when lockfiles and package.json declare only registry packages and non-manifest files mention workspace markers` (2) |
| `CP-C6` | 702 | 741, 742, 787, 794 | 4 | "a symlink where any declared project reads sources, its root or a declared input outside it, is an edge the compiler follows with no reference and no TS6307, so the full typecheck runs" (12 total with `CP-W8`–`CP-W9`) | 1. `evaluateChangeModel falls back to full typecheck when any symlink exists under a declared project root` (2)<br>2. `evaluateChangeModel skips top-level project node_modules symlinks and .git while walking deeper source directories` (2)<br>*(3 in `CP-W9`: declared outside inputs `shared/**`, 4)*<br>4. `evaluateChangeModel detects symlinks inside absolute declared inputs` (2)<br>5. `evaluateChangeModel falls back to full typecheck when a project root cannot be listed due to ENAMETOOLONG` (2) |
| `CP-C7` | 822 | 823, 856 | 2 | "a changed file another project's include or files could compile, outside that project's match and inputs, runs the full typecheck" (6) | 1. `evaluateChangeModel falls back to full typecheck when another project's include or files covers a changed file outside its match and inputs` (2)<br>2. `evaluateChangeModel narrows cleanly when another project only names rootDir or declares the shared source directory in inputs` (4) |

---

#### `test/changeAware.gateScopes.test.ts` (7 prose comments; 61 expects)

*Describe & comment-free title rewrites:* `:181` drops `(ticket 13)`; all 14 comment-free test cases (`:182, :206, :226, :266, :311, :335, :370, :383, :408, :426, :450, :476, :510, :550`, 61 expects total) drop their leading `AC <N>:` prefixes per title-rewrite table above.

##### Individual rows (7 tokens)

| Row | Line | # | First words | Class | Destination | Ticket 26 action |
|---|---:|---:|---|---|---|---|
| `GS-N1` | 57 | 1 | "A full typecheck configured as a list of commands, one per package." | name | Rename `LIST_TYPECHECK` (`:58`) to `PER_PACKAGE_TYPECHECK_LIST` (0 collisions) | Rename constant and call sites; delete JSDoc |
| `GS-R1` | 63 | 1 | "Two independent packages, each owned by its own glob test target." | restates | Restates `twoTargetRepo` body at `:64–91` | Delete JSDoc comment |
| `GS-N2` | 102 | 1 | "A jscpd report in which `first` and `second` share one six-line clone: 25% of 24 lines." | name | Rename `cloneReport` (`:103`) to `sixLineCloneReport` (0 collisions) | Rename helper and call sites; delete JSDoc |
| `GS-R2` | 140 | 1 | "Only `src/changed.ts` has a test target; every other corpus file is outside the affected selection." | restates | Restates `changedFileConfig` body at `:141–146` | Delete JSDoc comment |
| `GS-N3` | 148 (148–152) | 1 | "The `qualityInputsHash` G5 computes over these repositories' quality policy inputs…" | name | Rename `APPROVED_INPUTS_HASH` (`:153`) to `RECORDED_QUALITY_INPUTS_HASH` (0 collisions) | Rename constant and call sites; delete JSDoc |
| `GS-R3` | 155 (155–158) | 1 | "The generated config's `$schema` is the absolute URL of the checkout's own schema…" | restates | Constant name `CHECKOUT_FREE_SCHEMA` (`:159`) and use in `:164` already say it | Delete JSDoc comment |
| `GS-N4` | 161 | 1 | "A gate repository whose base approves `jscpdPct` in `superman.ratchet.json`." | name | Rename `approvedRepo` (`:162`) to `repoWithApprovedDuplicationBaseline` (0 collisions) | Rename helper and call sites; delete JSDoc |

---

#### `test/changeAware.passReuse.test.ts` (2 prose comments; 18 expects)

*Describe title rewrite:* `:44` drops `(ticket 13 AC 9)` → `cached-pass reuse seam`. *All 4 test cases (`:45`, `:61`, `:109`, `:129`, 18 expects total) have 0 prose comments and stay intact.*

##### Individual rows (2 tokens)

| Row | Line | # | First words | Class | Destination | Ticket 26 action |
|---|---:|---:|---|---|---|---|
| `PR-N1` | 11 | 1 | "A reused pass in the receipt's §5.5 shape: the cache key, its tier and the commit that produced it." | name | Rename `PLANTED` (`:12`) to `PLANTED_CACHED_PASS` (0 collisions); `§5.5` citation deleted (C6) | Rename constant and call sites; delete JSDoc |
| `PR-R1` | 18 | 1 | "A cached-pass lookup that offers a planted pass for every gate and scope it is asked about." | restates | Restates `const plantedEverywhere = { lookup: () => PLANTED_CACHED_PASS }` at `:19` | Delete JSDoc comment |

---

#### `test/changeAware.scopePlan.test.ts` (1 prose comment; 11 expects)

*Describe & comment-free title rewrites:* `:63` drops `(ticket 13)`; all 5 comment-free test cases (`:64, :106, :178, :197, :229`, 11 expects total) drop their leading `AC <N>:` prefixes per title-rewrite table above.

##### Individual rows (1 token)

| Row | Line | # | First words | Class | Destination | Ticket 26 action |
|---|---:|---:|---|---|---|---|
| `SCP-R1` | 8 | 1 | "The configured typecheck, which the plan runs in full: project a's own command…" | restates | Restates `FULL_TYPECHECK` declaration at `:9` and `PROJECT_A` at `:30–35` | Delete JSDoc comment |

---

### Ticket 27 — Affected monorepo, Elixir, and Elixir fixture (6 files; 315 prose comments; 995 expects)

#### `test/affected.elixir.test.ts` (15 prose comments; 82 expects: 1 helper `runAffected` + 81 in tests)

*Describe title rewrite:* `:217` drops `Ticket 16: ` → `Elixir provider: umbrella graph, reverse dependents, and conservative selection`. *Comment-free cases left intact:* `:291` (4), `:397` (6), `:437` (6), `:467` (3), `:519` (4).

##### Individual rows (9 tokens)

| Row | Line | # | First words | Class | Destination | Ticket 27 action |
|---|---:|---:|---|---|---|---|
| `ELX-R1` | 257, 263, 269, 275, 279, 285 | 6 | Assertion labels inside `:218` (`Complete apps core...`, `Complete-app mix test...`, `Complete-app compile/typecheck...`, `Helper/process-mediated tests...`, `Conventional module-name hint...`, `Verify exact argv... (SUP-002)`) | restates | Restate assertions directly below at `:258–288`; `(SUP-002)` citation deleted (C6) | Delete all 6 comments when splitting `:218` in `ELX-C1` |
| `ELX-R2` | 311 (311–312) | 2 | "Two apps without `in_umbrella` in mix.exs where the ONLY link is the recorded xref edge…" | restates | Restates `:310` test title and setup at `:313–347` (4 expects) | Delete prose comments |
| `ELX-R3` | 433 | 1 | "Must NOT invoke `mix xref graph --format json` on Elixir < 1.19!" | restates | Verbatim restatement of `:411` title and `:434` assertion (6 expects) | Delete prose comment |

##### Per-case C10 split rows (6 tokens)

| Row | Case line | Comment lines | # | Existing title (expects) | Target split cases (subject, condition, outcome) |
|---|---:|---|---:|---|---|
| `ELX-C1` | 218 | 228 | 1 | "fake mix replaying recorded Elixir 1.20.5 graph selects complete affected app + in_umbrella reverse dependent and runs process-mediated tests (including --staged)" (23 total with `ELX-R1`) | 1. `superman affected --staged selects complete affected Elixir umbrella app and in_umbrella reverse dependent` (5)<br>2. `Elixir affected provider selects complete affected apps with mix test and compile commands, process-mediated tests, and informational hints` (18) |
| `ELX-C2` | 349 | 359 | 1 | "test/support/ change selects the whole app; root config/config.exs forces full" (9) | 1. `Elixir affected provider selects the whole owning app when a file under test/support/ changes` (4)<br>2. `Elixir affected provider forces full mode when root config/config.exs changes` (5) |
| `ELX-C3` | 370 | 371, 387 | 2 | "missing, unsupported, or incomplete graph evidence selects all required targets and never conventional-name test files" (9) | 1. `Elixir affected provider selects all required umbrella apps when mix xref graph exits non-zero` (6)<br>2. `Elixir affected provider selects all required umbrella apps when mix xref JSON omits a changed file` (3) |
| `ELX-C4` | 498 | 499, 508 | 2 | "unknown root file and --stale refusal behave conservatively" (7) | 1. `Elixir affected provider forces full mode as unclaimed when an unknown root Elixir file changes` (3)<br>2. `Elixir affected provider refuses --stale in gates.test and falls back to bare mix test` (4) |

---

#### `test/affected.elixir.unit.test.ts` (93 prose comments; 234 expects)

*Comment-free title rewrite:* `:2311` (0 comments, 4 expects) drops `preserves B2 invariant:` → `evaluateChangeModel forces full mode when an affected umbrella app has no runnable tests`. *Comment-free cases left intact:* `:94` (13), `:133` (3), `:219` (5).

##### Per-case C10 split rows (93 tokens)

| Row | Case line | Comment lines | # | Existing title (expects) | Target split cases (subject, condition, outcome) |
|---|---:|---|---:|---|---|
| `EU-C1` | 144 | 205 | 1 | "strips Elixir comments outside strings/escapes, parses quoted atoms, nested braces, and ignores in_umbrella: false" (8) | 1. `Elixir mix.exs parser strips comments outside strings and parses quoted atoms and nested brace dep specs` (6)<br>2. `Elixir affected provider does not propagate to an umbrella app whose dependency sets in_umbrella false` (2) |
| `EU-C2` | 429 | 467, 490, 513 | 3 | "handles malformed, non-object, bad-label, ambiguous, empty, and uncompiled xref outputs" (12) | 1. `Elixir xref parser rejects malformed JSON, non-object payloads, bad edge labels, and empty graphs` (5)<br>2. `Elixir xref parser fails closed on ambiguous source or sink paths across umbrella apps` (2)<br>3. `Elixir xref parser accepts app-prefixed paths, external sinks, and Mix compilation banners including recorded uncompiled output` (5) |
| `EU-C3` | 526 | 529, 545, 563, 577, 587, 595 | 6 | "handles deletions, renames, base-only in_umbrella edges, deleted umbrella apps, cycles, and plain *_test.exs non-propagation" (15) | 1. `Elixir affected provider retains base-only in_umbrella reverse edges when candidate removes the dependency` (2)<br>2. `Elixir affected provider handles deleted and cross-app renamed lib/.ex files without requiring old paths in candidate xref` (5)<br>3. `Elixir affected provider falls back conservatively when a deleted umbrella app is touched` (3)<br>4. `Elixir affected provider keeps plain *_test.exs edits scoped to the owning app while propagating test_helper.exs changes to reverse dependents` (4)<br>5. `Elixir affected provider terminates deterministically on cyclic and transitive reverse dependency graphs` (1) |
| `EU-C4` | 623 | 626, 640, 651, 664, 674, 711, 726, 743, 762, 791, 801, 819, 833, 854, 870 | 15 | "handles tool failures, argv validation edge cases, non-Elixir touches, UNBORN base, staged fallback, and single-app edge cases" (38) | 1. `Elixir affected provider returns empty verified output for non-Elixir touches without spawning tools and claims only Elixir files in polyglot changes` (6)<br>2. `Elixir affected provider falls back to heuristic full mode on root mix.exs, mix.lock, and nested config/* changes` (4)<br>3. `Elixir affected provider validates gates.test and gates.typecheck argvs and falls back to full typecheck when multiple project argvs are configured` (13)<br>4. `Elixir affected provider handles elixir ENOENT, non-zero exits, unparseable versions, UNBORN base, and staged fallback` (6)<br>5. `Elixir affected provider handles single-app --stale refusal, empty lib xref, umbrella nonImportInputs, implicit apps_path, and deleted root mix.exs` (9) |
| `EU-C5` | 880 | 883, 891, 909, 954, 975, 1046, 1066, 1098, 1101, 1126, 1143, 1155, 1181, 1200, 1212, 1224, 1256, 1291, 1298, 1345, 1362, 1392, 1397 | 23 | "kills remaining regex, comment-stripper, parser, graph, propagation, and deterministic-sort mutants" (61) | 1. `parseElixirVersion and mix.exs comment stripping handle multi-digit versions, escaped quotes, charlists, leading tuples, and quoted deps` (8)<br>2. `Elixir mix.exs parser enforces multi-testPaths, rejects malformed test_paths/tuples/banners, and sorts unknown deps` (10)<br>3. `Elixir affected provider isolates UNBORN/staged base reads, fails closed on unreadable base child manifests, sorts fallback targets by app name, and detects implicit umbrellas` (15)<br>4. `Elixir xref parser handles sink-only nodes, incomplete graphs, mix failures, and xref-only reverse edges` (10)<br>5. `Elixir affected provider checks plain test vs support boundaries, omits hints when no conventional test exists, and validates mix test/compile argv boundaries` (11)<br>6. `Elixir affected provider sorts fallback files, diamond-plus-cycle propagation paths, claimed files, reasons, and rootGlobals deterministically` (7) |
| `EU-C6` | 1427 | 1430, 1468, 1484, 1505, 1650, 1662, 1680, 1698, 1732, 1739, 1751 | 11 | "review findings: lexical masking, strict mix.exs validation, fail-closed base/xref, rootGlobals heuristic, and nits" (25) | 1. `Elixir mix.exs lexer masks heredocs, strings, and char literals so literals do not hijack app or in_umbrella parsing, and omits test commands for testless apps` (5)<br>2. `Elixir mix.exs parser fails closed on dynamic in_umbrella, dynamic deps, external path:, dynamic elixirc_paths, and operator suffixes` (3)<br>3. `Elixir affected provider fails closed on unreadable base umbrella child manifests, partial xref graphs, and unresolved or missing local xref paths` (10)<br>4. `Elixir affected provider returns heuristic confidence for rootGlobals, refuses --failed and --dry-run flags, and keeps single-app repos with fixture apps/ subdirs single-app` (7) |
| `EU-C7` | 1772 | 1775, 1792, 1793, 1794, 1795, 1796, 1850, 1869, 1893, 1894, 1946, 1959, 1977, 1996, 1997, 2026, 2048, 2049 | 18 | "kills elixirMix lexer/parser and elixir provider edge-case mutants" (22) | 1. `Elixir affected provider skips readBlob on UNBORN base and resolves candidate-only and base-only sibling path deps with heredoc/char-literal/placeholder lexing` (9)<br>2. `Elixir mix.exs parser supports Phoenix elixirc_paths(Mix.env()) variants and enforces non-test elixirc directories in xref completeness` (6)<br>3. `Elixir affected provider falls back to elixir:all when mixed apps lack tests, omits commandless targets under unverified typecheck, handles 2-cycles, and rejects negative parser forms` (7) |
| `EU-C8` | 2356 | 2359, 2387, 2400, 2477, 2500, 2501, 2644, 2666, 2680, 2786, 2814, 2836, 2848, 2876, 2877, 2892 | 16 | "round-2 hardening (B1–B5, NB1–NB3): UTF-16 indexing, sigils/interp, argv/path injection, atom/dup/escape, case/path guards, proto/tuple/single-app" (28) | 1. `Elixir mix.exs lexer preserves exact UTF-16 offsets after astral Unicode in comments before heredocs, char literals, interpolated paths, and deps` (4)<br>2. `Elixir mix.exs lexer fails closed on sigils and nested quotes inside #{} while accepting balanced non-interpolated braces and ~~~` (3)<br>3. `Elixir affected provider blocks ExUnit :line filter injection, flag-prefixed paths, forbidden mix test flags, and mix compile -- or trailing comma separators` (8)<br>4. `Elixir mix.exs parser rejects atom-tuple keyword keys, duplicate keys, non-trivial escapes, nested brace deps, and stray single-app in_umbrella while allowing app: false deps` (3)<br>5. `Elixir affected provider matches root globals case-insensitively, keeps unowned paths outside broken/valid workspaces irrelevant, and fails closed on __proto__ xref keys` (10) |

---

#### `test/affected.killers.test.ts` → `test/affected.changeModelBoundaries.test.ts` (80 prose comments; 301 expects)

Under C48, Ticket `27` renames `test/affected.killers.test.ts` to `test/affected.changeModelBoundaries.test.ts` (0 imports in repo; 0 `WRK-*` ADRs scope this path). Rewrite all 7 origin-phrased `describe` titles (`:97, :302, :689, :1174, :1670, :1867, :2013`) per title-rewrite table above. *Comment-free cases left intact:* `:155` (16), `:303` (7).

##### Per-case C10 split rows (80 tokens)

| Row | Case line | Comment lines | # | Existing title (expects) | Target split cases (subject, condition, outcome) |
|---|---:|---|---:|---|---|
| `AK-C1` | 98 | 120, 128, 141 | 3 | "compareText, normalizeRepoPath, unsafe paths, case-insensitive groups, and empty policy dirs" (28) | 1. `compareText and normalizeRepoPath enforce code-unit ordering and reject unsafe or escaping paths` (14)<br>2. `classifyForceFullPath matches built-in force-full groups case-insensitively` (6)<br>3. `classifyForceFullPath honors custom policy dirs and canonical lowercase knowledge exceptions while keeping case aliases protected` (8) |
| `AK-C2` | 198 | 219 | 1 | "buildForceFullRecord deduplicates with optional file/provider and orders strictly by rank, file, provider, reason" (2) | 1. `buildForceFullRecord deduplicates and orders triggers by rank, file, provider, and reason` (1)<br>2. `buildForceFullRecord orders defined vs undefined provider deterministically in both input orders` (1) |
| `AK-C3` | 229 | 278 | 1 | "formats renamed files, forceFull with/without file, target reasons, and omits typecheckFallback when verified" (9) | 1. `formatAffectedHuman formats renamed files, target reasons, and verified typecheck without fallback line` (5)<br>2. `formatAffectedHuman prints forceFull file attribution and typecheckFallback line when present` (4) |
| `AK-C4` | 323 | 374, 379 | 2 | "collectStagedDiff verifies snapshotHash OID sensitivity, path sorting, ENOENT handling, readContent/readBlob, and error formatting" (13) | 1. `collectStagedDiff hashes staged OIDs sensitively, sorts paths, handles missing files, and exposes readContent/readBlob` (10)<br>2. `collectStagedDiff propagates ENOENT spawn errors and formats trimmed stderr or exit-code fallback messages` (3) |
| `AK-C5` | 405 | 412, 421, 464, 465, 497, 519, 545, 582, 597 | 9 | "collectBranchDiff covers HEAD error, PR event payloads, branch precedence, baseBranchPush, whitespace merge-base, and ls-tree count" (28) | 1. `collectBranchDiff returns ok false when git rev-parse HEAD fails` (1)<br>2. `collectBranchDiff reads baseSha, headSha, and headRef from valid 40-hex and 64-hex pull_request event payloads` (9)<br>3. `collectBranchDiff ignores PR event payloads on non-pull_request events and falls back to origin/main on malformed event JSON` (9)<br>4. `collectBranchDiff resolves branch precedence across request, event, and env vars, rejects whitespace merge-base, and prevents tag-push spoofing of main` (9) |
| `AK-C6` | 690 | 721, 760, 831, 835, 836, 924 | 6 | "expandChangedPaths, glob provider sorting/links/cli-process exclusions, and detect()" (28) | 1. `expandChangedPaths expands renames and glob provider handles undefined config.affected safely` (8)<br>2. `glob provider sorts rules, files, assets, and nonImportInputs and resolves bare and unmatched links` (14)<br>3. `glob provider seeds cli-process targets with unchanged default and explicit sourceDependencies so target identities reflect full source inputs` (6) |
| `AK-C7` | 943 | 1009, 1036, 1061, 1079, 1107 | 5 | "verified projects provider handles diamond + cyclic graphs, inputs sorting, detect(), and resolveProviders ordering" (18) | 1. `resolveProviders deduplicates explicit providers and sorts auto-detected providers deterministically by id` (4)<br>2. `projects provider detect checks configured affected.projects and affected handles undefined config.affected safely` (5)<br>3. `projects provider declines narrowed typecheck on cyclic diamond references and narrows independent projects with sorted targets, inputs, files, and reasons` (9) |
| `AK-C8` | 1175 | 1184, 1223, 1224, 1287, 1318, 1336, 1386, 1387, 1441, 1511, 1551, 1564, 1621, 1637 | 14 | "bootstrap critical parsing, heuristic conservativeCoverage, provider version, ownership merge, safety ledger, and fallback sorting" (47) | 1. `evaluateChangeModel filters and sorts valid bootstrap critical cases from partial or malformed bootstrap.json` (2)<br>2. `evaluateChangeModel handles provider version defaults, heuristic conservativeCoverage, empty claimed targets, distinct provider modelHash, and sorted uncovered fallbacks` (19)<br>3. `evaluateChangeModel merges provider ownership across prefixes, commands, verified typechecks, and target kinds` (5)<br>4. `evaluateChangeModel validates safety ledger reasons, sorts cacheQuarantines, avoids double-counting protected paths, and normalizes blank provider errors` (12)<br>5. `evaluateChangeModel forces full mode on single-file and mixed typecheck-only ownership while keeping ignorable docs files exempt` (9) |
| `AK-C9` | 1671 | 1684, 1713, 1714, 1775, 1789, 1820, 1836 | 7 | "covers all path categories, transitive reverse imports, populations, criticalModules, and narrowing fallbacks" (28) | 1. `selectMutationFromChangeModel classifies case-insensitive dependency, runtime, policy, fixture, test, and ADR paths` (2)<br>2. `selectMutationFromChangeModel partitions product vs operational populations, filters out-of-scope new files, and walks transitive reverse imports` (10)<br>3. `selectMutationFromChangeModel broadens with unknown-test-impact on tests targeting only new or removed files and excludes brand-new files from broadened existingFiles` (9)<br>4. `selectMutationFromChangeModel selects all existing files on broad lanes, emits default proved reason, and falls back when line maps are omitted` (7) |
| `AK-C10` | 1868 | 1869, 1891, 1898, 1927, 1959, 1990 | 6 | "hashCategoryInputs, sorted keys, Deno host version stub, computeTargetIdentities, computeModelHash, and canReuseSelectionModel" (20) | 1. `hashCategoryInputs matches categories case-insensitively, hashes order-independently, omits absent categories, and sorts keys` (6)<br>2. `resolveRuntimeIdentity reads stubbed globalThis.Deno version and omits nodeToolHostVersion` (6)<br>3. `computeTargetIdentities, computeModelHash, and canReuseSelectionModel sort inputs, omit absent test identities, and handle undefined evaluatedSha` (8) |
| `AK-C11` | 2122 | 2135, 2231, 2313, 2363, 2405, 2406, 2452, 2495, 2496, 2567, 2568, 2594, 2624, 2649 | 14 | "B1: stageQuality deduplicates argvs, handles full mode, commandless targets, empty docs-only, and loadGitTreesAndDiff reuse/oldPath" (32) | 1. `evaluateFullStageQuality deduplicates duplicate typecheck, test, and overlapping critical argvs to one execution each` (5)<br>2. `evaluateFullStageQuality ignores narrowed targets in full mode and still executes critical acceptance fresh` (6)<br>3. `evaluateFullStageQuality runs full tests for commandless targets and mixed test/typecheck-only ownership while keeping single-target and unchanged reverse-dependent typecheck-only cases narrow` (11)<br>4. `evaluateFullStageQuality falls back to default full commands on empty targets and reuses affectedModel only when base, head, and evaluatedSha match` (6)<br>5. `loadGitTreesAndDiff includes both oldPath and path in both rename directions while skipping non-renamed docs` (4) |
| `AK-C12` | 2717 | 2755, 2781, 2813, 2850, 2876, 2894, 2898, 2918 | 8 | "B2: runStageGate covers detached-HEAD GITHUB_REF without GITHUB_REF_NAME, non-push GITHUB_REF_NAME ignore, and enabled/affected matrix" (17) | 1. `runStageGate resolves detached-HEAD push branch from GITHUB_REF and blocks tag-push spoofing via GITHUB_REF_TYPE` (10)<br>2. `runStageGate ignores GITHUB_REF_NAME on detached non-push events` (1)<br>3. `runStageGate records full-mode receipt.affected across enabled/affected combinations and omits it in preCommit when affected is disabled` (6) |
| `AK-C13` | 2949 | 2978, 2979, 2997, 3028 | 4 | "B3: runG2TypecheckAndTests refuses an absent or empty typecheck list, falls back on empty testArgvs, and catches failures on secondary commands" (8) | 1. `runG2TypecheckAndTests refuses absent or empty typecheck command lists without falling back to a default command` (4)<br>2. `runG2TypecheckAndTests reports failure when a secondary typecheck command or secondary test command exits non-zero` (4) |

---

#### `test/affected.monorepo.test.ts` (12 prose comments; 81 expects)

Keep file path intact (`WRK-025`). Preserve C40 `GIT_BIN` (`execFileSync("which", ["git"])` at `:46`) and fake-moon stdin timeout guards (`:250, :267`) verbatim. Rewrite all 4 `describe` titles (`:234, :515, :583, :675`) to remove `Ticket 15 AC ...` citations per title-rewrite table above. *Comment-free cases left intact:* `:363` (7), `:516` (`test.each(3)`, 5), `:549` (`test.each(5)`, 4), `:676` (7).

##### Individual rows (3 tokens)

| Row | Line | # | First words | Class | Destination | Ticket 27 action |
|---|---:|---:|---|---|---|---|
| `MO-W1` | 1 (1–9) | 1 | "Ticket 15 end-to-end TDD & conformance tests for monorepo providers (`moon`, `nx`, `turbo`)…" | workaround | `.archgate/adrs/WRK-025-affected-monorepo-tool-contracts.md`; `Ticket 15` citation deleted (C6) | Delete JSDoc comment; keep file path |
| `MO-W2` | 99 | 1 | "Verbatim recorded JSON fixtures from real tool VERIFY runs (2026-12-08):" | workaround | `.archgate/adrs/WRK-025-affected-monorepo-tool-contracts.md` | Delete prose comment; keep file path |
| `MO-R1` | 670 | 1 | "scripts/standalone.ts lacks verified typecheck graph, so full typecheck fallback engages" | restates | Restates assertion `:671` inside single-behavior test `:584` (5 expects); expand `:584` title to `monorepo provider claims files inside project roots, passes outside files to TS provider, and falls back to full typecheck when outside files lack a verified graph` | Delete prose comment; expand `:584` title |

##### Per-case C10 split rows (9 tokens)

| Row | Case line | Comment lines | # | Existing title (expects) | Target split cases (subject, condition, outcome) |
|---|---:|---|---:|---|---|
| `MO-C1` | 235 | 341, 352 | 2 | "moon 2.4.3: replays project-graph + stdin query projects --affected, v2 query affected fallback, and --staged" (22) | 1. `moon provider replays moon 2.4.3 project-graph and stdin query projects --affected to select affected projects and reverse dependents` (15)<br>2. `moon provider falls back to v2 moon query affected --downstream deep with identical project selection` (3)<br>3. `moon provider supports --staged by passing staged changed paths over stdin` (4) |
| `MO-C2` | 434 | 502 | 1 | "turbo 2.11.14: replays turbo ls --filter --output=json + dry-run task graph, and falls back when turbo ls is absent" (10) | 1. `turbo provider replays turbo 2.11.14 ls --filter and dry-run task graph to select affected packages and reverse dependents` (7)<br>2. `turbo provider falls back to turbo run test --dry-run=json --filter when turbo ls is absent` (3) |
| `MO-C3` | 728 | 729, 761, 793 | 3 | "affected-name list alone without valid native graph cannot authorize narrowing for any tool dialect" (6) | 1. `nx provider forces full mode when nx show projects --affected succeeds but nx graph --file fails` (2)<br>2. `turbo provider forces full mode when turbo ls --filter succeeds but dry-run task graph fails` (2)<br>3. `moon provider forces full mode when query projects --affected succeeds but project-graph --json fails` (2) |
| `MO-C4` | 826 | 827, 865, 919 | 3 | "global/non-import triggers (moon other:true, nx sharedGlobals, turbo globalCacheInputs) and --staged on nx/turbo force full" (15) | 1. `moon provider forces full mode when affected query reports other true` (3)<br>2. `nx provider forces full mode on sharedGlobals matches and on --staged` (6)<br>3. `turbo provider forces full mode on globalCacheInputs.files matches and on --staged` (6) |

---

#### `test/affected.monorepo.unit.test.ts` (108 prose comments; 297 expects)

Rewrite 4 origin-phrased `describe` titles (`:1507, :2241, :3267, :3656`) and 5 comment-free origin test titles (`:2342, :2382, :2751, :3475, :3971`) per title-rewrite table above. *Other comment-free cases left intact:* `:93` (4), `:126` (5), `:152` (16), `:637` (6), `:878` (6).

##### Individual rows (2 tokens)

| Row | Line | # | First words | Class | Destination | Ticket 27 action |
|---|---:|---:|---|---|---|---|
| `MU-N1` | 56 | 1 | "Candidate tsconfig evidence for the compiler projects these fixtures declare (`composite` proves the edge)." | name | Rename `compilerProjectsReadBlob` (`:57`) to `compositeTsconfigReadBlob` (0 collisions) | Rename helper and call sites; delete JSDoc |
| `MU-R1` | 2327 | 1 | "Even with `projects` AND a custom verifier claiming `packages/core/index.ts`, moon's unavailable typecheck forces full fallback!" | restates | Restates test title `:2242` (5 expects); `Finding 1:` removed from `:2242` title per title-rewrite table | Delete prose comment; rewrite `:2242` title |

##### Per-case C10 split rows (106 tokens)

| Row | Case line | Comment lines | # | Existing title (expects) | Target split cases (subject, condition, outcome) |
|---|---:|---|---:|---|---|
| `MU-C1` | 181 | 193 | 1 | "isForbiddenMonorepoRunnerArgv handles launchers, paths, flags, Windows extensions, and allowed commands" (16) | 1. `isForbiddenMonorepoRunnerArgv rejects monorepo runner launchers, paths, flags, and Windows extensions` (10)<br>2. `isForbiddenMonorepoRunnerArgv permits direct test/typecheck runners and non-launcher argument positions` (6) |
| `MU-C2` | 204 | 257 | 1 | "runMonorepoTool handles ENOENT, exit 127, other exec errors, non-zero exits, stderr fallback, allowNonZero, and signal status" (8) | 1. `runMonorepoTool classifies ENOENT, exit 127, other exec errors, non-zero exits, and stderr fallbacks` (6)<br>2. `runMonorepoTool maps signal-killed child status null under allowNonZero to status 1 and reports exec overflow` (2) |
| `MU-C3` | 305 | 431 | 1 | "evaluateMonorepoGraph covers diamond+cycle closure, deletes/renames, extraInputs/runtimeAssets/nonImportInputs, config fallbacks, over-selection, and typecheck unavailable" (14; note `WRK-007:22` cites this pre-split title) | 1. `evaluateMonorepoGraph closes diamond and cyclic graphs, handles deletes/renames, merges extra/runtime/non-import inputs, and tolerates conservative over-selection` (12)<br>2. `evaluateMonorepoGraph disables target typecheck commands when compilerGraphVerified is false even if typecheck argv is configured` (2) |
| `MU-C4` | 449 | 552, 569, 599, 612 | 4 | "evaluateMonorepoGraph fails closed on all invalid graph, ownership, and SUP-008 invariants" (20) | 1. `evaluateMonorepoGraph fails closed on invalid graph roots, missing reverse dependents, and forbidden test runners` (15)<br>2. `evaluateMonorepoGraph fails closed when a tool over-selects an extra project without including that project's reverse dependent` (1)<br>3. `evaluateMonorepoGraph rejects forbidden monorepo runners on typecheck argv as well as test argv` (2)<br>4. `evaluateMonorepoGraph fails closed on missing test argv and reports missing typecheck project ids in alphabetical order` (2) |
| `MU-C5` | 653 | 726, 744 | 2 | "rejects malformed moon project-graph, malformed affected responses, source mismatch, and moon.yml changes" (4) | 1. `moonProvider rejects malformed project-graph, malformed affected responses, and project source mismatches` (2)<br>2. `moonProvider forces full via globalTriggerReason on project-level moon.yml changes` (1)<br>3. `moonProvider parses v1 query responses cleanly when options.affected.projects is omitted` (1) |
| `MU-C6` | 789 | 811, 815, 833, 849, 854 | 5 | "handles externalNodes, self-edges, implicitDependencies, empty changed, object fileset namedInputs, and project.json" (8) | 1. `nxProvider handles self-edges, implicitDependencies, and skips show projects when changed paths are empty` (3)<br>2. `nxProvider tolerates externalNodes and non-matching object fileset namedInputs while triggering global full on matching namedInputs or project.json` (3)<br>3. `nxProvider fails closed on non-object or malformed nx.json` (2) |
| `MU-C7` | 1021 | 1028, 1072, 1084, 1096 | 4 | "detects turbo.json and turbo.jsonc, reads base package.json fallback, handles external task inputs and turbo.jsonc" (10) | 1. `turboProvider detects turbo.json and turbo.jsonc and reads base package.json reverse edges even when dry-run omits dependencies` (5)<br>2. `turboProvider triggers full on matching globalDependencies and package-level turbo.json/turbo.jsonc changes` (2)<br>3. `turboProvider fails closed on invalid turbo.jsonc and allows unaffected workspace packages with no tasks` (3) |
| `MU-C8` | 1146 | 1151, 1171, 1187, 1275 | 4 | "rejects malformed turbo ls, dry-run, path mismatch, empty tasks, missing dependent package, and bad package.json" (5) | 1. `turboProvider rejects unsafe git refs, malformed turbo ls output, and ls vs dry-run path mismatches` (3)<br>2. `turboProvider rejects malformed dry-run payloads, empty tasks, unknown dependent packages, and invalid package.json` (2) |
| `MU-C9` | 1320 | 1376, 1388, 1403, 1424, 1447, 1466, 1477 | 7 | "skips language provider when monorepo claims 100% of files, forwards partial cross-boundary renames, and does not filter when monorepo fails" (18) | 1. `evaluateChangeModel skips downstream TS provider when moon claims 100% of changed files and forwards cross-boundary renames` (6)<br>2. `evaluateChangeModel leaves changedFiles unfiltered on monorepo failure, preserves detailed provider-missing messages, and wraps generic failures` (7)<br>3. `evaluateChangeModel invokes downstream language providers on empty diffs and fires affected.links while skipping ordinary glob rules for monorepo-claimed files` (5) |
| `MU-C10` | 1508 | 1509, 1537, 1569, 1598, 1601, 1627 | 6 | "monorepoShared: colon-in-middle root, .exe middle regex, ordered error determinism, 3-way typecheck.projects match, 2-hop transitive chain, sorting & optional fields" (16) | 1. `monorepoShared accepts colon-in-middle roots, leaves mid-token .exe intact, and matches typecheck.projects by namespaced id, bare id, or trailing-slash root` (8)<br>2. `monorepoShared propagates 2-hop transitive chains and unsorted startIds in deterministic alphabetical order and reports errors deterministically` (8) |
| `MU-C11` | 1687 | 1697, 1709, 1719, 1734, 1749, 1782, 1793 | 7 | "moonProvider: individual missing graph fields, independent node.dependencies vs graph.edges, first other=true, upstream reasons, v1-only without v2 fallback, missing source & unknown id" (7) | 1. `moonProvider rejects missing graph, data, nodes, and edges fields individually` (1)<br>2. `moonProvider enforces node.dependencies edges and graph.edges edges independently` (2)<br>3. `moonProvider succeeds on v1 without invoking v2, preserves upstream reasons, catches unknown ids, and selects the first other=true project deterministically` (4) |
| `MU-C12` | 1815 | 1841, 1872, 1883, 1894, 1913 | 5 | "nxProvider: distinct dependency vs implicitDependency enforcement, missing nodes/deps individually, string vs object namedInputs, and tempDir cleanup" (7) | 1. `nxProvider rejects missing graph.nodes and missing graph.dependencies individually` (2)<br>2. `nxProvider enforces graph.dependencies and implicitDependencies edges independently` (2)<br>3. `nxProvider handles string workspaceRoot namedInputs, ignores malformed entries, and cleans up temp graph directories in finally` (3) |
| `MU-C13` | 1918 | 1936, 1969, 1983, 1997, 2030, 2042, 2054, 2066, 2078, 2090, 2102, 2190, 2207 | 13 | "turboProvider: individual missing fields, independent dependency/dependent/package.json edges, head-only package.json, non-object package.json, empty-affected dry-run, globalFiles-only trigger, and lsAll/lsAffected validation" (16) | 1. `turboProvider rejects missing task/dry-run fields, non-zero turbo ls exits, and lsAll vs lsAffected path mismatches` (4)<br>2. `turboProvider fails closed on empty fullDry.tasks for changed files, accepts empty diffs and valid outside-file fallthrough, and enforces lsAll package coverage` (6)<br>3. `turboProvider triggers full on globalCacheInputs.files alone and package-level turbo.json, enforces task.dependencies/dependents/head-only package.json edges independently, and filters non-string globalDependencies` (6) |
| `MU-C14` | 2443 | 2485, 2510, 2533, 2564 | 4 | "Finding 4: Turborepo runs unfiltered dry-run, normalizes $TURBO_ROOT$ globalDependencies, strips JSONC comments, and fails closed on unreadable package.json" (6) | 1. `turboProvider runs unfiltered dry-run to catch external task inputs even when turbo ls --filter returns empty and checks omitted changed projects` (3)<br>2. `turboProvider normalizes $TURBO_ROOT$ and ./ globalDependencies in JSONC turbo.jsonc and rejects negations, unsupported $ tokens, and missing or non-object package.json` (3) |
| `MU-C15` | 2594 | 2638, 2654, 2679, 2693, 2723, 2745 | 6 | "Finding 5: Nx extracts {workspaceRoot} inputs from targetDefaults, top-level implicitDependencies, and project-level namedInputs/targets.*.inputs" (10) | 1. `nxProvider triggers global full on targetDefaults and top-level wildcard implicitDependencies and maps project-targeted implicitDependencies to extraInputs` (4)<br>2. `nxProvider maps project-level namedInputs and target inputs to extraInputs, fails closed on negated or dynamic {workspaceRoot} patterns, and uses force rmSync cleanup` (6) |
| `MU-C16` | 2798 | 2799, 2827, 2844, 2852, 2867 | 5 | "Finding 7 + polish: cli-process/bootstrap-process monorepo targets react to non-test src/** (and sourceDependencies), WORKTREE ref rejected, and glob dedup preserves links" (10) | 1. `isSafeGitRevision rejects WORKTREE` (1)<br>2. `evaluateMonorepoGraph marks cli-process targets affected on non-test src/** changes, fails closed if omitted, and honors bootstrap-process sourceDependencies` (8)<br>3. `evaluateChangeModel avoids duplicating monorepo-claimed files in ordinary glob rules while keeping affected.links active` (1) |
| `MU-C17` | 2922 | 2923, 2961, 3037, 3109, 3121, 3136, 3147, 3180, 3218 | 9 | "Round 2 Stryker mutant killers: launcher state resets, workspace config patterns, process targets, multi-monorepo precedence, nx implicitDeps, and turbo JSONC edge cases" (17) | 1. `isForbiddenMonorepoRunnerArgv resets launcher state across flags, subcommands, and extensions` (2)<br>2. `evaluateMonorepoGraph matches all six workspace config patterns and filters process-target exclusions and transitive dep files` (6)<br>3. `evaluateChangeModel enforces multi-monorepo precedence across full claim, partial claim, and empty diff` (5)<br>4. `nxProvider handles multi-pattern implicitDependencies and candidateFiles extraInputs, and turboProvider preserves // inside JSONC strings while rejecting malformed globalDependencies` (4) |
| `MU-C18` | 3268 | 3288, 3315, 3388, 3427 | 4 | "Round-2 Finding 1: monorepo non-root claims (cli-process / extraInputs) fall through to downstream ts/projects and do not falsely verify typecheck scope" (13) | 1. `evaluateMonorepoGraph keeps rootClaimed restricted to root-owned files while retaining non-root claims in claimed` (2)<br>2. `evaluateChangeModel falls through non-root cli-process claims to downstream ts and triggers typecheckFallback when outside moon roots` (5)<br>3. `evaluateChangeModel allows projects provider to verify non-root files when moon has empty rootClaimed and unavailable typecheck` (3)<br>4. `evaluateChangeModel falls through Nx extraInputs outside project roots to downstream ts` (3) |
| `MU-C19` | 3561 | 3574, 3604, 3634 | 3 | "Round-2 Finding 3 + polish: turbo ls fallback fails closed on packages lacking task directory, and stripJsoncComments separates adjacent tokens with space" (3) | 1. `turboProvider fails closed when a package in fullDry.packages or filteredDry.packages lacks any task directory entry` (2)<br>2. `stripJsoncComments replaces comments with spaces so adjacent tokens do not paste into valid JSON` (1) |
| `MU-C20` | 3657 | 3693, 3708, 3721, 3734, 3763, 3792, 3805, 3829 | 8 | "B1: case-variant Nx.json / Turbo.json read exact matched blob, unreadable config fails closed, and dual turbo.json+turbo.jsonc rejects" (17) | 1. `nxProvider reads exact case-variant Nx.json blobs and fails closed on unreadable, empty, or case-colliding nx.json files` (10)<br>2. `turboProvider reads exact case-variant Turbo.json blobs and fails closed on unreadable, empty, or simultaneous turbo.json and turbo.jsonc files` (7) |
| `MU-C21` | 3860 | 3922, 3938 | 2 | "B2: rejects unsupported glob syntax, bare {workspaceRoot}, {projectRoot}/.. traversal, and nx.json extends" (3) | 1. `nxProvider rejects unsupported glob syntax, bare {workspaceRoot}, {projectRoot}/.. traversal, and nx.json extends while accepting double-dot filenames and literal parentheses` (2)<br>2. `turboProvider rejects unsupported glob syntax in globalDependencies` (1) |
| `MU-C22` | 4061 | 4117 | 1 | "B4: parseTurboTask rejects root/escaping/absolute/empty inputs and isSafeGitRevision rejects '..' and braces" (9) | 1. `parseTurboTask rejects root, escaping, absolute, and empty inputs and isSafeGitRevision rejects .. and braces` (8)<br>2. `turboProvider keeps intra-project colon-in-middle task inputs out of extraInputs while recording external ../../shared inputs` (1) |
| `MU-C23` | 4146 | 4147, 4173, 4205, 4247 | 4 | "NB1, NB2, NB4: moon v2 config formats + meta.env trigger, turbo.jsonc trailing commas, and root tsconfig*.json workspace inputs" (6) | 1. `moonProvider triggers full on moon v2 config formats and non-empty meta.env while ignoring empty meta.env arrays or objects` (3)<br>2. `turboProvider strips trailing commas in turbo.jsonc while preserving comma-brace strings` (2)<br>3. `evaluateMonorepoGraph includes root tsconfig*.json files in target nonImportInputs while excluding unrelated nested configs` (1) |

---

#### `test/fixtures/elixirXref.ts` (7 prose comments; 0 expects)

Under C49, all 7 capture-metadata JSDoc comments move to sibling `test/fixtures/MANIFEST.json` (schema in *What Tickets 25, 26, 27, 32, and 33 do* #6), while all exported constants and values in `test/fixtures/elixirXref.ts` stay unchanged for its 3 importers (`test/affected.elixir.test.ts:21`, `test/affected.elixir.unit.test.ts:15`, `test/doctor.elixir.test.ts:12`).

##### Individual rows (7 tokens)

| Row | Line | # | First words | Class | Destination | Ticket 27 action |
|---|---:|---:|---|---|---|---|
| `EF-M1` | 1 (1–14) | 1 | "Recorded real Elixir/Mix tool outputs committed as a TypeScript fixture…" | fixture-metadata | `test/fixtures/MANIFEST.json` (`elixir_version`, `erlang_otp_version`, `command`, `capture_environment`, `schema`, `lx_adoption_milestone`); `(spec §Testing Decisions, Ticket 16)` deleted (C6) | Create `test/fixtures/MANIFEST.json`; delete JSDoc |
| `EF-M2` | 27 | 1 | "Exact `mix xref graph --format json --output -` stdout recorded from Elixir 1.20.5 on our three-app umbrella fixture." | fixture-metadata | `test/fixtures/MANIFEST.json` (`fixtures.RECORDED_UMBRELLA_XREF_JSON`) | Move metadata to `MANIFEST.json`; delete JSDoc |
| `EF-M3` | 31 | 1 | "Uncompiled `mix xref graph --format json --output -` output with Mix compile banners preceding the recorded JSON." | fixture-metadata | `test/fixtures/MANIFEST.json` (`fixtures.RECORDED_UNCOMPILED_UMBRELLA_XREF_STDOUT`) | Move metadata to `MANIFEST.json`; delete JSDoc |
| `EF-M4` | 45 | 1 | "Recorded two-app umbrella graph (`core` <- `web`) with `lib/core/calc.ex` -> `lib/web/handler.ex`." | fixture-metadata | `test/fixtures/MANIFEST.json` (`fixtures.RECORDED_TWO_APP_XREF_JSON`) | Move metadata to `MANIFEST.json`; delete JSDoc |
| `EF-M5` | 48 | 1 | "Miss-fixture graph: removes the `lib/web/handler.ex -> lib/core/calc.ex` edge from the two-app graph." | fixture-metadata | `test/fixtures/MANIFEST.json` (`fixtures.RECORDED_TWO_APP_XREF_EDGE_REMOVED_JSON`) | Move metadata to `MANIFEST.json`; delete JSDoc |
| `EF-M6` | 51 | 1 | "Recorded single-app (non-umbrella) `mix xref graph --format json --output -` output." | fixture-metadata | `test/fixtures/MANIFEST.json` (`fixtures.RECORDED_SINGLE_APP_XREF_JSON`) | Move metadata to `MANIFEST.json`; delete JSDoc |
| `EF-M7` | 55 | 1 | "Umbrella fixture files (`core` <- `web`, plus independent `billing` and process-mediated tests)." | fixture-metadata | `test/fixtures/MANIFEST.json` (`fixtures.UMBRELLA_FIXTURE_FILES`) | Move metadata to `MANIFEST.json`; delete JSDoc |

---

### Ticket 32 — Vault, skills, harness, and codegraph (9 files; 228 prose comments; 1,445 expects)

#### `test/codegraph.doctor.test.ts` (25 prose comments; 195 expects)

*Describe rewrite:* `:294` drops `Ticket 31 — `. *Comment-free cases left intact (3 cases, 20 expects):* `:295` (10), `:331` (7), `:486` (3). *Comment-free title rewrites (4 cases, 42 expects):* `:639` (14), `:755` (7), `:821` (12), `:882` (9) drop `Finding N:` / `Finding 3 & nit:` per title-rewrite table above. Keep C40 `shortUnixPath` (`/tmp/cg-` at `:211–216`) verbatim.

##### Per-case C10 split rows (25 tokens)

| Row | Case line | Comment lines | # | Existing title (expects) | Target split cases (subject, condition, outcome) |
|---|---:|---|---:|---|---|
| `CGD-C1` | 348 | 349, 368, 387 | 3 | "warns without failing on wrong executable version, failed MCP connection, missing/stale index, and daemon/cross-project conflicts" (12) | 1. `doctor warns and skips serve --mcp when codegraph version mismatches lock or index is missing` (5)<br>2. `doctor warns with exit 0 when pinned codegraph fails the MCP stdio probe` (2)<br>3. `doctor warns on stale index mtime and commit, existing daemon artifacts, and ambient daemon env conflict` (5) |
| `CGD-C2` | 416 | 436 | 1 | "warns on misconfigured MCP config (npx/cross-project/missing opt-outs/missing ignores) without ever spawning npx or repairing files" (7) | 1. `doctor warns on tampered npx MCP config, cross-project args, missing opt-outs, and missing gitignore entries` (4)<br>2. `doctor never spawns tampered npx commands or mutates MCP config and gitignore on misconfigured repos` (3) |
| `CGD-C3` | 442 | 471 | 1 | "warns on symlinked index/config, multiple host configs, wrong lock pin, and JSON-RPC probe errors" (8) | 1. `doctor warns on symlinked index or config, multiple host MCP configs, and mismatched lock pin` (6)<br>2. `probeCodegraphMcpSession rejects invalid JSON-RPC responses and non-zero exits cleanly` (2) |
| `CGD-C4` | 504 | 505, 537, 555, 584, 612 | 5 | "covers missing lock pin, missing host config, symlinked config/.gitignore, daemon env override, age/.git/index staleness, nested .codegraph-wsl, and unclean shutdown" (21) | 1. `doctor warns on missing lock pin, symlinked .gitignore, CODEGRAPH_DAEMON_SOCKET override, and age-stale nested .codegraph-wsl index` (7)<br>2. `doctor warns cleanly when pinned codegraph exits uncleanly on MCP probe shutdown` (2)<br>3. `doctor warns when lock pin lacks a host MCP config, .mcp.json is symlinked, or .git/index is newer than graph db` (6)<br>4. `probeCodegraphMcpSession handles ENOBUFS overflow, non-string JSON-RPC errors, mismatched response ids, and timeout` (4)<br>5. `inspectCodegraphDoctor reads meta.json commit field, ignores symlinks inside .codegraph, and bounds nested directory depth` (2) |
| `CGD-C5` | 916 | 924, 939, 963, 984, 1015, 1125, 1155, 1250, 1251, 1355, 1370, 1386, 1418 | 13 | "covers exact probe, version, index depth/mtime/boundary, and doctor return-field contracts" (74) | 1. `inspectCodegraphDoctor returns configured false and empty warnings on a clean unconfigured repo` (2)<br>2. `inspectCodegraphDoctor returns configured true with anomaly warnings when .mcp.json is unreadable or symlinked without a lock pin` (5)<br>3. `inspectCodegraphDoctor reports every issue when two host configs share the same command and one is invalid` (4)<br>4. `inspectCodegraphDoctor ignores sibling opencode.json without codegraph and skips lock checks when lock is undefined` (7)<br>5. `inspectCodegraphDoctor enforces version regex boundaries and skips serve --mcp on mismatched, unparseable, failed, or timed-out --version` (17)<br>6. `inspectCodegraphDoctor treats --version stdout exceeding DEFAULT_PROBE_MAX_BYTES as ENOBUFS and skips serve --mcp` (5)<br>7. `probeCodegraphMcpSession enforces default env and timeout, detached ownership, and non-matching or malformed JSON-RPC replies` (19)<br>8. `inspectCodegraphDoctor enforces depth-4 walk bounds, daemon.pid directory exclusion, newest-mtime precedence, and 7-day staleness boundaries` (5)<br>9. `inspectCodegraphDoctor flags mismatched headSha on fresh meta.json without masking empty commit metadata` (1)<br>10. `inspectCodegraphDoctor walks index metadata in deterministic sorted order so meta.json precedes index.json` (1)<br>11. `inspectCodegraphDoctor parses metadata files up to 65,536 bytes and skips 65,537-byte files` (4)<br>12. `doctor omits codegraph gate from receipt on unconfigured repos and handles git rev-parse boundary errors` (4) |
| `CGD-C6` | 1460 | 1495, 1503 | 2 | "B-1: doctor probes codegraph with clearEnv=true and strict allowlisted env while still warning on ambient conflicts" (11) | 1. `doctor continues warning on ambient daemon and watch conflicts when probing with cleared env` (7; `:1460–1502`)<br>2. `doctor passes clearEnv true and strictly allowlisted plus opt-out env to both --version and serve --mcp probes` (4; `:1503–1513`) |

---

#### `test/codegraph.init.test.ts` (8 prose comments; 61 expects)

*Describe rewrite:* `:93` drops `Ticket 31 — `. *Comment-free case left intact:* `:94` (6 expects).

##### Per-case C10 split rows (8 tokens)

| Row | Case line | Comment lines | # | Existing title (expects) | Target split cases (subject, condition, outcome) |
|---|---:|---|---:|---|---|
| `CGI-C1` | 108 | 156 | 1 | "writes only %s host MCP config and root ignores, stays byte-stable, and never spawns installers" (`test.each`, 11) | 1. `init --codegraph-harness %s writes only the selected host MCP config and root ignores without spawning installers` (9)<br>2. `re-running init --codegraph-harness %s produces zero diff and stays byte-stable` (2) |
| `CGI-C2` | 166 | 190, 211 | 2 | "diffs and refuses modified MCP configs and existing .gitignore; --force merges preserving sibling servers and user instructions" (19) | 1. `init --codegraph-harness diffs and refuses modified MCP configs and existing .gitignore without --force` (9)<br>2. `init --codegraph-harness --force merges codegraph alongside sibling MCP servers and preserves user text` (7)<br>3. `init --codegraph-harness diffs and refuses a subsequently hand-edited codegraph entry` (3) |
| `CGI-C3` | 220 | 229, 240, 257, 265, 290 | 5 | "supports explicit independently provisioned --codegraph-bin and refuses installers, invalid flags, malformed configs, opencode.jsonc, and symlinks" (25) | 1. `init --codegraph-harness accepts an explicit independently provisioned --codegraph-bin` (2)<br>2. `init rejects npx or installer binaries and orphan --codegraph-bin without a harness` (5)<br>3. `init rejects unknown or duplicate harness flags and missing or duplicate --codegraph-bin with exit 2` (4)<br>4. `init refuses malformed existing MCP config even with --force` (3)<br>5. `init --codegraph-harness opencode refuses whenever opencode.jsonc exists even with --force` (7)<br>6. `init refuses symlinks at the selected host MCP config, opencode.jsonc, or .gitignore even with --force` (4) |

---

#### `test/codegraph.smoke.test.ts` (9 prose comments; 42 expects)

*Describe rewrite:* `:152` drops `Ticket 31 — `. *Comment-free case left intact:* `:244` (8 expects). Per C48, this mixed-tier file stays in place (real pinned Deno subprocess case remains here); preserve C40 `execFileSync(denoBin, ..., { timeout: 30_000 })` at `:478–510` verbatim.

##### Per-case C10 split rows (9 tokens)

| Row | Case line | Comment lines | # | Existing title (expects) | Target split cases (subject, condition, outcome) |
|---|---:|---|---:|---|---|
| `CGS-C1` | 153 | 165, 235, 239 | 3 | "fake executable records exact MCP argv and all four opt-outs, performs ignored index write, shuts down cleanly, and leaves edited instructions/configs untouched" (17) | 1. `codegraph smoke probe records exact MCP argv and all four opt-out env vars and shuts down cleanly` (13)<br>2. `codegraph smoke index write stays untracked and ignored in git status` (2)<br>3. `codegraph smoke probe leaves edited instruction files and unselected host configs untouched byte-for-byte` (2) |
| `CGS-C2` | 272 | 273, 282, 313, 351 | 4 | "CodeGraph never participates in G4, G8, G12, change-scope selection, pre-commit, merge-ready, or release archives" (11) | 1. `src/gates and src/merge-ready.ts neither import nor invoke codegraph` (2)<br>2. `computeScope and G4 protect MCP configs and .gitignore on ticket branches without invoking codegraph` (2)<br>3. `gate runner G12 and G4 never invoke codegraph when .mcp.json and .codegraph exist` (5)<br>4. `release archive assembly redistributes no CodeGraph bundle, MCP config, or .codegraph artifacts` (2) |
| `CGS-C3` | 376 | 423, 464 | 2 | "B-1 process seam: spawned codegraph subprocess runs with cleared environment under both Node and real Deno hosts" (6) | 1. `nodeHost strips dirty parent process.env and options.env when spawning codegraph with clearEnv true` (3)<br>2. `pinned Deno host strips dirty parent and options env via Deno.Command clearEnv true` (3; keep `execFileSync` `timeout: 30_000`) |

---

#### `test/codegraph.test.ts` (47 prose comments; 231 expects)

*Describe rewrite:* `:19` drops `Ticket 31 — `. *Comment-free cases left intact (3 cases, 28 expects):* `:20` (17), `:58` (5), `:78` (6).

##### Per-case C10 split rows (47 tokens)

| Row | Case line | Comment lines | # | Existing title (expects) | Target split cases (subject, condition, outcome) |
|---|---:|---|---:|---|---|
| `CG-C1` | 173 | 202, 221, 225 | 3 | "renders, merges, preserves sibling servers, and validates Claude .mcp.json dialect" (12) | 1. `renderClaudeMcpConfig and inspectClaudeMcpConfig render and validate a clean Claude .mcp.json` (5)<br>2. `mergeClaudeMcpConfig preserves sibling MCP servers and stays byte-stable on re-merge` (4)<br>3. `mergeClaudeMcpConfig refuses malformed JSON or non-object mcpServers` (2)<br>4. `inspectClaudeMcpConfig rejects wrong Claude dialect fields such as array command or missing stdio type` (1) |
| `CG-C2` | 241 | 265, 269, 279 | 3 | "renders, merges alongside Codex skills sections, and validates .codex/config.toml dialect" (12) | 1. `renderCodexMcpConfig and mergeCodexMcpConfig render and merge alongside Codex skills sections` (9)<br>2. `mergeCodexMcpConfig stays byte-stable on re-merge while preserving comments and formatting` (1)<br>3. `inspectCodexMcpConfig parses inline table env syntax accurately in hand-written Codex TOML` (1)<br>4. `inspectCodexMcpConfig detects tampered Codex config missing opt-outs or using npx` (1) |
| `CG-C3` | 286 | 313, 320, 348 | 3 | "renders, merges alongside OpenCode skills config, and validates opencode.json / opencode.jsonc dialect" (9) | 1. `renderOpenCodeMcpConfig and mergeOpenCodeMcpConfig render and merge alongside OpenCode skills config` (4)<br>2. `mergeOpenCodeMcpConfig stays byte-stable on re-merge` (1)<br>3. `inspectOpenCodeMcpConfig validates JSONC opencode.jsonc with comments and trailing commas` (1)<br>4. `inspectOpenCodeMcpConfig rejects wrong OpenCode dialect fields such as Claude env or enabled false` (3) |
| `CG-C4` | 365 | 374, 381, 386, 389 | 4 | "merges and validates root .gitignore entries byte-stably including CRLF and negations" (14) | 1. `mergeCodegraphGitignore appends required root ignores and stays byte-stable on re-merge` (5)<br>2. `mergeCodegraphGitignore preserves CRLF line endings and existing user lines` (2)<br>3. `mergeCodegraphGitignore appends only the missing entry when one ignore is already present` (2)<br>4. `inspectCodegraphGitignore detects negation rules that un-ignore .codegraph` (1)<br>5. `mergeCodegraphGitignore and inspectCodegraphGitignore handle empty files, missing trailing newlines, and unanchored entries` (4) |
| `CG-C5` | 400 | 403, 428, 469, 496 | 4 | "handles malformed and edge-case Claude, OpenCode, and Codex MCP configs deterministically" (20) | 1. `inspectClaudeMcpConfig rejects non-object containers, invalid command/args/env, and extra fields` (8)<br>2. `inspectOpenCodeMcpConfig and mergeOpenCodeMcpConfig handle malformed JSONC, non-object containers, missing $schema, and block comments` (7)<br>3. `inspectCodexMcpConfig handles single quotes, escapes, multiline args, dotted env keys, and array tables` (2)<br>4. `inspectCodexMcpConfig rejects invalid Codex TOML syntax and malformed fields` (3) |
| `CG-C6` | 525 | 526, 557, 571, 642, 683, 736, 774, 795, 819, 840 | 10 | "hardens executable validation, probe env scrubbing, JSONC literals, OpenCode $schema, and Codex TOML edge cases" (41) | 1. `validateCodegraphExecutable rejects dot-segments, trailing slashes, expanded launchers, and non-codegraph paths` (3)<br>2. `buildCodegraphProbeEnv scrubs CODEGRAPH_DAEMON_INTERNAL and CODEGRAPH_FORCE_WATCH` (3)<br>3. `inspectCodexMcpConfig and mergeCodexMcpConfig handle quoted TOML headers and multiline string delimiters accurately` (7)<br>4. `inspectCodexMcpConfig and mergeCodexMcpConfig fail closed on root dotted keys, inline tables, duplicate headers, and duplicate env keys` (3)<br>5. `inspectCodexMcpConfig scans structured inline mcp_servers keys with Unicode escapes and dotted keys without false positives` (10)<br>6. `inspectCodexMcpConfig and mergeCodexMcpConfig reject duplicate or reopened mcp_servers.codegraph.env tables` (3)<br>7. `inspectCodexMcpConfig and mergeCodexMcpConfig decode and replace Unicode-escaped codegraph table headers` (6)<br>8. `inspectCodexMcpConfig ignores fake table headers inside multiline strings and triple quotes inside single-line strings` (1)<br>9. `stripJsonc preserves comment and comma sequences inside string literals and separates tokens around block comments` (1)<br>10. `mergeOpenCodeMcpConfig replaces empty or non-string $schema with the default schema URL` (4) |
| `CG-C7` | 853 | 856, 875, 880, 907, 1002, 1033, 1113, 1173, 1189, 1210, 1220, 1240, 1256, 1282, 1315, 1328, 1371, 1391, 1400 | 19 | "covers exact boundary contracts for launcher validation, JSONC/host merging, Codex TOML parsing, and gitignore normalization" (87) | 1. `validateCodegraphExecutable distinguishes error classes and accepts relative codegraph-variant paths` (11)<br>2. `buildCodegraphProbeEnv omits undefined keys from the returned env object` (2)<br>3. `validateCodegraphLaunch validates each argv slot and distinguishes missing vs mismatched opt-out env vars` (3)<br>4. `mergeClaudeMcpConfig and mergeOpenCodeMcpConfig handle already-matched configs, non-object containers, and rejected comments` (12)<br>5. `stripJsonc handles trailing commas inside path literals, edge-case comment endings, escaped quotes, and unclosed strings` (3)<br>6. `inspectClaudeMcpConfig and inspectOpenCodeMcpConfig handle missing root keys, invalid env values, and mixed-type arrays` (9)<br>7. `inspectCodexMcpConfig handles escapes, single quotes, empty tokens, multiline inline env, and unsorted keys` (6)<br>8. `inspectCodexMcpConfig preserves commas, equals, and hashes inside single-quoted multiline args and inline env` (1)<br>9. `inspectCodexMcpConfig strips only a leading BOM and preserves interior U+FEFF inside path values` (2)<br>10. `inspectCodexMcpConfig and mergeCodexMcpConfig fail closed on malformed TOML outside mcp_servers.codegraph` (2)<br>11. `inspectCodexMcpConfig handles escaped quotes, escaped backslashes, and empty basic strings in args` (6)<br>12. `inspectCodexMcpConfig rejects subtables under mcp_servers.codegraph and mcp_servers.codegraph.env` (2)<br>13. `inspectCodexMcpConfig handles single-character keys, whitespace-padded empty arrays, extra subtables, and dotted keys` (7)<br>14. `inspectCodexMcpConfig suppresses launch validation cascade when only command or only args is missing` (4)<br>15. `inspectCodexMcpConfig suppresses missing-field cascade when TOML syntax is invalid` (2)<br>16. `inspectCodexMcpConfig rejects malformed TOML tokens and assignments` (1)<br>17. `mergeCodexMcpConfig replaces the sole mcp_servers.codegraph section when no other sections exist` (3)<br>18. `mergeCodexMcpConfig preserves CRLF line endings when merging into a CRLF Codex config` (4)<br>19. `inspectCodegraphGitignore rejects leading-space and repeated-slash entries as invalid ignores` (7) |
| `CG-C8` | 1416 | 1486 | 1 | "B-1: buildCodegraphProbeEnv enforces a strict OS/runtime allowlist and strips daemon overrides, secrets, and runtime-hijack env vars" (8) | 1. `buildCodegraphProbeEnv forwards only allowlisted OS/runtime variables and strips daemon overrides, secrets, and hijack vars` (2)<br>2. `buildCodegraphProbeEnv omits undefined and empty-string allowlisted variables` (6) |

---

#### `test/harness.test.ts` (24 prose comments; 249 expects)

*Comment-free cases left intact (11 cases, 100 expects):* `:153` (6), `:162` (12), `:217` (10), `:241` (6), `:272` (9), `:301` (11), `:430` (16), `:738` (10), `:791` (10), `:971` (4), `:990` (6). Preserve C40 `/tmp/sm-sock-` (`:1404`) verbatim.

##### Per-case C10 split rows (24 tokens)

| Row | Case line | Comment lines | # | Existing title (expects) | Target split cases (subject, condition, outcome) |
|---|---:|---|---:|---|---|
| `HR-C1` | 486 | 512, 522 | 2 | "resolveOnDiskSkillsDir checks skill-dir and SKILL.md symlinks, rejects traversal/implement-spec, and rejects missing trees" (11) | 1. `resolveOnDiskSkillsDir resolves canonical skills and rejects path traversal and implement-spec` (7)<br>2. `resolveOnDiskSkillsDir fails closed on symlinked skill directories and symlinked SKILL.md files` (2)<br>3. `resolveOnDiskSkillsDir fails closed on missing or symlinked skills directories` (2) |
| `HR-C2` | 530 | 695 | 1 | "buildCodexConfigToml strips BOM, handles strings/arrays/escapes, preserves unrelated tables byte-identically, and canonicalizes managed headers" (36) | 1. `buildCodexConfigToml strips BOM, preserves unrelated tables byte-identically, and canonicalizes managed headers` (30)<br>2. `buildCodexConfigToml preserves EOF without trailing newline for strings, commented bare scalars, and leading comments` (6) |
| `HR-C3` | 898 | 908, 915, 926 | 3 | "buildOpenCodeConfig writes v2 array without JS plugin, preserves v1 { paths } shape, guards $schema, and rejects malformed config" (15) | 1. `buildOpenCodeConfig writes a v2 skills array without JS plugins and rejects malformed shapes` (4)<br>2. `buildOpenCodeConfig replaces empty or non-string existing $schema with the default URL` (1)<br>3. `buildOpenCodeConfig preserves existing v2 skills order and custom $schema` (1)<br>4. `buildOpenCodeConfig preserves existing v1 paths and urls shapes without rewriting them` (9) |
| `HR-C4` | 1005 | 1027, 1028, 1046, 1056 | 4 | "skills sync --harness codex writes only .codex/config.toml, preserves existing TOML, is byte-stable, and rejects symlinks" (23) | 1. `skills sync --harness codex updates .codex/config.toml byte-stably while preserving existing TOML` (10)<br>2. `skills sync --harness codex --copy writes superman overlay config, copies locked Pocock skills, and purges implement-spec` (7)<br>3. `skills sync --harness codex creates .codex/config.toml when .codex does not exist` (2)<br>4. `skills sync --harness codex fails closed on symlinked .codex or .codex/config.toml` (4) |
| `HR-C5` | 1079 | 1108, 1120, 1149 | 3 | "skills sync --harness opencode writes only opencode.json independently of cwd, is byte-stable, and guards opencode.jsonc/symlinks" (18) | 1. `skills sync --harness opencode writes only opencode.json byte-stably` (7)<br>2. `skills sync --harness opencode resolves on-disk skills independently of cwd via CLI` (3)<br>3. `skills sync --harness opencode fails closed whenever opencode.jsonc exists including dangling symlinks` (6)<br>4. `skills sync --harness opencode exits 2 on malformed opencode.json skills field` (2) |
| `HR-C6` | 1164 | 1190, 1201, 1215, 1229, 1244 | 5 | "skills sync --harness opencode --copy writes .agents/skills without opencode.json and rejects symlinks or standalone virtual FS" (22) | 1. `skills sync --harness opencode --copy copies skills into .agents/skills without writing opencode.json` (9)<br>2. `CLI skills sync --harness opencode --copy runs end-to-end` (3)<br>3. `skills sync --harness opencode --copy fails closed on a symlinked file inside an overlay source skill` (2)<br>4. `skills sync --harness opencode fails closed on a symlinked opencode.json` (2)<br>5. `skills sync --harness opencode fails closed on a standalone binary without on-disk skills or missing adr-rule` (2)<br>6. `skills sync --harness opencode --copy verifies and copies non-core overlay skills without truncation` (4) |
| `HR-C7` | 1279 | 1289, 1315, 1370, 1380, 1381, 1403 | 6 | "skills sync --harness opencode --copy is atomic before write, locks overlay hashes, and skills verify catches overlay copy drift" (24) | 1. `skills sync --harness opencode --copy copies overlays and records release-tree overlay hashes in superman.lock.json` (3)<br>2. `skills verify catches tampered, missing, extra, symlinked, and deleted copied overlay files` (10)<br>3. `skills verify flags deletion of an entire copied overlay directory while another overlay remains` (2)<br>4. `skills sync --harness opencode --copy leaves lock and .agents/skills unchanged when overlay source contains a symlink` (5)<br>5. `skills sync --harness opencode --copy fails atomically before write when overlay source contains a Unix socket` (4; keep `/tmp/sm-sock-`) |

---

#### `test/overlay-skills.test.ts` → `test/overlay-skills.process.test.ts` (1 prose comment; 96 expects: 2 helper + 94 in tests)

*C48 rename:* rename `test/overlay-skills.test.ts` to `test/overlay-skills.process.test.ts` in Ticket `32` (remove old entry from `.superman/comment-baselines.json`; leave in-memory fixture strings in `test/affected.tsProvider.test.ts:821` through `test/affected.tsProvider.test.ts:847` untouched). *Comment-free cases left intact (7 cases, 80 expects):* `:393` (11), `:416` (8), `:518` (23), `:567` (10), `:603` (6), `:630` (17), `:672` (5). Keep C40 `isNativeArchgate` & `spawnSync` timeouts (`:73–147`) verbatim, and keep all `skills/ship/SKILL.md` assertions cited in `.scratch/superman-v0/agent-merge-decisions.md:212` verbatim.

##### Per-case C10 split rows (1 token)

| Row | Case line | Comment lines | # | Existing title (expects) | Target split cases (subject, condition, outcome) |
|---|---:|---|---:|---|---|
| `OS-C1` | 445 | 477 | 1 | "ship follows spec §6.1, preserves M7c handoff as not installed, respects App identity, and forbids bypasses and agent merge" (14) | 1. `ship skill defines the required ticket workflow commands, worktree handling, and uninstalled wiki-ingest boundary` (1 in loop of 24)<br>2. `ship skill review loop re-runs idempotent superman pr open rather than raw push or gh commands` (1)<br>3. `ship skill enforces green-only commits and forbids hook bypasses, direct main status writes, bare gh commands, and agent merge` (12) |

---

#### `test/skills-policy.test.ts` (25 prose comments; 145 expects)

*Comment-free cases left intact (10 cases, 55 expects):* `:132` (6), `:206` (5), `:239` (2), `:290` (1), `:338` (1), `:367` (15), `:416` (1), `:426` (10), `:956` (6), `:981` (8). Keep file path intact (`WRK-030`) and preserve C40 `makeSocketSafeDir` (`/tmp/sp-` at `:47–57`) verbatim.

##### Individual rows (3 tokens)

| Row | Line | # | First words | Class | Destination | Ticket 32 action |
|---|---:|---:|---|---|---|---|
| `SP-N1` | 606 | 1 | "Insert tdd before pr to prove skill root inspection sorts deterministically." | name | Rename `multiLock` (`:607`) to `unsortedSkillLock` | Rename when splitting `:602`, then delete prose comment |
| `SP-W1` | 619 | 1 | "Real Claude Code 2.1.334 git-subdir layout: configured skills + unconfigured siblings -> 0 warnings." | workaround | `.archgate/adrs/WRK-030-skills-policy-claude-code-git-subdir-cache.md` | Split `:602` case 1: `collectPluginCacheDrift returns zero warnings for a stripped git-subdir plugin cache with unconfigured siblings` (`:620–635`, 1 expect) |
| `SP-W2` | 746 | 1 | "Every Claude Code auto-discovered root component (dirs, files, symlinks) is rejected in stripped layout." | workaround | `.archgate/adrs/WRK-030-skills-policy-claude-code-git-subdir-cache.md` | Split `:718` case 2: `collectPluginCacheDrift rejects all auto-discovered root components as dirs, files, or symlinks in stripped layout` (`:747–767`, 3 expects) |

##### Per-case C10 split rows (22 tokens)

| Row | Case line | Comment lines | # | Existing title (expects) | Target split cases (subject, condition, outcome) |
|---|---:|---|---:|---|---|
| `SP-C1` | 85 | 116, 126 | 2 | "utility helpers sort keys, resolve marketplace/home fallbacks, validate skill lists, and parse JSON/marketplace/lock files" (20) | 1. `skills-policy utility helpers sort keys, resolve marketplace and home fallbacks, and validate skill lists` (14)<br>2. `loadMarketplace reports missing, non-JSON, malformed, and missing-pocock marketplace errors` (4)<br>3. `readExistingLock rejects schema-invalid lock payloads` (2) |
| `SP-C2` | 468 | 482, 510, 546, 564, 597 | 5 | "collectPluginCacheDrift handles real git-subdir pocock siblings cleanly while flagging tamper, .claude-plugin injection, symlinks, and overlay drift" (24) | 1. `collectPluginCacheDrift returns zero warnings on a clean stripped pocock plugin cache` (3)<br>2. `collectPluginCacheDrift accepts unconfigured siblings in full skills/ layout while flagging extra and nested implement-spec files` (4)<br>3. `collectPluginCacheDrift flags symlinked cache files across full and stripped layouts and non-skills lock keys` (6)<br>4. `collectPluginCacheDrift flags symlinked and non-directory installPath roots` (2)<br>5. `collectPluginCacheDrift walks the full superman overlay installPath when lock.overlay.files is non-empty` (8)<br>6. `collectPluginCacheDrift skips superman overlay cache checks when lock.overlay.files is empty` (1) |
| `SP-C3` | 602 | 636, 654, 674, 691, 704 | 5 | "collectPluginCacheDrift validates real Claude Code git-subdir pocock layout, .claude-plugin injection, sorted skill dirs, and intermediate symlink/non-dir segments" (12 total with `SP-N1` & `SP-W1`) | *(1 in `SP-W1`: 1)*<br>2. `collectPluginCacheDrift reports extra files in sorted skill-dir order and flags nested implement-spec` (4)<br>3. `collectPluginCacheDrift rejects injected .claude-plugin directory, symlink, or regular file inside installPath` (3)<br>4. `collectPluginCacheDrift reports a symlinked intermediate group directory once rather than per skill` (1)<br>5. `collectPluginCacheDrift flags a symlinked configured skill directory even when target files match lock` (1)<br>6. `collectPluginCacheDrift flags a non-directory configured skill path without throwing ENOTDIR` (2) |
| `SP-C4` | 718 | 768, 776, 784, 793, 811 | 5 | "collectPluginCacheDrift rejects all auto-discovered root components and determines stripped vs skills/ layout once per installPath" (12 total with `SP-W2`) | 1. `collectPluginCacheDrift returns zero warnings on a clean multi-skill stripped cache` (1)<br>*(2 in `SP-W2`: 3)*<br>3. `collectPluginCacheDrift rejects a dropped skills/ directory inside a stripped git-subdir cache` (1)<br>4. `collectPluginCacheDrift detects split-layout file moves from stripped dirs into skills/` (2)<br>5. `collectPluginCacheDrift chooses stripped layout once per installPath when partial stripped dirs coexist with skills/` (2)<br>6. `collectPluginCacheDrift rejects auto-discovered root components such as hooks and .mcp.json in full skills/ layout` (1)<br>7. `collectPluginCacheDrift rejects a symlinked installPath/skills directory rather than activating full layout` (2) |
| `SP-C5` | 823 | 855 | 1 | "collectCopyDirDrift detects missing locked files, unmapped paths, symlinks, unconfigured dirs, non-dirs, and sorted extra files" (8) | 1. `collectCopyDirDrift reports missing locked files, unmapped paths, unconfigured dirs, and sorted extra files` (5)<br>2. `collectCopyDirDrift reports symlinked and non-directory configured skill entries` (3) |
| `SP-C6` | 873 | 893, 898, 932 | 3 | "collectCopyDirDrift passes with zero warnings on clean multi-skill copies" (7) | 1. `collectCopyDirDrift returns zero warnings on clean multi-skill copies` (1)<br>2. `collectCopyDirDrift verifies copied overlay directories against lock.overlay.files` (1)<br>3. `collectCopyDirDrift reports deletion of an entire copied overlay directory while another overlay remains` (4)<br>4. `collectCopyDirDrift rejects symlinked overlay directories and ignores unconfigured directories sharing an overlay name` (1) |
| `SP-C7` | 1026 | 1059 | 1 | "copy root inspections fail closed on symlink and non-directory .agents/skills and propagate non-ENOENT errors" (7) | 1. `copy root inspections fail closed on symlink and non-directory .agents/skills` (5)<br>2. `inspectDirectoryRoot propagates non-ENOENT filesystem errors such as ENOTDIR` (2) |

---

#### `test/skills.test.ts` (35 prose comments; 192 expects)

*Comment-free cases left intact (10 cases, 85 expects):* `:327` (15), `:827` (8), `:878` (5), `:900` (13), `:960` (5), `:996` (10), `:1052` (12), `:1090` (9), `:1125` (4), `:1156` (4). Keep file path intact (`WRK-032`).

##### Individual rows (4 tokens)

| Row | Line | # | First words | Class | Destination | Ticket 32 action |
|---|---:|---:|---|---|---|---|
| `SK-W1` | 31 (31–32) | 2 | "Exact 12 configured flow skills from spec §5.3 and §5.6 (verified against mattpocock/skills@… and Claude Code 2.1.334)." | workaround | `.archgate/adrs/WRK-032-skills-test-claude-code-git-subdir-cache.md`; `spec §5.3 and §5.6` citation deleted (C6) | Delete prose comments; `TWELVE_SKILLS` stays unchanged |
| `SK-R1` | 68 | 1 | "Upstream also ships implement-spec and ask-matt; superman must exclude both." | restates | Restates fixture lines `:69–70` (`Forbidden merger skill.`, `Unconfigured router.`) and exclusion assertions | Delete prose comment |
| `SK-W2` | 437 | 1 | "Real Claude Code 2.1.334 git-subdir unpacks the full upstream skills/ tree (including unconfigured siblings)." | workaround | `.archgate/adrs/WRK-032-skills-test-claude-code-git-subdir-cache.md` | Delete prose comment when splitting `:434` in `SK-C2` |

##### Per-case C10 split rows (31 tokens)

| Row | Case line | Comment lines | # | Existing title (expects) | Target split cases (subject, condition, outcome) |
|---|---:|---|---:|---|---|
| `SK-C1` | 381 | 412, 420 | 2 | "skills sync --copy writes byte-identical configured skills to .agents/skills, preserves allowed overlay dirs, replaces stale files, and purges implement-spec" (12) | 1. `skills sync --copy writes byte-identical configured skills, preserves overlay dirs, replaces stale files, and purges implement-spec` (7)<br>2. `skills verify passes locally with no warnings against a clean .agents/skills copy` (1)<br>3. `skills verify warns locally with exit 0 and a non-waiver note after a 1-byte edit in .agents/skills` (4) |
| `SK-C2` | 434 | 441, 449, 461, 467, 480, 491 | 6 | "skills verify passes on real git-subdir Claude plugin cache (with unconfigured siblings) even under onDrift fail, and flags edits, .claude-plugin injection, or SHA drift" (12 total with `SK-W2`) | 1. `skills verify passes with zero warnings on an unmodified stripped git-subdir plugin cache under onDrift fail` (1)<br>2. `skills verify fails under onDrift fail when .claude-plugin/plugin.json is injected into the pocock installPath` (2)<br>3. `skills verify warns locally with exit 0 after a 1-byte edit inside the installed plugin cache under onDrift warn` (4)<br>4. `skills verify exits 1 after a 1-byte edit inside the installed plugin cache under onDrift fail` (2)<br>5. `skills verify warns locally on SHA drift in installed_plugins.json under onDrift warn` (3) |
| `SK-C3` | 505 | 509, 517, 525, 531, 540 | 5 | "skills verify --ci (and CI=true) enforces hard gate G7 on lock, catalog, config, and canonical overlay integrity" (8) | 1. `skills verify --ci passes on a clean repo without any local Claude plugin cache` (1)<br>2. `skills verify honors CI=true without the --ci flag` (1)<br>3. `skills verify --ci exits 1 when catalog SHA disagrees with lock` (2)<br>4. `skills verify --ci exits 1 when catalog skill list includes implement-spec` (2)<br>5. `skills verify --ci exits 1 after a 1-byte edit to a canonical overlay SKILL.md` (2) |
| `SK-C4` | 549 | 605 | 1 | "skills lock --pocock <sha> rejects non-40-hex SHAs and bumps config, catalog, settings, and lock while preserving siblings" (14) | 1. `skills lock --pocock rejects non-40-hex SHAs and bumps config, catalog, settings, and lock while preserving siblings` (13)<br>2. `skills lock --pocock replaces a non-object pocock.source entry cleanly` (1) |
| `SK-C5` | 614 | 627 | 1 | "skills refuses implement-spec in config and preserves adopter overlay hashes when no local skills/ tree exists" (9) | 1. `skills commands refuse implement-spec when listed in superman.config.json` (4)<br>2. `skills lock and verify preserve adopter overlay hashes when no local skills/ or marketplace.json exists` (5) |
| `SK-C6` | 693 | 737 | 1 | "skills sync works end-to-end with real git commands including binary non-UTF-8 assets" (7) | 1. `skills sync runs end-to-end with real git commands and hashes binary non-UTF-8 assets` (6)<br>2. `skills sync writes no skillOverrides entry when code-review is configured` (1) |
| `SK-C7` | 742 | 746, 753, 763 | 3 | "skills verify rejects catalog path mismatches, lock traversal/bad digests, overlay symlinks, and missing catalog locally" (7) | 1. `skills verify rejects a catalog category subdir mismatching the locked directory` (2)<br>2. `skills verify fails locally when marketplace.json is missing in the catalog repo` (2)<br>3. `skills verify rejects lock path traversal and malformed digests` (3) |
| `SK-C8` | 779 | 784, 791, 807, 819 | 4 | "skills verify detects symlinks, extra copy files, malformed plugin cache, and never leaves partial lock writes" (9) | 1. `skills verify --ci rejects a symlink inside the canonical overlay tree` (2)<br>2. `skills verify warns locally on an extra injected file inside .agents/skills/tdd` (3)<br>3. `skills verify warns cleanly on malformed installed_plugins.json` (2)<br>4. `skills lock leaves superman.config.json untouched when marketplace.json lacks a pocock entry` (2) |
| `SK-C9` | 1175 | 1184, 1193, 1221 | 3 | "skills sync, lock, and verify fail closed on symlinks or non-directories at .agents, .claude, .claude-plugin, and manifest files" (16) | 1. `skills sync and verify fail closed when .agents itself is a symlink` (3)<br>2. `skills sync and lock fail closed on symlinked .claude or .claude/settings.json without touching targets` (10)<br>3. `skills sync, lock, and verify fail closed on symlinked .claude-plugin or .claude-plugin/marketplace.json` (3) |
| `SK-C10` | 1241 | 1252, 1268, 1284, 1301, 1325 | 5 | "fetchUpstreamPocock enforces ls-tree -z modes, rejects skills/SKILL.md and nested implement-spec, and preserves binary/100755 files" (13) | 1. `fetchUpstreamPocock rejects top-level skills/SKILL.md that lacks a skill directory segment` (2)<br>2. `fetchUpstreamPocock rejects nested implement-spec inside a configured skill or as a parent dir` (2)<br>3. `fetchUpstreamPocock rejects symlink 120000 and submodule 160000 modes inside selected skill dirs` (2)<br>4. `fetchUpstreamPocock exits 2 on malformed ls-tree -z output and exits 1 on companion path traversal` (4)<br>5. `fetchUpstreamPocock accepts mode 100755 and hashes binary Buffer bytes identically` (3) |

---

#### `test/vault.test.ts` (54 prose comments; 234 expects)

*Describe rewrites:* `:166`, `:413`, `:524`, `:908`, `:1075` drop `Ticket 27 — `, `(starting slice)`, and `hardening` per title-rewrite table above. *Comment-free cases left intact (2 cases, 14 expects):* `:414` (2), `:421` (12). *Comment-free title rewrite:* `:909` (0 comments, 6 expects) drops `§5.8`.

##### Individual rows (1 token)

| Row | Line | # | First words | Class | Destination | Ticket 32 action |
|---|---:|---:|---|---|---|---|
| `VL-N1` | 340 | 1 | "Runs real `git` commands while answering external gate tools in-memory with exit 0." | name | Rename `gitOnlyHost` (`:341`) to `realGitWithStubbedToolsHost` | Rename helper and call sites, then delete prose comment |

##### Per-case C10 split rows (53 tokens)

| Row | Case line | Comment lines | # | Existing title (expects) | Target split cases (subject, condition, outcome) |
|---|---:|---|---:|---|---|
| `VL-C1` | 167 | 188, 192, 196, 219, 228, 237, 238 | 7 | "twice-run init writes exact governed vault/wiki templates with zero diff and refuses modified policy/raw/AGENTS" (29) | 1. `init writes exact governed vault policy, raw/candidates placeholders, and wiki index/log templates` (10)<br>2. `re-running init produces zero diff on an unmodified governed vault scaffold` (2)<br>3. `init diffs and refuses modified vault.json, raw/.gitkeep, wiki/index.md, wiki/log.md, and AGENTS.md while --force restores them and preserves imported raw sources` (7)<br>4. `init refuses key-reordered vault.json byte-for-byte without --force` (2)<br>5. `init refuses a symlink at a generated vault path even with --force without modifying imported raw sources` (4)<br>6. `init refuses symlinks at .npmrc and AGENTS.md before reading their contents` (4) |
| `VL-C2` | 256 | 272, 293 | 2 | "ticket write to vault.json and candidate symlink into raw both fail closed in G4 and pre-commit" (9) | 1. `ticket branch write to .superman/vault/vault.json fails closed in fallback pre-commit and G4` (5; `:256–292`)<br>2. `ticket branch candidate symlink into .superman/vault/raw fails closed in fallback pre-commit and G4` (4; `:293–318`) |
| `VL-C3` | 480 | 508 | 1 | "loadVaultPolicy loads valid files and reports missing, invalid JSON, schema, and invariant errors" (11) | 1. `loadVaultPolicy loads valid files and reports missing, invalid JSON, schema, and invariant errors` (8)<br>2. `loadVaultPolicy rejects a symlinked vault.json or symlinked parent directory without following it` (3) |
| `VL-C4` | 525 | 545, 565, 574, 583, 592, 607, 620, 630, 638, 647, 664, 673, 674 | 13 | "regular candidate and wiki Markdown writes succeed on ticket and chore/wiki branches while policy/raw writes fail" (28) | 1. `regular candidate and wiki Markdown writes pass fallback pre-commit and G4 on a ticket branch` (3; `:525–564`)<br>2. `candidate symlink into raw fails fallback pre-commit on a ticket branch` (2)<br>3. `wiki symlink into vault.json fails fallback pre-commit on a ticket branch` (2)<br>4. `raw write on a ticket branch fails fallback pre-commit and G4` (2)<br>5. `explicit source import under raw on a spec branch passes G4` (1)<br>6. `chore/wiki branch fallback pre-commit allows regular wiki and candidate Markdown and blocks raw, policy, and code` (3)<br>7. `spec branch fallback pre-commit rejects governed symlinks` (2)<br>8. `spec branch fallback pre-commit rejects staged case-alias paths` (2)<br>9. `spec branch fallback pre-commit rejects staged NFC-lowercase collisions under wiki` (2)<br>10. `fallback pre-commit refusal receipt records G12 as n/a (not installed)` (2)<br>11. `deleting a regular wiki file on a chore/wiki branch passes fallback pre-commit without calling stagedMode` (1)<br>12. `fallback pre-commit fails closed on missing stagedMode or lsFiles error, ignores non-governed collisions, uses lowercase folding, and skips index inspection on pure deletions` (6) |
| `VL-C5` | 733 | 793, 830, 847, 869 | 4 | "rejects traversal, backslash, case, Unicode NFD aliases, and unchanged vault symlinks in G4" (49) | 1. `G4 rejects traversal, backslash, case, and Unicode NFD aliases targeting governed vault paths` (16)<br>2. `governed path predicates classify canonical, alias, non-root, and traversal shapes accurately` (29)<br>3. `G4 does not flag non-governed paths containing backslashes as governed-knowledge escapes` (1)<br>4. `G4 fails closed on an unchanged symlink inside .superman/vault/raw even when untouched in the diff` (2)<br>5. `computeScope enforces built-in vault protection even when config.paths.protected is empty` (1) |
| `VL-C6` | 933 | 951 | 1 | "scaffold copies no secrets or personal data and installs no G12 parser or overlay skills" (5) | 1. `init vault scaffold contains no secrets or personal data` (2)<br>2. `init vault scaffold installs no wiki overlay skills and wiki check remains unsupported` (3) |
| `VL-C7` | 958 | 967, 990, 1000, 1001, 1002, 1014, 1049, 1050, 1051 | 9 | "G12 never passes before protected activation (n/a locally, unarmed in CI, fail-closed while undeclared)" (18) | 1. `pre-commit receipt records G12 as n/a (not installed) before protected activation` (3; `:958–989`)<br>2. `runStageGate pre-pr --gate G12 fails closed and never passes while G12 is undeclared in bootstrap.json` (7; `:990–1013`)<br>3. `runStageGate ci --gate G12 fails closed before activation on missing policy inputs or undeclared G12 and under poisoned ambient env` (8; `:1014–1072`) |
| `VL-C8` | 1152 | 1176, 1204, 1223 | 3 | "1. rejects non-.md files under wiki/** and candidates/** on ticket/* and chore/wiki-* while keeping spec/* .gitkeep valid" (8) | 1. `G4 allows non-.md scaffold placeholders on spec branches while rejecting non-.md governed knowledge files on ticket and chore/wiki branches` (5; `:1152–1203`)<br>2. `G4 allows spec branches to add .gitkeep placeholders under .superman/vault` (1; `:1204–1222`)<br>3. `fallback pre-commit on ticket branches rejects staged non-.md wiki files` (2; `:1223–1230`) |
| `VL-C9` | 1232 | 1262, 1273 | 2 | "2. rejects executable (100755) governed vault/wiki files in G4 and pre-commit while allowing 100755 hooks" (7) | 1. `G4 rejects executable 100755 governed vault and wiki files` (2)<br>2. `G4 allows executable 100755 .superman/hooks/pre-commit on spec and main branches` (1)<br>3. `fallback pre-commit rejects staged executable 100755 files under wiki and .superman/vault` (4) |
| `VL-C10` | 1292 | 1340, 1352 | 2 | "3. rejects .superman root symlink or non-directory replacement (and case/traversal aliases) everywhere" (11) | 1. `G4 rejects .superman root symlink, non-directory replacement, and case or traversal aliases` (5)<br>2. `fallback pre-commit rejects .superman symlink or regular-file replacement on ticket, chore/wiki, and spec branches` (4)<br>3. `fallback pre-commit on spec branches rejects staged case-alias .SUPERMAN alongside .superman` (2) |
| `VL-C11` | 1361 | 1379, 1403 | 2 | "4. catches reserved wiki case aliases (wiki/INDEX.md, wiki/Log.md) even when replacing canonical files in one commit" (21) | 1. `governed path checks detect reserved wiki case aliases wiki/INDEX.md and wiki/Log.md` (15)<br>2. `G4 rejects replacing wiki/index.md or wiki/log.md with a case alias in one commit` (2)<br>3. `fallback pre-commit rejects replacing wiki/index.md with wiki/INDEX.md in one commit across branch kinds` (4) |
| `VL-C12` | 1428 | 1477 | 1 | "5. normalizes leading slashes, backslashes, and NFC in governed identity checks and pre-commit collisions" (9) | 1. `governed identity predicates normalize leading slashes, backslashes, and NFC sequences` (7)<br>2. `fallback pre-commit governedCollision catches backslash, leading-slash, and NFC collisions` (2) |
| `VL-C13` | 1494 | 1498, 1501, 1507, 1512, 1522, 1528 | 6 | "6. findSymlinkSegment fails closed on non-ENOENT/ENOTDIR lstat errors in loadVaultPolicy and init" (9) | 1. `findSymlinkSegment returns undefined on ENOENT` (1)<br>2. `findSymlinkSegment returns undefined on ENOTDIR when a parent segment is a regular file` (1)<br>3. `findSymlinkSegment throws on ELOOP for a self-referential symlink root` (1)<br>4. `findSymlinkSegment throws on EACCES and EIO from lstat` (1)<br>5. `loadVaultPolicy surfaces lstat errors as a fail-closed refusal` (3)<br>6. `init surfaces lstat errors as a refusal before reading or writing any files` (2) |

---

### Ticket 33 — CLI, init, runtime, and test-support (25 files; 138 prose comments; 1,714 expects)

#### `test/ci.template.test.ts` (5 prose comments; 103 expects)

*Comment-free cases left intact (24 cases, 51 expects):* `:50` (1), `:54` (1), `:97` (2), `:110` (2), `:117` (2), `:122` (4), `:140` (1), `:146` (1), `:154` (1), `:160` (1), `:172` (1), `:178` (1), `:209` (1), `:215` (1), `:222` (4), `:230` (4), `:238` (10), `:266` (1), `:275` (1), `:418` (3), `:443` (1), `:846` (3), `:884` (3), `:898` (1). Single-behavior cases `:166` (1 expect) and `:382` (3 expects) stay intact after deleting their `restates` comments.

##### Individual rows (2 tokens)

| Row | Line | # | First words | Class | Destination | Ticket 33 action |
|---|---:|---:|---|---|---|---|
| `CI-R1` | 168 | 1 | "duplicate; linux-x64 goes missing" | restates | Restates `:166` title `"a platform that is missing from the set is named"` and `:168–169` mutation/assertion | Delete prose comment |
| `CI-R2` | 384 | 1 | "Delete runnerGroup from only one platform so .every() vs .some() is distinguished." | restates | Restates `:382` title `"ciTemplate falls back to matrix runs-on when one platform lacks a runner group"` and `:385` `delete value.profiles[0].runnerGroup` | Delete prose comment |

##### Per-case C10 split rows (3 tokens)

| Row | Case line | Comment lines | # | Existing title (expects) | Target split cases (subject, condition, outcome) |
|---|---:|---|---:|---|---|
| `CI-C1` | 773 | 829, 836, 839 | 3 | "ciTemplate renders coverage floors/target, uncached three-platform nightly, broad-mutation canonical linux-x64 delegation, locked job-local tools, telemetry opt-out, and receipt uploads" (48) | 1. `ciTemplate renders coverage floors, uncached nightly, and broad-mutation canonical linux-x64 delegation with telemetry opt-out` (37)<br>2. `ciTemplate renders job-local tool installation via env, frozen no-scripts pnpm install, and sha256sum verification` (6)<br>3. `ciTemplate pins actions/upload-artifact by 40-hex SHA with if always on receipt uploads` (1)<br>4. `ciTemplate omits continue-on-error, pull_request_target, and GitHub-hosted runner labels from rendered YAML` (4) |

---

#### `test/claim.test.ts` (23 prose comments; 220 expects — re-measured on `892cbf2b`)

*Comment-free cases left intact (17 cases, 130 expects):* `:163` (9), `:246` (12), `:289` (8), `:315` (4), `:341` (19), `:400` (9), `:437` (7), `:516` (10), `:584` (3), `:624` (3), `:664` (7), `:718` (4), `:744` (16), `:788` (9), `:896` (4), `:937` (3), `:1302` (3). Per C48, this mixed-tier file stays in place; keep C40 `pinnedDeno()` and `spawnAsync()` (`:56–113`) verbatim.

##### Per-case C10 split rows (23 tokens)

| Row | Case line | Comment lines | # | Existing title (expects) | Target split cases (subject, condition, outcome) |
|---|---:|---|---:|---|---|
| `CL-C1` | 849 | 854, 868, 882 | 3 | "claim mints App installation token in app mode, passes GH_TOKEN to gh api, and fails closed on IdentityError" (11) | 1. `claim fails closed with exit 1 without calling gh or writing a claim when SUPERMAN_APP_KEY_PATH is missing in app mode` (4)<br>2. `claim fails closed with exit 2 without calling gh or writing a claim on GitHub API 500` (4)<br>3. `claim mints an App installation token and passes GH_TOKEN to gh api in app mode` (3) |
| `CL-C2` | 969 | 973, 981, 1014 | 3 | "reclaim and release recover stale same-host .reclaim.lock, fail closed on foreign/corrupt locks, and serialize --release" (20) | 1. `claim --reclaim recovers a stale same-host .reclaim.lock` (2)<br>2. `claim --release recovers a stale same-host .reclaim.lock and serializes release under it` (6)<br>3. `claim --reclaim and --release fail closed on foreign-host and corrupt .reclaim.lock files` (12) |
| `CL-C3` | 1041 | 1071, 1076, 1091, 1104, 1129, 1134, 1141, 1170 | 8 | "multi-spec claims stay isolated per spec in claim, reclaim, and release" (29) | 1. `claim keeps tickets with the same number in different specs isolated` (3)<br>2. `claim --release refuses a bare ticket number when multiple specs hold that number` (2)<br>3. `claim --release ignores mid-path dot-segments and accepts leading ./ to release only the matching spec` (4)<br>4. `claim --release ignores non-matching basenames and releases only the exact matching basename` (7)<br>5. `claim --release refuses an ambiguous basename shared across two specs` (2)<br>6. `claim --release reports not claimed for an unclaimed tracker path` (2)<br>7. `claim --release handles non-tracker paths and duplicate basenames across specs safely` (4)<br>8. `claim --release ignores corrupt claim files during basename matching and matches exact non-tracker paths` (4)<br>9. `claim --release defaults the tracker root to .scratch when config.tracker is omitted` (1) |
| `CL-C4` | 1178 | 1184, 1205, 1226 | 3 | "reclaim lock recovery handles unreadable locks, ENOENT/rename races, and final-link contention" (7) | 1. `claim --reclaim fails closed on an unreadable EACCES .reclaim.lock` (2)<br>2. `claim --reclaim restores a live .reclaim.lock and fails closed on concurrent swap between read and rename` (3)<br>3. `claim --reclaim fails closed on final link contention when another worker acquires .reclaim.lock` (2) |
| `CL-C5` | 1357 | 1378, 1395, 1410, 1422, 1438 | 5 | "claim verifies spec blockers from merged PRs, shares one App token, and allows blocked and ready-for-agent when satisfied" (14) | 1. `claim fails closed with exit 1 without querying open PRs or writing a claim when a spec blocker is unmerged` (3)<br>2. `claim reports only unresolved numeric blockers when a spec blocker is already merged` (1)<br>3. `claim fails closed with exit 2 on a forge error while checking spec blockers` (2)<br>4. `claim mints a single App token across merged-PR and open-PR gh calls when numeric and spec blockers are satisfied` (4)<br>5. `claim accepts ready-for-agent and legacy blocked statuses when all numeric blockers are satisfied` (4) |
| `CL-C6` | 1460 | 1519 | 1 | "claim --reclaim refuses blocked or resolved tickets without touching existing claims, while --release always releases cleanly" (9) | 1. `claim --reclaim refuses blocked or resolved tickets without modifying existing claims` (5)<br>2. `claim --release always releases a claim even when the base ticket is blocked or resolved` (4) |

---

#### `test/cli.test.ts` (8 prose comments; 66 expects)

*Comment-free cases left intact (14 cases, 47 expects):* `:20` (1), `:24` (1), `:38` (1), `:57` (1), `:65` (1), `:98` (1), `:106` (1), `:114` (1), `:258` (17), `:286` (13), `:462` (4), `:586` (2), `:594` (2), `:602` (1).

##### Per-case C10 split rows (8 tokens)

| Row | Case line | Comment lines | # | Existing title (expects) | Target split cases (subject, condition, outcome) |
|---|---:|---|---:|---|---|
| `CLI-C1` | 139 | 160 | 1 | "unexpected throws in init, gate pre-commit and hook pre-commit return exit 2" (5) | 1. `cli returns exit 2 on unexpected throws in init, gate pre-commit, and hook pre-commit` (3)<br>2. `cli returns exit 2 on host throws in other guarded commands` (2) |
| `CLI-C2` | 179 | 216, 227, 242 | 3 | "cli forwards injected env and now to init, gate pre-commit and hook pre-commit" (7) | 1. `cli forwards injected env SUPERMAN_APP_ID to init instead of reading process.env` (1)<br>2. `cli forwards injected env and now to gate pre-commit` (3)<br>3. `cli forwards injected env and now to hook pre-commit` (3) |
| `CLI-C3` | 400 | 403, 420 | 2 | "gate stage flags are strictly scoped per stage and reject flag-like values" (4) | 1. `cli dispatches valid stage-scoped gate flags to runStageGate without returning usage` (2)<br>2. `cli rejects --affected on nightly with a dedicated error and rejects duplicate --affected flags` (2) |
| `CLI-C4` | 535 | 569, 580 | 2 | "gateRunner CI H/B/M trigger checks and omitted env guard fail fast via responderHost" (3) | 1. `gateRunner requires CI H/B/M event inputs on ci without event and on pre-pr under GITHUB_ACTIONS or GITHUB_EVENT_PATH` (2)<br>2. `gateRunner pre-pr does not throw when options.env is omitted` (1) |

---

#### `test/config.test.ts` (3 prose comments; 20 expects)

*Comment-free cases left intact (15 cases, 17 expects):* `:34` (1), `:38` (1), `:49` (1), `:60` (1), `:71` (1), `:82` (1), `:100` (1), `:110` (1), `:121` (1), `:132` (1), `:141` (1), `:152` (1), `:163` (1), `:204` (1), `:215` (3).

##### Individual rows (2 tokens)

| Row | Line | # | First words | Class | Destination | Ticket 33 action |
|---|---:|---:|---|---|---|---|
| `CFG-R1` | 26 (26–27) | 2 | "The approved base's `run` takes only args. The cast keeps the base replay's compiler evidence…" | restates | Obsolete historical G9 base-replay note (`src/cli.ts:run` already accepts `options` with `cwd` on `892cbf2b`) | Delete prose comments; keep `doctor` helper behavior intact |

##### Per-case C10 split rows (1 token)

| Row | Case line | Comment lines | # | Existing title (expects) | Target split cases (subject, condition, outcome) |
|---|---:|---|---:|---|---|
| `CFG-C1` | 174 | 192 | 1 | "the typecheck gate takes one argv or a list of argvs, one per compiler project" (3) | 1. `config accepts a list of typecheck argvs for multiple compiler projects` (1)<br>2. `config rejects an empty item inside a multi-argv typecheck list with the single-argv error message` (1)<br>3. `config rejects an empty typecheck argv list` (1) |

---

#### `test/doctor.elixir.test.ts` (6 prose comments; 25 expects)

*Describe rewrite:* `:157` drops `Ticket 16: `. *Comment-free cases left intact (2 cases, 13 expects):* `:158` (8), `:195` (5).

##### Per-case C10 split rows (6 tokens)

| Row | Case line | Comment lines | # | Existing title (expects) | Target split cases (subject, condition, outcome) |
|---|---:|---|---:|---|---|
| `DE-C1` | 227 | 228, 244, 260, 276, 292, 305 | 6 | "handles missing elixir (ENOENT), failing elixir --version, unparseable version, and non-Elixir repos" (12) | 1. `doctor exits 0 with an unarmed note when elixir is missing with ENOENT` (2)<br>2. `doctor exits 2 with a tool error when elixir --version exits non-zero` (2)<br>3. `doctor exits 2 with a tool error on non-ENOENT spawn errors such as ENOBUFS` (2)<br>4. `doctor exits 1 when elixir --version exits 0 without an Elixir version line` (2)<br>5. `doctor does not spawn elixir in a repository without mix.exs` (2)<br>6. `doctor ignores a directory named mix.exs and does not spawn elixir` (2) |

---

#### `test/doctor.test.ts` (5 prose comments; 220 expects: 1 helper + 219 in tests)

All 71 test cases (`:283` through `:1842`, 219 expects) are comment-free and stay intact; preserve C40 `hangingChild()` + `vi.useFakeTimers()` (`:140, :1172, :1807`) verbatim.

##### Individual rows (5 tokens)

| Row | Line | # | First words | Class | Destination | Ticket 33 action |
|---|---:|---:|---|---|---|---|
| `DR-R1` | 22 (22–23) | 2 | "The base's run() carries the ticket 02 options/result. The cast keeps G9's base compile…" | restates | Obsolete historical G9 base-replay note (`src/cli.ts:run` already carries full `RunOptions` on `892cbf2b`; `ticket 02` deleted per C6) | Delete prose comments; keep helper behavior intact |
| `DR-R2` | 215 | 1 | "Retained for G9 base replay (d37ff73): base doctor calls --push without --all." | restates | Obsolete historical G9 base-replay note (`d37ff73` already merged) | Delete prose comment; keep route intact for refactor-replay safety |
| `DR-R3` | 237 | 1 | "Retained for G9 base replay (d37ff73): base doctor invokes `deno eval` and sees `$deno$eval.mts`." | restates | Obsolete historical G9 base-replay note (`d37ff73` already merged; live Deno `deno eval` behavior recorded in `WRK-027`) | Delete prose comment; keep route intact for refactor-replay safety |
| `DR-N1` | 278 | 1 | "A missing receipt is an assertion failure (G9's base red), not an I/O throw." | name | Rename `receiptText` (`:277`) to `assertAndReadReceipt` (keeps `expect(path).not.toBe("")` at `:279`) | Rename helper and call sites, then delete prose comment |

---

#### `test/exec.test.ts` (7 prose comments; 125 expects)

*Comment-free cases left intact (28 cases, 98 expects):* `:95` (7), `:120` (3), `:128` (4), `:136` (1), `:157` (4), `:170` (2), `:177` (2), `:184` (6), `:203` (3), `:242` (1), `:250` (7), `:273` (1), `:278` (4), `:308` (1), `:321` (2), `:328` (1), `:352` (1), `:365` (2), `:374` (1), `:385` (3), `:400` (5), `:604` (3), `:779` (8), `:810` (4), `:830` (2), `:841` (5), `:855` (4), `:878` (11). Keep C40 `vi.spyOn(process, "kill")` guard (`:881`) verbatim.

##### Individual rows (1 token)

| Row | Line | # | First words | Class | Destination | Ticket 33 action |
|---|---:|---:|---|---|---|---|
| `EX-N1` | 222 | 1 | "The one allowance: src/templates/runtime.ts renders the hook body, whose text names…" | name | Rename `GENERATED_TEXT` (`:228`) to `RUNTIME_HOOK_TEMPLATE_ALLOWANCE` (every invariant is also asserted by `:250`) | Rename constant at `:228` and `:234`, then delete JSDoc comment |

##### Per-case C10 split rows (6 tokens)

| Row | Case line | Comment lines | # | Existing title (expects) | Target split cases (subject, condition, outcome) |
|---|---:|---|---:|---|---|
| `EX-C1` | 440 | 522, 573, 592 | 3 | "options.input tolerates broken stdin writes and mock hosts without stdin" (20) | 1. `exec options.input tolerates broken stdin writes, mock hosts without stdin, and throwing stdin getters` (7)<br>2. `runOwned detached timeout signals the process group immediately on kill` (3)<br>3. `runOwned group kill tolerates ESRCH and PermissionDenied and skips non-positive pids while non-detached exec never calls host.kill` (7)<br>4. `exec options.input enforces maxBytes on UTF-8 byte length before spawning` (3) |
| `EX-C2` | 662 | 673, 684, 694 | 3 | "hostRuntimeAllowAll probes all seven Deno permission classes safely" (7) | 1. `hostRuntimeAllowAll returns undefined when Deno or permissions.querySync is absent` (3)<br>2. `hostRuntimeAllowAll preserves receiver binding on permissions.querySync and returns true when all seven classes are granted` (1)<br>3. `hostRuntimeAllowAll returns false when any of the seven Deno permission classes is not granted` (1 in loop of 7)<br>4. `hostRuntimeAllowAll returns false on a nullish descriptor result and undefined when querySync throws` (2) |

---

#### `test/git.test.ts` (2 prose comments; 67 expects)

*Comment-free cases left intact (24 cases, 63 expects):* `:65` (1), `:70` (1), `:74` (1), `:80` (2), `:85` (2), `:90` (1), `:97` (2), `:106` (1), `:113` (1), `:121` (1), `:130` (1), `:138` (1), `:151` (1), `:156` (1), `:161` (2), `:176` (1), `:180` (2), `:185` (2), `:190` (3), `:197` (4), `:204` (3), `:215` (7), `:226` (19), `:299` (3).

##### Individual rows (1 token)

| Row | Line | # | First words | Class | Destination | Ticket 33 action |
|---|---:|---:|---|---|---|---|
| `GT-R1` | 40 | 1 | "One reply for every command, or one computed from its arguments." | restates | Restates `fakeHost`'s type signature `(reply: Reply \| ((args: string[]) => Reply))` at `:41` | Delete JSDoc comment |

##### Per-case C10 split rows (1 token)

| Row | Case line | Comment lines | # | Existing title (expects) | Target split cases (subject, condition, outcome) |
|---|---:|---|---:|---|---|
| `GT-C1` | 46 | 54 | 1 | "repoRoot returns the trimmed toplevel or undefined on failure" (4) | 1. `repoRoot returns the trimmed toplevel or undefined on failure with an explicit host` (3)<br>2. `repoRoot delegates to the default runtime host when target is omitted` (1) |

---

#### `test/hook.precommit.test.ts` (5 prose comments; 129 expects)

*Comment-free cases left intact (40 cases, 118 expects):* `:293` (14), `:318` (5), `:331` (3), `:342` (3), `:351` (3), `:361` (4), `:377` (4), `:404` (2), `:411` (3), `:419` (3), `:446` (4), `:488` (8), `:537` (6), `:569` (2), `:581` (2), `:588` (2), `:597` (2), `:605` (2), `:612` (5), `:665` (2), `:672` (2), `:684` (2), `:691` (2), `:702` (2), `:709` (2), `:716` (1), `:737` (2), `:744` (1), `:756` (1), `:767` (1), `:792` (2), `:810` (2), `:817` (2), `:834` (2), `:845` (3), `:854` (3), `:864` (2), `:877` (2), `:898` (2), `:920` (`test.each`, 3). **CRITICAL:** keep the three cases referenced by `WRK-009:19` intact — `:877` (on `892cbf2b`; titled `"the adapter accepts real Lefthook 2.3.3 dump output that omits stage_fixed: false"` on `7dee0354`, referenced by behavior in `WRK-009:19`) and verbatim titles `:898` (`"the adapter accepts an explicit stage_fixed: false effective dump"`) and `:920` (`"the effective Lefthook config rejects %s"`). *Comment-free title rewrites (2 cases, 6 expects):* `:655` (3) and `:727` (3) drop `(a ceiling, not AC 21)`. Single-behavior cases `:555` (2 expects) and `:778` (3 expects) stay intact after deleting their `restates` comments. Keep file path intact (`WRK-001`, `WRK-009`).

##### Individual rows (5 tokens)

| Row | Line | # | First words | Class | Destination | Ticket 33 action |
|---|---:|---:|---|---|---|---|
| `HP-N1` | 258 | 1 | "A host whose Git cannot resolve the receipt directory. Every other command…" | name | Rename `receiptlessHost` (`:263`) to `failingReceiptDirHost` | Rename helper and call sites, then delete JSDoc comment |
| `HP-N2` | 284 | 1 | "A ceiling for a recorded duration, not a speed target. It only catches…" | name | Rename `DURATION_CEILING_MS` (`:291`) to `SANITY_DURATION_CEILING_MS`; `ticket 04's AC 21` citation deleted (C6) | Rename constant and references, then delete JSDoc comment |
| `HP-R1` | 558 (558–559) | 2 | "An earlier run on another HEAD: its sha sorts after this run's \"aaa…\" receipt,…" | restates | Restates `:555` title `"the gate receipt is this run's, not the lexically last HEAD's"` and `:560–563` fixture | Delete prose comments |
| `HP-R2` | 788 | 1 | "A receipt that is not clean cannot become Superman's exit." | restates | Restates `:778` title `"a gate receipt with a non-number exit code is invalid, not a pass"` and `:789` `expect(...supermanExit).toBeNull()` | Delete prose comment |

---

#### `test/init.complete.test.ts` (6 prose comments; 143 expects)

*Comment-free cases left intact (25 cases, 128 expects):* `:101` (2), `:122` (4), `:168` (2), `:204` (3), `:224` (1), `:238` (4), `:253` (7), `:269` (12), `:319` (9), `:338` (6), `:367` (4), `:382` (4), `:395` (6), `:410` (4), `:433` (3), `:463` (2), `:480` (3), `:496` (5), `:512` (5), `:523` (7), `:542` (3), `:552` (7), `:588` (5), `:600` (18), `:631` (2). Single-behavior cases `:148` (6), `:353` (4), `:421` (3), `:445` (2) stay intact. Keep file path intact (`WRK-029`; C48 mixed-tier file), and preserve C40 `execFileSync(..., { timeout: 30_000 })` (`:646`) verbatim.

##### Individual rows (6 tokens)

| Row | Line | # | First words | Class | Destination | Ticket 33 action |
|---|---:|---:|---|---|---|---|
| `IC-N1` | 35 | 1 | "The adopting repository's own inputs. The profile lives outside the fixture…" | name | Rename `inputs` (`:39`) to `withExternalProfileInputs` | Rename helper and call sites, then delete JSDoc comment |
| `IC-R1` | 157 | 1 | "The gates job is named by its matrix entry, so its checks are the matrix's check values." | restates | Restates `:158` `expect(workflow).toContain("  gates:\n    name: ${{ matrix.check }}\n")` | Delete prose comment |
| `IC-R2` | 357 | 1 | "A pre-existing AGENTS.md is the user's file: adding the block is a diff they accept with --force." | restates | Restates `:319` `"an existing AGENTS.md gets the block only with --force"` and `:358` `init(cwd, ["--force"])` | Delete prose comment |
| `IC-W1` | 423 (423–424) | 2 | "Keep the worktree scope separate: `git config --worktree` otherwise falls back…" | workaround | `.archgate/adrs/WRK-029-init-complete-git-worktree-config-fallback.md` | Delete prose comments; keep `git(cwd, "config", "extensions.worktreeConfig", "true")` at `:425` and file path intact |
| `IC-R3` | 449 | 1 | "An allowlist, so any installer, reset, stage, stash or other spawn fails it." | restates | Restates `:445` title `"init spawns only its read-only Git queries and the one repo-local hooksPath write"` and `:450` `expect(calls).toEqual([...])` | Delete prose comment |

---

#### `test/init.hardening.test.ts` → `test/init.validation.test.ts` (3 prose comments; 28 expects)

*C48 rename:* rename `test/init.hardening.test.ts` to `test/init.validation.test.ts` in Ticket `33` (remove old entry from `.superman/comment-baselines.json`). *Comment-free cases left intact (4 cases, 18 expects):* `:94` (6), `:118` (5), `:164` (3), `:182` (4).

##### Per-case C10 split rows (3 tokens)

| Row | Case line | Comment lines | # | Existing title (expects) | Target split cases (subject, condition, outcome) |
|---|---:|---|---:|---|---|
| `IH-C1` | 131 | 150, 151, 158 | 3 | "init validates an existing repository .npmrc against provisioning rules" (10) | 1. `init refuses an existing .npmrc that omits ignore-scripts and flags LEFTHOOK=0 without writing files` (5)<br>2. `init treats an existing .npmrc with ignore-scripts=true that differs from the template as a generated-file diff` (3)<br>3. `init --force replaces an unsafe .npmrc with the reviewed template` (2) |

---

#### `test/init.mutation.test.ts` (4 prose comments; 52 expects)

*Comment-free cases left intact (21 cases, 43 expects):* `:124` (5), `:140` (3), `:152` (4), `:166` (3), `:203` (5), `:216` (2), `:227` (2), `:242` (1), `:257` (1), `:264` (1), `:270` (3), `:279` (3), `:289` (2), `:300` (1), `:305` (1), `:318` (1), `:335` (1), `:352` (1), `:373` (1), `:422` (1), `:440` (1). Single-behavior case `:393` (1 expect) stays intact after deleting `IM-R1`.

##### Individual rows (3 tokens)

| Row | Line | # | First words | Class | Destination | Ticket 33 action |
|---|---:|---:|---|---|---|---|
| `IM-N1` | 19 | 1 | "A canned host for `git` commands. `routes` maps `\"git <argv>\"` to a result;…" | name | Rename `fakeHost` (`:25`) to `strictSequentialGitHost` | Rename helper and call sites, then delete JSDoc comment |
| `IM-R1` | 396 (396–397) | 2 | "The conflict check reads the worktree value as absent; the enable step then…" | restates | Restates `:393` title `"a worktree hooksPath that appears between the two reads takes precedence"` and 2-element route array at `:403–406` | Delete prose comments |

##### Per-case C10 split rows (1 token)

| Row | Case line | Comment lines | # | Existing title (expects) | Target split cases (subject, condition, outcome) |
|---|---:|---|---:|---|---|
| `IM-C1` | 177 | 184 | 1 | "polyglot --force keeps default gates when existing config is {}, [], or lacks an object gates field" (8) | 1. `polyglot init without --force refuses an existing config missing gates or containing a JSON array as differing` (5; `:178–193`)<br>2. `polyglot init --force restores default gates when existing config is {}, [], or has a non-object gates field` (3 in loop of 4; `:194–200`) |

---

#### `test/init.test.ts` (1 prose comment; 17 expects)

*Comment-free cases left intact (2 cases, 17 expects):* `:72` (7), `:91` (10).

##### Individual rows (1 token)

| Row | Line | # | First words | Class | Destination | Ticket 33 action |
|---|---:|---:|---|---|---|---|
| `IN-N1` | 28 | 1 | "A resolved profile for the adopting repository, outside the fixture's tree." | name | Rename `profilePath` (`:29`) to `writeExternalCiProfilePath` | Rename helper and call sites, then delete JSDoc comment |

---

#### `test/main.test.ts` (4 prose comments; 7 expects: 1 helper + 6 in tests)

All 3 test cases (`:46` 1 expect, `:50` 1 expect, `:59` 4 expects) are comment-free and **MUST keep their exact titles verbatim** (`WRK-008` pins all three titles). Keep file path intact (`WRK-028`).

##### Individual rows (4 tokens)

| Row | Line | # | First words | Class | Destination | Ticket 33 action |
|---|---:|---:|---|---|---|---|
| `MN-W1` | 7 (7–10) | 4 | "The entry reads its host when it loads, so each test installs a recording Deno first…" | workaround | `.archgate/adrs/WRK-028-main-test-vitest-reset-modules-and-g9-replay.md` | Delete prose comments; keep `expect(existsSync(...)).toBe(true)`, `vi.resetModules()`, file path, and all 3 test titles verbatim |

---

#### `test/next.test.ts` (2 prose comments; 61 expects — re-measured on `892cbf2b`)

*Comment-free cases left intact (15 cases, 49 expects):* `:109` (2), `:155` (2), `:182` (1), `:214` (2), `:225` (2), `:268` (1), `:306` (7), `:351` (3), `:400` (2), `:437` (2), `:486` (5), `:520` (10), `:566` (7), `:607` (1), `:689` (2; updated on `892cbf2b` to `"next uses derived readiness from blockers for ready-for-agent and rejects Status: open"`).

##### Per-case C10 split rows (2 tokens)

| Row | Case line | Comment lines | # | Existing title (expects) | Target split cases (subject, condition, outcome) |
|---|---:|---|---:|---|---|
| `NX-C1` | 621 | 641, 662 | 2 | "next isolates spec-scoped claims across specs, encodes baseBranch in forge URLs, and handles ls-tree -z modes" (12) | 1. `next isolates spec-scoped claims across specs, encodes baseBranch in forge URLs, and ignores symlink 120000 tickets in ls-tree -z` (3)<br>2. `next resolves relative --git-common-dir against cwd and ignores invalid base ticket slugs or filenames` (9) |

---

#### `test/pr.open.test.ts` (6 prose comments; 213 expects: 3 helper + 210 in tests — re-measured on `892cbf2b`)

All 80 comment-free test cases (`:323` through `:1966`, 208 expects, including the 3-expect case added at `:1747` on `892cbf2b`) and single-behavior case `:865` (`"a push remote read failure is a tool error"`, 2 expects) stay intact. Preserve C40 `hangingChild()` + `vi.useFakeTimers()` (`:145, :1408, :1641`) verbatim.

##### Individual rows (6 tokens)

| Row | Line | # | First words | Class | Destination | Ticket 33 action |
|---|---:|---:|---|---|---|---|
| `PRO-R1` | 11 (11–12) | 2 | "The base's run() carries the ticket 02 options/result. The cast keeps G9's base compile…" | restates | Obsolete historical G9 base-replay note (`src/cli.ts:run` already carries full `RunOptions` on `892cbf2b`; `ticket 02` deleted per C6) | Delete prose comments; keep helper behavior intact |
| `PRO-R2` | 251 | 1 | "Retained for G9 base replay (d37ff73): base `pr open` calls --push without --all." | restates | Obsolete historical G9 base-replay note (`d37ff73` already merged) | Delete prose comment; keep route intact |
| `PRO-R3` | 268 | 1 | "Retained for G9 base replay (d37ff73): base `pr open` runs bare `git push`." | restates | Obsolete historical G9 base-replay note (`d37ff73` already merged) | Delete prose comment; keep route intact |
| `PRO-R4` | 272 | 1 | "Retained for G9 base replay (d37ff73): base `pr open` lists PRs via `gh pr list`." | restates | Obsolete historical G9 base-replay note (`d37ff73` already merged) | Delete prose comment; keep route intact |
| `PRO-R5` | 870 | 1 | "Retained for G9 base replay (d37ff73): base `pr open` calls --push without --all." | restates | Obsolete historical G9 base-replay note (`d37ff73` already merged) | Delete prose comment; keep route intact |

---

#### `test/provision.test.ts` (2 prose comments; 17 expects)

*Comment-free cases left intact (5 cases, 14 expects):* `:4` (2), `:24` (3), `:36` (1), `:44` (3), `:51` (5).

##### Per-case C10 split rows (2 tokens)

| Row | Case line | Comment lines | # | Existing title (expects) | Target split cases (subject, condition, outcome) |
|---|---:|---|---:|---|---|
| `PRV-C1` | 10 | 16, 20 | 2 | "LEFTHOOK=0 alone is not a lifecycle-script suppression" (3) | 1. `provisioningErrors reports both missing suppression and LEFTHOOK=0 when lifecycle scripts are unsuppressed` (1)<br>2. `provisioningErrors reports only missing suppression when LEFTHOOK is unset` (1)<br>3. `provisioningErrors accepts LEFTHOOK=0 once the reviewed .npmrc suppresses lifecycle scripts` (1) |

---

#### `test/receipt.ci.test.ts` (2 prose comments; 36 expects: 1 helper + 35 in tests)

All 6 test cases (`:36` 5, `:58` 8, `:77` 3, `:99` 1, `:109` 10, `:198` 8) are comment-free and stay intact.

##### Individual rows (2 tokens)

| Row | Line | # | First words | Class | Destination | Ticket 33 action |
|---|---:|---:|---|---|---|---|
| `RCI-R1` | 12 (12–13) | 2 | "Base's createReceipt/writeReceipt types predate gate.nightly, deferred verdicts, inputIntegrity…" | restates | Obsolete historical G9 base-replay note (`src/receipt.ts` already carries all those fields on `892cbf2b`) | Delete prose comments; keep helper behavior intact |

---

#### `test/runtime.test.ts` (21 prose comments; 96 expects)

*Comment-free cases left intact (31 cases, 54 expects):* `:56` (1), `:63` (1), `:101` (3), `:110` (1), `:227` (5), `:249` (2), `:263` (8), `:301` (1), `:311` (1), `:334` (2), `:343` (2), `:364` (1), `:379` (1), `:394` (1), `:409` (1), `:415` (1), `:430` (1), `:437` (2), `:445` (1), `:452` (1), `:459` (1), `:466` (1), `:470` (2), `:479` (1), `:487` (1), `:493` (1), `:499` (1), `:505` (2), `:519` (3), `:557` (2), `:835` (2). Single-behavior case `:318` (`"a compiled runtime form is refused at doctor scope"`, 3 expects, cited in `.scratch/comment-policy/harvest/src-2.md:1243`) stays intact after deleting `RTM-W2`. Keep file path intact (`WRK-027`) and preserve C40 `hangingChild()` + `vi.useFakeTimers()` (`:168, :520`) verbatim.

##### Individual rows (4 tokens)

| Row | Line | # | First words | Class | Destination | Ticket 33 action |
|---|---:|---:|---|---|---|---|
| `RTM-W1` | 207 (207–209) | 3 | "Real `deno eval` always sees `$deno$eval.mts`, never the caller's mainModule…" | workaround | `.archgate/adrs/WRK-027-runtime-test-deno-compiled-and-eval-main-module.md` | Delete prose comments; keep the `deno eval` stub route at `:210` and file path intact |
| `RTM-W2` | 324 | 1 | "In Deno 2.x compiled binaries, Deno.mainModule stays a virtual source path while Deno.build.standalone is true." | workaround | `.archgate/adrs/WRK-027-runtime-test-deno-compiled-and-eval-main-module.md` | Delete prose comment; keep `:318` title and all 3 assertions intact |

##### Per-case C10 split rows (17 tokens)

| Row | Case line | Comment lines | # | Existing title (expects) | Target split cases (subject, condition, outcome) |
|---|---:|---|---:|---|---|
| `RTM-C1` | 582 | 604, 614, 670, 680, 681, 701, 716, 729, 744, 752, 761, 770, 782, 789, 802, 821, 829 | 17 | "probeRuntime admits a standalone compiled binary pinned in tool-assets.json without SUPERMAN_DENO_BIN and rejects tampered or incomplete compiled identity" (39) | 1. `hostRuntimeIdentity ignores non-string version.deno values` (1)<br>2. `verifyRuntime and probeRuntime enforce source-form checks when observed.form is source and admit a pinned standalone compiled binary without SUPERMAN_DENO_BIN` (10)<br>3. `probeRuntime resolves a symlinked compiled execPath via realpathSync and hashes target bytes` (3)<br>4. `probeRuntime hashes compiled execPath rather than SUPERMAN_DENO_BIN and never spawns SUPERMAN_DENO_BIN --version` (3)<br>5. `probeRuntime rejects a tampered compiled execPath even when SUPERMAN_DENO_BIN points to a binary matching compiledBinarySha256` (2)<br>6. `verifyRuntime refuses non-standalone mainModule matching execPath even when compiledBinarySha256 is pinned` (1)<br>7. `verifyRuntime refuses source-form observation with standalone true even when compiledBinarySha256 is pinned` (1)<br>8. `probeRuntime refuses to hash a non-regular special device path such as /dev/null as a compiled executable` (3)<br>9. `probeRuntime fails verification on a tampered declared digest in a compiled runtime` (2)<br>10. `probeRuntime fails executable digest comparison on a tampered compiled binary` (2)<br>11. `probeRuntime fails digest check on a missing compiled binary file or missing execPath` (4)<br>12. `probeRuntime fails closed when deno version is missing from compiled host identity` (2)<br>13. `probeRuntime rejects when host identity throws or a non-standalone host omits SUPERMAN_DENO_BIN` (2)<br>14. `probeRuntime refuses unaccepted superman status or non-64-hex binarySha256 without SUPERMAN_DENO_BIN` (1 in loop of 5)<br>15. `probeRuntime rejects an unpinned compiled binary when tool-assets.json omits superman` (1)<br>16. `probeRuntime throws RuntimeProbeError cleanly when tool-assets.json omits the deno section` (1) |

---

#### `test/templates.test.ts` (3 prose comments; 69 expects)

*Comment-free cases left intact (15 cases, 66 expects):* `:27` (4), `:34` (3), `:41` (6), `:54` (4), `:143` (2), `:149` (4), `:161` (3), `:169` (5), `:177` (3), `:188` (1 in `test.each` of 9), `:202` (16), `:234` (3), `:264` (2), `:288` (1), `:303` (9). *Comment-free title rewrite:* `:63` (0 comments, 3 expects) drops `§5.3` per title-rewrite table above.

##### Individual rows (3 tokens)

| Row | Line | # | First words | Class | Destination | Ticket 33 action |
|---|---:|---:|---|---|---|---|
| `TM-R1` | 185 (185–187) | 3 | "The version parser is a pure function, so its edge cases run without a process…" | restates | Process rationale/origin note (`G6 slow lane, PR #9 run 46964692538` deleted per C6); `:188` `test.each` directly asserts `lefthookVersion` | Delete prose comments |

---

#### `test/support/affectedEnv.ts` (2 prose comments; 0 expects)

Exported APIs stay intact per Ticket `33`.

##### Individual rows (2 tokens)

| Row | Line | # | First words | Class | Destination | Ticket 33 action |
|---|---:|---:|---|---|---|---|
| `SAE-R1` | 88 | 1 | "Builds an isolated child environment scrubbed of host CI, GitHub Actions, Git override…" | restates | Restates `cleanAffectedEnv` (`:93–110`) and `SAFE_ENV_KEYS` | Delete JSDoc comment; keep exported name intact |
| `SAE-R2` | 134 | 1 | "Runs git with a scrubbed environment and deterministic test commit identity." | restates | Restates `gitIn` (`:135–147`) | Delete JSDoc comment; keep exported name intact |

---

#### `test/support/changeModel.ts` (3 prose comments; 0 expects)

Exported APIs stay intact per Ticket `33`.

##### Individual rows (3 tokens)

| Row | Line | # | First words | Class | Destination | Ticket 33 action |
|---|---:|---:|---|---|---|---|
| `SCM-R1` | 6 | 1 | "An enabled `affected` block with every other option at a fixed test value, then `overrides`." | restates | Restates `affectedBlock` (`:7–29`) | Delete JSDoc comment; keep exported name intact |
| `SCM-R2` | 31 | 1 | "A generated `superman.config.json` with `affectedBlock(overrides)` as its `affected` block." | restates | Restates `affectedConfig` (`:32–45`) | Delete JSDoc comment; keep exported name intact |
| `SCM-R3` | 50 | 1 | "An in-memory branch diff whose candidate tree is `files`; `readBlob` serves candidate contents…" | restates | Restates `memoryDiff` (`:54–72`) | Delete JSDoc comment; keep exported name intact |

---

#### `test/support/execHost.ts` (7 prose comments; 0 expects)

Exported APIs stay intact per Ticket `33`; keep file path intact (`WRK-026`) and preserve G9 base-replay independence (no import of `src/toolEnv.ts`, C49).

##### Individual rows (7 tokens)

| Row | Line | # | First words | Class | Destination | Ticket 33 action |
|---|---:|---:|---|---|---|---|
| `SEH-W1` | 8 | 1 | "A PATH lookup with the same bare-name rule the Deno host applies." | workaround | `.archgate/adrs/WRK-026-exec-host-g9-replay-and-deno-command-bridge.md` | Delete JSDoc comment; keep `resolveExecutable` and file path intact |
| `SEH-W2` | 17 | 1 | "The environment a child gets when the product spawns it without an explicit one… It does not import src/toolEnv.ts…" | workaround | `.archgate/adrs/WRK-026-exec-host-g9-replay-and-deno-command-bridge.md` | Delete JSDoc comment; keep `inheritedEnvironment` free of `src/toolEnv.ts` import and exported name intact |
| `SEH-W3` | 36 | 1 | "The real host: `node:child_process` behind the product's `ExecHost` seam. Vitest runs on Node…" | workaround | `.archgate/adrs/WRK-026-exec-host-g9-replay-and-deno-command-bridge.md` | Delete JSDoc comment; keep `nodeHost` and exported name intact |
| `SEH-R1` | 109 | 1 | "One command as the host saw it." | restates | Restates exported `type Call` (`:110`) | Delete JSDoc comment; keep exported name intact |
| `SEH-R2` | 112 | 1 | "What a command answers: its output and exit status, or a missing executable." | restates | Restates exported `type Reply` (`:113`) | Delete JSDoc comment; keep exported name intact |
| `SEH-R3` | 115 | 1 | "A table row: the first row whose test matches a command answers it." | restates | Restates exported `type Row` (`:116`) | Delete JSDoc comment; keep exported name intact |
| `SEH-R4` | 127 | 1 | "A host that runs no process: each command is answered from `table`, and a command no row matches exits 1…" | restates | Restates exported `responderHost` (`:131–176`) | Delete JSDoc comment; keep exported name intact |

---

#### `test/support/gateRepo.ts` (6 prose comments; 0 expects)

All exported APIs (`GateRepo`, `createGateRepo`, `commitChange`, `GateRun`, `runGate`, `runAffectedEntry`, `scopeOf`) stay intact per Ticket `33`; only private helper `readReceipt` (`:88`) is renamed.

##### Individual rows (6 tokens)

| Row | Line | # | First words | Class | Destination | Ticket 33 action |
|---|---:|---:|---|---|---|---|
| `SGR-R1` | 19 | 1 | "A real Git repository for gate runs, removed by `dispose`." | restates | Restates exported `type GateRepo` (`:20`) | Delete JSDoc comment; keep exported name intact |
| `SGR-R2` | 30 | 1 | "Commits `config` and `files` on `main`, then checks out `ticket/demo-13`…" | restates | Restates exported `createGateRepo` (`:36–70`) | Delete JSDoc comment; keep exported name intact |
| `SGR-N1` | 87 | 1 | "The run's receipt; a gate that stops before writing one leaves none, so the code and stderr assertions report why." | name | Rename private `readReceipt` (`:88`) to `readReceiptOrEmpty` | Rename private helper at `:88`, `:105`, `:131`, then delete JSDoc comment |
| `SGR-R3` | 93 | 1 | "Runs `superman gate <args>` through the real host, recording every spawned argv." | restates | Restates exported `runGate` (`:94–106`) | Delete JSDoc comment; keep exported name intact |
| `SGR-R4` | 108 | 1 | "Runs `superman gate pre-pr --affected` through the gate entry point itself… The options travel as a variable…" | restates | Restates exported `runAffectedEntry` (`:113–132`); stale G9 base-replay excess-property note (`src/gates/gateRunner.ts` `GateRunnerOptions` already declares `cachedPasses`/`safetyLedger` on `892cbf2b`) | Delete JSDoc comment; keep `const options = ...` and exported name intact |
| `SGR-R5` | 134 | 1 | "The `evidence.scope` a gate result recorded." | restates | Restates exported `scopeOf` (`:135–138`) | Delete JSDoc comment; keep exported name intact |

---

#### `test/support/git.ts` (2 prose comments; 0 expects)

Exported APIs stay intact per Ticket `33`.

##### Individual rows (2 tokens)

| Row | Line | # | First words | Class | Destination | Ticket 33 action |
|---|---:|---:|---|---|---|---|
| `SGT-R1` | 7 | 1 | "Git without the host's system config, with the fixture's own `node_modules/.bin` first on PATH…" | restates | Restates exported `git` (`:11–23`) | Delete JSDoc comment; keep exported name intact |
| `SGT-R2` | 25 | 1 | "A fresh repository whose commits need no host Git identity or signing." | restates | Restates exported `initRepo` (`:26–33`) | Delete JSDoc comment; keep exported name intact |

## Destinations this PR writes

- **`.archgate/adrs/WRK-021-audit-github-api-and-gh-cli.md`** (rows `AU-W1`–`AU-W3`, plus `/commits/` note in `AU-R2`), scoped to `test/audit.test.ts`: GitHub REST `/pulls?state=closed` omitting `merged_by` (C41 `17-AU16`), `/activity` cursor pagination, `/commits/{sha}` vs `/git/commits/{sha}`, and `gh api` `--include`/`--slurp` / `gh run download` framing.
- **`.archgate/adrs/WRK-022-merge-ready-github-api-and-gh-cli.md`** (rows `MR-W1`–`MR-W3`, plus `/commits/` note in `MR-R3`), scoped to `test/merge-ready.test.ts`: GitHub newest-first duplicate artifact ordering (C41 `17-MR30`), `/commits/{sha}` vs `/git/commits/{sha}`, `gh api` HTTP status stderr / `--slurp`, and `gh run download` flat single-artifact extraction beside internal bootstrap subdirectories.
- **`.archgate/adrs/WRK-023-compiler-projects-tsrs.md`** (rows `CP-W1`–`CP-W9`), scoped to `test/changeAware.compilerProjects.test.ts`: `tsrs` `TS6307` composite/argv/`.d.ts`/`.json` boundaries, emitted declaration / `.tsbuildinfo` reads, and `node_modules` / pnpm store / source symlink traversal (C41).
- **`.archgate/adrs/WRK-024-affected-tsprovider-cpu-budget.md`** (row `TP-W1`), scoped to `test/affected.tsProvider.test.ts`: Stryker mutant instrumentation skip and Vitest V8 coverage / shared-CI `6,000 ms` CPU budget relaxation.
- **`.archgate/adrs/WRK-025-affected-monorepo-tool-contracts.md`** (rows `MO-W1`, `MO-W2`), scoped to `test/affected.monorepo.test.ts`: recorded `moon 2.4.3`, `nx 24.1.1`, and `turbo 2.11.14` CLI dialects, stdin/file protocols, and daemon-free env vars replayed through runtime-generated Node executables.
- **`.archgate/adrs/WRK-026-exec-host-g9-replay-and-deno-command-bridge.md`** (rows `SEH-W1`–`SEH-W3`, required by C49), scoped to `test/support/execHost.ts`: Deno 2.9.9 bare-name `PATH` lookup / synchronous `NotFound`, G9 base-replay decoupling of `inheritedEnvironment` from `src/toolEnv.ts`, and Node `child_process` / Web Streams adaptation with owned-PID signal guards.
- **`.archgate/adrs/WRK-027-runtime-test-deno-compiled-and-eval-main-module.md`** (rows `RTM-W1`, `RTM-W2`), scoped to `test/runtime.test.ts`: Deno 2.9.9 compiled standalone virtual source `Deno.mainModule` and `deno eval` synthetic `$deno$eval.mts` route under G9 replay.
- **`.archgate/adrs/WRK-028-main-test-vitest-reset-modules-and-g9-replay.md`** (row `MN-W1`), scoped to `test/main.test.ts`: Vitest 5.1.2 ESM module caching (`vi.resetModules()`) and G9 `AssertionError`-only `feature-red` entrypoint existence check.
- **`.archgate/adrs/WRK-029-init-complete-git-worktree-config-fallback.md`** (row `IC-W1`), scoped to `test/init.complete.test.ts`: enabling `extensions.worktreeConfig` so Git's `git config --worktree` does not alias `--local` and mask the repo-local `core.hooksPath` conflict check.
- **`.archgate/adrs/WRK-030-skills-policy-claude-code-git-subdir-cache.md`** (rows `SP-W1`, `SP-W2`), scoped to `test/skills-policy.test.ts`: Claude Code `2.1.334` `git-subdir` stripped plugin cache layout (tolerating unconfigured siblings) and rejection of auto-discovered root components.
- **`.archgate/adrs/WRK-032-skills-test-claude-code-git-subdir-cache.md`** (rows `SK-W1`, `SK-W2`; `WRK-031` reserved for parallel `spec/comment-policy-burn-test-3`), scoped to `test/skills.test.ts`: end-to-end `skills verify` fixtures modeling Claude Code `2.1.334` `git-subdir` stripped plugin caches and `TWELVE_SKILLS` (`mattpocock/skills@59db609e`).
- **Ticket `25`, `26`, `27`, `32`, and `33` status flips:** `.scratch/comment-policy/issues/{25,26,27,32,33}-*.md` move from `Status: blocked` to `Status: ready-for-agent` now that Ticket `24` (`#198`, `79a91790`) is merged and `resolved` on `main` (spec *Tickets*).
- **Sibling fixture manifest:** `test/fixtures/MANIFEST.json` lands in Ticket `27`'s PR (not this spec PR) per C49.
- **No glossary term, no why ADR, no C35 missing test, no tool directives, no doctests.** Every behavioral invariant is already asserted in place, every domain term is already in `GLOSSARY.md`, and zero `test/` mutation dispositions exist (story 46).
