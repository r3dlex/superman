# 75: Make the B1 live-parity test branch-aware

**What to build:** Derive the branch passed to `executeStageG6` by the B1 live-parity helper `runLiveRepoG6` in `test/gate.ciParity.test.ts` from the real checkout (`HEAD_REF`, then `git branch --show-current`, then the existing fallback) instead of hardcoding `ticket/superman-v0-45`, and keep an explicit ticket-kind refusal case proving a non-spec branch cannot refresh the base ratchet hash.

**Why this ticket exists:** The hardcoded ticket branch failed B1 on any branch whose `superman.ratchet.json` differs from `origin/main`'s, including legitimate spec-kind PRs that refresh the recorded baseline; `src/gates/stageMutation.ts` permits a baseline refresh only on spec-kind branches.

**Blocked by:** none

**Status:** resolved

**Kind:** refactor

- [ ] `runLiveRepoG6` resolves its branch via `resolveLiveBranch()` (`process.env.HEAD_REF`, else `git branch --show-current` in the checkout, else `ticket/superman-v0-45`) and accepts an explicit branch override as its second argument.
- [ ] The B1 test keeps an explicit ticket-kind refusal case: a ticket branch whose base ratchet `qualityInputsHash` differs from the candidate fails G6 with `kind: "policy-refusal"` and reason containing "only a spec-kind PR can initialize or refresh a recorded baseline".
- [ ] No changes to `src/**` or any other test expectation; `pnpm exec tsrs --noEmit`, `pnpm exec vitest run test/gate.ciParity.test.ts`, and `superman gate pre-commit` pass.
