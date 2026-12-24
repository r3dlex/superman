# 128: Move the measuring half of `policy`

**Milestone:** M7e (architecture restructuring)

**What to build:** The third of the eight tickets that ticket 71 was split into ([architecture-restructuring.md](../architecture-restructuring.md) §5.4 and §9.2; [architecture-order-decisions.md](../architecture-order-decisions.md) AO8, proposed in `spec/superman-v0-g6-moved-code`). It completes `src/policy/` and changes no observable behavior:

- `src/schema.ts`, `src/gates/{ratchetPolicy,qualityPolicy,qualityRecord,inventories,ciAccounting,broadAudit,commentBaselines,commentDirectives,mutationShard}.ts` and `src/mergeReady/mutationAudit.ts` (owning `PolicyLoadResult` and `ProtectedPolicyBundle` from `12577390:src/mergeReady/policyLoader.ts:5-16`) go to `src/policy/` under the same names;
- `src/gates/coverage.ts` goes to `src/policy/coveragePolicy.ts`.

Citations name their commit, `main` at `12577390`. Later merges shift the lines.

**Blocked by:** 127

**Status:** blocked

**Kind:** refactor

**Protected-path follow-up:** None.

**Time of the G6 run:** 5,903 mutants in the first eleven moved files on `6624b93c` (plus `src/mergeReady/mutationAudit.ts`, 306 lines on `12577390` with zero survivors, shifted here from ticket 132 after PR #227). `src/schema.ts` alone takes most of the time, because 41 of its mutants run every test that covers them and survive. Ticket 124 kills 29 of them, and this ticket solves the other 12: then the run is calculated at 11 to 23 minutes in CI and up to 33 in the local full gate (plus under a minute for `mutationAudit.ts`). With all 41 still open it would be 19 to 40 and up to 50.

- [ ] **Schema files.** `12577390:src/schema.ts:50` builds the path `../schema/` from its own place. From `src/policy/` it still finds the files in `schema/`, in a checkout and in the compiled binary.
- [ ] **Shard partition and mutation-audit policy.** `src/gates/mutationShard.ts` moves here because `merge-ready` recomputes the partition with it (`12577390:src/mergeReady/qualityAccounting.ts:5-10`, `12577390:src/mergeReady/executionIdentities.ts:3`) and may not import from `src/gates/`; its Git call goes through the Git client of ticket 126. `src/mergeReady/mutationAudit.ts` (together with `PolicyLoadResult` and `ProtectedPolicyBundle` from `12577390:src/mergeReady/policyLoader.ts:5-16`, re-exported by `policyLoader.ts` until ticket 132) moves to `src/policy/mutationAudit.ts` so both `merge-ready` (`L5 admission`) and `src/doctorAffected.ts` (`L5 workflow`, `12577390:src/doctorAffected.ts:17-18`) import it downward (`SUP-013.2`). To keep `src/policy/` free of any upward `src/mergeReady/` import (`SUP-013.1`), `src/policy/mutationAudit.ts` also owns the four helpers imported at `12577390:src/mergeReady/mutationAudit.ts:7` (`isSha256Hex`, the 40|64-char `unknown` `isCommitSha` guard keeping `SHA_PATTERN` parity distinct from `core/hash.ts`'s 40-char `isCommitSha`, `isValidIso`, and `stringArray` from `12577390:src/mergeReady/types.ts:81-91`, `:112-121`, importing `SHA_PATTERN` downward from `src/platform/forge.ts` and re-exported by `src/mergeReady/types.ts`).
- [ ] **Comment policy.** `src/policy/commentBaselines.ts` takes `resolveCommentBaselinePath` and `isCommentGateEnabled` out of `src/gates/commentGate.ts`, and every importer follows.
- [ ] **Bootstrap reader.** `src/policy/inventories.ts` and `src/policy/mutationAudit.ts` use `src/policy/bootstrap.ts`.
- [ ] **Edges.** `src/policy/` is complete. Nothing in it imports from `src/gates/`, `src/affected/`, `src/cache/`, `src/mergeReady/` or a file directly under `src/`, except `src/exec.ts` and files that §5.2 (b) keeps in place. `src/commands/init.ts` imports nothing from `src/gates/`.
- [ ] **Twelve mutants in `src/schema.ts` that no test can notice.** They change nothing that the function returns, so neither ticket 124 nor AO7 helps: one each in `12577390:src/schema.ts:139`, `:141`, `:146`, `:184`, `:275` and `:276`, and six in `:300-301`. One of two ways, and the PR's description says which:
  - the code gets simpler, so that these mutants no longer exist. It returns the same results, and every mutant is killed. `Number.isFinite` and `Number.isInteger` need no `typeof` check before them, `return false` can stand after the `switch` instead of in a `default` case, `replace` with the `s` flag can cut off the folder instead of `split`, the early return for one match can go, and the sort can use `compareText` from `src/core/`; or
  - `src/schema.ts` stays where it is (§5.2, step 2 (b)), and the other eleven files move.
- [ ] **Mutants that a test can notice.** Of the 41 that survive in `src/schema.ts` on `6624b93c`, ticket 124 kills 29. If one of these is still open, a test of this ticket kills it (AO7; if the file stays, the exception in [architecture-restructuring.md](../architecture-restructuring.md) §9.2, choice 4).
- [ ] **Test that reads the folder.** `12577390:test/codegraph.smoke.test.ts:353-357` checks the files directly in `src/gates/`. It also reads the ten that leave `src/gates/`, at their new paths. It names them and does not read all of `src/policy/`, because ticket 111 puts `CODEGRAPH_PIN` into `src/policy/defaults.ts`.
- [ ] **The rules for all eight tickets** in [architecture-restructuring.md](../architecture-restructuring.md) §5.4 hold.

Decide about `src/schema.ts` first, then do the comment policy, then `mutationAudit.ts` and the rest.
