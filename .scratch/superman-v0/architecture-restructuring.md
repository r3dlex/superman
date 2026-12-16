# Architecture Restructuring & Bootstrap Retirement

**Status:** Gate 1 architecture-restructuring amendment (`spec/superman-v0-architecture`), integrated in place into [`spec.md`](spec.md) §5.1, §5.4, §12.1 and §14; measurements and file counts below are snapshots taken against `origin/main` at `515af76a` (the PR base was later refreshed onto `9ceb8385` without changing this document's plan).
**Tickets (in execution order):** the release PR `spec/superman-v0-architecture-resume` (§5.3) -> [69](issues/69-core-kernel-and-cycle-break.md) -> [70](issues/70-gates-decomposition-and-mutation-engine-seam.md) -> [72](issues/72-retire-deno-bootstrap-and-migrate-critical-cases.md) -> Step C (`spec/superman-v0-deno-bootstrap-retire-activate`) -> [71](issues/71-platform-policy-comments-and-cli-domains.md).
**Zero overlap:** This spec-kind PR touches only `.scratch/superman-v0/` (this document, the in-place `spec.md` amendment in §5.1/§5.4/§12.1/§14, `INDEX.md`, and tickets `69`–`72`) and modifies no `src/`, `test/`, ADR, workflow, root document, protected policy input, or `.gitignore`.

> **Verified `.gitignore` / `qualityInputsHash` invariant:** `computeCanonicalQualityInputsHash()` in `src/gates/stageMutation.ts:315-318` hashes every tracked `.gitignore` and `.ignore` file (`ignoreInputs`) into `qualityInputsHash` (`superman.bootstrap-quality/3`). Modifying `.gitignore` in this spec-kind PR would shift `qualityInputsHash` and force a full-corpus Gate 1 baseline refresh. `.gitignore` is therefore left untouched here; adding `stryker-setup-*.js` to `.gitignore` is scheduled for the single `superman.bootstrap-quality/4` protected-path follow-up PR that retires `.superman/deno-bootstrap/` (§6.2).

## 1. Problem Statement

At `515af76a`, the product `src/` tree holds **142 files** (**55,310 lines**: 140 TypeScript files plus 2 C# comment-source files). Rapid incremental delivery of tickets 01–68 produced working gates and CLI commands, but left five structural debts that increase agent context cost, block clean multi-language mutation engines (ADR 0020), and keep **35,111 lines** of superseded bootstrap, helper, and probe code alive in the repository (plus 4 relocated runtime manifests totaling 83L = **35,194 lines** across **61 files** at legacy paths):

1. **Monolithic gate drivers.** Fifteen files exceed 850 lines, led by the top ten: `src/gates/stageMutation.ts` (2,558L), `src/gates/stageQuality.ts` (1,884L), `src/gates/mutation.ts` (1,198L), `src/gates/qualityRecord.ts` (1,119L), `src/gates/replay.ts` (1,066L), `src/affected/haskellParsers.ts` (1,047L), `src/affected/elixir.ts` (1,005L), `src/gates/directGates.ts` (940L), `src/affected/tsResolve.ts` (932L), and `src/codegraph.ts` (917L) (followed by `src/gates/broadAudit.ts` 910L, `src/gates/effectiveConfig.ts` 875L, `src/affected/pythonConfig.ts` 873L, `src/gates/commentTsScanner.ts` 863L, and `src/gates/gateRunner.ts` 854L). `stageMutation.ts` and `mutation.ts` mix Stryker-specific process invocation with engine-neutral G6 accounting, directly obstructing ADR 0020's `MutationEngine` seam (ticket 35).
2. **Inverted cross-domain edges and directory cycles.**
   - `src/canonicalJson.ts` imports `sorted()` from `src/receipt.ts` (pure kernel utility depending on receipt serialization).
   - `src/glob.ts:1` imports `escapeRegex` from `src/remote.ts` (pure kernel glob matcher depending on L1 Git remote utilities).
   - `src/identity.ts:7` imports `AgentIdentity` and `AppIdentity` from `src/config.ts` (L1 platform identity depending upward on L2 policy config).
   - `src/receipt.ts:10` imports `readSchema` and `validateSchema` from `src/schema.ts` and `src/receipt.ts:8` imports `AffectedReceiptBlock` from `src/affected/types.ts` (receipt writer coupling across schema and L3 affected types).
   - `src/gates/effectiveConfig.ts`, `src/gates/pathPolicy.ts`, and `src/gates/protectedFields.ts` import policy defaults (`protectedList`, `normalizeAdrsDir`, `PROTECTED_PACKAGE_POINTERS`) from `src/templates/config.ts` (`gates -> templates`).
   - `src/affected/tsResolve.ts` imports `parseJsonc` from `src/gates/effectiveConfig.ts`, and `src/affected/mutationConsumer.ts` imports `resolveEnclosingSelectors` from `src/gates/mutationScope.ts`, while `src/gates/pathPolicy.ts` imports `parseNameStatusZ` from `src/affected/gitDiff.ts` — creating a bidirectional `affected <-> gates` directory cycle.
   - Eleven files under `src/release/` (`assemble`, `checksums`, `common`, `compile`, `conformance-checks`, `conformance`, `import-audit`, `manifest`, `provenance-validate`, `provenance`, `startup-env`) import low-level FS, hashing, and key-sorting utilities (`inspectDirectoryRoot`, `inspectNestedDirectory`, `inspectOptionalRegularFile`, `walkRegularFiles`, `sha256Bytes`, `isCommitSha`, `sortedRecord`) from `src/skills-policy.ts`. Two more `release` files reach into `src/gates/`: `src/release/import-audit.ts -> src/gates/mutationScope.ts` (`scanTokens`, `mapBrackets`) and `src/release/manifest.ts -> src/gates/toolAssets.ts`.
   - Five modules under `src/mergeReady/` (`coverageReplay`, `executionIdentities`, `mutationAudit`, `pathPolicy`, `qualityAccounting`) hold 13 imports into `src/gates/` (`coverage`, `pathPolicy`, `ciAccounting`, `toolAssets`, `broadAudit`, `effectiveConfig`, `traceability`, `qualityPolicy`).
   - `src/templates/lock.ts` imports `CODEGRAPH_PIN` from `src/codegraph.ts`, coupling adoption templates to the CodeGraph integration module.
   - `src/commands/init.ts` imports `src/gates/commentBaselines.ts`.
3. **Duplicated syntax parsers, policy loaders, and raw Git spawns.**
   - **3 TOML parsers:** `src/affected/pythonConfig.ts`, `src/codegraph.ts`, and `src/harness.ts`.
   - **4 JSONC strippers:** `src/gates/effectiveConfig.ts` (`parseJsonc` / `parseJsoncStrict`), `src/affected/turboProvider.ts` (`stripJsoncComments`), `src/codegraph.ts` (`stripJsonc`), and `src/gates/commentScanner.ts` (`scanJsonComments`).
   - **3 `src/` TypeScript lexers:** `src/affected/tsParser.ts` (`lexTs`, 554L), `src/gates/commentTsScanner.ts` (`scanTsJsComments`, 863L), and `src/gates/mutationScope.ts` (`scanTokens`, 554L — also consumed by `src/release/import-audit.ts`), plus `stripJsComments` in `src/gates/effectiveConfig.ts`.
   - **Fragmented protected-policy loaders:** `.superman/ci/bootstrap.json` is parsed independently across **11** files (`src/affected/model.ts`, `src/gates/{effectiveConfig,gateRunner,inventories,stageMutation,stageQuality}.ts`, `src/mergeReady/{executionIdentities,mutationAudit,policyLoader,qualityAccounting,runtimeIdentity}.ts`), and `.superman/ci/execution-profiles.json` across 3 files (`src/gates/executionProfiles.ts`, `src/mergeReady/{executionIdentities,policyLoader}.ts`, with `executionProfiles.ts` duplicating recursive key sorting in `sortValue`).
   - **15 files invoking `["git", ...]` directly:** 14 callers outside `src/git.ts` (`src/affected/gitDiff.ts`, `src/doctor.ts` [4 sites], `src/gates/effectiveConfig.ts`, `src/gates/gateRunner.ts`, `src/gates/pathPolicy.ts`, `src/gates/preCommit.ts`, `src/gates/replay.ts`, `src/gates/stageQuality.ts`, `src/gates/traceability.ts`, `src/merge-ready.ts`, `src/pr.ts` [2 sites], `src/release/conformance-checks.ts`, `src/skills.ts`, `src/tickets.ts` [4 sites]) bypass `src/git.ts`.
4. **Unwired external comment sources, scattered mutation deadlines, and dead duplicates.**
   - All 5 external comment-source modules (`src/gates/commentSource{Python,Elixir,Haskell,Rust,Csharp}.ts`, 575L + 53L C# helper) have zero `src/` importers; only tests (`test/commentSource*.test.ts`, `test/gate.comments.sources.test.ts`) import them, because `schema/config.v1.json:368-451`, `src/config.ts:113-122`, and `src/gates/commentGate.ts:283-335` (`resolveLanguageSource`) do not yet declare a config shape or runtime wiring for built-in external sources (aligned with `.scratch/comment-policy/spec.md:103` and `.scratch/comment-policy/spec.md:152`). Ticket 71 (`Kind: refactor`) groups these files under `src/gates/comments/external/*` strictly without changing observable G13 behavior, deferring config-schema and live registry wiring to a separate `Kind: behavior` follow-up.
   - Mutation lane deadline and cap constants are scattered across `src/gates/mutation.ts` (`LANE_LIMITS`: `normal` 2m/5m/15m, `slow` 30m/60m/90m, `broad` 30m/60m/120m), `src/gates/stageMutation.ts` (`DRY_RUN_COUNT_MS` 11m, `FAST_CHANGED_LINE_TARGET_MS` 15s, `FAST_REFRESH_STRYKER_MS` 25m, `SLOW_REFRESH_STRYKER_MS` 135m / 150m cap, `WHOLE_SCOPE_MS` 60m with a stale 135m prose comment / 150m cap), and `src/gates/broadAudit.ts` (`DEFAULT_NORMAL_P95_TARGET_MS` 15s), with contradictory prose comments drifting out of sync with live values.
   - `src/release-tree.ts` (504L, 4 prose comments) has zero `src/` importers and is imported only by **2** product tests (`test/codegraph.smoke.test.ts:22` and `test/release-tree.test.ts:15`; `test/harness.test.ts:1289` mentions `"release-tree"` only in a prose comment, not an import) plus protected `.superman/deno-bootstrap/tests/harness-catalogs.test.ts:35`; it implements the fixture release-archive APIs (`RELEASE_ARCHIVE_FORMAT = "superman.release-archive/1"`, `buildFixtureReleaseArchive`, `encodeReleaseArchive`, `decodeReleaseArchive`, `extractReleaseArchive`, `verifyExtractedReleaseTree`, and `isAllowlistedReleasePath`) verified in **spec §12.1**, not the production tar.gz bundle assembly in `src/release/{assemble,tar}.ts`. Ticket 71 therefore relocates this test-fixture helper out of `src/` into `test/support/releaseTree.ts` (preserving every assertion and the fixture archive's behavior) rather than deleting it or migrating its tests onto `src/release/{assemble,tar}.ts`.
   - `src/cli.ts` hand-rolls argument loops per command and dispatches `hook pre-commit` inside `dispatchGate()`, while `src/cli.ts:27-28` (`USAGE`, pinned by exact-match assertions in `test/cli.test.ts:17-18`, `test/cli.test.ts:34`, `test/cli.test.ts:53`, `test/cli.test.ts:61`, `test/cli.test.ts:69`, `test/cli.test.ts:125`, `test/cli.test.ts:259-283`, `test/cli.test.ts:336`, `test/cli.test.ts:461`) omits `hook pre-commit` and `init` flags. Ticket 72 leaves `USAGE` untouched when adding `gate coverage` (matching `hook pre-commit`), and Ticket 71 (`Kind: refactor`) restructures routing and separates `hook pre-commit` dispatch while keeping `USAGE` byte-identical, deferring help-text updates (listing `hook pre-commit`, `gate coverage`, and `init` flags) to a separate `Kind: behavior` follow-up.
5. **Retained `.superman/deno-bootstrap/` and historical probes blocking file relocations.** Even after CI cut over to `src/main.ts` (`spec/superman-v0-gate-ci`), `.superman/deno-bootstrap/` retains **45 files / 26,168 lines** (41 deletable files / 26,085L carrying 1,720 frozen prose comments + 4 runtime manifests / 83L to relocate to `.superman/runtime/`) because CI still runs `.superman/deno-bootstrap/coverage.ts`, those 4 runtime manifests live inside it, all 8 critical mutation cases still target legacy bootstrap modules, and `qualityInputsHash` hashes `.superman/deno-bootstrap/{quality,replay}.ts`. Fifteen historical probe/candidate artifacts under `.scratch/superman-v0/` add another **9,019 lines** (~9.0kL, 162 prose comments). Crucially, four protected bootstrap tests run by `.github/workflows/ci.yml:270` -> `coverage.ts` and `knip.json:4-10,13` directly import or resolve six `src/` files:
   - `src/release-tree.ts` (`.superman/deno-bootstrap/tests/harness-catalogs.test.ts:35`)
   - `src/config.ts` (`.superman/deno-bootstrap/tests/harness-catalogs.test.ts:27`, `.superman/deno-bootstrap/tests/release-assets.test.ts:26`)
   - `src/harness.ts` (`.superman/deno-bootstrap/tests/harness-catalogs.test.ts:34`)
   - `src/runtime.ts` (`.superman/deno-bootstrap/tests/launch.test.ts:33`)
   - `src/gates/toolAssets.ts` (`.superman/deno-bootstrap/tests/release-assets.test.ts:27`, `.superman/deno-bootstrap/tests/transition.test.ts:48`)
   - `src/gates/inventories.ts` (`.superman/deno-bootstrap/tests/transition.test.ts:47`)

   Deleting `src/release-tree.ts` or moving any of those five files before `.superman/deno-bootstrap/` is retired would break G2 (`coverage.ts`) and G3 (`knip`) on a ticket PR (which cannot edit protected `.superman/deno-bootstrap/` or `knip.json`). Furthermore, the legacy Deno twin refuses gate IDs above `G11`, blocking `.superman/ci/bootstrap.json` stage lists from listing `G12` and `G13`. Bootstrap retirement (Ticket 72 + Step C) therefore executes **before** Ticket 71's file relocations and the relocation of the `src/release-tree.ts` fixture helper to `test/support/releaseTree.ts`.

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
| **L0** | 1 | `core` | `src/core/**` | Node built-ins only (`node:crypto`, `node:fs`, `node:os`, `node:path`, `node:url`, `node:zlib`) | Pure deterministic kernel: strict JSON (`json.ts`), canonical JSON owning `sorted()` & `sortedRecord()` (`canonicalJson.ts`), SHA-256 & commit-SHA helpers (`hash.ts`), regular-file & symlink-free FS traversal (`fsSafe.ts`), glob/branch matching & `escapeRegex` (`glob.ts`), pure receipt-block & target leaf types (`receiptTypes.ts`: `AffectedReceiptBlock`, `AffectedTargetKind`, `ConfiguredTypecheck`, `ChangedFile`, `GitChangeStatus`, and pure sub-types), text diff & formatting (`diff.ts`, `line.ts`), unified syntax lexers (`syntax/{tsLexer,jsonc,toml,yamlScanner}.ts`). Zero process/network I/O. |
| **L1** | 2 | `platform` | `src/exec.ts` *(pinned)*, `src/platform/**` | `L0` (`core`) | Subprocess seam (`src/exec.ts`), tool runner & environment (`runTool.ts`, `toolEnv.ts`, `provision.ts`, `runtime.ts`), unified Git client (`git.ts`, sole owner of `["git", ...]` and `parseNameStatusZ`), GitHub Forge & App identity (`forge.ts`, `identity.ts` owning `AgentIdentity` & `AppIdentity`, `remote.ts`). Zero imports from `L2`–`L6`. |
| **L2** | 3 | `policy` | `src/policy/**`, `src/templates/**` *(with `src/templates/runtime.ts` pinned)* | `L0`–`L1` (`core`, `platform`) | Embedded JSON schemas (`schema.ts`), deterministic receipt writer & formatter (`receipt.ts`, peer to `schema.ts`, importing `AffectedReceiptBlock` from `L0 core/receiptTypes.ts`), repo config & shared defaults (`config.ts`, `repoConfig.ts`, `load.ts`, `defaults.ts` owning `protectedList`, `normalizeAdrsDir`, `PROTECTED_PACKAGE_POINTERS`, `CODEGRAPH_PIN`), single-source mutation lane deadline and cap constants (`mutationBudgets.ts`, consolidating live runtime values unchanged and consumed downward by both `policy/broadAudit.ts` and `gates/mutation/*`), protected-path & field policy (`effectiveConfig.ts`, `protectedFields.ts`, `pathPolicy.ts`, `ratchetPolicy.ts`, `traceability.ts`), unified protected-policy loaders & records (`bootstrap.ts`, `executionProfiles.ts`, `toolAssets.ts`, `qualityPolicy.ts`, `qualityRecord.ts`, `inventories.ts`, `ciAccounting.ts`, `coveragePolicy.ts`, `commentBaselines.ts`, `commentDirectives.ts`, `broadAudit.ts`, `lock.ts`, `vault.ts`, `lefthookPaths.ts`), and adoption templates (`src/templates/**`, importing only `L0`–`L2`, never imported by `L4 gates`). |
| **L3** | 4 | `affected` | `src/affected/**` (with `providers/**`) | `L0`–`L2` (`core`, `platform`, `policy` excl. `templates`) | Shared change model (`types.ts` re-exporting `L0 core/receiptTypes.ts`, `model.ts`, `changedPaths.ts`, `gitDiff.ts`, `workingTree.ts`, `forceFull.ts`, `dependents.ts`, `compilerProjects.ts`, `runtimeIdentity.ts`, `providers.ts`, `cli.ts`) and grouped ecosystem providers (`providers/{ts,monorepo,elixir,rust,python,haskell}/*`). |
| **L3** | 5 | `skills` | `src/skills/**` | `L0`–`L2` (`core`, `platform`, `policy` excl. `templates`) | Skill catalog/lock sync & verify (`skills.ts`, `policy.ts`), harness manifests & config (`harness.ts`), CodeGraph integration (`codegraph.ts`, `codegraphProbe.ts`). Peer-isolated from `affected`. |
| **L4** | 6 | `gates` | `src/gates/**` | `L0`–`L3` (`core`, `platform`, `policy` excl. `templates`, `affected`, `skills`) | Gate evaluators & stage runners: `direct/*` (G1, G2, G3, G7, G10, G11, G12), `coverage/collector.ts` (migrated from `.superman/deno-bootstrap/coverage.ts`), `duplication/jscpd.ts` (G5), `comments/*` (G13 gate, scanners, grouped `external/*` comment sources — retaining existing G13 resolution behavior in Ticket 71; live config-schema and registry wiring deferred to a `Kind: behavior` follow-up), `mutation/*` (ADR 0020 `MutationEngine` seam, `engines/stryker.ts`, change selection, critical cases, dispositions, `qualityInputsHash`, comparison, stage driver; reading deadlines from `L2 policy/mutationBudgets.ts`), `replay.ts` (G9), `scope.ts`, `gateScopes.ts`, `preCommit.ts`, slimmed `stageQuality.ts` + `snapshot.ts` + `runtimeIdentity.ts`, `gateRunner.ts`. |
| **L4** | 7 | `release` | `src/release/**` | `L0`–`L3` (`core`, `platform`, `policy` [incl. `templates/runtime.ts`], `skills` [`harness.ts`]) | Release bundle assembly, manifest, checksums, tar, Deno compile, import-audit (via `L0 core/syntax/tsLexer.ts`), platform-inspect, provenance, startup-env, conformance. Peer-isolated from `gates`; the test-only `src/release-tree.ts` fixture archive helper is relocated to `test/support/releaseTree.ts` in Ticket 71 after Step C, preserving its assertions. |
| **L5** | 8 | `admission` | `src/admission/**` | `L0`–`L2` (`core`, `platform`, `policy` excl. `templates`) | Live-forge merge admission (`mergeReady.ts`, `policyLoader.ts`, `coverageReplay.ts`, `executionIdentities.ts`, `mutationAudit.ts`, `pathPolicy.ts`, `qualityAccounting.ts`, `runtimeIdentity.ts`, `types.ts`) and post-merge compliance & selection-miss tracking audit (`audit.ts`). Zero imports from `gates`. |
| **L5** | 9 | `workflow` | `src/workflow/**` | `L0`–`L3` (`core`, `platform`, `policy` [incl. `templates`], `affected`, `skills`) | Local & PR operator workflows: tracker & claims (`tickets.ts`, `claim.ts`, `claimRecord.ts`, `next.ts`), PR creation (`pr.ts`), repository diagnostics (`doctor.ts`), adoption scaffold (`init.ts`), controlled hook wrapper (`hookPreCommit.ts`). Peer-isolated from `admission`. |
| **L6** | — | `cli` *(composition root)* | `src/main.ts` *(pinned)*, `src/cli/**` | `L0`–`L5` | Thin entrypoint (`src/main.ts`) and pure TypeScript declarative command router (`src/cli/{index,router,usage}.ts`, using only the 6 allowlisted `node:*` built-ins in `src/release/import-audit.ts:13` — zero `"node:util"`) wiring `affected`, `skills`, `gates`, `admission`, and `workflow`. Holds zero business logic or direct subprocess/FS I/O. |

### Pinned Paths Governed by Existing ADRs and CI

Three files remain at their exact existing paths so Tickets 69–72 never collide with protected Archgate rules or CI entrypoints (plus any primary disposition-bound file pinned in place per §5.2 option (b)):

1. **`src/exec.ts`** (logically L1 `platform`) — exact product exec seam hardcoded in `.archgate/adrs/SUP-002-exec-boundary.rules.ts:6` (`EXEC_SEAMS = ["src/exec.ts", ".superman/deno-bootstrap/exec.ts"]`) and ADR 0016. `src/platform/` consumes/re-exports `../exec.ts` without relocating it.
2. **`src/templates/runtime.ts`** (logically L2 `policy`) — exact path hardcoded in `.archgate/adrs/SUP-002-exec-boundary.rules.ts:33` (`GENERATED_HOOK_TEMPLATE = "src/templates/runtime.ts"`, Decisions 56 and 60). All `src/templates/*.ts` remain in `src/templates/` under L2 `policy`.
3. **`src/main.ts`** (logically L6 `cli`) — exact entrypoint invoked by `.github/workflows/ci.yml`, `.superman/hooks/pre-commit`, `.superman/release/manifest.json`, and `package.json`.

## 3. Layer Rules for Future `SUP-013-module-boundaries`

After Ticket 71 and the post-C34 shim-cleanup ticket (§5.2) merge, a dedicated Gate 1 spec-kind PR (`spec/superman-v0-module-boundaries`) will introduce `docs/adr/0023-module-boundaries.md` and `.archgate/adrs/SUP-013-module-boundaries.{md,rules.ts}` mechanically enforcing seven invariants over `src/**/*.ts`:

| Rule ID | Invariant | Failure Condition |
|---|---|---|
| `SUP-013.1` | **Strict downward layering** | Any relative import from layer `L_i` to `L_j` where `j > i` fails (using the exact component path table in §2, including any disposition-pinned paths mapped to their logical layer per §5.2). |
| `SUP-013.2` | **Peer isolation** | Any import between `affected` and `skills` (L3), between `gates` and `release` (L4), or between `admission` and `workflow` (L5) fails. |
| `SUP-013.3` | **Acyclic graph** | Any strongly connected component of size > 1 across `src/**/*.ts` (file-level or component-level cycle) fails. |
| `SUP-013.4` | **Sole Git invocation boundary** | Any subprocess argv array beginning with `"git"` outside `src/platform/git.ts` (or `src/git.ts` if pinned per §5.2) fails (mirroring `SUP-002`'s exec seam). |
| `SUP-013.5` | **Templates isolation** | Any import into `src/templates/**` from `src/gates/**`, `src/affected/**`, `src/skills/**`, or `src/admission/**` fails; only `src/workflow/**`, `src/release/conformance.ts`, and `src/templates/**` itself may import `src/templates/**`. |
| `SUP-013.6` | **Admission & release independence from gates** | Any import into the logical `L4 gates` component (excluding any `L2 policy` file pinned under `src/gates/` per §5.2(b), such as `src/gates/effectiveConfig.ts` imported by `src/mergeReady/mutationAudit.ts:7`, consistent with `SUP-013.1` and `SUP-013.4`) from `src/admission/**` or `src/release/**` fails. |
| `SUP-013.7` | **Pure kernel boundary** | Any import of `src/exec.ts`, `src/platform/**`, or `node:child_process` from `src/core/**` fails; `src/core/**` imports only `src/core/**` and allowlisted pure Node built-ins (`node:crypto`, `node:fs`, `node:os`, `node:path`, `node:url`, `node:zlib`). |

## 4. Complete Current-to-Target File Mapping (All 142 `src/` Files)

Every file present in `src/` at `515af76a` (142 files / 55,310 lines) is mapped below across the execution sequence **69 -> 70 -> 72 -> Step C -> 71**. Notes flag **Disp** (primary file in `.superman/ci/mutation-dispositions.json`), **Assump** (assumption-only file in `mutation-dispositions.json`), **BootRef** (imported/resolved by protected `.superman/deno-bootstrap/tests/*` until Step C deletes them), and **Pinned** (path fixed by `SUP-002` or CI).

### L0: `core` (`src/core/**`)

| Current Path (Lines) | Target Path | Ticket | Notes |
|---|---|---|---|
| `src/json.ts` (15) | `src/core/json.ts` | 69 | Absorbs strict JSON object/value parsers from `effectiveConfig`, `commentBaselines`, `ratchetPolicy`, `mutation`, `directGates`, `claimRecord`, `doctor`, `stageMutation`, `monorepoShared`. |
| `src/canonicalJson.ts` (9) | `src/core/canonicalJson.ts` | 69 | **Assump** (1). Takes ownership of `sorted()` from `src/receipt.ts` and `sortedRecord()` from `src/skills-policy.ts`; eliminates `sortValue()` in `executionProfiles.ts`. Retains live thin re-export shim at `src/canonicalJson.ts` until post-C34 cleanup (§5.2). |
| *(extracted from `skills-policy.ts`, `qualityRecord.ts`, `release/common.ts`)* | `src/core/hash.ts` | 69 | `sha256Bytes`, `sha256Hex`, `isCommitSha`, `SHA256_HEX`. |
| *(extracted from `skills-policy.ts`, `vault.ts`, `commentGate.ts`, `stageQuality.ts`)* | `src/core/fsSafe.ts` | 69 | `inspectDirectoryRoot`, `inspectNestedDirectory`, `inspectOptionalRegularFile`, `walkRegularFiles`, `findSymlinkSegment`, safe regular-file reads. |
| *(extracted from `affected/tsParser.ts`, `gates/commentTsScanner.ts`, `gates/mutationScope.ts`, `gates/effectiveConfig.ts`)* | `src/core/syntax/tsLexer.ts` | 69 | Unified bounded TS/JS lexer deduplicating all 3 `src/` TS lexers (and `stripJsComments` in Ticket 71). |
| *(extracted from `gates/effectiveConfig.ts`, `affected/turboProvider.ts`, `codegraph.ts`, `gates/commentScanner.ts`)* | `src/core/syntax/jsonc.ts` | 69 | Unified JSONC comment/trailing-comma scanner & parser deduplicating `turboProvider`, `codegraph`, `commentScanner` in Ticket 69 (breaking `tsResolve -> effectiveConfig`) and `effectiveConfig` internals in Ticket 71 (§5.2). |
| *(extracted from `affected/pythonConfig.ts`, `codegraph.ts`, `harness.ts`)* | `src/core/syntax/toml.ts` | 69 | Unified TOML lexer/parser deduplicating all 3 TOML parsers. |
| `src/gates/commentScanner.ts` (251) | `src/core/syntax/yamlScanner.ts` *(YAML)* + `src/core/syntax/jsonc.ts` *(JSON)* | 69 | Shared YAML comment/scalar scanner reused by `commentGate` and `haskellParsers`. |
| *(extracted from `affected/types.ts`, `config.ts`)* | `src/core/receiptTypes.ts` | 71 | Pure receipt-block & leaf types (`AffectedReceiptBlock`, `AffectedTargetKind`, `ConfiguredTypecheck`, `ChangedFile` & `GitChangeStatus` from `src/affected/types.ts:8-14` and `src/affected/types.ts:202`, and pure sub-types) re-exported by `policy/config.ts` and `affected/types.ts`; eliminates `receipt.ts -> affected/types.ts` and keeps `L1 platform/git.ts`'s `parseNameStatusZ` (`src/affected/gitDiff.ts:15`, `src/affected/gitDiff.ts:56`) strictly downward (`L1 -> L0`). |
| `src/glob.ts` (92) | `src/core/glob.ts` | 71 | **Disp** (1). Absorbs `escapeRegex` from `src/remote.ts` (breaking `L0 glob -> L1 remote`) and `compareText`/`normalizeRepoPath` from `src/affected/forceFull.ts:160-167` (or a sibling `src/core/paths.ts`); coordinate move/pin per §5.2. |
| `src/diff.ts` (34) | `src/core/diff.ts` | 71 | **Disp** (11). Coordinate move/pin per §5.2. |
| `src/line.ts` (4) | `src/core/line.ts` | 71 | Relocated alongside `diff.ts`. |

### L1: `platform` (`src/exec.ts`, `src/platform/**`)

| Current Path (Lines) | Target Path | Ticket | Notes |
|---|---|---|---|
| `src/exec.ts` (332) | `src/exec.ts` | — | **Pinned** by `SUP-002-exec-boundary` & ADR 0016. |
| `src/git.ts` (207) | `src/platform/git.ts` | 71 | **Disp** (15 primary, 17 assumption). Sole owner of all `["git", ...]` calls (migrating all 14 other callers) + `parseNameStatusZ` from `affected/gitDiff.ts` (consuming `ChangedFile`, `GitChangeStatus`, `compareText`, and `normalizeRepoPath` downward from `L0 src/core/`). Coordinate move/pin per §5.2. |
| `src/forge.ts` (333) | `src/platform/forge.ts` | 71 | **Disp** (4). Coordinate move/pin per §5.2. |
| `src/identity.ts` (315) | `src/platform/identity.ts` | 71 | Takes ownership of `AgentIdentity` & `AppIdentity` types from `src/config.ts` (breaking `L1 identity -> L2 config`); `policy/config.ts` imports/re-exports them downward. |
| `src/remote.ts` (32) | `src/platform/remote.ts` | 71 | Moves `escapeRegex` down to `src/core/glob.ts`; Git remote URL parsing stays in `platform/remote.ts`. |
| `src/runTool.ts` (79) | `src/platform/runTool.ts` | 71 | Tool invocation wrapper over `src/exec.ts`. |
| `src/toolEnv.ts` (21) | `src/platform/toolEnv.ts` | 71 | Child tool environment helper. |
| `src/provision.ts` (49) | `src/platform/provision.ts` | 71 | Tool executable lookup. |
| `src/runtime.ts` (345) | `src/platform/runtime.ts` | 71 | **BootRef** (`.superman/deno-bootstrap/tests/launch.test.ts:33`). Moves safely in Ticket 71 after Step C deletes `.superman/deno-bootstrap/`. |

### L2: `policy` (`src/policy/**`, `src/templates/**`)

| Current Path (Lines) | Target Path | Ticket | Notes |
|---|---|---|---|
| *(extracted from `templates/config.ts`, `codegraph.ts`)* | `src/policy/defaults.ts` | 69 | Owns `protectedList`, `normalizeAdrsDir`, `PROTECTED_PACKAGE_POINTERS`, `CODEGRAPH_PIN`. Breaks `gates -> templates` and `templates -> codegraph`. |
| *(consolidated from `gates/mutation.ts`, `gates/stageMutation.ts`, `gates/broadAudit.ts`)* | `src/policy/mutationBudgets.ts` | 70 | Created in Ticket 70 (avoiding an unused orphan file between Tickets 69 and 70): consolidates scattered fast/slow/refresh/nightly mutation deadline & cap constants in L2 without changing live runtime values (preserving exact `LANE_LIMITS` parity in `test/gate.mutation.test.ts:492-506` and removing contradictory prose comments such as `WHOLE_SCOPE_MS`'s stale 135m prose comment, which comment-policy burn-down ticket 19 has already removed when Ticket 70 starts (André, 2026-12-16; comment-policy C36), so the three files arrive without prose comments), imported downward by both `policy/broadAudit.ts` and `gates/mutation/*` (zero `L2 -> L4` dependency). |
| `src/receipt.ts` (394) | `src/policy/receipt.ts` | 69, 71 | **Assump** (1). `sorted()` moves to `src/core/canonicalJson.ts` in Ticket 69; relocated to `L2 policy/receipt.ts` in Ticket 71 (peer to `policy/schema.ts`, importing `AffectedReceiptBlock` from `L0 core/receiptTypes.ts`; zero L0/L1 importers). Retains live thin re-export shim at `src/receipt.ts` until post-C34 cleanup (§5.2). |
| `src/schema.ts` (307) | `src/policy/schema.ts` | 71 | Embedded JSON schemas & validator. |
| `src/config.ts` (213) | `src/policy/config.ts` | 71 | **BootRef** (`.superman/deno-bootstrap/tests/harness-catalogs.test.ts:27`, `.superman/deno-bootstrap/tests/release-assets.test.ts:26`). `SupermanConfig` types & parser; imports/re-exports `AgentIdentity`/`AppIdentity` from `L1 platform/identity.ts` and `AffectedTargetKind`/`ConfiguredTypecheck` from `L0 core/receiptTypes.ts`. Moves after Step C. |
| `src/repoConfig.ts` (19) | `src/policy/repoConfig.ts` | 71 | Merged into `src/policy/load.ts` or kept thin under `src/policy/`. |
| `src/load.ts` (29) | `src/policy/load.ts` | 71 | Unified config/lock/bootstrap file loader. |
| `src/lock.ts` (22) | `src/policy/lock.ts` | 71 | `superman.lock.json` model & loader. |
| `src/vault.ts` (225) | `src/policy/vault.ts` | 71 | Governed vault/knowledge path rules (symlink check delegated to `src/core/fsSafe.ts`). |
| `src/lefthookPaths.ts` (49) | `src/policy/lefthookPaths.ts` | 71 | Lefthook config discovery paths. |
| *(consolidated from 11 `bootstrap.json` readers)* | `src/policy/bootstrap.ts` | 71 | Single canonical parser/validator for `.superman/ci/bootstrap.json` (used by `affected`, `gates`, and `admission`). |
| `src/gates/effectiveConfig.ts` (875) | `src/policy/effectiveConfig.ts` | 72, 71 | **Disp** (44). Ticket 69 leaves internal `parseJsonc`/`stripJsComments` untouched (11 dispositioned lines); Ticket 72 adds `.superman/runtime/*.json` fallback at line 113; Ticket 71 delegates internals to `core/syntax/*` and coordinates move/pin per §5.2. |
| `src/gates/protectedFields.ts` (250) | `src/policy/protectedFields.ts` | 71 | **Disp** (4). Uses `policy/defaults.ts`; coordinate move/pin per §5.2. |
| `src/gates/pathPolicy.ts` (634) | `src/policy/pathPolicy.ts` | 71 | Uses `platform/git.ts` (`parseNameStatusZ`) and `policy/commentBaselines.ts` (`resolveCommentBaselinePath`), eliminating `gates <-> affected` cycle. |
| `src/gates/ratchetPolicy.ts` (484) | `src/policy/ratchetPolicy.ts` | 71 | Ratchet monotonicity & validation. |
| `src/gates/traceability.ts` (791) | `src/policy/traceability.ts` | 71 | G8 ticket traceability policy evaluator. |
| `src/gates/executionProfiles.ts` (257) | `src/policy/executionProfiles.ts` | 71 | Single canonical parser & `profileHash` verifier (reusing `core/canonicalJson.ts`) shared by `gates` and `admission`. |
| `src/gates/toolAssets.ts` (182) | `src/policy/toolAssets.ts` | 71 | **BootRef** (`.superman/deno-bootstrap/tests/release-assets.test.ts:27`, `.superman/deno-bootstrap/tests/transition.test.ts:48`). Moves after Step C; breaks `release/manifest.ts -> gates` and `mergeReady/executionIdentities.ts -> gates`. |
| `src/gates/qualityPolicy.ts` (242) | `src/policy/qualityPolicy.ts` | 72, 71 | Stage gate inventory, GC01/GC02 declarations (G12/G13 verified in Ticket 72; relocated in Ticket 71). |
| `src/gates/qualityRecord.ts` (1,119) | `src/policy/qualityRecord.ts` | 71 | Quality/broad-floor profile records (hash helper moved to `core/hash.ts` in Ticket 69). |
| `src/gates/inventories.ts` (652) | `src/policy/inventories.ts` | 72, 71 | **BootRef** (`.superman/deno-bootstrap/tests/transition.test.ts:47`). Ticket 72 guards `validateDenoCoverage` on `doc.deno !== undefined` (`src/gates/inventories.ts:575`); moves to `src/policy/inventories.ts` in Ticket 71 after Step C. |
| `src/gates/ciAccounting.ts` (799) | `src/policy/ciAccounting.ts` | 71 | Required CI check / leg accounting & `PLATFORM_SPECS`. |
| `src/gates/broadAudit.ts` (910) | `src/policy/broadAudit.ts` | 70, 71 | Consumes `L2 policy/mutationBudgets.ts` (Ticket 70); moves to `L2 policy/broadAudit.ts` (Ticket 71), keeping `broadAudit -> mutationBudgets` inside L2. |
| `src/gates/coverage.ts` (452) | `src/policy/coveragePolicy.ts` | 71 | Policy & floor evaluator moves to `L2 policy/coveragePolicy.ts` (breaking `mergeReady -> gates/coverage.ts`). |
| `src/gates/commentBaselines.ts` (628) | `src/policy/commentBaselines.ts` | 71 | Owns `resolveCommentBaselinePath` (moved out of `commentGate.ts`), baseline parsing, and G4 baseline validation. |
| `src/gates/commentDirectives.ts` (95) | `src/policy/commentDirectives.ts` | 71 | Tool-directive matching and inline-suppression refusal. |
| `src/templates/agents.ts` (54) | `src/templates/agents.ts` | — | Stays in `src/templates/` (L2 policy-governed adoption templates). |
| `src/templates/ci.ts` (581) | `src/templates/ci.ts` | — | Stays in `src/templates/`. |
| `src/templates/comments.ts` (25) | `src/templates/comments.ts` | — | Stays in `src/templates/`. |
| `src/templates/config.ts` (199) | `src/templates/config.ts` | 69 | **Assump** (1). Imports defaults from `src/policy/defaults.ts` instead of owning them. |
| `src/templates/gen001.ts` (86) | `src/templates/gen001.ts` | — | Stays in `src/templates/`. |
| `src/templates/identity.ts` (51) | `src/templates/identity.ts` | — | Stays in `src/templates/`. |
| `src/templates/lefthook.ts` (55) | `src/templates/lefthook.ts` | — | Stays in `src/templates/`. |
| `src/templates/lock.ts` (35) | `src/templates/lock.ts` | 69 | **Assump** (1). Imports `CODEGRAPH_PIN` from `src/policy/defaults.ts` (breaking `templates -> codegraph`). |
| `src/templates/runtime.ts` (83) | `src/templates/runtime.ts` | — | **Pinned** by `SUP-002-exec-boundary` (Decisions 56 & 60); **Assump** (1). |
| `src/templates/vault.ts` (55) | `src/templates/vault.ts` | — | Stays in `src/templates/`. |

### L3: `affected` (`src/affected/**`)

| Current Path (Lines) | Target Path | Ticket | Notes |
|---|---|---|---|
| `src/affected/types.ts` (216) | `src/affected/types.ts` | 71 | Re-exports pure receipt-block types from `L0 src/core/receiptTypes.ts`; retains provider contracts (`RepoContext`, `AffectedProvider`, `AffectedProviderInput`). |
| `src/affected/model.ts` (666) | `src/affected/model.ts` | 71 | Uses unified `policy/bootstrap.ts`. |
| `src/affected/changedPaths.ts` (12) | `src/affected/changedPaths.ts` | — | Retained in `src/affected/`. |
| `src/affected/dependents.ts` (15) | `src/affected/dependents.ts` | — | Retained in `src/affected/`. |
| `src/affected/forceFull.ts` (338) | `src/affected/forceFull.ts` | 71 | Moves `compareText` & `normalizeRepoPath` (`src/affected/forceFull.ts:160-167`) down to `L0 src/core/` so `L1 platform/git.ts` consumes them downward; rest retained in `src/affected/`. |
| `src/affected/gitDiff.ts` (369) | `src/affected/gitDiff.ts` | 71 | Uses `platform/git.ts` (moves `parseNameStatusZ` to `platform/git.ts`). |
| `src/affected/workingTree.ts` (166) | `src/affected/workingTree.ts` | — | Retained in `src/affected/`. |
| `src/affected/compilerProjects.ts` (437) | `src/affected/compilerProjects.ts` | — | Retained in `src/affected/`. |
| `src/affected/runtimeIdentity.ts` (183) | `src/affected/runtimeIdentity.ts` | — | Retained in `src/affected/`. |
| `src/affected/providers.ts` (428) | `src/affected/providers.ts` | 71 | Dispatches grouped `src/affected/providers/*`. |
| `src/affected/cli.ts` (122) | `src/affected/cli.ts` | 71 | Thin command handler invoked by `src/cli/`; imports `L2 policy/receipt.ts` downward. |
| `src/affected/ts.ts` (407) | `src/affected/providers/ts/index.ts` | 71 | Grouped under `providers/ts/`. |
| `src/affected/tsParser.ts` (554) | `src/affected/providers/ts/parser.ts` | 69, 71 | Consumes `src/core/syntax/tsLexer.ts` (Ticket 69); grouped in Ticket 71. |
| `src/affected/tsProjects.ts` (545) | `src/affected/providers/ts/projects.ts` | 71 | Grouped under `providers/ts/`. |
| `src/affected/tsResolve.ts` (932) | `src/affected/providers/ts/resolve.ts` | 69, 71 | Consumes `src/core/syntax/jsonc.ts` (Ticket 69, breaking `affected -> gates`); grouped in Ticket 71. |
| `src/affected/tsRules.ts` (239) | `src/affected/providers/ts/rules.ts` | 71 | Grouped under `providers/ts/`. |
| `src/affected/monorepoShared.ts` (705) | `src/affected/providers/monorepo/shared.ts` | 71 | Grouped under `providers/monorepo/`. |
| `src/affected/moonProvider.ts` (267) | `src/affected/providers/monorepo/moon.ts` | 71 | Grouped under `providers/monorepo/`. |
| `src/affected/nxProvider.ts` (323) | `src/affected/providers/monorepo/nx.ts` | 71 | Grouped under `providers/monorepo/`. |
| `src/affected/turboProvider.ts` (367) | `src/affected/providers/monorepo/turbo.ts` | 69, 71 | Consumes `src/core/syntax/jsonc.ts` (Ticket 69); grouped in Ticket 71. |
| `src/affected/elixir.ts` (1,005) | `src/affected/providers/elixir/index.ts` | 71 | Grouped under `providers/elixir/`. |
| `src/affected/elixirMix.ts` (515) | `src/affected/providers/elixir/mix.ts` | 71 | Grouped under `providers/elixir/`. |
| `src/affected/rust.ts` (300) | `src/affected/providers/rust/index.ts` | 71 | Grouped under `providers/rust/`. |
| `src/affected/rustFeatures.ts` (149) | `src/affected/providers/rust/features.ts` | 71 | Grouped under `providers/rust/`. |
| `src/affected/python.ts` (615) | `src/affected/providers/python/index.ts` | 71 | Grouped under `providers/python/`. |
| `src/affected/pythonConfig.ts` (873) | `src/affected/providers/python/config.ts` | 69, 71 | Consumes `src/core/syntax/toml.ts` (Ticket 69); grouped in Ticket 71. |
| `src/affected/pythonParser.ts` (794) | `src/affected/providers/python/parser.ts` | 71 | Grouped under `providers/python/`. |
| `src/affected/haskell.ts` (668) | `src/affected/providers/haskell/index.ts` | 71 | Grouped under `providers/haskell/`. |
| `src/affected/haskellParsers.ts` (1,047) | `src/affected/providers/haskell/parsers.ts` | 69, 71 | Reuses YAML scalar/comment helpers from `core/syntax/yamlScanner.ts`; grouped in Ticket 71. |
| `src/affected/mutationConsumer.ts` (350) | `src/gates/mutation/changeSelection.ts` | 70 | Relocated from L3 `affected` to L4 `gates/mutation` (eliminating `affected -> gates/mutationScope.ts`). |

### L3: `skills` (`src/skills/**`)

| Current Path (Lines) | Target Path | Ticket | Notes |
|---|---|---|---|
| `src/skills.ts` (538) | `src/skills/skills.ts` | 71 | Uses `platform/git.ts` instead of raw `exec(["git", ...])`. |
| `src/skills-policy.ts` (772) | `src/skills/policy.ts` | 69, 71 | Core primitives (`fsSafe`, `hash`, `sortedRecord`) extracted to `src/core/` in Ticket 69 (breaking all 11 `release -> skills-policy` edges); skill-domain rules move to `src/skills/policy.ts` in Ticket 71. |
| `src/harness.ts` (795) | `src/skills/harness.ts` | 69, 71 | **BootRef** (`.superman/deno-bootstrap/tests/harness-catalogs.test.ts:34`). Consumes `src/core/syntax/toml.ts` in Ticket 69; moves to `src/skills/harness.ts` in Ticket 71 after Step C. |
| `src/codegraph.ts` (917) | `src/skills/codegraph.ts` | 69, 71 | Consumes `core/syntax/{jsonc,toml}.ts` and `policy/defaults.ts` (`CODEGRAPH_PIN`) in Ticket 69; relocated in Ticket 71. |
| `src/codegraphProbe.ts` (541) | `src/skills/codegraphProbe.ts` | 71 | Relocated alongside `codegraph.ts`. |

### L4: `gates` (`src/gates/**`)

| Current Path (Lines) | Target Path | Ticket | Notes |
|---|---|---|---|
| `src/gates/directGates.ts` (940) | `src/gates/direct/{context,archgate,typecheckTests,knip,skills,biome,trivy,wiki}.ts` | 70 | Split into one cohesive module per direct gate (G1, G2, G3, G7, G10, G11, G12) plus shared `DirectGateContext`. |
| *(migrated from `.superman/deno-bootstrap/coverage.ts`)* | `src/gates/coverage/collector.ts` | 72 | Unified coverage collector migrated off `.superman/deno-bootstrap/` in Ticket 72 and wired via `gate coverage` (`src/main.ts gate coverage --mode full|incremental|nightly`); treats `policy.deno` as optional, accepts both pre- and post-Step-C reviewed `policy.exclude` sets, and avoids all `/\bDeno\b/u` tokens (`test/exec.test.ts:232-246`). |
| `src/gates/jscpd.ts` (642) | `src/gates/duplication/jscpd.ts` | 70 | G5 duplication gate module. |
| `src/gates/commentGate.ts` (664) | `src/gates/comments/gate.ts` | 71 | Preserves `resolveLanguageSource` (`src/gates/commentGate.ts:283-335`) behavior unchanged under `Kind: refactor`; `resolveCommentBaselinePath` moved to `policy/commentBaselines.ts`. |
| `src/gates/commentLanguages.ts` (35) | `src/gates/comments/languages.ts` | 71 | Language-to-extension registry. |
| `src/gates/commentSources.ts` (262) | `src/gates/comments/sources.ts` | 71 | External comment-source runner & contract (no uncalled `registry.ts` added under `Kind: refactor`; config-schema and live G13 registry wiring deferred to a `Kind: behavior` follow-up). |
| `src/gates/commentTsScanner.ts` (863) | `src/gates/comments/tsScanner.ts` | 69, 71 | Thin wrapper over `src/core/syntax/tsLexer.ts` (Ticket 69); grouped under `gates/comments/` (Ticket 71). |
| `src/gates/commentSourcePython.ts` (66) | `src/gates/comments/external/python.ts` | 71 | Relocated under `gates/comments/external/` (preserving `knip` parity with existing `test/commentSource*.test.ts` and `test/gate.comments.sources.test.ts`; live G13 wiring deferred to a `Kind: behavior` follow-up). |
| `src/gates/commentSourceElixir.ts` (113) | `src/gates/comments/external/elixir.ts` | 71 | Relocated under `gates/comments/external/` (live G13 wiring deferred to a `Kind: behavior` follow-up). |
| `src/gates/commentSourceHaskell.ts` (87) | `src/gates/comments/external/haskell.ts` | 71 | Relocated under `gates/comments/external/` (live G13 wiring deferred to a `Kind: behavior` follow-up). |
| `src/gates/commentSourceRust.ts` (254) | `src/gates/comments/external/rust.ts` | 71 | Relocated under `gates/comments/external/` (live G13 wiring deferred to a `Kind: behavior` follow-up). |
| `src/gates/commentSourceCsharp.ts` (55) | `src/gates/comments/external/csharp.ts` | 71 | Relocated under `gates/comments/external/`, updating `CSHARP_COMMENT_SOURCE_PROJECT` (`src/gates/commentSourceCsharp.ts:4`) to point at retained `src/gates/csharp-comment-source/CommentSource.csproj` (live G13 wiring deferred to a `Kind: behavior` follow-up). |
| `src/gates/csharp-comment-source/CommentSource.csproj` (19) | `src/gates/csharp-comment-source/CommentSource.csproj` | — | **Retained in place** under `Kind: refactor` to preserve `csharpCommentSourceProject()` return-value and `test/commentSources.csharp.process.test.ts:95-99` parity. |
| `src/gates/csharp-comment-source/Program.cs` (34) | `src/gates/csharp-comment-source/Program.cs` | — | **Retained in place** as companion to `CommentSource.csproj`; note pending open PR `spec/comment-policy-g13-arm` (C32) proposes declaring C# `n/a` in this repository. |
| `src/gates/stageMutation.ts` (2,558) | `src/gates/mutation/{engine,engines/stryker,qualityInputsHash,stage}.ts` | 70, 72 | Decomposed behind ADR 0020 `MutationEngine` port (`engines/stryker.ts`), consuming consolidated deadline constants from `L2 src/policy/mutationBudgets.ts`, with isolated `qualityInputsHash.ts` (upgraded to `superman.bootstrap-quality/4` in Ticket 72). |
| `src/gates/mutation.ts` (1,198) | `src/gates/mutation/{criticalCases,dispositions,comparison,engines/stryker}.ts` | 70 | Consolidates `LANE_LIMITS` into `L2 src/policy/mutationBudgets.ts` without changing live runtime values; separates engine-neutral dispositions/comparison/critical cases from Stryker report parsing & timeout replays. |
| `src/gates/mutationScope.ts` (554) | `src/gates/mutation/scope.ts` | 69, 70 | Lexer core (`scanTokens`, `mapBrackets`) moved to `src/core/syntax/tsLexer.ts` in Ticket 69; Stryker arg/config helpers moved into `engines/stryker.ts` and scope helpers into `mutation/scope.ts` in Ticket 70. |
| `src/gates/mutationSelection.ts` (38) | `src/gates/mutation/selection.ts` | 70 | Changed-line range & mutant selection helpers. |
| `src/gates/replay.ts` (1,066) | `src/gates/replay.ts` | 71 | Uses `platform/git.ts` instead of raw `exec(["git", ...])`. |
| `src/gates/scope.ts` (116) | `src/gates/scope.ts` | — | **Disp** (1). Stays pinned in `src/gates/scope.ts` (zero move needed; preserves disposition path). |
| `src/gates/gateScopes.ts` (255) | `src/gates/gateScopes.ts` | — | Change-aware per-gate scope planner. |
| `src/gates/preCommit.ts` (664) | `src/gates/preCommit.ts` | 71 | Uses `platform/git.ts` and `gates/comments/gate.ts`. |
| `src/gates/stageQuality.ts` (1,884) | `src/gates/stageQuality.ts` *(slimmed)* + `src/gates/runtimeIdentity.ts` + `src/gates/snapshot.ts` | 70, 72, 71 | Slimmed orchestrator delegating owned snapshots, runtime identity probing, per-gate direct runners, and mutation stage. |
| `src/gates/gateRunner.ts` (854) | `src/gates/gateRunner.ts` | 71 | Uses `platform/git.ts` and `policy/bootstrap.ts`. |

### L4: `release` (`src/release/**`)

| Current Path (Lines) | Target Path | Ticket | Notes |
|---|---|---|---|
| `src/release-tree.ts` (504) | `test/support/releaseTree.ts` *(relocated out of `src/`)* | 71 | **BootRef** (`.superman/deno-bootstrap/tests/harness-catalogs.test.ts:35`). Implements the **spec §12.1** fixture release-archive API (`superman.release-archive/1`: `RELEASE_ARCHIVE_FORMAT`, `buildFixtureReleaseArchive`, `encode/decode/extractReleaseArchive`, `verifyExtractedReleaseTree`, `isAllowlistedReleasePath`), not production tar.gz assembly (`src/release/{assemble,tar}.ts`). Kept untouched until Step C deletes `.superman/deno-bootstrap/`; Ticket 71 relocates this fixture helper to `test/support/releaseTree.ts`, updates its imports and its **2** product-test importers (`test/codegraph.smoke.test.ts:22` and `test/release-tree.test.ts:15`; `test/harness.test.ts:1289` mentions `"release-tree"` only in a prose comment, not an import), and preserves all **6** existing fixture-archive behavior assertions without adding new assertions. |
| `src/release/assemble.ts` (493) | `src/release/assemble.ts` | 69 | Rewired to `core/{fsSafe,hash,canonicalJson}.ts` (breaks `release -> skills-policy`). |
| `src/release/checksums.ts` (90) | `src/release/checksums.ts` | 69 | Rewired to `core/fsSafe.ts`. |
| `src/release/common.ts` (133) | `src/release/common.ts` | 69 | Rewired to `core/{json,fsSafe,hash}.ts`. |
| `src/release/compile.ts` (455) | `src/release/compile.ts` | 69 | Rewired to `core/{fsSafe,canonicalJson}.ts`. |
| `src/release/conformance-checks.ts` (506) | `src/release/conformance-checks.ts` | 69, 71 | Rewired to `core/fsSafe.ts` (Ticket 69) and `platform/git.ts` (Ticket 71). |
| `src/release/conformance.ts` (485) | `src/release/conformance.ts` | 69 | Rewired to `core/fsSafe.ts`. |
| `src/release/import-audit.ts` (208) | `src/release/import-audit.ts` | 69 | Rewired to `core/{fsSafe,syntax/tsLexer}.ts` (breaks `release -> gates/mutationScope.ts` and `release -> skills-policy`). |
| `src/release/manifest-types.ts` (171) | `src/release/manifest-types.ts` | — | Stays in `src/release/`. |
| `src/release/manifest.ts` (579) | `src/release/manifest.ts` | 69, 71 | Rewired to `core/canonicalJson.ts` (Ticket 69) and `policy/toolAssets.ts` (Ticket 71, breaking `release -> gates`). Already resolves `toolchain.runtimeManifests` dynamically from `.superman/release/manifest.json` (`src/release/manifest.ts:493-500`). |
| `src/release/platform-inspect.ts` (334) | `src/release/platform-inspect.ts` | — | Stays in `src/release/`. |
| `src/release/provenance-types.ts` (147) | `src/release/provenance-types.ts` | — | Stays in `src/release/`. |
| `src/release/provenance-validate.ts` (644) | `src/release/provenance-validate.ts` | 69 | Rewired to `core/hash.ts`. |
| `src/release/provenance.ts` (354) | `src/release/provenance.ts` | 69 | Rewired to `core/{hash,canonicalJson}.ts`. |
| `src/release/startup-env.ts` (159) | `src/release/startup-env.ts` | 69 | Rewired to `core/canonicalJson.ts`. |
| `src/release/tar.ts` (183) | `src/release/tar.ts` | — | Stays in `src/release/`. |

### L5: `admission` (`src/admission/**`)

| Current Path (Lines) | Target Path | Ticket | Notes |
|---|---|---|---|
| `src/merge-ready.ts` (690) | `src/admission/mergeReady.ts` | 71 | Uses `platform/git.ts` and `policy/*`. |
| `src/audit.ts` (361) | `src/admission/audit.ts` | 71 | Post-merge compliance & selection-miss tracking audit. |
| `src/mergeReady/coverageReplay.ts` (230) | `src/admission/coverageReplay.ts` | 71 | Consumes `policy/{coveragePolicy,pathPolicy}.ts` (zero `gates` imports). |
| `src/mergeReady/executionIdentities.ts` (496) | `src/admission/executionIdentities.ts` | 71 | Consumes `policy/{bootstrap,executionProfiles,ciAccounting,pathPolicy,toolAssets}.ts`. |
| `src/mergeReady/mutationAudit.ts` (306) | `src/admission/mutationAudit.ts` | 71 | Consumes `policy/{bootstrap,broadAudit,ciAccounting,effectiveConfig}.ts`. |
| `src/mergeReady/pathPolicy.ts` (406) | `src/admission/pathPolicy.ts` | 71 | Consumes `policy/{pathPolicy,traceability}.ts`. |
| `src/mergeReady/policyLoader.ts` (96) | `src/admission/policyLoader.ts` | 71 | Forge-anchored policy loader feeding `policy/{bootstrap,executionProfiles,toolAssets,coveragePolicy}.ts`. |
| `src/mergeReady/qualityAccounting.ts` (384) | `src/admission/qualityAccounting.ts` | 72, 71 | Verifies G12/G13 acceptance (Ticket 72); moves to `src/admission/qualityAccounting.ts` consuming `policy/{bootstrap,coveragePolicy,pathPolicy,qualityPolicy}.ts` (Ticket 71). |
| `src/mergeReady/runtimeIdentity.ts` (380) | `src/admission/runtimeIdentity.ts` | 71 | Consumes `policy/bootstrap.ts`. |
| `src/mergeReady/types.ts` (86) | `src/admission/types.ts` | 71 | Shared admission types. |

### L5: `workflow` (`src/workflow/**`)

| Current Path (Lines) | Target Path | Ticket | Notes |
|---|---|---|---|
| `src/tickets.ts` (342) | `src/workflow/tickets.ts` | 71 | Uses `platform/git.ts` (replaces 4 raw `["git", ...]` calls). |
| `src/claim.ts` (450) | `src/workflow/claim.ts` | 71 | Ticket claim reservation & release. |
| `src/claimRecord.ts` (116) | `src/workflow/claimRecord.ts` | 71 | Shared worktree claim record. |
| `src/next.ts` (91) | `src/workflow/next.ts` | 71 | Eligible ticket selection. |
| `src/pr.ts` (474) | `src/workflow/pr.ts` | 71 | Uses `platform/git.ts` (replaces 2 raw `["git", ...]` sites). |
| `src/doctor.ts` (503) | `src/workflow/doctor.ts` | 71 | Uses `platform/git.ts` (replaces 4 raw `["git", ...]` calls). |
| `src/commands/init.ts` (450) | `src/workflow/init.ts` | 71 | **Disp** (8). Uses `policy/commentBaselines.ts` (breaking `init -> gates`); coordinate move/pin per §5.2. |
| `src/hooks/preCommit.ts` (292) | `src/workflow/hookPreCommit.ts` | 71 | Controlled Lefthook hook wrapper. |

### L6: `cli` (`src/main.ts`, `src/cli/**`)

| Current Path (Lines) | Target Path | Ticket | Notes |
|---|---|---|---|
| `src/main.ts` (20) | `src/main.ts` | — | **Pinned** entrypoint calling `src/cli/index.ts`. |
| `src/cli.ts` (331) | `src/cli/{index,router,usage}.ts` | 72, 71 | Ticket 72 adds `gate coverage` dispatch (`src/main.ts gate coverage --mode full|incremental|nightly`), leaving `USAGE` untouched (like `hook pre-commit`). Ticket 71 replaces `src/cli.ts` with a pure TypeScript declarative command router using only the 6 currently allowlisted `node:*` built-ins (`src/release/import-audit.ts:13`, `src/release/import-audit.ts:151-155`, zero `"node:util"`, zero change to `ALLOWED_NODE_BUILTINS`, keeping `test/release.compile.test.ts:635` and `test/release.compile.test.ts:1127` green); separates `hook pre-commit` dispatch out of `dispatchGate()`, keeps `USAGE` byte-identical to `src/cli.ts:27-28`, and preserves all `run()` exit codes, `stdout`/`stderr`, and `test/cli.test.ts` assertions under `Kind: refactor` (updating `USAGE` to list `hook pre-commit`, `gate coverage`, and `init` flags is deferred to a separate `Kind: behavior` follow-up). |

## 5. Coordination with Pending `comment-policy` Open PRs (`burn-src-2` & C34 Disposition Refresh)

Several sibling `comment-policy` branches (`spec/comment-policy-g13-arm` [C32], `spec/comment-policy-burn-down` [C34], `spec/comment-policy-burn-src-1`, and the planned `spec/comment-policy-burn-src-2` and `spec/comment-policy-burn-src-dispositions`) are pending open PRs not yet merged onto `origin/main` at `515af76a`. Both streams touch `src/` and must coordinate so no prose comment is burned down twice and no G4/G6 invariant is violated. The burn-down goes first: each of Tickets 69–72 waits until the comment-policy burn-down tickets for the files it touches have merged (André, 2026-12-16; comment-policy C36), held by the release PR of §5.3:

### 5.1 Burn-down Sequencing (`burn-src-2` & G13 / SUP-011)

- **`src/release-tree.ts` retirement timing.** At `515af76a`, `src/release-tree.ts` carries 4 prose comments, 0 mutation dispositions, and a live path dependency from protected `.superman/deno-bootstrap/tests/harness-catalogs.test.ts:35`. Because it cannot be relocated until Step C deletes `.superman/deno-bootstrap/`, `src/release-tree.ts` stays in place through Tickets 69, 70, and 72 and is relocated out of `src/` to `test/support/releaseTree.ts` in Ticket 71, with all fixture-archive assertions preserved and zero prose comments in the new test-support file (the four existing comments move no meaning and are not carried). Ticket 71 waits for comment-policy burn-down ticket 17, whose files include `src/release-tree.ts` (comment-policy C36), so `spec/comment-policy-burn-src-2` always runs before Ticket 71 and need not skip the file, and ticket 17 requires the file to measure 0 prose comments before Ticket 71 moves it.
- **Zero new prose comments (ADR 0021, C2, comment-policy spec #13).** Every new file created under `src/core/`, `src/platform/`, `src/policy/`, `src/gates/direct/`, `src/gates/coverage/`, `src/gates/mutation/`, `src/gates/comments/`, `src/admission/`, `src/workflow/`, `src/skills/`, and `src/cli/` starts at **0 prose comments**. When moving or splitting an existing file, carry zero prose comments to the new path (never adding prose comments). With the burn-down first (comment-policy C36), the file arrives with none: its burn-down ticket has already moved each meaning into a name, a test, `GLOSSARY.md`, a why ADR, or a workaround ADR (§5.3).
- **Workaround ADR scope check (C9, C12).** Before renaming, deleting, or emptying any file named in a `WRK-*.md` workaround ADR's `files:` scope, verify no active `WRK-*` ADR targets it (at `515af76a`, zero `WRK-*` files exist on `main`). Note that pending open PR `spec/comment-policy-burn-src-1` introduces `WRK-001` (`src/hooks/preCommit.ts`, Ticket 71), `WRK-003` (`src/mergeReady/pathPolicy.ts`, Ticket 71), and `WRK-004` (`src/gates/mutationScope.ts`, spanning **Ticket 69**'s bounded lexer extraction into `src/core/syntax/tsLexer.ts` as well as Ticket 70's relocation to `src/gates/mutation/scope.ts`): because `spec/comment-policy-burn-src-1` and `spec/comment-policy-burn-src-2` merge before Tickets 69/70/71 (comment-policy C36), a pre-move spec-kind PR must re-scope each affected `WRK-*` ADR first per `.scratch/comment-policy/spec.md` *Per area*.

### 5.2 Disposition-Bound Files & Legal Handoff with Pending C34 (`mutation-dispositions.json`)

At `515af76a`, `.superman/ci/mutation-dispositions.json` holds **88 reviewed dispositions** across **8 primary `src/` files**, plus **5 assumption-only `src/` files** (and 2 protected `.superman/ci/` JSON files):

| File | Primary Dispositions | Assumption Refs | Planned Ticket | Coordination Rule |
|---|---|---|---|---|
| `src/gates/effectiveConfig.ts` | 44 | 44 | 72 *(line 113 only)*, 71 | Restructure + shim or pin in place in Ticket 71 (§5.2) |
| `src/git.ts` | 15 | 17 | 71 | Restructure + shim or pin in place in Ticket 71 (§5.2) |
| `src/diff.ts` | 11 | 11 | 71 | Restructure + shim or pin in place in Ticket 71 (§5.2) |
| `src/commands/init.ts` | 8 | 8 | 71 | Restructure + shim or pin in place in Ticket 71 (§5.2) |
| `src/forge.ts` | 4 | 4 | 71 | Restructure + shim or pin in place in Ticket 71 (§5.2) |
| `src/gates/protectedFields.ts` | 4 | 4 | 71 | Restructure + shim or pin in place in Ticket 71 (§5.2) |
| `src/gates/scope.ts` | 1 | 1 | — | **Keep pinned in place** (`src/gates/scope.ts`); zero move |
| `src/glob.ts` | 1 | 1 | 71 | Restructure + shim or pin in place in Ticket 71 (§5.2) |
| `src/canonicalJson.ts` | 0 | 1 | 69 | Relocate implementation to `src/core/canonicalJson.ts`; keep live thin re-export shim until post-C34 ticket |
| `src/receipt.ts` | 0 | 1 | 71 | Relocate implementation to `src/policy/receipt.ts`; keep live thin re-export shim until post-C34 ticket |
| `src/templates/config.ts` | 0 | 1 | 69 | Stays in place; imports defaults from `src/policy/defaults.ts` |
| `src/templates/lock.ts` | 0 | 1 | 69 | Stays in place; imports `CODEGRAPH_PIN` from `src/policy/defaults.ts` |
| `src/templates/runtime.ts` | 0 | 1 | — | **Pinned** in place by `SUP-002` |

**Governing G4/G6/inventory invariants (verified on `515af76a`):**
- `src/gates/pathPolicy.ts:418-423`: a `spec/*` PR (including pending C34 `spec/comment-policy-burn-src-dispositions`) **cannot modify or delete `src/**`**.
- `src/gates/inventories.ts:448-453` and `src/gates/inventories.ts:488-490`: deleting any file named by `entry.file` or `assumption.path` in `.superman/ci/mutation-dispositions.json` (any of the 8 primary files, or assumption-only `src/canonicalJson.ts` and `src/receipt.ts`) fails `validatePolicyInventories` on every later `spec/*` PR, even with `allowReopenedDispositions: true`.
- `src/gates/stageMutation.ts:1529`, `src/gates/stageMutation.ts:2050-2051`, `src/gates/mutation.ts:571`, `src/gates/mutation.ts:999`, and `src/gates/mutation.ts:1016`: a new path absent at base is measured whole (`mode: "whole-file"`, `requireAllKilled: true`), and dispositions match strictly on `(file, identity)` — so any unresolved equivalent or temporal survivor at a new path blocks a ticket PR.

**Strictly legal 4-step handoff sequence:**
1. **Ticket 69:** Defers replacing `src/gates/effectiveConfig.ts`'s internal `parseJsonc` / `stripJsComments` (11 dispositioned lines) to Ticket 71 — while still breaking `src/affected/tsResolve.ts -> src/gates/effectiveConfig.ts` by pointing `tsResolve.ts` at `src/core/syntax/jsonc.ts`. Retains a **live thin re-export shim** at assumption-only `src/canonicalJson.ts` (kept imported by existing callers/tests so `knip` stays green and `inventories.ts` never sees a missing `assumption.path`). Leaves all 8 primary disposition-bound files untouched.
2. **Ticket 71:** For each of the 7 relocating primary disposition-bound files (`effectiveConfig.ts`, `git.ts`, `diff.ts`, `init.ts`, `forge.ts`, `protectedFields.ts`, `glob.ts` — `src/gates/scope.ts` stays pinned in place), applies one of two strictly G4/G6-legal paths:
   - **(a) Restructure & live shim:** restructure any equivalent/temporal loops so the new target module achieves **100% kill under G6** (`requireAllKilled: true`) with zero unresolved survivors, while keeping a **live thin re-export shim** at the old path (and at assumption-only `src/canonicalJson.ts` and `src/receipt.ts`, each kept imported by a thin consumer/test so `knip` stays green until Step 4) so `.superman/ci/mutation-dispositions.json` never sees a missing file or assumption path.
   - **(b) Pin in place:** if any primary file carries an unavoidable equivalent or temporal mutant that cannot be restructured away to 100% kill under Stryker, keep that file **pinned in place** (just like `src/gates/scope.ts`, `src/exec.ts`, and `src/templates/runtime.ts`) and map its pinned path to its logical layer in `SUP-013`.
3. **Pending C34 (`spec/comment-policy-burn-src-dispositions`, Gate 1, zero `src/` edits):** removes retired dispositions and assumption entries for all shimmed old paths (and refreshes any remaining dispositions on pinned paths) in `.superman/ci/mutation-dispositions.json` in one full-corpus G6 measurement. Comment-policy C34 has this PR follow comment-policy burn-down tickets 17, 18 and 20; whether it also waits for Ticket 71, or a later spec-kind PR with its own measurement removes the entries of the shimmed old paths, was put to André on 2026-12-16 and is not answered (`.scratch/comment-policy/decisions.md`, *Open*).
4. **Post-C34 follow-up `ticket/*` PR (before `spec/superman-v0-module-boundaries`):** deletes the obsolete thin re-export shims (`src/canonicalJson.ts`, `src/receipt.ts`, and any shimmed old paths whose dispositions C34 removed) and rewires the remaining shim imports to their canonical paths.

### 5.3 Release PR `spec/superman-v0-architecture-resume`

The tracker reads a blocker only as a ticket number of the same spec or as a `spec/<branch>` name (`src/tickets.ts`), so a v0 ticket cannot name a comment-policy ticket. For the hold of §5, André selected "One release PR (Recommended)" on 2026-12-16 (comment-policy C37): Tickets 69–72 each name `spec/superman-v0-architecture-resume` in their `Blocked by:` line. `spec/superman-v0-architecture-resume` is a spec-kind PR on this spec. It may merge only after comment-policy burn-down tickets 15 to 20 have all merged, that is once each of their `Status:` lines reads `resolved` on `main`. Its diff sets Ticket 69's `Status:` to `ready-for-agent`, because its merge satisfies Ticket 69's last blocker (`spec.md` §5.3, readiness is derived); it satisfies no other ticket's last blocker, because Tickets 70–72 also wait for Ticket 69 or a ticket after it. Review checks the merge condition; the tracker does not, because it sees only that the branch has merged. Measured on `main` `ca489720` and PR #125's head `b96a75e7`: Ticket 69 touches files of burn-down tickets 15, 16, 17, 19 and 20, so it thereby also waits for burn-down ticket 18, whose files (`src/git.ts`, `src/diff.ts`, `src/forge.ts`, `src/glob.ts`) only Ticket 71 touches. Tickets 15 to 20 together hold every `src/` file that `.superman/comment-baselines.json` lists with a count above 0 (117 files, 763 prose comments), and each requires its files to measure 0 prose comments, so every `src/` file that Tickets 69–72 touch arrives without prose comments.

## 6. `.superman/deno-bootstrap/` & Historical Probes Retirement Sequence

### 6.1 Exact Inventory to Retire

| Surface | Files | Lines | Prose Comments | Current Role Keeping It Alive |
|---|---|---|---|---|
| `.superman/deno-bootstrap/**` *(41 deleted + 4 relocated)* | 45 *(41 del + 4 reloc)* | 26,168 *(26,085 del + 83 reloc)* | 1,720 *(38 entries; 0 in the 4 relocated JSONs)* | (1) `coverage.ts` (1,260L) invoked by `.github/workflows/ci.yml:270` & `package.json:33`; (2) 4 `runtime-*.json` manifests (83L, relocated to `.superman/runtime/`); (3) 8 critical cases in `bootstrap.json` & `critical-campaign.json`; (4) `quality.ts` & `replay.ts` hashed into `qualityInputsHash`; (5) protected tests (`harness-catalogs.test.ts`, `launch.test.ts`, `release-assets.test.ts`, `transition.test.ts`) importing/resolving 6 `src/` files. |
| `.scratch/superman-v0/` historical probes (`critical-campaign.host.test.ts`, `deno-checker.manifest.ts`, `deno-*.probe.test.ts` [8], `deno-coverage-{independent,measurement}.ts`, `duplication.probe.test.ts`, `gate1-loop-check.mjs`, `archgate-linux-arm64-candidate.yml`) | 15 *(del)* | 9,019 *(del)* | 162 *(14 entries)* | Superseded Gate 1 measurement probes retained only as `coverage.json` exclusions and `SUP-001`/`002`/`003`/`006` scope patterns. |
| `.superman/ci/critical/fixture-context.ts` | 1 *(del)* | 7 *(del)* | 1 *(1 entry)* | Bootstrap critical-campaign fixture helper excluded at `.superman/ci/coverage.json:42` and tracked at `.superman/comment-baselines.json:38`; becomes unused under `knip.json:13` once `.superman/deno-bootstrap/` leaves. |
| **Total retired from legacy paths** | **61** *(**57 deleted** + 4 relocated)* | **35,194** *(**35,111 deleted** + 83 relocated)* | **1,883** *(53 entries deleted)* | Eliminates 100% of legacy Deno bootstrap, helper, and probe maintenance cost and unblocks Ticket 71's file relocations. |

### 6.2 Three-Step Retirement Sequence (Executed Before Ticket 71)

1. **Step A — Retirement Spec PR (`spec/superman-v0-deno-bootstrap-retire`, Gate 1):**
   Amends `.scratch/superman-v0/spec.md` and ADR 0016 transition notes to declare the live `src/` critical-case targets, the `.superman/runtime/*.json` manifest location, the `superman.bootstrap-quality/4` measurement-identity schema (which drops `.superman/deno-bootstrap/{quality,replay}.ts` and structurally omits throughput-only perf knobs `quality.mutation.concurrency` and `stryker.config.json` `timeoutFactor` on parsed canonical JSON, superseding Ticket 68's fixed-constant regex canonicalization of `4` and `2`), and the retirement of the `deno` coverage inventory once `.superman/deno-bootstrap/` leaves.
2. **Step B — Ticket 72 (`ticket/superman-v0-72`, `Kind: behavior`, blocked by `70`, `spec/superman-v0-deno-bootstrap-retire` and `spec/superman-v0-architecture-resume`):**
   Runs on the post-Ticket-70 tree (before Ticket 71 moves any bootstrap-referenced files):
   - Migrates `.superman/deno-bootstrap/coverage.ts` into `src/gates/coverage/collector.ts`, wired in `src/cli.ts` via the new CLI subcommand `gate coverage` (`src/main.ts gate coverage --mode full|incremental|nightly`, leaving `USAGE` at `src/cli.ts:27-28` untouched like `hook pre-commit` so Ticket 71's byte-identical `USAGE` invariant holds), preserving independent per-inventory 90% floors / 100% targets and schema-valid coverage receipts (keeping the `coverage-deno-*` receipt directory prefix or updating `src/gates/stageQuality.ts:713` to accept both `coverage-deno-*` and `coverage-*` across Step C). To survive both pre-Step-C and post-Step-C states plus product runtime constraints, `src/gates/coverage/collector.ts` MUST: (a) treat `policy.deno` as optional (skipping `.superman/deno-bootstrap/coverage.ts:663-679` `denoScope` validation, `collectorFile !== denoScope.collector`, and Deno coverage collection when `policy.deno === undefined`, matching `src/gates/coverage.ts:166` and `src/gates/inventories.ts:575`); (b) accept both the pre-Step-C and post-Step-C reviewed `policy.exclude` sets across the transition window (superseding the exact-equality 13-element `REVIEWED_EXCLUSIONS` list at `.superman/deno-bootstrap/coverage.ts:80-94` and `.superman/deno-bootstrap/coverage.ts:705-709` across the 7 deleted exclusions within `.superman/ci/coverage.json:37-44`, while still failing closed on any unreviewed exclusion); and (c) route all subprocesses and runtime/host introspection through `src/exec.ts` / `process.*` with zero `/\bDeno\b/u` tokens so `test/exec.test.ts:232-246` passes.
   - Updates `validateCoverage()` in `src/gates/inventories.ts:536-576` (`src/gates/inventories.ts:575`) to invoke `validateDenoCoverage` only when `doc.deno !== undefined` (while still rejecting explicit `null` or malformed objects so `test/gate.inventories.test.ts:998` stays green), matching `src/gates/coverage.ts:166`'s `Object.hasOwn(root, "deno")` guard so Step C can delete `deno` from `.superman/ci/coverage.json` without deadlocking G4/G2.
   - Updates the two runtime-manifest hardcoders — `src/gates/effectiveConfig.ts:113` (outside dispositioned lines) and `src/gates/stageQuality.ts:1366` — to resolve the 4 runtime manifests at `.superman/runtime/{config,capabilities,env,declaration}.json` (with fallback to `.superman/deno-bootstrap/runtime-*.json` until Step C deletes the old directory). Note that `src/release/manifest.ts:493-500` already reads `toolchain.runtimeManifests` dynamically from `.superman/release/manifest.json` and requires no Ticket 72 change.
   - Decouples all five live-repo tests under `test/` (which Step C cannot edit under G4 `src/gates/pathPolicy.ts:418-423`) from `.superman/deno-bootstrap/` paths, the `deno` coverage inventory, and v3-only baseline equality so Step C does not fail G2:
     - `test/effectiveConfig.test.ts:1505`: resolve `.superman/runtime/declaration.json` or `.superman/deno-bootstrap/runtime-declaration.json` dynamically based on whichever exists in `HEAD`.
     - `test/release.manifest.test.ts:40-56` (plus `:376`, `:382`, `:432`, `:435`, `:724`, `:727`): read `toolchain.runtimeManifests` from `.superman/release/manifest.json` instead of hardcoding `.superman/deno-bootstrap/runtime-*.json` in `clonePolicyFixture()` and its assertions.
     - `test/gate.coverage.test.ts:568-581` (`:569`, `:576`, `:578`): always assert `["node", "product"]` on live `.superman/ci/coverage.json` and assert `deno` (`[".superman/deno-bootstrap/**/*.ts"]`) conditionally when `Object.hasOwn(repoJson, "deno")`, while keeping a synthetic fixture test covering the `deno` inventory.
     - `test/changeAware.gateScopes.test.ts:311-333` (`:312`, `:318`, `:329-332`): derive the expected `--config` flag from each declared `entry.case` (or accept both `vitest.config.ts` and `.superman/deno-bootstrap/critical/vitest.config.mjs`) instead of filtering strictly on `.superman/deno-bootstrap/critical/vitest.config.mjs`.
     - `test/gate.ciParity.test.ts:2075-2313` (`:2142-2171`, `:2167`, `:2204-2255`, `:2283-2309`): update `runLiveRepoG6()` so B1 remains green across a `spec/*` baseline-refresh PR (evaluating `HEAD` self-consistency against `baseSha: repoSha` when `HEAD`'s `superman.ratchet.json` intentionally differs from `liveBaseSha`, while keeping `BASE_SHA` / `merge-base` revision-plumbing tests independent of baseline equality).
   - Ports all **8 critical mutation cases** under `test/critical/` anchored on **post-Ticket-70 stable `src/` paths** so Step C's `bootstrap.json` and `critical-campaign.json` anchors remain valid across Ticket 71's domain moves:
     1. `policy-selection-and-result-completeness` -> `src/gates/gateRunner.ts`
     2. `hbm-artifact-identity-and-receipt-safety` -> `src/gates/gateRunner.ts` (H/B/M merge-parent refusal at `src/gates/gateRunner.ts:243` and `UNSAFE_RECEIPT_ERROR` receipt-path safety at `src/gates/gateRunner.ts:101-163`)
     3. `policy-preflight-and-tool-routing` -> `src/gates/stageQuality.ts` (`verifyToolAssetsAdmission` at `src/gates/stageQuality.ts:447-453`, `preflightSnapshotPolicy` at `src/gates/stageQuality.ts:1694`) & `src/gates/direct/*` (`ARCHGATE_BIN`/`TRIVY_BIN` tool routing)
     4. `coverage-inventory-and-floor-safety` -> `src/gates/coverage/collector.ts`
     5. `duplication-and-mutation-evidence` -> `src/gates/duplication/jscpd.ts` & `src/gates/mutation/stage.ts`
     6. `protected-path-and-traceability-policy` -> `src/gates/gateRunner.ts` *(exercising G4/G8 protected-path & traceability refusal; Ticket 71 updates any direct test imports when `pathPolicy.ts`/`traceability.ts` move to `src/policy/`)*
     7. `approval-and-credential-boundaries` -> `src/exec.ts` & `src/gates/stageQuality.ts`
     8. `path-and-process-safety` -> `src/exec.ts`
   - Implements `superman.bootstrap-quality/4` in `src/gates/mutation/qualityInputsHash.ts`: stops requiring `.superman/deno-bootstrap/{quality,replay}.ts` when retired, omits throughput-only perf knobs (`quality.mutation.concurrency`, `timeoutFactor`) cleanly on parsed canonical JSON (superseding Ticket 68's fixed-constant regex canonicalization of `4` and `2`), and retains backwards-compatible `superman.bootstrap-quality/3` validation while `superman.ratchet.json` still carries a v3 hash on `main`.
   - Verifies stage gate-list validation in `src/gates/qualityPolicy.ts`, `src/gates/inventories.ts`, `src/gates/stageQuality.ts`, and `src/mergeReady/qualityAccounting.ts` cleanly accepts `G12` and `G13`.
3. **Step C — Single Protected-Path Follow-Up PR (`spec/superman-v0-deno-bootstrap-retire-activate`, Gate 1):**
   Executes all protected deletions, re-wiring, and the **one** `superman.bootstrap-quality/4` full-corpus baseline refresh atomically — unblocking Ticket 71:
   - Deletes the 41 superseded files under `.superman/deno-bootstrap/` (26,085L — including the 4 protected tests that blocked moving `config.ts`, `harness.ts`, `runtime.ts`, `toolAssets.ts`, `inventories.ts`, and relocating `release-tree.ts`), the 15 historical `.scratch/superman-v0/` probe files (9,019L), and `.superman/ci/critical/fixture-context.ts` (7L, removing its entries from `.superman/ci/coverage.json:42` and `.superman/comment-baselines.json:38` so `knip.json:13` stays green) — **57 files / 35,111L net deleted**.
   - Updates the remaining 4 protected `.superman/ci/*.ts` files atomically:
     - `.superman/ci/raw-fixture.ts` and `.superman/ci/raw-fixture.test.ts`: retire/rewrite their `../deno-bootstrap/raw-gates.ts` and `../deno-bootstrap/replay.ts` hooks while keeping helpers such as `fixtureEnvironment` imported by `.superman/ci/archgate-policy.test.ts:8` intact.
     - `.superman/ci/archgate-policy.test.ts` and `.superman/ci/rule-coverage.test.ts`: update their `SUP-{001,002,003,006}` assertions covering `.superman/deno-bootstrap/**` and `.scratch/superman-v0/deno-*.ts` atomically with narrowing `SUP-{001,002,003,006}`.
   - Relocates the 4 runtime manifests (`runtime-{config,capabilities,env,declaration}.json`, 83L) to `.superman/runtime/{config,capabilities,env,declaration}.json`, rewrites `.superman/runtime/declaration.json`'s internal paths (`surface`, `root`, and `manifests.{config,capabilities,env}`, which `appendRuntimeJsonRefs()` in `src/gates/effectiveConfig.ts:572-579` resolves from repository root), recomputes its SHA-256 digest in `.superman/ci/tool-assets.json`, and updates `.superman/release/manifest.json` at `.superman/release/manifest.json:42-45` (`toolchain.runtimeManifests`), `.superman/release/manifest.json:242` (`sourceLaunch.startupNeutralization.runtimeEnvManifestRef`), and `.superman/release/manifest.json:204` (`forbiddenExclusions`).
   - Switches `.github/workflows/ci.yml:270` and `package.json:33` from `.superman/deno-bootstrap/coverage.ts` to `src/main.ts gate coverage` (`--mode "$COVERAGE_MODE"` in CI, dispatching to `src/gates/coverage/collector.ts`).
   - Updates `.superman/ci/bootstrap.json` (`quality.mutation.critical` pointing to the stable `src/` modules and `test/critical/*.critical.test.ts`; stage gate lists adding `G13` only once pending `spec/comment-policy-g13-arm` [C32] has landed — or arming `gates.comments` in `superman.config.json:191-224` atomically in Step C, since listing `G13` without `gates.comments.enabled: true` fails closed in `src/gates/commentGate.ts:482-489` — and `G12` once ticket 28 lands), `.superman/ci/critical-campaign.json`, `.superman/ci/coverage.json` (removing retired `deno` inventory, probe exclusions, and `.superman/ci/critical/fixture-context.ts`), and `knip.json:4-10,13` (removing `.superman/deno-bootstrap/**` entry and project entries).
   - Simplifies `.archgate/adrs/SUP-{001,002,003,006}-*` (dropping `.superman/deno-bootstrap/**` and `.scratch/superman-v0/deno-*.ts` scopes while keeping `src/**` and `src/exec.ts`).
   - Removes all **53** deleted-file entries from `.superman/comment-baselines.json` (**1,883** prose comments retired in one PR).
   - Adds `stryker-setup-*.js` to `.gitignore` — batched deliberately into this single baseline-refresh PR so `.gitignore`'s presence in `ignoreInputs` causes **zero** extra full-corpus G6 measurements.
   - Records the single `superman.bootstrap-quality/4` full-corpus baseline in `superman.ratchet.json`.
   - Leaves `.superman/ci/mutation-dispositions.json` untouched, preserving `allowReopenedDispositions` (`src/gates/gateRunner.ts:600`) across the baseline refresh and deferring assumption-digest refreshes to pending C34 (`spec/comment-policy-burn-src-dispositions`).

## 7. Testing Decisions & Seams

Every ticket follows `WORKFLOW.md`'s TDD flow and the two-tier test naming convention (`<area>.<topic>.test.ts` in-process; `<area>.<topic>.process.test.ts` spawning the real CLI/tool), executed in strict order **`spec/superman-v0-architecture-resume` -> 69 -> 70 -> 72 -> Step C -> 71**, each ticket after the comment-policy burn-down tickets for the files it touches have merged, held by the release PR of §5.3 (§5; comment-policy C36 and C37). Tickets 69, 70, and 71 are `Kind: refactor`; a refactor ticket needs no new assertion (`spec.md` §5.4), and these three add none: they keep the existing suite green at every commit under G9 refactor replay and preserve existing assertions. Structural import-graph/layer-graph enforcement and its red-before/green-after fixtures land separately in the spec-kind PR `spec/superman-v0-module-boundaries` (`SUP-013-module-boundaries`); Ticket 72 (`Kind: behavior`) adds its behavior tests and red–green replay as required.

| Ticket | Kind | Public Verification Seams | Gate Proof Obligations |
|---|---|---|---|
| **69** | `refactor` | Existing suites only (no new assertions): `test/affected.*`, `test/gate.comments.*`, `test/release.*`, `test/codegraph.*`, `test/harness.test.ts`, `test/effectiveConfig.test.ts`, `test/protectedFields.test.ts`; `src/core/syntax/{tsLexer,jsonc,toml,yamlScanner}.ts`; `src/policy/defaults.ts`. | G9 refactor replay green at every commit (no dropped behaviors or existing assertions); existing G6 Stryker 100% kill on changed hunks & new `src/core/` / `src/policy/` modules; `tsrs --noEmit`, `archgate check --strict`, `knip`, G13/SUP-011 0 prose comments in every new file; `src/release-tree.ts` and all 8 primary disposition-bound files untouched; live thin re-export shim at `src/canonicalJson.ts`; the intended zero-edge import result (`release -> skills-policy`, `gates -> templates`, `affected/tsResolve -> gates`, `canonicalJson -> receipt`, `templates/lock -> codegraph`, `release/import-audit -> gates`) is checked by the later `SUP-013` spec-kind rule fixtures, not by a new assertion in this ticket. |
| **70** | `refactor` | Existing suites only (no new assertions): `test/gate.directGates.test.ts`, `test/gate.stageQuality.test.ts`, `test/gate.mutation.test.ts`, `test/gate.stageMutation.test.ts`, `test/gate.ciParity.test.ts`, and `test/affected.gateAndMutation.test.ts`; `src/gates/direct/*`, `src/policy/mutationBudgets.ts`, `src/gates/mutation/{engine,engines/stryker,changeSelection,stage}.ts`, `src/gates/stageQuality.ts`. | G9 refactor replay green at every commit; ADR 0020 `MutationEngine` contract exercised by the existing Stryker parity suite without altering receipt schema; consolidated single-source constants in `L2 src/policy/mutationBudgets.ts` verified by existing `test/gate.mutation.test.ts:492-506` `LANE_LIMITS` parity and the existing lane/mode suites (zero `L2 -> L4` import from `broadAudit.ts`), adding no assertions; existing G6 100% kill on changed hunks & new files; 0 prose comments in new/split files. |
| **72** | `behavior` | `src/gates/coverage/collector.ts` & `src/main.ts gate coverage` real-process coverage receipt seam (optional `policy.deno`, dual pre-/post-Step-C reviewed `policy.exclude` sets, zero `/\bDeno\b/u` tokens per `test/exec.test.ts:232-246`, `USAGE` untouched); `src/gates/inventories.ts:536-576` optional-`deno` coverage validation seam; `.superman/runtime/*.json` loader seam (`src/gates/effectiveConfig.ts:113`, `src/gates/stageQuality.ts:1366`) plus all five decoupled live-repo tests (`test/effectiveConfig.test.ts:1505`, `test/release.manifest.test.ts:40-56`, `test/gate.coverage.test.ts:568-581`, `test/changeAware.gateScopes.test.ts:311-333`, `test/gate.ciParity.test.ts:2075-2313`); all 8 `test/critical/*.critical.test.ts` cases against post-Ticket-70 stable `src/` modules (proved red when each targeted guard is faulted, green on live `src/`); `superman.bootstrap-quality/4` `qualityInputsHash` parity & perf-knob omission seam (`test/gate.ciParity.test.ts`). | G9 behavior red–green replay passes (new behavior tests fail on base and pass on candidate); G6 critical cases execute fresh and kill every seeded fault; G2 90%+ coverage floor (100% target) across all inventories; prepares clean zero-drift cutover for Step C (`spec/superman-v0-deno-bootstrap-retire-activate`). |
| **71** | `refactor` | Existing suites only (no new assertions): `src/core/receiptTypes.ts` (incl. `ChangedFile`, `GitChangeStatus`) & `src/core/glob.ts` (`escapeRegex`); `src/platform/{identity,git}.ts`; `src/policy/*` (incl. `receipt.ts`, unified `bootstrap.ts` replacing 11 readers, `executionProfiles.ts`); `src/gates/comments/external/*` (relocated behavior-preservingly with `src/gates/csharp-comment-source/{CommentSource.csproj,Program.cs}` retained in place for `test/commentSources.csharp.process.test.ts:95-99` and `test/commentSource*.test.ts` / `test/gate.comments.sources.test.ts` parity); `src/affected/providers/*`; `src/admission/*`; `src/skills/*`; `src/workflow/*`; `src/cli/{index,router,usage}.ts` pure TypeScript router (zero `"node:util"` per `src/release/import-audit.ts:13`), `run()` & byte-identical `USAGE` parity (`test/cli.test.ts`) + `hook pre-commit` dispatch parity; `src/release-tree.ts` fixture archive helper relocated to `test/support/releaseTree.ts` with its existing assertions preserved (not migrated onto `src/release/{assemble,tar}.ts`); updated `test/critical/` imports. | Runs after Step C deletes `.superman/deno-bootstrap/` and updates `knip.json`. G9 refactor replay green at every commit; `src/release-tree.ts` relocated out of `src/` to `test/support/releaseTree.ts` with all **6** fixture-archive tests preserved; zero `["git", ...]` calls outside `src/platform/git.ts` (or pinned `src/git.ts`); zero `L1 -> L2+`, zero `L0 -> L1`, zero `admission -> logical L4 gates`, zero `release -> logical L4 gates`, zero `gates -> templates` imports (structural enforcement in the later `SUP-013-module-boundaries` spec-kind PR); external comment sources grouped under `src/gates/comments/external/*` without altering `resolveLanguageSource` (`src/gates/commentGate.ts:283-335`), `src/config.ts:113-122`, or `schema/config.v1.json:368-451` (`Kind: refactor` contract per `docs/adr/0004-no-waivers.md:7`, `WORKFLOW.md:43`, `WORKFLOW.md:301`, `WORKFLOW.md:303`, `GLOSSARY.md:39-41`); `USAGE` byte-identical to `src/cli.ts:27-28`; `test/release.compile.test.ts:635` & `test/release.compile.test.ts:1127` green with zero `"node:util"` import; disposition-bound files handled strictly via §5.2 legal restructure+shim or pin-in-place rules; 0 prose comments in new/moved files. |

## 8. ADR Alignment

- **ADR 0003 (Zero runtime dependencies):** Every module in `src/core/` (including `tsLexer`, `jsonc`, `toml`, `yamlScanner`, `receiptTypes`) and `src/cli/` (pure TypeScript declarative command router, zero `"node:util"`) uses only TypeScript and the 6 `node:` built-ins allowlisted by `src/release/import-audit.ts:13` (`src/release/import-audit.ts:151-155`, keeping `test/release.compile.test.ts:635` and `test/release.compile.test.ts:1127` green without widening `ALLOWED_NODE_BUILTINS`).
- **ADR 0004 (No waivers):** No gate is weakened, deferred without declaration, or bypassed; disposition coordination preserves every G4/G6 and `validatePolicyInventories` invariant.
- **ADR 0010 (Change-aware CI):** Moving `mutationConsumer.ts` -> `src/gates/mutation/changeSelection.ts` and grouping `src/affected/providers/*` preserves the shared change model contract while removing `affected -> gates`.
- **ADR 0016 (Deno operational runtime):** `src/exec.ts`, `src/templates/runtime.ts`, and `src/main.ts` remain pinned at their governed paths; Ticket 72 + Step C complete the move off `.superman/deno-bootstrap/` onto live `src/`.
- **ADR 0017 (Quality-first contract):** Consolidating deadline constants without altering live runtime values in `L2 src/policy/mutationBudgets.ts` and upgrading to `superman.bootstrap-quality/4` keeps local and CI evidence identical and avoids unnecessary baseline refreshes.
- **ADR 0020 (Per-language mutation engines):** Ticket 70 establishes the clean `MutationEngine` port (`src/gates/mutation/engine.ts` + `engines/stryker.ts`) that tickets 35, 36 (`muex`), and 37 (`cargo-mutants`) plug into without touching 2,558-line orchestration code.
- **ADR 0021 (No prose comments):** All new and relocated modules land with zero prose comments, and retiring `.superman/deno-bootstrap/` + `.superman/ci/critical/fixture-context.ts` + 15 historical probes deletes 1,883 frozen prose comments in one follow-up PR.

## 9. Spec §9.3 Condition 6 — Choices for Review

Per `WORKFLOW.md:50` (*The three flows* — André's three decisions) and `spec.md` §9.3 condition 6, the following elements of this spec-kind PR are **agent-authored proposals** produced without a prior verbatim grilling / `to-spec` / `to-tickets` dialog, and require André's (`br4vesirrobin`) explicit confirmation on this PR before merge:

1. **Target 9-component / 7-layer architecture and future `SUP-013` rules (§2–§3):** Moving `src/receipt.ts` into `L2 policy`, extracting `L0 src/core/receiptTypes.ts`, moving `AgentIdentity`/`AppIdentity` to `L1 src/platform/identity.ts`, placing unified mutation deadlines in `L2 src/policy/mutationBudgets.ts`, and pinning `src/exec.ts`, `src/templates/runtime.ts`, `src/main.ts`, and `src/gates/scope.ts`.
2. **Execution ordering (`69 -> 70 -> 72 -> Step C -> 71`), bootstrap retirement design, and disposition handoff (§4–§6):** Retiring `.superman/deno-bootstrap/` (Ticket 72 + Step C) before Ticket 71's file relocations and relocation of the `src/release-tree.ts` fixture helper to `test/support/releaseTree.ts`, Ticket 72's proposed 8 critical-case `src/` anchors and `superman.bootstrap-quality/4` canonical JSON projection (omitting throughput-only perf knobs), plus the §5.2 restructure+shim / pin-in-place handoff with pending C34 (`spec/comment-policy-burn-src-dispositions`).
3. **Testing seams, ticket breakdown, and deferred `Kind: behavior` follow-ups (§7 and Tickets 69–72):** The four-ticket split (`69`, `70`, `72`, `71`), each ticket's `Kind` (`refactor` for `69`/`70`/`71`, `behavior` for `72`), their declared public verification seams, and keeping Ticket 71 strictly behavior-preserving by deferring G13 external comment-source config/registry wiring and `USAGE` help-text updates (listing `hook pre-commit`, `gate coverage`, and `init` flags) to separate `Kind: behavior` follow-ups.
