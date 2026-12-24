# 69: Move the TypeScript lexer and the YAML scanner into `src/core/syntax/` and finish the kernel

**Milestone:** M7e (architecture restructuring)

**What to build:** Finish the Layer 0 kernel per [architecture-restructuring.md](../architecture-restructuring.md) §2–§5 without changing any observable behavior: `src/core/syntax/tsLexer.ts` takes the lexer of `src/gates/mutationScope.ts` and the parts that the two other TypeScript lexers share with it, `src/core/syntax/yamlScanner.ts` takes the shared YAML scanner, and the last inverted edge of the kernel work, `release/import-audit -> gates/mutationScope`, goes. This is part three of three. André decided that ticket 69 runs alongside ticket 72 and before ticket 70 (AO5, 2026-12-22; [architecture-order-decisions.md](../architecture-order-decisions.md)). The agent chose to split it into **111 -> 112 -> 69**, one PR each, and to put all three before Step C, because as one PR it might not fit G6's limit of 60 minutes ([architecture-restructuring.md](../architecture-restructuring.md) §5.3, §9.1). G6 of this part is estimated, not measured, at 609 mutants and 9 to 29 minutes. Keep `src/release-tree.ts` and the other 5 bootstrap-referenced files in place until Step C deletes everything in `.superman/deno-bootstrap/` but the four runtime manifests (the test-only fixture helper `src/release-tree.ts` is then relocated to `test/support/releaseTree.ts` in Ticket 126; the other files move per §4). Citations are to `main` at `79a91790`.

**Blocked by:** 112, spec/superman-v0-wrk-rescope

**Status:** resolved

**Kind:** refactor

**Before this ticket:** `spec/superman-v0-wrk-rescope` (comment-policy C39) names the lexer's present and its new file in `WRK-004` and `WRK-005`, because this ticket moves the lexer and a ticket PR may not edit the records.

**Protected-path follow-up:** `spec/superman-v0-deno-bootstrap-retire-activate` (Step C) sets the scope of `WRK-004` to `src/core/syntax/tsLexer.ts`. Until then the record keeps `src/gates/mutationScope.ts`, which stays in place. Step C therefore waits for this ticket.

**Hold ended (2026-12-22):** the hold of 2026-12-16 (comment-policy C36, C37) covered only comment-policy tickets 15 to 20 ([architecture-order-decisions.md](../architecture-order-decisions.md) AO2). All six are resolved.

**Tests for surviving mutants (2026-12-22):** if a mutant in code that this ticket moves survives, the ticket may add a test of behavior the code already has ([architecture-order-decisions.md](../architecture-order-decisions.md) AO7). The test goes red once against a deliberately broken line of that code and green on the real code, the PR's description records both runs, and the broken line is never committed. If no test can kill the mutant, the ticket stops and reports it.

- [ ] The lexer of `src/gates/mutationScope.ts` moves to `src/core/syntax/tsLexer.ts` as a whole. `src/affected/tsParser.ts` and `src/gates/commentTsScanner.ts` take the template, whitespace and keyword parts from it and keep their own grammars. The three disagree today on JSX text, on a regex after `if (x)`, on unterminated strings, on `<T,>` and on non-ASCII identifiers, so one lexer for all three would change behavior. The YAML scanner moves to `src/core/syntax/yamlScanner.ts`; `src/gates/commentGate.ts` and `src/affected/haskellParsers.ts` import it directly, and `src/gates/commentScanner.ts` is gone. All of this comes with full unit-test parity across regex literals, nested template literals, JSX, comments, and fail-closed syntax errors. The YAML parser under `src/wiki/` arrived later and stays as it is.
- [ ] `src/release/import-audit.ts -> src/gates/mutationScope.ts` is eliminated, and with it every inverted edge that §7 of [architecture-restructuring.md](../architecture-restructuring.md) lists for tickets 111, 112 and 69. The structural import-graph check and its red-before/green-after fixtures land with the spec-kind `spec/superman-v0-module-boundaries` (`SUP-013-module-boundaries`) PR, so this `Kind: refactor` ticket adds no test for that check and keeps the existing suites green.
- [ ] `src/core/` is complete with `{json,canonicalJson,hash,fsSafe}.ts` and `syntax/{tsLexer,jsonc,toml,yamlScanner}.ts`, and imports zero domain modules and zero subprocess/network seams (`src/exec.ts`, `node:child_process`).
- [ ] None of the 8 primary disposition-bound files in `.superman/ci/mutation-dispositions.json` are moved or have dispositioned lines altered, and none of the 6 files imported/resolved by `.superman/deno-bootstrap/tests/*` (`src/release-tree.ts`, `src/config.ts`, `src/harness.ts`, `src/runtime.ts`, `src/gates/toolAssets.ts`, `src/gates/inventories.ts`) are moved or deleted.
- [ ] Every text that ticket 72 lists as an anchor in `src/exec.ts`, `src/gates/gateRunner.ts` and `src/gates/stageQuality.ts` stays unchanged, unique and in its file. Ticket 72 changes `src/gates/mutationScope.ts` as well; this ticket changes only the lexer and imports there. The PR that merges second rebases.
- [ ] Every new file under `src/core/` carries **0 prose comments** (ADR 0021, SUP-011 / G13), and no existing file gains prose comments.
- [ ] G9 refactor replay passes the full suite at every commit, `tsrs --noEmit`, `archgate check --strict`, `knip`, and G6 Stryker changed-hunk + new-file mutation checks pass with 100% kill (no unresolved survivors).

Start with `src/core/syntax/tsLexer.ts` and its three callers, then move the YAML scanner and delete `src/gates/commentScanner.ts`.
