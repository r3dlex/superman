# Architecture Restructuring & Bootstrap Retirement

**Status:** Gate 1 architecture-restructuring amendment (`spec/superman-v0-architecture`), integrated in place into [`spec.md`](spec.md) §5.1, §5.4, §12.1 and §14; its first version was measured on `origin/main` at `515af76a`, and the 2026-12-22 amendment below names the commit of the present figures.
**Amended (2026-12-16):** `spec/superman-v0-burn-down-first` changed the order and the blockers of Tickets 69–72 (comment-policy C36, C37; §5.3) and §7's sentence on refactor assertions (comment-policy C36).
**Amended (2026-12-22):** `spec/superman-v0-architecture-resume` changed the order to 72 -> Step C -> 70 -> 71 with 69 alongside 72, split Ticket 69 into 111, 112, and 69, added Ticket 113, folded Step A into this PR, ended the hold of 2026-12-16, and corrected the tickets ([architecture-order-decisions.md](architecture-order-decisions.md), AO1 to AO6). All citations, line counts and totals in §1 and §4 to §7 were measured again on `main` at `b3be22a7`, except where a sentence names another commit. They hold at `79a91790`, to which all line numbers now refer: the one commit between the two (PR #198) changes eight test files, `.superman/comment-baselines.json`, and one comment-policy ticket. Ticket 102 has merged since (PR #197, `d1cca515`). It changes `src/cli.ts`, `src/gates/{gateRunner,mutationShard,stageMutation,stageQuality}.ts`, and four test files, so in these nine files a line number holds for `79a91790`, not for `d1cca515`. Later merges shift more lines; `git show 79a91790:<path>` shows the text that is meant (§9.1, choice 25).
**Tickets (in execution order):** `spec/superman-v0-architecture-resume` (§5.3) -> [72](issues/72-retire-deno-bootstrap-and-migrate-critical-cases.md) -> Step C (`spec/superman-v0-deno-bootstrap-retire-activate`) -> [113](issues/113-stop-reading-the-deno-twins-paths.md) -> [70](issues/70-gates-decomposition-and-mutation-engine-seam.md) -> [71](issues/71-platform-policy-comments-and-cli-domains.md). [111](issues/111-core-primitives-and-policy-defaults.md) -> [112](issues/112-core-jsonc-and-toml-parsers.md) -> [69](issues/69-core-kernel-and-cycle-break.md) run alongside 72 and must merge before Step C and 70.
**Zero overlap:** This spec-kind PR touches only `.scratch/superman-v0/` (this document, `architecture-order-decisions.md`, the in-place `spec.md` amendment in §5.1/§5.4/§12.1/§14/§17, `INDEX.md`, tickets `69`–`72`, `111`, `112`, and `113`, the follow-up lines of tickets `98`, `99`, `102`, `104`, and `105`, and the anchor rule in ticket `104`) and modifies no `src/`, `test/`, ADR, workflow, root document, protected policy input, or `.gitignore`.

> **Verified `.gitignore` / `qualityInputsHash` invariant:** `computeCanonicalQualityInputsHash()` in `src/gates/stageMutation.ts:353-356` hashes every tracked `.gitignore` and `.ignore` file (`ignoreInputs`) into `qualityInputsHash` (`superman.bootstrap-quality/3`). Modifying `.gitignore` in this spec-kind PR would shift `qualityInputsHash` and force a full-corpus Gate 1 baseline refresh. `.gitignore` is therefore left untouched here; adding `stryker-setup-*.js` to `.gitignore` is scheduled for the one protected-path follow-up PR that retires `.superman/deno-bootstrap/` and refreshes the baseline anyway (Step C, §6.2).

## 1. Problem Statement

At `79a91790`, the product `src/` tree holds **190 files** (**79,809 lines**: 188 TypeScript files plus 2 C# comment-source files; 142 files and 55,310 lines at `515af76a`). Rapid incremental delivery of tickets produced working gates and CLI commands, but left five structural debts that increase agent context cost, block clean multi-language mutation engines (ADR 0020), and keep **35,304 lines** of superseded bootstrap, helper, and probe code alive in the repository (plus 4 relocated runtime manifests totaling 83L = **35,387 lines** across **62 files** at legacy paths):

1. **Monolithic gate drivers.** Twenty-two files exceed 850 lines: `src/gates/stageMutation.ts` (3,487L), `src/gates/stageQuality.ts` (2,195L), `src/gates/mutationEngineRunner.ts` (2,016L), `src/affected/rust.ts` (2,001L), `src/gates/mutationShardMerge.ts` (1,747L), `src/gates/muexEngine.ts` (1,263L), `src/gates/mutation.ts` (1,173L), `src/gates/qualityRecord.ts` (1,172L), `src/wiki/check.ts` (1,138L), `src/gates/directGates.ts` (1,132L), `src/gates/replay.ts` (1,117L), `src/gates/mutationEngine.ts` (1,058L), `src/affected/haskellParsers.ts` (1,047L), `src/wiki/yaml.ts` (1,021L), `src/gates/gateRunner.ts` (992L), `src/affected/elixir.ts` (981L), `src/gates/cargoMutantsEngine.ts` (909L), `src/affected/tsResolve.ts` (905L), `src/gates/broadAudit.ts` (901L), `src/codegraph.ts` (900L), `src/affected/pythonConfig.ts` (873L), and `src/gates/commentTsScanner.ts` (863L). `stageMutation.ts` and `mutation.ts` mix Stryker-specific process invocation with engine-neutral G6 accounting. Tickets 35 to 37 have since built ADR 0020's seam (`MutationEngineAdapter`, `src/gates/mutationEngine.ts:170`) with muex and cargo-mutants behind it; Stryker's own run code is the only part still outside.
2. **Inverted cross-domain edges and directory cycles.**
   - `src/canonicalJson.ts` imports `sorted()` from `src/receipt.ts` (pure kernel utility depending on receipt serialization).
   - `src/glob.ts:1` imports `escapeRegex` from `src/remote.ts` (pure kernel glob matcher depending on L1 Git remote utilities).
   - `src/identity.ts:3` imports `AgentIdentity` and `AppIdentity` from `src/config.ts` (L1 platform identity depending upward on L2 policy config).
   - `src/receipt.ts:5` imports `readSchema` and `validateSchema` from `src/schema.ts` and `src/receipt.ts:3` imports `AffectedReceiptBlock` from `src/affected/types.ts` (receipt writer coupling across schema and L3 affected types).
   - `src/gates/effectiveConfig.ts`, `src/gates/pathPolicy.ts`, and `src/gates/protectedFields.ts` import policy defaults (`protectedList`, `normalizeAdrsDir`, `PROTECTED_PACKAGE_POINTERS`) from `src/templates/config.ts` (`gates -> templates`).
   - `src/affected/tsResolve.ts` imports `parseJsonc` from `src/gates/effectiveConfig.ts`, and `src/affected/mutationConsumer.ts` imports `resolveEnclosingSelectors` from `src/gates/mutationScope.ts`, while `src/gates/pathPolicy.ts` imports `parseNameStatusZ` from `src/affected/gitDiff.ts` — creating a bidirectional `affected <-> gates` directory cycle.
   - Eleven files under `src/release/` (`assemble`, `checksums`, `common`, `compile`, `conformance-checks`, `conformance`, `import-audit`, `manifest`, `provenance-validate`, `provenance`, `startup-env`) import low-level FS, hashing, and key-sorting utilities (`inspectDirectoryRoot`, `inspectNestedDirectory`, `inspectOptionalRegularFile`, `walkRegularFiles`, `sha256Bytes`, `isCommitSha`, `sortedRecord`) from `src/skills-policy.ts`. Two more `release` files reach into `src/gates/`: `src/release/import-audit.ts -> src/gates/mutationScope.ts` (`scanTokens`, `mapBrackets`) and `src/release/manifest.ts -> src/gates/toolAssets.ts`.
   - Five modules under `src/mergeReady/` (`coverageReplay`, `executionIdentities`, `mutationAudit`, `pathPolicy`, `qualityAccounting`) hold 14 imports into `src/gates/` (`commentGate`, `coverage`, `pathPolicy`, `ciAccounting`, `toolAssets`, `broadAudit`, `effectiveConfig`, `traceability`, `qualityPolicy`).
   - `src/templates/lock.ts` imports `CODEGRAPH_PIN` from `src/codegraph.ts`, coupling adoption templates to the CodeGraph integration module.
   - `src/commands/init.ts` imports `src/gates/commentBaselines.ts`.
   - Since `515af76a`, `src/config.ts`, `src/templates/{config,ci}.ts`, `src/gates/{inventories,qualityRecord}.ts`, `src/doctor.ts`, and `src/commands/init.ts` import the mutation-engine files under `src/gates/` for engine names, default versions, and config validation. Ticket 70 moves these declarations to `src/policy/mutationEngines.ts`.
3. **Duplicated syntax parsers, policy loaders, and raw Git spawns.**
   - **3 TOML parsers:** `src/affected/pythonConfig.ts`, `src/codegraph.ts`, and `src/harness.ts`. A line scanner for Cargo TOML (`src/gates/cargoMutantsEngine.ts:228`, `:271`) and a YAML parser (`src/wiki/yaml.ts`, `src/wiki/yamlScalar.ts`) arrived later; no ticket here covers them.
   - **4 JSONC strippers:** `src/gates/effectiveConfig.ts` (`parseJsonc` / `parseJsoncStrict`), `src/affected/turboProvider.ts` (`stripJsoncComments`), `src/codegraph.ts` (`stripJsonc`), and `src/gates/commentScanner.ts` (`scanJsonComments`).
   - **3 `src/` TypeScript lexers:** `src/affected/tsParser.ts` (`lexTs`, 554L), `src/gates/commentTsScanner.ts` (`scanTsJsComments`, 863L), and `src/gates/mutationScope.ts` (`scanTokens`, 554L — also consumed by `src/release/import-audit.ts`), plus `stripJsComments` in `src/gates/effectiveConfig.ts`.
   - **Fragmented protected-policy loaders:** `.superman/ci/bootstrap.json` is parsed independently across **12** files (`src/affected/model.ts`, `src/gates/{effectiveConfig,gateRunner,inventories,mutationShardMerge,stageMutation,stageQuality}.ts`, `src/mergeReady/{executionIdentities,mutationAudit,policyLoader,qualityAccounting,runtimeIdentity}.ts`), and `.superman/ci/execution-profiles.json` across 4 files (`src/gates/{executionProfiles,mutationShardMerge}.ts`, `src/mergeReady/{executionIdentities,policyLoader}.ts`, with `executionProfiles.ts` duplicating recursive key sorting in `sortValue`).
   - **20 files invoking `["git", ...]` directly:** 19 callers outside `src/git.ts` (`src/affected/gitDiff.ts`, `src/doctor.ts` [4 sites], `src/gates/cargoMutantsEngine.ts` [2 sites], `src/gates/effectiveConfig.ts`, `src/gates/gateRunner.ts`, `src/gates/mutationShard.ts`, `src/gates/mutationShardMerge.ts`, `src/gates/pathPolicy.ts`, `src/gates/preCommit.ts`, `src/gates/replay.ts`, `src/gates/stageQuality.ts`, `src/gates/traceability.ts`, `src/merge-ready.ts`, `src/pr.ts` [2 sites], `src/release/conformance-checks.ts`, `src/skills.ts`, `src/tickets.ts` [4 sites], `src/wiki/check.ts`, `src/wiki/cli.ts` [2 sites]) bypass `src/git.ts`.
4. **Unwired external comment sources, scattered mutation deadlines, and dead duplicates.**
   - All 5 external comment-source modules (`src/gates/commentSource{Python,Elixir,Haskell,Rust,Csharp}.ts`, 575L + 53L C# helper) have zero `src/` importers; only tests (`test/commentSource*.test.ts`, `test/gate.comments.sources.test.ts`) import them, because `schema/config.v1.json:457-540`, `src/config.ts:110-119`, and `src/gates/commentGate.ts:317-369` (`resolveLanguageSource`) do not yet declare a config shape or runtime wiring for built-in external sources (aligned with `.scratch/comment-policy/spec.md:105` and `.scratch/comment-policy/spec.md:156`). Ticket 71 (`Kind: refactor`) groups these files under `src/gates/comments/external/*` strictly without changing observable G13 behavior, deferring config-schema and live registry wiring to a separate `Kind: behavior` follow-up.
   - Mutation lane deadline and cap constants are scattered across `src/gates/mutation.ts` (`LANE_LIMITS`: `normal` 2m/5m/15m, `slow` 30m/60m/90m, `broad` 30m/60m/120m), `src/gates/stageMutation.ts` (`DRY_RUN_COUNT_MS` 11m, `FAST_CHANGED_LINE_TARGET_MS` 15s, `FAST_REFRESH_STRYKER_MS` 25m, `SLOW_REFRESH_STRYKER_MS` 270m / 300m cap, `WHOLE_SCOPE_MS` 60m / 150m cap), `src/gates/broadAudit.ts` (`DEFAULT_NORMAL_P95_TARGET_MS` 15s), `src/gates/mutationShard.ts` (`NIGHTLY_SHARD_STRYKER_MS` 50m), `src/gates/mutationShardMerge.ts` (`SHARD_JOB_CAP_MS` 60m), `src/gates/mutationEngineRunner.ts` (`SLOW_LANE_CAP_MS` 50m, `CORPUS_OR_BROAD_CAP_MS` 60m), `src/gates/mutationEngine.ts` (`NORMAL_LEG_JOB_CAP_SECONDS` 4,500), and `src/gates/mutation.ts` again (`SINGLE_REPLAY_CAP_MS` 2m, `CRITICAL_CASE_TIMEOUT_MS` 10m). `SLOW_LANE_CAP_MS` and `LANE_LIMITS.slow` name two different limits for the slow lane.
   - `src/release-tree.ts` (500L) has zero `src/` importers and is imported only by **3** product tests (`test/codegraph.smoke.test.ts:22`, `test/release-tree.test.ts:16`, and `test/biome.plugin.process.test.ts:9`; `test/harness.test.ts:1289` mentions `"release-tree"` only in a prose comment, not an import) plus protected `.superman/deno-bootstrap/tests/harness-catalogs.test.ts:35`; it implements the fixture release-archive APIs (`RELEASE_ARCHIVE_FORMAT = "superman.release-archive/1"`, `buildFixtureReleaseArchive`, `encodeReleaseArchive`, `decodeReleaseArchive`, `extractReleaseArchive`, `verifyExtractedReleaseTree`, and `isAllowlistedReleasePath`) verified in **spec §12.1**, not the production tar.gz bundle assembly in `src/release/{assemble,tar}.ts`. Ticket 71 therefore relocates this test-fixture helper out of `src/` into `test/support/releaseTree.ts` (preserving every assertion and the fixture archive's behavior) rather than deleting it or migrating its tests onto `src/release/{assemble,tar}.ts`.
   - `src/cli.ts` hand-rolls argument loops per command and dispatches `hook pre-commit` inside `dispatchGate()`, while `src/cli.ts:30-31` (`USAGE`, pinned by exact-match assertions in `test/cli.test.ts:17-18`, `test/cli.test.ts:34`, `test/cli.test.ts:53`, `test/cli.test.ts:61`, `test/cli.test.ts:69`, `test/cli.test.ts:125`, `test/cli.test.ts:259-283`, `test/cli.test.ts:332`, `test/cli.test.ts:457`) omits `hook pre-commit`, `init` flags, `--mutation-engine`, and `--mutation-shard`. Ticket 72 leaves `USAGE` untouched when adding `gate coverage` (matching `hook pre-commit`), and Ticket 71 (`Kind: refactor`) restructures routing and separates `hook pre-commit` dispatch while keeping `USAGE` byte-identical, deferring help-text updates (listing `hook pre-commit`, `gate coverage`, and `init` flags) to a separate `Kind: behavior` follow-up.
5. **Retained `.superman/deno-bootstrap/` and historical probes blocking file relocations.** Even after CI cut over to `src/main.ts` (`spec/superman-v0-gate-ci`), `.superman/deno-bootstrap/` retains **46 files / 26,362 lines** (42 deletable files / 26,279L carrying 1,720 frozen prose comments + 4 runtime manifests / 83L to relocate) because CI still runs `.superman/deno-bootstrap/coverage.ts`, those 4 runtime manifests live inside it, all 8 critical mutation cases still target legacy bootstrap modules, and `qualityInputsHash` hashes `.superman/deno-bootstrap/{quality,replay}.ts`. Fifteen historical probe/candidate artifacts under `.scratch/superman-v0/` add another **9,019 lines** (~9.0kL, 162 prose comments). Crucially, four protected bootstrap tests run by `.github/workflows/ci.yml:236` -> `coverage.ts` and `knip.json:4-10,13` directly import or resolve six `src/` files:
   - `src/release-tree.ts` (`.superman/deno-bootstrap/tests/harness-catalogs.test.ts:35`)
   - `src/config.ts` (`.superman/deno-bootstrap/tests/harness-catalogs.test.ts:27`, `.superman/deno-bootstrap/tests/release-assets.test.ts:26`)
   - `src/harness.ts` (`.superman/deno-bootstrap/tests/harness-catalogs.test.ts:34`)
   - `src/runtime.ts` (`.superman/deno-bootstrap/tests/launch.test.ts:33`)
   - `src/gates/toolAssets.ts` (`.superman/deno-bootstrap/tests/release-assets.test.ts:27`, `.superman/deno-bootstrap/tests/transition.test.ts:48`)
   - `src/gates/inventories.ts` (`.superman/deno-bootstrap/tests/transition.test.ts:47`)

   Deleting `src/release-tree.ts` or moving any of those five files before `.superman/deno-bootstrap/` is retired would break G2 (`coverage.ts`) and G3 (`knip`) on a ticket PR (which cannot edit protected `.superman/deno-bootstrap/` or `knip.json`). Furthermore, the legacy Deno twin refuses gate IDs above `G11`, blocking `.superman/ci/bootstrap.json` stage lists from listing `G12` and `G13`. Bootstrap retirement (Ticket 72 + Step C) therefore executes **before** Ticket 70's splits, Ticket 71's file relocations, and the relocation of the `src/release-tree.ts` fixture helper to `test/support/releaseTree.ts`.

## 2. Target 9-Component / 7-Layer Acyclic Architecture

The target architecture organizes `src/` into **9 domain/infrastructure components across Layers L0–L5**, wired together by the thin **L6 CLI composition root** (`src/main.ts` + `src/cli/**`), forming a strict **7-layer acyclic graph** (`L0` -> `L6`). Every dependency points strictly downward to lower layers; peer components on the same layer never import each other.

```mermaid
flowchart TD
    CLI["L6: CLI Composition Root (src/main.ts, src/cli/)"]
    ADM["L5: 8. admission (src/admission/)"]
    WF["L5: 9. workflow (src/workflow/)"]
    GATES["L4: 6. gates (src/gates/)"]
    REL["L4: 7. release (src/release/)"]
    AFF["L3: 4. affected (src/affected/)"]
    SKL["L3: 5. skills (src/skills/)"]
    POL["L2: 3. policy (src/policy/, src/templates/)"]
    PLAT["L1: 2. platform (src/exec.ts, src/platform/)"]
    CORE["L0: 1. core (src/core/)"]

    CLI --> ADM
    CLI --> WF
    CLI --> GATES
    CLI --> AFF
    CLI --> SKL
    CLI --> PLAT

    ADM --> AFF
    ADM --> POL
    ADM --> PLAT
    ADM --> CORE

    WF --> AFF
    WF --> SKL
    WF --> POL
    WF --> PLAT
    WF --> CORE

    GATES --> AFF
    GATES --> SKL
    GATES --> POL
    GATES --> PLAT
    GATES --> CORE

    REL --> SKL
    REL --> POL
    REL --> PLAT
    REL --> CORE

    AFF --> POL
    AFF --> PLAT
    AFF --> CORE

    SKL --> POL
    SKL --> PLAT
    SKL --> CORE

    POL --> PLAT
    POL --> CORE

    PLAT --> CORE
```

### Layer and Component Responsibilities

| Layer | # | Component | Directory / Anchored Paths | Allowed Lower Layers | Owns |
|---|---|---|---|---|---|
| **L0** | 1 | `core` | `src/core/**` | Node built-ins only (`node:crypto`, `node:fs`, `node:os`, `node:path`, `node:url`, `node:zlib`) | Pure deterministic kernel: strict JSON (`json.ts`), canonical JSON owning `sorted()` & `sortedRecord()` (`canonicalJson.ts`), SHA-256 & commit-SHA helpers (`hash.ts`), regular-file & symlink-free FS traversal (`fsSafe.ts`), glob/branch matching & `escapeRegex` (`glob.ts`), pure receipt-block & target leaf types (`receiptTypes.ts`: `AffectedReceiptBlock`, `AffectedTargetKind`, `ConfiguredTypecheck`, `ChangedFile`, `GitChangeStatus`, and pure sub-types), text diff & formatting (`diff.ts`, `line.ts`), shared lexer and parser code (`syntax/{tsLexer,jsonc,toml,yamlScanner}.ts`). Zero process/network I/O. |
| **L1** | 2 | `platform` | `src/exec.ts` *(pinned)*, `src/platform/**` | `L0` (`core`) | Subprocess seam (`src/exec.ts`), tool runner & environment (`runTool.ts`, `toolEnv.ts`, `provision.ts`, `runtime.ts`), unified Git client (`git.ts`, sole owner of `["git", ...]` and `parseNameStatusZ`), GitHub Forge & App identity (`forge.ts`, `identity.ts` owning `AgentIdentity` & `AppIdentity`, `remote.ts`). Zero imports from `L2`–`L6`. |
| **L2** | 3 | `policy` | `src/policy/**`, `src/templates/**` *(with `src/templates/runtime.ts` pinned)* | `L0`–`L1` (`core`, `platform`) | Embedded JSON schemas (`schema.ts`), deterministic receipt writer & formatter (`receipt.ts`, peer to `schema.ts`, importing `AffectedReceiptBlock` from `L0 core/receiptTypes.ts`), repo config & shared defaults (`config.ts`, `repoConfig.ts`, `load.ts`, `defaults.ts` owning `protectedList`, `normalizeAdrsDir`, `PROTECTED_PACKAGE_POINTERS`, `CODEGRAPH_PIN`), single-source mutation lane deadline and cap constants (`mutationBudgets.ts`, consolidating live runtime values unchanged and consumed downward by both `policy/broadAudit.ts` and `gates/mutation/*`), mutation-engine declarations and their validation (`mutationEngines.ts`), PR-body and runner-label rules (`prBody.ts`, `runnerRouting.ts`), protected-path & field policy (`effectiveConfig.ts`, `protectedFields.ts`, `pathPolicy.ts`, `ratchetPolicy.ts`, `traceability.ts`), unified protected-policy loaders & records (`bootstrap.ts`, `executionProfiles.ts`, `toolAssets.ts`, `qualityPolicy.ts`, `qualityRecord.ts`, `inventories.ts`, `ciAccounting.ts`, `coveragePolicy.ts`, `commentBaselines.ts`, `commentDirectives.ts`, `broadAudit.ts`, `lock.ts`, `vault.ts`, `lefthookPaths.ts`), and adoption templates (`src/templates/**`, importing only `L0`–`L2`, never imported by `L4 gates`). |
| **L3** | 4 | `affected` | `src/affected/**` (with `providers/**`), `src/cache/**` *(stays in place)* | `L0`–`L2` (`core`, `platform`, `policy` excl. `templates`) | Shared change model (`types.ts` re-exporting `L0 core/receiptTypes.ts`, `model.ts`, `changedPaths.ts`, `gitDiff.ts`, `workingTree.ts`, `forceFull.ts`, `dependents.ts`, `compilerProjects.ts`, `runtimeIdentity.ts`, `providers.ts`, `cli.ts`) grouped ecosystem providers (`providers/{ts,monorepo,elixir,rust,python,haskell,csharp}/*`), and the gate cache with its safety ledger (`src/cache/**`, `safetyLedger.ts`), whose keys come from the change model. |
| **L3** | 5 | `skills` | `src/skills/**` | `L0`–`L2` (`core`, `platform`, `policy` excl. `templates`) | Skill catalog/lock sync & verify (`skills.ts`, `policy.ts`), harness manifests & config (`harness.ts`), CodeGraph integration (`codegraph.ts`, `codegraphProbe.ts`). Peer-isolated from `affected`. |
| **L4** | 6 | `gates` | `src/gates/**`, `src/wiki/**` *(stays in place)* | `L0`–`L3` (`core`, `platform`, `policy` excl. `templates`, `affected`, `skills`) | Gate evaluators & stage runners: `direct/*` (G1, G2, G3, G7, G10, G11, G12), `coverage/collector.ts` (migrated from `.superman/deno-bootstrap/coverage.ts`), `duplication/jscpd.ts` (G5), `comments/*` (G13 gate, scanners, grouped `external/*` comment sources — retaining existing G13 resolution behavior in Ticket 71; live config-schema and registry wiring deferred to a `Kind: behavior` follow-up), `mutation/*` (`engines/stryker.ts` behind the ADR 0020 seam, change selection, critical cases, dispositions, `qualityInputsHash`, comparison, stage driver; reading deadlines from `L2 policy/mutationBudgets.ts`), `replay.ts` (G9), `scope.ts`, `gateScopes.ts`, `preCommit.ts`, slimmed `stageQuality.ts` + `snapshot.ts` + `runtimeIdentity.ts`, `gateRunner.ts`, the other engine and shard files in place (`mutationEngine.ts`, `mutationEngineRunner.ts`, `cargoMutantsEngine.ts`, `muexEngine.ts`, `mutationShard.ts`), and the G12 wiki checks (`src/wiki/**`). |
| **L4** | 7 | `release` | `src/release/**` | `L0`–`L3` (`core`, `platform`, `policy` [incl. `templates/runtime.ts`], `skills` [`harness.ts`]) | Release bundle assembly, manifest, checksums, tar, Deno compile, import-audit (via `L0 core/syntax/tsLexer.ts`), platform-inspect, provenance, startup-env, conformance. Peer-isolated from `gates`; the test-only `src/release-tree.ts` fixture archive helper is relocated to `test/support/releaseTree.ts` in Ticket 71 after Step C, preserving its assertions. |
| **L5** | 8 | `admission` | `src/admission/**` | `L0`–`L3` (`core`, `platform`, `policy` excl. `templates`, `affected`) | Live-forge merge admission (`mergeReady.ts`, `policyLoader.ts`, `coverageReplay.ts`, `executionIdentities.ts`, `mutationAudit.ts`, `pathPolicy.ts`, `qualityAccounting.ts`, `runtimeIdentity.ts`, `types.ts`) and post-merge compliance & selection-miss tracking audit (`audit.ts`, `audit/*`, which reads the safety ledger and cache keys of `affected`). Zero imports from `gates`. |
| **L5** | 9 | `workflow` | `src/workflow/**` | `L0`–`L3` (`core`, `platform`, `policy` [incl. `templates`], `affected`, `skills`) | Local & PR operator workflows: tracker & claims (`tickets.ts`, `claim.ts`, `claimRecord.ts`, `next.ts`), PR creation (`pr.ts`), repository diagnostics (`doctor.ts`), adoption scaffold (`init.ts`), controlled hook wrapper (`hookPreCommit.ts`). Peer-isolated from `admission`. |
| **L6** | — | `cli` *(composition root)* | `src/main.ts` *(pinned)*, `src/cli/**` | `L0`–`L5` | Thin entrypoint (`src/main.ts`) and pure TypeScript declarative command router (`src/cli/{index,router,usage}.ts`, using only the 6 allowlisted `node:*` built-ins in `src/release/import-audit.ts:8` — zero `"node:util"`) wiring `affected`, `skills`, `gates`, `admission`, and `workflow`. Holds zero business logic or direct subprocess/FS I/O. |

### Pinned Paths Governed by Existing ADRs and CI

Three files remain at their exact existing paths so Tickets 69–72, 111, 112, and 113 never collide with protected Archgate rules or CI entrypoints (plus any primary disposition-bound file pinned in place per §5.2 option (b), and `src/biome/no-comments.ts`, which `biome.json` will name once comment-policy C51 is done and which has no import in either direction):

1. **`src/exec.ts`** (logically L1 `platform`) — exact product exec seam hardcoded in `.archgate/adrs/SUP-002-exec-boundary.rules.ts:3` (`EXEC_SEAMS = ["src/exec.ts", ".superman/deno-bootstrap/exec.ts"]`) and ADR 0016. `src/platform/` consumes/re-exports `../exec.ts` without relocating it.
2. **`src/templates/runtime.ts`** (logically L2 `policy`) — exact path hardcoded in `.archgate/adrs/SUP-002-exec-boundary.rules.ts:13` (`GENERATED_HOOK_TEMPLATE = "src/templates/runtime.ts"`, Decisions 56 and 60). All `src/templates/*.ts` remain in `src/templates/` under L2 `policy`.
3. **`src/main.ts`** (logically L6 `cli`) — exact entrypoint invoked by `.github/workflows/ci.yml`, `.superman/hooks/pre-commit`, `.superman/release/manifest.json`, and `package.json`.

## 3. Layer Rules for Future `SUP-013-module-boundaries`

After Ticket 71, `spec/comment-policy-burn-src-dispositions-ticket-71` and the shim-cleanup ticket (§5.2) merge, a dedicated Gate 1 spec-kind PR (`spec/superman-v0-module-boundaries`) will introduce `docs/adr/0023-module-boundaries.md` and `.archgate/adrs/SUP-013-module-boundaries.{md,rules.ts}` mechanically enforcing seven invariants over `src/**/*.ts`:

| Rule ID | Invariant | Failure Condition |
|---|---|---|
| `SUP-013.1` | **Strict downward layering** | Any relative import from layer `L_i` to `L_j` where `j > i` fails (using the exact component path table in §2, including `src/cache/**` as `affected`, `src/wiki/**` as `gates`, and any disposition-pinned paths mapped to their logical layer per §5.2). |
| `SUP-013.2` | **Peer isolation** | Any import between `affected` and `skills` (L3), between `gates` and `release` (L4), or between `admission` and `workflow` (L5) fails. |
| `SUP-013.3` | **Acyclic graph** | Any strongly connected component of size > 1 across `src/**/*.ts` (file-level or component-level cycle) fails. |
| `SUP-013.4` | **Sole Git invocation boundary** | Any subprocess argv array beginning with `"git"` outside `src/platform/git.ts` (or `src/git.ts` if pinned per §5.2) fails (mirroring `SUP-002`'s exec seam). |
| `SUP-013.5` | **Templates isolation** | Any import into `src/templates/**` from `src/gates/**`, `src/affected/**`, `src/skills/**`, or `src/admission/**` fails; only `src/workflow/**`, `src/release/conformance.ts`, and `src/templates/**` itself may import `src/templates/**`. |
| `SUP-013.6` | **Admission & release independence from gates** | Any import into the logical `L4 gates` component (excluding any `L2 policy` file pinned under `src/gates/` per §5.2(b), such as `src/gates/effectiveConfig.ts` imported by `src/mergeReady/mutationAudit.ts:3`, consistent with `SUP-013.1` and `SUP-013.4`) from `src/admission/**` or `src/release/**` fails. |
| `SUP-013.7` | **Pure kernel boundary** | Any import of `src/exec.ts`, `src/platform/**`, or `node:child_process` from `src/core/**` fails; `src/core/**` imports only `src/core/**` and allowlisted pure Node built-ins (`node:crypto`, `node:fs`, `node:os`, `node:path`, `node:url`, `node:zlib`). |

## 4. Complete Current-to-Target File Mapping (All 190 `src/` Files)

Every file present in `src/` at `79a91790` (190 files / 79,809 lines) is mapped below. The tables L0 to L6 hold the 142 files of the first mapping (58,575 lines now); the last table holds the 48 files (21,234 lines) that arrived after `515af76a`. The execution sequence is **72 -> Step C -> 70 -> 71**, with **111 -> 112 -> 69** alongside 72 and **113** between Step C and 70. The *Ticket* column lists tickets in that order, with 111, 112, and 69 first. Ticket 111 also changes import paths in files whose row does not name it. Notes flag **Disp** (primary file in `.superman/ci/mutation-dispositions.json`), **Assump** (assumption-only file in `mutation-dispositions.json`), **BootRef** (imported/resolved by protected `.superman/deno-bootstrap/tests/*` until Step C deletes them), and **Pinned** (path fixed by `SUP-002` or CI).

### L0: `core` (`src/core/**`)

| Current Path (Lines) | Target Path | Ticket | Notes |
|---|---|---|---|
| `src/json.ts` (13) | `src/core/json.ts` | 111 | Absorbs strict JSON object/value parsers from `effectiveConfig`, `commentBaselines`, `ratchetPolicy`, `mutation`, `directGates`, `claimRecord`, `doctor`, `stageMutation`, `monorepoShared`. |
| `src/canonicalJson.ts` (5) | `src/core/canonicalJson.ts` | 111 | **Assump** (1). Takes ownership of `sorted()` from `src/receipt.ts` and `sortedRecord()` from `src/skills-policy.ts`; eliminates `sortValue()` in `executionProfiles.ts`. Retains live thin re-export shim at `src/canonicalJson.ts` until the shim cleanup (§5.2). |
| *(extracted from `skills-policy.ts`, `qualityRecord.ts`, `release/common.ts`)* | `src/core/hash.ts` | 111 | `sha256Bytes`, `sha256Hex`, `isCommitSha`, `SHA256_HEX`. |
| *(extracted from `skills-policy.ts`, `vault.ts`, `commentGate.ts`, `stageQuality.ts`)* | `src/core/fsSafe.ts` | 111 | `inspectDirectoryRoot`, `inspectNestedDirectory`, `inspectOptionalRegularFile`, `walkRegularFiles`, `findSymlinkSegment`, safe regular-file reads. |
| *(extracted from `affected/tsParser.ts`, `gates/commentTsScanner.ts`, `gates/mutationScope.ts`, `gates/effectiveConfig.ts`)* | `src/core/syntax/tsLexer.ts` | 69 | The lexer of `mutationScope.ts`, and the template, whitespace, and keyword parts that `tsParser.ts` and `commentTsScanner.ts` share with it; both keep their own grammars (and `stripJsComments` in Ticket 71). |
| *(extracted from `gates/effectiveConfig.ts`, `affected/turboProvider.ts`, `codegraph.ts`, `gates/commentScanner.ts`)* | `src/core/syntax/jsonc.ts` | 112 | Shared JSONC code for comments and trailing commas; each caller keeps its own rules. `turboProvider`, `codegraph`, and `commentScanner` take it in Ticket 112 (breaking `tsResolve -> effectiveConfig`), `effectiveConfig` in Ticket 71 (§5.2). |
| *(extracted from `affected/pythonConfig.ts`, `codegraph.ts`, `harness.ts`)* | `src/core/syntax/toml.ts` | 112 | Shared code of all 3 TOML parsers; each caller keeps its own rules. |
| `src/gates/commentScanner.ts` (251) | `src/core/syntax/yamlScanner.ts` *(YAML)* + `src/core/syntax/jsonc.ts` *(JSON)* | 112, 69 | JSON part in Ticket 112; in Ticket 69 the shared YAML comment/scalar scanner, which `commentGate` and `haskellParsers` import directly. The file is then gone. |
| *(extracted from `affected/types.ts`, `config.ts`)* | `src/core/receiptTypes.ts` | 71 | Pure receipt-block & leaf types (`AffectedReceiptBlock`, `AffectedTargetKind`, `ConfiguredTypecheck`, `ChangedFile` & `GitChangeStatus` from `src/affected/types.ts:4-10` and `src/affected/types.ts:188`, and pure sub-types) re-exported by `policy/config.ts` and `affected/types.ts`; eliminates `receipt.ts -> affected/types.ts` and keeps `L1 platform/git.ts`'s `parseNameStatusZ` (`src/affected/gitDiff.ts:10`, `src/affected/gitDiff.ts:50`) strictly downward (`L1 -> L0`). |
| `src/glob.ts` (78) | `src/core/glob.ts` | 71 | **Disp** (1). Absorbs `escapeRegex` from `src/remote.ts` (breaking `L0 glob -> L1 remote`) and `compareText`/`normalizeRepoPath` from `src/affected/forceFull.ts:154-161` (or a sibling `src/core/paths.ts`); coordinate move/pin per §5.2. |
| `src/diff.ts` (29) | `src/core/diff.ts` | 71 | **Disp** (11). Coordinate move/pin per §5.2. |
| `src/line.ts` (3) | `src/core/line.ts` | 71 | Relocated alongside `diff.ts`. |

### L1: `platform` (`src/exec.ts`, `src/platform/**`)

| Current Path (Lines) | Target Path | Ticket | Notes |
|---|---|---|---|
| `src/exec.ts` (344) | `src/exec.ts` | — | **Pinned** by `SUP-002-exec-boundary` & ADR 0016. |
| `src/git.ts` (192) | `src/platform/git.ts` | 71 | **Disp** (15 primary, 17 assumption). Sole owner of all `["git", ...]` calls (migrating all 19 other callers) + `parseNameStatusZ` from `affected/gitDiff.ts` (consuming `ChangedFile`, `GitChangeStatus`, `compareText`, and `normalizeRepoPath` downward from `L0 src/core/`). Coordinate move/pin per §5.2. |
| `src/forge.ts` (300) | `src/platform/forge.ts` | 71 | **Disp** (4). Coordinate move/pin per §5.2. |
| `src/identity.ts` (308) | `src/platform/identity.ts` | 71 | Takes ownership of `AgentIdentity` & `AppIdentity` types from `src/config.ts` (breaking `L1 identity -> L2 config`); `policy/config.ts` imports/re-exports them downward. |
| `src/remote.ts` (28) | `src/platform/remote.ts` | 71 | Moves `escapeRegex` down to `src/core/glob.ts`; Git remote URL parsing stays in `platform/remote.ts`. |
| `src/runTool.ts` (61) | `src/platform/runTool.ts` | 71 | Tool invocation wrapper over `src/exec.ts`. |
| `src/toolEnv.ts` (119) | `src/platform/toolEnv.ts` | 71 | Child tool environment helper. |
| `src/provision.ts` (36) | `src/platform/provision.ts` | 71 | Tool executable lookup. |
| `src/runtime.ts` (331) | `src/platform/runtime.ts` | 71 | **BootRef** (`.superman/deno-bootstrap/tests/launch.test.ts:33`). Moves safely in Ticket 71 after Step C deletes `.superman/deno-bootstrap/`. |

### L2: `policy` (`src/policy/**`, `src/templates/**`)

| Current Path (Lines) | Target Path | Ticket | Notes |
|---|---|---|---|
| *(extracted from `templates/config.ts`, `codegraph.ts`)* | `src/policy/defaults.ts` | 111 | Owns `protectedList`, `normalizeAdrsDir`, `PROTECTED_PACKAGE_POINTERS`, `CODEGRAPH_PIN`. Breaks `gates -> templates` and `templates -> codegraph`. |
| *(consolidated from `gates/{mutation,stageMutation,broadAudit,mutationShard,mutationShardMerge,mutationEngineRunner,mutationEngine}.ts`)* | `src/policy/mutationBudgets.ts` | 70 | Created in Ticket 70, together with its first importers: consolidates scattered fast/slow/refresh/nightly mutation deadline & cap constants in L2 without changing live runtime values (preserving exact `LANE_LIMITS` parity in `test/gate.mutation.test.ts:492-506` and keeping two names where two values differ today), imported downward by both `policy/broadAudit.ts` and `gates/mutation/*` (zero `L2 -> L4` dependency). |
| *(extracted from `gates/{mutationEngine,cargoMutantsEngine,muexEngine,strykerEngine}.ts`)* | `src/policy/mutationEngines.ts` | 70 | Engine names, default versions, types and validation of `gates.mutation.engines`, canonical leg, the installed-version checks `doctor` uses, and the helpers `validateEngineDispositions`, `buildPolyglotMutationDelegations`, `engineWorkflowSlug`, and `isSafeRelativePath`. Removes the imports from `config`, `templates`, `inventories`, `qualityRecord`, `doctor`, and `commands/init` into `src/gates/`. |
| `src/receipt.ts` (395) | `src/policy/receipt.ts` | 111, 71 | **Assump** (1). `sorted()` moves to `src/core/canonicalJson.ts` in Ticket 111; relocated to `L2 policy/receipt.ts` in Ticket 71 (peer to `policy/schema.ts`, importing `AffectedReceiptBlock` from `L0 core/receiptTypes.ts`; zero L0/L1 importers). Retains live thin re-export shim at `src/receipt.ts` until the shim cleanup (§5.2). |
| `src/schema.ts` (303) | `src/policy/schema.ts` | 71 | Embedded JSON schemas & validator. |
| `src/config.ts` (202) | `src/policy/config.ts` | 71 | **BootRef** (`.superman/deno-bootstrap/tests/harness-catalogs.test.ts:27`, `.superman/deno-bootstrap/tests/release-assets.test.ts:26`). `SupermanConfig` types & parser; imports/re-exports `AgentIdentity`/`AppIdentity` from `L1 platform/identity.ts` and `AffectedTargetKind`/`ConfiguredTypecheck` from `L0 core/receiptTypes.ts`. Moves after Step C. |
| `src/repoConfig.ts` (14) | `src/policy/repoConfig.ts` | 71 | Merged into `src/policy/load.ts` or kept thin under `src/policy/`. |
| `src/load.ts` (26) | `src/policy/load.ts` | 71 | Unified config/lock/bootstrap file loader. |
| `src/lock.ts` (20) | `src/policy/lock.ts` | 71 | `superman.lock.json` model & loader. |
| `src/vault.ts` (194) | `src/policy/vault.ts` | 111, 71 | Governed vault/knowledge path rules (symlink check delegated to `src/core/fsSafe.ts`). |
| `src/lefthookPaths.ts` (41) | `src/policy/lefthookPaths.ts` | 71 | Lefthook config discovery paths. |
| *(consolidated from 11 `bootstrap.json` readers)* | `src/policy/bootstrap.ts` | 71 | Single canonical parser/validator for `.superman/ci/bootstrap.json` (used by `affected`, `gates`, and `admission`). |
| `src/gates/effectiveConfig.ts` (828) | `src/policy/effectiveConfig.ts` | 111, 71 | **Disp** (44). Ticket 112 leaves internal `parseJsonc`/`stripJsComments` untouched (11 dispositioned lines); Ticket 72 leaves the file alone, because line 95 already accepts `.superman/runtime-*.json`; Ticket 71 delegates internals to `core/syntax/*` and coordinates move/pin per §5.2. |
| `src/gates/protectedFields.ts` (227) | `src/policy/protectedFields.ts` | 71 | **Disp** (4). Uses `policy/defaults.ts`; coordinate move/pin per §5.2. |
| `src/gates/pathPolicy.ts` (620) | `src/policy/pathPolicy.ts` | 71 | Uses `platform/git.ts` (`parseNameStatusZ`) and `policy/commentBaselines.ts` (`resolveCommentBaselinePath`), eliminating `gates <-> affected` cycle. |
| `src/gates/ratchetPolicy.ts` (474) | `src/policy/ratchetPolicy.ts` | 111, 71 | Ratchet monotonicity & validation. |
| `src/gates/traceability.ts` (755) | `src/policy/traceability.ts` | 71 | G8 ticket traceability policy evaluator. |
| `src/gates/executionProfiles.ts` (229) | `src/policy/executionProfiles.ts` | 111, 71 | Single canonical parser & `profileHash` verifier (reusing `core/canonicalJson.ts`) shared by `gates` and `admission`. |
| `src/gates/toolAssets.ts` (173) | `src/policy/toolAssets.ts` | 71 | **BootRef** (`.superman/deno-bootstrap/tests/release-assets.test.ts:27`, `.superman/deno-bootstrap/tests/transition.test.ts:48`). Moves after Step C; breaks `release/manifest.ts -> gates` and `mergeReady/executionIdentities.ts -> gates`. |
| `src/gates/qualityPolicy.ts` (241) | `src/policy/qualityPolicy.ts` | 71 | Stage gate inventory, GC01/GC02 declarations. Already accepts G12 and G13 (`src/gates/qualityPolicy.ts:61`). |
| `src/gates/qualityRecord.ts` (1,172) | `src/policy/qualityRecord.ts` | 111, 71 | Quality/broad-floor profile records (hash helper moved to `core/hash.ts` in Ticket 111). |
| `src/gates/inventories.ts` (676) | `src/policy/inventories.ts` | 111, 72, 71 | **BootRef** (`.superman/deno-bootstrap/tests/transition.test.ts:47`). Ticket 72 guards `validateDenoCoverage` on the presence of the `deno` key (`src/gates/inventories.ts:599`); moves to `src/policy/inventories.ts` in Ticket 71 after Step C. |
| `src/gates/ciAccounting.ts` (788) | `src/policy/ciAccounting.ts` | 71 | Required CI check / leg accounting & `PLATFORM_SPECS`. |
| `src/gates/broadAudit.ts` (901) | `src/policy/broadAudit.ts` | 70, 71 | Consumes `L2 policy/mutationBudgets.ts` (Ticket 70); moves to `L2 policy/broadAudit.ts` (Ticket 71), keeping `broadAudit -> mutationBudgets` inside L2. |
| `src/gates/coverage.ts` (444) | `src/policy/coveragePolicy.ts` | 111, 72, 71 | Policy & floor evaluator moves to `L2 policy/coveragePolicy.ts` (breaking `mergeReady -> gates/coverage.ts`). |
| `src/gates/commentBaselines.ts` (643) | `src/policy/commentBaselines.ts` | 111, 71 | Owns `resolveCommentBaselinePath` (moved out of `commentGate.ts`), baseline parsing, and G4 baseline validation. |
| `src/gates/commentDirectives.ts` (95) | `src/policy/commentDirectives.ts` | 71 | Tool-directive matching and inline-suppression refusal. |
| `src/templates/agents.ts` (38) | `src/templates/agents.ts` | — | Stays in `src/templates/` (L2 policy-governed adoption templates). |
| `src/templates/ci.ts` (817) | `src/templates/ci.ts` | 70 | Stays in `src/templates/`. Ticket 70 replaces its imports from the engine files with `src/policy/mutationEngines.ts`. |
| `src/templates/comments.ts` (25) | `src/templates/comments.ts` | — | Stays in `src/templates/`. |
| `src/templates/config.ts` (190) | `src/templates/config.ts` | 111 | **Assump** (1). Imports defaults from `src/policy/defaults.ts` instead of owning them. |
| `src/templates/gen001.ts` (81) | `src/templates/gen001.ts` | — | Stays in `src/templates/`. |
| `src/templates/identity.ts` (37) | `src/templates/identity.ts` | — | Stays in `src/templates/`. |
| `src/templates/lefthook.ts` (39) | `src/templates/lefthook.ts` | — | Stays in `src/templates/`. |
| `src/templates/lock.ts` (32) | `src/templates/lock.ts` | 111 | **Assump** (1). Imports `CODEGRAPH_PIN` from `src/policy/defaults.ts` (breaking `templates -> codegraph`). |
| `src/templates/runtime.ts` (60) | `src/templates/runtime.ts` | — | **Pinned** by `SUP-002-exec-boundary` (Decisions 56 & 60); **Assump** (1). |
| `src/templates/vault.ts` (49) | `src/templates/vault.ts` | — | Stays in `src/templates/`. |

### L3: `affected` (`src/affected/**`)

| Current Path (Lines) | Target Path | Ticket | Notes |
|---|---|---|---|
| `src/affected/types.ts` (202) | `src/affected/types.ts` | 71 | Re-exports pure receipt-block types from `L0 src/core/receiptTypes.ts`; retains provider contracts (`RepoContext`, `AffectedProvider`, `AffectedProviderInput`). |
| `src/affected/model.ts` (659) | `src/affected/model.ts` | 71 | Uses unified `policy/bootstrap.ts`. |
| `src/affected/changedPaths.ts` (12) | `src/affected/changedPaths.ts` | — | Retained in `src/affected/`. |
| `src/affected/dependents.ts` (15) | `src/affected/dependents.ts` | — | Retained in `src/affected/`. |
| `src/affected/forceFull.ts` (329) | `src/affected/forceFull.ts` | 71 | Moves `compareText` & `normalizeRepoPath` (`src/affected/forceFull.ts:154-161`) down to `L0 src/core/` so `L1 platform/git.ts` consumes them downward; rest retained in `src/affected/`. |
| `src/affected/gitDiff.ts` (362) | `src/affected/gitDiff.ts` | 71 | Uses `platform/git.ts` (moves `parseNameStatusZ` to `platform/git.ts`). |
| `src/affected/workingTree.ts` (124) | `src/affected/workingTree.ts` | — | Retained in `src/affected/`. |
| `src/affected/compilerProjects.ts` (366) | `src/affected/compilerProjects.ts` | — | Retained in `src/affected/`. |
| `src/affected/runtimeIdentity.ts` (175) | `src/affected/runtimeIdentity.ts` | — | Retained in `src/affected/`. |
| `src/affected/providers.ts` (424) | `src/affected/providers.ts` | 71 | Dispatches grouped `src/affected/providers/*`. |
| `src/affected/cli.ts` (116) | `src/affected/cli.ts` | 71 | Thin command handler invoked by `src/cli/`; imports `L2 policy/receipt.ts` downward. |
| `src/affected/ts.ts` (383) | `src/affected/providers/ts/index.ts` | 71 | Grouped under `providers/ts/`. |
| `src/affected/tsParser.ts` (553) | `src/affected/providers/ts/parser.ts` | 69, 71 | Consumes `src/core/syntax/tsLexer.ts` (Ticket 69); grouped in Ticket 71. |
| `src/affected/tsProjects.ts` (529) | `src/affected/providers/ts/projects.ts` | 71 | Grouped under `providers/ts/`. |
| `src/affected/tsResolve.ts` (905) | `src/affected/providers/ts/resolve.ts` | 112, 71 | Consumes `src/core/syntax/jsonc.ts` (Ticket 112, breaking `affected -> gates`); grouped in Ticket 71. |
| `src/affected/tsRules.ts` (234) | `src/affected/providers/ts/rules.ts` | 72, 71 | Ticket 72 removes `.superman/deno-bootstrap/` from the default process prefixes; grouped under `providers/ts/` in Ticket 71. |
| `src/affected/monorepoShared.ts` (686) | `src/affected/providers/monorepo/shared.ts` | 111, 71 | Grouped under `providers/monorepo/`. |
| `src/affected/moonProvider.ts` (259) | `src/affected/providers/monorepo/moon.ts` | 71 | Grouped under `providers/monorepo/`. |
| `src/affected/nxProvider.ts` (315) | `src/affected/providers/monorepo/nx.ts` | 71 | Grouped under `providers/monorepo/`. |
| `src/affected/turboProvider.ts` (358) | `src/affected/providers/monorepo/turbo.ts` | 112, 71 | Consumes `src/core/syntax/jsonc.ts` (Ticket 112); grouped in Ticket 71. |
| `src/affected/elixir.ts` (981) | `src/affected/providers/elixir/index.ts` | 71 | Grouped under `providers/elixir/`. |
| `src/affected/elixirMix.ts` (501) | `src/affected/providers/elixir/mix.ts` | 71 | Grouped under `providers/elixir/`. |
| `src/affected/rust.ts` (2,001) | `src/affected/providers/rust/index.ts` | 71 | Grouped under `providers/rust/`. |
| `src/affected/rustFeatures.ts` (149) | `src/affected/providers/rust/features.ts` | 71 | Grouped under `providers/rust/`. |
| `src/affected/python.ts` (615) | `src/affected/providers/python/index.ts` | 71 | Grouped under `providers/python/`. |
| `src/affected/pythonConfig.ts` (873) | `src/affected/providers/python/config.ts` | 112, 71 | Consumes `src/core/syntax/toml.ts` (Ticket 112); grouped in Ticket 71. |
| `src/affected/pythonParser.ts` (794) | `src/affected/providers/python/parser.ts` | 71 | Grouped under `providers/python/`. |
| `src/affected/haskell.ts` (668) | `src/affected/providers/haskell/index.ts` | 71 | Grouped under `providers/haskell/`. |
| `src/affected/haskellParsers.ts` (1,047) | `src/affected/providers/haskell/parsers.ts` | 69, 71 | Reuses YAML scalar/comment helpers from `core/syntax/yamlScanner.ts`; grouped in Ticket 71. |
| `src/affected/mutationConsumer.ts` (341) | `src/gates/mutation/changeSelection.ts` | 70 | Relocated from L3 `affected` to L4 `gates/mutation` (eliminating `affected -> gates/mutationScope.ts`). |

### L3: `skills` (`src/skills/**`)

| Current Path (Lines) | Target Path | Ticket | Notes |
|---|---|---|---|
| `src/skills.ts` (533) | `src/skills/skills.ts` | 71 | Uses `platform/git.ts` instead of raw `exec(["git", ...])`. |
| `src/skills-policy.ts` (768) | `src/skills/policy.ts` | 111, 71 | Core primitives (`fsSafe`, `hash`, `sortedRecord`) extracted to `src/core/` in Ticket 111 (breaking all 11 `release -> skills-policy` edges); skill-domain rules move to `src/skills/policy.ts` in Ticket 71. |
| `src/harness.ts` (791) | `src/skills/harness.ts` | 112, 71 | **BootRef** (`.superman/deno-bootstrap/tests/harness-catalogs.test.ts:34`). Consumes `src/core/syntax/toml.ts` in Ticket 112; moves to `src/skills/harness.ts` in Ticket 71 after Step C. |
| `src/codegraph.ts` (900) | `src/skills/codegraph.ts` | 111, 112, 71 | Consumes `policy/defaults.ts` (`CODEGRAPH_PIN`) in Ticket 111 and `core/syntax/{jsonc,toml}.ts` in Ticket 112; relocated in Ticket 71. |
| `src/codegraphProbe.ts` (526) | `src/skills/codegraphProbe.ts` | 71 | Relocated alongside `codegraph.ts`. |

### L4: `gates` (`src/gates/**`)

| Current Path (Lines) | Target Path | Ticket | Notes |
|---|---|---|---|
| `src/gates/directGates.ts` (1,132) | `src/gates/direct/{context,archgate,typecheckTests,knip,skills,biome,trivy,wiki}.ts` | 111, 70 | Split into one cohesive module per direct gate (G1, G2, G3, G7, G10, G11, G12) plus shared `DirectGateContext`. `direct/wiki.ts` takes only the outcome of an unarmed G12; the checks are in `src/wiki/check.ts`. |
| *(migrated from `.superman/deno-bootstrap/coverage.ts`)* | `src/gates/coverage/collector.ts` | 72 | Unified coverage collector migrated off `.superman/deno-bootstrap/` in Ticket 72 and wired via `gate coverage` (`src/main.ts gate coverage --mode full|incremental|nightly`); treats `policy.deno` as optional, accepts both pre- and post-Step-C reviewed `policy.exclude` sets, and avoids all `/\bDeno\b/u` tokens (`test/exec.test.ts:234-248`). |
| `src/gates/jscpd.ts` (628) | `src/gates/duplication/jscpd.ts` | 70 | G5 duplication gate module. |
| `src/gates/commentGate.ts` (838) | `src/gates/comments/gate.ts` | 111, 112, 69, 71 | Preserves `resolveLanguageSource` (`src/gates/commentGate.ts:317-369`) behavior unchanged under `Kind: refactor`; `resolveCommentBaselinePath` moved to `policy/commentBaselines.ts`. |
| `src/gates/commentLanguages.ts` (35) | `src/gates/comments/languages.ts` | 71 | Language-to-extension registry. |
| `src/gates/commentSources.ts` (262) | `src/gates/comments/sources.ts` | 71 | External comment-source runner & contract (no uncalled `registry.ts` added under `Kind: refactor`; config-schema and live G13 registry wiring deferred to a `Kind: behavior` follow-up). |
| `src/gates/commentTsScanner.ts` (863) | `src/gates/comments/tsScanner.ts` | 69, 71 | Takes shared parts from `src/core/syntax/tsLexer.ts` and keeps its own grammar (Ticket 69); grouped under `gates/comments/` (Ticket 71). |
| `src/gates/commentSourcePython.ts` (66) | `src/gates/comments/external/python.ts` | 71 | Relocated under `gates/comments/external/` (preserving `knip` parity with existing `test/commentSource*.test.ts` and `test/gate.comments.sources.test.ts`; live G13 wiring deferred to a `Kind: behavior` follow-up). |
| `src/gates/commentSourceElixir.ts` (113) | `src/gates/comments/external/elixir.ts` | 71 | Relocated under `gates/comments/external/` (live G13 wiring deferred to a `Kind: behavior` follow-up). |
| `src/gates/commentSourceHaskell.ts` (87) | `src/gates/comments/external/haskell.ts` | 71 | Relocated under `gates/comments/external/` (live G13 wiring deferred to a `Kind: behavior` follow-up). |
| `src/gates/commentSourceRust.ts` (254) | `src/gates/comments/external/rust.ts` | 71 | Relocated under `gates/comments/external/` (live G13 wiring deferred to a `Kind: behavior` follow-up). |
| `src/gates/commentSourceCsharp.ts` (55) | `src/gates/comments/external/csharp.ts` | 71 | Relocated under `gates/comments/external/`, updating `CSHARP_COMMENT_SOURCE_PROJECT` (`src/gates/commentSourceCsharp.ts:4`) to point at retained `src/gates/csharp-comment-source/CommentSource.csproj` (live G13 wiring deferred to a `Kind: behavior` follow-up). |
| `src/gates/csharp-comment-source/CommentSource.csproj` (19) | `src/gates/csharp-comment-source/CommentSource.csproj` | — | **Retained in place** under `Kind: refactor` to preserve `csharpCommentSourceProject()` return-value and `test/commentSources.csharp.process.test.ts:95-99` parity. |
| `src/gates/csharp-comment-source/Program.cs` (34) | `src/gates/csharp-comment-source/Program.cs` | — | **Retained in place** as companion to `CommentSource.csproj`; `spec/comment-policy-g13-arm` (C32) has merged as #121. |
| `src/gates/stageMutation.ts` (3,487) | `src/gates/mutation/{engines/stryker,qualityInputsHash,stage}.ts` | 111, 72, 113, 70 | Ticket 72 corrects how G6 judges named faults, here and in `mutation.ts`. Ticket 70 then splits the file: Stryker's run code moves behind `MutationEngineAdapter`, deadlines come from `L2 src/policy/mutationBudgets.ts`, and the hash recipe does not change. |
| `src/gates/mutation.ts` (1,173) | `src/gates/mutation/{criticalCases,dispositions,comparison,engines/stryker}.ts` | 111, 72, 113, 70 | Consolidates `LANE_LIMITS` into `L2 src/policy/mutationBudgets.ts` without changing live runtime values; separates engine-neutral dispositions/comparison/critical cases from Stryker report parsing & timeout replays. |
| `src/gates/mutationScope.ts` (560) | `src/gates/mutation/scope.ts` | 111, 69, 72, 70 | Lexer core (`scanTokens`, `mapBrackets`) moved to `src/core/syntax/tsLexer.ts` in Ticket 69; Stryker arg/config helpers moved into `engines/stryker.ts` and scope helpers into `mutation/scope.ts` in Ticket 70. |
| `src/gates/mutationSelection.ts` (38) | `src/gates/mutation/selection.ts` | 70 | Changed-line range & mutant selection helpers. |
| `src/gates/replay.ts` (1,117) | `src/gates/replay.ts` | 71 | Uses `platform/git.ts` instead of raw `exec(["git", ...])`. |
| `src/gates/scope.ts` (95) | `src/gates/scope.ts` | — | **Disp** (1). Stays pinned in `src/gates/scope.ts` (zero move needed; preserves disposition path). |
| `src/gates/gateScopes.ts` (247) | `src/gates/gateScopes.ts` | — | Change-aware per-gate scope planner. |
| `src/gates/preCommit.ts` (687) | `src/gates/preCommit.ts` | 71 | Uses `platform/git.ts` and `gates/comments/gate.ts`. |
| `src/gates/stageQuality.ts` (2,195) | `src/gates/stageQuality.ts` *(slimmed)* + `src/gates/runtimeIdentity.ts` + `src/gates/snapshot.ts` | 111, 72, 113, 70, 71 | Slimmed orchestrator delegating owned snapshots, runtime identity probing, per-gate direct runners, and mutation stage. Keeps `verifyToolAssetsAdmission`, `preflightSnapshotPolicy`, the clone-floor guard, and every text the critical campaign anchors. |
| `src/gates/gateRunner.ts` (992) | `src/gates/gateRunner.ts` | 71 | Uses `platform/git.ts` and `policy/bootstrap.ts`. Every text the critical campaign anchors stays. |

### L4: `release` (`src/release/**`)

| Current Path (Lines) | Target Path | Ticket | Notes |
|---|---|---|---|
| `src/release-tree.ts` (500) | `test/support/releaseTree.ts` *(relocated out of `src/`)* | 71 | **BootRef** (`.superman/deno-bootstrap/tests/harness-catalogs.test.ts:35`). Implements the **spec §12.1** fixture release-archive API (`superman.release-archive/1`: `RELEASE_ARCHIVE_FORMAT`, `buildFixtureReleaseArchive`, `encode/decode/extractReleaseArchive`, `verifyExtractedReleaseTree`, `isAllowlistedReleasePath`), not production tar.gz assembly (`src/release/{assemble,tar}.ts`). Kept untouched until Step C deletes `.superman/deno-bootstrap/`; Ticket 71 relocates this fixture helper to `test/support/releaseTree.ts`, updates its imports and its **3** product-test importers (`test/codegraph.smoke.test.ts:22`, `test/release-tree.test.ts:16`, and `test/biome.plugin.process.test.ts:9`; `test/harness.test.ts:1289` mentions `"release-tree"` only in a prose comment, not an import), and preserves all **25** existing fixture-archive tests without adding new assertions. |
| `src/release/assemble.ts` (502) | `src/release/assemble.ts` | 111 | Rewired to `core/{fsSafe,hash,canonicalJson}.ts` (breaks `release -> skills-policy`). |
| `src/release/checksums.ts` (88) | `src/release/checksums.ts` | 111 | Rewired to `core/fsSafe.ts`. |
| `src/release/common.ts` (131) | `src/release/common.ts` | 111 | Rewired to `core/{json,fsSafe,hash}.ts`. |
| `src/release/compile.ts` (450) | `src/release/compile.ts` | 111 | Rewired to `core/{fsSafe,canonicalJson}.ts`. |
| `src/release/conformance-checks.ts` (497) | `src/release/conformance-checks.ts` | 111, 71 | Rewired to `core/fsSafe.ts` (Ticket 111) and `platform/git.ts` (Ticket 71). |
| `src/release/conformance.ts` (481) | `src/release/conformance.ts` | 111 | Rewired to `core/fsSafe.ts`. |
| `src/release/import-audit.ts` (203) | `src/release/import-audit.ts` | 111, 69 | Rewired to `core/fsSafe.ts` (Ticket 111) and `core/syntax/tsLexer.ts` (Ticket 69) (breaks `release -> gates/mutationScope.ts` and `release -> skills-policy`). |
| `src/release/manifest-types.ts` (168) | `src/release/manifest-types.ts` | — | Stays in `src/release/`. |
| `src/release/manifest.ts` (575) | `src/release/manifest.ts` | 111, 71 | Rewired to `core/canonicalJson.ts` (Ticket 111) and `policy/toolAssets.ts` (Ticket 71, breaking `release -> gates`). Already resolves `toolchain.runtimeManifests` dynamically from `.superman/release/manifest.json` (`src/release/manifest.ts:489-496`). |
| `src/release/platform-inspect.ts` (329) | `src/release/platform-inspect.ts` | — | Stays in `src/release/`. |
| `src/release/provenance-types.ts` (145) | `src/release/provenance-types.ts` | — | Stays in `src/release/`. |
| `src/release/provenance-validate.ts` (638) | `src/release/provenance-validate.ts` | 111 | Rewired to `core/hash.ts`. |
| `src/release/provenance.ts` (350) | `src/release/provenance.ts` | 111 | Rewired to `core/{hash,canonicalJson}.ts`. |
| `src/release/startup-env.ts` (155) | `src/release/startup-env.ts` | 111 | Rewired to `core/canonicalJson.ts`. |
| `src/release/tar.ts` (181) | `src/release/tar.ts` | — | Stays in `src/release/`. |

### L5: `admission` (`src/admission/**`)

| Current Path (Lines) | Target Path | Ticket | Notes |
|---|---|---|---|
| `src/merge-ready.ts` (642) | `src/admission/mergeReady.ts` | 71 | Uses `platform/git.ts` and `policy/*`. |
| `src/audit.ts` (383) | `src/admission/audit.ts` | 71 | Post-merge compliance & selection-miss tracking audit; its helpers follow as `src/admission/audit/*` (last table). |
| `src/mergeReady/coverageReplay.ts` (225) | `src/admission/coverageReplay.ts` | 71 | Consumes `policy/{coveragePolicy,pathPolicy}.ts` (zero `gates` imports). |
| `src/mergeReady/executionIdentities.ts` (481) | `src/admission/executionIdentities.ts` | 71 | Consumes `policy/{bootstrap,executionProfiles,ciAccounting,pathPolicy,toolAssets}.ts`. |
| `src/mergeReady/mutationAudit.ts` (302) | `src/admission/mutationAudit.ts` | 71 | Consumes `policy/{bootstrap,broadAudit,ciAccounting,effectiveConfig}.ts`. |
| `src/mergeReady/pathPolicy.ts` (398) | `src/admission/pathPolicy.ts` | 71 | Consumes `policy/{pathPolicy,traceability}.ts`. |
| `src/mergeReady/policyLoader.ts` (89) | `src/admission/policyLoader.ts` | 71 | Forge-anchored policy loader feeding `policy/{bootstrap,executionProfiles,toolAssets,coveragePolicy}.ts`. |
| `src/mergeReady/qualityAccounting.ts` (417) | `src/admission/qualityAccounting.ts` | 71 | Moves to `src/admission/qualityAccounting.ts` consuming `policy/{bootstrap,commentBaselines,coveragePolicy,pathPolicy,qualityPolicy}.ts`; `isCommentGateEnabled` moves to `policy/commentBaselines.ts` first. |
| `src/mergeReady/runtimeIdentity.ts` (371) | `src/admission/runtimeIdentity.ts` | 71 | Consumes `policy/bootstrap.ts`. |
| `src/mergeReady/types.ts` (85) | `src/admission/types.ts` | 71 | Shared admission types. |

### L5: `workflow` (`src/workflow/**`)

| Current Path (Lines) | Target Path | Ticket | Notes |
|---|---|---|---|
| `src/tickets.ts` (335) | `src/workflow/tickets.ts` | 71 | Uses `platform/git.ts` (replaces 4 raw `["git", ...]` calls). |
| `src/claim.ts` (443) | `src/workflow/claim.ts` | 71 | Ticket claim reservation & release. |
| `src/claimRecord.ts` (110) | `src/workflow/claimRecord.ts` | 111, 71 | Shared worktree claim record. |
| `src/next.ts` (88) | `src/workflow/next.ts` | 71 | Eligible ticket selection. |
| `src/pr.ts` (476) | `src/workflow/pr.ts` | 71 | Uses `platform/git.ts` (replaces 2 raw `["git", ...]` sites). |
| `src/doctor.ts` (702) | `src/workflow/doctor.ts` | 111, 71 | Uses `platform/git.ts` (replaces 4 raw `["git", ...]` calls). |
| `src/commands/init.ts` (537) | `src/workflow/init.ts` | 71 | **Disp** (8). Uses `policy/commentBaselines.ts` (breaking `init -> gates`); coordinate move/pin per §5.2. |
| `src/hooks/preCommit.ts` (265) | `src/workflow/hookPreCommit.ts` | 71 | Controlled Lefthook hook wrapper. |

### L6: `cli` (`src/main.ts`, `src/cli/**`)

| Current Path (Lines) | Target Path | Ticket | Notes |
|---|---|---|---|
| `src/main.ts` (17) | `src/main.ts` | — | **Pinned** entrypoint calling `src/cli/index.ts`. |
| `src/cli.ts` (418) | `src/cli/{index,router,usage}.ts` | 72, 71 | Ticket 72 adds `gate coverage` dispatch (`src/main.ts gate coverage --mode full|incremental|nightly`), leaving `USAGE` untouched (like `hook pre-commit`). Ticket 71 replaces `src/cli.ts` with a pure TypeScript declarative command router using only the 6 currently allowlisted `node:*` built-ins (`src/release/import-audit.ts:8`, `src/release/import-audit.ts:146-150`, zero `"node:util"`, zero change to `ALLOWED_NODE_BUILTINS`, keeping `test/release.compile.test.ts:659` and `test/release.compile.test.ts:1143` green); separates `hook pre-commit` dispatch out of `dispatchGate()`, keeps `USAGE` byte-identical to `src/cli.ts:30-31`, and preserves all `run()` exit codes, `stdout`/`stderr`, and `test/cli.test.ts` assertions under `Kind: refactor` (updating `USAGE` to list `hook pre-commit`, `gate coverage`, and `init` flags is deferred to a separate `Kind: behavior` follow-up). |

### Files added after `515af76a` (48 files / 21,234 lines)

The first mapping has no place for these files. The components and targets below are the agent's proposal and a choice for review (§9.1). Every import in `src/` at `79a91790` was compared with this mapping and the rules of §2. The imports that still point upward are the ones that Tickets 111, 112, 69, 70, and 71 remove.

| Current Path (Lines) | Component and Target Path | Ticket | Reason |
|---|---|---|---|
| `src/cache/*.ts` (16 files, 5,513) | L3 `affected`; stays in `src/cache/` | — | Imports `affected`, `policy`, `platform`, and `core` modules, and nothing in `gates`. `gates`, `admission`, and `doctor` use it. Nothing under `src/affected/` imports it, so there is no cycle. |
| `src/wiki/*.ts` (10 files, 4,764) | L4 `gates`; stays in `src/wiki/` | — | Holds G12. `src/wiki/check.ts` uses `src/gates/gateScopes.ts`, `src/wiki/cli.ts` uses `src/gates/stageQuality.ts`, and `src/gates/{preCommit,stageQuality}.ts` use `src/wiki/check.ts`. The two folders import each other, so they can only be one component; no two files form a cycle. |
| `src/audit/{evidence,incidents,recovery,replay,types}.ts` (5 files, 1,772) | L5 `admission`; `src/admission/audit/*` | 71 | Helpers of `src/audit.ts`. They read `src/affected/{forceFull,safetyLedger}.ts` and `src/cache/{key,safetyLedgerEnvelope}.ts`, so `admission` may import `affected` (§2). |
| `src/biome/no-comments.ts` (67) | none; stays in `src/biome/` | — | A Biome plugin with no import in either direction. Comment-policy C51 will name its path in `biome.json`. |
| `src/comments.ts` (120) | L4 `gates`; `src/gates/comments/record.ts` | 71 | The command `superman comments record`; uses G13's modules, and only the CLI uses it. |
| `src/prBody.ts` (148) | L2 `policy`; `src/policy/prBody.ts` | 71 | Used by `src/gates/gateRunner.ts` and `src/pr.ts`. |
| `src/runnerRouting.ts` (12) | L2 `policy`; `src/policy/runnerRouting.ts` | 71 | Used by `src/audit/evidence.ts` and `src/mergeReady/executionIdentities.ts`; no imports. |
| `src/affected/{csharp,csharpMsbuild,csharpSolution,csharpWorkingTree}.ts` (4 files, 939) | L3 `affected`; `src/affected/providers/csharp/{index,msbuild,solution,workingTree}.ts` | 71 | Grouped like the other providers. |
| `src/affected/safetyLedger.ts` (296) | L3 `affected`; stays | — | Read by `src/cache/` and `src/audit/`. |
| `src/gates/g2Units.ts` (224) | L4 `gates`; stays | — | Used by `src/gates/{directGates,stageQuality}.ts`. |
| `src/gates/mutationEngine.ts` (1,058) | L4 `gates`; stays, without its declarations | 70 | Declarations and validation move to `src/policy/mutationEngines.ts`; `MutationEngineAdapter` stays. |
| `src/gates/strykerEngine.ts` (135) | L4 `gates`; absorbed by `src/gates/mutation/engines/stryker.ts` | 70 | Descriptor and version checks of Stryker. |
| `src/gates/{mutationEngineRunner,cargoMutantsEngine,muexEngine,mutationShard,mutationShardMerge}.ts` (5 files, 6,186) | L4 `gates`; stay | 70 | Ticket 70 moves only their deadlines and the declarations that lower layers need. A move would measure 6,186 lines whole in G6 and is needed by no layer rule. |

## 5. Coordination with `comment-policy` (Burn-Down, Workaround ADRs, Dispositions)

The burn-down of `src/` is finished: comment-policy tickets 15 to 20 are `resolved`, `spec/comment-policy-g13-arm` (C32) has merged as #121, and `src/` holds no prose comment at `79a91790`. André's hold of 2026-12-16 (comment-policy C36) covered only these tickets and has ended ([architecture-order-decisions.md](architecture-order-decisions.md), AO2). `spec/comment-policy-burn-src-dispositions` (C34, C46) has not merged. Three points still need coordination.

### 5.1 G13, SUP-011 and Workaround ADRs

- **`src/release-tree.ts` retirement timing.** Protected `.superman/deno-bootstrap/tests/harness-catalogs.test.ts:35` imports the file, so it stays in place until Step C deletes `.superman/deno-bootstrap/`. Ticket 71 relocates it to `test/support/releaseTree.ts` and preserves all fixture-archive assertions.
- **Zero new prose comments (ADR 0021, C2, comment-policy spec #13).** Every new file created under `src/core/`, `src/platform/`, `src/policy/`, `src/gates/direct/`, `src/gates/coverage/`, `src/gates/mutation/`, `src/gates/comments/`, `src/admission/`, `src/workflow/`, `src/skills/`, and `src/cli/` starts at **0 prose comments**. When moving or splitting an existing file, carry zero prose comments to the new path: move any meaning into names, tests, `GLOSSARY.md`, a why ADR, or a workaround ADR (never adding prose comments).
- **Workaround ADR scopes (C9, C12, C39).** SUP-011 refuses a `WRK-*.md` whose `files:` scope matches no file (`.archgate/adrs/SUP-011-no-prose-comments.rules.ts:90`), and it allows only one existing file or one existing folder as a scope, so a target path cannot be named before it exists. A ticket PR may not edit the record. *Per area* in the comment-policy spec therefore prescribes two steps when a ticket moves such a file: before the ticket a `spec/*` PR widens the scope to an enclosing folder, and after it a second one names the new file. Where the old file stays in place, only the second step is needed. Four `spec/*` PRs do this:
  - **`spec/superman-v0-wrk-rescope`, before Ticket 69.** This is the PR that C39 asks for, with two of the four records C39 names. `WRK-011` and `WRK-012` get `src/gates/**`, because Ticket 70 moves their files. `WRK-004` and `WRK-010` keep their file scopes: `src/gates/mutationScope.ts` stays until Ticket 70, and `src/forge.ts` stays through Ticket 71, as a re-export or pinned (§5.2). In the text of five records the PR names the present and the new file: the lexer's in `WRK-004` and `WRK-005`, and that of the code they explain in `WRK-010`, `WRK-011`, and `WRK-012`.
  - **Step C, after Ticket 69** (§6.2). `WRK-004` gets `src/core/syntax/tsLexer.ts`, before Ticket 70 moves the rest of `src/gates/mutationScope.ts`.
  - **`spec/superman-v0-wrk-rescope-71`, after Ticket 70 and before Ticket 71.** `WRK-011` and `WRK-012` get the files their code then has. `WRK-001` and `WRK-003` get an enclosing folder, because Ticket 71 moves their files. The PR also writes the final paths into the text of the records that Ticket 70 makes stale (`WRK-002`, `WRK-003`, `WRK-004`, `WRK-005`, `WRK-006`, `WRK-007`, `WRK-008`, `WRK-011`, and `WRK-012`).
  - **`spec/superman-v0-wrk-rescope-final`, after Ticket 71 and before the re-exports are deleted** (§5.2, step 4). `WRK-010`, `WRK-001`, and `WRK-003` get the files their code then has. In the text of all records the PR corrects the paths that Ticket 71 changes, for example `src/hooks/preCommit.ts` in `WRK-009`, and in `.superman/release/manifest.json:359` the reason text that names `src/forge.ts` and `src/identity.ts`.

  This departs from C39 in two points. C39 has one PR before Ticket 69 re-scope `WRK-004`, `WRK-010`, `WRK-011`, and `WRK-012` together. This order takes `WRK-004` later, in Step C, and `WRK-010` in `spec/superman-v0-wrk-rescope-final`; that is an agent's choice (§9.1, choice 7). And C39's selected option is "Folder for affected, file elsewhere (Recommended)", while the table below has folder scopes between the two steps. `spec/superman-v0-wrk-rescope` puts that second point to André; this document only records it.

| ADR | File in its scope | Moved by | Scope set by |
|---|---|---|---|
| `WRK-004` | `src/gates/mutationScope.ts` | 69 (lexer), 70 (rest) | Step C: `src/core/syntax/tsLexer.ts` |
| `WRK-011` | `src/gates/jscpd.ts` | 70 | `spec/superman-v0-wrk-rescope`: `src/gates/**`; `spec/superman-v0-wrk-rescope-71`: one file |
| `WRK-012` | `src/gates/stageMutation.ts` | 70 | `spec/superman-v0-wrk-rescope`: `src/gates/**`; `spec/superman-v0-wrk-rescope-71`: one file |
| `WRK-010` | `src/forge.ts` | 71 | `spec/superman-v0-wrk-rescope-final`: one file |
| `WRK-001` | `src/hooks/preCommit.ts` | 71 | `spec/superman-v0-wrk-rescope-71`: a folder; `spec/superman-v0-wrk-rescope-final`: one file |
| `WRK-003` | `src/mergeReady/pathPolicy.ts` | 71 | `spec/superman-v0-wrk-rescope-71`: a folder; `spec/superman-v0-wrk-rescope-final`: one file |

### 5.2 Disposition-Bound Files & Legal Handoff (`mutation-dispositions.json`)

At `79a91790`, `.superman/ci/mutation-dispositions.json` holds **88 reviewed dispositions** across **8 primary `src/` files**, plus **5 assumption-only `src/` files** (and 2 protected `.superman/ci/` JSON files). All 88 have at least one stale assumption digest and count as reopened until `spec/comment-policy-burn-src-dispositions` merges:

| File | Primary Dispositions | Assumption Refs | Planned Ticket | Coordination Rule |
|---|---|---|---|---|
| `src/gates/effectiveConfig.ts` | 44 | 44 | 71 | Restructure + shim or pin in place in Ticket 71 (§5.2) |
| `src/git.ts` | 15 | 17 | 71 | Restructure + shim or pin in place in Ticket 71 (§5.2) |
| `src/diff.ts` | 11 | 11 | 71 | Restructure + shim or pin in place in Ticket 71 (§5.2) |
| `src/commands/init.ts` | 8 | 8 | 71 | Restructure + shim or pin in place in Ticket 71 (§5.2) |
| `src/forge.ts` | 4 | 4 | 71 | Restructure + shim or pin in place in Ticket 71 (§5.2) |
| `src/gates/protectedFields.ts` | 4 | 4 | 71 | Restructure + shim or pin in place in Ticket 71 (§5.2) |
| `src/gates/scope.ts` | 1 | 1 | — | **Keep pinned in place** (`src/gates/scope.ts`); zero move |
| `src/glob.ts` | 1 | 1 | 71 | Restructure + shim or pin in place in Ticket 71 (§5.2) |
| `src/canonicalJson.ts` | 0 | 1 | 111 | Relocate implementation to `src/core/canonicalJson.ts`; keep live thin re-export shim until the shim cleanup |
| `src/receipt.ts` | 0 | 1 | 71 | Relocate implementation to `src/policy/receipt.ts`; keep live thin re-export shim until the shim cleanup |
| `src/templates/config.ts` | 0 | 1 | 111 | Stays in place; imports defaults from `src/policy/defaults.ts` |
| `src/templates/lock.ts` | 0 | 1 | 111 | Stays in place; imports `CODEGRAPH_PIN` from `src/policy/defaults.ts` |
| `src/templates/runtime.ts` | 0 | 1 | — | **Pinned** in place by `SUP-002` |

**Governing G4/G6/inventory invariants (verified on `79a91790`):**
- `src/gates/pathPolicy.ts:406-411`: a `spec/*` PR **cannot modify or delete `src/**`**.
- `src/gates/inventories.ts:440-445` and `src/gates/inventories.ts:480-482`: deleting any file named by `entry.file` or `assumption.path` in `.superman/ci/mutation-dispositions.json` (any of the 8 primary files, or assumption-only `src/canonicalJson.ts` and `src/receipt.ts`) fails `validatePolicyInventories` on every later `spec/*` PR, even with `allowReopenedDispositions: true`.
- `src/gates/stageMutation.ts:1861`, `src/gates/stageMutation.ts:2418-2419`, `src/gates/mutation.ts:556`, `src/gates/mutation.ts:979`, and `src/gates/mutation.ts:996`: a new path absent at base is measured whole (`mode: "whole-file"`, `requireAllKilled: true`), and dispositions match strictly on `(file, identity)` — so any unresolved equivalent or temporal survivor at a new path blocks a ticket PR.

**Strictly legal 4-step handoff sequence:**
1. **Tickets 111 and 112:** Ticket 112 defers replacing `src/gates/effectiveConfig.ts`'s internal `parseJsonc` / `stripJsComments` (11 dispositioned lines) to Ticket 71 — while still breaking `src/affected/tsResolve.ts -> src/gates/effectiveConfig.ts` by pointing `tsResolve.ts` at `src/core/syntax/jsonc.ts`. Ticket 111 retains a **live thin re-export shim** at assumption-only `src/canonicalJson.ts` (kept imported by existing callers/tests so `knip` stays green and `inventories.ts` never sees a missing `assumption.path`). Neither ticket, nor 69 after them, touches a dispositioned line in the 8 primary disposition-bound files.
2. **Ticket 71:** For each of the 7 relocating primary disposition-bound files (`effectiveConfig.ts`, `git.ts`, `diff.ts`, `init.ts`, `forge.ts`, `protectedFields.ts`, `glob.ts` — `src/gates/scope.ts` stays pinned in place), applies one of two strictly G4/G6-legal paths:
   - **(a) Restructure & live shim:** restructure any equivalent/temporal loops so the new target module achieves **100% kill under G6** (`requireAllKilled: true`) with zero unresolved survivors, while keeping a **live thin re-export shim** at the old path (and at assumption-only `src/canonicalJson.ts` and `src/receipt.ts`, each kept imported by a thin consumer/test so `knip` stays green until Step 4) so `.superman/ci/mutation-dispositions.json` never sees a missing file or assumption path.
   - **(b) Pin in place:** if any primary file carries an unavoidable equivalent or temporal mutant that cannot be restructured away to 100% kill under Stryker, keep that file **pinned in place** (just like `src/gates/scope.ts`, `src/exec.ts`, and `src/templates/runtime.ts`) and map its pinned path to its logical layer in `SUP-013`.
3. **`spec/comment-policy-burn-src-dispositions-ticket-71` (Gate 1, zero `src/` edits; comment-policy C46):** removes the disposition and assumption entries of all shimmed old paths in one full-corpus G6 measurement.
4. **Shim-cleanup `ticket/*` PR (after `spec/superman-v0-wrk-rescope-final`, §5.1, and before `spec/superman-v0-module-boundaries`):** deletes the obsolete thin re-export shims (`src/canonicalJson.ts`, `src/receipt.ts`, and any shimmed old paths whose entries step 3 removed) and rewires the remaining shim imports to their canonical paths.

`spec/comment-policy-burn-src-dispositions` (C34) is separate: by C46 it refreshes the stale digests now and does not wait for Ticket 71. Step C changes `bootstrap.json` and `tool-assets.json`, which 9 dispositions each name as assumptions, so those go stale again if the refresh merges first. Ticket 111 does the same to 60 dispositions: it changes imports or shared helpers in `src/gates/effectiveConfig.ts` (44), `src/commands/init.ts` (8), `src/forge.ts` (4), and `src/gates/protectedFields.ts` (4), and each disposition holds the digest of its whole file.

### 5.3 Order and Release of Tickets 69–72, 111, 112, and 113 (`spec/superman-v0-architecture-resume`)

André decided the order on 2026-12-21 and 2026-12-22 ([architecture-order-decisions.md](architecture-order-decisions.md)): **72 -> Step C -> 70 -> 71** (AO1), with **69 alongside 72** (AO5), Step C only once PR sharding is active (AO6), and no wait for the test burn-down tickets 24 to 33 (AO2). This replaces the order 69 -> 70 -> 72 -> Step C -> 71 and comment-policy C37's rule that this PR sets Ticket 69 to `ready-for-agent`.

| Work | Waits for | Why |
|---|---|---|
| 72 | `spec/superman-v0-architecture-resume` | This PR carries its description and what was Step A |
| 111 | `spec/superman-v0-architecture-resume` | First part of the kernel: JSON, canonical JSON, hashing, safe file access, `src/policy/defaults.ts` |
| 112 | 111 | Second part: the shared code of the JSONC and TOML parsers |
| 69 | 112, `spec/superman-v0-wrk-rescope` | Third part: the TypeScript lexer and the YAML scanner. It moves the lexer that `WRK-004` and `WRK-005` explain (C39, §5.1) |
| Step C | 72, 69, `spec/superman-v0-corpus-sharding-activate`, `spec/superman-v0-ci-contract-tests` | §6.2 |
| 113 | Step C | It removes the last reads of the twin's paths from `src/gates/{mutation,stageMutation,stageQuality}.ts`. That changes behavior, so it does not fit the refactor ticket 70 |
| 70 | 69, 102, 104, 113, Step C, `spec/superman-v0-g6-moved-code` | 112, which 69 follows, removes the import from `src/affected/tsResolve.ts` into `src/gates/`, and 69 takes the lexer out of `src/gates/mutationScope.ts`; 102, now merged, changed files that 70 splits, and 104 changes files that 70 edits; the spec PR has to decide how the moved code of 70 and 71 gets through G6 in time (below) |
| 71 | 69, 70, 72, Step C, `spec/superman-v0-wrk-rescope-71` | It moves files that the other three change, and the files in the scopes of `WRK-001` and `WRK-003` (§5.1) |

Each ticket's `Blocked by:` line names these, and the diff of `spec/superman-v0-architecture-resume` sets Tickets 72 and 111 to `ready-for-agent`. Tickets 111 and 72 both change `src/gates/{coverage,inventories,mutation,mutationScope,stageMutation,stageQuality}.ts`, and Ticket 69 changes the lexer in `src/gates/mutationScope.ts`. In these files 111 changes only imports, the duplicated helpers it removes, and the checks on their results. The PR that merges second rebases.

**Why the kernel work is three tickets.** AO5 speaks of Ticket 69 as one ticket. Its G6 run is estimated, not measured, at 1,396 mutants and 14 to 60 minutes. G6 stops the slow lane after 60 minutes (`src/gates/mutation.ts:20`), so one PR might not fit. As three PRs, 111, 112, and 69 are estimated at 168, 619, and 609 mutants and at most 25, 37, and 29 minutes. Ticket 72 stays one PR: the collector it replaces has 1,032 mutants, about 12 to 45 minutes at the rates below, and the ticket says what to do if its run does not fit. Where this document says that 69 runs alongside 72 or comes before 70, it means all three.

**Open: how moved code passes G6 in Tickets 111, 112, 69, 70, and 71.** G6 reads diffs with `--no-renames` (`src/gates/stageQuality.ts:527`, `:1287`), so a file that moved, or that takes in moved code, counts as a new file and is measured whole (`src/gates/stageMutation.ts:2418-2420`). Every mutant in it must be killed or carry a reviewed disposition (`src/gates/mutation.ts:982-1004`). The score that `main` records is 99.03% (`superman.ratchet.json`), so some mutants in `src/` survive today. For 111, 112, and 69 an estimated 1,260 of the 1,396 mutants lie in new files. How many survive in the code that the five tickets move is not established. A preliminary count on `79a91790`, made with a separate mutation runner and not with Stryker, found that today's tests kill all but 10 of these 1,396 mutants. The ten are all in Ticket 112, and none of them is equivalent: three more rows in an existing table of `test/codegraph.test.ts` and one short JSONC test would kill them. The files of 70 and 71 are not measured. At the rate of all of `src/`, 0.97%, about 52 and 340 mutants would survive in them; that is arithmetic, not a measurement. A refactor ticket needs no new assertion (`spec.md` §5.4), and no rule says that it may add one. §9.1 puts that question to André. If a mutant in moved code survives before it is answered, the ticket stops and reports it, and adds no test.

**Open: the time of that run in Tickets 70 and 71.** This is a second question, and tests do not solve it. The figures are estimates:

| Ticket | Old files that move or are split | Mutants in them | Share of the mutants in `src/` | G6 run |
|---|---|---|---|---|
| 70 | 8 | at least 5,355 | 8% | about 27 to 230 minutes |
| 71 | 97 | at least 35,341 | 52% | about 2 to 25 hours |

**How the mutants were counted.** With Stryker's instrumenter, on a draft of the tree after Ticket 69, and without the three kinds of mutant that `stryker.config.json:7` excludes. Counted this way, `src/` holds about 67,000. The 90,766 of run 50658491704 (§6.2) include 25,436 of the excluded kinds, which Stryker lists but does not run. Ticket 70 turns its 8 old files into 18 of its 22 new ones (§4). The other four take their code mostly from files that stay, and that code is not in the count. Ticket 102 has since added about 455 mutants to the 8 old files (5,576 at `79a91790`, 6,031 at `d1cca515`, both counted in the whole files), which makes Ticket 70's run about 2 to 20 minutes longer than the table says.

**Where the times come from.** The low ends use run 50658491704: 14,193 seconds for the 65,330 mutants it did run, about 0.22 seconds each, and 476 seconds for its dry run. The high ends use the high estimate for 111, 112, and 69 together, 60 minutes for 1,396 mutants, which is 2.6 seconds each with the fixed part of that run included. That estimate doubles the 0.36 seconds per mutant of Ticket 99's run and adds 16 minutes for two dry runs and 27 minutes for 48 mutants in top-level constants, because each of those runs all selected tests until one fails.

G6 stops after 60 minutes (`src/gates/mutation.ts:20`). Sharding does not help here: D26 covers whole-scope refreshes, and a pull request's changed-line run stays unsharded ([mutation-fast-lane-decisions.md](mutation-fast-lane-decisions.md), Round 8). So Ticket 71 does not fit into one pull request under today's rule, and Ticket 70 might not. Both stay one ticket each for now, and the spec PR `spec/superman-v0-g6-moved-code` has to decide how they get through. It does not exist yet. Ticket 70 waits for it, and Ticket 71 waits for 70. If the decision needs a ticket of its own, that PR adds it to the blockers of Ticket 70. The options, none of them chosen:

- **More pull requests.** This solves the time, not the survivors. Ticket 71 would need about 8 to 30.
- **Tests for the survivors.** This solves the survivors, not the time, and is case (b) of the question in §9.1. No test can kill an equivalent mutant.
- **Dispositions.** They cover only equivalent survivors and timeouts (`src/gates/mutation.ts:311-312`), and they do not solve the time. They need a spec PR per ticket, and can only be written once the moved file has its final form.
- **G6 recognizes moved code that did not change** and measures only the lines that differ. This solves both for a file that moves whole. It changes what G6 promises, because a mutant that survives on `main` today would move along without being measured. It needs a spec PR and its own ticket.
- **A combination:** the previous option for files that move whole, and tests, or dispositions for equivalent mutants, for code that is split, which is most of Ticket 70.

## 6. `.superman/deno-bootstrap/` & Historical Probes Retirement Sequence

### 6.1 Exact Inventory to Retire

| Surface | Files | Lines | Prose Comments | Current Role Keeping It Alive |
|---|---|---|---|---|
| `.superman/deno-bootstrap/**` *(42 deleted + 4 relocated)* | 46 *(42 del + 4 reloc)* | 26,362 *(26,279 del + 83 reloc)* | 1,720 *(38 entries; 0 in the 4 relocated JSONs)* | (1) `coverage.ts` (1,271L) invoked by `.github/workflows/ci.yml:236` & `package.json:33`; (2) 4 `runtime-*.json` manifests (83L, relocated to `.superman/runtime-*.json`); (3) 8 critical cases in `bootstrap.json` & `critical-campaign.json`; (4) `quality.ts` & `replay.ts` hashed into `qualityInputsHash`; (5) protected tests (`harness-catalogs.test.ts`, `launch.test.ts`, `release-assets.test.ts`, `transition.test.ts`) importing/resolving 6 `src/` files. |
| `.scratch/superman-v0/` historical probes (`critical-campaign.host.test.ts`, `deno-checker.manifest.ts`, `deno-*.probe.test.ts` [8], `deno-coverage-{independent,measurement}.ts`, `duplication.probe.test.ts`, `gate1-loop-check.mjs`, `archgate-linux-arm64-candidate.yml`) | 15 *(del)* | 9,019 *(del)* | 162 *(14 entries)* | Superseded Gate 1 measurement probes retained only as `coverage.json` exclusions and `SUP-001`/`002`/`003`/`006` scope patterns. |
| `.superman/ci/critical/fixture-context.ts` | 1 *(del)* | 6 *(del)* | 0 | Bootstrap critical-campaign fixture helper excluded at `.superman/ci/coverage.json:42`; becomes unused under `knip.json:13` once `.superman/deno-bootstrap/` leaves. |
| **Total retired from legacy paths** | **62** *(**58 deleted** + 4 relocated)* | **35,387** *(**35,304 deleted** + 83 relocated)* | **1,882** *(52 entries deleted)* | Eliminates 100% of legacy Deno bootstrap, helper, and probe maintenance cost and unblocks Tickets 70 and 71. |

### 6.2 Retirement Sequence (Executed Before Tickets 70 and 71)

1. **Step A — folded into `spec/superman-v0-architecture-resume`.** Its remaining content was a few sentences: the live critical-case targets, the location of the runtime manifests, and the optional `deno` coverage inventory. This document and [Ticket 72](issues/72-retire-deno-bootstrap-and-migrate-critical-cases.md) now carry them, and no separate PR `spec/superman-v0-deno-bootstrap-retire` is opened. `superman.bootstrap-quality/4` leaves Ticket 72, Step A, and Step C: a change of the hash recipe belongs to its own spec PR and ticket, and none of the three waits for one.
2. **Step B — [Ticket 72](issues/72-retire-deno-bootstrap-and-migrate-critical-cases.md) (`Kind: behavior`).** The ticket is the contract; in short:
   - `gate coverage` (`src/gates/coverage/collector.ts`) replaces `.superman/deno-bootstrap/coverage.ts`, with an optional `deno` inventory and exactly two accepted `policy.exclude` sets: today's 13 entries, and the 6 that remain after Step C.
   - The 8 critical cases move to `test/critical/`, against `src/exec.ts`, `src/gates/gateRunner.ts`, `src/gates/stageQuality.ts`, and `src/gates/coverage/collector.ts`. Every anchor sits in text that every later ticket leaves unchanged, unique, and in its file. The ticket lists all anchors and faults.
   - G5 refuses any change of the clone floors against the base commit (AO3, AO4), because only the twin does so today.
   - G6 judges each named fault with that fault's own critical test, refuses a declared fault that matches no generated mutant, and accepts an anchored file whose changed lines hold no mutant.
   - Four live-repository tests pass both before and after Step C, and no test under `test/` starts or imports the twin.
   - Three of the twin's checks that need `src/` move to `test/`: the committed plugin manifests against their renderers, the runtime probe on the committed runtime manifests, and the committed pre-commit hook against `hookTemplate()`.
3. **Step C — one protected-path follow-up PR (`spec/superman-v0-deno-bootstrap-retire-activate`, Gate 1).** It unblocks Tickets 70 and 71.

   **It opens only when all of these have merged:**
   - Ticket 72.
   - Ticket 69, because Step C sets the scope of `WRK-004` to the lexer's new file (§5.1).
   - `spec/superman-v0-corpus-sharding-activate`, after Tickets 102, 104, and 105 (AO6). Ticket 102 has merged. Step C needs one whole-scope mutation refresh. In one job that refresh has 270 minutes for Stryker and 300 for the job (`src/gates/stageMutation.ts:197-198`). The only measured attempt of this size (PR #151, run 50658491704, 90,766 mutants) failed after about 247 minutes in its first timeout replay. Ticket 106 has since fixed that replay, but no whole-scope run has passed yet.
   - `spec/superman-v0-ci-contract-tests`. Nine tests in `.superman/deno-bootstrap/tests/transition.test.ts` (`:1140`, `:1180`, `:1196`, `:1336`, `:1354`, `:1364`, `:1378`, `:1430`, `:1562`) are almost the only checks of the live `.github/workflows/ci.yml`, and deleting the twin deletes them. That PR moves them to `.superman/ci/*.test.ts`, together with the twin's tests of other live files that have no full counterpart (license, release manifest, policy inventories, tool assets, harness catalogs). Three of the checks it moves are made nowhere else: `superman.config.json` protects the harness catalogs (`.superman/deno-bootstrap/tests/harness-catalogs.test.ts:325-331`), it protects `LICENSE`, `.superman/release/**`, and three fields of `package.json` (`.superman/deno-bootstrap/tests/release-assets.test.ts:730-750`), and the retired workflow files stay deleted (`.superman/deno-bootstrap/tests/transition.test.ts:1169-1178`). The first two then read `superman.config.json` as JSON. The PR merges before the sharding activation, which would otherwise edit the twin's copy; `spec.md` §5.4, §14, and §17 and Tickets 102, 104, and 105 name it. **Tests under `.superman/ci/` import nothing from `src/`.** That holds for every test there at `79a91790`, and it keeps these protected tests from locking `src/` paths that Tickets 70 and 71 move. The moved tests keep their assertions on the JSON and drop their calls of `validatePolicyInventories`, `validateToolAssets`, `assertToolAssetAllowed`, and `loadConfig`. The live gates run the first two themselves: `validatePolicyInventories` on spec PRs (`src/gates/gateRunner.ts:393`; on other PRs `test/gate.inventories.test.ts` does it), and `validateToolAssets` on every PR (`src/gates/stageQuality.ts:485`). The three checks that need `src/` go to `test/` in Ticket 72.
   - `gate coverage` runs the tests that `.superman/ci/coverage.json` lists under `tests` (`.superman/ci/*.test.ts`) in every mode, and fails when one of them fails, as the twin's collector does (`.superman/deno-bootstrap/coverage.ts:1080-1096`). They run nowhere else in CI, because `vitest.config.ts` includes only `test/` and `src/`. Ticket 72 builds and proves this.

   **It changes, in one PR:**
   - **Deletions: 58 files / 35,304 lines.** 42 files under `.superman/deno-bootstrap/` (26,279L), the 15 historical probe files under `.scratch/superman-v0/` (9,019L), and `.superman/ci/critical/fixture-context.ts` (6L). Their **52** entries leave `.superman/comment-baselines.json` (**1,882** prose comments).
   - **Runtime manifests.** The 4 `runtime-*.json` files (83L) move to `.superman/runtime-{config,capabilities,env,declaration}.json`, a form that `src/gates/effectiveConfig.ts:95` already accepts. The paths inside the declaration (`surface`, `root`, `manifests`) are rewritten, which `appendRuntimeJsonRefs()` resolves from the repository root (`src/gates/effectiveConfig.ts:534-541`). Their digests in `.superman/ci/tool-assets.json` and the paths in `.superman/release/manifest.json` (`:42-45`, `:204`, `:242`) follow.
   - **CI.** `.github/workflows/ci.yml:236` and `package.json:33` call `src/main.ts gate coverage`. In the moved contract tests four constants at the top of two files change: `COVERAGE_COLLECTOR` and `RUNTIME_ENV_MANIFEST` in `.superman/ci/ci-workflow.test.ts` (lines 9 and 10), and `RUNTIME_ENV_MANIFEST` and `RUNTIME_CAPABILITIES_MANIFEST` in `.superman/ci/release-manifest.test.ts` (lines 7 and 8). The changes of the sharding activation in `ci.yml` stay.
   - **Critical campaign.** `.superman/ci/critical-campaign.json` and `quality.mutation.critical` in `.superman/ci/bootstrap.json` take the declaration from Ticket 72, which also lists the eight entries for `bootstrap.json`. The author checks again, just before opening the PR, that each anchor occurs exactly once in its file, because a `spec/*` PR cannot repair `src/`. The time between Ticket 72 and Step C is long, because Step C also waits for the sharding tickets. Every ticket that changes an anchored file in that time therefore leaves the anchored text alone: 111, 112, 69, and 104 carry the rule, and the eight anchors that exist today still occur exactly once each at `d1cca515`, where Ticket 102 has merged.
   - **Coverage policy and `knip`.** `.superman/ci/coverage.json` loses the `deno` inventory and the 7 exclusions of deleted files; `knip.json:4-10,13` loses the twin's entry and project patterns.
   - **Stage lists.** `G13` joins the lists in `bootstrap.json`, unless `spec/comment-policy-g13-required` (C45) has already done it; `gates.comments` is enabled (`superman.config.json:228-229`). `G12` is not part of Step C: `spec/superman-v0-wiki-gate-activate` arms it.
   - **Remaining readers under `.superman/ci/`.** `raw-fixture.ts` and `raw-fixture.test.ts` lose their hooks into `../deno-bootstrap/raw-gates.ts` and `replay.ts` and keep the helpers that the other tests under `.superman/ci/` import (`.superman/ci/archgate-policy.test.ts:7`, `.superman/ci/guards-regression.test.ts:8`). `archgate-policy.test.ts` and `rule-coverage.test.ts` change together with the rules they check.
   - **`WRK-004`** gets the file scope `src/core/syntax/tsLexer.ts` (§5.1).
   - **Rules and documents that name the twin.** `SUP-001`, `SUP-002`, `SUP-003`, `SUP-006`, and `SUP-010`; `WRK-011`, `WRK-012`, `WRK-015`, and `WRK-016`; ADRs 0019 and 0021; `WORKFLOW.md`, `README.md`, and `.superman/ci/bootstrap-evidence.md`.
   - **`.gitignore`** gets `stryker-setup-*.js`, because this PR refreshes the baseline anyway.
   - **Baseline.** One whole-scope refresh, under the hash recipe that `main` holds then, measured in shards and recorded in `superman.ratchet.json`. Step C needs it if its changes alter `qualityInputsHash`. Under any recipe the reason is what it changes: the critical cases in `bootstrap.json`, `critical-campaign.json`, `coverage.json`, `knip.json`, and `.gitignore`. Under the recipe of `79a91790` the deletion of `quality.ts` and `replay.ts` moves the hash as well, because `checker` and `snapshotRunner` then become `superman-cli` (`src/gates/stageMutation.ts:389-390`).
   - **Dispositions stay untouched** (comment-policy C46): `spec/comment-policy-burn-src-dispositions` refreshes the stale ones. Step C keeps `allowReopenedDispositions` (`src/gates/gateRunner.ts:605`) in effect by not editing `.superman/ci/mutation-dispositions.json`.

## 7. Testing Decisions & Seams

Every ticket follows `WORKFLOW.md`'s TDD flow and the two-tier test naming convention (`<area>.<topic>.test.ts` in-process; `<area>.<topic>.process.test.ts` spawning the real CLI/tool), executed in the order **`spec/superman-v0-architecture-resume` -> 72 -> Step C -> 70 -> 71**, with **111 -> 112 -> 69** alongside 72 and **113** between Step C and 70 (§5.3). Tickets 111, 112, 69, 70, and 71 are `Kind: refactor`; a refactor ticket needs no new assertion (`spec.md` §5.4). These five keep the existing suite green at every commit under G9 refactor replay and preserve every existing assertion. Whether they may add a test where moved code has a surviving mutant, and whether Ticket 72 may add tests of behavior that has to stay, is the open question in §9.1. Structural import-graph/layer-graph enforcement and its red-before/green-after fixtures land separately in the spec-kind PR `spec/superman-v0-module-boundaries` (`SUP-013-module-boundaries`); Tickets 72 and 113 (`Kind: behavior`) add or change behavior tests, with the red–green replay that G9 requires. Tickets 111, 112, 69, 70, 71, 104, and 113 leave every text that the critical campaign anchors unchanged, unique, and in its file.

| Ticket | Kind | Public Verification Seams | Gate Proof Obligations |
|---|---|---|---|
| **111** | `refactor` | Existing suites only (no new assertions): `test/release.*`, `test/codegraph.*`, `test/harness.test.ts`, `test/effectiveConfig.test.ts`, `test/protectedFields.test.ts`, and every suite whose files import the moved helpers; `src/core/{json,canonicalJson,hash,fsSafe}.ts`; `src/policy/defaults.ts`. | G9 refactor replay green at every commit (no dropped behaviors or existing assertions); existing G6 Stryker 100% kill on changed hunks & new `src/core/` / `src/policy/` modules; `tsrs --noEmit`, `archgate check --strict`, `knip`, G13/SUP-011 0 prose comments in every new file; `src/release-tree.ts` and the 8 primary disposition-bound files not moved, and no dispositioned line in them touched; live thin re-export shim at `src/canonicalJson.ts`; the intended zero-edge import result (`release -> skills-policy`, `gates -> templates`, `canonicalJson -> receipt`, `templates/lock -> codegraph`) is checked by the later `SUP-013` spec-kind rule fixtures, not by a new assertion in this ticket. |
| **112** | `refactor` | Existing suites only (no new assertions): `test/affected.*`, `test/codegraph.*`, `test/harness.test.ts`, `test/gate.comments.*`; `src/core/syntax/{jsonc,toml}.ts`. | The same gates as for 111; the intended zero-edge import result `affected/tsResolve -> gates` is checked by the later `SUP-013` fixtures. |
| **69** | `refactor` | Existing suites only (no new assertions): `test/affected.*`, `test/gate.comments.*`, `test/gate.mutationScope.test.ts`, `test/release.*`; `src/core/syntax/{tsLexer,yamlScanner}.ts`. | The same gates as for 111; the intended zero-edge import result `release/import-audit -> gates` is checked by the later `SUP-013` fixtures. |
| **70** | `refactor` | Existing suites only (no new assertions): `test/gate.directGates.test.ts`, `test/gate.stageQuality.test.ts`, `test/gate.mutation.test.ts`, `test/gate.stageMutation.test.ts`, `test/gate.ciParity.test.ts`, and `test/affected.gateAndMutation.test.ts`; `src/gates/direct/*`, `src/policy/{mutationBudgets,mutationEngines}.ts`, `src/gates/mutation/{engines/stryker,changeSelection,stage}.ts`, `src/gates/stageQuality.ts`. | G9 refactor replay green at every commit; ADR 0020 contract (`MutationEngineAdapter`) exercised by the existing Stryker parity suite without altering receipt schema; consolidated single-source constants in `L2 src/policy/mutationBudgets.ts` verified by existing `test/gate.mutation.test.ts:492-506` `LANE_LIMITS` parity and the existing lane/mode suites (zero `L2 -> L4` import from `broadAudit.ts`), adding no assertions; existing G6 100% kill on changed hunks & new files; 0 prose comments in new/split files. |
| **113** | `behavior` | `test/gate.mutation.test.ts`, `test/gate.ciParity.test.ts`, `test/affected.gateAndMutation.test.ts`, and `test/affected.killers.test.ts`: files at the twin's paths no longer count. | G9 red on the base and green on the candidate; `qualityInputsHash` of this repository does not change. |
| **72** | `behavior` | `src/main.ts gate coverage` as a real process, and `src/gates/coverage/collector.ts`; `validateCoverage` in `src/gates/inventories.ts:578-600` (optional `deno`); G5's clone-floor guard in `src/gates/stageQuality.ts`; G6's judgment of named faults (`src/gates/{mutation,stageMutation}.ts`); the four decoupled live-repo tests (`test/effectiveConfig.test.ts:1505`, `test/release.manifest.test.ts:40-56`, `test/gate.coverage.test.ts:568-581`, `test/changeAware.gateScopes.test.ts:311-333`); all 8 `test/critical/*.critical.test.ts` cases against text that later tickets leave in place. | G9 behavior red–green replay passes; one Stryker run per declared fault shows the declared mutant, killed by its declared test; G2 90%+ coverage floor (100% target) across all inventories; the tests pass before and after Step C. |
| **71** | `refactor` | Existing suites only (no new assertions): `src/core/receiptTypes.ts` (incl. `ChangedFile`, `GitChangeStatus`) & `src/core/glob.ts` (`escapeRegex`); `src/platform/{identity,git}.ts`; `src/policy/*` (incl. `receipt.ts`, unified `bootstrap.ts` replacing 12 readers, `executionProfiles.ts`); `src/gates/comments/external/*` (relocated behavior-preservingly with `src/gates/csharp-comment-source/{CommentSource.csproj,Program.cs}` retained in place for `test/commentSources.csharp.process.test.ts:95-99` and `test/commentSource*.test.ts` / `test/gate.comments.sources.test.ts` parity); `src/affected/providers/*`; `src/admission/*`; `src/skills/*`; `src/workflow/*`; `src/cli/{index,router,usage}.ts` pure TypeScript router (zero `"node:util"` per `src/release/import-audit.ts:8`), `run()` & byte-identical `USAGE` parity (`test/cli.test.ts`) + `hook pre-commit` dispatch parity; `src/release-tree.ts` fixture archive helper relocated to `test/support/releaseTree.ts` with its existing assertions preserved (not migrated onto `src/release/{assemble,tar}.ts`); updated `test/critical/` imports. | Runs last, after Tickets 69 and 70. G9 refactor replay green at every commit; `src/release-tree.ts` relocated out of `src/` to `test/support/releaseTree.ts` with all **25** fixture-archive tests preserved; zero `["git", ...]` calls outside `src/platform/git.ts` (or pinned `src/git.ts`); zero `L1 -> L2+`, zero `L0 -> L1`, zero `admission -> logical L4 gates`, zero `release -> logical L4 gates`, zero `gates -> templates` imports (structural enforcement in the later `SUP-013-module-boundaries` spec-kind PR); external comment sources grouped under `src/gates/comments/external/*` without altering `resolveLanguageSource` (`src/gates/commentGate.ts:317-369`), `src/config.ts:110-119`, or `schema/config.v1.json:457-540` (`Kind: refactor` contract per `docs/adr/0004-no-waivers.md:7`, `WORKFLOW.md:43`, `WORKFLOW.md:301`, `WORKFLOW.md:303`, `GLOSSARY.md:39-41`); `USAGE` byte-identical to `src/cli.ts:30-31`; `test/release.compile.test.ts:659` & `test/release.compile.test.ts:1143` green with zero `"node:util"` import; disposition-bound files handled strictly via §5.2 legal restructure+shim or pin-in-place rules; 0 prose comments in new/moved files. |

## 8. ADR Alignment

- **ADR 0003 (Zero runtime dependencies):** Every module in `src/core/` (including `tsLexer`, `jsonc`, `toml`, `yamlScanner`, `receiptTypes`) and `src/cli/` (pure TypeScript declarative command router, zero `"node:util"`) uses only TypeScript and the 6 `node:` built-ins allowlisted by `src/release/import-audit.ts:8` (`src/release/import-audit.ts:146-150`, keeping `test/release.compile.test.ts:659` and `test/release.compile.test.ts:1143` green without widening `ALLOWED_NODE_BUILTINS`).
- **ADR 0004 (No waivers):** No gate is weakened, deferred without declaration, or bypassed; disposition coordination preserves every G4/G6 and `validatePolicyInventories` invariant.
- **ADR 0010 (Change-aware CI):** Moving `mutationConsumer.ts` -> `src/gates/mutation/changeSelection.ts` and grouping `src/affected/providers/*` preserves the shared change model contract while removing `affected -> gates`. `src/cache/**` counts as part of the same component.
- **ADR 0016 (Deno operational runtime):** `src/exec.ts`, `src/templates/runtime.ts`, and `src/main.ts` remain pinned at their governed paths; Ticket 72 + Step C complete the move off `.superman/deno-bootstrap/` onto live `src/`.
- **ADR 0017 (Quality-first contract):** Consolidating deadline constants without altering live runtime values in `L2 src/policy/mutationBudgets.ts` keeps local and CI evidence identical.
- **ADR 0020 (Per-language mutation engines):** Tickets 35, 36 (`muex`), and 37 (`cargo-mutants`) are resolved and built the port. Ticket 70 puts Stryker, the last engine outside it, behind the same port.
- **ADR 0021 (No prose comments):** All new and relocated modules land with zero prose comments, and retiring `.superman/deno-bootstrap/` + `.superman/ci/critical/fixture-context.ts` + 15 historical probes deletes 1,882 frozen prose comments in one follow-up PR.

## 9. Spec §9.3 Condition 6 — Choices for Review

Per `WORKFLOW.md:50` (*The three flows* — André's three decisions) and `spec.md` §9.3 condition 6, the following elements of this spec-kind PR (PR #131; the list is its record, and item 2's order is the order before the 2026-12-16 amendment of §5.3) are **agent-authored proposals** produced without a prior verbatim grilling / `to-spec` / `to-tickets` dialog, and require André's (`br4vesirrobin`) explicit confirmation on this PR before merge:

1. **Target 9-component / 7-layer architecture and future `SUP-013` rules (§2–§3):** Moving `src/receipt.ts` into `L2 policy`, extracting `L0 src/core/receiptTypes.ts`, moving `AgentIdentity`/`AppIdentity` to `L1 src/platform/identity.ts`, placing unified mutation deadlines in `L2 src/policy/mutationBudgets.ts`, and pinning `src/exec.ts`, `src/templates/runtime.ts`, `src/main.ts`, and `src/gates/scope.ts`.
2. **Execution ordering (`69 -> 70 -> 72 -> Step C -> 71`), bootstrap retirement design, and disposition handoff (§4–§6):** Retiring `.superman/deno-bootstrap/` (Ticket 72 + Step C) before Ticket 71's file relocations and relocation of the `src/release-tree.ts` fixture helper to `test/support/releaseTree.ts`, Ticket 72's proposed 8 critical-case `src/` anchors and `superman.bootstrap-quality/4` canonical JSON projection (omitting throughput-only perf knobs), plus the §5.2 restructure+shim / pin-in-place handoff with pending C34 (`spec/comment-policy-burn-src-dispositions`).
3. **Testing seams, ticket breakdown, and deferred `Kind: behavior` follow-ups (§7 and Tickets 69–72):** The four-ticket split (`69`, `70`, `72`, `71`), each ticket's `Kind` (`refactor` for `69`/`70`/`71`, `behavior` for `72`), their declared public verification seams, and keeping Ticket 71 strictly behavior-preserving by deferring G13 external comment-source config/registry wiring and `USAGE` help-text updates (listing `hook pre-commit`, `gate coverage`, and `init` flags) to separate `Kind: behavior` follow-ups.

### 9.1 Choices of the 2026-12-22 amendment

André decided the order and the points AO1 to AO6 ([architecture-order-decisions.md](architecture-order-decisions.md)). The following are the agent's choices in `spec/superman-v0-architecture-resume` and need his acceptance on that PR:

**Open question for André, to be answered with this PR.** May tickets other than burn-down tickets add a test of behavior the code already has, in these two cases?

- **(a) A behavior ticket pins behavior that has to stay.** This is ticket 72. It has to bring the critical cases and checks that it takes over from the Deno copy of the gates. Its new refusals and its new command also need counterparts that show what stays as it is, such as "G5 accepts a repository's own clone floors when the base commit declares the same ones". That the rule covers these counterparts is an agent's reading of `WORKFLOW.md:49`; one can also see them as ordinary TDD. On 2026-12-22, with the ticket unfinished, 59 of the 110 new tests outside the coverage collector and 6 of the collector's roughly 200 pin behavior that `src/` already has. Each of them has already failed at least once against a broken line. The collector is a port, so most of its other tests describe what the collector in the Deno copy already did. They are not counted, because `src/` has no collector and they fail on `main`'s source.
- **(b) A refactor ticket moves code in which a mutant survives.** This can happen in tickets 111, 112, 69, 70, and 71, because G6 measures moved code as new files and accepts no survivor there (§5.3). In a preliminary count, today's tests leave 10 of the 1,396 mutants of 111, 112, and 69 alive, all in 112. Four small additions to existing test files would kill all ten. The count was made with a separate mutation runner, not with Stryker, so G6 may find another number. The files of 70 and 71 are not measured. At the rate of all of `src/`, about 52 and 340 mutants would survive there; that is arithmetic, not a measurement.

The condition would be the one of comment-policy C35: the test goes red once against a deliberately broken line and green on the real code, the PR's description records both runs, and the broken line is never committed. In practice this condition is the only limit: both yes answers open such tests to practically every behavior ticket, not only to ticket 72, because every behavior ticket adds new behavior and an agent usually writes its text. Today C35, `WORKFLOW.md:49` and `:303`, and `spec.md` §5.4 allow such a test only to burn-down tickets.

There are three possible answers:

- **Yes to both (recommended).** The commit that records the answer adds this sentence to `WORKFLOW.md:49`: "Besides a burn-down ticket (C35), a behavior ticket may add such a test if its text asks for it or if its new behavior needs a counterpart that shows what stays as it is, and a refactor ticket may add one if code it moves has a surviving mutant." `WORKFLOW.md:303` points to it, and `spec.md` §5.4 gets the same rule. It then holds for every ticket of these two kinds, not only for these six. For a critical case, the Stryker run of its declared fault counts as the red run.
- **Yes to (a) only.** The sentence ends after "what stays as it is", and ticket 72 can merge. Refactor tickets add no test. Ticket 112 then stops if G6 finds its survivors too, and 69, Step C, 113, 70, and 71 stop with it, because they wait for it. None of the ten mutants is equivalent, so no disposition can cover them. Tickets 70 and 71 can expect survivors of their own.
- **No.** For refactor tickets the same holds as with the second answer. In addition, ticket 72 cannot merge as it is written. It becomes `blocked` until a new spec PR, `spec/superman-v0-ticket-72-tests`, cuts it or says how its tests come in another way. Step C, 113, 70, and 71 wait for that as well, and choice 14 then names only ticket 111. If the rule covers counterparts, a no holds for every behavior ticket that adds a refusal or a command, not only for ticket 72.

Until the answer, work on ticket 72 may go on, but it does not merge. A refactor ticket whose moved code has a surviving mutant stops and reports it. This PR does not merge without the answer.

The time that G6 needs for Tickets 70 and 71 is not part of this question. `spec/superman-v0-g6-moved-code` has to decide it, and Ticket 70 waits for that PR (§5.3, choice 24).

1. **Step A is folded into this PR** (§6.2). No PR `spec/superman-v0-deno-bootstrap-retire` is opened, and no ticket waits for one.
2. **`superman.bootstrap-quality/4` leaves Ticket 72, Step A, and Step C.** A change of the hash recipe belongs to its own spec PR and ticket. Step C refreshes the baseline once, under the recipe that `main` holds then.
3. **The runtime manifests move to `.superman/runtime-{config,capabilities,env,declaration}.json`**, not to a new folder `.superman/runtime/`, so that `src/gates/effectiveConfig.ts`, which carries 44 dispositions, needs no change.
4. **Components for the 48 new files** (§4, last table): `src/cache/` counts as `affected` and `src/wiki/` as `gates`, both in place; `src/audit/` moves into `admission`; `src/comments.ts` moves to `src/gates/comments/record.ts`; `src/prBody.ts` and `src/runnerRouting.ts` move to `src/policy/`; the four C# files move to `src/affected/providers/csharp/`; `src/biome/` stays outside the layers. `isCommentGateEnabled` moves to `src/policy/commentBaselines.ts` in Ticket 71.
5. **`admission` may import `affected`** (§2). The first version allowed only L0 to L2. The audit reads the safety ledger and cache keys, which need the change model.
6. **`src/policy/mutationEngines.ts` in Ticket 70.** The engine runner, the muex and cargo-mutants adapters, and the shard files do not move, and `src/gates/strykerEngine.ts` is absorbed by `src/gates/mutation/engines/stryker.ts`. Budget constants whose values differ today keep both values under two names. `src/policy/mutationBudgets.ts` also collects the limits of the engine and shard files.
7. **Four PRs change the scopes of the workaround ADRs** (§5.1). C39 named one PR before Ticket 69 for four records, `WRK-004`, `WRK-010`, `WRK-011`, and `WRK-012`; this order takes the first two later. `spec/superman-v0-wrk-rescope`, before Ticket 69, widens `WRK-011` and `WRK-012` and names the present and the new home of the code in the text of `WRK-004`, `WRK-005`, `WRK-010`, `WRK-011`, and `WRK-012`. Step C sets `WRK-004` to the lexer's new file, so **Step C also waits for Ticket 69**. `spec/superman-v0-wrk-rescope-71` blocks Ticket 71: it sets `WRK-011` and `WRK-012` to one file again, widens `WRK-001` and `WRK-003`, which C39 does not name, and writes the final paths into the text of nine records. `spec/superman-v0-wrk-rescope-final`, after Ticket 71 and before the re-exports are deleted, sets `WRK-010`, `WRK-001`, and `WRK-003` to one file. It also corrects the paths that Ticket 71 changes in the text of all records and in `.superman/release/manifest.json:359`. The folder scopes in between are a question of the first PR, not of this one.
8. **The twin's tests of live files move in their own PR**, `spec/superman-v0-ci-contract-tests` (§6.2): the tests of `ci.yml`, and those of the license, the release manifest, the policy inventories, the tool assets, and the harness catalogs, with three checks that nothing else makes. The moved tests drop their calls of four functions in `src/` (`validatePolicyInventories`, `validateToolAssets`, `assertToolAssetAllowed`, and `loadConfig`). The PR comes before Step C and before the sharding activation. That second condition is new for `spec/superman-v0-corpus-sharding-activate` and for the standalone `spec/superman-v0-nightly-corpus-activation`, and this PR writes it into `spec.md` §5.4, §14, and §17 and into Tickets 98, 99, 102, 104, and 105.
9. **Tests under `.superman/ci/` import nothing from `src/`** (§6.2). Ticket 72 therefore ports three of the twin's checks to `test/`, and Ticket 71 keeps no re-export for protected tests.
10. **`gate coverage` must run the tests listed in `.superman/ci/coverage.json` and fail when one fails** before Step C may open (§6.2). They run nowhere else in CI. Ticket 72 builds and proves this.
11. **Ticket 70 also waits for 102 and 104**, because they change files that it splits or edits. 102 has merged since. The comparison that André answered in AO1 said so, but he was not asked about it separately.
12. **A follow-up PR `spec/superman-v0-gates-decomposition-docs` after Ticket 70** corrects `WORKFLOW.md:510` and `docs/adr/0015-preferred-self-hosted-ci-with-hosted-exceptions.md:54`, which name `src/gates/mutation.ts` as the home of the lane limits.
13. **The contents of Ticket 72 beyond AO3 and AO4:**
    - the declared campaign, with its anchors, its faults, one critical test per fault, and the eight entries for `bootstrap.json`; the entry of the one group with two modules names `src/gates/gateRunner.ts`;
    - the anchor rule: Tickets 111, 112, 69, 70, 71, 104, and 113 leave anchored text unchanged, unique, and in its file;
    - in the changed-line lane, G6 accepts an anchored file whose changed lines hold no mutant, unless a changed line touches an anchored span; it resolves every anchor of an anchored file that the PR adds lines to, and refuses a missing or ambiguous one. A file whose change only deletes lines stays outside the selection, as today;
    - a named fault that another test killed first, or that timed out, is measured again with only its own test's file and with bail disabled. Only a kill by the declared test passes, in every lane including the shards. A fault that survived every test, or that no test covers, is refused without a second run, and so is a static fault that its own test did not kill in the first run;
    - these extra runs count against the lane's deadline, and each has the cap of a timeout replay;
    - for a file measured whole, G6 refuses a declared fault that matches no generated mutant, and the second of two identical declarations; replays do not make this check;
    - the twin's anchor `mergeAuthority: "none"` is dropped, because G6 generates no `StringLiteral` mutant;
    - `.superman/deno-bootstrap/` leaves `DEFAULT_BOOTSTRAP_PROCESS_PREFIXES`;
    - the collector keeps the `deno` inventory as an option, accepts exactly two `policy.exclude` sets, and accepts exactly two values of `deno.collector`: the twin's path and its own. It uses the checks of `src/gates/coverage.ts`, except the two anchored conditions, which it checks itself, before it calls them;
    - the collector drops the twin's flag `--only` and its policy keys `rules`, `ruleTests`, `nodeTests`, and `candidate`, because `.superman/ci/coverage.json` has none of them and only the twin's own tests use the flag. It refuses a policy that declares one of the keys. The PR body names every assertion that is not ported;
    - no test under `test/` starts or imports the twin. The PR body compares the two receipts once, over a stated list of fields, and shows one passing run of `gate coverage` on this repository before Step C;
    - the clone-floor guard refuses a malformed or unreadable base file, and continues when the base commit has no `.superman/ci/bootstrap.json`;
    - the ticket stays one PR, although the G6 run of the collector alone is estimated at 12 to 45 minutes (§5.3). If the run does not fit, the ticket stops and reports it.
14. **This PR sets Tickets 72 and 111, not Ticket 69, to `ready-for-agent`**: 72 because AO1 puts it first, 111 because it is the first part of what Ticket 69 was (choice 18). That changes comment-policy C37. A PR `spec/comment-policy-architecture-order` has to make the matching edits in `.scratch/comment-policy/`. It does not exist yet, and until it merges, C37 there still says that Ticket 69 becomes ready.
15. **The limits of Step C** (§6.2). It also edits `SUP-001`, `SUP-002`, `SUP-003`, `SUP-006`, `SUP-010`, `WRK-004`, `WRK-011`, `WRK-012`, `WRK-015`, `WRK-016`, ADRs 0019 and 0021, `WORKFLOW.md`, `README.md`, and `.superman/ci/bootstrap-evidence.md`, and removes the hooks into the twin from `.superman/ci/raw-fixture.ts`. `G12` is armed by `spec/superman-v0-wiki-gate-activate`, not by Step C; `G13` joins the stage lists only if `spec/comment-policy-g13-required` has not done it; dispositions stay untouched; `.gitignore` gets `stryker-setup-*.js`.
16. **The dispositions of the shimmed old paths are removed in `spec/comment-policy-burn-src-dispositions-ticket-71`** after Ticket 71 (C46), and a ticket PR then deletes the shims (§5.2). This PR thereby does the work that comment-policy assigned to `spec/superman-v0-c45-c46-reconciliation`, and no such PR is needed.
17. **A new decision record**, `architecture-order-decisions.md`, with IDs that start at AO1.
18. **Ticket 69 becomes three tickets: 111 -> 112 -> 69** (§5.3), because its G6 run, estimated at 1,396 mutants and 14 to 60 minutes, might not fit the limit of 60 minutes as one PR. The breakdown into tickets is André's to decide, so this needs his acceptance. 111 holds JSON, canonical JSON, hashing, safe file access, and the policy defaults; 112 the shared code of the JSONC and TOML parsers; 69 the TypeScript lexer and the YAML scanner. 111 and 112 do not wait for `spec/superman-v0-wrk-rescope`, although the option André chose in AO5 has Ticket 69 start after it, because they make no statement in a workaround ADR false.
19. **Tickets 111, 112, and 69 leave two later parsers as they are**: the line scanner for Cargo TOML in `src/gates/cargoMutantsEngine.ts` and the YAML parser under `src/wiki/`. No ticket covers them (§1).
20. **The staged G5 check stays without a guard.** AO3 and AO4 ask for a guard in G5, and Ticket 72 builds it for the pull-request and CI stages. The staged check takes its token floor from `superman.config.json` and compares it with nothing (`src/gates/preCommit.ts:586-595`). No ticket exists for that yet.
21. **Paths of the twin stay in `src/` after Step C.** Ticket 113, a new small ticket between Step C and Ticket 70, removes them from `src/gates/{mutation,stageMutation,stageQuality}.ts`. It is `Kind: behavior`, because the same input then gives another result. Seven assertions on these paths change, one is new, and seven are deleted; the ticket lists each one. The cache for Git blobs that ticket 102 added to `src/gates/stageMutation.ts` goes too, because after this change nothing reads a path twice. Two other places stay, and no ticket removes them: `src/gates/effectiveConfig.ts:95` keeps accepting the old location of the runtime manifests, and the new collector keeps accepting the twin's path in `deno.collector` and today's 13 exclusions (choice 13).
22. **Tickets 111 and 72 may run at the same time** although both change `src/gates/{coverage,inventories,mutation,mutationScope,stageMutation,stageQuality}.ts` (§5.3). There 111 changes only imports, the duplicated helpers it removes, and the checks on their results, and the PR that merges second rebases.
23. **Ticket 69 does not merge the three TypeScript lexers into one.** The first version of this plan promised one lexer for all three. Only the lexer of `src/gates/mutationScope.ts` moves whole to `src/core/syntax/tsLexer.ts`. `src/affected/tsParser.ts` and `src/gates/commentTsScanner.ts` take the template, whitespace, and keyword parts from it and keep their own grammars. The three disagree today on JSX text, on a regex after `if (x)`, on unterminated strings, on `<T,>`, and on non-ASCII identifiers, so one lexer would change behavior in a refactor ticket.
24. **Tickets 70 and 71 stay one ticket each and wait for a later decision** (§5.3). G6 stops after 60 minutes. Its run is estimated at 2 to 25 hours for Ticket 71, which does not fit, and at 27 to 230 minutes for Ticket 70, which might not. Ticket 69 was split for this reason (choice 18). Here nothing is chosen yet, because more pull requests are only one of five options. A new spec PR, `spec/superman-v0-g6-moved-code`, has to bring the decision. It does not exist yet, and Ticket 70, and with it Ticket 71, waits for it.
25. **Line numbers stay those of `main` at `79a91790`**, although this PR sits on `d1cca515`. The tickets and spec PRs that merge before the work starts shift them again, and `git show 79a91790:<path>` shows what is meant. In Tickets 70, 71, 72, and 113 every citation of a line names its commit, as `79a91790:path:line`, or `d1cca515:path:line` for lines that ticket 102 added. **This gives up a check:** G8 skips a citation written that way, more than 120 in these four tickets, so only a reader finds a wrong one. The reason is that G8 would check a citation without a commit in the ticket's own PR, against the tree after that PR. It would refuse the citation where the line is blank or the file has moved, and a ticket PR may change nothing in the ticket but its `Status:` line.
