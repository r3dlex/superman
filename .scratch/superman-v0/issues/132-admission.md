# 132: Move `merge-ready` and `audit` into `src/admission/`

**Milestone:** M7e (architecture restructuring)

**What to build:** One of the eight tickets that ticket 71 was split into ([architecture-restructuring.md](../architecture-restructuring.md) §5.4 and §9.2; [architecture-order-decisions.md](../architecture-order-decisions.md) AO8, proposed in `spec/superman-v0-g6-moved-code`). It changes no observable behavior:

- `src/merge-ready.ts` goes to `src/admission/mergeReady.ts` and `src/audit.ts` to `src/admission/audit.ts`;
- every remaining file in `src/mergeReady/` goes to `src/admission/` under the same name (nine on `12577390` after ticket 128 moved `mutationAudit.ts` to `src/policy/`, plus the module of ticket 122 once it is there);
- the five files in `src/audit/` go to `src/admission/audit/` under the same names.

Citations name their commit, `main` at `12577390`. Later merges shift the lines.

**Blocked by:** 128, spec/superman-v0-wrk-rescope-71

**Status:** blocked

**Kind:** refactor

**Before this ticket:** `spec/superman-v0-wrk-rescope-71` widens the scope of `WRK-003` from `src/mergeReady/pathPolicy.ts` to a folder that still exists after this ticket, because SUP-011 refuses a scope that matches no file.

**Order:** it may run beside tickets 129, 130 and 131. Ticket 81 changes `merge-ready` too; it runs before or after this ticket, not at the same time.

**Protected-path follow-up:** `spec/superman-v0-wrk-rescope-final`, after ticket 71, gives `WRK-003` its one file again.

**Time of the G6 run:** 5,819 mutants in the moved files on `6624b93c` (including `src/mergeReady/mutationAudit.ts`, which has since shifted to ticket 128), calculated at 18 to 39 minutes in CI and up to 49 in the local full gate. The trial found no mutant in these files that a test misses.

- [ ] The files named above stand at their new paths, and the folders `src/mergeReady/` and `src/audit/` are gone.
- [ ] **No import from `src/gates/`.** `evaluateMutationAudit`, `PolicyLoadResult` and `ProtectedPolicyBundle` come from `src/policy/mutationAudit.ts`, the shard partition from `src/policy/mutationShard.ts`, and `isCommentGateEnabled` from `src/policy/commentBaselines.ts` (ticket 128); `isSafeRelativePath` comes from `src/policy/mutationEngines.ts` (ticket 70). The one exception is a policy file that §5.2 (b) keeps under `src/gates/`, such as `src/gates/effectiveConfig.ts`. `src/admission/` imports nothing from `src/workflow/`, `src/skills/` or `src/templates/` either.
- [ ] **One reader each.** `merge-ready` reads its policy files from the forge at the base commit and still does. What it reads goes through the checks in `src/policy/bootstrap.ts` and `src/policy/executionProfiles.ts` instead of its own copies, with the same refusals and messages.
- [ ] **Git call.** `src/admission/mergeReady.ts` uses the Git client of ticket 126.
- [ ] **Test that names a moved file.** `12577390:test/codegraph.smoke.test.ts:358` reads `src/merge-ready.ts`; it reads the new path.
- [ ] **The rules for all eight tickets** in [architecture-restructuring.md](../architecture-restructuring.md) §5.4 hold.

Start with `src/audit/`, then `src/mergeReady/`, and finish with the two readers.
