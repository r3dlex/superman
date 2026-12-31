# 178: G11 split scope with a reviewed n/a for unsupported lockfiles

**What to build:** Today `runG11Trivy` refuses without `pnpm-lock.yaml` before consulting any delegation (`41be322:src/gates/directGates.ts:672`). After this ticket, for a repository with no lockfile Trivy supports (Deno-only today), the vulnerable-dependency scan is an explicit reviewed `n/a` declared per gate, stage and leg with a reason, while the Trivy secret and misconfiguration scans remain mandatory (spec §5.4 G11 row and *G11 split-scope amendment*). Any future Deno scanner or SBOM support is its own spec. The row flags — never silently overrides — the contradiction of ADR 0009 (Biome and Trivy are blocking gates) in its vulnerable-dependency dimension for such repositories, and records that it is worth reopening because the secret and misconfiguration scans stay mandatory and the `n/a` is reviewed, never silent (decision D4).

**Why this ticket exists:** a Deno-only repository has no `pnpm-lock.yaml`, so G11 refuses before any scan runs and cannot produce the reviewed split outcome ([deno-only-gate-decisions.md](../deno-only-gate-decisions.md), D4).

**Scope boundary:** `runG11Trivy` in `src/gates/directGates.ts`, the split-scope declaration handling and shared policy predicate (`src/gates/qualityPolicy.ts` and the gate runner), `src/mergeReady/qualityAccounting.ts`, `src/mergeReady/executionIdentities.ts`, `src/gates/mutationShardMerge.ts`, and their tests. Unchanged: the secret and misconfiguration scans' mandatory HIGH/CRITICAL failure, the linux-x64 native leg and its per-leg delegation declarations, and all protected paths.

Citations name `main` at `41be322`, because in this ticket's own PR G8 checks a citation without a commit against the changed tree.

**Blocked by:** none

**Status:** ready-for-agent

**Kind:** behavior

**Protected-path follow-up:** None.

- [ ] Red-first exported-function unit test of `runG11Trivy` (`41be322:src/gates/directGates.ts:672`) proves the new refusal order: a repository with no supported lockfile no longer refuses before delegation; the vulnerable-dependency scan reports the reviewed declared `n/a` with a reason while the secret and misconfiguration scans still run and can fail; red on base.
- [ ] Red-first test at the §16 Deno-only repository fixture seam: `superman gate pre-pr` and `ci` with fake `trivy` first on `PATH` assert exit code and receipt JSON naming the declared `n/a` per gate, stage and leg.
- [ ] An undeclared `n/a` still fails, and the secret and misconfiguration scans remain mandatory and fail closed on HIGH/CRITICAL.
- [ ] Red-first tests prove the split-scope `n/a` is accepted end-to-end: `merge-ready` quality accounting accepts the declared `n/a` for the matching run-local leg while preserving delegated-leg checks; execution-identity and mutation-shard validation still require and validate the Trivy tool pin because the secret and misconfiguration scans ran; an undeclared or wrong-leg `n/a` fails.
- [ ] G9 red–green replay fails on the approved base and passes on the candidate, and all mutants on the changed lines are killed.
- [ ] Zero new prose comments are introduced (G13 passes cleanly) and no protected path is modified.
- [ ] `superman gate pre-commit` passes cleanly.
