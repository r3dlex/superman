# 58: Execution profiles — receipt stamping and operator-evidence runner identity

**Milestone:** M7

**What to build:** Land the production side of ticket 38's execution-identity admission. A new `src/gates/executionProfiles.ts` parses the protected `.superman/ci/execution-profiles.json` (version 1, non-empty `profiles`): each profile declares `id`, `platform`, `runnerGroup`/`runnerGroupId`, `runsOn` (the exact cumulative label set the required jobs route with), `trustProfile`, `available`, `environmentKind` (`existing-image` with immutable `sha256:` `imageDigest`/`imageProvenance`, or `existing-native` with a dated `nativeInventory`), the read-only `access` boundary, the `jobs` it may serve, `os`/`arch`, `approvedRunners` (`id` + `name`) and a `profileHash` (sha256 over the profile's canonical JSON, keys sorted, `profileHash` omitted). `buildExecutionIdentity` in `src/gates/stageQuality.ts` stamps each CI receipt's `executionIdentity` with the read-only `access` declaration and — when the observed `RUNNER_NAME`/`SUPERMAN_JOB` match a declared profile — `profileId`, `profileHash`, `trustProfile`, `environmentKind`, `runnerGroup`, `runsOn`, `nativeInventory` (or `imageDigest`/`imageProvenance`), the approved runner's declared `runnerId` and the profile's `runnerGroupId`. Ticket 38's merged `merge-ready` validator cross-checks the receipt against the file at the base revision and the forge jobs API, so a re-registered runner or changed group fails closed until the operator refreshes the file. An absent, invalid or unmatched profile leaves the profile fields unstamped and `merge-ready` fails closed. The profile file itself is operator evidence André commits to `main` directly — a ticket PR never authors it.

**Blocked by:** 38

**Status:** ready-for-agent

**Kind:** behavior

**Protected-path follow-up:** `spec/superman-v0-execution-profiles` records the §5.5 contract bullet and amendment-history banner for this change; `.github/workflows/ci.yml` needs no change (the runner identity is profile-declared operator evidence, not a workflow lookup).

**Merge order:** the `spec/superman-v0-execution-profiles` PR (the operator-evidence profiles file) must land on `main` first — this PR's own `merge-ready` reads the file from the base revision, so its CI receipts can only be stamped once the file is on the base.

- [ ] `src/gates/executionProfiles.ts` parses a version-1 `execution-profiles.json` (rejecting wrong versions, unknown platforms, os/arch disagreeing with `platform`, empty `jobs`/`runsOn`/`approvedRunners`, missing `access`, invalid `profileHash`, unknown `environmentKind`, and `existing-image` entries without immutable digest/provenance), verifies each stored `profileHash` by recomputing `canonicalProfileHash` over sorted keys with `profileHash` omitted, loads the file from the checkout, and matches a profile by `jobs` + approved runner name.
- [ ] `buildExecutionIdentity` stamps CI receipts only (numeric `GITHUB_RUN_ID`): read-only `access`; matched-profile `profileId`, `profileHash`, `trustProfile`, `environmentKind`, `runnerGroup`, `runsOn`, `nativeInventory`/image identity, approved-runner `runnerId` and `runnerGroupId`. Local stages and unmatched CI runners stamp nothing.
- [ ] `test/gate.executionProfiles.test.ts` covers the canonical hash (key-order stability), parse accept/reject cases, checkout-file loading, job/runner matching, and receipt stamping for matched/unmatched/local cases.
- [ ] tsrs and the vitest suites pass locally; CI green on all three bootstrap legs and `g6-slow`.
