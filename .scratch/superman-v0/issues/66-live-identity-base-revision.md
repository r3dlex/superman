# 66: Make B1's live quality-identity check evaluate the real base revision

**Milestone:** M7b

**What to build:** `test/gate.ciParity.test.ts`'s `runLiveRepoG6` passes `repoSha` (`HEAD`) as both `baseSha` and `headSha`, and its `readGitBlob` ignores the requested revision (`git show HEAD:<path>`). On a branch that changes a throughput knob (`quality.mutation.concurrency`, Stryker `timeoutFactor`) the projection substitutes HEAD's own values, so the measured identity can never match the recorded baseline even though a real gate run (base = main) does. Use the workflow's `BASE_SHA` when it is set (falling back to `HEAD` locally) and read the requested revision's blob, so B1 evaluates the projection in the direction it is defined for. Keep every existing negative control, including the `.jscpd.json` mismatch.

**Blocked by:** None

**Status:** resolved

**Kind:** refactor

**Protected-path follow-up:** None.

- [ ] With `BASE_SHA` set, the base policy reads use that revision; with it unset they use `HEAD` (asserted on the revisions the harness requests).
- [ ] B1's live check still validates `superman.ratchet.json` byte-for-byte and the `.jscpd.json` drift still refuses with `qualityInputsHash mismatch`.
- [ ] Full suite, `tsrs --noEmit` and archgate `--strict` pass; no product source changes.
