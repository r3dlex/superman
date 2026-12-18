# 87: Give G9 refactor replay full-suite timeout parity with G2 and harden runnerEnv

**What to build:** Separate the G9 full-suite per-commit refactor-replay default timeout from the changed-file behavior-replay timeout in `src/gates/replay.ts` and harden `runnerEnv` to match `ARCHGATE_TELEMETRY: "0"` in product G1 (`src/gates/directGates.ts:268`), `src/doctor.ts:374`, `.superman/deno-bootstrap/direct-gates.ts:102`, and `.superman/deno-bootstrap/quality.ts:945`, and `PNPM_CONFIG_IGNORE_PNPMFILE: "true"` in `.superman/deno-bootstrap/direct-gates.ts:104`, `.superman/deno-bootstrap/quality.ts:216`, and `.superman/deno-bootstrap/quality.ts:947`:

1. Preserve `DEFAULT_REPLAY_TIMEOUT_MS = 90_000` (`src/gates/replay.ts:144`) untouched for `runBehaviorReplay` (`src/gates/replay.ts:943`), maintaining parity with Decision 61 (`.scratch/superman-v0/gate1-preparation.md:4434`), `.superman/deno-bootstrap/replay.ts:22`, `.superman/deno-bootstrap/tests/bootstrap.test.ts:240`, and `.superman/ci/raw-fixture.test.ts:75`.
2. Add `DEFAULT_REFACTOR_REPLAY_TIMEOUT_MS = 600_000` (`src/gates/replay.ts:145`), matching G2's full-suite `VITEST_TIMEOUT_MS = 600_000` (`src/gates/directGates.ts:81`), and use `input.timeoutMs ?? DEFAULT_REFACTOR_REPLAY_TIMEOUT_MS` as the per-commit timeout inside `runRefactorCommits` (`src/gates/replay.ts:999`).
3. Add `ARCHGATE_TELEMETRY: "0"` (`src/gates/replay.ts:287`) and `PNPM_CONFIG_IGNORE_PNPMFILE: "true"` (`src/gates/replay.ts:290`) to `runnerEnv` (`src/gates/replay.ts:267`), aligning with `ARCHGATE_TELEMETRY: "0"` in product G1 (`src/gates/directGates.ts:268`), `src/doctor.ts:374`, `.superman/deno-bootstrap/direct-gates.ts:102`, and `.superman/deno-bootstrap/quality.ts:945`, and with `PNPM_CONFIG_IGNORE_PNPMFILE: "true"` in `.superman/deno-bootstrap/direct-gates.ts:104`, `.superman/deno-bootstrap/quality.ts:216`, and `.superman/deno-bootstrap/quality.ts:947` (product G2 and `.superman/deno-bootstrap/replay.ts:359` do not set these variables).
4. Add fast fake-timer and environment tests in `test/gate.replay.test.ts:3725` through `test/gate.replay.test.ts:3900` proving:
   - `runRefactorReplay` without `input.timeoutMs` allows a full-suite test run completing at `95_000 ms` fake time (red `ETIMEDOUT` at `90_000 ms` on base, green on candidate);
   - `runRefactorReplay` without `input.timeoutMs` still times out cleanly at `600_000 ms` (`ETIMEDOUT`, keeping the per-commit run bounded);
   - `runBehaviorReplay` without `input.timeoutMs` preserves the `90_000 ms` default timeout (Decision 61 preservation guard, passing on both base and candidate);
   - `runnerEnv` enforces `ARCHGATE_TELEMETRY: "0"` and `PNPM_CONFIG_IGNORE_PNPMFILE: "true"` for both `runRefactorReplay` and `runBehaviorReplay`, overriding conflicting caller values.

**Why this ticket exists:** Decision 61 (`.scratch/superman-v0/gate1-preparation.md:4434`) sized `.superman/deno-bootstrap/replay.ts:22` (`REPLAY_TIMEOUT_MS = 90_000`) exclusively for changed-file behavior replay when the repository had 13 test files. When `runRefactorReplay` was added to `src/gates/replay.ts` to execute the entire uncached test suite at every commit, it reused `DEFAULT_REPLAY_TIMEOUT_MS = 90_000` instead of a full-suite bound matching G2's `VITEST_TIMEOUT_MS = 600_000` (`src/gates/directGates.ts:81`). With 173 test files / 6,310 tests, local `pnpm exec vitest run --no-cache` takes ~172–187 s on darwin-arm64 (nearly 2x the 90 s timeout), causing local G9 refactor replays to fail with `ETIMEDOUT` even when every commit's suite is green. Separately, `runnerEnv` omitted `ARCHGATE_TELEMETRY: "0"` (enforced by product G1 at `src/gates/directGates.ts:268`, `src/doctor.ts:374`, `.superman/deno-bootstrap/direct-gates.ts:102`, and `.superman/deno-bootstrap/quality.ts:945`) and `PNPM_CONFIG_IGNORE_PNPMFILE: "true"` (set by `.superman/deno-bootstrap/direct-gates.ts:104`, `.superman/deno-bootstrap/quality.ts:216`, and `.superman/deno-bootstrap/quality.ts:947`), whereas product G2 and `.superman/deno-bootstrap/replay.ts:359` do not set these variables.

**Scope boundary:** Scoped strictly to `src/gates/replay.ts`, `test/gate.replay.test.ts`, and this brought ticket file. Zero protected paths (`.superman/**`, `superman.config.json`, `.archgate/**`) are modified, and zero prose comments are added (preserving G13 baselines: 4 in `src/gates/replay.ts`, 94 in `test/gate.replay.test.ts`).

**Blocked by:** None

**Status:** resolved

**Kind:** behavior

**Protected-path follow-up:** None required for the fix; optional spec-kind follow-up to record the separate `600_000 ms` refactor-replay bound alongside Decision 61 in `.scratch/superman-v0/gate1-preparation.md` if desired.

- [x] `DEFAULT_REPLAY_TIMEOUT_MS = 90_000` (`src/gates/replay.ts:144`) remains unchanged for `runBehaviorReplay` (`src/gates/replay.ts:943`), preserving Decision 61 and Deno bootstrap parity.
- [x] `DEFAULT_REFACTOR_REPLAY_TIMEOUT_MS = 600_000` (`src/gates/replay.ts:145`) is applied per commit in `runRefactorCommits` (`src/gates/replay.ts:999`) whenever `input.timeoutMs` is omitted, matching `VITEST_TIMEOUT_MS` (`src/gates/directGates.ts:81`).
- [x] `runnerEnv` (`src/gates/replay.ts:267`) sets `ARCHGATE_TELEMETRY: "0"` (`src/gates/replay.ts:287`) and `PNPM_CONFIG_IGNORE_PNPMFILE: "true"` (`src/gates/replay.ts:290`).
- [x] The four red-on-base regression tests (`test/gate.replay.test.ts:3725`, `test/gate.replay.test.ts:3764`, `test/gate.replay.test.ts:3838`, `test/gate.replay.test.ts:3858`) fail as completed `AssertionError` failures on unmodified base and pass green on candidate, while the Decision 61 preservation guard (`test/gate.replay.test.ts:3799`) passes on both base and candidate; all five complete in `< 100 ms` real wall time and restore real timers without leakage.
- [x] Zero prose comments added (G13 baselines preserved), zero protected paths edited, and `vitest`, `tsrs --noEmit`, `biome ci --diagnostic-level=error`, `knip`, G4, G8, and G13 pass.
