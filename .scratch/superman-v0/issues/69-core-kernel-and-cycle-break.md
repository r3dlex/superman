# 69: Move the TypeScript lexer and the YAML scanner into `src/core/syntax/` and finish the kernel

**Milestone:** M7e (architecture restructuring)

**What to build:** Finish the Layer 0 kernel per [architecture-restructuring.md](../architecture-restructuring.md) §2–§5 without changing any observable behavior: `src/core/syntax/tsLexer.ts` replaces all 3 `src/` TypeScript lexers, `src/core/syntax/yamlScanner.ts` takes the shared YAML scanner, and the last inverted edge of the kernel work, `release/import-audit -> gates/mutationScope`, goes. This is part three of three. The kernel extraction runs as **111 -> 112 -> 69**, one PR each, alongside ticket 72 and before Step C and ticket 70 (André's AO5 for ticket 69, 2026-12-22; [architecture-order-decisions.md](../architecture-order-decisions.md)). As one PR it might not fit G6's limit of 60 minutes ([architecture-restructuring.md](../architecture-restructuring.md) §5.3). Keep `src/release-tree.ts` and the other 5 bootstrap-referenced files in place until Step C deletes `.superman/deno-bootstrap/` (the test-only fixture helper `src/release-tree.ts` is then relocated to `test/support/releaseTree.ts` in Ticket 71; the other files move per §4). Citations are to `main` at `b3be22a7`.

**Blocked by:** 112, spec/superman-v0-wrk-rescope

**Status:** blocked

**Kind:** refactor

**Before this ticket:** `spec/superman-v0-wrk-rescope` (comment-policy C39) names the lexer's present and its new file in `WRK-004` and `WRK-005`, because this ticket moves the lexer and a ticket PR may not edit the records.

**Protected-path follow-up:** `spec/superman-v0-deno-bootstrap-retire-activate` (Step C) sets the scope of `WRK-004` to `src/core/syntax/tsLexer.ts`. Until then the record keeps `src/gates/mutationScope.ts`, which stays in place. Step C therefore waits for this ticket.

**Hold ended (2026-12-22):** the hold of 2026-12-16 (comment-policy C36, C37) covered only comment-policy tickets 15 to 20 ([architecture-order-decisions.md](../architecture-order-decisions.md) AO2). All six are resolved.

- [ ] All 3 `src/` TS lexers (`src/affected/tsParser.ts`, `src/gates/commentTsScanner.ts`, `src/gates/mutationScope.ts`) delegate to `src/core/syntax/tsLexer.ts`, and `src/gates/commentScanner.ts` and `src/affected/haskellParsers.ts` share `src/core/syntax/yamlScanner.ts`, with full unit-test parity across regex literals, nested template literals, JSX, comments, and fail-closed syntax errors. The YAML parser under `src/wiki/` arrived later and stays as it is.
- [ ] `src/release/import-audit.ts -> src/gates/mutationScope.ts` is eliminated, and with it every inverted edge that §7 of [architecture-restructuring.md](../architecture-restructuring.md) lists for tickets 111, 112 and 69. The structural import-graph check and its red-before/green-after fixtures land with the spec-kind `spec/superman-v0-module-boundaries` (`SUP-013-module-boundaries`) PR, so this `Kind: refactor` ticket adds no new assertions and keeps the existing suites green.
- [ ] `src/core/` is complete with `{json,canonicalJson,hash,fsSafe}.ts` and `syntax/{tsLexer,jsonc,toml,yamlScanner}.ts`, and imports zero domain modules and zero subprocess/network seams (`src/exec.ts`, `node:child_process`).
- [ ] None of the 8 primary disposition-bound files in `.superman/ci/mutation-dispositions.json` are moved or have dispositioned lines altered, and none of the 6 files imported/resolved by `.superman/deno-bootstrap/tests/*` (`src/release-tree.ts`, `src/config.ts`, `src/harness.ts`, `src/runtime.ts`, `src/gates/toolAssets.ts`, `src/gates/inventories.ts`) are moved or deleted.
- [ ] Every text that ticket 72 lists as an anchor in `src/exec.ts`, `src/gates/gateRunner.ts` and `src/gates/stageQuality.ts` stays unchanged, unique and in its file. Ticket 72 changes `src/gates/mutationScope.ts` as well; this ticket changes only the lexer and imports there. The PR that merges second rebases.
- [ ] Every new file under `src/core/` carries **0 prose comments** (ADR 0021, SUP-011 / G13), and no existing file gains prose comments.
- [ ] G9 refactor replay passes the full suite at every commit, `tsrs --noEmit`, `archgate check --strict`, `knip`, and G6 Stryker changed-hunk + new-file mutation checks pass with 100% kill (no unresolved survivors).

Start with `src/core/syntax/tsLexer.ts` and its three callers, then take the YAML scanner out of `src/gates/commentScanner.ts`.
