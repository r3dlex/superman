# 109: Measurement identity `superman.bootstrap-quality/4` and the run-free re-key

**What to build:** A second recipe for `qualityInputsHash` that leaves out what cannot change a mutant's result (decision D28; spec §5.3, §5.4), and a way to move the recorded hash to it without a whole-scope run.

1. **Recipe `/4` beside `/3`.** It hashes everything `/3` hashes except the inputs below. Removal is by name; an unknown field, tool or policy input stays.
   - `tools.knip`, `tools.c8`, `tools.trivy`.
   - `knip.json` and `.superman/ci/mutation-dispositions.json`.
   - `stages`, `requiredChecks`, `declarations`, `delegations` and `broadAudit` in `.superman/ci/bootstrap.json`.
   - `quality.mutation.concurrency` and Stryker's `timeoutFactor`, omitted from the parsed JSON instead of rewritten to `4` and `2`.
   - `.superman/deno-bootstrap/quality.ts` and `replay.ts` (the `checker` and `snapshotRunner` fields).
   - The entries of `pnpm-lock.yaml` that only knip or c8 reach, by the projection below.
2. **Lockfile projection.** Read pnpm's 9.0 layout with a strict line reader; add no dependency. Keep the first YAML document, `settings`, every section the reader does not know, every importer entry except knip and c8, everything the kept importers reach through `dependencies` and `optionalDependencies`, and each unreached entry whose package name also occurs among the reached ones. Hash the whole file, as `/3` does, on another lockfile version, an unrecognised line, a missing target or a second importer.
3. **Which recipe applies.** A record matches when its hash equals the tree's `/3` or `/4` value. A refresh or a first baseline records `/4`; one that records the tree's `/3` value is refused with the expected `/4` value in the reason. Receipts and the broad audit use the value of the recipe that the record names, and `/4` when there is no record. Today `evaluateNightlyBroad` computes the hash without the ratchet inspection, so under a `/4` record a knip bump that keeps the `/4` value could invalidate an accepted audit.
4. **Re-key.** On a spec-kind branch, a changed hash is a re-key, not a refresh, when the tree's `/3` value equals the approved hash, its `/4` value equals the recorded one, and `mutationScore` and `jscpdPct` are unchanged. It cites a decision like a refresh and starts no whole-scope measurement. The receipt names it and shows both hashes.

A policy file that leaves the hash keeps its other checks: it must exist, be a regular file and declare only modelled includes, and G4 still validates it. The two twin files are the exception: `/4` never reads them, because Step C deletes them.

**Why this ticket exists:** The hash moved 10 times in the 175 first-parent commits from `8be212f2` to `b36bcaed`. `/4` would have moved 5 times; none of the five saved moves comes from a knip bump. Each move costs a whole-scope baseline refresh, today also for every knip bump and every stage-list edit.

**Scope boundary:** the hash recipe, `inspectQualityRatchet` and `evaluateNightlyBroad` in `src/gates/stageMutation.ts`, one new module for the lockfile projection, and tests in `test/gate.stageMutation.test.ts`, `test/gate.ciParity.test.ts`, `test/gate.qualityInputsIdentity.test.ts`, a new test file for the projection, the tests that propose a `/3` baseline today (`test/gate.stageQuality.test.ts`, `test/gate.runner.test.ts` with the `slow-plan` tests, and ticket 104's cases in `test/gate.mutationShardMerge.test.ts` and `test/receipt.ci.test.ts`), and the other live-reading tests named below: `test/gate.inventories.test.ts`, `test/effectiveConfig.test.ts`, `test/gate.pathPolicy.test.ts`, `test/gate.mutationEngine.test.ts`, `test/mergeReady.g13Required.test.ts` and `test/changeAware.gateScopes.test.ts`. Unchanged: ticket 108's score rule, `.superman/deno-bootstrap/**`, `superman.ratchet.json` and every protected path.

**Blocked by:** 108

**Status:** resolved

**Kind:** behavior

**Protected-path follow-up:** `spec/superman-v0-quality-identity-rekey` — writes the `/4` hash to `superman.ratchet.json` with both metrics unchanged and no whole-scope run; dropped when a real refresh records `/4` first.

**Cases that start green.** The base computes only `/3` and refuses any other recorded hash. So these hold before this ticket: every assertion that a `/3` value moves or stays, that an unchanged `/3` record is accepted, or that receipts and the broad audit carry the `/3` value under a `/3` record; and the refusal of a re-key on a ticket branch or without a cited decision. An existing test counts for them. A new test of behavior the code already has follows the rule for such tests in `WORKFLOW.md`.

- [ ] Red-first tests prove for every input in the list above that changing it moves the `/3` value and keeps the `/4` value; for D24's two fields both values stay. For the twin's two files the tests assert only the `/4` value, because ticket 113 takes them out of `/3` as well. Deleting both twin files keeps the `/4` value.
- [ ] Negative controls prove that `/4` still moves for a change to each of these: `tools.vitest`, `tools.stryker`, `tools.typescript`, `tools.tsrs`, `tools.biome`, `tools.archgate`, `tools.jscpd`, `tools.node`, `tools.pnpm`, `tools.coverageV8`, `.npmrc`, `.jscpd.json`, `biome.json`, `tsconfig.json`, `vitest.config.ts`, `vitest.config.stryker.ts`, `stryker.config.json` outside `timeoutFactor`, `quality.mutation.budget`, `quality.duplication.minTokens`, a critical case, `.superman/ci/critical-campaign.json`, `.superman/ci/coverage.json`, `.gitignore`, and an added unknown field, tool and policy input.
- [ ] Projection tests on a fixture shaped like the repository's lockfile prove: a changed version or integrity of knip, c8 or a package only they reach keeps the hash; the same change to a direct or transitive package of a kept tool, to a package both sides use, to an unreached entry that shares its name with a reached one (in this repository `@oxc-project/types`, which `oxc-parser` and rolldown bring in different versions), or to `settings` moves it.
- [ ] Each fail-closed case of the projection hashes the whole file: another lockfile version, an unrecognised line, a missing target, a second importer.
- [ ] A re-key passes G5 and G6 without starting a whole-scope Stryker run. It is refused as a re-key on a ticket branch, without a cited decision, with a changed `mutationScore` or `jscpdPct`, and when any `/3` input moved in the same PR; the last two are then judged as an ordinary refresh.
- [ ] `slow-plan` prints `mode=single` for a re-key and `mode=sharded-refresh` for a refresh that records `/4`.
- [ ] A refresh or a first baseline that records the tree's `/3` value is refused before Stryker starts.
- [ ] Under a `/4` record, receipts and the broad audit carry the `/4` value, and a changed knip entry that keeps this value keeps an accepted audit valid. Under a `/3` record they carry the `/3` value. Without a record they carry the `/4` value; the audit hash that `test/gate.stageQuality.test.ts:338` builds without a record moves to `/4`.
- [ ] The tests that check an unchanged `/3` record stay green, including the `.jscpd.json` and `budget` controls and the live-identity tests `test/gate.ciParity.test.ts:2077` and `test/gate.qualityInputsIdentity.test.ts:84`. Tests that propose a refresh or a first baseline move to `/4`, among them `test/gate.stageQuality.test.ts:3409`, the `slow-plan` refreshes in `test/gate.runner.test.ts`, and ticket 104's `slow-merge` refreshes in `test/gate.mutationShardMerge.test.ts` and `test/receipt.ci.test.ts`.
- [ ] Tests on fixture data kill every mutant in the recipe and in the lockfile projection. Evidence: a changed-line mutation run with the two live-identity tests excluded.
- [ ] `test/gate.inventories.test.ts:1181`, `test/effectiveConfig.test.ts:1499`, `test/gate.pathPolicy.test.ts:930`, `test/gate.mutationEngine.test.ts:1336`, `test/mergeReady.g13Required.test.ts:890` and `test/changeAware.gateScopes.test.ts:312` each gain a fixture case with the same assertions, so no mutant is killed only through a live file. The live assertions may stay. These cases test behavior the code already has, so they follow the rule for such tests in `WORKFLOW.md`: each goes red once against a deliberately broken line and green on the real code, and the PR description records both runs.
- [ ] The PR's Evidence shows three one-off proofs, each from a scratch clone with a commit whose record holds that clone's own `/4` hash, because the live-identity tests cannot pass otherwise: the live-identity tests pass; the product suite passes after an install without knip and c8 that keeps jiti and yaml, vite's optional peers; and the suite's per-test results stay the same after every leaving input is changed to another valid value.
- [ ] Zero new prose comments are introduced (G13 passes cleanly) and no protected path is modified.
- [ ] `superman gate pre-commit` passes cleanly.
