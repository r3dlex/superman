---
id: SUP-011
title: Workaround ADRs carry no rule, cite ADR 0021 and scope one existing file or folder
domain: superman
rules: true
files: ["**/*.{ts,tsx,mts,cts,js,jsx,mjs,cjs}", "**/*.{json,jsonc}", "**/*.{yml,yaml}", ".archgate/adrs/*.md"]
---

Source: docs/adr/0021-no-prose-comments.md

## Decision

Code, tests and configuration carry no prose comments (ADR 0021). Gate G13, declared in `superman.config.json` under `gates.comments`, holds each file to its count in `.superman/comment-baselines.json` and owns the closed list of tool directives; this companion counts no prose comments. Workaround ADRs live in the `workaround` domain (`.archgate/adrs/WRK-*.md`) with no companion rule, a single file or folder scope matching at least one existing file, and `Source: docs/adr/0021-no-prose-comments.md`.

## Compliance and Enforcement

- Rule `workaround-adr-valid` validates every `.archgate/adrs/*.md` with `domain: workaround`: `rules: false` with no companion `.rules.ts`, single file or single folder `files:` scope, `Source: docs/adr/0021-no-prose-comments.md`, and a scope matching at least one existing file.
- The rule's `files:` scope holds the TypeScript/JavaScript family, JSON/JSONC, YAML and the Archgate ADRs, so a staged change to any of them runs the check, including the deletion of a file that a workaround ADR scopes.
- The per-file prose-comment counts, the directive list and recording mode are G13's (`.scratch/comment-policy/spec.md`, *Gate G13 and the Biome plugin*). On 2026-12-14 André retired this companion's count rule in the PR that arms G13 in this repository (decision C26, recorded in PR #117).

## References

- docs/adr/0021-no-prose-comments.md
- docs/adr/0002-two-adr-tiers.md
- docs/adr/0004-no-waivers.md
- .scratch/comment-policy/spec.md
