# 112: Unify the JSONC and TOML parsers in `src/core/syntax/`

**Milestone:** M7e (architecture restructuring)

**What to build:** Give `src/core/syntax/` its first two parsers, `jsonc.ts` and `toml.ts`, per [architecture-restructuring.md](../architecture-restructuring.md) §2–§5 without changing any observable behavior. Deduplicate all 3 TOML parsers and 3 of the 4 JSONC strippers, which also breaks `affected/tsResolve -> gates/effectiveConfig`. `src/gates/effectiveConfig.ts`'s 11 dispositioned `parseJsonc`/`stripJsComments` lines wait for ticket 71 (§5.2). This is part two of three. The kernel extraction runs as **111 -> 112 -> 69**, one PR each, alongside ticket 72 and before Step C and ticket 70 (André's AO5 for ticket 69, 2026-12-22; [architecture-order-decisions.md](../architecture-order-decisions.md)). As one PR it might not fit G6's limit of 60 minutes ([architecture-restructuring.md](../architecture-restructuring.md) §5.3). Citations are to `main` at `b3be22a7`.

**Blocked by:** 111

**Status:** blocked

**Kind:** refactor

**Protected-path follow-up:** None. This ticket moves no file in the scope of a workaround ADR and makes no statement in one false, so it does not wait for `spec/superman-v0-wrk-rescope`.

- [ ] All 3 TOML parsers (`src/affected/pythonConfig.ts`, `src/codegraph.ts`, `src/harness.ts`) delegate to `src/core/syntax/toml.ts`, and 3 JSONC strippers (`src/affected/turboProvider.ts`, `src/codegraph.ts`, `src/gates/commentScanner.ts`) delegate to `src/core/syntax/jsonc.ts`, with full unit-test parity across comments, trailing commas, and fail-closed syntax errors. The YAML part of `src/gates/commentScanner.ts` waits for ticket 69. The line scanner for Cargo TOML in `src/gates/cargoMutantsEngine.ts` arrived later and stays as it is.
- [ ] `src/affected/tsResolve.ts` uses `src/core/syntax/jsonc.ts` instead of `src/gates/effectiveConfig.ts`, which eliminates that edge. `src/gates/effectiveConfig.ts`'s internal `parseJsonc`/`stripJsComments` stay untouched until ticket 71. The structural import-graph check and its red-before/green-after fixtures land with the spec-kind `spec/superman-v0-module-boundaries` (`SUP-013-module-boundaries`) PR, so this `Kind: refactor` ticket adds no new assertions and keeps the existing suites green.
- [ ] `src/core/` still imports zero domain modules and zero subprocess/network seams (`src/exec.ts`, `node:child_process`).
- [ ] None of the 8 primary disposition-bound files in `.superman/ci/mutation-dispositions.json` are moved or have dispositioned lines altered, and none of the 6 files imported/resolved by `.superman/deno-bootstrap/tests/*` (`src/release-tree.ts`, `src/config.ts`, `src/harness.ts`, `src/runtime.ts`, `src/gates/toolAssets.ts`, `src/gates/inventories.ts`) are moved or deleted.
- [ ] Every text that ticket 72 lists as an anchor in `src/exec.ts`, `src/gates/gateRunner.ts` and `src/gates/stageQuality.ts` stays unchanged, unique and in its file.
- [ ] Every new file under `src/core/` carries **0 prose comments** (ADR 0021, SUP-011 / G13), and no existing file gains prose comments.
- [ ] G9 refactor replay passes the full suite at every commit, `tsrs --noEmit`, `archgate check --strict`, `knip`, and G6 Stryker changed-hunk + new-file mutation checks pass with 100% kill (no unresolved survivors).

Start with `src/core/syntax/jsonc.ts` and the edge from `src/affected/tsResolve.ts`, then unify the three TOML parsers.
