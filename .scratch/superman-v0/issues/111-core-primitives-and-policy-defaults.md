# 111: Extract the `src/core/` primitives and `src/policy/defaults.ts`

**Milestone:** M7e (architecture restructuring)

**What to build:** Start Layer 0 (`src/core/`) and create `src/policy/defaults.ts` per [architecture-restructuring.md](../architecture-restructuring.md) §2–§5 without changing any observable behavior: strict JSON, canonical JSON, hashing and safe regular-file traversal move out of the domain modules, and with them go the inverted edges `canonicalJson -> receipt`, `gates -> templates`, `templates/lock -> codegraph` and all 11 `release -> skills-policy` edges. This is part one of three. André decided that ticket 69 runs alongside ticket 72 and before ticket 70 (AO5, 2026-12-22; [architecture-order-decisions.md](../architecture-order-decisions.md)). The agent chose to split it into **111 -> 112 -> 69**, one PR each, and to put all three before Step C, because as one PR it might not fit G6's limit of 60 minutes ([architecture-restructuring.md](../architecture-restructuring.md) §5.3, §9.1). G6 of this part is estimated, not measured, at 168 mutants and 6 to 25 minutes. Citations are to `main` at `b3be22a7`.

**Blocked by:** spec/superman-v0-architecture-resume

**Status:** ready-for-agent

**Kind:** refactor

**Protected-path follow-up:** None. This ticket moves no file in the scope of a workaround ADR and makes no statement in one false, so it does not wait for `spec/superman-v0-wrk-rescope`.

**Open question (2026-12-22):** if a mutant in code that this ticket moves survives, the ticket stops and reports it. It adds no test until André has answered whether a refactor ticket may add one ([architecture-restructuring.md](../architecture-restructuring.md) §9.1).

- [ ] `src/core/` holds `json.ts` (moved from `src/json.ts`, whose old path is gone, and absorbing duplicated strict JSON object/value parsers), `canonicalJson.ts` (taking ownership of `sorted()` from `src/receipt.ts` and `sortedRecord()` from `src/skills-policy.ts`), `hash.ts` (`sha256Bytes`, `sha256Hex`, `isCommitSha`) and `fsSafe.ts` (`inspectDirectoryRoot`, `inspectNestedDirectory`, `inspectOptionalRegularFile`, `walkRegularFiles`, `findSymlinkSegment` from `src/vault.ts`, canonical-root regular-file reads); `src/core/` imports zero domain modules and zero subprocess/network seams (`src/exec.ts`, `node:child_process`).
- [ ] `src/policy/defaults.ts` owns `protectedList`, `normalizeAdrsDir`, `PROTECTED_PACKAGE_POINTERS` (moved out of `src/templates/config.ts`), and `CODEGRAPH_PIN` (moved out of `src/codegraph.ts`), breaking all 3 `src/gates/{effectiveConfig,pathPolicy,protectedFields}.ts -> src/templates/config.ts` edges and `src/templates/lock.ts -> src/codegraph.ts`.
- [ ] All 11 `src/release/* -> src/skills-policy.ts` edges (`assemble`, `checksums`, `common`, `compile`, `conformance-checks`, `conformance`, `import-audit`, `manifest`, `provenance-validate`, `provenance`, `startup-env`) and `src/canonicalJson.ts -> src/receipt.ts` are eliminated. The edges from `src/templates/` and `src/config.ts` into the mutation-engine files belong to ticket 70. The structural import-graph check and its red-before/green-after fixtures land with the spec-kind `spec/superman-v0-module-boundaries` (`SUP-013-module-boundaries`) PR, so this `Kind: refactor` ticket adds no new assertions and keeps the existing suites green.
- [ ] None of the 8 primary disposition-bound files in `.superman/ci/mutation-dispositions.json` are moved or have dispositioned lines altered, and none of the 6 files imported/resolved by `.superman/deno-bootstrap/tests/*` (`src/release-tree.ts`, `src/config.ts`, `src/harness.ts`, `src/runtime.ts`, `src/gates/toolAssets.ts`, `src/gates/inventories.ts`) are moved or deleted. Assumption-only `src/canonicalJson.ts` remains a live thin re-export shim (imported by existing callers/tests so `knip` stays green and `validatePolicyInventories` never sees a missing `assumption.path` per [architecture-restructuring.md](../architecture-restructuring.md) §5.2).
- [ ] Every text that ticket 72 lists as an anchor in `src/exec.ts`, `src/gates/gateRunner.ts` and `src/gates/stageQuality.ts` stays unchanged, unique and in its file. In files that ticket 72 changes as well (`src/gates/{coverage,inventories,mutation,mutationScope,stageMutation,stageQuality}.ts`), this ticket changes only imports, the duplicated helpers it removes, and the checks on their results. The PR that merges second rebases.
- [ ] Every new file under `src/core/` and `src/policy/` carries **0 prose comments** (ADR 0021, SUP-011 / G13), and no existing file gains prose comments.
- [ ] G9 refactor replay passes the full suite at every commit, `tsrs --noEmit`, `archgate check --strict`, `knip`, and G6 Stryker changed-hunk + new-file mutation checks pass with 100% kill (no unresolved survivors).

Start with `src/core/json.ts`, then `canonicalJson.ts` (keeping the shim at `src/canonicalJson.ts`), `hash.ts` and `fsSafe.ts`, and finish with `src/policy/defaults.ts`.
