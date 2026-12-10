# 48: Close G6 cutover parity gaps (worker TMPDIR isolation, whole-scope headroom, nightly single-corpus, zero-mutant criticals, and replay cap)

**Milestone:** M7

**What to build:** Close the five remaining G6 mutation-gate parity gaps in `src/gates/stageMutation.ts` and `src/gates/mutation.ts` uncovered by the `wave0/spec-gate-ci` cutover audit against `origin/main`, so `spec/superman-v0-gate-ci` can switch `.github/workflows/ci.yml` from `.superman/deno-bootstrap/raw-gates.ts` to `superman gate ci` and `superman gate nightly` without worker TMPDIR races, whole-corpus timeouts, double nightly corpus runs, zero-mutant critical bypasses, or uncapped timeout replays.

**Blocked by:** 45

**Status:** resolved

**Kind:** behavior

**Protected-path follow-up:** `spec/superman-v0-gate-ci` switches `.github/workflows/ci.yml` to `superman gate ci` and `superman gate nightly` once these G6 cutover parity fixes are merged.

- [ ] G6 (`src/gates/stageMutation.ts`) isolates concurrent Stryker workers' `TMPDIR`/`TEMP`/`TMP` by materializing a per-run `stryker-worker-tmp.mjs` preload and `stryker-workers/` root (cleaned up in `finally`), passing `NODE_OPTIONS=--import=<fileUrl>` and `SUPERMAN_STRYKER_WORKER_TMP_ROOT` alongside `sanitizeChildToolEnv(ctx.env)` into both `runSingleStrykerMeasurement` and `runDryRunCount`, guarding worker ids with `/^[A-Za-z0-9._-]+$/u` and marking `SUPERMAN_STRYKER_WORKER_ISOLATED` to match `.superman/deno-bootstrap/quality.ts` Decision 67.
- [ ] G6 (`src/gates/stageMutation.ts`) raises whole-scope refresh and broad headroom to 120-minute Stryker deadlines (`SLOW_REFRESH_STRYKER_MS = 7_200_000`, `WHOLE_SCOPE_MS = 7_200_000`) inside 135-minute job caps (`SLOW_REFRESH_JOB_CAP_MS = 8_100_000`, `WHOLE_SCOPE_JOB_CAP_MS = 8_100_000`), and executes `executeFreshCriticalCases` before starting the Stryker `createLaneBudget` clock while still recording `phases.controls` accurately.
- [ ] G6 (`src/gates/stageMutation.ts`) runs a single uncached full-corpus `HEAD` measurement on `stage === "nightly"` (`broadAudit.status === "deferred"`, `first-audit`, or `release` initialization without `lastAccepted`) instead of running whole-corpus Stryker twice against `HEAD^1`, verifying `measured.mutationScore >= approvedRatchet.mutationScore`, zero unresolved mandatory critical outcomes, broad floor checks, and zero mutation errors, while preserving base-vs-candidate `compareBaseSha` comparisons for PR `risk-affected` and active weekly broad-audit runs.
- [ ] G6 (`src/gates/mutation.ts`) fails closed with `policy-refusal` (`critical campaign file <file> produced zero mutants`) when `allowOmittedZeroMutantFiles` encounters an omitted file that declares a critical campaign span, matching `.superman/deno-bootstrap/quality.ts` Decision 67(f).
- [ ] G6 (`src/gates/stageMutation.ts`) honors `SINGLE_REPLAY_CAP_MS` (2 minutes) passed by `confirmTimeouts` into `replayMutant(range, replayTimeoutMs)`, bounding isolated timeout replay invocations to `Math.min(replayTimeoutMs, budgetRem.remainingMs)`.
