# 99: Nightly corpus fail-closed merge gate (`superman gate nightly-merge`)

**What to build:** Implement fail-closed shard receipt verification, aggregation, and single aggregate `gate.nightly` receipt emission for decision D25 (spec §5.4):

1. **Shard merge verifier and aggregator (`src/gates/mutationShardMerge.ts`):**
   - Load all shard receipts from `--shards <dir>` and verify every shard index `0..K-1` (for `--expected-shards <K>`) is present with no missing, duplicate, extra, cancelled, or failed shard.
   - Verify every shard receipt carries identical `evaluatedSha`, `headSha`, `baseSha`, `testedMergeSha`, and identical `executionIdentity.runId`.
   - Verify execution/runtime identity profiles and pinned tool versions on every shard receipt.
   - Verify `inputIntegrity` passed on every shard receipt.
   - Recompute `partitionDigest` independently from `evaluatedSha`'s Git tree via `lpt-blob-bytes/1` (`src/gates/mutationShard.ts`) and verify every shard's recorded `partitionDigest` matches.
   - Verify the exact disjoint union of all shards' `ownedFiles` equals the declared product scope `S` (`src/**/*.ts` excluding `**/*.test.ts`).
   - Verify zero invalidating outcomes (e.g., `CompileError`, `RuntimeError`, missing/stale report, partial truncation) and zero unresolved critical acceptance failures across all shards.
   - Sum exact integer counts across shards (`Killed`, `Survived`, `NoCoverage`, `Timeout`, `excluded`, `totalMutants`) and compute the conservative aggregate score `mutationScore = 100 * sum(Killed) / sum(totalMutants)`.
   - Judge the product-scope aggregate score against the `superman.ratchet.json` floor (the separate broad audit owns its broader floor) and emit ONE `gate.nightly` aggregate receipt at `--receipt <path>`.
   - Fail closed as incomplete evidence on any missing, cancelled, failed, or mismatched shard.
2. **CLI entrypoint (`src/cli.ts`):**
   - Wire `superman gate nightly-merge --shards <dir> --expected-shards <K> --receipt <path>` with strict argument validation and fail-closed exit codes.

**Why this ticket exists:** Partial corpus shards (`satisfiesFullBar: false`, ticket 98) cannot satisfy the whole-scope nightly corpus contract on their own. Without a fail-closed merge command that independently recomputes the partition from `evaluatedSha`, verifies cross-shard provenance and completeness, and judges exact summed counts against `superman.ratchet.json`, a missing, cancelled, stale, or substituted shard could silently pass nightly.

**Scope boundary:** New `src/gates/mutationShardMerge.ts`, CLI command wiring in `src/cli.ts`, and tests in `test/gate.mutationShardMerge.test.ts` and `test/receipt.ci.test.ts`. Broad audit, PR `g6-slow`, `.superman/**`, `.github/workflows/ci.yml`, and `.superman/deno-bootstrap/quality.ts` are untouched.

**Blocked by:** 98

**Status:** resolved

**Kind:** behavior

**Protected-path follow-up:** `spec/superman-v0-nightly-corpus-activation` — adds the `nightly-corpus-merge` job consuming shard artifacts from `nightly-g6-shard` in `.github/workflows/ci.yml`, matching `.superman/ci/execution-profiles.json` entries with recomputed `profileHash`, and `WORKFLOW.md`, landing after tickets 98 and 99 and `spec/superman-v0-ci-contract-tests` merge (the last since 2026-12-22, because that PR moves the test of all `ci.yml` jobs that this one then edits).

- [ ] Red-first tests in `test/gate.mutationShardMerge.test.ts` cover: complete `K`-shard pass with exact summed integer counts and conservative `mutationScore`; refusal of missing, duplicate, extra, cancelled, and failed shards; wrong `evaluatedSha`, `executionIdentity.runId`, `headSha`/`baseSha`/`testedMergeSha`, execution/runtime profile or tool-pin, `partitionDigest`, and `inputIntegrity`; `ownedFiles` overlap, omission, or extra file; invalidating `CompileError`/`RuntimeError`/missing-or-stale-report/truncation outcomes and unresolved critical survivor/failure; below-ratchet aggregate; strict CLI argument validation and exit codes; and valid `gate.nightly` aggregate receipt schema write.
- [ ] Tests in `test/receipt.ci.test.ts` validate the emitted `gate.nightly` aggregate receipt against the receipt schema contract.
- [ ] Zero new prose comments are introduced (G13 passes cleanly) and no `.superman/**` or workflow files are modified.
- [ ] `superman gate pre-commit` passes cleanly.
