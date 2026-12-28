# 113: Stop reading the Deno twin's paths in the gates

**Milestone:** M7e (architecture restructuring)

**What to build:** Remove the last code in the gates that reads files of the Deno twin, `.superman/deno-bootstrap/`. Step C (`spec/superman-v0-deno-bootstrap-retire-activate`) deletes everything in that directory but the four runtime manifests (`runtime-*.json`). Afterwards the first two places below can only run in a repository that puts files there again, and the third only where `.superman/ci/tool-assets.json` names no `runtime-config`; this repository's file names one. Citations name their commit, `main` at `79a91790` or `d1cca515`, because in this ticket's own PR G8 checks a citation without a commit against the changed tree (`79a91790:src/gates/gateRunner.ts:427`, `:628`). Later merges shift the lines. Three places read the twin's files:

1. `79a91790:src/gates/mutation.ts:27-28` and `:1073-1076`: a critical case under `.superman/deno-bootstrap/critical/` runs with the twin's own Vitest configuration if that file exists. Every Vitest case then runs with `vitest.config.ts`.
2. `79a91790:src/gates/stageMutation.ts:346-350` and `:389-390`: the hash of the measurement inputs takes in the twin's `quality.ts` and `replay.ts` if both exist, and only then demands all seven fixed inputs (`:206-214`). Since ticket 102 (`d1cca515`) the same function can also read the two files from the Git tree; that read goes as well. The two files then no longer count, both fields always hold `superman-cli`, and only the tracked fixed inputs go into the hash, as for every repository without the twin.
3. `79a91790:src/gates/stageQuality.ts:1590`: the runtime identity reads the twin's `runtime-config.json` if `.superman/ci/tool-assets.json` names no `runtime-config`. There is then no default path, and the identity has no launch flags.

**Blocked by:** spec/superman-v0-deno-bootstrap-retire-activate

**Status:** resolved

**Kind:** behavior

**Protected-path follow-up:** None.

**Why its own ticket:** ticket 72 leaves these paths in place, because the live critical campaign uses them until Step C ([ticket 72](72-retire-deno-bootstrap-and-migrate-critical-cases.md), *Not in this ticket*). Step C is a spec PR and may not change `src/`. Ticket 70, which splits the three files, is `Kind: refactor`, and removing these paths changes behavior: exported functions return something else for the same input. This ticket therefore runs between Step C and ticket 70.

- [ ] **No path of the twin in the gates.** `src/gates/mutation.ts`, `src/gates/stageMutation.ts` and `src/gates/stageQuality.ts` contain no `.superman/deno-bootstrap`. The branches, constants and helpers that only served those paths are gone.
- [ ] **Red step.** Three assertions put files at the twin's paths and expect that they do not count. All three are red on `main` and green with this change, because G9 refuses a behavior ticket whose tests already pass on the base (`79a91790:src/gates/replay.ts:923`):
  - `79a91790:test/gate.mutation.test.ts:2688-2699`, changed: the critical case runs with `vitest.config.ts`.
  - `79a91790:test/gate.ciParity.test.ts:9180`, changed: `launchFlags` is `undefined`.
  - one new assertion behind `79a91790:test/gate.ciParity.test.ts:3939`: with the twin's `quality.ts` and `replay.ts` added, G6 still accepts the same hash.
- [ ] **Two assertions change and keep what else they protect.** `79a91790:test/gate.ciParity.test.ts:3939` and `:5782` lose the twin's files from their setup and expect the hash with `superman-cli` and only the tracked fixed inputs. `:3939` is the only test of the branch for an executable file (`79a91790:src/gates/stageMutation.ts:384`), and `:5782` covers a default policy input that the repository does not track. Both are green on `main` as well.
- [ ] **Two assertions of ticket 102 change in the same way**: `d1cca515:test/gate.stageMutation.test.ts:8741`, which reads the twin's two files from disk, and `:8778`, which reads them from the Git tree. Both lose the two files from their setup, count the seven fixed inputs as tracked, and expect the hash with `superman-cli`. Both are green on `main` as well.
- [ ] **The cache for Git blobs goes** (`blobCache`, `d1cca515:src/gates/stageMutation.ts:906-920`). It only helps when one path is read twice. Today that happens when a policy declares the twin's `quality.ts` or `replay.ts` as an input, which is then read once as the twin's checker and once as an input. After this change nothing is read twice through it, so a mutant that switches the cache off would survive every test when ticket 70 moves this code. The test at `d1cca515:test/gate.stageMutation.test.ts:7699` is the only one of the cache, and it changes:
  - its first half goes, with the assertions at `d1cca515:test/gate.stageMutation.test.ts:7723` and `:7724`;
  - its second half stays and still shows that files on disk do not count. Today those files stand at the twin's paths, which nothing reads any more. For the assertion at `:7735` the disk therefore holds a symbolic link at the path of a fixed input, such as `stryker.config.json`, that the Git tree holds as a regular file. A regular file on disk would show nothing, because the text comes from Git either way;
  - the assertion at `:7754` goes, because it only covers the removed read. The one at `:8795` still covers a call without `readGitBlobInfo`;
  - the title no longer names the cache. The changed test is green on `main` as well.
- [ ] **Four assertions are deleted**, together with the setup that only they use, because they test nothing but the removed configuration: `79a91790:test/affected.gateAndMutation.test.ts:568`, `:590` and `:615`, and `79a91790:test/affected.killers.test.ts:2300-2308`. The assertions at `79a91790:test/affected.gateAndMutation.test.ts:569-570`, `:591-592` and `:616-617` still show that critical cases run fresh. The PR body names each deleted assertion.
- [ ] **`qualityInputsHash` of this repository does not change.** After Step C it already records `superman-cli` for the missing files. The hash keeps both fields with that value, because a change of the recipe belongs to its own spec PR and ticket. The live-ratchet test B1 in `test/gate.ciParity.test.ts` stays green without a baseline refresh.
- [ ] **Anchored text stays.** Every text that `.superman/ci/critical-campaign.json` anchors in `src/gates/stageQuality.ts` stays unchanged, unique and in its file.
- [ ] No assertion changes or goes beyond those named above, no protected path changes, and no file gains a prose comment.

**Not in this ticket:** `79a91790:src/gates/effectiveConfig.ts:95` also accepts the twin's location of the runtime manifests. The four files stay there after Step C, so this repository needs it. That file carries 44 reviewed dispositions, and `79a91790:test/effectiveConfig.test.ts:729-753` pins the form. No ticket removes it.

Start with the three red assertions, then remove the three places one by one.
