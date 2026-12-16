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
- [.scratch/knip-pin-rollback/spec.md#1](../../.scratch/knip-pin-rollback/spec.md) prepared a temporary rollback (`knip 6.56.0 → 6.55.0`, published 2026-12-09) after PR #91 (`2e829a53`) merged `knip 6.56.0` on `main`, then withdrew it on 2026-12-14 in PR #111 (`323ebe18`): `knip 6.56.0` aged past its 24-hour window at 15:26Z, allowing ticket 63 (PR #93, `aa6d1040`, updating `src/` templates and `test/` oracles to match PR #91's pins) to install and merge cleanly, so no rollback landed and every pin file stayed on `6.56.0`.
- Enforced partially by `SUP-012` (`.archgate/adrs/SUP-012-no-release-age-exclude.md`), which bans `minimumReleaseAgeExclude` / `minimum-release-age-exclude` across `package.json`, `pnpm-workspace.yaml`, `pnpm-workspace.yml`, and `.npmrc`. The 24-hour release-age selection/hold rule itself is **not enforceable** statically offline (it depends on external registry publish timestamps and is enforced by pnpm's `minimumReleaseAge` check during install and Gate 1 review).
