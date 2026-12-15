# 67: Derive B1's live base revision when BASE_SHA is absent

**Milestone:** M7b

**What to build:** B1's live check (ticket 66) honors `BASE_SHA`, but the bootstrap coverage harness runs the product suite through `fixtureEnvironment()`, which deliberately strips `HEAD_SHA`, `BASE_SHA`, `HEAD_REF`, `BASE_REF` and the `GIT_`/`GITHUB_`/`GH_` identities for hermeticity. In that run the check falls back to `HEAD`, so a PR that changes only throughput knobs (`quality.mutation.concurrency`, Stryker `timeoutFactor`) projects HEAD onto itself and refuses the recorded baseline even though the real gate run (base = main) passes. When `BASE_SHA` is absent, derive the base from git instead: `git merge-base HEAD origin/main`, then `git rev-parse HEAD^`, then `HEAD` as the last resort. In the coverage checkout of a pull-request merge ref, `HEAD^` is the base revision.

**Blocked by:** None

**Status:** resolved

**Kind:** refactor

**Protected-path follow-up:** None.

- [ ] With `BASE_SHA` set, the base policy reads use it; the existing assertion stays.
- [ ] With `BASE_SHA` unset, the harness derives the base from git (merge-base of `HEAD` and `origin/main` first, `HEAD^` second) instead of silently using `HEAD`.
- [ ] B1's live check still validates `superman.ratchet.json` byte-for-byte, and the `.jscpd.json`-style drift and sibling-key negative controls still refuse with `qualityInputsHash mismatch`.
- [ ] Full suite, `tsrs --noEmit` and archgate `--strict` pass; no product source change.
