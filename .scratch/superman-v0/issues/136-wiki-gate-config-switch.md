# 136: Arm G12 in stage gates and `merge-ready` from `gates.wiki.enabled`

**What to build:** When `superman.config.json` sets `gates.wiki.enabled: true`, `gate pre-pr`, `gate ci`, `gate nightly`, and `merge-ready` treat `G12` as armed even if a stage list in `.superman/ci/bootstrap.json` omits `G12`, mirroring how `gates.comments.enabled` arms `G13`. `merge-ready` also refuses a declared `unarmed` result for any gate that `superman.config.json` arms.

**Blocked by:** none

**Status:** resolved

**Kind:** behavior

**Protected-path follow-up:** `spec/superman-v0-wiki-gate-activate` sets `gates.wiki.enabled: true` in `superman.config.json`.

- [ ] `gatesArmedByConfig` and `withArmedGates` in `src/gates/qualityPolicy.ts` compute armed config gates (`G12` for `wiki.enabled === true`, `G13` for `comments.enabled === true`) and deduplicate them against stage lists.
- [ ] `selectStageGates` in `src/gates/stageQuality.ts` uses `gatesArmedByConfig` and `withArmedGates` for `pre-pr`, `ci`, and `nightly`.
- [ ] `src/merge-ready.ts`, `src/mergeReady/executionIdentities.ts`, and `src/mergeReady/qualityAccounting.ts` thread `wikiConfig`, expect `G12` when `gates.wiki.enabled` is true, and refuse an `unarmed` result for any gate armed by `superman.config.json`.
- [ ] Red-first tests in `test/mergeReady.g13Required.test.ts` cover `merge-ready` G12 enforcement, `unarmed` G12 refusal, and `gate pre-pr`/`ci`/`nightly` running and failing G12 when `gates.wiki.enabled` is true.
- [ ] Zero new prose comments are introduced (G13 passes cleanly) and no protected path is modified.
- [ ] `superman gate pre-commit` passes cleanly.
