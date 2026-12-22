# 98: Nightly corpus shard execution (`lpt-blob-bytes/1` partitioner and `--mutation-shard <i>/<K>`)

**What to build:** Implement deterministic nightly corpus shard partitioning and partial-shard execution for decision D25 (spec §5.4):

1. **Deterministic `lpt-blob-bytes/1` partitioner (`src/gates/mutationShard.ts`):**
   - Pure function of `evaluatedSha`'s Git tree and declared product scope `S` (`src/**/*.ts` excluding `**/*.test.ts`, sorted).
   - Read Git blob byte sizes at `evaluatedSha`, sort files by Git blob byte size descending then path ascending.
   - Pre-assign the few files carrying `"kind": "temporal"` entries in `.superman/ci/mutation-dispositions.json` first via LPT so serial timeout replays do not cluster on one shard.
   - Assign remaining files sequentially to the shard minimizing `assignedBytes / shardWeight` (uniform weights, deterministic tie-break on smallest shard index).
   - Assign shard index `i` (`0..K-1`) to leg `LEG_ORDER[i mod 3]` in wave `floor(i / 3)`, where `LEG_ORDER = ["darwin-arm64","linux-x64","linux-arm64"]` is the fixed ci.yml matrix platform order; for `K=6`, wave 0 is shards 0–2 on darwin-arm64, linux-x64, linux-arm64 and wave 1 is shards 3–5 on the same legs.
   - Re-sort each shard's `ownedFiles` lexicographically.
   - Compute `partitionDigest = sha256(canonicalJson({algorithm: "lpt-blob-bytes/1", evaluatedSha, scope, shards:[{id, leg, files}]}))` where `scope` is the sorted path array `S`, `id` is ascending `0..K-1`, `leg` is the fixed assigned leg, and `files` is lexicographically sorted.
2. **CLI flag `--mutation-shard <i>/<K>` and gate wiring (`src/cli.ts`, `src/gates/gateRunner.ts`, `src/gates/stageQuality.ts`, `src/gates/stageMutation.ts`):**
   - Accept `--mutation-shard <i>/<K>` only on `superman gate nightly`.
   - Refuse `--mutation-shard` on `pre-commit`, `pre-pr`, and `ci`, and refuse invalid `i`/`K` values (non-integers, malformed syntax, `K < 1`, `i < 0`, `i >= K`).
   - Thread validated shard parameters through `gateRunner.ts`, `stageQuality.ts`, and `stageMutation.ts`.
3. **Nightly corpus shard execution and partial receipt semantics (`src/gates/stageMutation.ts`):**
   - Skip the redundant `--dryRunOnly` pre-count on nightly shard runs (nightly does not route to `g6-slow`) and verify mutant discovery directly from the measured Stryker report.
   - Enforce an internal shard deadline strictly below the 60-minute job cap so partial shard receipts flush before runner cancellation.
   - Run Stryker only on the shard's `ownedFiles`, list all non-owned declared scope files in `notMeasured`, and run all 8 fresh critical acceptance cases natively.
   - Emit partial shard receipts carrying `quality.shard` (`{shardIndex, shardCount, partitionDigest, ownedFiles, notMeasured, counts, ...}`) and `satisfiesFullBar: false`.
   - Never compare a partial shard receipt against the whole-repo `superman.ratchet.json` floor (aggregate judgment belongs to `superman gate nightly-merge` in ticket 99).

**Why this ticket exists:** Every nightly since D19's 60-minute cap landed on 2026-12-14 has failed: the last completed ARM corpus run `49000333433` (2026-12-12) took `wallMs` 7,041,528 (117 min) for 102 files / 32,153 mutants (~half of 2026-12-19's 181 files / 86,294 mutants), nightly `50462054716` (2026-12-19) cancelled all three legs at 60m25s with no receipt, and a 1/3 shard at concurrency 8 is estimated at 67–105 min per leg while `c=16` regresses +43% on a 10-core Apple M5. Sharding into `K=6` deterministic disjoint exhaustive corpus shards (~31 files / ~10.2k scored mutants each, projected ≤55 min per job at concurrency 8) preserves D19's 60-minute fail-closed job cap without editing `.superman/ci/bootstrap.json` or moving `qualityInputsHash`.

**Scope boundary:** New `src/gates/mutationShard.ts`, wiring in `src/cli.ts`, `src/gates/gateRunner.ts`, `src/gates/stageQuality.ts`, and `src/gates/stageMutation.ts`, plus unit/integration tests in `test/gate.mutationShard.test.ts`, `test/gate.stageMutation.test.ts`, `test/cli.test.ts`, and `test/gate.runner.test.ts`. Broad audit, PR `g6-slow`, `.superman/**` (including `.superman/ci/bootstrap.json` and `.superman/deno-bootstrap/quality.ts`, retired by ticket 72), and `.github/workflows/ci.yml` are untouched.

**Blocked by:** spec/superman-v0-nightly-corpus-sharding

**Status:** resolved

**Kind:** behavior

**Protected-path follow-up:** `spec/superman-v0-nightly-corpus-activation` — dedicated `nightly-g6-shard` matrix (`K=6` in two sequential waves of three) plus `nightly-corpus-merge` job in `.github/workflows/ci.yml`, matching `.superman/ci/execution-profiles.json` entries with recomputed `profileHash`, and `WORKFLOW.md`, landing after tickets 98 and 99 and `spec/superman-v0-ci-contract-tests` merge (the last since 2026-12-22, because that PR moves the test of all `ci.yml` jobs that this one then edits).

- [ ] Red-first tests in `test/gate.mutationShard.test.ts` prove `lpt-blob-bytes/1` determinism, exact disjoint union over declared scope `S`, byte balance, `"kind": "temporal"` file spread across shards before general LPT assignment, fixed shard-index→leg/wave mapping (`i % 3`, `floor(i / 3)`) and `K=6` two-wave partition, `partitionDigest` stability over ascending `id`, assigned `leg`, and sorted `files`, and lexicographic `ownedFiles` ordering.
- [ ] Red-first tests in `test/gate.stageMutation.test.ts` prove shard execution runs Stryker only on `ownedFiles` with non-owned scope files in `notMeasured`, skips `--dryRunOnly` on nightly shard runs and verifies discovery from the measured report, flushes receipts on an internal shard deadline strictly below 60 minutes, runs all 8 fresh critical acceptance cases natively per shard and fails on any critical-case failure, sets `quality.shard` and `satisfiesFullBar: false`, and skips whole-repo `superman.ratchet.json` floor comparison on partial shards.
- [ ] Red-first tests in `test/cli.test.ts` and `test/gate.runner.test.ts` prove `--mutation-shard <i>/<K>` is accepted on `gate nightly` and refused on `pre-commit`, `pre-pr`, `ci`, and for malformed or out-of-range `i`/`K`.
- [ ] Zero new prose comments are introduced (G13 passes cleanly) and no `.superman/**` or workflow files are modified.
- [ ] `superman gate pre-commit` passes cleanly.
