---
Status: accepted
---

# A tool-pin upgrade never selects a release younger than 24 hours, and its PR waits out the window

pnpm enforces `minimumReleaseAge` over the lockfile: an entry published less than 24 hours ago fails a frozen install (`ERR_PNPM_MINIMUM_RELEASE_AGE_VIOLATION`) on every branch until the package ages past the cutoff. On 2026-12-14 the reviewed pin update (#91) moved knip to 6.56.0, published 2026-12-13T15:26Z, and merged; every PR based on main then failed at `pnpm install` until 15:26Z the next day. André decided on 2026-12-14 that an upgrade to main picks no package inside that window, and that a PR that must carry one is held back until the window is over.

## Considered Options

| Choice | Reason |
|---|---|
| Pick the newest release older than 24 hours | Selected over pinning the brand-new release and waiting. The upgrade's purpose is the fix, not the version string, and the aged release installs today |
| Hold the PR instead of adding `minimumReleaseAgeExclude` | Selected over an exclusion entry. The exclusion is a protected resolution-profile change that weakens the supply-chain policy for every install, while waiting costs a day |
| Roll back only the young package | Selected over rolling the whole pin update back. One young package blocks installs; the rest of the update is sound |

## Consequences

- A pin-upgrade PR whose chosen release is younger than 24 hours stays open until the cutoff, or selects the newest aged release instead.
- [.scratch/knip-pin-rollback/spec.md#1](../../.scratch/knip-pin-rollback/spec.md) records the first application: knip 6.56.0 → 6.55.0 (published 2026-12-09), with the ratchet hash refreshed for the changed inputs.
- When knip 6.56.0 ages past its window, a later pin PR may move it forward again.
- The first application's rollback was withdrawn on 2026-12-14: knip 6.56.0 aged past the window and ticket 63 (#93) merged it, so no rollback remains and every pin file matches main.
