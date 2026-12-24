# 130: Group the affected providers for TypeScript, monorepos, Haskell and C#

**Milestone:** M7e (architecture restructuring)

**What to build:** One of the eight tickets that ticket 71 was split into ([architecture-restructuring.md](../architecture-restructuring.md) §5.4 and §9.2; [architecture-order-decisions.md](../architecture-order-decisions.md) AO8, proposed in `spec/superman-v0-g6-moved-code`). It moves 15 files into folders by ecosystem and changes no observable behavior. The folders are under `src/affected/providers/`:

| From `src/affected/` | To |
|---|---|
| `ts.ts`, `tsParser.ts`, `tsProjects.ts`, `tsResolve.ts`, `tsRules.ts` | `ts/{index,parser,projects,resolve,rules}.ts` |
| `monorepoShared.ts`, `moonProvider.ts`, `nxProvider.ts`, `turboProvider.ts` | `monorepo/{shared,moon,nx,turbo}.ts` |
| `haskell.ts`, `haskellParsers.ts` | `haskell/{index,parsers}.ts` |
| `csharp.ts`, `csharpMsbuild.ts`, `csharpSolution.ts`, `csharpWorkingTree.ts` | `csharp/{index,msbuild,solution,workingTree}.ts` |

**Blocked by:** 128

**Status:** blocked

**Kind:** refactor

The citation names its commit, `main` at `12577390`. Later merges shift the lines.

**Order:** it may run beside tickets 129, 131 and 132. With ticket 131 it shares only the import lines in `src/affected/providers.ts`.

**Protected-path follow-up:** None of its own. The scope of `WRK-007`, `src/affected/**`, stays valid; `spec/superman-v0-wrk-rescope-final` corrects the paths in its text ([architecture-restructuring.md](../architecture-restructuring.md) §5.1).

**Time of the G6 run:** 6,502 mutants in the moved files on `6624b93c`, calculated at 12 to 26 minutes in CI and up to 36 in the local full gate. The trial found no mutant in these files that a test misses.

- [ ] The 15 files stand at the paths above. `src/affected/providers.ts` stays in place and still chooses the providers.
- [ ] The other files directly under `src/affected/` stay in place, and `src/affected/` imports nothing from `src/gates/` or `src/skills/`.
- [ ] **Test that names moved files.** `12577390:test/affected.tsProvider.test.ts:569-573` lists the five TypeScript files; it lists the new paths.
- [ ] **The rules for all eight tickets** in [architecture-restructuring.md](../architecture-restructuring.md) §5.4 hold.

Move one ecosystem per commit.
