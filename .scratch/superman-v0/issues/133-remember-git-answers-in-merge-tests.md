# 133: Remember git answers in mutation-shard merge tests

**What to build:** Shared template-repository reuse (`getOrBuildGitTemplate`, `cloneCachedGitRepo`, `execFixtureGit`, `readCommittedHead`, `directGitBinary`) and a sound read-only Git answer memory (`rememberingGitHost`, `registerFakeGitPassthrough`) in `test/support/mutationShardMergeFixtures.ts`, wired across all four mutation-shard merge test files (`test/gate.mutationShardMerge.test.ts`, `test/gate.mutationShardMerge.nightly.test.ts`, `test/gate.mutationShardMerge.nightlyChunkA.test.ts`, and `test/gate.mutationShardMerge.nightlyChunkB.test.ts`) together with two-level base/candidate template reuse in `setupSlowFixture`, without changing any test title, test assertion, test count, or `src/` file. No gate, rule, floor, or test assertion is weakened.

**Why this ticket exists:** Paired with companion ticket 124, the four mutation-shard merge test files (`140` tests on `12577390`: `38` in `test/gate.mutationShardMerge.test.ts`, `23` in `test/gate.mutationShardMerge.nightly.test.ts`, `46` in `test/gate.mutationShardMerge.nightlyChunkA.test.ts`, and `33` in `test/gate.mutationShardMerge.nightlyChunkB.test.ts`, after ticket 108 added one D27 test to ticket 125's 139-test split) spawn roughly 7,000 real `git` processes per run (`git init`, `git add`, `git commit`, `git rev-parse`, `git ls-files`, `git ls-tree`, `git show`, `git status`, `git diff`, `git merge-base`, `git rev-list`, `git symbolic-ref`).

- On `mbp-andre` (`darwin-arm64`), `PATH` resolves `git` to `/usr/bin/git` (Apple's `xcrun` wrapper, ~530–590 ms per spawn; direct Command Line Tools `git` still costs ~264 ms per spawn).
- Running the four files serially (`--maxWorkers=1`) on base `12577390` took `3,708.95 s` (`61 min 48.95 s`) and hit `33` Vitest 60 s / 180 s `TestTimeoutError` failures, making single-worker Vitest runs, G9 90 s single-file replays, and whole-corpus G6 Stryker shards disproportionately slow whenever a mutant reaches the merge suites.

**What it blocks:** The activation of the sharded PR run (`spec/superman-v0-corpus-sharding-activate`), and with it Step C (paired with ticket 124).

**Soundness design (no stale answers or weakened tests)**

1. **Direct Command Line Tools Git resolution (`directGitBinary`) and `execFixtureGit` setup flags:** `directGitBinary` captures `IS_DARWIN_WITH_CLT_GIT` once at module load (so tests that temporarily mutate `process.platform` to `"aix"` do not regress to `/usr/bin/git`) and substitutes `/Library/Developer/CommandLineTools/usr/bin/git` only when `PATH` resolves `git` to `/usr/bin/git`, preserving every custom `PATH` or missing-`git` failure test. `execFixtureGit` invokes `directGitBinary()` with `-c gc.auto=0 -c maintenance.auto=0 -c core.fsync=none` under `GIT_ENV` for fixture repository setup, commits, and detached-`HEAD` checkouts in ephemeral `tmpdir()` directories.
2. **Immutable template repository cloning (`getOrBuildGitTemplate` / `cloneCachedGitRepo`):** Lazily builds canonical Git repositories in worker-scoped temporary directories (cleaned up on process exit) keyed by exact canonical option and file content (`setupFixture` shares one Git template across `k = 2, 3, 6`; `setupSlowFixture` caches both base-commit templates and `(branch, ci, baseFiles, candidateFiles)` candidate templates) and copies into each test's isolated `mkdtempSync` directory so in-test mutations remain completely isolated.
3. **Filesystem-fingerprinted read-only Git answer memory (`rememberingGitHost`):**
   - Non-`git` commands (`node` runtime probes), piped `stdin`, detached processes, non-repository `cwd`s, non-read-only subcommands, `clearEnv: true` calls omitting `PATH`, any custom Git environment override (`GIT_DIR`, `GIT_COMMON_DIR`, `GIT_OBJECT_DIRECTORY`, `GIT_ALTERNATE_OBJECT_DIRECTORIES`, `GIT_REPLACE_REF_BASE`, `GIT_NAMESPACE`, `GIT_WORK_TREE`, `GIT_INDEX_FILE`), and any filesystem error (`EACCES`, `EISDIR`, etc.) during executable or repository/worktree fingerprinting (`try/catch` fail-closed fallback) bypass directly to `nodeHost()`.
   - Only allowlisted read-only subcommands (`rev-parse`, `ls-files`, `ls-tree`, `show`, `symbolic-ref`, `status`, `rev-list`, `merge-base`, `diff`, `cat-file`) after optional `--literal-pathspecs`, `--no-pager`, or `--no-optional-locks` flags are eligible.
   - Every cache key binds `(exeIdentity, gitEnvDigest, repoScopeKey, JSON.stringify(args))`:
     - `exeIdentity` hashes small fake-`git` wrapper scripts (`<= 16 KiB`) by SHA-256 content bytes and system `git` binaries by `(path, dev, ino, size, mtimeMs)`.
     - `gitEnvDigest` hashes sorted `GIT_*` variables (plus `HOME` / `XDG_CONFIG_HOME` whenever `GIT_CONFIG_GLOBAL !== "/dev/null"`).
     - `repoScopeKey` computes live 4-tier filesystem state at spawn time from `inspectGitLayout` (`layout.digest` over `HEAD` validity/state, `.git/objects` and `.git/refs` directory presence, `.git/config`, and `.git/commondir`):
       1. `topo:${layout.digest}` for no-global-flag `rev-parse --show-toplevel` and `rev-parse --absolute-git-dir --git-common-dir --show-toplevel` when `.git/commondir` is absent.
       2. `loose:${layout.digest}:${oids}` for immutable SHA-1 OID queries (`show <40-hex>:<path>`, safe-flag `ls-tree <40-hex>`, non-staged/non-ext-diff/non-textconv two-SHA-1 `diff`, `rev-list --parents -n 1 <40-hex>`, `rev-parse --verify --end-of-options <40-hex>^{commit}`, and two-SHA-1 `merge-base`) gated on the absence of `.git/shallow`, `.git/info/grafts`, and `.git/refs/replace` plus loose-object file existence under `.git/objects/xx/yyyy...`.
       3. `lsfiles:${layout.digest}:${indexSummary.pathsDigest}` for no-global-flag `ls-files -z` when `.git/commondir` is absent and `.git/index` parses as a valid SHA-1-verified DIRC v2 index (`pathsDigest` over `(stageFlags, path)`).
       4. `git:${fullGit}` or `wt:${fullGit}:${worktree}`: full `.git` state digest (`layout.digest`, logical DIRC v2 `logicalDigest` over `(mode, stageFlags, oid, path)` ignoring stat-cache timestamps with raw `.git/index` SHA-256 fallback, `HEAD`, `MERGE_HEAD`, `packed-refs`, `info/exclude`, `.git/refs/**` bytes, and `.git/objects/**` entries), extended to `wt:${fullGit}:${worktree}` via a live recursive working-tree walk for `status`, non-two-OID `diff`, and worktree `ls-files` (skipping `.superman-ci/` only when `.git/info/exclude` excludes `.superman-ci/`, no index entry is tracked under `.superman-ci/`, and no git arg starts with `--ignored`, and bailing out to uncached `nodeHost()` whenever worktree file count exceeds `MAX_WORKTREE_FILES = 500` or any file exceeds `MAX_WORKTREE_FILE_BYTES = 1_048_576` / `1 MiB`). Direct `writeFileSync`, `rmSync`, `symlinkSync`, detached `HEAD`, corrupt `.git`, tracked `.superman-ci/tracked.json`, and mid-merge `now()` working-tree mutations automatically produce distinct keys or bail out fail-closed.
   - Byte-level `REAL_ROOT_BYTES` / `RAW_ROOT_BYTES` tokenization lossless-normalizes `realpathSync(cwd)` and `cwd` across copied fixtures without UTF-8 or NUL corruption. Aborted, signaled, or `> 4 MiB` (`MAX_CACHED_GIT_BYTES`) outputs are never cached on either the `cat-file` or spawned path, preserving `ENOBUFS` `maxBytes` overflow refusals.
   - On cache misses for standard `git` with a valid `.git` layout (`validHead && hasObjects && hasRefs`) and no `shallow`/`info/grafts`/`refs/replace` or custom Git env overrides, a layout-bound per-repo `git cat-file --batch` session (replacing any prior session for `realCwd` if `layout.digest` changes, capped at `MAX_CAT_FILE_SESSIONS = 8` concurrent sessions with LRU `.stop()` eviction and `.unref()` on `proc`, `proc.stdin`, and `proc.stdout`) resolves disk `HEAD` fresh and answers `show <oid>:<path>`, `rev-parse --verify`, and `ls-tree -r [-l|--name-only] -z <oid>`, forwarding `kill()` and exit signals on `spawnFallback()` for any missing, non-matching, or submodule entry and closing all sessions (plus clearing `fakeGitPassthroughs`) in `cleanupMutationShardMergeFixtures()` and on process exit.
   - `fakeGitEnv` registers its rule substrings with `registerFakeGitPassthrough` so matching commands execute the real shell script on disk while unmatched `*) exec realGit "$@"` pass-through calls unwrap `PATH` and hit `gitAnswerMemory`.

**What proves it:** Only test support, the four merge test files, and this ticket file change, and no test is red on the base, so the Kind is `refactor`.

1. **Before/after Vitest wall-clock timings on base `12577390ca1fdb7ad4b5338fb239def9fa570966` (`mbp-andre`, `--maxWorkers=1`):**

| Test file | Tests | Before (`12577390`, `--maxWorkers=1`) | After (`ticket/superman-v0-133`, `--maxWorkers=1`) | Speedup |
| --- | --- | --- | --- | --- |
| `test/gate.mutationShardMerge.test.ts` | 38 | `1,856,385 ms` (`1,856.39 s`, 18 timeouts) | `67,784 ms` (`67.78 s`, 38/38 pass) | `27.4x` |
| `test/gate.mutationShardMerge.nightlyChunkB.test.ts` | 33 | `850,338 ms` (`850.34 s`, 11 timeouts) | `9,015 ms` (`9.02 s`, 33/33 pass) | `94.3x` |
| `test/gate.mutationShardMerge.nightly.test.ts` | 23 | `550,559 ms` (`550.56 s`, 4 timeouts) | `10,374 ms` (`10.37 s`, 23/23 pass) | `53.1x` |
| `test/gate.mutationShardMerge.nightlyChunkA.test.ts` | 46 | `449,288 ms` (`449.29 s`, 46/46 pass) | `13,198 ms` (`13.20 s`, 46/46 pass) | `34.0x` |
| **Total (`4` files)** | **140** | **`3,708.95 s` (`107` pass, `33` timeouts)** | **`102.23 s` (`140/140` pass)** | **`36.3x`** |

With `--no-isolate --maxWorkers=1` (shared in-process cache across all four files, matching a persistent Stryker Vitest worker), all `140/140` tests pass in `94.24 s` (`nightly.test.ts` `7,045 ms`, `nightlyChunkB.test.ts` `7,067 ms`), and `test/gate.mutationShardMerge.test.ts` (`67.78 s`) sits comfortably below G9's `90,000 ms` single-file replay cap.

2. **Targeted Stryker Git-seam mutant-kill proof (`--concurrency 1`, running exclusively the four `test/gate.mutationShardMerge*.test.ts` files):**

Evaluated across all eight Git-plumbing regions of `src/gates/mutationShardMerge.ts` (lines 248–257 `runGit`, lines 274–305 `resolveReceiptPath`, lines 1930–1942 `fallbackIdentityFor`, lines 2068–2077 `runGitAllowFailure`, lines 2567–2580 `deriveTighteningExpectation`, lines 3080–3088 `runSlowMerge` `rev-parse`, lines 3116–3126 `runSlowMerge` pre-merge `status --porcelain=v1 -z`, and lines 3255–3266 `runSlowMerge` post-merge `status --porcelain=v1 -z`):

| Metric | Result |
| --- | --- |
| Dry-run (`140` tests, `perTest` coverage) | `1m 42s` (`98,355 ms` net, `3,814 ms` overhead) |
| Instrumented / excluded by project settings | `165` / `65` |
| Evaluated non-excluded mutants | `100` |
| Killed / Survived / Timed out / No coverage / Errors | `100` / `0` / `0` / `0` / `0` (`100.00%` mutation score) |
| Average tests run per mutant | `5.36` |

**Scope boundary:** `test/support/mutationShardMergeFixtures.ts`, `test/gate.mutationShardMerge.test.ts`, `test/gate.mutationShardMerge.nightly.test.ts`, `test/gate.mutationShardMerge.nightlyChunkA.test.ts`, `test/gate.mutationShardMerge.nightlyChunkB.test.ts`, and this ticket file. Unchanged: `src/**`, all 140 test titles, test assertions, and test counts across the four merge test files, every other test file, and every protected path.

**Blocked by:** 125

**Status:** resolved

**Kind:** refactor

- [x] All 140 tests across `test/gate.mutationShardMerge.test.ts` (38), `test/gate.mutationShardMerge.nightly.test.ts` (23), `test/gate.mutationShardMerge.nightlyChunkA.test.ts` (46), and `test/gate.mutationShardMerge.nightlyChunkB.test.ts` (33) pass unchanged at `--maxWorkers=1` (`102.23 s` vs `3,708.95 s` before; `36.3x` speedup), with zero `src/` or test-assertion changes.
- [x] Every cached Git answer is bound to the Git executable identity, effective Git environment, exact arguments, and live 4-tier repository/index/worktree filesystem state at spawn time (with fail-closed `nodeHost()` fallback on custom Git env overrides, worktree size caps, or filesystem errors) so broken-Git, dirty-tree, detached-`HEAD`, symlink, fake-`PATH`, and `ENOBUFS` overflow tests never receive stale answers.
- [x] Targeted Stryker execution (`--concurrency 1`) of the four merge test files across all eight Git-plumbing regions of `src/gates/mutationShardMerge.ts` kills `100/100` non-excluded mutants (`100.00%` mutation score) with `0` timeouts and `0` errors.
- [x] No new prose comment or inline suppression is introduced (G13 passes) and no protected path changes.
- [x] `biome ci`, `tsrs --noEmit`, `knip`, `jscpd`, `archgate check --strict`, and `superman gate pre-commit` pass.
