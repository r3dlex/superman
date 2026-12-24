# 71: Move `workflow` and replace `src/cli.ts` with a command router

**Milestone:** M7e (architecture restructuring)

**What to build:** The last of the eight tickets that the former ticket 71 was split into ([architecture-restructuring.md](../architecture-restructuring.md) §5.4; André, [architecture-order-decisions.md](../architecture-order-decisions.md) AO8). The seven before it are 126 to 132. This one keeps the number, so "after ticket 71" still means: once the whole layout is in place. It changes no observable behavior:

- `src/{tickets,claim,claimRecord,next,pr,doctor}.ts` go to `src/workflow/` under the same names, `src/commands/init.ts` to `src/workflow/init.ts` and `src/hooks/preCommit.ts` to `src/workflow/hookPreCommit.ts`;
- `src/cli/{index,router,usage}.ts` replace `src/cli.ts`.

Citations name their commit, `main` at `79a91790` or `6624b93c`. Later merges shift the lines.

**Blocked by:** 129, 130, 131, 132, spec/superman-v0-wrk-rescope-71

**Status:** blocked

**Kind:** refactor

**Before this ticket:** `spec/superman-v0-wrk-rescope-71` widens the scope of `WRK-001` from `src/hooks/preCommit.ts` to a folder that still exists after this ticket, because SUP-011 refuses a scope that matches no file.

**Order:** it comes last because the command line imports from almost every folder. Ticket 24 changes `init` and `doctor` too; it runs before or after this ticket, not at the same time.

**Protected-path follow-up:** `spec/comment-policy-burn-src-dispositions-ticket-71` removes the disposition and assumption entries of the old paths that are only re-exports by now (comment-policy C46). `spec/superman-v0-wrk-rescope-final` gives `WRK-010`, `WRK-001` and `WRK-003` the files their code then has. In the text of all workaround records it corrects the paths that tickets 126 to 132 and this one change, for example `src/hooks/preCommit.ts` in `WRK-009`, and in `79a91790:.superman/release/manifest.json:359` the reason text that names `src/forge.ts` and `src/identity.ts`. After both, a ticket PR deletes the re-exports, and `spec/superman-v0-module-boundaries` adds `SUP-013-module-boundaries`.

**Time of the G6 run:** 3,283 mutants in the moved files, calculated at 10 to 22 minutes in CI and up to 32 in the local full gate.

- [ ] **Router.** `src/cli/` is a declarative command router in plain TypeScript. It uses only the six `node:` modules on today's list (`79a91790:src/release/import-audit.ts:8`), so `ALLOWED_NODE_BUILTINS` does not change and `79a91790:test/release.compile.test.ts:659` and `:1143` stay green. `hook pre-commit` is no longer dispatched inside `dispatchGate()`. `src/main.ts` stays at its path.
- [ ] **Same command line.** The router accepts every command and flag that `src/cli.ts` accepts on the base commit, among them `comments record`, `wiki check`, `gate coverage`, `--mutation-engine` and `--mutation-shard`. The text of `USAGE` is **byte-identical** to the base commit's, and every exit code of `run()`, `stdout`, `stderr` and assertion in `test/cli.test.ts` stays. Listing `hook pre-commit`, `gate coverage` and the flags of `init` in `USAGE` changes behavior and belongs to a ticket of its own.
- [ ] **Workflow.** `src/workflow/` imports nothing from `src/gates/` or `src/admission/`. The Git calls of `tickets`, `pr` and `doctor` go through the Git client of ticket 126; after them no file outside it calls Git itself.
- [ ] **`init`.** The loop at `6624b93c:src/commands/init.ts:96` is rewritten so that no mutant of it runs forever: today `index--` does, and G6 accepts that only in a file that stays. The file also carries 8 reviewed dispositions and follows [architecture-restructuring.md](../architecture-restructuring.md) §5.2, step 2: it moves with every mutant killed and leaves a thin re-export, or it stays where it is.
- [ ] **Mutants that no test notices.** On `6624b93c` 84 survive: 42 in `src/pr.ts`, 35 in `src/doctor.ts` and 7 in `src/cli.ts`. [architecture-restructuring.md](../architecture-restructuring.md) §5.4, rule 4, says how each of them is solved. The count that it asks for is this ticket's first step, because nobody has checked yet which of them a test can notice. The PR's description names the lines. `src/cli.ts` cannot stay in place, because the router replaces it.
- [ ] **The whole layout.** With this ticket `src/` satisfies every invariant planned for `SUP-013-module-boundaries` ([architecture-restructuring.md](../architecture-restructuring.md) §3): imports point only downward from L0 to L6; `affected` and `skills`, `gates` and `release`, `admission` and `workflow` do not import each other; there is no cycle between files or components; neither `admission` nor `release` imports from `gates`, and no gate from `src/templates/`. A file that §5.2 (b) keeps in place counts as the component it belongs to. The rule and its fixtures land in `spec/superman-v0-module-boundaries`, so this ticket adds no test for them; the PR's description shows how the author checked it.
- [ ] **Tests that name moved files.** `6624b93c:test/release.compile.test.ts:126` and `:661` expect `src/cli.ts` in the import graph of `src/main.ts`; they expect `src/cli/index.ts` instead. `6624b93c:test/init.complete.test.ts:226` reads `src/commands/init.ts`; it reads the new path.
- [ ] **The rules for all eight tickets** in [architecture-restructuring.md](../architecture-restructuring.md) §5.4 hold.

Start with the count of the surviving mutants, then move the small workflow files, then `init` and `doctor`, and finish with `src/cli/`.
