# 68: Canonicalize throughput knobs independently of base revision

**Milestone:** M7b

**What to build:** Ticket 65 implemented `normalizedPolicyText` in `src/gates/stageMutation.ts` by projecting `quality.mutation.concurrency` (`.superman/ci/bootstrap.json`) and `timeoutFactor` (`stryker.config.json`) onto the approved base's values (`params.baseSha`). When PR #110 (`0afa701c`) merged `concurrency: 8` and `timeoutFactor: 4` onto `main` without rewriting `superman.ratchet.json` (`e3dfdc98...`, recorded with `4` and `2`), every subsequent PR merge commit and live B1 check had `baseSha` already holding `8` and `4`, projecting `(8, 4) -> (8, 4)` and failing closed with `qualityInputsHash mismatch` (`bb39bbd1... != e3dfdc98...`). Replace base-relative projection with fixed canonical baseline values (`4` for `quality.mutation.concurrency`, `2` for `timeoutFactor`) independent of `baseSha`, while keeping the optional third parameter on `normalizedPolicyText` for caller compatibility.

**Blocked by:** None

**Status:** resolved

**Kind:** behavior

**Protected-path follow-up:** Update D24's prose in `.scratch/superman-v0/mutation-fast-lane-decisions.md` to record fixed canonical normalization (handled in `spec/superman-v0-guards-and-tracker`).

- [ ] Red-first: `test/gate.qualityInputsIdentity.test.ts` fails on `origin/main` (`0afa701c`) when both base and evaluated revisions hold `concurrency: 8` and `timeoutFactor: 4`, and passes on the candidate while still refusing a non-throughput policy edit (`budget: 41`).
- [ ] `normalizedPolicyText` maps `quality.mutation.concurrency` to `4` and `timeoutFactor` to `2` regardless of `baseText` (including `undefined` or already-raised base values), leaving absent, malformed, ambiguous, or unrelated fields untouched.
- [ ] `computeCanonicalQualityInputsHash` no longer reads `params.baseSha` blobs for throughput normalization, keeping `superman.ratchet.json` (`e3dfdc98...`) valid on `0afa701c` and every subsequent branch.
- [ ] Full suite, `tsrs --noEmit`, `biome ci`, `knip`, `archgate check --strict`, `superman gate pre-commit`, and `superman gate pre-pr --base origin/main` pass with 100% changed-line Stryker mutation kill.
