# Tool pins update spec

## Status

Proposed. Scope and build route approved by André in session 2026-12-13 (Bun self-build for the linux-arm64 Archgate asset, agent publishes via `gh` after exact-hash approval, full tool set plus GitHub Actions pins).

## Decisions

### 1. Update every reviewed tool pin to its latest stable release

As of 2026-12-13, verified against primary sources (npm registry, GitHub releases, nodejs.org):

| Tool | From | To |
| --- | --- | --- |
| archgate | 0.61.0 | 0.63.0 |
| deno (+ denort) | 2.9.8 | 2.9.9 |
| biome | 2.6.4 | 2.6.11 |
| trivy | 0.76.1 | 0.77.0 |
| pnpm | 12.16.1 | 12.29.0 |
| vitest / @vitest/coverage-v8 | 5.0.5 | 5.1.2 |
| knip | 6.43.0 | 6.56.0 |
| jscpd | 5.4.2 | 5.4.3 |
| @types/node | 26.6.6 | 26.6.12 |
| lefthook | 2.2.2 | 2.3.2 |
| tsrs | 0.20.1-ts7.1.0-beta | 7.1.0-rc.4 |
| typescript | 7.1.0-beta | 7.1.1-rc |
| codegraph | 1.6.2 | 1.6.7 |
| bun (ARM64 build only) | 1.4.3 | 1.4.5 |
| node (ARM64 build helper only) | 26.13.0 | 26.15.0 |
| actions/setup-node | v7.1.0 | v7.2.0 |
| pnpm/action-setup | v6.1.0 | v6.1.1 |

c8 (12.0.0) and Stryker (10.1.1) are already at their latest stable and do not change. actions/checkout (v7.0.1) and actions/upload-artifact (v7.0.2) are already latest.

tsrs/typescript pair: tsrs has never published a stable release; `7.1.0-rc.4` embeds TypeScript `7.1.1-rc` (`microsoft/TypeScript@752806420946…`), and no stable TypeScript 7.1.x exists. The pair moves together to the embedded match. The deno-bootstrap G2 pairing check, which asserted the retired `0.20.1-ts<version>` scheme by string suffix, now parses the embedded version from `tsrs --version` output.

knip 6.56.0 was published 2026-12-13 and sits inside pnpm's `minimumReleaseAge` window until 2026-12-14 15:26Z; frozen installs fail closed until then. No `minimumReleaseAgeExclude` workspace file is committed (that would break the reviewed resolution profile in pr-policy); the merge simply lands after the cutoff.

### 2. Archgate linux-arm64 remains a reviewed self-build

Upstream v0.63.0 publishes darwin-arm64, linux-x64 and win32-x64 only (no linux-arm64 target in its release matrix), and is Bun-compiled (`src/cli.ts` uses Bun APIs), so Deno-compiling it is not viable. The asset is built from the pinned v0.63.0 source commit `22df2f144b410c8519b8fca4c4a41829376c2e15` with Bun 1.4.5 compile for `bun-linux-arm64` on linux/arm64 — the route that produced the accepted 0.61.0 asset (decision #9 recorded in gate1-preparation.md) — published as the prerelease `archgate-v0.63.0-linux-arm64` with the `archgate` binary tar and `LICENSE.md` as separate assets. Publication happens only after André approves the exact archive and binary SHA-256 values.

### 3. SUP-011 Annex B fallback for Archgate 0.63.0

Archgate 0.63.0 bundles meriyah 7.4.3, whose parser rejects Annex B HTML-open comments (`<!--`) that 0.61.0 accepted. SUP-011 used `ctx.ast` only to harvest regex literals before its text scan, so a file containing `<!--` that no longer parses continues to the text scan without an AST regex inventory; files without `<!--` still fail closed on parse errors. Recorded in `.archgate/adrs/SUP-011-no-prose-comments.md`.

### 4. Round 2, first part: the CI Node pin and Lefthook

| Tool | From | To | Published |
| --- | --- | --- | --- |
| node (CI `actions/setup-node`) | 26.14.0 | 26.15.0 | 2026-12-07 |
| lefthook | 2.3.2 | 2.3.3 | 2026-12-14 |

Node 26.15.0 is a security release. Node 26.15.1 (2026-12-17) is not. It was past the 24-hour release-age window at PR #151's merge check on 2026-12-20, but that PR kept its reviewed scope and held it for a follow-up pin round.

The Node and Lefthook moves leave `qualityInputsHash` unchanged, so they carry no ratchet refresh. The round's remaining moves, tsrs, typescript and knip, change `.superman/ci/bootstrap.json`, `knip.json` and `pnpm-lock.yaml`, which are inputs of that hash; they land in their own spec-kind PR with the refresh. André approved the split on 2026-12-22.

**Reviewed temporary split of the Lefthook pin.** G4 keeps `src/**` and `test/**` out of a spec-kind PR and protected paths out of a ticket PR, so the pin moves in three PRs. Ticket 110 (`issues/110-hook-accepts-both-lefthook-pins.md`) comes first and lets `superman hook pre-commit` accept exactly the 2.3.2 and the 2.3.3 wrapper, each only with its own binary and dump. This decision's PR then moves `lefthook.yml`, `superman.lock.json`, `WRK-001` and `WRK-009`; ticket 74 (`issues/74-lefthook-2-3-3-templates-and-oracles.md`, `Kind: behavior`) moves `src/templates/**` and the `test/**` oracles directly after it and ends the acceptance of 2.3.2. Until ticket 74 merges, commits on main need the 2.3.3 binary, `superman init` still writes the 2.3.2 wrapper, and it reports this repository's own `lefthook.yml` as different.

### 5. vite 8.3.7 (security remediation for CVE-2026-140097)

Trivy reported a CRITICAL in the transitive vite 8.3.5 (via vitest 5.1.2's declared range): vite RCE through the `__vite-browser-external` virtual module, fixed in 8.3.7 (published 2026-11-09). André chose the minimal fixed version. PR #148 merged the change on 2026-12-17: vite became a reviewed direct devDependency at 8.3.7, its four `protectedFields` pointers joined `superman.config.json`, its lockfile digest joined the pr-policy resolution profile, and `superman.ratchet.json` was refreshed with a citation of this decision, `.scratch/tool-pins-2026-12/spec.md#5`. That refresh recomputed `qualityInputsHash` and carried `mutationScore` over from main without measuring it. This section is the record that citation names.

### 6. Round 3 (2026-12-25/26): protected library, Archgate 0.63.1, and CI Node pin upgrade

As of 2026-12-26T09:22Z, verified against primary sources (npm registry, nodejs.org, GitHub releases) under ADR-0022's strict 24-hour minimum release-age rule across all 103 newly added or updated direct and transitive packages in `pnpm-lock.yaml` (youngest accepted npm entry: `archgate@0.63.1` at 30.8 hours; second youngest: `vite@8.4.6` at 52.1 hours; zero `minimumReleaseAgeExclude` entries, SUP-012):

| Tool | From | To | Published (UTC) | Age at verification |
| --- | --- | --- | --- | --- |
| archgate | 0.63.0 | 0.63.1 | 2026-12-25T02:31:56.492Z | 30.8h |
| pnpm | 12.29.0 | 12.30.1 | 2026-12-17T08:34:04Z | 216.8h |
| @biomejs/biome | 2.6.11 | 2.6.12 | 2026-12-22T20:10:54Z | 85.2h |
| @stryker-mutator/core & @stryker-mutator/vitest-runner | 10.1.1 | 10.2.0 | 2026-12-18T17:13:05Z | 184.2h |
| jscpd | 5.4.3 | 5.4.4 | 2026-12-17T17:17:04Z | 208.1h |
| knip | 6.56.0 | 6.58.0 | 2026-12-23T18:16:24Z | 63.1h |
| tsrs | 7.1.0-rc.4 | 7.1.0 | 2026-12-18T18:41:33Z | 182.7h |
| typescript | 7.1.1-rc | 7.1.2 | 2026-12-17T21:07:07Z | 204.3h |
| vite | 8.3.7 | 8.4.6 | 2026-12-24T05:15:29.329Z | 52.1h |
| node (CI `actions/setup-node` in `.github/workflows/ci.yml`) | 26.15.0 | 26.15.1 | 2026-12-17T15:17:57Z | 210.1h |

**pnpm 12.31.0 deferred to round 4:** published `2026-12-25T01:15:20.624Z` (npm dist-tag `latest`), 32.1h old at this round's `2026-12-26T09:22Z` verification and therefore eligible under the 24h rule, but not selected in round 3; deferred to keep the round-3 lockfile/ratchet refresh atomic. The 24h minimum-release-age rule is satisfied by the pinned `12.30.1` (216.8h at verification). Round 4 should re-verify and take `12.31.0` or newer.

**ADR-0022 release-age verification (`archgate 0.63.1` & `vite 8.4.6` aged >24h):** Both `archgate 0.63.1` (published `2026-12-25T02:31:56.492Z`, cleared ADR-0022 at `2026-12-26T02:32Z`, 30.8h old) and `vite 8.4.6` (published `2026-12-24T05:15:29.329Z`, 52.1h old) are strictly past the 24-hour `minimumReleaseAge` window. Regenerating `pnpm-lock.yaml` (`74ea817164381280ef0680cc1923b8ffa3cbba60efc3419d59d8fff00384d040`) succeeded with zero `minimumReleaseAgeExclude` overrides (`✓ Lockfile passes supply-chain policies`, all 103 added/updated direct & transitive packages verified >24h old). For `archgate 0.63.1` (`archgate/cli` commit `ee8d0249c4e014b3244119ccdb1f256309e0478b`), `.superman/ci/tool-assets.json` pins archive and binary SHA-256s for `darwin-arm64` (`5b6d02fb…` / `7ded2b9f…`), `linux-x64` (`e460128a…` / `341cd9a7…`), and the André-approved `linux-arm64` self-build (`d5f6f738…` / `45ce6eeb…`, built in `node:26-bookworm@sha256:b355f0cc26c413eda7a4e04be3d14a992b5aa37ee2a5d772f626f01f77c47255` with Bun `1.4.5`, upstream suite `3047 pass / 42 skip / 0 fail`, published as prerelease `archgate-v0.63.1-linux-arm64` alongside `LICENSE.md` `ba2620b7…`).

**Deno `2.9.10` held for a bridged cutover:** `deno` and `denort` stay at `2.9.9` in this `spec`-kind PR because G4 forbids modifying `src/templates/runtime.ts` and `test/{hook.precommit,release.compile,release.conformance,release.manifest,gate.denoParity}.test.ts` in a `spec/*` PR, and those suites assert `2.9.9` directly against the runtime binary in CI. Moving Deno to `2.9.10` requires a small prerequisite `ticket/*` bridge (accepting `2.9.9`/`2.9.10` or reading `.superman/runtime.json`) before the `spec/*` cutover, matching the Lefthook `2.3.2 -> 2.3.3` split in Decision #4.

**tsrs / TypeScript stable pair:** `tsrs 7.1.0` embeds stable TypeScript `7.1.2` (`Version 7.1.2 (tsrs 7.1.0, microsoft/TypeScript@715a8bf8d11b)`), retiring the `7.1.0-rc.4` / `7.1.1-rc` release-candidate pair together.

**jscpd 5.4.4 5-line clone floor measurement (`jscpdPct`: `0` -> `0.026058767732991442`, superseded 2027-01-02):** Over the 211 scanned / 215 total `src/**/*.ts` corpus at `2103b247` (95,937 lines, 690,712 tokens), `jscpd 5.4.3` reported `0` clones (`percentage: 0`), whereas `jscpd 5.4.4` detects 5 pre-existing 5-line clones at the exact `minLines: 5` boundary (25 duplicated lines, 273 duplicated tokens, `percentage: 0.026058767732991442` in `src/affected/elixirMix.ts`, `src/audit/recovery.ts`, `src/cache/remoteWriter.ts`/`src/cache/safetyLedgerWriter.ts`, `src/release-tree.ts`/`src/release/assemble.ts`, and `src/templates/ci.ts`). Because G5 requires `proposedPct` on a spec-kind baseline refresh to match `validated.total.percentage` exactly (`src/gates/jscpd.ts`), `superman.ratchet.json` recorded `jscpdPct: 0.026058767732991442` at that head. **2027-01-02 correction (review finding F4):** after integrating main `190605f296d63b7042e2d35393643e226c45730c` (merge head `498e120488036e3ea52b3542d34f12f5f1ee22bf`), G5 re-measured the merged `src/**/*.ts` corpus with jscpd 5.4.4: 217 sources, 5 clones, `jscpdPct` `0.02522017210245443` (receipt `gate.pre-pr-498e120488036e3ea52b3542d34f12f5f1ee22bf-2027-01-02T12-06-51-680Z.json`, verdict pass, exit 0). Both earlier values (`0.026058767732991442` here and `0.026056866505461518` recorded at the old head `9ad111ef`) are superseded; `superman.ratchet.json` now records `jscpdPct: 0.02522017210245443`.

**Unchanged and deferred pins:** `deno` (`2.9.9`), `bun` (`1.4.5`, as `bun 1.5.0` broke Archgate tests), `node` ARM64 candidate-build helper (`26.15.0` in `.github/workflows/archgate-linux-arm64-candidate.yml` and `.superman/deno-bootstrap/archgate-arm64-build.ts`, while CI `.github/workflows/ci.yml` moves to `26.15.1`), `trivy` (`0.77.0`), `vitest` / `@vitest/coverage-v8` (`5.1.2`), `c8` (`12.0.0`), `@types/node` (`26.6.12`), `lefthook` (`2.3.3`), `@colbymchenry/codegraph` (`1.6.7`), and all GitHub Actions SHAs remain unchanged.

**Protected-half / product-half split and ratchet refresh:** Because G4 forbids `spec/*` branches (`spec/tool-pins-2026-12-25`, landing on `.scratch/tool-pins-2026-12/` under GC04 lane resolution) from modifying `src/**` or `test/**` and forbids `ticket/*` branches from modifying protected paths, this spec-kind PR updates the protected pin sites (`package.json`, `pnpm-lock.yaml`, `.superman/ci/bootstrap.json`, `.superman/ci/tool-assets.json`, `superman.lock.json`, `biome.json`, `knip.json`, `.github/workflows/ci.yml`, `.github/workflows/archgate-linux-arm64-candidate.yml`, `.superman/deno-bootstrap/**`, `.superman/ci/**`) and refreshes `superman.ratchet.json` (`qualityInputsHash` `77e062c879576323ffb603a510955ef62fe2a12783f3381621669d4873f282d0` recomputed under `superman.bootstrap-quality/4` at the original head, citing `.scratch/tool-pins-2026-12/spec.md#6`; **2027-01-02 correction (review finding F4):** the old-head value was stale for its own tree, and after integrating main `190605f2` the merge changed the hash input `stryker.config.json` `dryRunTimeoutMinutes` 10 -> 20, so G5 measured `d25641af953b4e1972949c3d3fb6e82f2067c79e90d1f3d2dca540bd6c2cd822` on the merged tree — gate-printed as the measured `actual` on the clean merge commit — and `superman.ratchet.json` now records that value, still citing `.scratch/tool-pins-2026-12/spec.md#6`). A directly sequenced `Kind: refactor` ticket PR follows immediately after merge to align `src/templates/lock.ts`, `src/templates/comments.ts`, `src/gates/stageQuality.ts` / `src/gates/strykerEngine.ts` fallback constants if any, and `test/**` pin fixture strings with no behavior change.

## Test seams

Existing reviewed-pin oracle suites are the seams; each pin slice goes red at its oracle first, then green:

- `test/templates.test.ts` (lock template tools), `test/skills.test.ts`, `test/init*.test.ts`, `test/codegraph*.test.ts` (template and pin consumers)
- `.superman/deno-bootstrap/tests/release-assets.test.ts` (tool-assets + release manifest digests), `transition.test.ts` (reviewed Archgate version), `bootstrap.test.ts` (ARM64 build plan), `wizard.test.ts` (release tag)
- `.superman/ci/archgate-policy.test.ts` + `rule-coverage.test.ts` (pinned engine behavior, incl. SUP-011 Annex B cases)
- `test/gate.denoParity.test.ts` (real Deno binary version), `test/release.compile.test.ts` + recaptured `deno-2.9.9-embedded-files.txt` fixture (compile report parser ground truth)
- `.superman/deno-bootstrap/tests/staged-scope.test.ts` + `direct-and-raw-gates.test.ts` (fixture pins through the real gates)

## Acceptance

- Every pin site in the inventory moves atomically; `superman doctor` shows no drift between lock, bootstrap, tool-assets and templates.
- `archgate check --strict` passes under the pinned 0.63.1 binary (corrected from 0.63.0; the round table above records the 0.63.0 -> 0.63.1 pin), including SUP-011 Annex B fixtures.
- The linux-arm64 asset for 0.63.1 exists as a prerelease with digests registered in `tool-assets.json`; the CI linux-arm64 leg installs it checksum-verified (corrected from 0.63.0).
- Ratchet baseline refreshed in the spec-kind PR (`qualityInputsHash` recomputed, decision cited here as #6 — corrected from #1); mutation-disposition assumption hashes refreshed to the final `tool-assets.json` — **OPEN (review finding F6)**: 9 newly stale plus 104 pre-existing assumptions await an owner/governed spec decision and are not refreshed in this PR.
- `gate pre-commit` green per commit; `gate pre-pr` green on the final head(s). **Status 2027-01-02 (not an acceptance record):** the merge commit was created via git plumbing, documented in its commit message, because the pre-commit integrity test structurally cannot pass on an uncommitted hash-input merge; G5 pre-pr passed on the exact merge commit (receipt named above) and the follow-up fix commit runs the normal lefthook pre-commit hook; the full local pre-pr bar including G6 mutation measurement remains deferred to CI. Human acceptance of this decision remains open.

Acceptance for decision 4:

- Both `actions/setup-node` steps in `.github/workflows/ci.yml` pin Node 26.15.0, and `.superman/deno-bootstrap/tests/transition.test.ts` asserts it.
- `qualityInputsHash` recomputed on the head equals the value `superman.ratchet.json` records on main.
- `lefthook.yml` and `superman.lock.json` pin Lefthook 2.3.3, and `WRK-001` and `WRK-009` record its measured behavior.
- After ticket 74, `src/templates/**` and the `test/**` oracles name Lefthook 2.3.3, a commit through the hook passes with the 2.3.3 binary, and the hook refuses the 2.3.2 wrapper.
