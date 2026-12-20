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

tsrs/typescript pair: at round 1, tsrs had not yet published a stable release; `7.1.0-rc.4` embedded TypeScript `7.1.1-rc` (`microsoft/TypeScript@752806420946…`), and no stable TypeScript 7.1.x existed. Decision 4 below moves the pair to stable `tsrs 7.1.0` / `typescript 7.1.2`. The deno-bootstrap G2 pairing check, which asserted the retired `0.20.1-ts<version>` scheme by string suffix, now parses the embedded version from `tsrs --version` output.

knip 6.56.0 was published 2026-12-13 and sits inside pnpm's `minimumReleaseAge` window until 2026-12-14 15:26Z; frozen installs fail closed until then. No `minimumReleaseAgeExclude` workspace file is committed (that would break the reviewed resolution profile in pr-policy); the merge simply lands after the cutoff.

### 2. Archgate linux-arm64 remains a reviewed self-build

Upstream v0.63.0 publishes darwin-arm64, linux-x64 and win32-x64 only (no linux-arm64 target in its release matrix), and is Bun-compiled (`src/cli.ts` uses Bun APIs), so Deno-compiling it is not viable. The asset is built from the pinned v0.63.0 source commit `22df2f144b410c8519b8fca4c4a41829376c2e15` with Bun 1.4.5 compile for `bun-linux-arm64` on linux/arm64 — the route that produced the accepted 0.61.0 asset (decision #9 recorded in gate1-preparation.md) — published as the prerelease `archgate-v0.63.0-linux-arm64` with the `archgate` binary tar and `LICENSE.md` as separate assets. Publication happens only after André approves the exact archive and binary SHA-256 values.

### 3. SUP-011 Annex B fallback for Archgate 0.63.0

Archgate 0.63.0 bundles meriyah 7.4.3, whose parser rejects Annex B HTML-open comments (`<!--`) that 0.61.0 accepted. SUP-011 used `ctx.ast` only to harvest regex literals before its text scan, so a file containing `<!--` that no longer parses continues to the text scan without an AST regex inventory; files without `<!--` still fail closed on parse errors. Recorded in `.archgate/adrs/SUP-011-no-prose-comments.md`.

### 4. Round 2 (2026-12-16): lefthook, tsrs and the CI node pin; knip held by the release-age window

| Tool | From | To |
| --- | --- | --- |
| lefthook | 2.3.2 | 2.3.3 |
| tsrs | 7.1.0-rc.4 | 7.1.0 |
| typescript | 7.1.1-rc | 7.1.2 |
| node (CI setup-node) | 26.14.0 | 26.15.0 |
| knip | 6.56.0 | 6.56.2 |

tsrs 7.1.0 (published 2026-12-18T18:41Z, aged past the 24-hour window) embeds TypeScript 7.1.2 (`Version 7.1.2 (tsrs 7.1.0, microsoft/TypeScript@715a8bf8d11b)`), and typescript 7.1.2 (published 2026-12-17T21:07Z) is the matching stable pair; both replace the earlier rc.4/7.1.1-rc pair. knip 6.56.2 (published 2026-12-16T09:26Z) is eligible and moves; knip 6.57.0 (published 2026-12-19T13:21Z) remains inside its 24-hour release-age window until 2026-12-20T13:21Z, so it is held. As of the 2026-12-20 merge check, newer aged releases node 26.15.1, pnpm 12.30.1, jscpd 5.4.4 and Stryker 10.2.0 are also available; this PR's reviewed scope remains decisions 4-6 and those pin moves are held for a follow-up pin round (recorded here rather than silently omitted). The ratchet refresh for this decision recomputes `qualityInputsHash` and cites this decision (#4); `mutationScore` and `jscpdPct` stay carried from main on Pass 1 so the required `g6-slow` whole-scope lane measures the refreshed profile, and `mutationScore` is updated to that measured value before merge.

### 5. vite 8.3.7 (security remediation for CVE-2026-140097)

Trivy reported a CRITICAL in the transitive vite 8.3.5 (via vitest 5.1.2's declared range): vite RCE through the `__vite-browser-external` virtual module, fixed in 8.3.7 (published 2026-11-09). André chose the minimal fixed version. vite became a reviewed direct devDependency at 8.3.7; its four protectedFields pointers joined superman.config.json; its lockfile digest joined the pr-policy resolution profile; the baseline refresh rode the same PR (PR #148, already merged; its ratchet on main cites `.scratch/tool-pins-2026-12/spec.md#5`, the decision record this PR adds, while this PR's ratchet refresh recomputes the hash for rounds 2-3 and cites decision #4).

### 6. knip 6.56.2 after the release-age window

knip 6.56.2 (published 2026-12-16 09:26Z) aged past the 24-hour window; it joins this PR as the newest eligible release per `docs/adr/0022`. The pin moves are recorded in decision 4 and the ratchet refresh cites decision #4.

## Test seams

Existing reviewed-pin oracle suites are the seams; each pin slice goes red at its oracle first, then green:

- `test/templates.test.ts` (lock template tools), `test/skills.test.ts`, `test/init*.test.ts`, `test/codegraph*.test.ts` (template and pin consumers)
- `.superman/deno-bootstrap/tests/release-assets.test.ts` (tool-assets + release manifest digests), `transition.test.ts` (reviewed Archgate version), `bootstrap.test.ts` (ARM64 build plan), `wizard.test.ts` (release tag)
- `.superman/ci/archgate-policy.test.ts` + `rule-coverage.test.ts` (pinned engine behavior, incl. SUP-011 Annex B cases)
- `test/gate.denoParity.test.ts` (real Deno binary version), `test/release.compile.test.ts` + recaptured `deno-2.9.9-embedded-files.txt` fixture (compile report parser ground truth)
- `.superman/deno-bootstrap/tests/staged-scope.test.ts` + `direct-and-raw-gates.test.ts` (fixture pins through the real gates)

## Acceptance

**Reviewed temporary split.** This spec-kind PR lands the protected half: protected pins, `.superman/**` suites, workflows and the ratchet refresh. Ticket 74 (`issues/74-tool-pins-rounds-2-3-templates-and-oracles.md`, `Kind: refactor`) carries `src/templates/**` and the `test/**` oracles immediately after, the same sequencing precedent as #91 -> ticket 63 (PR #93). Until ticket 74 merges, `src/templates/**` and `test/**` intentionally still name the earlier pins.

Acceptance for this PR:

- Every protected pin site in the inventory moves atomically (`package.json`, `pnpm-lock.yaml`, `knip.json`, `lefthook.yml`, `superman.lock.json`, `.superman/ci/bootstrap.json`, `.superman/ci/raw-fixture.ts`, `.github/workflows/ci.yml`, `.superman/**` suites); `superman doctor` shows no drift between lock, bootstrap, tool-assets and the protected workflow and config pins. The template-versus-lock drift is resolved by ticket 74.
- `archgate check --strict` passes under the pinned 0.63.0 binary, including SUP-011 Annex B fixtures.
- The linux-arm64 asset for 0.63.0 exists as a prerelease with digests registered in `tool-assets.json`; the CI linux-arm64 leg installs it checksum-verified.
- Ratchet baseline refreshed in this spec-kind PR (`qualityInputsHash` recomputed, decision cited here as #4); `mutationScore` and `jscpdPct` are carried from main on Pass 1 so the required `g6-slow` whole-scope lane measures the refreshed profile, and `mutationScore` is updated to that measured value before merge (Round 1 refreshed `mutation-dispositions.json` assumption hashes to `tool-assets.json`; Rounds 2-3 do not modify `tool-assets.json`).
- `gate pre-commit` green per commit; `gate pre-pr` green on the final head(s).

Acceptance after ticket 74:

- `src/templates/**` and every `test/**` oracle move atomically to the reviewed pins; `superman doctor` shows no drift between lock, bootstrap, tool-assets, workflow pins and templates.
- The full suite is green with C35 red-then-green oracle evidence; ticket 74's commit passes `gate pre-commit` and its head passes `gate pre-pr`.
