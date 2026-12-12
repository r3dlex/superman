# 56: Per-mutant cost tuning for the Stryker lanes (decision D21)

**What to build:** Reduce per-mutant cost inside the retained toolchain (Stryker 10.1.1 + Vitest 5.0.5 on Node; `docs/adr/0016-deno-operational-runtime-and-release-bundles.md` unchanged): tune worker concurrency and the Vitest pool configuration the mutation runs use, keeping the FastestFirst sequencer and TMPDIR isolation from decision 67 intact. `vitest.config.stryker.ts` and `stryker.config.json` are protected policy inputs, so this ticket measures and proposes; the config changes themselves land only through a spec-kind PR (the `spec/superman-v0-mutation-fast-lane-calibration` follow-up) with the refresh path, exactly as decision 67's config changes rode a spec-kind PR. Evidence must show per-mutant cost at the current concurrency and at each proposed setting, on the self-hosted legs' shape, so the calibration ticket can convert it into final numbers.

**Blocked by:** none

**Status:** ready-for-agent

**Kind:** refactor

**Protected-path follow-up:** None.

- [ ] A measured before/after record (committed under `.superman-ci/` or `.scratch/superman-v0/` as calibration evidence, not prose promises): per-mutant wall cost and end-to-end changed-line lane duration at current settings and at each proposed concurrency/pool setting, each run fresh.
- [ ] Any proposed `vitest.config.stryker.ts` or `stryker.config.json` change is verified to keep the existing mutation fixtures green locally and is recorded as a proposal for the follow-up spec-kind PR; this ticket's PR itself modifies neither protected input.
- [ ] The existing suite stays green at every commit (refactor rule), and the mutation score over the unchanged comparable scope does not drop.
- [ ] The record names which runner shape the self-hosted legs provide (cores) and which settings the calibration should test, so ticket 53 can run its experiments once.

## Comments
