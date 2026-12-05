---
Status: accepted
---

# One G6 contract, served by per-language mutation engines

G6 was written around Stryker, the only mutation engine superman's own TypeScript needs, while adopting repositories such as legiox-workspace also hold Elixir and Rust. On 2026-12-01 André enabled muex for Elixir and cargo-mutants for Rust in v0 (extended through 2026-12-04 for pull-request mutant budgets; [decisions E1–E20](../../.scratch/superman-v0/mutation-engines-decisions.md), on [primary-source research](../../.scratch/superman-v0/mutation-engines-research.md) at muex 0.13.1 and cargo-mutants 27.1.0). Each engine serves the same G6 contract: an adapter maps the engine's outcomes onto G6's classes, and an engine brings no policy of its own. Spec §5.4's *Mutation engines* subsection holds the mechanics; this record holds why.

## Considered Options

| Choice | Reason |
|---|---|
| Engines declared per language scope in protected config; a detected language with neither an engine nor a declared `n/a` fails G6 | Selected. Detecting engines from `mix.exs` or `Cargo.toml` would let a manifest added or removed in a ticket PR switch a gate on or off without Gate 1 |
| Exact engine pins whose mismatch fails G6 | Selected. An engine is a gate tool, whose pin is protected policy (ADR 0004); the provider CLIs' warning-only rule fits tools that only select targets |
| One ratchet profile per engine, never combined | Selected over one repository score: the engines generate and count mutants differently, and a gain in one language would hide a loss in another |
| Compiler-rejected mutants leave the denominator, are listed and are never Killed | Selected over counting them as undetected or invalidating the run. cargo-mutants generates mutants from syntax and return types, so the compiler routinely rejects some, and a mutant that does not compile cannot be killed: counting it would make the pull-request lane unpassable, and invalidating would block Rust and Elixir outright. §5.4 keeps invalidating a Stryker CompileError, which there means broken instrumentation |
| An engine's own equivalence judgment is a hint, not a disposition | Selected over trusting muex's `equivalent`. A wrong AST rule would hide a real survivor, and ADR 0017 already declined removing equivalents from the denominator |
| Each engine's own changed-line selection, fed by superman, with whole-file selection only where §5.4's lane selects whole files | Selected over mutating every touched file whole, which would make a PR that touches a legacy file kill that file's old survivors, and over superman filtering exact lines, which muex's missing listing mode rules out |
| Linux-arm64 for every muex and cargo-mutants measurement | André's choice over the recommended Linux-x64: lx and the hosts it runs on are arm64, so its mutation evidence comes from the platform its code ships on. This departs, for these two engines only, from the Linux-x64 broad mutation that ADR 0015 and ADR 0017 set; Stryker keeps it. Each engine's pull-request lane and broad audit share one platform with its baseline, and the other legs delegate |
| Real-tool process tests in superman's own CI | André's choice over fake executables alone, so recorded fixtures cannot drift from the pinned tools unnoticed |
| Per-engine pull-request mutant budgets (`normalLane`) and one `g6-slow (<tool>)` job per non-Stryker engine on Linux-arm64 (E15–E20) | Selected over sharing Stryker's 40-mutant budget or one 60-minute slow job: each engine calibrates `normalLane` at its activating Gate 1 from its own first full measurement, counts mutants before measuring, routes only over-budget measured runs to its own slow job, and keeps only-equivalents selections out of slow jobs (blocking until dispositioned in PR and critical scope, and counting as undetected in non-PR lanes) |

## Consequences

- No inline waiver reaches G6 through an engine: G6 refuses cargo-mutants' `mutants::skip`, runs cargo-mutants with `--no-config`, owns every selection flag, passes declared options only through each adapter's allowlist and turns muex's silent population reductions off. Each engine's remaining built-in exclusions are declared omissions in the receipt.
- superman's CI gains pinned Rust and Elixir/OTP toolchains on the Linux-arm64 leg. cargo-mutants publishes neither arm64 binaries nor checksums, so it is built from crates.io at its pin, and neither engine's upstream CI covers Linux-arm64: the first runs there are evidence to collect, not assumed.
- Neither engine documents a stable report format, which is why a pin bump re-records the engine's fixtures and passes its real-tool test before it lands (spec §5.4 *Mutation engines*, row 2).
