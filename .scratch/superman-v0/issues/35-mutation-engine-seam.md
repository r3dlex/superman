# 35: Mutation-engine seam, declarations and pins

**Milestone:** M7d **(2026-12-01)**

**What to build:** G6 measures every language scope through one mutation-engine seam, with Stryker as its first engine and its behavior unchanged (spec §5.4 *Mutation engines*: rows 1, 3 and 9 and the engine-neutral half of rows 2, 4, 5, 6, 7, 8 and 11; ADR 0020). An adopting repository declares in protected `gates.mutation.engines` one engine per language scope, or the language `n/a` with a reason; a language a provider detects with neither fails G6. Each engine's pin decides its installed version, and each engine keeps its own ratchet profile. Each adapter supplies a reviewed outcome table, its required flags and an allowlist for declared options, and the seam enforces all three. Reviewed dispositions bind row 8's identity, and on each leg G6 holds one sub-result per engine, delegated only through a declaration with a reason. Every engine except Stryker declares its own mutant budget and normal-lane timing, and only an over-budget one that starts a measured run goes to its own `g6-slow (<tool>)` job. Tickets 36 and 37 add muex and cargo-mutants behind this seam.

**Blocked by:** 13

**Status:** blocked

**Kind:** behavior

**Protected-path follow-up:** None.

- [ ] Stryker runs through the engine seam and the existing Stryker G6 fixtures pass unchanged; every mutation result in the receipt names its engine and version (written test-first, at the seam that observes the receipt).
- [ ] A polyglot fixture whose provider detects Elixir with no declared engine fails G6 and names the language. Declaring an engine, or `{ "status": "n/a", "reason": <non-empty text> }`, satisfies the declaration; `n/a` with an empty reason fails.
- [ ] An engine whose installed version differs from its pin (`superman.lock.json` `tools`, or Stryker's protected `package.json` fields) fails G6 and appears in `doctor`. A declared engine missing from `PATH` is a tool error, never `n/a`.
- [ ] Two engines initialize and tighten separate profiles: a fixture in which one engine's score rises while another's falls fails G6 on the falling profile. No combined score is stored or compared.
- [ ] A fake engine that reports an outcome its table does not name invalidates the measurement. Compiler-rejected mutants leave the denominator, appear in the receipt's raw counts and never count as Killed; a selection made only of them is an empty selection.
- [ ] Declared `options` reach the engine only when every flag is on the adapter's allowlist, each with its value. A `--` separator, a positional argument or any other flag, in any spelling, fails G6 before the engine starts, and superman's own flags come last in the argv, so no declared option can undo them.
- [ ] A new file in a change never enters an engine's line selection. Where the lane does not measure new source, the receipt lists the file as not measured there, and every mutation result names its engine's selection rule.
- [ ] A reviewed disposition records the engine and version, the file's bytes, the line and span, and the adapter's mutation fields. Changing the file or the engine version reopens it, and mutants that share one identity share the disposition.
- [ ] A fake engine runs on the Linux-arm64 leg. On the Linux-x64 and macOS-arm64 legs its G6 sub-result is `n/a` only under a declaration for G6, that engine, the stage and the leg with a non-empty reason, and an undeclared one fails. G6 passes on a leg only when every engine's sub-result passes or is so declared, a leg on which every engine is delegated needs its own gate-level declaration, and the receipt names per engine the leg that ran it. A full local pre-PR runs every declared engine on the local host, and a missing engine blocks it.
- [ ] An engine entry other than Stryker's whose `normalLane` lacks a positive integer `budget`, `p95TargetSeconds` or `hardSeconds` fails the pull-request lane's G6. So does a leg where the sum of its engines' declared `hardSeconds`, plus 60 seconds where Stryker runs there, exceeds the 30-minute job cap (row 11). In a two-engine pull-request fixture, a fake engine whose pre-run count exceeds its budget fails only its own sub-result as `slow-lane-required`, and the other engine's sub-result stays `pass`. In the `ci` stage the leg's G6 is then `deferred`, never `pass`, and that engine's own slow job, `g6-slow (<tool>)`, measures the same selection; when the other engine's sub-result fails for any other reason, the leg's G6 fails; in a local stage the sub-result stays a failure. A count equal to the budget stays in the fast lane, and a fake engine that reaches its `hardSeconds` fails G6 with a deadline reason.
- [ ] `superman init --repo-kind polyglot` renders, byte-stably, the engines' delegation declarations and, for each declared engine other than Stryker, one `g6-slow (<tool>)` job on that engine's leg with its required-check identity in `forge.requiredChecks`; rerunning it shows no diff.

Start with the receipt's engine identity on the existing Stryker path, then the undeclared-language fixture.
