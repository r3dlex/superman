# 127: Move the base of `policy` and give `bootstrap.json` one reader

**Milestone:** M7e (architecture restructuring)

**What to build:** The second of the eight tickets that ticket 71 was split into ([architecture-restructuring.md](../architecture-restructuring.md) §5.4 and §9.2; [architecture-order-decisions.md](../architecture-order-decisions.md) AO8, proposed in `spec/superman-v0-g6-moved-code`). It changes no observable behavior:

- `src/{receipt,config,repoConfig,load,lock,vault,lefthookPaths,prBody,runnerRouting}.ts` and `src/gates/{effectiveConfig,protectedFields,pathPolicy,traceability,executionProfiles,toolAssets}.ts` go to `src/policy/` under the same names;
- `hasControlChar` and `isSafeRepoPath` (`12577390:src/templates/config.ts:130-143`) move into `src/policy/defaults.ts` (re-exported by `src/templates/config.ts`), and `12577390:src/cache/writerCli.ts:7` imports `isSafeRepoPath` from `src/policy/defaults.ts` so `src/cache/` never imports `src/templates/`;
- the new `src/policy/bootstrap.ts` becomes the one reader of `.superman/ci/bootstrap.json`.

Citations name their commit, `main` at `12577390`. Later merges shift the lines.

**Blocked by:** 126

**Status:** blocked

**Kind:** refactor

**Order:** `src/schema.ts` and the measuring half of `policy` follow in ticket 128, so files in `src/policy/` import from `src/schema.ts` and `src/gates/` until then. Ticket 81 changes the check of the PR body as well; it runs before or after this ticket, not at the same time.

**Protected-path follow-up:** None.

**Time of the G6 run:** 3,763 mutants in the moved files on `6624b93c`, calculated at 12 to 25 minutes in CI and up to 35 in the local full gate.

- [ ] **One reader.** `src/policy/bootstrap.ts` reads and checks `.superman/ci/bootstrap.json` (parsed across 15 files in `src/` on `12577390`). `src/policy/effectiveConfig.ts` and the readers that stay in place use it: `src/affected/model.ts`, `src/gates/{gateRunner,mutationShardMerge,stageQuality}.ts`, `src/gates/coverage/collector.ts`, and the code that ticket 70 takes out of `src/gates/stageMutation.ts`. `src/gates/inventories.ts` and `src/mergeReady/mutationAudit.ts` follow in ticket 128, `merge-ready` (`policyLoader`, `executionIdentities`, `forgeTree`, `qualityAccounting`, `runtimeIdentity`) in ticket 132, and `src/doctorAffected.ts` in ticket 71. Every caller refuses the same files with the same message and exit code as before. `src/cache/stageInputs.ts` only lists the path as an input and stays as it is.
- [ ] **Safe repo-path helper in `policy/defaults.ts`.** `hasControlChar` and `isSafeRepoPath` (`12577390:src/templates/config.ts:130-143`) live in `src/policy/defaults.ts` and are re-exported by `src/templates/config.ts`; `12577390:src/cache/writerCli.ts:7` imports `isSafeRepoPath` from `src/policy/defaults.ts`, removing the `L3 affected -> templates` edge.
- [ ] **JSONC in one place.** `src/policy/effectiveConfig.ts` hands `parseJsonc` and `stripJsComments` to `src/core/syntax/`. Ticket 112 left these lines alone because 11 dispositions name them.
- [ ] **Git calls.** `effectiveConfig`, `pathPolicy` and `traceability` use the Git client of ticket 126.
- [ ] **Edges.** `src/release/manifest.ts` takes the tool assets from `src/policy/`, so no file in `src/release/` imports from `src/gates/`. No file in `src/core/` or `src/platform/` imports from `src/policy/`.
- [ ] **Files with dispositions.** `src/gates/effectiveConfig.ts` (44) and `src/gates/protectedFields.ts` (4) follow [architecture-restructuring.md](../architecture-restructuring.md) §5.2, step 2: each moves with every mutant killed and leaves a thin re-export, or it stays where it is. `src/receipt.ts` leaves a thin re-export in any case, because a disposition names it as an assumption.
- [ ] **Mutants that no test notices.** On `6624b93c` 5 survive outside the dispositions: 4 in `src/gates/effectiveConfig.ts` and 1 in `src/gates/pathPolicy.ts`. [architecture-restructuring.md](../architecture-restructuring.md) §5.4, rule 4, says how each of them is solved. The count that it asks for is this ticket's first step, because nobody has checked yet which of them a test can notice. The PR's description names the lines.
- [ ] **Test that reads the folder.** `12577390:test/codegraph.smoke.test.ts:353-357` checks the files directly in `src/gates/`. It also reads the six that move, at their new paths. It names them and does not read all of `src/policy/`, because ticket 111 puts `CODEGRAPH_PIN` into `src/policy/defaults.ts`.
- [ ] **The rules for all eight tickets** in [architecture-restructuring.md](../architecture-restructuring.md) §5.4 hold. `src/gates/gateRunner.ts`, `src/gates/stageQuality.ts` and `src/gates/coverage/collector.ts` hold anchored text; the change to the one reader leaves those lines alone.

Start with the count of the surviving mutants, then move `isSafeRepoPath`, `config`, `receipt` and their small neighbors, then the files from `src/gates/`, and finish with `src/policy/bootstrap.ts` and its callers.
