# 43: Align `superman doctor` version/asset checks and `init` lock template

**What to build:** Fix `superman doctor` version and pin alignment against the reviewed `superman.lock.json` and `.superman/ci/tool-assets.json`, and align `src/templates/lock.ts` with the complete pinned tool set (including `tools.deno`).

**Blocked by:** none

**Status:** resolved

**Kind:** behavior

**Protected-path follow-up:** None.

- [ ] `superman doctor` parses `tsrs --version` output (`Version 7.1.0-beta (tsrs 0.20.1-ts7.1.0-beta, microsoft/TypeScript@...)`) to extract the `tsrs` version `0.20.1-ts7.1.0-beta` matching `superman.lock.json` instead of the TypeScript version `7.1.0-beta`, while still failing closed on plain `Version 7.1.0-beta`, prefix spoofing (`nottsrs`), unparsable tokens after `tsrs`, or version mismatches, and keeping `pnpm`, `archgate`, `biome`, and `trivy` version parsing intact.
- [ ] `superman doctor` honors non-empty `ARCHGATE_BIN` and `TRIVY_BIN` environment overrides when probing `archgate --version` and `trivy --version`, falling back to `archgate` and `trivy` when unset or empty.
- [ ] `superman doctor` cross-checks every tool version declared in both `superman.lock.json` and `.superman/ci/tool-assets.json` (`deno`, `archgate`, `trivy`, etc.), failing with exit code `1` on any disagreement, emitting `{ gate: "tool-assets", status: "pass" }` in the receipt only when at least one overlapping pin matches with zero mismatches, ignoring prototype property keys, and refusing non-object `.superman/ci/tool-assets.json` documents.
- [ ] `lockTemplate()` in `src/templates/lock.ts` includes `tools.deno` set to `DENO_VERSION` (`"2.9.8"`) alongside `overlay.version: "0.1.0"` and all remaining tool pins, aligning `superman init`'s generated `superman.lock.json` with the repository lock and `REQUIRED_TOOLS` without breaking byte-stability.
