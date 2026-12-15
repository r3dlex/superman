# 69: Extract `src/core/` kernel, break inverted edges, deduplicate syntax parsers, and retire `src/release-tree.ts`

**Milestone:** M7e (architecture restructuring)

**What to build:** Establish Layer 0 (`src/core/`) and `src/policy/defaults.ts` per [architecture-restructuring.md](../architecture-restructuring.md) §2–§5 without changing any observable behavior. Extract pure data, hashing, safe regular-file traversal, and unified syntax lexers (`tsLexer`, `jsonc`, `toml`, `yamlScanner`) out of domain modules so that all inverted cross-domain edges break cleanly (`canonicalJson -> receipt`, `gates -> templates`, `affected -> gates` via `tsResolve`, `templates -> codegraph`, `release -> gates/mutationScope`, and all 11 `release -> skills-policy` edges). Deduplicate the 3 TOML parsers, 4 JSONC strippers, and 3 `src/` TypeScript lexers onto the shared `src/core/syntax/` implementations, and retire the test-only duplicate `src/release-tree.ts` (504L) **before** `spec/comment-policy-burn-src-2` harvests top-level `src/`.

**Blocked by:** spec/superman-v0-architecture

**Status:** blocked

**Kind:** refactor

**Protected-path follow-up:** None.

- [ ] `src/core/` holds `json.ts` (absorbing duplicated strict JSON object/value parsers), `canonicalJson.ts` (taking ownership of `sorted()` from `src/receipt.ts` and `sortedRecord()` from `src/skills-policy.ts`), `hash.ts` (`sha256Bytes`, `sha256Hex`, `isCommitSha`), `fsSafe.ts` (`inspectDirectoryRoot`, `inspectNestedDirectory`, `inspectOptionalRegularFile`, `walkRegularFiles`, `findSymlinkSegment`, canonical-root regular-file reads), and `syntax/{tsLexer.ts,jsonc.ts,toml.ts,yamlScanner.ts}`; `src/core/` imports zero domain modules and zero subprocess/network seams (`src/exec.ts`, `node:child_process`).
- [ ] `src/policy/defaults.ts` owns `protectedList`, `normalizeAdrsDir`, `PROTECTED_PACKAGE_POINTERS` (moved out of `src/templates/config.ts`), and `CODEGRAPH_PIN` (moved out of `src/codegraph.ts`), breaking all 3 `src/gates/{effectiveConfig,pathPolicy,protectedFields}.ts -> src/templates/config.ts` edges and `src/templates/lock.ts -> src/codegraph.ts`.
- [ ] All 11 `src/release/* -> src/skills-policy.ts` edges (`assemble`, `checksums`, `common`, `compile`, `conformance-checks`, `conformance`, `import-audit`, `manifest`, `provenance-validate`, `provenance`, `startup-env`), `src/release/import-audit.ts -> src/gates/mutationScope.ts`, `src/canonicalJson.ts -> src/receipt.ts`, and `src/affected/tsResolve.ts -> src/gates/effectiveConfig.ts` are eliminated and verified by an automated import-graph test.
- [ ] All 3 TOML parsers (`src/affected/pythonConfig.ts`, `src/codegraph.ts`, `src/harness.ts`), all 4 JSONC strippers (`src/gates/effectiveConfig.ts`, `src/affected/turboProvider.ts`, `src/codegraph.ts`, `src/gates/commentScanner.ts`), and all 3 `src/` TS lexers (`src/affected/tsParser.ts`, `src/gates/commentTsScanner.ts`, `src/gates/mutationScope.ts`) delegate to `src/core/syntax/{toml,jsonc,tsLexer}.ts` (plus `yamlScanner.ts` for `commentScanner.ts` and `haskellParsers.ts`) with full unit-test parity across regex literals, nested template literals, JSX, comments, trailing commas, and fail-closed syntax errors.
- [ ] `src/release-tree.ts` is deleted and its 3 test-only consumers (`test/codegraph.smoke.test.ts`, `test/harness.test.ts`, `test/release-tree.test.ts`) are migrated onto `src/release/{assemble,tar}.ts` without dropping any behavior assertion.
- [ ] None of the 8 primary disposition-bound files in `.superman/ci/mutation-dispositions.json` are moved or have dispositioned lines altered (`src/canonicalJson.ts` and `src/templates/{config,lock}.ts` preserve existing behavior and coordinate with C34 per [architecture-restructuring.md](../architecture-restructuring.md) §5.2).
- [ ] Every new file under `src/core/` and `src/policy/defaults.ts` carries **0 prose comments** (ADR 0021, SUP-011 / G13), and no existing file gains prose comments.
- [ ] G9 refactor replay passes the full suite at every commit, `tsrs --noEmit`, `archgate check --strict`, `knip`, and G6 Stryker changed-hunk + new-file mutation checks pass with 100% kill (no unresolved survivors).

Start with `src/core/{json,canonicalJson,hash,fsSafe}.ts` and `src/policy/defaults.ts` to clear the 11 `release -> skills-policy` and 3 `gates -> templates` edges first, then unify `src/core/syntax/*`, and retire `src/release-tree.ts` last.
