# 01: Deno skeleton under pre-wired raw gates on three OSes

**Milestone:** M2

**What to build:** `superman --version` prints the reviewed version: the first product source, built test-first. Tests import the CLI's portable TypeScript in-process under Vitest, so plain V8 coverage and plain Stryker measure it with no bridge, and one process test runs the command under real Deno 2.9.8 (spec §16's product-code seam, André 2026-11-28). The PR records the first product measurements.

**Blocked by:** Gate 1 bootstrap, spec/superman-v0-flows

**Status:** blocked

**Kind:** behavior

**Protected-path follow-up:** `spec/superman-v0-baselines` records the approved first product measurements before ticket 02 or another source ticket proceeds.

`Gate 1 bootstrap` is spec §17's frozen list, and [gate1-checklist.md](../gate1-checklist.md) holds its status. Whether `spec/superman-v0-flows` still precedes this ticket is open for André there. Configuration, pin, rule and evaluator changes belong to spec PRs (G4).

- [ ] Red first: an in-process Vitest test imports the CLI's portable TypeScript and expects `--version` to print the reviewed version. It fails for the missing behavior, and G9 replays it red on the approved base and green on the candidate.
- [ ] One process test checks that `superman --version` exits 0 under real Deno 2.9.8. A missing or wrong runtime there is a tool error, never feature-red.
- [ ] Every required leg keeps §5.4's four independent 90% overall coverage floors with the new `src/` measured by plain V8 coverage, and plain Stryker measures it under G6's product-only scope.
- [ ] The PR adds no runtime dependency, installer or download, and changes no protected path (G4).
- [ ] G2's `deno check` over `src/` passes under the pinned Deno 2.9.8, alongside tsrs (André, 2026-11-28).
- [ ] The three required legs pass every applicable gate on the PR's head.
- [ ] The PR body records the first product measurements for André's review and for `spec/superman-v0-baselines`: full-corpus duplication, raw mutation outcomes and the tsrs result per platform.

**Mutation note (unverified).** G6 runs Stryker over `src/` in place, and the instrumented source reads `process.env.__STRYKER_ACTIVE_MUTANT__`. The Deno process test runs that instrumented source, so either its `deno run` grants `--allow-env=__STRYKER_ACTIVE_MUTANT__` or Stryker's run leaves it out. Settle which with a red run before relying on the mutation result.

Start with the red in-process `--version` test.
