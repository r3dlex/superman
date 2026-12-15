# Mutation fast-lane decisions — to-spec input

**Date:** 2026-12-12. **Source:** André's request "mutation testing is taking a very long time and many of the PRs are going through the slow lane … warranty ≤15 s locally and on CI … nightly up to 60 minutes on the whole Superman", plus the Deno concern, then `grill-with-docs` (`grilling` + `domain-modeling`) rounds. Facts from the CI measurement of the most recent 30 PR-triggered `ci.yml` runs and the repo's own receipts; Mutasaurus facts from JSR/GitHub (`@mutasaurus/mutasaurus` 0.1.5).
**Status:** decisions, not implementation. `spec.md` and the tickets carry them; this record keeps the questions and the answers as André chose them, including the withdrawn branches.

## Round 1 — intent

| # | Question | André's answer | Effect |
|---|---|---|---|
| D15 seed | Shape of the ≤15 s budget: PR critical path diff-scoped with exhaustive nightly, or squeeze the whole suite? | "I would do both" | The PR lane gets a diff-scoped mutation signal; exhaustive whole-scope measurement stays on the nightly corpus lane. The two runs differ in scope, so the goals do not fight |
| D16 seed | What makes the fast run meaningful? | "a" — accept the smaller sample | Diff-scoped changed-code mutants; no whole-suite sampling games |
| D23 seed | Hard gate or budget? | "keep" decision 52 | CI defers over-budget selections to the slow lane; local stays a failure. Timing is infrastructure, never a code defect |

## Round 2 — Deno and the engine question (withdrawn)

| # | Question | André's answer | Effect |
|---|---|---|---|
| — | Replace Stryker with a Deno-native mutation engine (Q4=c), "mutasaurus probably?" | First "c", then **"forget mutasaurus keep StrykerJS"** | Withdrawn. Stryker 10.1.1 stays the TS engine on the Node tool host; `docs/adr/0016-deno-operational-runtime-and-release-bundles.md` is untouched. Facts that killed it: Mutasaurus is a v0.1.5 single-author academic library (9 downloads/week, one E2E test, "close to Stryker parity" still on its roadmap, in-memory mutations not working), its TestRunner executes Deno's test runner — not Vitest — so adopting it would have dragged a ~94k-line Vitest test-suite port, and the evaluator's `--no-remote` launch blocks `jsr:` imports without vendoring |
| D23 | One critical path (Deno + mutation) or two tracks? | "separate in two tracks agree" | The Deno concern is independent of the mutation lane: Deno is already the operational runtime (A1 cutover merged), and the mutation lane lives on the Node tool host by `docs/adr/0016-deno-operational-runtime-and-release-bundles.md`'s design. This amendment touches no Deno ticket (33, gate-ci) |

## Round 3 — mechanism and semantics

| # | Question | André's answer | Effect |
|---|---|---|---|
| D20/D21 | Budget shrink, per-mutant cost work, or selection tightening? | "b + c" (cost work + tighter selection) | Per-mutant cost work (concurrency/pool/runner tuning) and a tighter selection; `quality.mutation.budget` stays 40 provisionally (D20) |
| D16/D17 | What "≤15 s" means in spec language? | "a keep p95 consider the many ci runs available as reference" | 15 s p95 target (D16) with the hard deadline lowered 60 s → 30 s provisional (D17); the CI run data calibrates the final numbers, not the spec's declaration style |
| D19 | Nightly mechanics: 60-minute corpus lane, broad audit separate? | "agree" | 60-minute fail-closed corpus-lane deadline; broad-audit activation stays a separate follow-up (`spec/superman-v0-broad-audit`, unblocked by ticket 38's merge) |
| D23 | One Gate-1 spec amendment now? | "yes" | `to-spec` amends `spec.md` in place; tickets derive from it per WORKFLOW.md; protected inputs ride the spec-kind refresh path |

## Round 4 — remaining mechanics

| # | Question | André's answer | Effect |
|---|---|---|---|
| D18 | Slow lane also faster? | "p95 target 30 minutes" | Slow lane gets a ≤30 min p95 target; the binding 50-minute deadline is unchanged until calibration derives the binding number |
| D15 | Selection semantics: changed lines only? | "yes" | The PR lane selects only the lines the candidate added/modified. **Later reconciled against decision 55's recorded rationale — see the ruling round** |
| D22 | Local ≤15 s loop via Stryker `--incremental`? | "yes" | CLI passthrough for local stages only; `stryker.config.json` keeps `"incremental": false`; CI/nightly stages refuse it |
| D19 | Enforce the 60-minute corpus deadline in both ci.yml and `WHOLE_SCOPE_MS`? | "yes" | Deadline constant is the fail-closed lever; the job cap must not contradict it |
| D23 | Track boundaries: broad audit and Deno untouched? | "yes" | This amendment only touches mutation-lane numbers, selection, cost tuning and the corpus-lane deadline |

## Round 5 — calibration, and two rulings

| # | Question | André's answer | Effect |
|---|---|---|---|
| D20 | How do exact numbers get fixed? | "agree" (provisional targets + calibration ticket) | The amendment ships provisional targets (15 s p95 / 30 s hard / slow ≤30 min p95 / corpus 60 min) plus a calibration ticket (53) that runs line-level selection experiments on recent PR heads and proposes the final budget and binding deadlines, landing through a follow-up spec-kind PR |
| D15 | Your "changed lines only" contradicts decision 55's recorded rationale (Stryker mutates only nodes lying wholly inside a selected range; a line selector misses every node spanning past the changed line). Resolve? | "Overturn D55: line-level selection" | Decision 55's line-selector exclusion is superseded. The PR lane selects added/modified lines; a node spanning past a changed line is not selected, and the 60-minute nightly corpus lane is the recorded backstop for spanning nodes and unchanged lines |
| D23 | Branch base for the amendment prep? | "New branch off main, sequence after both" | `spec/superman-v0-mutation-fast-lane` off main. Decision-67 prep (`spec/superman-v0-decision-67-prep-v2`) was in flight; PR #66's ceilings work (decision 68: 150-minute nightly and `g6-slow` caps after the 140-minute first raise, 135-minute slow refresh lane) merged into main during prep — D19's 150 → 60 replacement for the nightly cap is written against the merged state |

## Round 6 — operator amendment

| # | Question | André's answer | Effect |
|---|---|---|---|
| D24 | Do `quality.mutation.concurrency` and Stryker's `timeoutFactor` belong in the measurement-input identity that proposes a baseline refresh? | Operator decision: exempt both | They change throughput, never which mutants exist or whether one is killed. The identity projects both onto the approved base's values, so changing either alone proposes no refresh. `dryRunTimeoutMinutes` and every other policy input stay inside the identity |

**2026-12-15 follow-up (D24 canonicalization, ticket 68):** Base-relative projection broke post-merge `qualityInputsHash` identity on `0afa701c` (once PR #110 changed `concurrency` `4 → 8` and `timeoutFactor` `2 → 4`, every post-merge `baseSha` projected onto `8`/`4` instead of `4`/`2`, diverging from `superman.ratchet.json`). Ticket 68 fixes `normalizedPolicyText` to project `quality.mutation.concurrency` and Stryker's `timeoutFactor` onto fixed canonical baseline values (`4` and `2`), independent of `baseSha`.

**Measurement (D23 evidence).** 20 of 20 mutation-bearing PRs in the most recent 30 PR-triggered runs were slow-laned (100%); the fast lane measured mutation zero times. g6-slow real-mutation durations: median 12.2 min, range 3.4–43.9 min. Spec §13's review trigger (>10%) has fired decisively; this amendment is that review.

**Glossary.** `domain-modeling` adds **Spanning node** (GLOSSARY.md): a node whose source range extends past a selected changed line; the PR lane does not select it (D15), and the corpus lane and the broad audit measure it. "Nightly build" is not a repo term — the corpus lane's 60-minute deadline is what it names.

## `to-tickets` breakdown

| # | Ticket | Blocked by |
|---|---|---|
| 51 | Corpus-lane 60-minute fail-closed deadline (D19) | none |
| 52 | Local incremental mutation loop (D22) | none |
| 53 | Mutation-lane calibration evidence (D20) | 54 |
| 54 | Line-level mutation selection (D15) | none |
| 55 | Fast-lane 15 s p95 target and 30 s provisional deadline (D16/D17) | none |
| 56 | Per-mutant cost tuning (D21; protected-input changes land via the calibration follow-up) | none |
| 57 | Slow-lane ≤30 min p95 target (D18) | none |

Final numbers (budget, binding fast deadline, binding slow deadline) land through the follow-up `spec/superman-v0-mutation-fast-lane-calibration`, whose evidence ticket 53 produces.
