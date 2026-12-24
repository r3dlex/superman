# 112: Move the shared JSONC and TOML parser code into `src/core/syntax/`

**Milestone:** M7e (architecture restructuring)

**What to build:** Give `src/core/syntax/` its first two files, `jsonc.ts` and `toml.ts`, per [architecture-restructuring.md](../architecture-restructuring.md) §2–§5 without changing any observable behavior. All 3 TOML parsers and 3 of the 4 JSONC strippers take their shared code from there, and each caller keeps its own rules. This also breaks `affected/tsResolve -> gates/effectiveConfig`. `src/gates/effectiveConfig.ts`'s 11 dispositioned `parseJsonc`/`stripJsComments` lines wait for ticket 127 (§5.2). This is part two of three. André decided that ticket 69 runs alongside ticket 72 and before ticket 70 (AO5, 2026-12-22; [architecture-order-decisions.md](../architecture-order-decisions.md)). The agent chose to split it into **111 -> 112 -> 69**, one PR each, and to put all three before Step C, because as one PR it might not fit G6's limit of 60 minutes ([architecture-restructuring.md](../architecture-restructuring.md) §5.3, §9.1). G6 of this part is estimated, not measured, at 619 mutants and 9 to 37 minutes. Citations are to `main` at `79a91790`.

**Blocked by:** 111

**Status:** resolved

**Kind:** refactor

**Protected-path follow-up:** None. This ticket moves no file in the scope of a workaround ADR and makes no statement in one false, so it does not wait for `spec/superman-v0-wrk-rescope`.

**Tests for surviving mutants (2026-12-22):** if a mutant in code that this ticket moves survives, the ticket may add a test of behavior the code already has ([architecture-order-decisions.md](../architecture-order-decisions.md) AO7). The test goes red once against a deliberately broken line of that code and green on the real code, the PR's description records both runs, and the broken line is never committed. If no test can kill the mutant, the ticket stops and reports it.

- [ ] All 3 TOML parsers (`src/affected/pythonConfig.ts`, `src/codegraph.ts`, `src/harness.ts`) take their shared code from `src/core/syntax/toml.ts`, and 3 JSONC strippers (`src/affected/turboProvider.ts`, `src/codegraph.ts`, `src/gates/commentScanner.ts`) take theirs from `src/core/syntax/jsonc.ts`, with full unit-test parity across comments, trailing commas, and fail-closed syntax errors. Each caller keeps its own rules: the TOML escapes that Codex and Python accept, the managed sections and the error type of `src/harness.ts`, and each JSONC caller's treatment of line ends and trailing commas. `src/gates/commentGate.ts` imports the JSON scanner directly. The YAML part of `src/gates/commentScanner.ts` waits for ticket 69. The line scanner for Cargo TOML in `src/gates/cargoMutantsEngine.ts` arrived later and stays as it is.
- [ ] `src/affected/tsResolve.ts` uses `src/core/syntax/jsonc.ts` instead of `src/gates/effectiveConfig.ts`, which eliminates that edge. `src/gates/effectiveConfig.ts`'s internal `parseJsonc`/`stripJsComments` stay untouched until ticket 127. The structural import-graph check and its red-before/green-after fixtures land with the spec-kind `spec/superman-v0-module-boundaries` (`SUP-013-module-boundaries`) PR, so this `Kind: refactor` ticket adds no test for that check and keeps the existing suites green.
- [ ] `src/core/` still imports zero domain modules and zero subprocess/network seams (`src/exec.ts`, `node:child_process`).
- [ ] None of the 8 primary disposition-bound files in `.superman/ci/mutation-dispositions.json` are moved or have dispositioned lines altered, and none of the 6 files imported/resolved by `.superman/deno-bootstrap/tests/*` (`src/release-tree.ts`, `src/config.ts`, `src/harness.ts`, `src/runtime.ts`, `src/gates/toolAssets.ts`, `src/gates/inventories.ts`) are moved or deleted.
- [ ] Every text that ticket 72 lists as an anchor in `src/exec.ts`, `src/gates/gateRunner.ts` and `src/gates/stageQuality.ts` stays unchanged, unique and in its file.
- [ ] Every new file under `src/core/` carries **0 prose comments** (ADR 0021, SUP-011 / G13), and no existing file gains prose comments.
- [ ] G9 refactor replay passes the full suite at every commit, `tsrs --noEmit`, `archgate check --strict`, `knip`, and G6 Stryker changed-hunk + new-file mutation checks pass with 100% kill (no unresolved survivors).

Start with `src/core/syntax/jsonc.ts` and the edge from `src/affected/tsResolve.ts`, then move the shared code of the three TOML parsers.
