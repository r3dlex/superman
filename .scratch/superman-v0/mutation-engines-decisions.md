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

## Reconciling with the changed-line pull-request lane

**Matt skills run:** `grill-with-docs` (E15–E16), `to-spec` (amending `spec.md` §5.3, §5.4, Testing Decisions and the amendment/VERIFY notes in place) and `to-tickets` (updating tickets 35–37).

PR #10's lane counts a pull-request selection's mutants before measuring. Over the declared mutant budget (40), normal-lane G6 fails as `slow-lane-required`, and the required `g6-slow` job measures the same selection (its decisions 46 and 52). Its normal-lane and slow-lane timing applies to the Stryker part only. The two PRs merge without a textual conflict, but muex and cargo-mutants have to follow that rule.

| # | Question | André's answer | Effect |
|---|---|---|---|
| E15 | How does G6 count muex's mutants before measuring, given that muex 0.13.1 has no listing mode? | "Counting start (Recommended)" | superman starts muex with the measured run's arguments plus `--verbose` and stops it once muex has printed its counts. muex prints them after generating its mutations and before any sandbox, baseline or mutant: `Found M equivalent mutant(s)`, then `Testing N mutation(s)`, which it omits when N is 0 (`lib/muex.ex:219, 275`; sandboxes start at `worker_pool.ex:262`). Only a no-files early exit skips `Muex.Equivalence` (`lib/muex.ex:86-88`, printing no `Found` line and writing no report); when `--since` drops every file or line (`lib/muex.ex:117-138, 165-170`, e.g. pure deletions) or kept files yield zero mutations (`lib/muex.ex:142-146`, specifically `{[], []}` at `:145`, e.g. comment/`@doc`/`--preset phoenix` edits or new files), `Muex.Equivalence` still prints `Found 0 equivalent mutant(s)` (`:219`) before `{[], []}` skips testing and writes no report. In all of these zero-mutation paths, muex's recorded empty-selection message (`lib/mix/tasks/muex.ex:76-77`) confirms `N = 0, M = 0` only when no `Found M` with `M > 0` and no `Testing N` line were printed (since `lib/muex.ex:144, 321-326` prints the same message for `N = 0, M > 0`). For a run whose N is above 0, N + M is compared with the budget, and the measured run must report exactly N + M results; a run whose N is 0 contributes no budget count (E20). That is the completeness check cargo-mutants gets from `--list --json`. Recorded fixtures pin the lines for each muex version |
| E16 | How do muex and cargo-mutants get their mutant budget and normal-lane timing? | "Per engine (Recommended)" | Each muex or cargo-mutants entry declares its own mutant budget, p95 target and hard deadline (§5.3 `normalLane`), within the normal leg's 30-minute job cap. Only an over-budget engine's sub-result fails normal-lane G6. E17 and E19 decided again two parts of the option text: who calibrates, and where the Linux-arm64 `g6-slow` job lives |

## After the reconciliation review

**Matt skills run:** `code-review` (Standards and Spec, against `0f4663b`, kept on `archive/superman-v0-mutation-engines`), `grill-with-docs` (E17–E19 and `domain-modeling` for **Mutant budget**), and review-fix amendments in `spec.md` and tickets 35–37 (`to-spec` and `to-tickets` were not re-run as standalone passes because no section, ticket id or blocker changed). `code-review` found two parts of E16's option text that could not stand. It also found that the slow lane's 50-minute limit for the engines was a new decision, not a derived one. André decided:

| # | Question | André's answer | Effect |
|---|---|---|---|
| E17 | Who sets muex's and cargo-mutants' values, given that tickets 36/37 are accepted on fixtures and never run an adopting repository's code? | "At the activating Gate 1 (Recommended)" | The Gate 1 that adds the engine to a repository sets its `normalLane` from that repository's own Linux-arm64 run, using the run time and mutant count every receipt already records (§5.5). lx's values arrive with its adoption spec PR. No new receipt field |
| E18 | How are the engines' slow runs bounded, given that two 50-minute parts cannot share one 60-minute job? | "One slow job per engine (Recommended)" | Each over-budget muex or cargo-mutants selection gets its own Linux-arm64 `g6-slow` job, with the same 50-minute part and 60-minute cap as Stryker's |
| E19 | Which ticket renders those jobs in an adopting repository, given that `spec/superman-v0-engine-ci` covers only superman's own CI? | "Ticket 35 (Recommended)" | `superman init --repo-kind polyglot` renders them next to the engines' delegation declarations (ticket 35). Ticket 37's `cargo install` step goes into every job that runs cargo-mutants. Ticket 24 is unchanged. The popup also said superman's own CI "never runs either engine". Row 10's process tests do run them; what superman's CI never does is send an engine run to a slow lane, and the answer rests on that |

The review's other findings, and those of its re-check, were applied without a new decision:
- Every engine except Stryker declares `normalLane`. Stryker keeps PR #10's budget and timing (`quality.mutation.budget` in superman's bootstrap).
- Each count uses the measured run's own arguments. A count of zero (`N = 0, M = 0`) is an empty selection with no measured run (muex writes no report then, `lib/muex.ex:86-88, 145`).
- A local stage has no `g6-slow`, so `slow-lane-required` stays a failure there (decision 52).
- On each leg, the declared `hardSeconds`, plus 60 seconds where Stryker runs there, must fit inside the normal leg's 30-minute job cap.
- E17's run is the engine's first full measurement in the repository, which is the run that initializes its profile (row 3).
- Each engine's `g6-slow` job has its own required-check identity in `forge.requiredChecks`, as PR #10's `g6-slow` has (its decision 47).
- Decision 48's excluded mutators are Stryker's. muex's and cargo-mutants' operators stay their declared profiles (row 6).

**Glossary.** `domain-modeling` added **Mutant budget** (GLOSSARY.md). PR #10's lane uses "budget" for the pull-request mutant limit, while the glossary lists "budget" as a word to avoid for a ratchet, so the limit needed its own term.

## After the rebase (2026-12-04)

PR #11 merged without this reconciliation. It was cherry-picked onto main `cd07449`, after PR #16. Three `spec.md` conflicts kept main's text (decision 55's whole-file pull-request lane, row 6 and the `n/a` object form) and applied the reconciliation's insertions. **Matt skills run:** `code-review` (Standards and Spec, against `cd07449`) and `grill-with-docs` (E20). `code-review` found one gap that needed André:

| # | Question | André's answer | Effect |
|---|---|---|---|
| E20 | muex prints `Testing N mutation(s)` only when N is not 0, and writes no report when it found only equivalents. How is an only-equivalents selection (N = 0, M > 0) judged? | "Ticket 36 settles it (Recommended)" | When N is 0, no measured run follows, whatever M is. The M equivalents are never silently dropped or treated as empty (`n/a`): in the pull-request lane (changed lines and new files) and mandatory critical scope they block until a reviewed disposition resolves them, and in non-PR lanes outside critical scope they count as undetected in the denominator (`0/M = 0%`, matching the outcome table and ADR 0017). Ticket 36 proves with a recorded fixture where their identities (row 8) and accounting come from before muex activates; without that source the selection fails as missing evidence. Such a selection never goes to a slow job |

André first answered E20 with "N = 0 is empty (Recommended)", which recorded the equivalents but let them clear the selection. The re-check of both reviews found that this contradicts E6 and ADR 0020 ("a hint, not a disposition"): an engine-judged equivalent blocks in PR and critical scope until a reviewed disposition resolves it — and counts as undetected in every lane's denominator — and both that disposition and raw accounting need an identity source that no report carries when N is 0. He chose again, as above.

The review's other findings were applied without a new decision:
- Decision 58's per-mutant time limit is a mutant's timeout. **Mutant budget** stays a count, and its glossary entry says so.
- Decision 52 defers only a G6 whose only failures are `slow-lane-required`, so any other engine failure still fails the leg (row 11, ticket 35).
- Decision 55's whole-file overlap rule is Stryker's selection. muex and cargo-mutants select a changed file's lines by row 5.
- An engine's count is summed over its runs, because muex runs once per app. A leg's engines' `hardSeconds` are summed against its job cap.
- `hardSeconds` bounds the pull-request normal run only. Slow, corpus and broad runs keep their own caps.
- Each slow job is named `g6-slow (<tool>)`, so each has its own required-check identity.
- Ticket 35 owns row 7's engine-neutral half, ticket 36 gains a row-11 bullet, and §5.3 lists `normalLane`'s three fields.
- Only the changed-file selection rules are Stryker's; every engine measures a new file whole.
- A missing `normalLane` fails the pull-request lane's G6 only, because the first full measurement sets those values.
- An engine's own slow job is `n/a` while that engine's count is within its budget.

These fixes were applied by hand as review findings, like the first review's. `to-spec` and `to-tickets` did not run again, because no section, ticket id or blocker changed.

## After the V4 Pro re-review (2026-12-04)

`code-review` (Standards and Spec, DeepSeek V4 Pro, against `cd07449`) found no new decision. It clarified two derived rules: a muex run whose N is 0 contributes no budget count (E20), while a muex run that starts measuring contributes N + M (E15), so a mixed selection sums only its N > 0 runs and blocks the N = 0 run's equivalents until dispositioned; and `normalLane`'s fields are named where the config declares them. It also put ticket 36's no-measured-run case before its report-completeness rule, carried E20 into the glossary, and called decision 58's per-mutant limit its timeout everywhere.

These fixes were applied by hand as review findings; `to-spec` and `to-tickets` did not run because no section, ticket id or blocker changed.

## After the independent Gate 1 review (2026-12-05)

**Matt skills run:** `code-review` (Standards and Spec, against `cd07449`); review fixes were applied without a new decision (`to-spec` and `to-tickets` did not run because no section, ticket id or blocker changed). Reconciled `spec.md` §5.7 (scoping Stryker's whole-file overlap rule and routing polyglot engines to `g6-slow (<tool>)`), §5.3 and Testing Decisions (exempting non-PR lanes and pre-first-measurement config from `normalLane`), row 7 / outcome table / E20 / ticket 36 (handling muex's early zero-file exit on pure deletions per `mutation-engines-research.md`, widening `N = 0, M > 0` equivalents across PR changed lines, PR new files and non-PR lanes), tickets 35 and 37 (adding missing row 7 and row 11 criteria, keeping slow-lane budget reads distinct from non-PR `normalLane` exemption), `GLOSSARY.md` / `spec.md` / tickets (correcting "blocks by disposition" → "blocks until dispositioned", defining `N`/`M` before use and deduplicating restatements), and `docs/adr/0020-per-language-mutation-engines.md` (citing E1–E20).

## After the second independent Gate 1 review (2026-12-05)

**Matt skills run:** `code-review` (Standards and Spec, against `0ad50e6` / `cd07449`, plus Spec re-check); review fixes were applied without a new decision (`to-spec` and `to-tickets` did not run because no section, ticket id or blocker changed). Corrected all review findings: removed `§5.7` from the initial `to-spec` provenance note above (git history shows `§5.7` was first amended in `0ad50e6`); narrowed E20, `spec.md` row 7 / outcome table, `36-muex-engine.md`, `GLOSSARY.md` and ADR 0020 so `N = 0, M > 0` equivalents block until dispositioned strictly in PR (changed lines, new files) and mandatory critical scope while counting as undetected (`0/M = 0%`, never `n/a`) in non-PR lanes outside critical scope; separated muex's sole pre-`Muex.Equivalence` no-files exit (`lib/muex.ex:86-88`) from post-`split_equivalent` zero-mutation exits (`lib/muex.ex:117-138, 165-170`, `:142-146` / `:145`), guarded empty-selection message matching so `N = 0, M > 0` cannot be misclassified as `N = 0, M = 0`, scoped "writes no report" / "expecting no report" strictly to `N = 0, M = 0`, and added empty-selection message recording to `spec.md` VERIFY index; consolidated `normalLane` field validation (including `p95TargetSeconds <= hardSeconds`) and the non-PR exemption in `spec.md` §5.4 row 11 and ticket 35 with concise citations from §5.3, Testing Decisions and tickets 36–37; and tightened `spec.md` §5.4's PR-mutation profile ("a changed file's lines") and ticket 36's budget criterion (non-PR exemption plus sibling `N = 0, M > 0` failures preventing `deferred`). Factual note on E20 above: while E20's historical question stated muex writes no report when `N = 0, M > 0`, source inspection shows `lib/muex.ex:144` invokes `report_unscored/2` (`lib/muex.ex:321-326`), which emits the JSON report of equivalents without starting sandboxes, baselines or test runs while `mix muex` still prints its empty-selection message (`lib/mix/tasks/muex.ex:76-77`); E20's policy still holds cleanly because no measured test run starts, no slow job routes, and ticket 36 proves that identity/accounting source with a recorded fixture before activation.
