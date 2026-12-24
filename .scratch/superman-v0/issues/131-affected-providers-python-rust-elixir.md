# 131: Group the affected providers for Python, Rust and Elixir

**Milestone:** M7e (architecture restructuring)

**What to build:** One of the eight tickets that ticket 71 was split into ([architecture-restructuring.md](../architecture-restructuring.md) §5.4 and §9.2; [architecture-order-decisions.md](../architecture-order-decisions.md) AO8, proposed in `spec/superman-v0-g6-moved-code`). It moves 7 files into folders by ecosystem and changes no observable behavior. The folders are under `src/affected/providers/`:

| From `src/affected/` | To |
|---|---|
| `python.ts`, `pythonConfig.ts`, `pythonParser.ts` | `python/{index,config,parser}.ts` |
| `rust.ts`, `rustFeatures.ts` | `rust/{index,features}.ts` |
| `elixir.ts`, `elixirMix.ts` | `elixir/{index,mix}.ts` |

Citations name their commit, `main` at `12577390`. Later merges shift the lines.

**Blocked by:** 128

**Status:** blocked

**Kind:** refactor

**Order:** it may run beside tickets 129, 130 and 132. With ticket 130 it shares only the import lines in `src/affected/providers.ts`.

**Protected-path follow-up:** None of its own. The scope of `WRK-007`, `src/affected/**`, stays valid; `spec/superman-v0-wrk-rescope-final` corrects the paths in its text ([architecture-restructuring.md](../architecture-restructuring.md) §5.1).

**Time of the G6 run:** 6,370 mutants in the moved files on `6624b93c`, calculated at 16 to 33 minutes in CI and up to 43 in the local full gate.

- [ ] The files stand at the paths above; `src/affected/rust.ts` may be the exception, as the next point says.
- [ ] **Seven slow mutants in `src/affected/rust.ts`.** Two walks remember where they have been, so that long inputs take linear time: the search for a closing bracket (`12577390:src/affected/rust.ts:1314-1334`, five mutants) and `scanDocUseFrom` (`12577390:src/affected/rust.ts:1375-1376`, two). Each of the seven removes that memory. The walk still ends with the same result, only much later, so G6 sees a timeout, which passes in a file that stays and blocks in one that moves. One of two ways, and the PR's description says which (a time limit in a test is not a third: it fails on a slow machine):
  - the two walks are rewritten so that no mutant can take the memory away without changing the result, every mutant is killed, and the existing tests for linear time pass unchanged; or
  - `src/affected/rust.ts` stays where it is (§5.2, step 2 (b)), and the other six files move.
- [ ] **The rules for all eight tickets** in [architecture-restructuring.md](../architecture-restructuring.md) §5.4 hold.

Move Python and Elixir first, then decide about `src/affected/rust.ts`.
