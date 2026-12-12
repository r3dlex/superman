# 52: Local incremental mutation loop (decision D22)

**What to build:** Let local fast-lane runs iterate: a local-stage-only passthrough for Stryker's `--incremental` re-runs only the mutants that survived the previous local run, so the first local run stays fresh (≈ the CI fast lane) and subsequent local iterations after code edits drop to the surviving subset. `stryker.config.json` keeps `"incremental": false` (protected input, unchanged), and the `ci`/`nightly` stages refuse the flag — each CI head is fresh, and incremental JSON is never accepted reused evidence (spec §5.4). WORKFLOW.md documents the local loop (first run fresh; `--incremental` afterwards; the flag is local-only).

**Blocked by:** none

**Status:** ready-for-agent

**Kind:** behavior

**Protected-path follow-up:** None.

- [ ] Red-first test: the CLI refuses `--incremental` on the `ci` and `nightly` stages with the reviewed error (fails on `origin/main` where the flag does not exist or is not refused, passes after).
- [ ] A local fast-lane run accepts `--incremental` and passes it through to Stryker; `stryker.config.json` on disk is untouched and its `"incremental": false` stays inside `qualityInputsHash`.
- [ ] A fixture proves a local incremental run re-runs only surviving mutants (recorded Stryker fixture), and the receipt labels the run as incremental local evidence — never CI-accepted evidence.
- [ ] WORKFLOW.md gains the local-loop note (command map area): first local run fresh ≈ CI fast lane; `--incremental` for subsequent iterations; the flag is refused on `ci`/`nightly`.

## Comments
