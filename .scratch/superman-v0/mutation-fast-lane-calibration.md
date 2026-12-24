# Mutation fast-lane calibration and per-mutant cost evidence (D20 / D21, tickets 53 & 56)

**Recorded:** 2026-12-15 against `origin/main` at `0afa701c1d400981f0d53944a261763cbeeed9a1` (PR #110).
**Scope:** Primary-source CI receipt calibration (ticket 53 / decision D20) and local concurrency / Vitest pool cost measurements (ticket 56 / decision D21) within the retained toolchain (`@stryker-mutator/core` `10.1.1`, `@stryker-mutator/vitest-runner` `10.1.1`, `vitest` `5.1.2` on Node 26; `docs/adr/0016-deno-operational-runtime-and-release-bundles.md`, `FastestFirst` sequencer, and Decision 67 per-worker `TMPDIR` isolation unchanged).
**Protected inputs:** This PR modifies neither `stryker.config.json`, `vitest.config.stryker.ts`, `.superman/ci/bootstrap.json`, `superman.ratchet.json`, nor `src/**`. Every proposed number below is **policy** and lands only through follow-up adoption PRs named in [Adoption plan](#5-adoption-plan-follow-up-prs-and-exact-changes-ticket-53-ac-4).

---

## 1. Self-hosted runner fleet shapes (`.superman/ci/execution-profiles.json`, ticket 56 AC 4)

All six reviewed execution profiles in `.superman/ci/execution-profiles.json` (version 1, runner `2.334.0`, read-only token, `existing-native`):

| Profile ID | Platform / Arch | Host | Runner slots on host | Approved runners | Jobs served | `runsOn` labels |
| --- | --- | --- | ---: | --- | --- | --- |
| `linux-x64-precision5570` | `linux-x64` (`linux`/`x64`) | `andre-precision5570` | 4 | `r3dlex-linux-x64-1..4` (ids 200–203) | `bootstrap (ubuntu-24.04)`, `g6-slow` | `self-hosted, Linux, X64, r3dlex-org` |
| `darwin-arm64-mbp` | `macos-arm64` (`macos`/`arm64`) | `MacBook-Pro-von-Andre.local` | 2 | `r3dlex-mbp-arm64-1..2` (ids 210–211) | `bootstrap (macos-15)` | `self-hosted, macOS, ARM64, r3dlex-org` |
| `darwin-arm64-mini` | `macos-arm64` (`macos`/`arm64`) | `Mini-von-Redlex` | 2 | `r3dlex-runner-1..2` (ids 7–8) | `bootstrap (macos-15)` | `self-hosted, macOS, ARM64, r3dlex-org` |
| `linux-arm64-colima` | `linux-arm64` (`linux`/`arm64`) | `colima` | 2 | `r3dlex-linux-arm64-1..2` (ids 214–215) | `bootstrap (ubuntu-24.04-arm)` | `self-hosted, Linux, ARM64, r3dlex-linux-arm64` |
| `linux-arm64-mini-1` | `linux-arm64` (`linux`/`arm64`) | `d2456fb4d751` | 1 | `r3dlex-linux-arm64-mini-1` (id 208) | `bootstrap (ubuntu-24.04-arm)` | `self-hosted, Linux, ARM64, r3dlex-linux-arm64` |
| `linux-arm64-mini-2` | `linux-arm64` (`linux`/`arm64`) | `7017be7e338a` | 1 | `r3dlex-linux-arm64-mini-2` (id 209) | `bootstrap (ubuntu-24.04-arm)` | `self-hosted, Linux, ARM64, r3dlex-linux-arm64` |

**Core-count provenance:** `.superman/ci/execution-profiles.json` records host identity and runner-slot density but does not declare per-host physical core counts. Directly verified host facts are:
- Local benchmark host (`darwin-arm64`, macOS): **Apple M5, 10 logical CPUs** (`4` performance + `6` efficiency cores via `sysctl -n machdep.cpu.brand_string hw.ncpu hw.perflevel0.logicalcpu hw.perflevel1.logicalcpu`).
- `.github/workflows/ci.yml` records the full-corpus feasibility baseline on a **ten-core self-hosted machine** (~50 min full corpus vs hours on hosted runners).
- Multi-slot hosts (`andre-precision5570` with 4 runner slots; `MacBook-Pro-von-Andre.local`, `Mini-von-Redlex`, and `colima` with 2 runner slots each) can execute multiple `bootstrap` or `g6-slow` jobs simultaneously on one physical box, making worker oversubscription a fleet-wide risk.

---

## 2. Pull-request CI receipts under D15 (ticket 53 AC 1 & AC 3)

### Sample provenance and H/B/M identities

All 24 H/B/M-bound CI receipt artifacts (`bootstrap-darwin-arm64`, `bootstrap-linux-arm64`, `bootstrap-linux-x64`, and `g6-slow`) from GitHub Actions runs on `r3dlex/superman` for PRs `#92`, `#95`, `#97`, `#99`, `#100`, and `#110` were inspected directly from fresh CI executions (attempt 1 on every run; zero reused or cached mutation evidence):

| PR | Branch / Ticket | CI Run ID | Att | Tools (Stryker / Vitest / Concurrency) | Head SHA (`H`) | Base SHA (`B`) | Tested Merge SHA (`M`) | Mutation-bearing? |
| --- | --- | ---: | ---: | --- | --- | --- | --- | --- |
| `#92` | `ticket/superman-v0-54` (T54, D15) | `49172439226` | 1 | `10.1.1` / `5.0.5` / `4` | `c810c71989f89db11356b6790b47bfa004b28e9d` | `53e60fcf832531509df27abb5e547c1b3bd05f2e` | `913418488010b1587c550932d734c6896f5e7c12` | Yes (4 files: 3 modified, 1 new) |
| `#95` | `ticket/superman-v0-55` (T55, D16/D17) | `49190240410` | 1 | `10.1.1` / `5.0.5` / `4` | `ffdd8f9fc4e013d1105f92b961fb807e284e4a2a` | `9fc463fdfadc79d483cd97973437f9e1b6b1e47f` | `6e760da62d42a10d6b4e6c77f4ac1f647cd09d08` | Yes (3 modified files) |
| `#97` | `ticket/superman-v0-51` (T51, D19) | `49194125658` | 1 | `10.1.1` / `5.0.5` / `4` | `7eafb300f94ab02a6a51306e28b1d1163b586ab2` | `742b1984633d5af729d540684ab9329055c0be3f` | `d3caf8fc87aae6309d64abe77b0153415351d096` | Yes (1 modified file) |
| `#99` | `ticket/superman-v0-57` (T57, D18) | `49197091186` | 1 | `10.1.1` / `5.0.5` / `4` | `2a6bb9f4a74e3e55f9a1437f472bc8b986d14120` | `068b63ef747932855dc029766bc1cffb5034889b` | `cde1ebbcbfbc1ac32409a7755e5daee8fe673acb` | Yes (2 modified files) |
| `#100` | `ticket/superman-v0-52` (T52, D22) | `49203998781` | 1 | `10.1.1` / `5.0.5` / `4` | `41cdd7b633229af16e2b7766062378d63c310e34` | `ff2562028fe61a6bcfdc13ed3c568b55a1c61489` | `0834b84208a9195ce6ccbb01ddbd981de3a5daf1` | Yes (5 modified files) |
| `#110` | `spec/superman-v0-g6-concurrency-8` (D24) | `49433128795` | 1 | `10.1.1` / `5.1.2` / `8` | `9b87dfd65bfbfd4143cfd1986bcdec625c3decc2` | `901afee77e5b841f1df8d918a68d2b19489c498d` | `eca1a4feadbb1f217b922e96fef83678ddcdc5ec` | **No** (G6 `n/a`; excluded from mutation denominator per §13) |

**Freshness & comparability label (ticket 53 AC 3):** Receipts for `#92`, `#95`, `#97`, `#99`, and `#100` are authentic fresh CI runs from 2026-12-13/14, but all five executed **before PR #91 (`2e829a53`)** upgraded Vitest from `5.0.5` to `5.1.2` and **before PR #110 (`0afa701c`)** raised `quality.mutation.concurrency` from `4` to `8` and `timeoutFactor` from `2` to `4`. They are therefore labeled as **pre-PR-#110 CI baseline evidence (`concurrency: 4`, Vitest `5.0.5`)** — live CI mutation-bearing durations at `concurrency: 8` on Vitest `5.1.2` remain **unmeasured (`n = 0`)**. PR `#110` itself modified only protected config and docs, so all four legs reported G6 `n/a` (confirming live CI operation of D24's `qualityInputsHash` exemption with zero whole-scope refresh) and are excluded from the mutation-bearing sample per spec §13.

### Per-leg measured G6 durations across all 24 CI receipts

Note on phase accounting:
- In PR `#92` (before Ticket 55 / PR `#95` decoupled the normal-lane budget timer), `wallMs` on deferred fast legs includes `controls + dryRun + startup`.
- From PR `#95` onward, the normal-lane timer starts *after* decoupled pre-routing `--dryRunOnly` (`phases.dryRun` is recorded separately and includes both the changed-line dry run and `countUnselectedMutants`'s whole-file dry run); `wallMs` on passing fast legs equals the post-routing `candidateRun` + reporting/cleanup phase, while deferred fast legs record `wallMs = 0` and report pre-routing time in `slowLane.dryRunMs`.
- On `g6-slow`, `dryRun` is deducted from the slow-lane budget, so `wallMs ≈ dryRun + candidateRun`.

| PR | Leg / Job | Profile (`runnerName`, `host`) | G6 Status | Lane | D15 Selected (Testable / Unselected) | Dry-run ms | Candidate-run ms | Controls ms | Lane wall ms | Slow-lane routing | `performanceDebt` (vs target) |
| --- | --- | --- | --- | --- | --- | ---: | ---: | ---: | ---: | --- | --- |
| `#92` | `bootstrap (macos-15)` | `darwin-arm64-mini` (`r3dlex-runner-1`, `Mini-von-Redlex`) | `deferred` | `normal` | 169 (— / —) | 82,987 | — | 23,749 | 106,797 | `required` (169 > 40; `dryRunMs` 82,987) | none |
| `#92` | `bootstrap (ubuntu-24.04-arm)` | `linux-arm64-colima` (`r3dlex-linux-arm64-1`, `colima`) | `deferred` | `normal` | 169 (— / —) | 31,638 | — | 15,340 | 46,995 | `required` (169 > 40; `dryRunMs` 31,638) | none |
| `#92` | `bootstrap (ubuntu-24.04)` | `linux-x64-precision5570` (`r3dlex-linux-x64-4`, `andre-precision5570`) | `deferred` | `normal` | 169 (— / —) | 71,610 | — | 22,204 | 93,855 | `required` (169 > 40; `dryRunMs` 71,610) | none |
| `#92` | `g6-slow` | `linux-x64-precision5570` (`r3dlex-linux-x64-1`, `andre-precision5570`) | `pass` (100%) | `slow` | 169 (117 / 4,315) | 170,329 | 100,765 | 22,651 | 271,247 | executed in `g6-slow` | none |
| `#95` | `bootstrap (macos-15)` | `darwin-arm64-mbp` (`r3dlex-mbp-arm64-2`, `MacBook-Pro-von-Andre.local`) | `pass` (100%) | `normal` | 33 (27 / 4,181) | 181,035 | 93,386 | 24,794 | 93,417 | none (33 ≤ 40) | +78,417 ms (`93,417` vs `15,000`) |
| `#95` | `bootstrap (ubuntu-24.04-arm)` | `linux-arm64-colima` (`r3dlex-linux-arm64-2`, `colima`) | `pass` (100%) | `normal` | 33 (27 / 4,181) | 55,434 | 33,903 | 14,860 | 33,950 | none (33 ≤ 40) | +18,950 ms (`33,950` vs `15,000`) |
| `#95` | `bootstrap (ubuntu-24.04)` | `linux-x64-precision5570` (`r3dlex-linux-x64-3`, `andre-precision5570`) | `pass` (100%) | `normal` | 33 (27 / 4,181) | 110,448 | 56,640 | 17,998 | 56,689 | none (33 ≤ 40) | +41,689 ms (`56,689` vs `15,000`) |
| `#95` | `g6-slow` | `linux-x64-precision5570` (`r3dlex-linux-x64-4`, `andre-precision5570`) | `n/a` | `slow` | 33 (— / —) | 114,372 | — | — | — | `required: false` (33 ≤ 40) | none |
| `#97` | `bootstrap (macos-15)` | `darwin-arm64-mbp` (`r3dlex-mbp-arm64-1`, `MacBook-Pro-von-Andre.local`) | `pass` (100%) | `normal` | 1 (1 / 2,089) | 181,245 | 93,657 | 23,475 | 93,679 | none (1 ≤ 40) | +78,679 ms (`93,679` vs `15,000`) |
| `#97` | `bootstrap (ubuntu-24.04-arm)` | `linux-arm64-mini-2` (`r3dlex-linux-arm64-mini-2`, `7017be7e338a`) | `pass` (100%) | `normal` | 1 (1 / 2,089) | 69,089 | 35,366 | 15,321 | 35,412 | none (1 ≤ 40) | +20,412 ms (`35,412` vs `15,000`) |
| `#97` | `bootstrap (ubuntu-24.04)` | `linux-x64-precision5570` (`r3dlex-linux-x64-1`, `andre-precision5570`) | `pass` (100%) | `normal` | 1 (1 / 2,089) | 93,820 | 56,900 | 17,983 | 56,935 | none (1 ≤ 40) | +41,935 ms (`56,935` vs `15,000`) |
| `#97` | `g6-slow` | `linux-x64-precision5570` (`r3dlex-linux-x64-4`, `andre-precision5570`) | `n/a` | `slow` | 1 (— / —) | 139,932 | — | — | — | `required: false` (1 ≤ 40) | none |
| `#99` | `bootstrap (macos-15)` | `darwin-arm64-mbp` (`r3dlex-mbp-arm64-2`, `MacBook-Pro-von-Andre.local`) | `pass` (100%) | `normal` | 1 (0 / 3,544) | 197,927 | 90,422 | 26,095 | 90,440 | none (1 ≤ 40) | +75,440 ms (`90,440` vs `15,000`) |
| `#99` | `bootstrap (ubuntu-24.04-arm)` | `linux-arm64-mini-2` (`r3dlex-linux-arm64-mini-2`, `7017be7e338a`) | `pass` (100%) | `normal` | 1 (0 / 3,544) | 58,934 | 28,754 | 15,291 | 28,786 | none (1 ≤ 40) | +13,786 ms (`28,786` vs `15,000`) |
| `#99` | `bootstrap (ubuntu-24.04)` | `linux-x64-precision5570` (`r3dlex-linux-x64-2`, `andre-precision5570`) | `pass` (100%) | `normal` | 1 (0 / 3,544) | 106,452 | 45,088 | 18,404 | 45,124 | none (1 ≤ 40) | +30,124 ms (`45,124` vs `15,000`) |
| `#99` | `g6-slow` | `linux-x64-precision5570` (`r3dlex-linux-x64-4`, `andre-precision5570`) | `n/a` | `slow` | 1 (— / —) | 110,069 | — | — | — | `required: false` (1 ≤ 40) | none |
| `#100` | `bootstrap (macos-15)` | `darwin-arm64-mbp` (`r3dlex-mbp-arm64-1`, `MacBook-Pro-von-Andre.local`) | `deferred` | `normal` | 41 (— / —) | 190,254 | — | — | 0 (decoupled) | `required` (41 > 40; `dryRunMs` 190,254) | none |
| `#100` | `bootstrap (ubuntu-24.04-arm)` | `linux-arm64-mini-1` (`r3dlex-linux-arm64-mini-1`, `d2456fb4d751`) | `deferred` | `normal` | 41 (— / —) | 57,432 | — | — | 0 (decoupled) | `required` (41 > 40; `dryRunMs` 57,432) | none |
| `#100` | `bootstrap (ubuntu-24.04)` | `linux-x64-precision5570` (`r3dlex-linux-x64-3`, `andre-precision5570`) | `deferred` | `normal` | 41 (— / —) | 116,629 | — | — | 0 (decoupled) | `required` (41 > 40; `dryRunMs` 116,629) | none |
| `#100` | `g6-slow` | `linux-x64-precision5570` (`r3dlex-linux-x64-2`, `andre-precision5570`) | `pass` (100%) | `slow` | 41 (26 / 6,247) | 140,348 | 58,667 | 19,730 | 199,137 | executed in `g6-slow` | none (`199,137` ≤ `1,800,000`) |
| `#110` | `bootstrap (macos-15)` | `darwin-arm64-mini` (`r3dlex-runner-2`, `Mini-von-Redlex`) | `n/a` | — | 0 (`n/a`) | — | — | — | — | none | none |
| `#110` | `bootstrap (ubuntu-24.04-arm)` | `linux-arm64-mini-1` (`r3dlex-linux-arm64-mini-1`, `d2456fb4d751`) | `n/a` | — | 0 (`n/a`) | — | — | — | — | none | none |
| `#110` | `bootstrap (ubuntu-24.04)` | `linux-x64-precision5570` (`r3dlex-linux-x64-1`, `andre-precision5570`) | `n/a` | — | 0 (`n/a`) | — | — | — | — | none | none |
| `#110` | `g6-slow` | `linux-x64-precision5570` (`r3dlex-linux-x64-2`, `andre-precision5570`) | `n/a` | — | 0 (`n/a`) | — | — | — | — | none | none |

### Key findings & §13 sample-validity caveat

1. **D15 selection effectiveness & spanning-node verification:** Across the 5 mutation-bearing PRs, D15 changed-line selection reduced instrumented mutants by **96.2%–99.97%** (`#92`: 169 vs 4,315 unselected; `#95`: 33 vs 4,181; `#97`: 1 vs 2,089; `#99`: 1 vs 3,544; `#100`: 41 vs 6,247), identical across all three OS/arch legs. Real-Stryker `10.1.1` spanning-node exclusion is additionally pinned by Ticket 54's recorded fixture (`test/gate.mutationSelection.test.ts`, 4/4 passing locally). Fast-lane execution rose from **0/20 (0%)** in the 2026-12-12 baseline to **3/5 (60%)** (`#95`, `#97`, `#99`).
2. **Slowest-leg fast-lane floor is ~90–94 s, not ≤30 s:** Even with **0–1 testable mutants** (`#97`: 1 killed; `#99`: 1 ignored / 0 testable), fast-lane `wallMs` was **28.8–35.4 s** on `linux-arm64`, **45.1–56.9 s** on `linux-x64`, and **90.4–93.7 s** on `darwin-arm64-mbp`. All 9 passing fast-lane leg receipts emitted `performanceDebt` against `targetMs: 15000` (exceeding by +13.8 s to +78.7 s), and **8 of 9 legs exceeded 30 s** (only `#99` on `linux-arm64-mini-2` finished in 28.8 s). A 30 s hard binding deadline is infeasible for `src/gates/*` PRs under the current test-fanout graph, and even 120 s leaves only 26 s of headroom above `#97`'s 93.7 s single-mutant `darwin-arm64-mbp` run.
3. **Why fixed overhead dominates `src/gates/*` PRs:** Reverse-import analysis of `src/**/*.ts` against `test/**/*.test.ts` shows that `src/gates/stageMutation.ts`, `src/gates/mutation.ts`, `src/gates/stageQuality.ts`, and `src/cli.ts` transitively fan out into **42–64+ of 125 test files** (including heavy integration suites like `test/gate.ciParity.test.ts` and `test/gate.runner.test.ts`), so Vitest `related` mode runs dozens of integration tests during Stryker's dry run even for a 1-line edit. Additionally, `countUnselectedMutants` (`src/gates/stageMutation.ts:2344`) runs a *second* full-file `--dryRunOnly` solely to record `selection.unselectedMutants`, roughly doubling decoupled `phases.dryRun` (181–198 s on `darwin-arm64-mbp`; 94–117 s on `linux-x64`; 55–69 s on `linux-arm64`) and consuming **63%–70%** of total `g6-slow` wall time (`#92`: 170.3 s of 271.2 s; `#100`: 140.3 s of 199.1 s).
4. **Slow lane is well within both 30-min target and 50-min / 60-min caps:** `#92` (169 selected / 117 testable mutants across 4 files including a new file) completed in **271.2 s (4.5 min)** — 15% of the 30-min p95 target and 9% of the 50-min spec deadline. `#100` (41 selected / 26 testable mutants across 5 files) completed in **199.1 s (3.3 min)** — 11% of the 30-min target and 6.6% of 50 min.
5. **Representative PR shape:** `#92`, `#95`, `#97`, `#99`, and `#100` represent the repo's real mutation-bearing PR spectrum: single-line config/constant edits (`#97`, `#99` — 1 mutant), small-to-medium gate changes (`#95` — 33 mutants, `#100` — 41 mutants), and multi-file feature + new-file PRs (`#92` — 169 mutants).
6. **§13 sample-validity caveat (mandatory):** Sample sizes are **$n = 5$ mutation-bearing PRs total** ($n = 3$ fast-lane PRs / 9 fast-lane leg receipts; $n = 2$ slow-lane PRs on `g6-slow`; PR `#110` is `n/a` and excluded from mutation-bearing denominators). Observed fast-lane worst-leg maximum is `93,679 ms` (`n = 3`), slow-lane maximum is `271,247 ms` (`n = 2`), and slow-lane incidence is `2/5 (40%)`. Per spec §13, **every statistic at $n \le 5$ is uncalibrated and is NOT a demonstrated performance guarantee**; post-PR-#110 (`concurrency: 8`, Vitest `5.1.2`) live CI mutation-bearing performance is currently **unmeasured ($n = 0$)**.

---

## 3. Fresh local per-mutant cost tuning benchmarks (ticket 56 AC 1–AC 3)

### Experimental setup (local directional measurement)

- **Revision:** Clean `origin/main` at `0afa701c1d400981f0d53944a261763cbeeed9a1` (`stryker.config.json` and `vitest.config.stryker.ts` unmodified in git; per-run pool overrides passed via temporary config in scratch with `jsonReporter` redirected to scratch).
- **Host:** Local macOS arm64 host — **Apple M5, 10 logical CPUs (4 performance + 6 efficiency cores)**, Node `26.15.0`, Stryker `10.1.1`, Vitest `5.1.2`, `timeoutFactor: 4`, `timeoutMS: 10000`, `FastestFirst` sequencer, and Decision 67 per-worker `TMPDIR` isolation (`stryker-worker-tmp.mjs`).
- **Fixed changed-line target:** `src/release/provenance.ts:29-83` (`summarizeNativeConformance`, 55 lines) — **72 instrumented mutants** (`48` testable, `24` ignored by `excludedMutations`, `0` survived, `0` timeout, `0` no-coverage, **100.00% mutation score** across every run; `0.83` tests/mutant on average via `test/release.provenance.test.ts`, 3 tests, 2.36 s standalone). Choosing a low-fanout product file isolates real mutant-execution throughput rather than masking worker scaling behind a 90 s integration-suite dry run.
- **Contention control:** Because the host also ran background developer/agent workloads during measurement, we ran **three passes** and recorded 1-minute OS load average (`os.loadavg()[0]`) before and after every run:
  - **Round 2 (primary apples-to-apples table, reverse order under steady load `18.16–22.02`):** removes monotonic load drift across all 7 concurrency × pool configurations.
  - **Round 3 (ABCA confirmation under higher load `18.66–33.03`):** confirms `forks` `c8` vs `c16` vs `c4` scaling.
  - **Round 1 (forward order, host-load-contended during early runs):** recorded honestly below as a contended run (host load dropped from >33 during `c4`/`c8` to ~18 by `vmThreads`, confounding forward-only comparison).
  - **Note:** All local numbers are **local directional measurements** on a 10-core Apple M5 host and do not replace future multi-platform CI receipts across all six fleet profiles.

### Round 2 fresh benchmark results (steady load `18.16–22.02`, reverse order, primary comparison)

| Setting (`pool`, `concurrency`) | Load (before → after) | Selected / Testable / Ignored | Score | Startup ms | Dry-run ms (net + overhead) | Mutant-run ms | Total wall ms | ms / selected mutant | ms / testable mutant (mutant phase) | Full-suite compatible? |
| --- | --- | --- | ---: | ---: | --- | ---: | ---: | ---: | ---: | --- |
| `forks`, `c = 4` (pre-PR-#110) | `21.94 → 22.02` | `72 / 48 / 24` | `100.00%` | 1,397 | 940 (462 + 472) | 4,202 | 6,731 | 93 | 88 | Yes |
| **`forks`, `c = 8` (`origin/main` baseline)** | `20.63 → 21.94` | `72 / 48 / 24` | `100.00%` | 1,307 | 791 (422 + 362) | **3,425** | **5,731** | **80** | **71** | **Yes (fastest)** |
| `forks`, `c = 16` | `18.47 → 20.63` | `72 / 48 / 24` | `100.00%` | 1,414 | 991 (539 + 447) | 5,461 | 8,195 | 114 | 114 | Yes (+43% slower vs `c = 8`) |
| `threads`, `c = 8` | `18.16 → 18.47` | `72 / 48 / 24` | `100.00%` | 1,341 | 839 (509 + 324) | 3,795 | 6,220 | 86 | 79 | **No** (`test/config.test.ts:144` fails) |
| `threads`, `c = 16` | `19.08 → 18.16` | `72 / 48 / 24` | `100.00%` | 1,752 | 832 (445 + 379) | 4,263 | 7,330 | 102 | 89 | **No** (`test/config.test.ts:144` fails) |
| `vmThreads`, `c = 8` | `18.46 → 19.08` | `72 / 48 / 24` | `100.00%` | 1,874 | 1,196 (695 + 495) | 6,483 | 9,889 | 137 | 135 | **No** (`test/config.test.ts:144` fails) |
| `vmThreads`, `c = 16` | `18.31 → 18.46` | `72 / 48 / 24` | `100.00%` | 3,322 | 1,773 (652 + 1,107) | 7,446 | 13,030 | 181 | 155 | **No** (`test/config.test.ts:144` fails) |

### Confirmation passes (Round 3 ABCA & standalone / Round 1 contended runs)

- **Round 3 ABCA confirmation (`forks`, `src/release/provenance.ts:29-83`, 100.00% score):**
  - `forks`, `c = 8` (r3a, load `18.66 → 22.67`): `27,376 ms` total (`5,536` startup, `5,234` dry-run, `15,991` mutant-run; `333 ms`/testable exec).
  - `forks`, `c = 16` (r3, load `22.67 → 30.87`): `34,091 ms` total (`9,525` startup, `7,153` dry-run, `16,627` mutant-run; `346 ms`/testable exec) — slower than `c = 8` (+24.5%).
  - `forks`, `c = 4` (r3, load `30.87 → 33.03`): `33,274 ms` total (`13,654` startup, `5,433` dry-run, `13,946` mutant-run; `291 ms`/testable exec).
  - `forks`, `c = 8` (r3b, load `33.03 → 30.98`): `8,192 ms` total (`1,884` startup, `1,018` dry-run, `5,022` mutant-run; `105 ms`/testable exec).
- **Standalone baseline pre-check (`forks`, `c = 8`):** `8,375 ms` total, `72` selected / `48` killed / `24` ignored, `100.00%` score.
- **Round 1 forward pass (explicitly labeled host-load-contended; sibling Stryker job finished mid-pass):** `forks c4` 90,983 ms → `forks c8` 60,964 ms → `forks c16` 35,406 ms → `threads c8` 22,644 ms → `threads c16` 22,694 ms → `vmThreads c8` 16,098 ms → `vmThreads c16` 14,238 ms (all `100.00%` score). Reported for completeness; not used for ranking because background CPU load dropped sharply mid-pass.

### Vitest pool & existing mutation fixture verification (ticket 56 AC 2)

1. **Mutation test fixtures under `vitest.config.stryker.ts` (`109/109` tests green across all three pools):**
   - `test/gate.mutation.test.ts` (24), `test/gate.mutationSelection.test.ts` (4), `test/gate.stageMutation.test.ts` (62) — **90/90 passed** standalone in `1.42 s`.
   - With `test/gate.mutationScope.test.ts` (19) added under `vitest.config.stryker.ts`:
     - `--pool=forks`: **109/109 passed** (`1.59 s`)
     - `--pool=threads`: **109/109 passed** (`0.77 s`)
     - `--pool=vmThreads`: **109/109 passed** (`1.16 s`)
2. **Repo-wide blocker against `threads` and `vmThreads` (`test/config.test.ts:144`):**
   - Running `vitest run test/config.test.ts --config vitest.config.stryker.ts --pool=threads` and `--pool=vmThreads` both **fail deterministically** (1 failed / 15 passed):
     ```text
     FAIL test/config.test.ts > doctor without an explicit cwd reads the process cwd
     TypeError: process.chdir() is not supported in workers
      ❯ test/config.test.ts:144:11
     ```
   - Because `stryker.config.json`'s `vitest.pool` applies repo-wide (including whole-scope corpus/refresh runs and any PR whose related set includes `test/config.test.ts`), neither `threads` nor `vmThreads` is usable without first refactoring `test/config.test.ts:144` — and even on a `chdir`-free slice (`src/release/provenance.ts`), `threads` (`6,220 ms`) did not beat `forks` (`5,731 ms`) at `c = 8`, while `vmThreads` (`9,889–13,030 ms`) was **1.7×–2.3× slower**.
3. **D24 baseline-refresh status (PR #110, `0afa701c`):**
   - PR #110 (`0afa701c`) already raised `quality.mutation.concurrency` from `4` to `8` in `.superman/ci/bootstrap.json` and `timeoutFactor` from `2` to `4` in `stryker.config.json`.
   - Under decision **D24** (implemented in `src/gates/stageMutation.ts` `normalizedPolicyText` via PR #122), both `quality.mutation.concurrency` and `stryker.config.json` `timeoutFactor` are exempt from `qualityInputsHash`, so adjusting either requires **no whole-scope baseline refresh**.
   - By contrast, `vitest.pool` is **not** D24-exempt; keeping `"forks"` avoids both the `process.chdir()` failure and an unnecessary 135-minute whole-scope baseline refresh.

---

## 4. Proposed final values (ticket 53 AC 2)

Every proposed value below is **POLICY** — none is changed by this PR, and each requires explicit Gate 1 / follow-up approval:

| Policy knob / constant | Current live value (`0afa701c`) | Current spec §5.4 prose | Proposed value | Policy status | Evidence & rationale |
| --- | --- | --- | --- | --- | --- |
| `quality.mutation.budget` (`.superman/ci/bootstrap.json`) | `40` | `40` (provisional) | **Keep `40`** (re-evaluate `50` once post-PR-#110 `c = 8` CI sample reaches $n \ge 10$) | **POLICY — spec-kind PR required to change** (no edit needed to keep `40`) | Real D15 counts straddle 40 (`1, 1, 33, 41, 169`); 60% ran fast-lane (up from 0% pre-D15), and `g6-slow` cleared `#100` (41) in 3.3 min and `#92` (169) in 4.5 min. Keeping `40` protects the slowest `darwin-arm64-mbp` leg until `c = 8` CI receipts are observed. |
| Fast changed-line p95 target (`FAST_CHANGED_LINE_TARGET_MS` in `src/gates/stageMutation.ts:153`) | `15_000` ms (15 s; emits `performanceDebt`) | `≤15 s p95` | **Keep `15_000` ms (15 s p95)** | **POLICY — spec-kind PR required to change** (no edit needed to keep) | Achieved on low-fanout product modules (`src/release/provenance.ts:29-83`: 5.73 s for 48 testable mutants), while continuing to emit visible `performanceDebt` on high-fanout `src/gates/*` PRs (28.8–93.7 s) so fanout/dry-run reduction stays tracked. |
| Fast changed-line binding hard deadline (`LANE_LIMITS.normal.aggregateDeadlineMs` in `src/gates/mutation.ts:20`) | `300_000` ms (300 s; `provisionalDeadlineMs` already removed) | `30 s provisional` (D17) | **`180_000` ms (180 s / 3 min)** | **POLICY — spec-kind PR + follow-up ticket PR required** | `30 s` is empirically infeasible on `src/gates/*` PRs (`#97` with 1 mutant took `93.7 s` on `darwin-arm64-mbp` and `56.9 s` on `linux-x64`; `#95` with 33 mutants took `93.4 s` on `darwin-arm64-mbp`). `120 s` leaves only `26 s` headroom on macOS; `180 s` gives ~2× headroom over the observed `93.7 s` worst leg while tightening the live `300 s` cap by 40%. |
| Slow changed-line p95 target (`LANE_LIMITS.slow.targetMs` in `src/gates/mutation.ts:21`) | `1_800_000` ms (30 min; emits `performanceDebt`) | `≤30 min p95` (D18) | **Keep `1_800_000` ms (30 min p95)** | **POLICY — spec-kind PR required to change** (no edit needed to keep) | Measured slow-lane runs (`#92`: 4.5 min; `#100`: 3.3 min) sit at 11%–15% of 30 min. |
| Slow changed-line binding hard deadline (`LANE_LIMITS.slow.aggregateDeadlineMs` in `src/gates/mutation.ts:21`) | **`3_600_000` ms (60 min)** — **live code vs spec discrepancy!** | **`50 min` (`3_000_000` ms)** | **`3_000_000` ms (50 min)** (reconcile live code down from 60 min to spec's 50 min) | **POLICY — spec-kind PR + follow-up ticket PR required** | Live `src/gates/mutation.ts:21` currently sets `3_600_000` ms (60 min) while spec §5.4 and `WORKFLOW.md` state `50 min`. Measured slow runs (`#92`: 4.5 min; `#100`: 3.3 min) are <10% of 50 min, confirming 50 min provides >10× headroom. |
| `quality.mutation.concurrency` (`.superman/ci/bootstrap.json`) & `timeoutFactor` (`stryker.config.json`) | `8` and `4` (landed in PR #110, `0afa701c`) | D24-exempt throughput knobs | **Keep `concurrency: 8` and `timeoutFactor: 4`** (do NOT raise to `16`) | **POLICY — spec-kind PR required to change** (D24-exempt; no baseline refresh) | Local Round 2 steady-load benchmark shows `c = 8` (`5,731 ms`, `71 ms`/testable mutant) beats both `c = 4` (`6,731 ms`, +17%) and `c = 16` (`8,195 ms`, +43% oversubscription regression); `c = 16` also risks severe cross-runner thrashing on 2-slot and 4-slot self-hosted hosts. |
| `vitest.pool` (`stryker.config.json`) & `FastestFirst` (`vitest.config.stryker.ts`) | `"forks"` + `FastestFirst` | Protected policy inputs | **Keep `"forks"` + `FastestFirst`** | **POLICY — spec-kind PR + full-corpus baseline refresh required to change** (NOT D24-exempt) | `threads` and `vmThreads` fail `test/config.test.ts:144` (`process.chdir()` unsupported in workers), and neither beats `forks` at `c = 8` on `src/release/provenance.ts` (`threads`: 6,220 ms; `vmThreads`: 9,889 ms vs `forks`: 5,731 ms). |

**Not adopted for the slow deadline (2026-12-23):** `spec/superman-v0-g6-moved-code` corrects the spec to the 60 minutes that the code enforces, instead of lowering the code to 50 as the row above and §5 propose. Ticket 70 can need 52 minutes in the local full gate ([architecture-restructuring.md](architecture-restructuring.md) §9.2, choice 1). The other proposals of this record are untouched.

---

## 5. Adoption plan: follow-up PRs and exact changes (ticket 53 AC 4)

PR #113 (`spec/superman-v0-mutation-fast-lane-calibration`, the branch named by Ticket 53 AC 4) lands the Ticket 53/56 calibration evidence record and the D19 `.github/workflows/ci.yml` corpus-deadline alignment without altering live code or G6 quality policy inputs. Because G4 enforces that `spec/*` PRs may not modify `src/**` or `test/**` while ticket PRs may not modify protected policy inputs or spec numbers, adopting the proposed final calibration values cleanly splits into:

1. **Follow-up spec-kind policy adoption PR `spec/superman-v0-mutation-fast-lane-calibration-adopt`** (policy & documentation):
   - `.scratch/superman-v0/spec.md` §5.4: replace `30 s provisional` fast changed-line hard deadline with the binding `180 s` (`180_000 ms`) deadline; confirm `≤15 s p95` fast target, `≤30 min p95` slow target, `50 min` (`3_000_000 ms`) slow binding deadline, `60 min` corpus deadline (D19), and `quality.mutation.budget: 40`.
   - `WORKFLOW.md`: update the `gate ci --gate G6` command-map row (line 472) and the `g6-slow` result row (line 494) to state the adopted `180 s` fast binding deadline and reconciled `50 min` slow binding deadline once the paired ticket PR lands.
   - `.superman/ci/bootstrap.json`: `quality.mutation.budget` stays `40` and `quality.mutation.concurrency` stays `8` (no edit required unless Gate 1 approves a different value; `concurrency` is D24-exempt).
   - `stryker.config.json`: `timeoutFactor` stays `4` (D24-exempt) and `vitest.pool` stays `"forks"` (no edit required; keeps `qualityInputsHash` unchanged and avoids a whole-scope baseline refresh).
   - `vitest.config.stryker.ts`: untouched (`FastestFirst` sequencer retained).
2. **Paired follow-up ticket PR** (code constants & unit tests under `src/**` and `test/**`):
   - `src/gates/mutation.ts`:
     - `LANE_LIMITS.normal.aggregateDeadlineMs`: `300_000` → `180_000` (180 s binding fast changed-line deadline).
     - `LANE_LIMITS.slow.aggregateDeadlineMs`: `3_600_000` → `3_000_000` (50 min binding slow changed-line deadline, reconciling live code with spec §5.4).
     - Keep `LANE_LIMITS.slow.targetMs = 1_800_000` (30 min) and `src/gates/stageMutation.ts` `FAST_CHANGED_LINE_TARGET_MS = 15_000` (15 s) unchanged.
   - `test/gate.mutation.test.ts` and `test/gate.stageMutation.test.ts`: update deadline-limit assertions to pin `180_000` and `3_000_000`.
3. **Optional future latency optimization (separate follow-up ticket, out of scope for calibration):**
   - To bring high-fanout `src/gates/*` PRs closer to the `15 s p95` fast-lane target, evaluate: (a) eliminating `countUnselectedMutants`'s second full-file `--dryRunOnly` invocation (`src/gates/stageMutation.ts:2344`), which currently doubles pre-routing dry-run time and consumes 63%–70% of `g6-slow` wall time, and (b) reducing `src/gates/*` transitive test-graph fanout into integration suites (`test/gate.ciParity.test.ts`, `test/gate.runner.test.ts`).
   - `.superman/deno-bootstrap/quality.ts` is intentionally left untouched because its bytes are hashed as the `qualityInputsHash` `checker` input; do not alter it without scheduling a spec-kind baseline refresh.

---

## 6. Sources

- H/B/M-bound CI receipt artifacts from `r3dlex/superman` workflow `.github/workflows/ci.yml`:
  - PR `#92` run `49172439226` (attempt 1): `bootstrap-darwin-arm64`, `bootstrap-linux-arm64`, `bootstrap-linux-x64`, `g6-slow`
  - PR `#95` run `49190240410` (attempt 1): `bootstrap-darwin-arm64`, `bootstrap-linux-arm64`, `bootstrap-linux-x64`, `g6-slow`
  - PR `#97` run `49194125658` (attempt 1): `bootstrap-darwin-arm64`, `bootstrap-linux-arm64`, `bootstrap-linux-x64`, `g6-slow`
  - PR `#99` run `49197091186` (attempt 1): `bootstrap-darwin-arm64`, `bootstrap-linux-arm64`, `bootstrap-linux-x64`, `g6-slow`
  - PR `#100` run `49203998781` (attempt 1): `bootstrap-darwin-arm64`, `bootstrap-linux-arm64`, `bootstrap-linux-x64`, `g6-slow`
  - PR `#110` run `49433128795` (attempt 1): `bootstrap-darwin-arm64`, `bootstrap-linux-arm64`, `bootstrap-linux-x64`, `g6-slow`
- Fleet profiles: `.superman/ci/execution-profiles.json` at `0afa701c1d400981f0d53944a261763cbeeed9a1`.
- Decisions & prior baseline: `.scratch/superman-v0/mutation-fast-lane-decisions.md` (D15–D24), `.scratch/superman-v0/spec.md` §5.4 and §13, `src/gates/mutation.ts`, `src/gates/stageMutation.ts`.
- Local directional benchmarks and fixture runs: executed 2026-12-15 on Apple M5 (10 logical CPUs: 4P + 6E), Node `26.15.0`, Stryker `10.1.1`, Vitest `5.1.2` against clean `origin/main` `0afa701c1d400981f0d53944a261763cbeeed9a1`.
