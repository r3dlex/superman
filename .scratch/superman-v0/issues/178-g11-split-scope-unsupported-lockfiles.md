# 178: G11 fallback dependency audit for repositories without a Trivy-supported lockfile

**What to build:** Today `runG11Trivy` refuses without `pnpm-lock.yaml` before consulting any delegation (`41be322:src/gates/directGates.ts:672`). After this ticket, for a repository with no lockfile Trivy supports (Deno-only today), `runG11Trivy` does not refuse up front and does not report a vulnerable-dependency `n/a` while dependency evidence exists: the Trivy secret and misconfiguration scans remain mandatory, and the vulnerable-dependency dimension runs the pinned Deno 2.9.9 fallback audit `deno audit --frozen-lockfile --level=high`. The [deno audit docs](https://docs.deno.com/runtime/reference/cli/audit/) state that it reads the project's lock file and that `--lock` defaults to `./deno.lock`; the [Deno 2.6 release notes](https://deno.com/blog/v2.6#security-auditing-with-deno-audit) record `deno audit` auditing JSR and npm dependencies against the GitHub CVE database. High and critical findings block; missing or wrong-version Deno, missing or out-of-date lock or manifest evidence, registry or network errors, nonzero exit or missing audit evidence fail closed. Ignore flags (`--ignore`, `--ignore-unfixable`, `--ignore-registry-errors`) are waivers and are never passed. A reviewed vulnerable-dependency `n/a` is allowed only when no dependency manifest or lock of any kind exists, declared per gate, stage and leg with a reason in `bootstrap.json`. This resolves the earlier contradiction of ADR 0009 (Biome and Trivy are blocking gates) by keeping vulnerable dependencies audited and blocking; any additional ecosystem fallback scanner or broader SBOM support is its own spec (amended D4, André 31 December 2026).

**Why this ticket exists:** a Deno-only repository has no `pnpm-lock.yaml`, so G11 refuses before any scan runs and cannot produce the reviewed split outcome ([deno-only-gate-decisions.md](../deno-only-gate-decisions.md), D4). The `31 December 2026` amendment requires a concrete fail-closed fallback audit instead of a vulnerable-dependency `n/a` whenever dependency manifest or lock evidence exists.

**Scope boundary:** `runG11Trivy` in `src/gates/directGates.ts`, the fallback audit invocation and evidence plus shared policy predicate (`src/gates/qualityPolicy.ts` and the gate runner), `src/mergeReady/qualityAccounting.ts`, `src/mergeReady/executionIdentities.ts`, `src/gates/mutationShardMerge.ts`, and their tests. Unchanged: the Trivy secret and misconfiguration scans' mandatory HIGH/CRITICAL failure, no `.trivyignore`, the linux-x64 native leg and its per-leg delegation declarations, and all protected paths. The fallback uses the pinned Deno 2.9.9 runtime already in `superman.lock.json`; no new npm or JSR dependency is added.

Citations name `main` at `41be322`, because in this ticket's own PR G8 checks a citation without a commit against the changed tree.

**Blocked by:** none

**Status:** ready-for-agent

**Kind:** behavior

**Protected-path follow-up:** None.

- [ ] Red-first exported-function unit test of `runG11Trivy` (`41be322:src/gates/directGates.ts:672`) proves the new refusal order: a repository with no supported lockfile no longer refuses before delegation or reports a vulnerable-dependency `n/a` while dependency evidence exists; the secret and misconfiguration scans still run and can fail; the pinned Deno fallback audit `deno audit --frozen-lockfile --level=high` runs; HIGH/CRITICAL findings block, and missing or wrong-version Deno, missing or out-of-date lock or manifest evidence, registry or network errors, nonzero exit or missing audit evidence fail closed; no ignore flags are passed.
- [ ] Red-first test at the §16 Deno-only repository fixture seam: `superman gate pre-pr` and `ci` with fake `trivy` and a fake Deno audit stand-in first on `PATH` assert exit code and receipt JSON naming the fallback audit and its result per gate, stage and leg.
- [ ] A reviewed vulnerable-dependency `n/a` passes only when no dependency manifest or lock of any kind exists and its declaration matches gate, stage and leg; an undeclared or wrong-leg `n/a` fails, and the secret and misconfiguration scans remain mandatory and fail closed on HIGH/CRITICAL.
- [ ] Red-first tests prove the fallback audit evidence is accepted end-to-end: `merge-ready` quality accounting accepts the matching run-local leg fallback audit evidence while preserving delegated-leg checks; execution-identity and mutation-shard validation still require and validate the Trivy and Deno tool pins and audit evidence/identity; an undeclared or mismatched fallback or declaration fails.
- [ ] G9 red–green replay fails on the approved base and passes on the candidate, and all mutants on the changed lines are killed.
- [ ] Zero new prose comments are introduced (G13 passes cleanly) and no protected path is modified.
- [ ] `superman gate pre-commit` passes cleanly.
