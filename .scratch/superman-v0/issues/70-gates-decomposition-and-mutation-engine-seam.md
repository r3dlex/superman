# 70: Decompose `src/gates/` monoliths and extract the ADR 0020 `MutationEngine` seam

**Milestone:** M7e (architecture restructuring)

**What to build:** Break up the large gate orchestration monoliths under `src/gates/` per [architecture-restructuring.md](../architecture-restructuring.md) §2 and §4 without changing observable gate semantics or receipt schemas. Split `src/gates/directGates.ts` (940L) into one module per direct gate, slim `src/gates/stageQuality.ts` (1,884L) by extracting owned snapshot materialization and runtime-identity probing, decompose `src/gates/stageMutation.ts` (2,558L) and `src/gates/mutation.ts` (1,198L) behind the ADR 0020 `MutationEngine` port (`src/gates/mutation/engine.ts` + `engines/stryker.ts`), relocate `src/affected/mutationConsumer.ts` (350L) to `src/gates/mutation/changeSelection.ts` (breaking the final `affected -> gates` edge), and create the single authoritative L2 module `src/policy/mutationBudgets.ts` reconciling all fast, slow, refresh, and nightly mutation deadline constants (consumed downward by both `src/gates/broadAudit.ts` — later `L2 src/policy/broadAudit.ts` — and `L4 src/gates/mutation/*`).

**Blocked by:** 69

**Status:** blocked

**Kind:** refactor

**Protected-path follow-up:** None.

- [ ] `src/gates/directGates.ts` is split into cohesive per-gate modules under `src/gates/direct/{context,archgate,typecheckTests,knip,skills,biome,trivy,wiki}.ts` (preserving `DirectGateContext` and exact G1/G2/G3/G7/G10/G11/G12 receipt outputs, cohort-separated Biome 15/50/4 advisories, SUP-007 `.trivyignore` refusal, and GC01/GC02 declarations).
- [ ] `src/gates/stageQuality.ts` is slimmed into a focused stage orchestrator by extracting owned commit-snapshot materialization (`src/gates/snapshot.ts`) and Node/Deno runtime-identity probing (`src/gates/runtimeIdentity.ts`), preserving `evaluateFullStageQuality`, `buildExecutionIdentity`, `buildRuntimeIdentity`, and `probeNodeToolHost` behavior identically.
- [ ] `src/gates/stageMutation.ts` and `src/gates/mutation.ts` are decomposed under `src/gates/mutation/` into `engine.ts` (ADR 0020 `MutationEngine` port: dry-run counting, measured run execution, report parsing, timeout replay, allowlisted option mapping), `engines/stryker.ts` (Stryker implementation of `MutationEngine` with worker-TMPDIR isolation and config validation), `changeSelection.ts`, `scope.ts`, `selection.ts`, `criticalCases.ts`, `dispositions.ts`, `qualityInputsHash.ts`, `comparison.ts`, and `stage.ts`; `src/gates/jscpd.ts` moves to `src/gates/duplication/jscpd.ts`.
- [ ] `src/affected/mutationConsumer.ts` is relocated to `src/gates/mutation/changeSelection.ts`, leaving **zero** imports from `src/affected/**` into `src/gates/**`.
- [ ] Fast, slow, refresh, and nightly mutation deadline and cap constants scattered across `src/gates/mutation.ts` (`LANE_LIMITS`), `src/gates/stageMutation.ts` (`DRY_RUN_COUNT_MS`, `FAST_CHANGED_LINE_TARGET_MS`, `FAST_REFRESH_STRYKER_MS`, `SLOW_REFRESH_STRYKER_MS`, `SLOW_REFRESH_JOB_CAP_MS`, `WHOLE_SCOPE_MS`, `WHOLE_SCOPE_JOB_CAP_MS`), and `src/gates/broadAudit.ts` (`DEFAULT_NORMAL_P95_TARGET_MS`) are created and reconciled in the single authoritative L2 `src/policy/mutationBudgets.ts` module (imported downward by `broadAudit.ts` and `gates/mutation/*`, avoiding any `L2 -> L4` import) with unit tests covering every lane/mode pair and removing contradictory prose comments (such as `WHOLE_SCOPE_MS`'s stale 135m prose comment).
- [ ] Every existing G1–G13, `test/gate.directGates.test.ts`, `test/gate.stageQuality.test.ts`, `test/gate.mutation.test.ts`, `test/gate.stageMutation.test.ts`, `test/gate.ciParity.test.ts`, and `test/affected.gateAndMutation.test.ts` suite passes unchanged without loosening or deleting any assertion.
- [ ] Every new and split file carries **0 prose comments** (ADR 0021, SUP-011 / G13), no disposition-bound file in `.superman/ci/mutation-dispositions.json` and no `.superman/deno-bootstrap/tests/*`-referenced file is moved, and G9 refactor replay, `tsrs --noEmit`, `archgate check --strict`, `knip`, and G6 Stryker checks pass with 100% kill on changed hunks and new files.

Start by moving `src/affected/mutationConsumer.ts` -> `src/gates/mutation/changeSelection.ts` and splitting `src/gates/directGates.ts`, then reconcile deadlines into `src/policy/mutationBudgets.ts` and extract `src/gates/mutation/{engine,engines/stryker}.ts`, and finish by slimming `src/gates/stageQuality.ts`.
