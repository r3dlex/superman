# 166: Merge G11 delegations from mutation-delegations.json into loadBootstrapPolicy

**What to build:** `loadBootstrapPolicy` (src/gates/stageQuality.ts:397) builds `g11Delegations` only from `bootstrap.json` even though `.superman/ci/mutation-delegations.json` is already read into `mutDelegRes` (src/gates/stageQuality.ts:406) for `declarations`. A repository that declares its G11 Trivy scan delegations (stage, leg, delegatedTo, reason) in `.superman/ci/mutation-delegations.json` under a top-level `delegations` key — in the array or map shape `parseDelegationsMap` already supports — is refused with "G11: undeclared G11 delegation on <stage>/<leg>", and declaring them in `bootstrap.json` instead triggers `validateSnapshotInventories` and cannot be honestly adopted. Merge both sources into `g11Delegations` (src/gates/stageQuality.ts:437): `[...parseDelegationsMap(raw?.delegations), ...parseDelegationsMap(mutDelegRes.value?.delegations)]`. `bootstrap.json` support is retained and `resolveG11Delegation` cycle checks operate over the merged list.

**Blocked by:** None

**Status:** ready-for-agent

**Kind:** behavior

**Protected-path follow-up:** None.

- [ ] A stageQuality test where `bootstrap.json` carries no `delegations` key and `.superman/ci/mutation-delegations.json` carries a `delegations` map is red on the base ("G11: undeclared G11 delegation on ci/darwin-arm64") and green on the head, where the gate accepts the delegation (`status: "n/a"` with `delegatedTo` and `reason`); both runs are recorded in the PR description.
- [ ] The existing `bootstrap.json` delegation tests (array and map shapes) stay green unchanged, pinning that bootstrap support is retained.
- [ ] The PR body names the follow-ups this ticket deliberately does not fix: `src/cache/stageInputs.ts` CONFIG_PATTERNS does not list `.superman/ci/mutation-delegations.json` (stage-input cache keys do not cover it), `src/mergeReady/qualityAccounting.ts:911` reads delegations from bootstrap only (merge-ready asymmetry), and `src/commands/init.ts` treats `mutationDelegationsTemplate` output as exact without a top-level `delegations` key (an init without `--force` refuses a manually extended file, and `--force` rewrites it without that key).
