# 126: Move `core` and `platform`, and take the fixture archive helper out of `src/`

**Milestone:** M7e (architecture restructuring)

**What to build:** The first of the eight tickets that ticket 71 was split into ([architecture-restructuring.md](../architecture-restructuring.md) §5.4 and §9.2; [architecture-order-decisions.md](../architecture-order-decisions.md) AO8, proposed in `spec/superman-v0-g6-moved-code`). It moves the files that almost everything else imports and changes no observable behavior:

- `src/{glob,diff,line}.ts` go to `src/core/`, beside the new `src/core/receiptTypes.ts`;
- `src/{git,forge,identity,remote,runTool,toolEnv,provision,runtime}.ts` go to `src/platform/`; `src/exec.ts` stays at its pinned path;
- `src/release-tree.ts` goes to `test/support/releaseTree.ts`.

Citations name their commit, `main` at `79a91790` or `12577390`. Later merges shift the lines.

**Blocked by:** 69, 70, 72, 124, spec/superman-v0-deno-bootstrap-retire-activate

**Status:** blocked

**Kind:** refactor

**Order:** Step C (`spec/superman-v0-deno-bootstrap-retire-activate`) deletes the last protected tests that import `src/release-tree.ts` and `src/runtime.ts`. Ticket 124 (a pending brought ticket) merges first because it writes the tests that ticket 128 needs. Tickets 115, 117 and 122 change files that this ticket and its successors move; landing before it saves them a rebase, but it does not wait for them. Tickets 127 and 128 change many of the same files as this one, so they follow one after the other.

**Protected-path follow-up:** None of its own. `src/forge.ts`, the scope of `WRK-010`, stays as a re-export or in place; the PRs after ticket 71 correct the records (§5.1).

**Time of the G6 run:** 1,326 mutants in the moved files on `6624b93c`, calculated at 8 to 18 minutes in CI and up to 27 in the local full gate.

- [ ] **Shared types.** `src/core/receiptTypes.ts` holds `AffectedReceiptBlock`, `AffectedTargetKind`, `ConfiguredTypecheck`, `ChangedFile`, `GitChangeStatus` (`79a91790:src/affected/types.ts:4-10`, `:188`) and the pure types they are made of. `src/affected/types.ts` and `src/config.ts` re-export those they declare today, and `src/receipt.ts` takes its types from `src/core/`.
- [ ] **Shared path helpers.** `escapeRegex` leaves `src/remote.ts`, and `compareText` and `normalizeRepoPath` leave `79a91790:src/affected/forceFull.ts:154-161`. All three live in `src/core/glob.ts` or a sibling `src/core/paths.ts`. No file in `src/core/` imports one outside it.
- [ ] **Identity types.** `src/platform/identity.ts` owns `AgentIdentity` and `AppIdentity`; `src/config.ts` imports and re-exports them. No file in `src/platform/` imports from `src/config.ts`, `src/affected/` or `src/gates/`.
- [ ] **One Git client.** `src/platform/git.ts` takes `parseNameStatusZ` from `79a91790:src/affected/gitDiff.ts:50`. On `12577390` 20 files outside `src/git.ts` call Git themselves (21 files in all). This ticket switches the eleven that no later ticket moves: `src/affected/gitDiff.ts`, `src/gates/{cargoMutantsEngine,gateRunner,mutationShardMerge,preCommit,replay,stageQuality}.ts`, `src/gates/coverage/collector.ts`, `src/release/conformance-checks.ts` and `src/wiki/{check,cli}.ts`, or the files to which ticket 70 has moved their calls. The other nine follow in the tickets that move them (127, 128, 129, 132 and 71). The check that nobody else calls Git lands with `SUP-013`, so this ticket adds no test for it.
- [ ] **Fixture archive helper.** `test/support/releaseTree.ts` replaces `src/release-tree.ts`: the helper behind spec §12.1's `superman.release-archive/1`, not the production bundles of `src/release/{assemble,tar}.ts`. Its four importers follow (`12577390:test/biome.plugin.process.test.ts:9`, `12577390:test/codegraph.smoke.test.ts:22`, `12577390:test/committed.assets.test.ts:15`, `12577390:test/release-tree.test.ts:16`). All 25 tests of `test/release-tree.test.ts` pass with only the import changed.
- [ ] **Files with dispositions.** `src/git.ts` (15), `src/diff.ts` (11), `src/forge.ts` (4) and `src/glob.ts` (1) carry reviewed dispositions, which stay with the old path. Each file follows §5.2, step 2: it moves with every mutant killed and leaves a thin re-export, or it stays where it is. If `src/git.ts` stays, it is the one Git client.
- [ ] **Mutants that no test notices.** On `6624b93c` 78 survive: 36 in `src/identity.ts`, 35 in `src/runtime.ts` and 7 in `src/remote.ts`. [architecture-restructuring.md](../architecture-restructuring.md) §5.4, rule 4, says how each of them is solved. The count that it asks for is this ticket's first step, because nobody has checked yet which of them a test can notice. The PR's description names the lines.
- [ ] **Test that names a moved file.** `12577390:test/exec.test.ts:268` reads `src/runtime.ts`; it reads the new path.
- [ ] **The rules for all eight tickets** in [architecture-restructuring.md](../architecture-restructuring.md) §5.4 hold.

Start with the count of the surviving mutants, then do `src/core/receiptTypes.ts` and the path helpers, then move `platform`, then switch the eleven Git callers, and finish with the archive helper.
