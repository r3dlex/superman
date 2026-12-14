# 65: Exclude Stryker concurrency and timeoutFactor from the measurement identity

**Milestone:** M7b

**What to build:** The measurement identity (`computeCanonicalQualityInputsHash` in `src/gates/stageMutation.ts`) hashes every declared quality policy input byte-for-byte, so a throughput-only change to `quality.mutation.concurrency` (`.superman/ci/bootstrap.json`) or Stryker's `timeoutFactor` (`stryker.config.json`) moves `qualityInputsHash` and proposes a whole-scope baseline refresh even though the mutant population and every measured score are unchanged. Project both files onto the approved base's values for those two fields before hashing, so only a genuine measurement-input change proposes a refresh. D24 records the operator decision.

**Blocked by:** None

**Status:** resolved

**Kind:** behavior

**Protected-path follow-up:** The protected policy values themselves (concurrency 8, timeoutFactor 4) land in the spec-kind PR #110.

- [ ] Red-first: `test/gate.ciParity.test.ts` B1 fails against `origin/main` when `quality.mutation.concurrency` or `timeoutFactor` is overridden (a refresh is proposed) and passes on the candidate (G6 reports n/a), while a `.jscpd.json` override still fails with `qualityInputsHash mismatch`.
- [ ] `normalizedPolicyText` substitutes only those two fields, preserving every other byte; base and candidate values that already agree are a no-op.
- [ ] The recorded `superman.ratchet.json` identity stays valid: no baseline hash or score is rewritten by a perf-only change.
- [ ] Full suite, `tsrs --noEmit`, and archgate `--strict` pass; 100% Stryker changed-hunk mutation kill on `src/gates/stageMutation.ts`.
