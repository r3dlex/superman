# 187: Make the G3 missing-pnpm test case hermetic across runners with /usr/bin/pnpm

**What to build:** Make the missing-`pnpm` case (`noPnpm`) in `test/gate.g3KnipEnabled.test.ts` ("with knip enabled, a missing knip tool, a missing knip.json, and a nonzero knip run each fail G3 in the full stages") hermetic by running `runGate` against a temporary tool directory containing symlinks only to `git`, `node`, and `sh` (without `pnpm`) instead of hardcoding `PATH: "/usr/bin:/bin"`, and include captured `stdout`, `stderr`, `recorded`, and `receipt.results` diagnostics in that test's assertion failure messages. Keep the remaining missing-`knip`, missing-`knip.json`, and nonzero-`knip` cases and production G3 (`src/gates/directGates.ts`) unchanged.

**Why this ticket exists:** On self-hosted Linux x64 runners `r3dlex-linux-x64-5` and `r3dlex-linux-x64-8`, `/usr/bin/pnpm` (and `/bin/pnpm`) exists on the host filesystem, whereas `r3dlex-linux-x64-1` through `r3dlex-linux-x64-4` and macOS runners have no `pnpm` in `/usr/bin` or `/bin`. Because `noPnpm` removed only `${noPnpm.cwd}/node_modules/.bin/pnpm` while retaining `${noPnpm.cwd}/node_modules/.bin/knip` and setting `PATH: "/usr/bin:/bin"`, `toolEnvironment` resolved `/usr/bin/pnpm`, which executed `${scanRoot}/node_modules/.bin/knip` and passed G3 with exit code `0` (`expected +0 to be 1`), failing Stryker's initial test run on `spec/*` PRs #279 (`g6-slow-shard (1)`, run `53289131909` attempt 3) and #262 (`g6-slow-shard (4)`). Because G4 forbids `spec/*` PRs from changing `test/**`, this test-only hermeticity fix lands via a `Kind: refactor` brought ticket on `main` (precedents: tickets 159 and 171).

**Blocked by:** None

**Status:** resolved

**Kind:** refactor

**Protected-path follow-up:** None.

- [x] Only the missing-`pnpm` (`noPnpm`) test setup in `test/gate.g3KnipEnabled.test.ts` is made hermetic via an isolated `PATH` directory containing only `git`, `node`, and `sh` symlinks (no `pnpm`), cleaned up in `finally`.
- [x] Captured `stdout`, `stderr`, `recorded`, and `receipt.results` diagnostics are attached to assertion messages in that test; all other missing-`knip` cases and production G3 (`src/gates/directGates.ts`) remain unchanged.
- [x] `vitest run --maxWorkers=1 test/gate.g3KnipEnabled.test.ts` passes both normally and with an executable `pnpm` prepended to ambient `PATH`; `tsrs --noEmit`, `biome ci`, and G13 (`0` added prose comments) pass.
