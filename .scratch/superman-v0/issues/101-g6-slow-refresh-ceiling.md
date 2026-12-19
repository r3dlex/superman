# 101: Raise the G6 slow whole-scope refresh deadline and job cap to 270m/300m

**What to build:** Raise the over-budget whole-scope baseline refresh constants in `src/gates/stageMutation.ts` so the grown 185-file / ~90k-mutant corpus fits deterministically inside `g6-slow`:

- Raise `SLOW_REFRESH_STRYKER_MS` from `8_100_000` (135 minutes) to `16_200_000` (270 minutes).
- Raise `SLOW_REFRESH_JOB_CAP_MS` from `9_000_000` (150 minutes) to `18_000_000` (300 minutes).
- Keep `WHOLE_SCOPE_MS` (`60 * 60_000`, 60 minutes, D19 nightly corpus lane), `WHOLE_SCOPE_JOB_CAP_MS` (`9_000_000`), `FAST_REFRESH_STRYKER_MS` (`1_500_000`), `DRY_RUN_COUNT_MS` (`660_000`), `FAST_CHANGED_LINE_TARGET_MS` (`15_000`), and changed-line fast/slow lane limits untouched.
- Update the slow-refresh headroom test in `test/gate.ciParity.test.ts` red-first so a `250m` (`15_000_000 ms`) slow-refresh run plus `15m` (`900_000 ms`) critical campaign passes (failing on base `1f304415`), `272m` (`16_320_000 ms`) fails the aggregate mutation deadline (`16200000 ms`), and `301m` (`18_060_000 ms`) fails the job cap (`18000000 ms`), while standard slow changed-line and nightly broad lane assertions stay unchanged.

**Why this ticket exists:** Ticket 50 (PR `#64`, `447e077`) raised `SLOW_REFRESH_STRYKER_MS` / `SLOW_REFRESH_JOB_CAP_MS` to `135m` / `150m` when the corpus was 94 files (`8,033,926 ms` / `133m53s` in run `48878623077`). The product corpus has since grown to 185 files / 90,296 mutants (`6,733` tests). In PR `#151` Pass 1 `g6-slow` (run `50492095579` on `178084d1` over `1f304415`, after Ticket 95 / PR `#177` eliminated the earlier `72m` self-`SIGKILL`), `g6-slow` ran cleanly until it hit the hard `135m` (`8_100_000 ms`) `SLOW_REFRESH_STRYKER_MS` cap (`wallMs: 8,100,217`, `dryRunMs: 378,705`, `candidateRun: 7,721,406`, `controls: 17,840`, `G6: Stryker run failed: spawn pnpm ETIMEDOUT`). Raising the over-budget refresh lane to `270m` (`16_200_000 ms`) inside a `300m` (`18_000_000 ms`) gate backstop gives the 185-file whole-scope refresh deterministic headroom without altering changed-line PR lanes or the D19 60-minute nightly corpus lane.

**Scope boundary:** `src/gates/stageMutation.ts`, `test/gate.ciParity.test.ts`, and this brought ticket file. Zero protected paths, zero policy or ratchet inputs, and zero new prose comments.

**Blocked by:** None

**Status:** resolved

**Kind:** behavior

**Protected-path follow-up:** `spec/superman-v0-g6-refresh-cap-300` raises `.github/workflows/ci.yml` `g6-slow` `timeout-minutes` from `150` to `300` and aligns `.superman/deno-bootstrap/tests/transition.test.ts`, `.scratch/superman-v0/spec.md`, `WORKFLOW.md`, and `.scratch/superman-v0/gate1-preparation.md` decision 68 (leaving `.superman/deno-bootstrap/quality.ts`, `bootstrap.json`, `superman.ratchet.json`, and `qualityInputsHash` untouched, matching PR `#66`).

- [x] Red-first test in `test/gate.ciParity.test.ts` proves a `250m` (`15_000_000 ms`) slow-refresh run + `15m` critical campaign passes (fails on base `1f304415`), `272m` fails aggregate mutation deadline (`16200000 ms`), and `301m` fails job cap (`18000000 ms`), while standard slow changed-line and nightly broad lane budgets remain unchanged.
- [x] `SLOW_REFRESH_STRYKER_MS = 16_200_000` and `SLOW_REFRESH_JOB_CAP_MS = 18_000_000` in `src/gates/stageMutation.ts`; `WHOLE_SCOPE_MS`, `WHOLE_SCOPE_JOB_CAP_MS`, `FAST_REFRESH_STRYKER_MS`, `DRY_RUN_COUNT_MS`, and changed-line lane constants remain unchanged.
- [x] Zero protected-path edits (`ci.yml`, `spec.md`, `WORKFLOW.md`, `bootstrap.json`, `superman.ratchet.json`) and zero new prose comments.
- [x] `tsrs`, `biome ci`, `knip`, `jscpd`, `archgate check --strict`, G4, G6, G8, G9 (`feature-red` on base, `pass` on head), and G13 pass cleanly.
