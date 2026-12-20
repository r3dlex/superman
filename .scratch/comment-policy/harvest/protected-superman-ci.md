# Harvest record: protected `.superman/ci/`

**Slice:** `.superman/ci/` (all 8 baseline-listed files, plus zero-comment `.superman/ci/guards-regression.test.ts`), measured on base `2bc13dd4` on 2026-12-19. **Order:** Round 3 protected-path burn-down (`spec/comment-policy-burn-superman-ci`). Because `.superman/ci/**`, `.archgate/adrs/**`, `.scratch/comment-policy/harvest/**`, and `.superman/comment-baselines.json` are all protected or spec-governed paths under G4, this single spec-kind PR lands the harvest record, the two workaround ADRs (`WRK-014` and `WRK-015`), the comment burn-down across all 8 `.superman/ci/` files (127 -> 0), and the matching removals in `.superman/comment-baselines.json` atomically. `.superman/deno-bootstrap/**` and `.scratch/superman-v0/**` remain out of scope (C14) and untouched.

This record decides, for each of the 127 prose comments that `.superman/comment-baselines.json` records in these 8 files on `2bc13dd4`, where its meaning lives once the prose comment is gone. Every line number in the `Line` column was measured at `2bc13dd4` using G13's TypeScript scanner (`scanTsJsComments` + `filterProseComments`).

This PR writes two workaround ADRs under `.archgate/adrs/`:

- `WRK-014` (`.archgate/adrs/WRK-014-extract-zip-no-host-unzip.md`, scope `[".superman/ci/extract-zip.ts"]`): explains why `.superman/ci/extract-zip.ts` implements a minimal zero-dependency ZIP reader over Node's `node:zlib` (`inflateRawSync`) rather than invoking host `unzip` (Deno 2.9.9 ships `.zip` release archives, self-hosted `linux-arm64` runners lack `unzip`, Node 26 has no built-in ZIP container reader, and ADR 0003 / `SUP-001` forbid runtime npm dependencies).
- `WRK-015` (`.archgate/adrs/WRK-015-raw-fixture-toolchain-shims.md`, scope `[".superman/ci/**"]`): explains the three toolchain compensations in `.superman/ci/raw-fixture.ts` and `.superman/ci/raw-fixture.test.ts` — pnpm 12.29.0 `.npmrc` opt-outs (`verify-deps-before-run=false`, `ignore-scripts=true`, `ignore-pnpmfile=true`), `pnpm-lock.yaml` copy and `which pnpm` fallback so `pnpm exec` does not prune symlinked host `node_modules` or fail offline/on CI; `dirname(fileURLToPath(import.meta.url))` for Deno 2.9.9's optional `ImportMeta.dirname`; and computed `pathToFileURL(...)` dynamic import of `.superman/deno-bootstrap/replay.ts` to keep Deno's ambient namespace out of `tsrs` 7.1.0-rc.4's Node-only typecheck.

No file in `src/` or `test/`, no file in `.superman/deno-bootstrap/`, no file in `.superman/ci/coverage.json` or `stryker.config.json` or `vitest.config.stryker.ts`, and no `qualityInputsHash` input changes. Every exported symbol and file path under `.superman/ci/` stays intact. Zero assertions are removed or loosened; multi-scenario tests where comments labeled distinct scenarios are split into one-behavior tests, and two origin-based test titles are renamed to behavior.

## Counts

### Per class

| Class | Prose comments | Rows | Action taken in this PR |
|---|---|---|---|
| restates | 25 | 19 | Deleted the prose comment |
| name | 36 | 16 | Named private constants, helpers, fields or test titles, then deleted the prose comment |
| test (held) | 36 | 10 | Deleted the prose comment; the named existing test already holds the behavior |
| test (split) | 5 | 3 | Split the multi-scenario test into one-behavior tests carrying the scenario in each title, preserving every assertion, then deleted the prose comment |
| term | 0 | 0 | Nothing |
| why | 0 | 0 | Nothing |
| workaround | 25 | 8 | Landed `WRK-014` and `WRK-015`, preserved scoped file paths, then deleted the prose comment (RFT2 and RF19 also renamed private helpers) |
| directive | 0 | 0 | Nothing: no `.superman/ci/` file carries a tool directive |
| **Total** | **127** | **56** | **127 -> 0 prose comments across all 8 files** |

### Per file

"Scanned" is the count G13's TypeScript scanner measured on `2bc13dd4`. "After" is the count measured after this PR's edits.

| File | Baseline (`2bc13dd4`) | Scanned (`2bc13dd4`) | Rows | Equal | After |
|---|---|---|---|---|---|
| `.superman/ci/archgate-policy.test.ts` | 5 | 5 | 1+2+1+1 = 5 | yes | 0 |
| `.superman/ci/critical/fixture-context.ts` | 1 | 1 | 1 = 1 | yes | 0 |
| `.superman/ci/extract-zip.test.ts` | 21 | 21 | 1+5+12+3 = 21 | yes | 0 |
| `.superman/ci/extract-zip.ts` | 14 | 14 | 8+1+1+2+1+1 = 14 | yes | 0 |
| `.superman/ci/mutation-budget.test.ts` | 33 | 33 | 8+1+1+2+5+3+3+1+1+8 = 33 | yes | 0 |
| `.superman/ci/raw-fixture.test.ts` | 13 | 13 | 5+1+2+1+3+1 = 13 | yes | 0 |
| `.superman/ci/raw-fixture.ts` | 37 | 37 | 22 rows, sum = 37 | yes | 0 |
| `.superman/ci/rule-coverage.test.ts` | 3 | 3 | 1+1+1 = 3 | yes | 0 |
| **8 files** | **127** | **127** | **56 rows, 127 prose comments** | **yes** | **0** |

One additional TypeScript file under `.superman/ci/`, `.superman/ci/guards-regression.test.ts`, already measured 0 on `2bc13dd4` and remains at 0.

## Method

1. **Enumeration.** Every prose comment in `.superman/ci/` on `2bc13dd4` was enumerated using `scanTsJsComments` (`src/gates/commentTsScanner.ts`, `{ jsx: false, typescript: true }`) and `filterProseComments` (`src/gates/commentDirectives.ts`) with `.superman/comment-baselines.json`'s directive list. Output matched all 8 baselines (`TOTAL files=8 measured=127 mismatch=0`).
2. **Reading and routing.** Each comment was read alongside its surrounding code, callers across `.github/workflows/ci.yml`, `.superman/deno-bootstrap/`, and `.superman/ci/coverage.json`, and its tests. Workarounds compensating for pinned tools moved to `WRK-014` and `WRK-015`; ZIP field offsets and local helpers moved into descriptive names; multi-scenario tests carrying scenario comments were split into one-behavior tests with zero assertions removed or loosened; record citations were dropped per ADR 0021.
3. **Zero `qualityInputsHash` impact.** Verified in `src/gates/stageMutation.ts` (`FIXED_QUALITY_POLICY_INPUTS`), `.superman/ci/bootstrap.json` (`policyInputs`), and `.superman/deno-bootstrap/quality.ts` (`superman.bootstrap-quality/3`): none of the 8 modified `.superman/ci/` files is a quality policy input or mutation-disposition target.
4. **No doctest.** No documentation comment in `.superman/ci/` contained an executable example (story 47).

## Rows

Columns: row id, exact line number(s) on `2bc13dd4`, count of prose comments covered, first words on `2bc13dd4`, class, destination, and exact action taken.

### `.superman/ci/archgate-policy.test.ts` (5)

| Row | Line (`2bc13dd4`) | # | First words | Class | Destination | Action taken |
|---|---|---|---|---|---|---|
| AP1 | 1 | 1 | `// Invoke the real pinned rule engine; fixture content is generated, never vendored.` | restates | `fixture()` generates temporary repositories with `mkdtempSync` and runs pinned Archgate `0.63.0`; also stated in `.archgate/adrs/SUP-005-no-inline-suppression.md` and `.scratch/comment-policy/spec.md` (*Testing Decisions*). | Deleted prose comment. |
| AP2 | 2009–2010 | 2 | `// A Deno configuration is a Deno configuration wherever it sits: under src/…` | test (split) | Split multi-scenario test into `"SUP-002 ignores plain flags, editor notes and non-command deno.json entries under src/"`, `"SUP-006 allows an editor --fast comment note under src/"`, and `"SUP-006 enforces Deno configuration rules on src/deno.json"`; also governed by `.archgate/adrs/SUP-006-tsrs-typecheck.md`. | Split test into 3 one-behavior cases preserving all assertions; deleted 2 prose comments. Also renamed origin-based title (`"SUP-002 permits decision 56 hook literals…"` -> `"SUP-002 permits hook-template Deno.Command literals and valid overlapping regexes in runtime.ts"`). |
| AP3 | 2034 | 1 | `// A benchmark run is neither a test nor a gate, so it is not listed.` | test (split) | Split multi-scenario test into `"SUP-008 rejects direct Deno test or gate invocations in an adopted workflow"`, `"SUP-008 permits direct Deno test invocations before a workflow adopts superman gate"`, and `"SUP-008 permits deno bench in an adopted workflow because a benchmark is neither a test nor a gate"`. | Split test into 3 one-behavior cases preserving all assertions; deleted prose comment. |
| AP4 | 2041 | 1 | `/** A workflow whose one job installs pnpm with the given action-setup step. */` | restates | Restates `pnpmWorkflow(setup)` and its 12-line body. | Deleted prose comment. |

### `.superman/ci/critical/fixture-context.ts` (1)

| Row | Line (`2bc13dd4`) | # | First words | Class | Destination | Action taken |
|---|---|---|---|---|---|---|
| FC1 | 1 | 1 | `// The shared raw fixture cleans up through node:test's context; Vitest's equivalent is a per-test finalizer.` | restates | Restates the 5-line adapter importing `TestContext` from `node:test` and `onTestFinished` from `vitest` and mapping `after` to `onTestFinished`. | Deleted prose comment; preserved file path and exported `fixtureContext` symbol. |

### `.superman/ci/extract-zip.test.ts` (21)

| Row | Line (`2bc13dd4`) | # | First words | Class | Destination | Action taken |
|---|---|---|---|---|---|---|
| EZT1 | 6 (6–11) | 1 | `/** A zip archive holding one entry, written the way a release archive is. …` | name | Private helper renamed `buildZip` -> `buildSingleEntryZip`; constructing the buffer inline directly shows no binary fixture is checked in. | Renamed helper and deleted prose comment. |
| EZT2 | 17, 18, 20, 21, 22 | 5 | `// the version needed to extract`, `// no flags`, `// the time`, `// the date`, `// the crc, which this reader does not use` | name | Named local-header constants (`LOCAL_HEADER.{versionNeededOffset, flagsOffset, modTimeOffset, modDateOffset, crc32Offset}`, `ZIP_VERSION_2_0`, `NO_FLAGS`, `ZERO_DOS_TIME`, `ZERO_DOS_DATE`, `UNUSED_CRC32`). | Replaced magic offsets and values with named constants; deleted 5 prose comments. |
| EZT3 | 29, 30, 31, 33, 34, 35, 39, 40, 41, 42, 43, 44 | 12 | `// the version made by`, `// the version needed`, `// no flags`, `// the time`, `// the date`, `// the crc`, `// the extra length`, `// the comment length`, `// the disk number`, `// the internal attributes`, `// the external attributes`, `// the local header's offset` | name | Named central-header constants (`CENTRAL_HEADER.{versionMadeByOffset, versionNeededOffset, flagsOffset, modTimeOffset, modDateOffset, crc32Offset, extraLengthOffset, commentLengthOffset, diskNumberOffset, internalAttributesOffset, externalAttributesOffset, localHeaderOffset}`). | Replaced magic offsets with named constants; deleted 12 prose comments. |
| EZT4 | 51, 52, 55 | 3 | `// the entry count`, `// the entry count`, `// the comment length` | name | Named end-of-central-directory constants (`END_OF_CENTRAL_DIRECTORY.{diskEntryCountOffset, totalEntryCountOffset, commentLengthOffset}`). | Replaced magic offsets with named constants; deleted 3 prose comments. |

### `.superman/ci/extract-zip.ts` (14)

| Row | Line (`2bc13dd4`) | # | First words | Class | Destination | Action taken |
|---|---|---|---|---|---|---|
| EZ1 | 1–8 | 8 | `// Extract one entry from a zip archive, using only Node's built-ins. …` | workaround | `.archgate/adrs/WRK-014-extract-zip-no-host-unzip.md` (Deno 2.9.9 `.zip` archive, missing `unzip` on self-hosted `linux-arm64`, Node 26 `node:zlib` raw DEFLATE without ZIP reader, ADR 0003 / `SUP-001` zero runtime dependencies). | Landed `WRK-014`; kept path and exports intact; deleted 8 prose comments. |
| EZ2 | 11 | 1 | `/** A zip entry, as the central directory records it. */` | restates | Restates `export type ZipEntry`. | Deleted prose comment. |
| EZ3 | 31 | 1 | `/** The central directory's entries, in the order the archive records them. */` | restates | Restates `zipEntries`; held by `.superman/ci/extract-zip.test.ts` (`"the archive's entries are read with their names and sizes"`). | Deleted prose comment. |
| EZ4 | 33–34 | 2 | `// The end-of-central-directory record is at the tail; its comment length…` | name | Named constants `EOCD_MIN_BYTES = 22`, `MAX_ZIP_COMMENT_BYTES = 0xffff`, and `minEndOffset = Math.max(0, archive.length - EOCD_MIN_BYTES - MAX_ZIP_COMMENT_BYTES)`. | Introduced named constants; deleted 2 prose comments. |
| EZ5 | 63 (63–68) | 1 | `/** One entry's content, inflated. Only the two methods a release archive uses…` | name | Named constants `METHOD_STORED = 0` and `METHOD_DEFLATED = 8`; held by `.superman/ci/extract-zip.test.ts` (`"a deflated entry is inflated to its recorded content"`, `"a stored entry is read without inflating it"`, `"an unsupported compression method is refused rather than guessed at"`). | Introduced named constants; deleted prose comment. |
| EZ6 | 83 | 1 | `/** The entry with the given name, or undefined. */` | restates | Restates `zipEntry(archive, name): ZipEntry \| undefined`; held by `.superman/ci/extract-zip.test.ts` (`"an entry that is not there is not invented"`). | Deleted prose comment. |

### `.superman/ci/mutation-budget.test.ts` (33)

| Row | Line (`2bc13dd4`) | # | First words | Class | Destination | Action taken |
|---|---|---|---|---|---|---|
| MB1 | 1–8 | 8 | `// The declared measurement's budget; a policy input, stated as a rule. …` | test (held) | Held by this file's budget tests (`timeoutFactor >= concurrency / 2`, `timeoutMS >= 1_000 * critical.length`, explicit `stryker.config.json` timeout fields); `stryker.config.json` inclusion in `qualityInputsHash` lives in `.superman/ci/bootstrap.json` and `src/gates/stageMutation.ts`. | Deleted 8 prose comments. |
| MB2 | 16 | 1 | `/** The declared mutation policy: the workers, the critical cases, the lanes. */` | name | Renamed local `mutation` -> `declaredMutationPolicy`. | Renamed and deleted prose comment. |
| MB3 | 23 | 1 | `/** The measured measurement's own configuration. */` | name | Renamed local `stryker` -> `strykerConfig`. | Renamed and deleted prose comment. |
| MB4 | 31–32 | 2 | `// An inherited default is not a declaration: it is the tool's number, and…` | test (split) | Split into `"stryker.config.json declares timeoutFactor, timeoutMS and dryRunTimeoutMinutes explicitly"` and `"stryker.config.json dryRunTimeoutMinutes is at least 10 and strictly below DRY_RUN_COUNT_MS"`; assertion messages already state the refusal. | Split test, added `DRY_RUN_COUNT_MS = 660_000`, deleted 2 prose comments. |
| MB5 | 47–51 | 5 | `// The factor multiplies the dry run's own solo figure, so it has to cover…` | test (held) | Held by `"the declared factor covers the contention of the declared workers"` and its assertion message (`concurrency / 2`); measured concurrency calibration lives in `.scratch/superman-v0/mutation-fast-lane-calibration.md`. | Deleted 5 prose comments. |
| MB6 | 59–61 | 3 | `// The measurement runs the suite file by file, so it pays a process start-up…` | name | Named `PER_CRITICAL_CASE_STARTUP_MS = 1_000`; held by `"the declared floor covers the start-up the sequenced run pays"` and its assertion message. | Added named constant and deleted 3 prose comments. |
| MB7 | 70–72 | 3 | `// Stryker 10.1.1 reads mutator.excludedMutations (its stryker-core.json…` | test (held) | Held by `"the measurement excludes exactly the declared literal mutators, through the option Stryker reads"` (`ignoredMutators === undefined` with `"ignoredMutators is not a Stryker 10.1.1 option"` + `excludedMutations` assertion) and recorded in `.scratch/superman-v0/gate1-preparation.md` (item 48). | Deleted 3 prose comments. |
| MB8 | 82 | 1 | `/** The Stryker-only config's test sequencer, over a fake Vitest context. */` | name | Renamed local helper `sequenced` -> `sortWithStrykerSequencer`. | Renamed and deleted prose comment. |
| MB9 | 106 | 1 | `// No cached result: Vitest's own order would run the largest first.` | test (held) | Held by `"with a cold cache the mutant run orders its files smallest first, then by path"` and recorded in `.scratch/superman-v0/gate1-preparation.md` (item 58). | Deleted prose comment. |
| MB10 | 115–122 | 8 | `// Bucketing instant (<50ms) unit files by size prevents millisecond dry-run…` | test (held) | Held by `"with a warm cache the mutant run buckets sub-50ms files by size, then orders >=50ms files shortest first, then smallest, then path, ignoring sticky partial-run failed flags"` and recorded in `.scratch/superman-v0/gate1-preparation.md` (item 67). | Deleted 8 prose comments. |

### `.superman/ci/raw-fixture.test.ts` (13)

| Row | Line (`2bc13dd4`) | # | First words | Class | Destination | Action taken |
|---|---|---|---|---|---|---|
| RFT1 | 1–5 | 5 | `// The shared raw fixture must not let a pnpm command reach the host's…` | workaround | `.archgate/adrs/WRK-015-raw-fixture-toolchain-shims.md` (pnpm 12.29.0 pruning symlinked host `node_modules`); held by `"a pnpm command in the fixture leaves the host's node_modules alone"`. | Landed `WRK-015`; deleted 5 prose comments. |
| RFT2 | 22 (22–27) | 1 | `/** A host tree with one tool and no install state. pnpm decides a tree is out…` | workaround | `.archgate/adrs/WRK-015-raw-fixture-toolchain-shims.md` + renamed local helper `hostModules` -> `createHostModulesWithoutInstallState`. | Landed `WRK-015`, renamed helper, deleted prose comment. |
| RFT3 | 46–47 | 2 | `// The command must not reach the network: the fixture's own dependencies…` | restates | Restates `npm_config_offline: "true"` directly beneath it. | Deleted 2 prose comments. |
| RFT4 | 53 | 1 | `// The host still holds the tool the fixture's command ran.` | restates | Restates `assert.ok(existsSync(join(host, ".bin", "faketool")), "the host's node_modules was rewritten")`. | Deleted prose comment. |
| RFT5 | 58–60 | 3 | `// A child that outlives the suite makes the suite time out, and a timeout…` | test (held) | Held by `"the fixture's gate child is bounded below the suite's own timeout"`; G6's ambiguous-timeout refusal is recorded in `docs/adr/0017-quality-first-local-and-remote-contract.md` and `src/gates/mutation.ts`. | Deleted 3 prose comments. |
| RFT6 | 71 | 1 | `// A computed URL keeps the Deno operational module's ambient Deno declarations out of the Node typecheck.` | workaround | `.archgate/adrs/WRK-015-raw-fixture-toolchain-shims.md` (`tsrs` 7.1.0-rc.4 Node-only typecheck vs `.superman/deno-bootstrap/replay.ts`). | Landed `WRK-015`; deleted prose comment. Also split the multi-helper test at `2bc13dd4` line 89 into 3 one-behavior tests preserving all assertions. |

### `.superman/ci/raw-fixture.ts` (37)

| Row | Line (`2bc13dd4`) | # | First words | Class | Destination | Action taken |
|---|---|---|---|---|---|---|
| RF1 | 1 | 1 | `// Shared fixtures exercise only the protected raw-gates process seam.` | restates | Restates `entrypoint = resolve(here, "../deno-bootstrap/raw-gates.ts")` and `.superman/ci/raw-fixture.test.ts` (`"raw-fixture runGate drives the Deno operational raw-gates evaluator"`). | Deleted prose comment. |
| RF2 | 21 | 1 | `/** Fixtures must never inherit a caller's repository, index, config or templates. */` | test (held) | Held by `.superman/ci/raw-fixture.test.ts` (`"fixtureEnvironment strips inherited git, forge and app variables and disables global and system git config"`). | Deleted prose comment. |
| RF3 | 34 (34–38) | 1 | `/** An owned child is always bounded: an unbounded child outlives the run…` | restates | Enforced by parameter type `options: SpawnSyncOptionsWithStringEncoding & { timeout: number }`, `detached: true`, and `process.kill(-result.pid, "SIGKILL")`; held by `.superman/ci/raw-fixture.test.ts` (`"runOwned executes a bounded child process and captures its output"`). | Deleted prose comment. |
| RF4 | 62 | 1 | `/** Link the repository's installed modules and named binaries into an owned snapshot. */` | name | Renamed private helper `linkTools` -> `linkSnapshotTools`. | Renamed and deleted prose comment. |
| RF5 | 85 | 1 | `/** Materialise an owned snapshot of one committed revision outside the caller's checkout. */` | restates | Restates `ownedSnapshot`; term **Owned snapshot** lives in `GLOSSARY.md`; held by `.superman/ci/raw-fixture.test.ts` (`"ownedSnapshot materializes a committed revision with linked node_modules outside the caller's checkout"`). | Deleted prose comment. |
| RF6 | 111–113 | 3 | `// The fixture's own directory, read the way both runtimes read it: the…` | workaround | `.archgate/adrs/WRK-015-raw-fixture-toolchain-shims.md` (Deno 2.9.9 types `ImportMeta.dirname` as optional). | Landed `WRK-015`; deleted 3 prose comments. |
| RF7 | 129 (129–133) | 1 | `/** The bound a fixture's gate child runs under. It is below the suite's own…` | test (held) | Held by `.superman/ci/raw-fixture.test.ts` (`"the fixture's gate child is bounded below the suite's own timeout"`). | Deleted prose comment. |
| RF8 | 135 (135–139) | 1 | `/** Child bound for G9 process-seam fixtures run under node --test…` | test (held) | Held by `.superman/ci/raw-fixture.test.ts` (`"the fixture's replay child leaves headroom above G9's replay timeout"`). | Deleted prose comment. |
| RF9 | 156 (156–164) | 1 | `/** The approved-base repository a fixture starts from. …` | name | Renamed private type/cache `Template` -> `ApprovedBaseTemplate`, `templates` -> `approvedBaseTemplates`. | Renamed and deleted prose comment. |
| RF10 | 172 | 1 | `/** Write a file into a repository root, creating the directories it needs. */` | restates | Restates `writeIn`'s 2-line body. | Deleted prose comment. |
| RF11 | 178 (178–191) | 1 | `/** Run a Git command in a repository root. The fixture's Git identity…` | name | Renamed private helper `gitIn` -> `runIsolatedGitIn`; explicit `-c init.templateDir=`, `-c user.name=…`, `--git-dir`, `--work-tree` flags express isolation directly. | Renamed and deleted prose comment. |
| RF12 | 223 | 1 | `/** Build the approved-base repository a fixture of this ticket kind starts from. */` | name | Renamed private helper `buildTemplate` -> `buildApprovedBaseTemplate`. | Renamed and deleted prose comment. |
| RF13 | 230–232 | 3 | `// The identity belongs to the repository, not to the commands the fixture…` | restates | Restates `git("config", "user.name", ...)` and `git("config", "user.email", ...)` directly beneath it. | Deleted 3 prose comments. |
| RF14 | 236–239 | 4 | `// The fixture's node_modules is the reviewed tree's, reached by a symlink. …` | workaround | `.archgate/adrs/WRK-015-raw-fixture-toolchain-shims.md` (pnpm 12.29.0 `verify-deps-before-run` pruning symlinked host `node_modules`); held by `.superman/ci/raw-fixture.test.ts` (`"a pnpm command in the fixture leaves the host's node_modules alone"`). | Landed `WRK-015`; deleted 4 prose comments. |
| RF15 | 241 | 1 | `// Native pnpm 12's offline version probe also needs the provisioning lock.` | workaround | `.archgate/adrs/WRK-015-raw-fixture-toolchain-shims.md` (native pnpm 12.29.0 offline probe requiring `pnpm-lock.yaml`). | Landed `WRK-015`; deleted prose comment. |
| RF16 | 271–275 | 5 | `// The Deno quality baseline the cutover records (§17). Every fixture holds…` | test (held) | Held by `.superman/deno-bootstrap/tests/bootstrap.test.ts` (`"the Deno sibling's quality gates report n/a until its own baseline is recorded"`); `§17` citation deleted per ADR 0021. | Deleted 5 prose comments. |
| RF17 | 286–288 | 3 | `// The template is built once per ticket kind and kept for the rest of the…` | restates | Restates `approvedBaseTemplates.get(kind) ?? buildApprovedBaseTemplate(kind)`. | Deleted 3 prose comments. |
| RF18 | 292–293 | 2 | `// The copy is the approved base: the same commit, the same tree and the…` | restates | Restates `cpSync(template.root, root, { recursive: true, verbatimSymlinks: true })`. | Deleted 2 prose comments. |
| RF19 | 300–301 | 2 | `// A developer store is optional. CI puts the pinned pnpm on PATH; skipping the…` | workaround | `.archgate/adrs/WRK-015-raw-fixture-toolchain-shims.md` (`.tools/pnpm` fallback from optional developer store to `which pnpm`) + renamed `preferred` -> `preferredDeveloperStorePnpm`. | Landed `WRK-015`, renamed local, deleted 2 prose comments. |
| RF20 | 373 (373–380) | 1 | `/** The environment the forge gives a run that carries no pull request: …` | restates | Restates `forgeRunEnv`'s 4-line body. | Deleted prose comment. |
| RF21 | 402 | 1 | `/** A candidate change whose base is missing a product symbol the test calls. */` | restates | Restates `missingSymbol`'s 5-line body. | Deleted prose comment. |
| RF22 | 411 (411–414) | 1 | `/** Verify the child timeouts and pass/fail outcomes recorded during a…` | restates | Restates `assertReplayTimeouts` and its assertions; `(decision 61)` citation deleted per ADR 0021. | Deleted prose comment. |

### `.superman/ci/rule-coverage.test.ts` (3)

| Row | Line (`2bc13dd4`) | # | First words | Class | Destination | Action taken |
|---|---|---|---|---|---|---|
| RC1 | 1 | 1 | `// These are callback-boundary tests, not a replacement for the pinned-engine process fixtures.` | restates | Recorded in `.archgate/adrs/SUP-005-no-inline-suppression.md` and `.scratch/comment-policy/spec.md` (*Testing Decisions*), and directly evident from `fixture()` invoking `definition.check(ctx)` with mock `ExternalContext`. | Deleted prose comment. Also renamed origin-based title (`"…enforces full src/ Row A1 checks"` -> `"…enforces Deno exec boundary across src/"`). |
| RC2 | 70 | 1 | `/** A YAML document's content, as the engine's parser returns it. */` | name | Renamed `CheckOptions.yaml` -> `CheckOptions.yamlContent`. | Renamed field and deleted prose comment. |
| RC3 | 1539 | 1 | `// These deliberately inconsistent source/AST responses exercise reconciliation, not parser acceptance.` | name | Incorporated into the test title (`"SUP-005 fails closed on deliberately inconsistent external AST/source JSX responses during reconciliation"`). | Updated test title and deleted prose comment. |
