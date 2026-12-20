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

## Round 7 — nightly corpus sharding

| # | Question | André's answer | Effect |
|---|---|---|---|
| D25 (sharding shape) | How should the nightly whole-scope corpus fit inside D19's 60-minute fail-closed per-job cap now that the corpus has doubled? | **"K=6, 2 waves"** | Supersedes D19's single-leg whole-scope execution model while retaining the 60-minute fail-closed per-job cap. Partition the declared product scope `S` (`src/**/*.ts` excluding `**/*.test.ts`, sorted) via deterministic `lpt-blob-bytes/1` (pure function of `evaluatedSha`'s Git tree: pre-assign `"kind": "temporal"` files from `.superman/ci/mutation-dispositions.json` first via LPT, then assign remaining files by Git blob byte size descending then path to the shard minimizing `assignedBytes / shardWeight` with uniform weights and smallest-index tie-break, re-sort each shard's `ownedFiles` lexicographically, index shards `0..K-1` and assign shard `i` to leg `LEG_ORDER[i mod 3]` in wave `floor(i / 3)` where `LEG_ORDER = ["darwin-arm64","linux-x64","linux-arm64"]` is the fixed ci.yml matrix platform order, compute `partitionDigest = sha256(canonicalJson({algorithm: "lpt-blob-bytes/1", evaluatedSha, scope, shards:[{id,leg,files}]}))`, where `scope` is the sorted path array `S`, over ascending `id`, fixed `leg`, and sorted `files`) into `K=6` disjoint exhaustive file shards across the 3 self-hosted legs in dedicated G6 shard jobs run as two sequential waves of three (wave 0 shards 0–2, then wave 1 shards 3–5). Each shard skips `--dryRunOnly` (verifying discovery from the measured report), runs Stryker on `ownedFiles`, lists non-owned files in `notMeasured`, runs the 8 fresh critical cases natively, keeps an internal shard deadline strictly below 60 minutes so receipts flush before cancellation, and emits a partial shard receipt (`satisfiesFullBar: false`, never judged against `superman.ratchet.json`). Fail-closed `superman gate nightly-merge --shards <dir> --expected-shards <K> --receipt <path>` verifies every shard `0..K-1`, shared `evaluatedSha`/`headSha`/`baseSha`/`testedMergeSha` and `executionIdentity.runId`, execution/runtime profiles, tool pins, `inputIntegrity`, recomputed `partitionDigest`, exact disjoint union `ownedFiles === S`, zero invalidating outcomes and zero unresolved critical failures, sums exact integer counts, computes conservative `mutationScore = 100 * sum(Killed) / sum(totalMutants)`, judges the product-scope aggregate against `superman.ratchet.json` (the separate broad audit owns its own broader floor), and emits ONE `gate.nightly` aggregate receipt. Broad audit, PR `g6-slow`, and the retiring `.superman/deno-bootstrap/quality.ts` twin (ticket 72) are unchanged |
| D25 (configuration surface) | Where should shard parameters live — `.superman/ci/bootstrap.json` or workflow CLI flags? | **"ci.yml flags only"** | Shard configuration lives solely in `.github/workflows/ci.yml` CLI flags (`--mutation-shard <i>/<K>`); zero `.superman/ci/bootstrap.json` edits and zero `qualityInputsHash` change. Implementation lands in tickets 98–99; workflow matrix/merge jobs, `.superman/ci/execution-profiles.json` entries (with recomputed `profileHash`) and `WORKFLOW.md` activate in the separate protected-path follow-up `spec/superman-v0-nightly-corpus-activation` after tickets 98 and 99 merge |

**Measurement (D25 evidence).** Every nightly since D19's 60-minute cap landed on 2026-12-14 has failed. The last completed ARM corpus run `49000333433` (2026-12-12) took `wallMs` 7,041,528 (117 min) for 102 files / 32,153 mutants (~half of 2026-12-19's 181 files / 86,294 mutants). Nightly `50462054716` (2026-12-19) cancelled all three legs at 60m25s with no receipt. A 1/3 shard at concurrency 8 is estimated at 67–105 min per leg (7–45 min over the 60-minute cap), and raising concurrency cannot save `darwin-arm64` (`c=16` regresses +43% on a 10-core Apple M5). `K=6` shards (~31 files / ~10.2k scored mutants each) project at ≤55 min per job at concurrency 8.

**Glossary.** Adds **Corpus shard** and **Partition digest** (`GLOSSARY.md`) for D25's deterministic disjoint exhaustive nightly partition and its `evaluatedSha`-bound digest.

| # | Ticket (D25) | Blocked by |
|---|---|---|
| 98 | Nightly corpus shard execution (`lpt-blob-bytes/1`, `--mutation-shard <i>/<K>`, partial shard receipt) | spec/superman-v0-nightly-corpus-sharding |
| 99 | Nightly corpus fail-closed merge gate (`superman gate nightly-merge`) | 98 |

A previously drafted ticket 100 was withdrawn before merge: `WHOLE_SCOPE_JOB_CAP_MS` (9,000,000) stays as the gate's backstop required by ticket 51, and `LANE_LIMITS.broad.jobCapMs` (7,200,000) matches the unchanged broad-audit 120-minute job cap; no job-cap constant changes.

Workflow and profile activation lands in the separate protected-path follow-up `spec/superman-v0-nightly-corpus-activation` after tickets 98 and 99 merge.
