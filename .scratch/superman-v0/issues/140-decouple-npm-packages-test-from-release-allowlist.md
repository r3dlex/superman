# 140: Decouple `release.npmPackages` launcher metadata tests from live `.superman/release/manifest.json` `"plugin.json"` allowlist

**What to build:** Decouple `test/release.npmPackages.test.ts` from whether the live repository `.superman/release/manifest.json` allowlists root `"plugin.json"` in `allowlist.sourceArchive` and `allowlist.platformArchive`. In `e63430b1:test/release.npmPackages.test.ts:72`, `writeReleasePluginManifests` currently writes custom sentinel metadata (`"Superman custom root plugin description."` and `["custom-root-keyword", "guardrails"]`) into every fixture's `sourceRoot/plugin.json`, while the live-policy test at `e63430b1:test/release.npmPackages.test.ts:320` (`getReleaseFixture()`) asserts at `e63430b1:test/release.npmPackages.test.ts:342` that `assembled.launcher.manifest` carries `DEFAULT_NPM_DESCRIPTION` and `DEFAULT_NPM_KEYWORDS`, relying on live `.superman/release/manifest.json` omitting `"plugin.json"` so `sourceArchive` hits the `!rootEntry` fallback in `e63430b1:src/release/npmPackages.ts:278`. Have `writeReleasePluginManifests` write the default launcher `description` and `keywords` unless custom root metadata is passed, add an explicit cloned-policy test stripping `"plugin.json"` from `sourceArchive` and `platformArchive` allowlists against custom `sourceRoot/plugin.json` metadata to exercise the `!rootEntry` fallback directly, and derive the explicit allowlisted root-`plugin.json` test (`e63430b1:test/release.npmPackages.test.ts:541`) from that stripped policy with custom `sourceRoot/plugin.json` metadata so both branches of `e63430b1:src/release/npmPackages.ts:278` remain 100% covered before and after `.superman/release/manifest.json` adopts `"plugin.json"`.

**Why this ticket exists:** Protected-path follow-up `spec/superman-v0-release-version-rule` adds canonical root `"plugin.json"` to `allowlist.sourceArchive.{exact,required}` and `allowlist.platformArchive.{exact,required}` in `.superman/release/manifest.json`. Under G4 path policy, a spec-kind PR on `spec/*` cannot edit `test/**`, and a ticket PR on `ticket/*` cannot edit `.superman/release/manifest.json`. Decoupling `test/release.npmPackages.test.ts` first in this `Kind: refactor` brought ticket keeps the suite green on `main` (`e63430b1`) and allows `spec/superman-v0-release-version-rule` to adopt `"plugin.json"` in `.superman/release/manifest.json` with zero `test/**` edits while preserving full branch and mutation coverage on `src/release/npmPackages.ts`.

**Scope boundary:** `test/release.npmPackages.test.ts` and this brought ticket file. All `src/**` files, Ticket 72 critical-campaign anchors, and all protected paths remain untouched.

**Blocked by:** 85

**Status:** resolved

**Kind:** refactor

**Protected-path follow-up:** spec/superman-v0-release-version-rule

- [ ] `test/release.npmPackages.test.ts` passes identically when live `.superman/release/manifest.json` omits `"plugin.json"` (`e63430b1`) and when `.superman/release/manifest.json` lists `"plugin.json"` in `allowlist.{sourceArchive,platformArchive}.{exact,required}`, with no weakened assertions at `e63430b1:test/release.npmPackages.test.ts:342`.
- [ ] Explicit cloned-policy tests in `test/release.npmPackages.test.ts` cover both `e63430b1:src/release/npmPackages.ts:278` (`!rootEntry` fallback to `DEFAULT_NPM_DESCRIPTION` / `DEFAULT_NPM_KEYWORDS` when `"plugin.json"` is not allowlisted even if `sourceRoot/plugin.json` carries custom metadata) and `e63430b1:src/release/npmPackages.ts:281` (custom `description` / `keywords` extraction and `validateRootPluginManifest` schema validation when `"plugin.json"` is allowlisted), failing red when either branch is deliberately broken under C35 (broken line never committed).
- [ ] G9 refactor replay passes on `e63430b1`, and `G6` is `n/a` because zero `src/**` files change.
- [ ] All Ticket 72 critical-campaign anchors remain unchanged and unique in their files, zero prose comments or inline suppressions are introduced (G13 passes), and no protected path is modified.
- [ ] `tsrs --noEmit`, `biome ci`, `knip`, and `superman gate pre-commit` pass cleanly.
