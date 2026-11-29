# 01: Deno skeleton under pre-wired raw gates on three OSes

**Milestone:** M2

**What to build:** `superman --version` prints the reviewed version: the first product source, built test-first. Tests import the CLI's portable TypeScript in-process under Vitest, so plain V8 coverage and plain Stryker measure it with no bridge, and one process test runs the command under real Deno 2.9.8 (spec §16's product-code seam, André 2026-11-28). The PR records the first product measurements.

**Blocked by:** Gate 1 bootstrap, spec/superman-v0--flows

**Status:** ready-for-agent

**Kind:** behavior

**Protected-path follow-up:** `spec/superman-v0-baselines` records the approved first product measurements before ticket 02 or another source ticket proceeds.

`Gate 1 bootstrap` is spec §17's frozen list, and [gate1-checklist.md](../gate1-checklist.md) holds its status and row A3's. `spec/superman-v0--flows` precedes this ticket (André, 2026-11-28: "Before ticket 01, as decided"). Configuration, pin, rule and evaluator changes belong to spec PRs (G4).

- [ ] Red first: an in-process Vitest test imports the CLI's portable TypeScript and expects `--version` to print the reviewed version. It fails for the missing behavior, and G9 replays it red on the approved base and green on the candidate.
- [ ] One process test checks that `superman --version` exits 0 under real Deno 2.9.8. A missing or wrong runtime there is a tool error, never feature-red.
- [ ] Every required leg keeps §5.4's four independent 90% overall coverage floors with the new `src/` measured by plain V8 coverage, and plain Stryker measures it under G6's product-only scope.
- [ ] The PR adds no runtime dependency, installer or download, and changes no protected path (G4).
- [ ] G2's `deno check` over `src/` passes under the pinned Deno 2.9.8, alongside tsrs (André, 2026-11-28).
- [ ] The three required legs pass every applicable gate on the PR's head.
- [ ] The PR body records the first product measurements for André's review and for `spec/superman-v0-baselines`: full-corpus duplication, raw mutation outcomes and the tsrs result per platform.

## Layout the gates accept

A throwaway dry run on 2026-11-28 passed every applicable gate with this layout: raw gates exit 0 as `ticket/superman-v0-01` against the Gate 1 head, and product coverage was 100% on all four metrics. The primary source is the local branch `prototype/ticket-01-dry-run` (`1f4422a`). Start from it, and keep its reasons in mind when you change it.

- `src/cli.ts` holds the logic as portable TypeScript: `run(args)` returns `{ code, stdout, stderr }`. The in-process test imports it by name.
- `src/main.ts` is the Deno entry point:
  - It reads its host through `(globalThis as unknown as { Deno: Host }).Deno`, with a local `Host` type, because tsrs carries Node types only. `deno check` checks the same file.
  - It runs straight-line code: call `run`, write both streams, exit.
  - It exports nothing; Knip reports any export that no module imports.
- The entry point's in-process test works in this order:
  1. Install a recording `globalThis.Deno` inside the test body.
  2. `await import("../src/main.ts")`.
  3. Assert that the import resolved.

  The static alternatives fail. Biome's import sorting moves a static import ahead of the setup. TypeScript reports no TS2307 for a side-effect import, so G9 could not confirm the base's red.
- Test helpers live inside the `*.test.ts` files. `coverage.json`'s reviewed exclusions model test files, not other modules under `test/`, so a helper module fails coverage as unmodeled source.
- The process test finds its Deno in `SUPERMAN_DENO_BIN`, falling back to `deno` on PATH. G9 replays tests with only PATH from the caller, and CI puts the verified 2.9.8 there.
  1. Check that `deno --version` reports 2.9.8; throw a tool error otherwise.
  2. Run `deno run --no-prompt --no-config --no-lock --no-npm --no-remote src/main.ts --version`.
  3. Assert the exit code and the version line.
- Local gate runs need three things set:
  - the pinned pnpm 12.16.1 first on PATH;
  - `SUPERMAN_DENO_BIN`, for G2's `deno check`;
  - `ARCHGATE_BIN`.

G6's first measurement of that layout ran 20 mutants over the two files: 19 Killed and 1 Survived, with no Deno environment grant. Its raw outcomes go in the PR body for `spec/superman-v0-baselines`.

Start with the red in-process `--version` test.
