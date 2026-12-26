# 141: Stamp `stage: "nightly"` on sharded nightly G6 receipts

**What to build:** When `superman gate nightly --gate G6 --mutation-shard <i>/<K>` runs a nightly corpus shard (`options.stage === "nightly"`, `options.gate === "G6"`, and `options.mutationShard` is set), `evaluateQualityDriver` in `b6f4aebf:src/gates/gateRunner.ts:397` currently sets `stage: scopedCi ? "ci" : options.gate ? "scoped" : options.stage`, stamping `stage: "scoped"` alongside `kind: "gate.nightly"`. In `superman gate nightly-merge`, `validateShardBasic` (`b6f4aebf:src/gates/mutationShardMerge.ts:954`) requires `receipt.kind === "gate.nightly" && receipt.stage === "nightly"` and rejects every such nightly corpus shard receipt with `shard <i> must be a gate.nightly nightly shard receipt`. Stamp `stage: "nightly"` (`options.stage`) when a sharded nightly G6 run executes (`options.gate === "G6" && Boolean(options.mutationShard)`), while preserving `stage: "ci"` for scoped `ci` runs, `stage: "scoped"` for unsharded `--gate` runs on `nightly` and `pre-pr` as well as non-`G6` `--gate` runs on `nightly`, and `stage: options.stage` for unscoped runs. Keep `feedback: "partial"`, `satisfiesFullBar: false`, `scope: ["G6"]`, and all Ticket 72 critical-campaign anchors unchanged.

**Why this ticket exists:** The `nightly-g6-shard` matrix job invokes `superman gate nightly --gate G6 --mutation-shard <i>/<K>`, so `options.gate` is `"G6"`. Because `evaluateQualityDriver` maps any non-`ci` `options.gate` run to `stage: "scoped"`, `superman gate nightly-merge` refuses 100% of real nightly corpus shard receipts at `validateShardBasic`. Existing CLI and runner tests exercised either `gate nightly --mutation-shard` without `--gate G6` or checked `receipt.kind` without asserting `receipt.stage` or feeding the emitted shard receipts into `runNightlyMerge`.

**Scope boundary:** `src/gates/gateRunner.ts`, `test/gate.runner.unit.test.ts`, and this brought ticket file. `src/gates/mutationShardMerge.ts`, Ticket 72 critical-campaign anchors, and all protected paths remain untouched.

**Blocked by:** 98, 99

**Status:** resolved

**Kind:** behavior

**Protected-path follow-up:** None.

- [ ] Red-first test in `test/gate.runner.unit.test.ts` proves `runStageGate({ stage: "nightly", gate: "G6", mutationShard: { shardIndex, shardCount: 3 }, ... })` writes a receipt with `kind: "gate.nightly"`, `stage: "nightly"`, `scope: ["G6"]`, `feedback: "partial"`, `satisfiesFullBar: false`, and `verdict: "pass"`, and proves the counterparts on the same expression stay unchanged (unsharded `nightly` with `gate: "G6"` keeps `stage: "scoped"`, `nightly` with `gate: "G11"` and `mutationShard` keeps `stage: "scoped"`, unscoped `nightly` keeps `stage: "nightly"`, scoped `pre-pr` with `gate: "G6"` keeps `stage: "scoped"`, and scoped `ci` with `gate: "G7"` keeps `stage: "ci"`).
- [ ] Red-first seam test in `test/gate.runner.unit.test.ts` proves shard receipts emitted by `runStageGate({ stage: "nightly", gate: "G6", mutationShard: { shardIndex: i, shardCount: 3 }, ... })` across all three corpus shards `0..2` pass `runNightlyMerge` validation cleanly without `must be a gate.nightly nightly shard receipt` rejection and produce a passing aggregate `gate.nightly` receipt.
- [ ] G9 red–green replay fails with assertion errors on `b6f4aebf` and passes on the candidate, and all mutants on the changed line of `src/gates/gateRunner.ts` are killed.
- [ ] All 11 Ticket 72 critical-campaign anchors remain unchanged and unique in their files, zero prose comments or inline suppressions are introduced, and no protected path is modified.
- [ ] `superman gate pre-commit` passes cleanly.
