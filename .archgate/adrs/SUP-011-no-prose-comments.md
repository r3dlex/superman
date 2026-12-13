---
id: SUP-011
title: Code, tests and configuration carry no prose comments
domain: superman
rules: true
files: ["**/*.{ts,tsx,mts,cts,js,jsx,mjs,cjs}", "**/*.{json,jsonc}", "**/*.{yml,yaml}", ".superman/comment-baselines.json", ".archgate/adrs/*.md"]
---

Source: docs/adr/0021-no-prose-comments.md

## Decision

Code, tests and configuration in the TypeScript/JavaScript family, JSON/JSONC and YAML carry no prose comments (line, block or documentation comments). Only closed-list tool directives declared in `.superman/comment-baselines.json` remain, valid only at their declared file position and never admitting inline suppressions. Existing files are held to per-file counts recorded in `.superman/comment-baselines.json`; unlisted files have a baseline of zero. Workaround ADRs live in the `workaround` domain (`.archgate/adrs/WRK-*.md`) with no companion rule, a single file or folder scope matching at least one existing file, and `Source: docs/adr/0021-no-prose-comments.md`.

## Compliance and Enforcement

- Rule `no-prose-comments` strictly parses and validates `.superman/comment-baselines.json` (version 1, optional non-empty `decision`, no duplicate JSON keys, supported repo-relative `exclude` patterns, valid directives that admit no inline suppression across supported languages, positive-integer `counts` with no excluded paths) and fails with a rule error if the baseline file is missing or malformed.
- For TypeScript and JavaScript files (`.ts`, `.tsx`, `.mts`, `.cts`, `.js`, `.jsx`, `.mjs`, `.cjs`, including `.d.ts`), the rule validates syntax through `ctx.ast` and scans the original source with literal, escape, template-expression, hashbang, Annex B HTML comment, bounded JSX and AST-provided regular-expression state (carrying its own self-contained copy of SUP-005's scanner because Archgate 0.61.0 blocks relative imports in rule files). Unreconcilable source, including ambiguous regex/division spellings that could alter lexical state, fails closed with a rule error. Since the Archgate 0.63.0 update (meriyah 7.4.3), `ctx.ast` rejects Annex B HTML-open comments, so a file containing `<!--` that fails to parse continues to the text scan without an AST regex inventory instead of failing closed; files without `<!--` still fail closed on parse errors.
- For JSON and JSONC files, the rule scans `//` and `/* */` comments outside double-quoted strings and fails closed on unterminated strings or block comments.
- For YAML files, the rule scans `#` comments outside quoted scalars and YAML 1.2 block scalars (handling node anchors/tags, anchored sequence items, and content indentation) and fails closed on unterminated quotes or malformed anchors.
- Unlisted files with prose comments fail with each comment's line and the destinations (name/type, behavior test, `GLOSSARY.md`, why ADR, or workaround ADR). Listed files above their baseline fail with measured count, baseline and destinations. Listed files below their baseline and baseline entries whose path no longer exists are reported as `info` so `--strict` passes during burn-down.
- Rule `workaround-adr-valid` validates every `.archgate/adrs/*.md` with `domain: workaround`: `rules: false` with no companion `.rules.ts`, single file or single folder `files:` scope, `Source: docs/adr/0021-no-prose-comments.md`, and a scope matching at least one existing file.

## References

- docs/adr/0021-no-prose-comments.md
- docs/adr/0002-two-adr-tiers.md
- docs/adr/0004-no-waivers.md
- .scratch/comment-policy/spec.md
