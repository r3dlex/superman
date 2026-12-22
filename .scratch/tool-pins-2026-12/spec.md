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

## Test seams

Existing reviewed-pin oracle suites are the seams; each pin slice goes red at its oracle first, then green:

- `test/templates.test.ts` (lock template tools), `test/skills.test.ts`, `test/init*.test.ts`, `test/codegraph*.test.ts` (template and pin consumers)
- `.superman/deno-bootstrap/tests/release-assets.test.ts` (tool-assets + release manifest digests), `transition.test.ts` (reviewed Archgate version), `bootstrap.test.ts` (ARM64 build plan), `wizard.test.ts` (release tag)
- `.superman/ci/archgate-policy.test.ts` + `rule-coverage.test.ts` (pinned engine behavior, incl. SUP-011 Annex B cases)
- `test/gate.denoParity.test.ts` (real Deno binary version), `test/release.compile.test.ts` + recaptured `deno-2.9.9-embedded-files.txt` fixture (compile report parser ground truth)
- `.superman/deno-bootstrap/tests/staged-scope.test.ts` + `direct-and-raw-gates.test.ts` (fixture pins through the real gates)

## Acceptance

- Every pin site in the inventory moves atomically; `superman doctor` shows no drift between lock, bootstrap, tool-assets and templates.
- `archgate check --strict` passes under the pinned 0.63.0 binary, including SUP-011 Annex B fixtures.
- The linux-arm64 asset for 0.63.0 exists as a prerelease with digests registered in `tool-assets.json`; the CI linux-arm64 leg installs it checksum-verified.
- Ratchet baseline refreshed in the spec-kind PR (`qualityInputsHash` recomputed, decision cited here as #1); mutation-disposition assumption hashes refreshed to the final `tool-assets.json`.
- `gate pre-commit` green per commit; `gate pre-pr` green on the final head(s).

Acceptance for decision 4:

- Both `actions/setup-node` steps in `.github/workflows/ci.yml` pin Node 26.15.0, and `.superman/deno-bootstrap/tests/transition.test.ts` asserts it.
- `qualityInputsHash` recomputed on the head equals the value `superman.ratchet.json` records on main.
- `lefthook.yml` and `superman.lock.json` pin Lefthook 2.3.3, and `WRK-001` and `WRK-009` record its measured behavior.
- After ticket 74, `src/templates/**` and the `test/**` oracles name Lefthook 2.3.3, a commit through the hook passes with the 2.3.3 binary, and the hook refuses the 2.3.2 wrapper.
