# 129: Group the comment gate and move `skills`

**Milestone:** M7e (architecture restructuring)

**What to build:** One of the eight tickets that ticket 71 was split into ([architecture-restructuring.md](../architecture-restructuring.md) §5.4 and §9.2; [architecture-order-decisions.md](../architecture-order-decisions.md) AO8, proposed in `spec/superman-v0-g6-moved-code`). It changes no observable behavior:

- `src/gates/comment{Gate,Languages,Sources,TsScanner}.ts` go to `src/gates/comments/{gate,languages,sources,tsScanner}.ts`, and the command `src/comments.ts` to `src/gates/comments/record.ts`;
- `src/gates/commentSource{Python,Elixir,Haskell,Rust,Csharp}.ts` go to `src/gates/comments/external/{python,elixir,haskell,rust,csharp}.ts`;
- `src/{skills,harness,codegraph,codegraphProbe}.ts` go to `src/skills/` under the same names, and `src/skills-policy.ts` to `src/skills/policy.ts`.

Citations name their commit, `main` at `79a91790` or `12577390`. Later merges shift the lines.

**Blocked by:** 128

**Status:** blocked

**Kind:** refactor

**Order:** it may run beside tickets 130, 131 and 132. Ticket 84 changes `src/harness.ts` and `src/skills.ts` too; it runs before or after this ticket, not at the same time.

**Protected-path follow-up:** None.

**Time of the G6 run:** 4,901 mutants in the moved files on `6624b93c`, calculated at 10 to 21 minutes in CI and up to 31 in the local full gate. The trial found no mutant in these files that a test misses.

- [ ] **Release root.** `resolveReleaseRoot` (`12577390:src/harness.ts:315`) goes one folder up from its own file. From `src/skills/` it still returns the root of the checkout. Without that change it silently returns `src/`, where a folder `skills/` then exists as well. `12577390:test/harness.test.ts:434` (alongside `:443` and `:450`) builds the path of the old file as its input; the test uses the new path and expects the same result.
- [ ] **C# comment source.** `src/gates/csharp-comment-source/{CommentSource.csproj,Program.cs}` stay in place. Only `CSHARP_COMMENT_SOURCE_PROJECT` (`79a91790:src/gates/commentSourceCsharp.ts:4`) changes, so `csharpCommentSourceProject()` returns the same path and `79a91790:test/commentSources.csharp.process.test.ts:95-99` passes unchanged.
- [ ] **No new wiring.** `resolveLanguageSource` (`79a91790:src/gates/commentGate.ts:317-369`), the comment part of the configuration (`79a91790:src/config.ts:110-119`) and its schema (`79a91790:schema/config.v1.json:457-540`) keep their behavior, and no `registry.ts` without a caller is added. Connecting the external sources to the live gate changes behavior and belongs to a ticket of its own.
- [ ] **Git call.** `src/skills/skills.ts` uses the Git client of ticket 126.
- [ ] **Edges.** `src/skills/` imports nothing from `src/affected/`, `src/gates/` or `src/templates/`.
- [ ] **Test that names a moved file.** `12577390:test/codegraph.smoke.test.ts:507` loads `src/codegraphProbe.ts` by its path; it loads the new one.
- [ ] **The rules for all eight tickets** in [architecture-restructuring.md](../architecture-restructuring.md) §5.4 hold.

Start with `src/skills/`, then group the comment gate.
