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

**2026-12-23 follow-up (D18, the binding deadline):** André's answer sets the target of 30 minutes. The 50 minutes in the effect column are an agent's sentence about the state of that day, and the code already said 60 (`src/gates/mutation.ts`, since PR #43). `spec/superman-v0-g6-moved-code` corrects the spec, `WORKFLOW.md`, and ADR 0015 to 60 ([architecture-restructuring.md](architecture-restructuring.md) §9.2, choice 1).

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

Workflow and profile activation lands in the separate protected-path follow-up `spec/superman-v0-nightly-corpus-activation` after tickets 98 and 99 merge, or consolidates with D26 into `spec/superman-v0-corpus-sharding-activate` once tickets 98, 99, 102, 104, and 105 merge.

## Round 8 — Decision D26 (2026-12-20, PR `g6-slow` whole-scope baseline-refresh sharding)

**Verbatim operator dialog (2026-12-20):** André's raw reply was `Q1 - (1) and (2) Q2 - (1) Q3 (2)`:
- **Q1:** *"Which parallel tracks should I start with subagents (while keeping PR #151 untouched)?"* → Selected `(1)` **"(Recommended) Land D26 spec + Tickets 98 & 99 + g6-slow sharding activation on main (10-20m/PR, leaves PR #151 untouched)"** and `(2)` **"Land test/gateCache.*.test.ts speedup refactor PR (~15m CI, cuts 38.9% suite bottleneck for <30m headroom)"**.
- **Q2:** *"How should D26 size the parallel shard wave for your self-hosted runner fleet?"* → Selected `(1)` **"(Recommended) Configurable K and weights in ci.yml (default K=12 on linux-x64, tunable to 8-12 once x64-5..12 are fixed and registered)"**.
- **Q3:** *"How should we handle PR #151 itself while these improvements land?"* → Selected `(2)` **"Prepare a split plan (PR 151-A zero-G6 slice + PR 151-B npm pins) once the other session finishes/stops"**.

| # | Question | André's answer | Effect |
|---|---|---|---|
| D26 (scope) | Q1: *"Which parallel tracks should I start with subagents (while keeping PR #151 untouched)?"* | `Q1 - (1) and (2)` | Option `(1)`: land D26 spec + Tickets 98 & 99 + g6-slow sharding activation on `main` (10-20m/PR, leaves PR #151 untouched) while PR #151 stays untouched. Option `(2)`: the `test/gateCache.*.test.ts` speedup refactor runs as a separate brought PR holding ticket `103`; the PR #151 split plan (151-A + 151-B) is prepared outside this amendment once the other session finishes or stops |
| D26 (topology & flags) | Q2: *"How should D26 size the parallel shard wave for your self-hosted runner fleet?"* | `Q2 - (1)` | Shard count `K` and shard weights are configurable in `.github/workflows/ci.yml`: default `K=12` on `linux-x64`, tunable to `8`–`12` once runner slots `x64-5..12` are fixed and registered |
| D26 (PR #151) | Q3: *"How should we handle PR #151 itself while these improvements land?"* | `Q3 (2)` | No D26 contract effect: PR #151 stays untouched, and a split plan (PR 151-A zero-G6 slice + PR 151-B npm pins) is prepared outside this amendment once the other session finishes or stops |

### What the agent wrote and André did not

André answered Q1, Q2 and Q3 above and nothing else. Every mechanic below is the agent's own design for carrying out his Q1 and Q2 selections; none of it is his act, and the PR description's `Agent's choices for review` lists it for his act (spec §9.3 condition 6).

- **Agent planning choices.** The `< 30 minutes` end-to-end wall-clock target for whole-scope refreshes, the rejection of 2-wave schedules, and the single-wave `K=12` homogeneous `linux-x64` default are the agent's design choices for carrying out Q2's configurable `K` and weights (neither Q1 nor Q2 names a wall-clock target). Likewise the ticket breakdown and numbering (`102`, `104`, `105`, with both `104` and `105` blocked only on `102`), the reservation of ticket `103` for the concurrent brought `test/gateCache.*.test.ts` refactor, the consolidated protected activation follow-up `spec/superman-v0-corpus-sharding-activate` (versus standalone D25 `spec/superman-v0-nightly-corpus-activation`), the weighted cross-OS topology, and the non-root runner-slot naming `r3dlex-linux-x64-5..12` are agent-authored planning choices. Tickets `98`–`99` implementation/merge and the separately merged covering-test timeout-replay fix remain prerequisites of the activation chain alongside tickets `102`, `104`, and `105`.
- **Planner mechanics and `quality.shard` contract.** Ticket 102's `superman gate slow-plan` resolves `branch`/H/B/M in CI via `HEAD_REF`/`GITHUB_HEAD_REF`, `BASE_SHA`, and `validateCiHbm`; reads blobs/modes strictly from `baseSha` and `evaluatedSha` Git trees with zero disk `lstatSync` fallback, zero `pnpm` install, and zero Vitest/Stryker spawns, enforcing Git blob mode and symlink checks. It refuses orphan `--shard-leg`/`--shard-weights` and any `--mutation-shard` invocation missing `--gate G6` or with `--mutation-lane` not `slow`. Shard receipts carry `quality.lane: "slow"` and `quality.shard` with `shardIndex`, `shardCount`, `leg`, `shardWeights`, `partitionDigest`, canonical `qualityInputsHash`, `ownedFiles`, `notMeasured`, exact raw status counts, and `criticalCaseIds`, recording the executed critical-case IDs; failing shards are `satisfiesFullBar: false`, and ticket 102 exports the shared `ShardCounts`, `ShardMergeEntry`, and `ShardMergeMetadata` types.
- **Merge and admission mechanics.** Ticket 104's `slow-merge` refuses non-refresh/non-tightening PRs, verifies `notMeasured === S \ ownedFiles`, sorted `ownedFiles`, canonical legs, and on tightening `changedLineChecked: true` and `changedLineBlockingSurvivors === 0`, and always emits a diagnostic failing receipt when `--receipt` is valid and verification fails. Ticket 105's `merge-ready` requires the single required `g6-slow` check to pair with its merged `g6-slow` receipt artifact, validates `quality.shardMerge` at runtime against ticket 102's shared `ShardMergeMetadata` contract, cross-checks every shard entry's H/B/M, `runId`, `attempt`, and `leg` against the outer receipt, Forge run, and approved execution profile, and independently verifies that shard count sums equal the outer `totalMutants`/`Killed`/`mutationScore` and that all 8 critical-case IDs are accounted for on every shard.
- **Scope and refusals.** D26 extends D25's deterministic `lpt-blob-bytes/1` disjoint exhaustive partitioning, `Partition digest`, and fail-closed exact-count merge to Stryker product TypeScript PR `g6-slow` whole-scope refreshes (`proposed` baseline refreshes — including first-baseline initialization — and whole-scope `tightening`). Ordinary changed-line PR `g6-slow` runs and non-Stryker `gates.mutation.engines` stay unsharded, and ticket 101's `270m`/`300m` single-runner ceiling (`SLOW_REFRESH_STRYKER_MS`/`SLOW_REFRESH_JOB_CAP_MS`) stays for unsharded `mode=single` invocations. `--mutation-shard` is refused on changed-line PRs, on `gate ci` unless BOTH `--gate G6` and `--mutation-lane slow` are explicitly set, with `--affected`, `--incremental`, or `--broad-audit`, whenever the effective mutation engine is not Stryker (whether chosen by `--mutation-engine`, `SUPERMAN_MUTATION_ENGINE`, or the configured `gates.mutation.engines`), and on `pre-commit` and `pre-pr`. D25 nightly defaults (`LEG_ORDER = ["darwin-arm64","linux-x64","linux-arm64"]`, uniform weights `1`, 2 waves of 3, Ticket 98–99 receipt contract) stay byte-for-byte, and `gate nightly` and `gate nightly-merge` refuse `--shard-leg` and `--shard-weights` (exit `2`).
- **Flags and topology.** Shard count `K`, optional `--shard-leg <leg|csv>` (one canonical leg for homogeneous assignment or comma-separated canonical legs for explicit length-`K`/cyclic assignment from `{darwin-arm64, linux-x64, linux-arm64}`, rejecting empty CSV tokens, raw `macos-arm64`, and `legOrder.length > K`; defaulting to `["linux-x64"]` on `gate ci` and `slow-merge`), and optional `--shard-weights <csv>` (length-`K` positive finite numbers applied in `assignedBytes / shardWeight` for both `"kind": "temporal"` pre-assignment and general LPT, recorded in `quality.shard`/`quality.shardMerge` while preserving D25's `partitionDigest` canonical schema byte-for-byte; omitted weights normalize to uniform `[1, ..., 1]` of length `K`; `K > |S|` refused exit `2`) live solely in `.github/workflows/ci.yml` CLI flags — zero `.superman/ci/bootstrap.json` edits and zero `qualityInputsHash` change. Runner slots `r3dlex-linux-x64-5..12` register in `.superman/ci/execution-profiles.json` (with recomputed `profileHash`) before `K=12` activates. The executing runner platform is verified strictly from runtime `${process.platform}-${process.arch}` (never `SUPERMAN_LEG`).
- **Required check and fan-in.** One required GitHub check named `g6-slow` (`if: ${{ !cancelled() && github.event_name == 'pull_request' }}`, never `always()`, so a PR push cancelled under `cancel-in-progress` claims no `linux-x64` runner for the fan-in, while `g6-slow` still runs and fails closed when `g6-slow-plan` fails or a `g6-slow-shard` fails, is cancelled, or is skipped; the activation PR updates `OUTCOME_CONDITION` in `.superman/deno-bootstrap/tests/transition.test.ts`, which flags every `cancelled(` condition today) depends on `g6-slow-plan` and a conditional `g6-slow-shard` matrix. `g6-slow-plan` is Deno-only with no `pnpm install`, on an approved self-hosted `linux-x64` profile (ADR 0015), and runs `superman gate slow-plan [--base <ref>]` (read-only Git-blob-only ratchet check writing no receipt, ~1 s, exit `0` outputting `mode=sharded-refresh\|single`, exit `1` on ratchet/policy refusal or empty scope `S` on refresh/tightening, exit `2` on usage/Git/tool error). The matrix runs `if: needs.g6-slow-plan.result == 'success' && needs.g6-slow-plan.outputs.mode == 'sharded-refresh'` with `strategy.fail-fast: false` and job name `g6-slow-shard (<i>)`. Each `g6-slow-shard (<i>)`, and `g6-slow` before its conditional `mode=single` `pnpm install`, keeps the live `bootstrap`/`g6-slow` step order: checksum-locked Deno, then the pre-install `src/main.ts gate ci --gate G8` protected-policy preflight, then `pnpm/action-setup`, then `pnpm install`, then checksum-locked Archgate. Each shard writes the distinct receipt `.superman-ci/g6-slow-shard-${{ matrix.shard }}.json` and uploads it as artifact `g6-slow-shard-attempt-${{ github.run_attempt }}-${{ matrix.shard }}`. `g6-slow` checks `needs.g6-slow-plan.result == 'success'` and branches strictly on `mode == 'sharded-refresh'` vs `mode == 'single'` (failing closed on anything else, never `else`-falling through on plan failure or empty output). On `sharded-refresh` it downloads `pattern: g6-slow-shard-attempt-${{ github.run_attempt }}-*` with `merge-multiple: true` via SHA-pinned `actions/download-artifact` into `${{ runner.temp }}/g6-slow-shards` (one flat directory of `K` distinct files outside the working tree), fails closed if `needs.g6-slow-shard.result != 'success'` while still running `superman gate slow-merge` to emit a diagnostic failure receipt, and skips `pnpm install` using the cross-shard verified `tools` consensus. On `mode=single`, `g6-slow` runs the unchanged unsharded `superman gate ci --gate G6 --mutation-lane slow` command.
- **Reruns.** A failed single shard needs GitHub "Re-run all jobs": "Re-run failed jobs" leaves the other `K-1` shards' artifacts on the earlier attempt, so the attempt-scoped download and `slow-merge` fail closed by design. Re-running only an unrelated failed `bootstrap (*)` leg carries over an already-passing sharded `g6-slow` through `g6SlowAttempt` (see `merge-ready` below).
- **Per-shard execution.** Each D26 sharded whole-scope refresh skips the redundant `--dryRunOnly` pre-count (bypassing `validateSlowLaneIfNeeded`'s per-shard `<= fastBudget` `n/a` return, matching D25). Because the live control check derives `discoveryPassed` from the `--dryRunOnly` count, a shard derives `controls.discoveryPassed` and `healthyControls` from the measured Stryker report's instrumented count (`totalMutants + excluded > 0`) before `validateStrykerReport` and `confirmTimeouts` run, so a shard with `NoCoverage` or confirmed temporal `Timeout` mutants never fails its controls falsely. A shard binds `meta.leg` and `executionIdentity.leg` to runtime `${process.platform}-${process.arch}` (never `env.SUPERMAN_LEG`, which `src/gates/gateRunner.ts` and `src/gates/stageQuality.ts` read first today) and verifies its assigned shard leg against it. It runs Stryker only on `ownedFiles` with `S \ ownedFiles` in `notMeasured`, runs all 8 fresh critical acceptance cases natively, stamps `prKind` via `classifyBranch`, and records canonical `qualityInputsHash` and `shardWeights` in `quality.shard`. On whole-scope `tightening` it enforces the PR changed-line/new-file blocking kill rule on `changedOwnedFiles` and `newOwnedFiles`, derived by the same `selectChangedLineScope` rule over `merge-base(baseSha, evaluatedSha)..evaluatedSha` that `slow-merge` uses (an existing in-scope file counts only with at least one added or modified line, a file absent from `baseSha` counts whole, and a delete-only modified file blocks nothing per spec §5.3), recording `changedLineChecked: true`, `changedOwnedFiles`, `newOwnedFiles`, `changedLineBlockingSurvivors: 0`. A `45m` (`2_700_000 ms`) internal per-shard deadline sits strictly below the `60m` (`3_600_000 ms`) shard job cap: passing shards emit `feedback: "scoped"`, `satisfiesFullBar: false`, `verdict: "partial-feedback"`, and deadline-breached or failing shards flush `satisfiesFullBar: false`, `verdict: "fail"` (never `"partial-feedback"`, matching `assertVerdictAllowed`; never judged against whole-repo `superman.ratchet.json` alone).
- **Timeout replays inside shards.** Each shard's `confirmTimeouts` replays (up to 2 attempts per `Timeout` mutant, each capped at `SINGLE_REPLAY_CAP_MS` = 120 s) run inside that shard's `45m` internal deadline and count against its budget. D25's `"kind": "temporal"` pre-assignment spreads the six temporal-carrying files across up to six shards, but assignment is file-atomic: `.superman/ci/mutation-dispositions.json` holds 19 temporal dispositions (8 in `src/gates/effectiveConfig.ts`, 5 in `src/diff.ts`, 3 in `src/forge.ts`, and 1 each in `src/commands/init.ts`, `src/git.ts`, `src/glob.ts`), so the shard owning `src/gates/effectiveConfig.ts` still carries 8 temporal dispositions (up to 16 attempts; the unmodified 120 s cap worst case alone is 32m) and the two heaviest files carry 13/19. PR #151 run `50658491704` measured whole-scope `g6-slow` on one `linux-x64` runner at 90,766 mutants in 3h56m33s (dry run 7m56s, inside the `270m` lane), ≈ 236.5m, so ≈ 19.7m of Stryker work per shard at `K=12` before setup, critical cases, and replays. In the same run the first isolated timeout replay reached the 120 s cap while Stryker was still in its initial Vitest run (`spawn pnpm ETIMEDOUT`) because `runTimeoutReplay` re-runs the related suite, not the mutant's covering tests. Activation (`spec/superman-v0-corpus-sharding-activate`) therefore also requires a separately merged candidate-side fix that scopes isolated timeout replays to the covering test files from the primary Stryker report; the `< 30m` wall-clock target is claimed only after a measured replay bound on the heaviest temporal shard (`src/gates/effectiveConfig.ts`) shows its scoped replays fit inside the `45m` deadline.
- **`slow-merge`.** `superman gate slow-merge [--base <ref>] --shards <dir> --expected-shards <K> [--shard-leg <leg|csv>] [--shard-weights <csv>] --receipt <path>` runs `validateCiHbm` against its own checkout/event/merge-parents and independently runs `inspectQualityRatchet("G6", ...)`. It keeps a strict flat-directory guard on `--shards` (refusing symlinks, subdirectories, unexpected or extra files, and oversized files) and `safeReceiptPath` on `--receipt`. It measures `whole-tree` `inputIntegrity` itself (`git status --porcelain=v1 -z` before and after the merge), failing closed with `inputIntegrity: { status: "fail", scope: "whole-tree", ... }`, `verdict: "fail"`, exit `1` when the checkout is dirty before or mutated during the merge; downloaded shards live under `${{ runner.temp }}` so they never dirty the tree. It requires positive safe integers for `runId` and `attempt` and non-empty strings for `repository` and `workflow` (and a matched execution profile) on both its own `executionIdentity` and every shard, so `undefined === undefined` or `"local" === "local"` never passes. It verifies every shard `0..K-1` (`kind: "gate.ci"`, `stage: "ci"`, `scope: ["G6"]`, `quality.lane: "slow"`, `satisfiesFullBar: false`, `verdict: "partial-feedback"`, `G6: "pass"`, explicit `inputIntegrity.status === "pass"` and `inputIntegrity.scope === "whole-tree"`, matching `slow-merge`'s own H/B/M + `prKind` + `runId`/`attempt`/`repository`/`workflow`, identical canonical `qualityInputsHash` + `shardWeights`, execution/runtime profiles + all 12 non-`trivy` pinned tools consensus, independently recomputed `partitionDigest` + exact disjoint union `S`, tightening `changedOwnedFiles`/`newOwnedFiles` completeness under the shared `selectChangedLineScope` rule, safe non-negative integer counts with `sum(totalMutants) > 0` and zero invalidating outcomes / unresolved critical failures across all 8 critical IDs), computes conservative `mutationScore = 100 * sum(Killed) / sum(totalMutants)`, verifies exact `proposed` equality or `tightening` `>=` floor, and emits ONE scoped `gate.ci` G6 receipt (`SUPERMAN_JOB="g6-slow"`, `aggregator !== true`, own Deno + real `nodeHost` `runtimeIdentity`, measured `inputIntegrity`, verified `tools` consensus, and `quality.shardMerge`).
- **Shared `quality.shardMerge` contract.** Ticket 102 exports from `src/gates/mutationShard.ts` a Git-free pure in-memory `lpt-blob-bytes/1` entry point (blob entries `{ path: string; size: number }[]`, `temporalFiles: readonly string[]`, `evaluatedSha`, `shardCount`, `legOrder`, `shardWeights`) and the contract types `ShardCounts`, `ShardMergeEntry`, and `ShardMergeMetadata` that tickets 104 and 105 share. The outer `g6-slow` receipt keeps `schema/receipt.v1.json`'s top-level `additionalProperties: false`: `kind: "gate.ci"`, `stage: "ci"`, `scope: ["G6"]`, `feedback: "scoped"`, `satisfiesFullBar: false`, `verdict: "partial-feedback"` (pass) or `"fail"`, `results: [{ gate: "G6", status: "pass" | "fail", ... }]`, `repo`, `branch`, `prKind`, `headSha`, `baseSha`, `testedMergeSha`, `evaluatedSha`, `executionIdentity`, `runtimeIdentity`, `inputIntegrity`, `tools`, and `quality`. `quality` holds `lane: "slow"`, `mode: "proposed" | "tightening"`, `ratchetOk`, `criticalSurvivors`, `score` (exactly `100 * sum(Killed) / sum(totalMutants)`), `totalMutants` (`sum(totalMutants)`), `counts` (`Killed`, `Survived`, `NoCoverage`, `Timeout`, `CompileError`, `RuntimeError`, `Ignored`, `Pending`), `baseline` / `floor` / `ratchetTightening` as applicable, and `shardMerge`. `quality.shardMerge` holds `algorithm: "lpt-blob-bytes/1"`, `shardCount`, `partitionDigest`, `shardWeights`, `legOrder`, `qualityInputsHash`, `headSha`, `baseSha`, `testedMergeSha`, `evaluatedSha`, `prKind`, `runId`, `attempt`, `repository`, `workflow`, `mode`, `counts`, `totalMutants`, `excluded`, `mutationScore` (equal to `quality.score`), and `shards` (`0..K-1`), each entry holding `shardIndex`, `job` (`g6-slow-shard (<i>)`), `leg`, `headSha`, `baseSha`, `testedMergeSha`, `evaluatedSha`, `runId`, `attempt`, `executionIdentity`, `runtimeIdentity`, `inputIntegrity`, `tools`, `ownedFiles`, `counts`, `totalMutants`, `excluded`, `criticalCaseIds`, and on `tightening` also `changedLineChecked: true`, `changedOwnedFiles`, `newOwnedFiles`, `changedLineBlockingSurvivors: 0`.
- **`merge-ready`.** `evidenceReasons` in `src/merge-ready.ts` drops intermediate `g6-slow-shard-*` artifacts before it builds `candidateByName` and calls `carriedReceipts`, so they reach neither `matchJobsToUploads` nor the carried `bindingReasons`/`outcomeReasons` loop: failed attempt-1 shard artifacts cannot poison a carried-over `bootstrap (*)` window on attempt 2, and up to `K` shard zips are never downloaded under `DOWNLOAD_TIMEOUT_MS` (60 s). A required job that hides its receipt under a `g6-slow-shard-*` name still fails closed as unmatched. Any paired required-job receipt (`bootstrap (*)` or `g6-slow`) for which `Object.hasOwn(quality, "shard") && quality.shard !== undefined` fails closed unconditionally under any artifact name. `quality.shardMerge` counts as present when `Object.hasOwn(quality, "shardMerge") && quality.shardMerge !== undefined`, and a present non-object, `null`, or `false` value fails closed. When present, `merge-ready` forbids `G6: n/a` and requires strict `ratchetOk === true` and `criticalSurvivors === 0`. It retains every `g6-slow-shard*` Forge job of the run and computes `g6SlowAttempt = g6SlowJob.run_attempt ?? run.run_attempt` (matching `src/mergeReady/executionIdentities.ts`). It fails closed when any non-skipped `g6-slow-shard*` job exists at `g6SlowAttempt` while `g6-slow` lacks a valid `quality.shardMerge` or reports `G6: n/a`, and enforces exact 1:1 cardinality between the non-skipped `g6-slow-shard*` jobs at `g6SlowAttempt` and `{g6-slow-shard (0), ..., g6-slow-shard (K-1)}` (zero missing, duplicate, extra, malformed, or failed shard jobs, each with `job.run_attempt ?? run.run_attempt === g6SlowAttempt`). Each shard job must match BOTH the Forge Jobs + Check-Runs APIs (`conclusion === "success"`, `app === "github-actions"`, `runner_id`/`runner_name`/`runner_group_id`/`runner_group_name`/`labels`, zero hosted runners/labels) and `baseSha`'s `.superman/ci/execution-profiles.json`, `.superman/ci/tool-assets.json`, and `.superman/ci/bootstrap.json`. `merge-ready` recomputes `ownedFiles` + `partitionDigest` through the pure partitioner from `evaluatedSha`'s Forge Git tree (`git/trees/<sha>?recursive=1`, failing closed on `truncated === true`, on symlink (`mode: "120000"`) or submodule (`mode: "160000"` / `type: "commit"`) entries in `S`, and on non-safe-integer or negative `size`). An `HTTP 404` on `.superman/ci/mutation-dispositions.json?ref=<evaluatedSha>` means empty dispositions (matching the absent-file handling in `src/mergeReady/policyLoader.ts`), while any other error, a non-file or symlink entry, non-base64 content, or malformed JSON fails closed.

**Measurement (D26 evidence — why single-runner and 2-wave approaches cannot clear `< 30m`).** On the grown 186-file / ~90.8k-mutant product corpus (PR #151 run `50658491704`, head `75cbfe31`):
- A single-runner whole-scope refresh measured `3h56m33s` (~236.5m) wall-clock for 90,766 mutants, with dry run `7m56s` (~7.9m); the job failed after 4h06m55s on the first isolated timeout replay hitting the 120 s cap. Ticket 101 / PR `#184` and PR `#185` raised the temporary single-runner ceiling to `270m`/`300m` to unblock baseline refreshes, nearly 7.9× slower than the agent's `< 30m` wall-clock target.
- Unsharded `bootstrap` + `g6-slow` runs spend ~15.9m combined on double `--dryRunOnly` pre-counting (2 × the measured `7m56s` whole-scope dry run; ~7.9m in `bootstrap` + ~7.9m in `g6-slow`), and even a per-shard `--dryRunOnly` union covers the same scope (~7.9m plus per-shard startup); skipping the redundant `--dryRunOnly` pre-count on sharded `g6-slow` whole-scope refreshes and verifying discovery directly from the measured Stryker report (matching D25) recovers the `g6-slow` half (~7.9m unsharded / per-shard union; `bootstrap`'s fast lane stays unsharded).
- A 2-wave schedule cannot clear `< 30m` wall-clock on 186 files / ~90.8k mutants: splitting the measured ~236.5m of Stryker work into two sequential waves of 3 (`K=6`, ~31 files / ~15k mutants per shard) takes ~41m per wave including ~2m checkout/Deno/pnpm/critical setup (~83m total), and even two sequential waves of 4 (`K=8`) take ~2 × (~29.6m + ~2m) = ~63m. Clearing `< 30m` end-to-end requires a **single wave** of `K=12` homogeneous `linux-x64` shards (~15–16 files / ~7.6k mutants each, projected ~19.7m Stryker + ~2m setup/criticals = ~22m before replays, targeting `< 30m` wall-clock only once the separately merged covering-test timeout-replay fix's measured replay bound fits the `45m` internal Stryker deadline and `60m` shard job cap), once dedicated non-root runner slots `r3dlex-linux-x64-5..12` are registered in `.superman/ci/execution-profiles.json` (or with the agent's `--shard-weights`/cross-OS knobs if needed for the heaviest temporal shard).

**Glossary.** Updates **Corpus shard**, **Partition digest**, **Corpus lane**, and **Broad audit** (`GLOSSARY.md`) so **Corpus shard** and **Partition digest** cover D25 nightly corpus shards (`LEG_ORDER`, 2 waves of 3, `superman gate nightly-merge`, Ticket 98–99 receipt contract preserved) and D26 PR `g6-slow` whole-scope refresh and tightening shards (configurable `K`, optional `--shard-leg <leg|csv>` / `--shard-weights <csv>` in `.github/workflows/ci.yml`, `superman gate slow-merge`, and `superman merge-ready`); **Corpus lane** now includes the D26 PR whole-scope refresh and tightening path, and **Broad audit** no longer implies the product corpus lane is nightly-only.

| # | Ticket (D26) | Blocked by |
|---|---|---|
| 102 | PR `g6-slow` whole-scope shard execution (`slow-plan`, parameterized `lpt-blob-bytes/1`, `--mutation-shard` on `gate ci --gate G6 --mutation-lane slow`) | 99 |
| 104 | PR `g6-slow` fail-closed shard merge gate (`superman gate slow-merge`) | 102 |
| 105 | `merge-ready` Forge shard-job, `baseSha` profile/tool/tree, and `quality.shardMerge` verification | 102 |

Ticket `103` is reserved by the concurrent brought `test/gateCache.*.test.ts` speedup refactor PR (`ticket/superman-v0-103`, Q1 option `(2)`), so D26 tickets are numbered `102, 104, 105`. Workflow, runner-slot profile, transition-test, ADR 0015, and `WORKFLOW.md` activation lands in the separate protected-path follow-up `spec/superman-v0-corpus-sharding-activate` after tickets 98, 99, 102, 104, and 105 merge (or D25 nightly may activate standalone via `spec/superman-v0-nightly-corpus-activation` once tickets 98 and 99 merge).

## Round 9 — Decisions D27 and D28 (2026-12-21, cheaper baseline refreshes)

One AskUserQuestion dialog, asked 2026-12-21T22:58:17Z and answered 2026-12-21T22:59:56Z. Question and options verbatim:

**Question:** "A mutation baseline refresh needs two 4-hour runs because the measured score must exactly equal the recorded one. Should I draft a spec PR that changes this rule?"

- **Floor and narrower hash (Recommended):** "One run is enough when the score is at or above the recorded one, and tools like knip no longer trigger a refresh."
- **Floor only:** "One run is enough, but any lockfile or bootstrap.json change still triggers the 4-hour run, apart from two speed settings."
- **Keep the exact rule:** "Each refresh keeps needing two runs with nothing merged in between."

**André selected:** "Floor and narrower hash (Recommended)".

| # | What the selection decides | Effect |
|---|---|---|
| D27 | When a baseline refresh passes | The measured whole-scope score must be at or above the recorded one, so one whole-scope run is enough. Ticket 108 replaces D26's exact `proposed` comparison |
| D28 | Which changes move `qualityInputsHash` | Named inputs that cannot alter a mutant's result, such as the knip pin, no longer move the identity. Some knip bumps still do, through a lockfile entry that shares its package name with a kept one. Extends D24 |

### What the agent wrote and André did not

André's acts are the selection above and the answers at the end of this round (2026-12-22): the approval of tickets 108 and 109 and the acceptance of the agent's ten choices. Every mechanic below is the agent's own design for carrying the selection out; the PR description's `Agent's choices for review` lists it, and André accepted that list (spec §9.3 condition 6). Statements marked *(inferred)* were not verified in code or in a receipt; everything else was, at `b36bcaed`, and for tickets 99 and 102 at `d1cca515`.

**Follows PR #202 (`spec/superman-v0-architecture-resume`).** That PR took the `superman.bootstrap-quality/4` recipe out of ticket 72, its row in spec §14 and [architecture-restructuring.md](architecture-restructuring.md), and left it to a ticket of its own. That is ticket 109.

#### D27 — the floor

**What exactness protected.** A refresh PR types a score into `superman.ratchet.json`. Exact equality proved that the number came from the tree under review, in both directions: a number that is too high claims quality the tree lacks, and a number that is too low opens room for a later drop. A floor keeps the first proof by itself. The second needs a rule, because today nothing compares the proposed score with the approved one: a refresh may record any lower score as long as it cites a decision and measures equal.

**The rule.** `approved` is the score on the base, `recorded` the candidate's, `measured` the whole-scope result:

```text
refresh          passes when  measured >= recorded  and  recorded >= approved
lowering         passes when  measured >= recorded  and  measured < approved
                              and gap <= 0.10 points  and  André's decision to lower is cited
first baseline   passes when  measured >= recorded  and  gap <= 0.10 points
gap = measured - recorded
```

| Recorded score | Measured score | Result |
|---|---|---|
| At or above the approved score | At or above the recorded one | Pass, one whole-scope run |
| Any | Below the recorded one | Refused, as today |
| Below the approved score | At or above the approved score | Refused: nothing justifies a lower record |
| Below the approved score | Below the approved score, at most 0.10 points above the recorded one | Pass as a lowering, with André's decision to lower |
| Below the approved score | Below the approved score, more than 0.10 points above the recorded one | Refused |

- **No downward drift.** A record can fall only when the measured score is itself below the approved one, so repeated refreshes of an unchanged tree cannot walk it down.
- **How the 0.10 points are compared.** Both scores are JSON numbers, and in JavaScript `99.2 - 99.1 <= 0.10` is false. The gap is therefore compared as a whole number of millionths of a point: `Math.round((measured - recorded) * 1e6) <= 100_000`. One mutant is far larger than a millionth of a point, about 0.0016 points at 64,000 counted mutants, so rounding cannot hide one. `measured >= recorded` and `recorded >= approved` compare the numbers as they are.
- **A refresh keeps the approved score by default.** Its author does not need to know the result in advance. Raising the record is allowed, in a refresh or later through the existing whole-scope tightening path, but nobody has to do it.
- **What that costs.** The gap between the recorded and the real score can hide a later loss of the same size, for as long as nobody raises the record, and it has no upper limit. On 2026-12-12 the gap was 0.074 points, or about 24 of 32,153 mutants. The changed-line lane still judges every selected mutant, but it does not see unchanged lines, nodes that reach past a changed line, or a mutant that a disposition accepts. The whole-scope judgement is the only one for those.
- **Measured below recorded.** The refresh is refused. Then either tickets add the missing kills, or André decides a lowering. Both cost one more run. An agent never lowers a score on its own. The gate checks that a decision is cited, not what it says; the reviewer checks that it approves the lowering. A lowering exists only inside a refresh, as today: with an unchanged hash a lower score is refused.
- **Which receipts show the numbers.** The recorded, approved and measured scores, the gap, `Killed` and the total appear on a pass and on a refusal for the score, so nobody measures again to learn the number. On a single-leg run they also appear when a timeout replay fails after Stryker's report was read. A sharded run cannot promise that: `slow-merge` refuses a failed shard before it adds the counts (ticket 104). An unresolved critical case keeps its present receipt.
- **Mutant counts and per-file data.** The ratchet on `main` is the four-key record (`jscpdPct`, `mutationScore`, `qualityInputsHash`, `decision`) and holds neither; D27 adds neither. The counts stay in the receipt. If a versioned record (spec §5.3) later carries counts or per-file data, they are evidence of one named run and stay exact; only the score is a floor. Such a record needs `validateProfileReadBack` in `src/gates/qualityRecord.ts` changed first: it refuses a score that differs from the record's own counts by more than 0.01 points.
- **Unchanged.** Only a spec-kind PR may refresh, it must cite a decision, and the recorded identity must equal the computed one, all before Stryker starts. `jscpdPct` on a refresh stays exact, because G5 measures it in seconds. The nightly and tightening floors, the 0.01-point comparison for muex and cargo-mutants, and the retiring Deno twin's own comparison do not change.

**What the floor does not solve.** `main` accepts only up-to-date branches, so a merge to `main` during the run still forces a new run: one frozen run instead of two. D26's sharding is what shortens it. A run that dies before it has a score also still costs its time; see the next table.

**`main`'s true score is unknown.**

| Evidence | Whole-scope result |
|---|---|
| Record on `main`: 99.03298628659995, set by `40cb6c9b` (2026-12-12, 94 files) | 29,392 of 29,679 mutants killed *(inferred: the only fraction with a total from 20,000 to 40,000 that gives this score)* |
| Nightly run `49000333433`, 2026-12-12, `linux-arm64` | 99.10739277827885, 31,866 of 32,153: the last measured whole-scope score found |
| PR #91 and PR #148 | Carried the record forward to a new hash; each merged with all four checks failed. PR #148's `g6-slow` died in Stryker's dry run after 4 minutes |
| Nightlies of 2026-12-13, 12-14 and 12-18 | G6 died before a score on every leg whose receipt was read |
| PR #151, run `50658491704`, 2026-12-20 | Measured 90,766 mutants in 3h56m, then died on a timeout replay without a score. Ticket 106 (PR #193) has since fixed that replay |

The first floor refresh can therefore fail. The order that spends the fewest runs:

1. **Measure for free.** The first complete sharded nightly on `main` (tickets 98 and 99 plus their activation) reports the score and the counts even when it is below the floor. No refresh opens before it, unless one cannot wait.
2. **At or above 99.03298628659995:** nothing to do. The first refresh keeps the approved score and passes with one run, provided `linux-x64` agrees with the nightly.
3. **Below it:** André decides before the first refresh opens, either tickets for the listed survivors or a lowering. The lowering rides on that refresh, so it adds no run, unless the refresh then measures at or above the approved score: a lowering is refused there, and keeping the approved score needs another run.
4. **If a refresh cannot wait:** its own run is the measurement. If it fails on the score, step 3 follows at the cost of one more run.

#### D28 — the narrower identity

**Criterion.** An input stays when it can change which mutants are made or selected, which tests run against them, what those tests execute, or how the results are counted. An input leaves only when the first table names it; every other field, including one added later, stays. D24's two fields change timing, so they could in principle turn a slow kill into a timeout; D24 accepted that, and D28 does not reopen it.

**Two inputs that were never there.** Product source and test files are not in the identity today, and D28 does not add them. The identity names the measuring instrument, not the code under measurement: a ticket PR changes tests and cannot refresh the baseline. The changed-line lane and the nightly floor judge their effect. Deno is not in it either, although product tests start it; this record notes that gap and does not close it.

| Leaves | Why it cannot change a mutant's result |
|---|---|
| `tools.knip`, `knip.json` | Only G3 runs knip. No product test was found that does; ticket 109 proves it by running the suite without knip |
| `tools.c8` | Only the coverage collector (G2) loads it |
| `tools.trivy` | Only G11 runs it |
| `stages`, `requiredChecks`, `declarations`, `delegations`, `broadAudit` in `.superman/ci/bootstrap.json` | They say which gate runs where and which `n/a` is allowed. The Stryker run never reads them |
| `.superman/ci/mutation-dispositions.json` | A disposition changes the verdict on a mutant, never its status or the counts; the score is `100 * Killed / total` over raw statuses, so no disposition can raise it |
| `.superman/deno-bootstrap/{quality,replay}.ts` | CI's G6 runs `src/main.ts`, not the twin. No product test runs these two files; two tests hash them as part of the live identity (see the table of live reads below), and under `/4` they are no longer part of it. The critical campaign does run twin code, but fresh in every G6 run, and it never changes the score. If they stayed, Step C's deletion of the twin would force a whole-scope refresh by itself |
| `quality.mutation.concurrency`, Stryker's `timeoutFactor` | D24, now omitted instead of rewritten to `4` and `2` |
| Entries of `pnpm-lock.yaml` that only knip or c8 reach | See the projection below |

| Stays | Reason |
|---|---|
| `tools.node`, `tools.pnpm`, `.npmrc` | They run and install everything else |
| `tools.stryker`, `tools.vitest`, `stryker.config.json` (without `timeoutFactor`), `vitest.config.ts`, `vitest.config.stryker.ts` | They make, order, run and judge the mutants |
| `tools.typescript`, `tools.tsrs`, `tsconfig.json` | G6 refuses a report from another TypeScript version; tsrs embeds that same version and moves with it; the transform reads `tsconfig.json` *(inferred)* |
| `tools.coverageV8` | A peer of Vitest that moves with it |
| `tools.biome`, `biome.json`, `tools.archgate`, `tools.jscpd` | Product tests run the real binaries: `test/biome.plugin.process.test.ts`, `test/overlay-skills.test.ts`, `test/gate.jscpd.test.ts` |
| `.jscpd.json`, `quality.duplication` | They decide `jscpdPct`, which the same record holds. D27 and D28 do not change `minTokens` (50) or `minLines` (5) |
| `quality.mutation` without `concurrency`: scope, pull-request scope, selection, critical cases, `budget` | They select what is measured. `budget` only routes lanes, but existing tests use it as the control that a sibling field still moves the hash |
| `.superman/ci/critical-campaign.json`, `.superman/ci/coverage.json`, `quality.advisories`, `.gitignore`, `.ignore` | No effect on a mutant was found, but taking them out would have saved none of the ten moves below |
| Everything else in `pnpm-lock.yaml` | See the projection below |

**`pnpm-lock.yaml` can be projected, at a price.** Without a projection the knip pin cannot leave, because every knip bump edits this file.

- **Rule.** Start from every direct dependency except knip and c8, follow `dependencies` and `optionalDependencies`, and keep each entry reached. Also keep every other section of the file, pnpm's own first document, and each unreached entry whose package name also occurs among the reached ones, because pnpm may hoist either version.
- **Fail closed.** An unknown lockfile version, an unrecognised line, a missing target or a second importer hashes the whole file, as today. A format change then costs a refresh and never hides a change.
- **Checked with a scratch prototype on `b36bcaed`:** 300 of 389 entries stay and 89 leave. A changed knip, `oxc-parser`, `unbash`, c8 or `test-exclude` entry keeps the hash when nothing else changes with it; a changed zod, jiti, yaml, picomatch, `@oxc-project/types`, vite, `cross-spawn`, `@babel/core`, TypeScript, jscpd or archgate entry, or a changed setting, moves it.
- **Cost.** The product has no reader for this file, so ticket 109 writes a strict one for pnpm's 9.0 layout. None of the three first-parent lockfile changes since 2026-12-02 was a knip or c8 bump alone, so the projection saved none of the ten moves below; its gain lies in some future bumps. A security pin inside the test stack, such as vite in PR #148, still needs a refresh.
- **Some knip bumps still force a run.** Entries that share a package name with a kept one stay. knip brings jiti and yaml, and vite lists both as optional peers, so the lockfile resolves vite against them. knip's `oxc-parser` brings its own version of `@oxc-project/types`, and its `oxc-resolver` brings `@emnapi/core`, `@emnapi/runtime` and `@napi-rs/wasm-runtime`; rolldown uses all four names. A knip bump that brings a new `oxc-parser`, a new `oxc-resolver` with other versions of those three WebAssembly packages, or a new version of a shared package such as jiti, yaml or picomatch therefore moves the hash. In the scratch projection the bump from 6.43.0 to 6.56.0 (`2e829a53`), taken alone, would have moved it, through `@oxc-project/types@0.162.0` only. The bump from 6.56.0 to 6.56.2 in PR #151 would not; this simulated step is the only evidence that a knip bump gets cheaper.
- **Remaining risk.** A kept package could import something it does not declare and that only knip or c8 brings. Ticket 109 rules this out by running the product suite in a clone without knip and c8 that keeps jiti and yaml.

**Effect on real history.** Replaying both recipes over the 175 first-parent commits from `8be212f2` to `b36bcaed` (the prototype's `/3` value equals the recorded `449d50f3…`): the identity moved 10 times and would have moved 5 times. None of the five saved moves comes from a knip bump. Two of the five saved moves changed only dispositions among the inputs that matter (`18fb216b`, `b85c9e28`). Keeping dispositions in would leave 7 moves.

**What the narrower identity weakens.** Eight product tests read a leaving input from the live checkout:

| Test | Leaving inputs it reads |
|---|---|
| `test/gate.inventories.test.ts:1181` | `mutation-dispositions.json` and `bootstrap.json` |
| `test/effectiveConfig.test.ts:1499` | `bootstrap.json`, `knip.json`, `mutation-dispositions.json` and `pnpm-lock.yaml` |
| `test/gate.pathPolicy.test.ts:930` | The same four, from the commit at `HEAD`, through `evaluatePathPolicy` |
| `test/gate.mutationEngine.test.ts:1336` | `bootstrap.json` |
| `test/mergeReady.g13Required.test.ts:890` | `bootstrap.json` |
| `test/changeAware.gateScopes.test.ts:312` | `bootstrap.json` |
| `test/gate.ciParity.test.ts:2077` and `test/gate.qualityInputsIdentity.test.ts:84` | Every input of the hash, the two twin files included, because they recompute the live hash |

A mutant that only such a test kills could change its result with the live file while the hash stays the same. Ticket 109 therefore gives the first six a fixture case. The last two recompute the live hash and get none; instead, tests on fixture data must kill every mutant in the recipe and in the lockfile projection with those two excluded. Two more tests, `test/affected.tsProvider.test.ts:561` and `test/gate.comments.tsjs.test.ts:647`, read repository files but return early in a Stryker run, so they kill nothing there. Tests that read only a staying field, such as `tools.jscpd` or `tools.archgate`, are not affected.

G4 keeps checking the live policy files on spec-kind PRs. `/4` also applies to every other repository the CLI gates; the evidence that knip and c8 reach no product test covers this repository only.

**Transition: no whole-scope run.** The recipe's name changes from `superman.bootstrap-quality/3` to `/4`, so the hash moves once.

1. Ticket 109 adds `/4` beside `/3`. The gate accepts a recorded hash that equals either value for the tree. A ticket PR may tighten the ratchet but not change its hash, so the record stays `/3`: 0 runs.
2. `spec/superman-v0-quality-identity-rekey` writes the `/4` hash. This **re-key** needs no measurement when the tree's `/3` value still equals the approved hash, its `/4` value equals the recorded one, and both metrics are unchanged: together they prove that no input moved since the approval. 0 runs. It says nothing new about the score.
3. If a real refresh comes first, it records `/4` itself and the re-key is dropped. The only run is the refresh's own.

Receipts and the broad audit use the value of the recipe that the record names, and `/4` when there is no record. Otherwise a knip bump that keeps the `/4` value would invalidate an accepted audit although the record stays valid.

After the re-key the Deno twin, which knows only `/3`, refuses G5 and G6 on this repository *(inferred from its code)*. CI runs neither, and Step C deletes it. `/3` verification stays in the CLI, because another repository may still record a `/3` hash. The re-key should precede `spec/superman-v0-broad-audit`, because an accepted audit is tied to the hash.

#### Interaction with earlier decisions and open tickets

| Decision or ticket | Effect |
|---|---|
| D24 | Kept. `/4` omits the two fields D24 rewrites |
| D25, tickets 98 and 99 | No change. The nightly merge is already a floor, and it supplies `main`'s true score |
| D26, ticket 102 | No change to its text. `slow-plan` and the shards call the shared ratchet inspection, and `slow-plan` prints `mode=sharded-refresh` only for a proposed baseline or a tightening. Ticket 109 makes the inspection report a re-key as neither, so it prints `mode=single` |
| D26, ticket 104 | Landed as written (PR #200), with the exact `proposed` comparison. Ticket 108 comes after it and replaces that comparison |
| D26, ticket 105 | No change. By its text it checks `ratchetOk` and the counts, not equality of the score |
| Ticket 72 | Edits the same file as 108 and 109. Landing it first is preferred, but it is not a blocker. It changes neither the hash recipe nor `runWholeScopeRatchetVerification` |
| Ticket 113 | After Step C it removes the gates' reads of the twin's `quality.ts` and `replay.ts`. `/3` keeps its two fields, with the value `superman-cli`; `/4` has neither. By their texts 109 and 113 can land in either order, because 109's tests assert only the `/4` value for these two files |
| Step C | Needs one refresh. Under `/4` the deleted twin files, the stage lists and `knip.json` no longer move the hash, but `quality.mutation.critical`, `.superman/ci/critical-campaign.json`, `.superman/ci/coverage.json` and `.gitignore` do |
| Rest of PR #151 (tsrs, TypeScript, knip) | One refresh, because the tsrs and TypeScript pins stay in the hash. One run is enough only if it measures at least the recorded score; below it, more kills or a lowering cost another run. That refresh records `/4`, so the re-key is dropped. Like any first refresh, it waits for the first complete sharded nightly unless it cannot wait. The knip bump alone would need no run |

**Glossary.** Adds **Re-key** and states D27's floor under **Ratchet** (`GLOSSARY.md`).

| # | Ticket (D27, D28) | Blocked by |
|---|---|---|
| 108 | Baseline refresh passes at or above the recorded mutation score | 104 |
| 109 | Measurement identity `superman.bootstrap-quality/4` and the run-free re-key | 108 |

Ticket `107` is left free for a docs PR that is expected to use it.

**André's answers on tickets 108 and 109 and on the agent's choices.**

Asked 2026-12-22T05:59Z, answered 2026-12-22T06:26Z, in one dialog of the session that wrote this PR. Questions, options and selections are verbatim. A fourth question, on sharding, does not concern this PR and is not recorded here. There was no note.

**Tickets**

> Do you approve these two tickets and the places where they are tested?
>
> 108: One run per baseline refresh. A refresh passes when the measured score is at or above the recorded one. Lowering the record gets new limits. Receipts show the scores and counts.
> Kind: behavior. Blocked by: 104. Tested through: the G5 and G6 stages and the `slow-merge` command.
>
> 109: Narrower hash. Changes that cannot affect a mutant, such as some knip bumps, no longer force a run. A later spec PR switches this repository without a run.
> Kind: behavior. Blocked by: 108. Tested through: the hash on sample repositories and lockfiles, the G5 and G6 stages, `slow-plan`, `slow-merge`, the nightly stage's broad-audit check, and sample-data cases for six tests that read live files.
>
> - Approve both (Recommended): Both tickets go in as described, with these test places.
> - Approve 108 only: The hash stays; the PR is then reworked and shown again.
> - Change something: Say what should be different. The PR waits.
>
> Selected: Approve both (Recommended)

**Floor 1 to 4**

> The PR for cheaper baseline refreshes: you chose "Floor and narrower hash (Recommended)" on 2026-12-21, the agent chose these details. Do you accept items 1 to 4 of 10?
>
> Approved score = what main holds; recorded = what the refresh writes; measured = what the full run finds. Hash = fingerprint of the run's inputs; if it changes, a refresh is needed. D24 = Stryker's concurrency and timeoutFactor. Single-leg = run on one machine.
>
> 1. Score limits: a refresh never records less than the approved score, except as a lowering when the measured score is itself below the approved one; a lowering and a first baseline may record at most 0.10 points less than they measured, compared in millionths of a point. The gate checks only that a decision is cited; that it is André's approval of the lowering is checked by the reviewer alone.
> 2. No duty to raise the record: a refresh keeps the approved score, so the gap to the real score can hide a later loss of the same size until someone raises it, and that gap has no upper limit.
> 3. Receipts: the scores and counts appear on a pass, on a refusal for the score and, on single-leg runs only, on a failed timeout replay, while `jscpdPct` stays exact.
> 4. What leaves the hash: the knip, c8 and trivy pins, `knip.json`, the `stages`, `requiredChecks`, `declarations`, `delegations` and `broadAudit` fields of `bootstrap.json`, the Deno twin's `quality.ts` and `replay.ts`, D24's two speed settings, and the `pnpm-lock.yaml` entries that only knip or c8 reach. Entries that share a package name with a kept one stay. A knip bump that brings a new `oxc-parser`, a new `oxc-resolver` with other WebAssembly packages, or a new version of a shared package such as jiti, yaml or picomatch therefore still forces a run: 6.43.0 to 6.56.0 would have, 6.56.0 to 6.56.2 would not. The option André chose did not mention that.
>
> - Accept 1 to 4 (Recommended): With items 5 to 10 accepted too, the PR opens after PR #202, once the full local gate has passed.
> - Change something: Name the items; the PR waits and you get a new list.
> - Do not accept: The PR stays unmerged until the list is reworked.
>
> Selected: Accept 1 to 4 (Recommended)

**Floor 5 to 10**

> The same list, items 5 to 10 of 10. Do you accept them?
>
> /3 and /4 = today's and the new hash recipe. Re-key = a PR that swaps the recorded hash without a run. Deno twin = the old second copy of the gates; Step C deletes it.
>
> 5. `mutation-dispositions.json` leaves too: it changes the verdict on a mutant but never the score, and keeping it in would leave 7 instead of 5 of the last 10 hash moves.
> 6. What stays: everything else, unknown fields included, and the whole lockfile whenever the new strict reader does not recognise it.
> 7. Scope of `/4`: it applies to every repository the CLI gates, although the evidence that knip and c8 reach no product test covers this one only.
> 8. Move to `/4`: new refreshes and first baselines record `/4`, and a new `/3` one is refused; existing `/3` records stay valid, receipts and the broad audit follow the recipe that the record names (`/4` when there is no record), and a re-key PR switches this repository without a run, before the broad audit is activated. The re-key needs a cited decision and no change to any `/3` input, the score or `jscpdPct`; it confirms no score; and after it the Deno twin refuses G5 and G6 locally until Step C deletes the twin.
> 9. Tests: eight product tests read a leaving input from the live checkout. Six get a fixture case. The other two recompute the live hash and get none; tests on fixture data must kill every mutant in the recipe and the projection without them. Three proofs run in scratch clones.
> 10. Tickets and order: 108 (blocked by 104) and 109 (blocked by 108) take `/4` over from ticket 72 and preferably land after it; number 107 is left free for a docs PR. The first refresh waits for the first complete sharded nightly, which measures `main`'s true score at no extra cost, unless a refresh cannot wait; the rest of PR #151 waits with it.
>
> - Accept 5 to 10 (Recommended): With items 1 to 4 accepted too, the PR merges when its checks and both reviews are green.
> - Change something: Name the items; the PR waits and you get a new list.
> - Do not accept: The PR stays unmerged until the list is reworked.
>
> Selected: Accept 5 to 10 (Recommended)

## Round 9 — D25 nightly shard-count retune K=6 → K=12 (2026-12-27, ticket 143, spec PR `spec/superman-v0-nightly-k12`)

**Evidence (run 52005935716, 2026-12-26, head `079f3225`, the first sharded nightly after the D25/D26 activation):** wave-0 shards 0 (`darwin-arm64`) and 2 (`linux-arm64`) failed with `G6: Stryker run failed: spawn pnpm ETIMEDOUT (ETIMEDOUT)` — `src/exec.ts` sets `ETIMEDOUT` when the gate's own `timeoutMs` fires, and each shard's Stryker timeout is `min(cap, remaining aggregate budget)` against the 50-minute `NIGHTLY_SHARD_STRYKER_MS` internal deadline inside D19's unchanged 60-minute job cap. Shard 1 (`linux-x64`) passed at `elapsedMs` 2,901,681 of the 3,000,000 deadline (96.7%; `mutationBudget.targetMs` 1,800,000 exceeded by 1,101,681). Shard 0 completed its main run (13,271 mutants) plus replays and then spawned a final 1-file/2-mutant run with ~40 s of budget left, which the deadline killed. Shard 2's main run alone (36 files, 19,310 mutants) was killed at the deadline after 2,980,502 ms with `counts: null`. The `lpt-blob-bytes/1` partitioner balanced Git blob bytes exactly (593,101–593,155 bytes per wave-0 shard) but not mutant density: the same-byte shards carried 13,271 / 13,667 / 19,310 mutants (22.4 / 23.0 / 32.6 mutants per kB). At the measured ~205 ms per mutant, the K=6 average load (~15.4k mutants per shard over the grown 215-file / ~92k-mutant corpus) needs ~53 minutes of candidate run alone — over the 50-minute deadline before controls, critical cases and replays — so no internal deadline below the 60-minute cap can make K=6 green. D25's configuration-surface decision places shard parameters solely in `.github/workflows/ci.yml` CLI flags, and D26 already treats `K` as tunable ci.yml configuration (default `K=12`); the K=6 shape rested on a projected ~10.2k mutants per shard that the grown corpus falsified.

**Retune (ticket 143):** the nightly corpus shard count in `.github/workflows/ci.yml` moves from `K=6` (two sequential waves of three) to `K=12` (four sequential waves of three: `nightly-g6-shard` 0–2, `nightly-g6-shard-wave-1` 3–5, `nightly-g6-shard-wave-2` 6–8, `nightly-g6-shard-wave-3` 9–11), keeping every other D25 mechanic unchanged — same `lpt-blob-bytes/1` partitioner, same fixed `i % 3` leg mapping and `floor(i / 3)` wave metadata, same 60-minute job cap, same 50-minute internal deadline, same partial receipts, same fail-closed `nightly-corpus-merge` (now `--expected-shards 12` needing all four waves). At K=12 each shard carries ~296.6k bytes (~7.7k mutants average; ~9.7k even at the worst observed 32.6 mutants/kB density), projecting ~33–40 minutes per shard including overhead — inside the unchanged deadline with margin, one shard per leg at a time as before. `.superman/ci/execution-profiles.json` shard-profile job lists and `profileHash` values, `.superman/ci/ci-workflow.test.ts`, WORKFLOW.md, `docs/adr/0015`, GLOSSARY.md and this note carry the retune; no `src/` change was needed (the partitioner, deadline constants, merge gate and CLI already accept any `K`). A separate candidate-side hardening (refusing to spawn a Stryker run whose remaining budget cannot cover a minimum viable run, so budget exhaustion flushes an honest deadline receipt instead of a killed-run `ETIMEDOUT`) remains out of scope.

## Round 10 — PR slow-shard and dry-run budget retune (tickets 167, 169 and 170, spec PR `spec/superman-v0-mutation-budget-retune`)

**Evidence (run 52280619911, Step C PR #279 head `22ad7d2b`):** the Step C whole-scope baseline refresh exceeded both runtime budgets on loaded self-hosted runners. On the bootstrap legs Stryker's own `dryRunTimeoutMinutes: 10` fired before `DRY_RUN_COUNT_MS`, failing `G6: Stryker dry run failed ... Initial test run timed out!` (macOS/ARM attempt 1, x64 both attempts; ARM passed just under the limit on attempt 2). On the PR `g6-slow-shard` matrix seven of eight shards failed at the 45-minute `SLOW_SHARD_STRYKER_MS` deadline (`G6: Stryker run failed: spawn pnpm ETIMEDOUT`, e.g. shard 0 11:49:07Z→12:34:10Z); the one earlier success took 40m20s (run `52244436517`, shard 2). A first retune (ticket 167, PR #299) raised `DRY_RUN_COUNT_MS` to 960,000 ms and `SLOW_SHARD_STRYKER_MS` to 3,300,000 ms (55 min) while keeping the 60-minute cap. PR #300 run 52341290295 still exceeded both: ubuntu-24.04 x64 hit the 15-minute Stryker dry-run timeout while shards ran concurrently, and 55-minute shard deadlines cancelled loaded shards (e.g. shard 5 17:10:18Z→18:06:32Z). PR #300 run 52373632257 then measured whole-scope shards taking ~75–76 minutes under current runner load (shard 0 passed just under 75 minutes; shards 4 and 7 hit the 75-minute deadline at ~76 minutes).

**Retune (tickets 167/169/170 + PR #301 + PR #303 + PR #304 + this spec PR):** ticket 169 (PR #302) raised `DRY_RUN_COUNT_MS` to `1_260_000` (21 min) and set `SLOW_SHARD_STRYKER_MS` to `4_500_000` (75 min) and `SLOW_SHARD_JOB_CAP_MS` to `5_400_000` (90 min); PR #301 raised `.github/workflows/ci.yml` `g6-slow-shard` `timeout-minutes` 60→90 first, and ticket 170 (PR #304) then raised `SLOW_SHARD_STRYKER_MS` to `7_200_000` (120 min) and `SLOW_SHARD_JOB_CAP_MS` to `8_100_000` (135 min) in `src/gates/mutationShard.ts` after PR #303 raised the deployed `g6-slow-shard` `timeout-minutes` 90→135, so the deployed and modeled 135-minute cap match and the 120-minute internal deadline keeps the 15-minute flush margin; slow-merge validation accepts the 135-minute slow cap while nightly merge keeps its 60-minute cap. This spec PR raises `stryker.config.json` `dryRunTimeoutMinutes` from 10 to 20 and pins `DRY_RUN_COUNT_MS` 1,260,000 with a 20-minute minimum in `.superman/ci/mutation-budget.test.ts`; 1,200,000 ms < 1,260,000 ms keeps Stryker's clean timeout strictly below the gate budget with the same one-minute margin as before. The retiring `.superman/deno-bootstrap/quality.ts` twin's `DRY_RUN_COUNT_MS` and its parity pins are aligned to 1,260,000 too while that twin still exists (Step C deletes it). Every other constant, verdict, scope and routing rule is unchanged; documentation in spec.md, WORKFLOW.md and docs/adr/0015 is aligned to the 20/21-minute dry-run budgets and 120/135-minute shard deadline/cap. Because `stryker.config.json` is a `qualityInputsHash` input, this PR refreshes the recorded hash to the measured recipe-4 value for this tree and cites this decision.

## Round 11 — PR `g6-slow-shard` x64 concurrency cap (2026-12-29, spec PR `spec/superman-v0-g6-slow-x64-cap`)

**Evidence:** over 24h on 29 Dec 2026, `g6-slow` used 2,859 of 3,971 minutes (72%) on `r3dlex-linux-x64-1..4`; other repositories' jobs waited p95 ~80 min, max 135 min; 121 Superman jobs were cancelled while queued. Step C refresh runs `52280619911` and `52441416522` started `K=8` shards against that four-runner live set. On `52280619911`, seven shards failed with `G6: Stryker run failed: spawn pnpm ETIMEDOUT` at the then-current internal deadline; `src/exec.ts` sets `ETIMEDOUT` when the gate's own Stryker `timeoutMs` fires. Tickets 167/169/170 and `spec/superman-v0-mutation-budget-retune` already raised the dry-run and shard budgets; this round does not retune them again.

**Decision (André, 2026-12-29):** keep required mutation on the approved `r3dlex-org` Linux x64 profiles and cap `.github/workflows/ci.yml` `g6-slow-shard` at `strategy.max-parallel: 2`. One pull request then occupies at most two of the four observed live x64 runners, leaving room for `bootstrap (ubuntu-24.04)`, other Superman x64 jobs, and other repositories. Nightly already runs one Linux x64 corpus shard per wave. GCP Cloud Run overflow (`gcp-x64` / `gcp-x64-run`) is not activated: spec §8.6 keeps overflow advisory and inactive until the operator inventory, tickets 157 and 158, and a one-lane activation PR; `r3dlex/github-runners-for-repo` `docs/ci-standard.md` records that the fleet → Cloud Run AMD64 chain is not implemented and forbids adding `gcp-x64-run` to generic primary labels. GitHub-hosted runners are not used for this load.

## Round 12 — PR slow-shard concurrency raise (spec PR `spec/superman-v0-g6-slow-x64-six`)

**Decision (André, 2027-01-02, 15:45 Berlin):** raise `.github/workflows/ci.yml` `g6-slow-shard` from `strategy.max-parallel: 2` to `strategy.max-parallel: 6`. Eight native Linux runners are available to the shard pool; six may run shards in parallel, reducing an eight-shard pull-request run from four waves to two while leaving two runners free for bootstrap and other repositories. `K=8`, required check names, execution profiles, mutation budgets, nightly scheduling, and GCP overflow activation are unchanged. This supersedes Round 11's concurrency cap for current pull-request scheduling; Round 11 remains unchanged as historical evidence.
