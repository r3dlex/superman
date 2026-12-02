# Mutation-engine decisions — to-spec input

**Date:** 2026-12-01. **Source:** André's request "I would like for cargo-mutants and muex to be enabled as mutation testing engines for rust and elixir, respectively", then `grill-with-docs` (`grilling` + `domain-modeling`) rounds answered in popups. Facts come from [mutation-engines-research.md](mutation-engines-research.md).
**Status:** decisions, not implementation. `spec.md` and the tickets carry them; this record keeps the questions and the answers as André chose them.

## Round 1

| # | Question | André's answer | Effect |
|---|---|---|---|
| E1 | When do cargo-mutants (Rust) and muex (Elixir) land as G6 engines? | "Both in v0 (Recommended)" | Both precede the first usable release (M11). muex's earlier v0 placement (§15 Q8, 2026-10-29) stands; cargo-mutants joins it so lx's Rust crate gets G6 at adoption |
| E2 | How does an adopting repo select its engines? | "Explicit; undeclared fails (Recommended)" | `gates.mutation` declares one engine per language scope in protected config. A language the providers detect with neither a declared engine nor a declared `n/a` with a reason fails G6 (§5.4: an undeclared scope is not an empty one). No engine is switched on or off by a manifest appearing in a ticket PR |
| E3 | How strictly are engine versions pinned? | "Exact pin; mismatch fails (Recommended)" | `superman.lock.json` `tools` records each declared engine's exact version. G6 refuses another installed version and `doctor` reports it, as for every gate-tool pin (ADR 0004). The provider CLIs keep their warning-only rule |
| E4 | Does each engine keep its own mutation baseline? | "One profile per engine (Recommended)" | Each engine's declared scope is its own scope-bound profile in `superman.ratchet.json`, initialized by its first accepted full measurement. Scores are never combined; ticket 37's "same ratchet" means the same rules, not the same number |

**Glossary.** `domain-modeling` added **Mutation engine** (GLOSSARY.md) once E2 and E4 settled that an engine is declared per language scope and owns its own ratchet, and **Compiler-rejected mutant** once E5 needed one word where cargo-mutants says "unviable" and muex "invalid" (Stryker's CompileError stays a different, invalidating outcome). **Ratchet** now says that mutation regressions are judged within one engine.

## Round 2 (after the research note)

| # | Question | André's answer | Effect |
|---|---|---|---|
| E5 | How does G6 count mutants the compiler rejects (cargo-mutants `Unviable`; muex `invalid` caused by the mutant's own compile error)? | "Exclude, list, never kill (Recommended)" | Such a mutant is not a runnable program: it leaves the score's denominator, is listed with raw counts in the receipt, never counts as Killed and does not invalidate the run. A selection made only of them is an empty selection. muex's other `invalid` causes (no tests selected, a worker crash, an unwritable source) still invalidate. §5.4's CompileError rule stays for Stryker, where a compile error means broken instrumentation |
| E6 | How does G6 treat muex's own `equivalent` judgments (AST identity rules, Trivial Compiler Equivalence)? | "Undetected until reviewed (Recommended)" | They stay in the denominator as not killed, with the raw status kept; on a changed line one blocks like a survivor until a reviewed Gate 1 disposition resolves it. The engine's judgment is a hint for the reviewer (ADR 0017 declined removing equivalents from the denominator) |
| E7 | How does each engine mutate only what a PR changed? | "Engine selection, fed by superman (Recommended)" | superman writes the diff of the selected existing files for cargo-mutants' `--in-diff`, and runs muex with `--since <base>` and `--files` limited to the selected existing files, so new files stay out. cargo-mutants' superset (whole function bodies, lines beside a deletion) is accepted as conservative; muex's single-reported-line attribution is accepted once recorded fixtures prove it; the receipt names each rule and the broad audit covers the rest |
| E8 | Which CI legs run muex and cargo-mutants in an adopting repo? | "linux-arm64; others delegated" (André's own answer; the recommendation was Linux-x64) | Both engines run on the Linux-arm64 leg; Linux-x64 and macOS-arm64 declare a delegated `n/a` per leg, and the receipt names the leg that ran G6, as G11 does. cargo-mutants publishes no arm64 binary, so it is built job-locally with `cargo install --locked` from crates.io; neither engine's upstream CI covers Linux-arm64, so the first adopting run there is VERIFY evidence |

## Round 3 (shared understanding, ADR, test seams)

| # | Question | André's answer | Effect |
|---|---|---|---|
| E9 | Do the engines' weekly and release broad audits also run on Linux-arm64? | "Linux-arm64 too (Recommended)" | Every muex and cargo-mutants measurement, pull-request lane and broad audit alike, runs on Linux-arm64, so an engine's baseline and its PR results share one platform. §5.4's Linux-x64 broad measurement stays for Stryker |
| E10 | Is the summary of E1–E9 and the rules that follow from them the shared understanding? | "Yes, write the spec (Recommended)" | Size: **larger** (spec sections change), so `to-spec` amends `spec.md` in place and `to-tickets` writes the tickets, in one spec PR. The derived rules he confirmed: G6 refuses in-scope `mutants::skip` text, comments and strings included; cargo-mutants always runs with `--no-config`; muex always runs with `--no-filter --no-optimize --keep-metadata-mutations --fail-at 0`; `--iterate`, `--baseline=skip`, `--check`, `--deadline-minutes`, `--max-mutations` and `--coverage-guided` are refused; exit codes are never trusted alone; a green unmutated control precedes every run; muex `no_coverage` and cargo-mutants `Failure` invalidate; each engine's built-in skips are declared omissions; dispositions bind source bytes, span and mutator |
| E11 | Do the decisions also become a why-ADR? | "Add ADR 0020 (Recommended)" | `docs/adr/0020-per-language-mutation-engines.md`, accepted. G6 enforces it in the CLI, so no Archgate companion |
| E12 | Do the test seams match: the product-code seam with fake `cargo` and `mix` replaying recorded reports, and real-tool runs only at lx adoption? | "Add real-tool process tests" (the recommendation was fakes only) | Besides the fake-executable fixtures, one process test per engine runs the pinned real engine on the Linux-arm64 leg against a tiny crate or mix project the test writes from TypeScript strings. superman's own CI gains pinned Rust and Elixir/OTP toolchains there, as `tool-assets.json` entries André accepts |

## `to-tickets` breakdown

| # | Question | André's answer | Effect |
|---|---|---|---|
| E13 | Approve the breakdown: 34 (seam, declarations, pins; blocked by 13), 35 (muex; 34, 16), 36 (cargo-mutants; 34, 17), the follow-up `spec/superman-v0-engine-ci` (toolchains and the real-tool tests, after 35 and 36), and ticket 11 blocked by 35, 36 and that follow-up? | "Approve as proposed (Recommended)" | Milestone M7d. The real-tool tests live in the follow-up because they need workflow and `tool-assets.json` changes, which only a spec-kind PR may make; 35 and 36 run in parallel once 34, 16 and 17 have merged |

**Renumbered (2026-12-01).** PR #10's lane adds ticket 34 (`34-harden-pr-open-and-doctor.md`), so the breakdown E13 approved lands as tickets 35 (seam), 36 (muex) and 37 (cargo-mutants), with the same edges: 35 blocked by 13, 36 by 35 and 16, 37 by 35 and 17, and ticket 11 by 36, 37 and the follow-up.

## After the two-axis review

`code-review` (Standards and Spec, against `314c343`, three rounds) found no decision missing or misread. Its text findings were applied without new decisions, including two hardenings that follow from E8 and E10: declared options pass only through each adapter's reviewed allowlist, with superman's own flags last and no `--` or positional argument, so no alias, inverse flag or separator can undo a required one; and an engine delegated on a leg reports an `n/a` declared for G6, that engine, the stage and the leg with a reason, so G6 holds one sub-result per engine on each leg under §5.4's existing status declarations. One finding needed André:

| # | Question | André's answer | Effect |
|---|---|---|---|
| E14 | Why Linux-arm64 for the engines, given that ADR 0015 and ADR 0017 put broad mutation on Linux-x64? | "arm64 is the target" | lx and the hosts it runs on are arm64, so its mutation evidence comes from the platform its code ships on. ADR 0020 records the reason and names the departure, which covers muex and cargo-mutants only; Stryker keeps Linux-x64 |
