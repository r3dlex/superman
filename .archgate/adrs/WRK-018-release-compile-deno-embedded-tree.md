---
id: WRK-018
title: The compile test suite validates Deno 2.9.9 collapsed Embedded Files trees alongside pre-compile import auditing
domain: workaround
rules: false
files: ["test/release.compile.test.ts"]
---

Source: docs/adr/0021-no-prose-comments.md

## Decision

`test/release.compile.test.ts` tests `inspectEmbeddedCompileReport` (`src/release/compile.ts`) against both synthetic expanded trees and a captured real Deno 2.9.9 compile report (`test/fixtures/deno-2.9.9-embedded-files.txt`), alongside direct `auditCompileImportGraph` (`src/release/import-audit.ts`) tests. Deno 2.9.9 collapses several directories in its `Embedded Files` stderr tree into `<dir>/*` summary lines, so a forbidden file inside a collapsed directory is not visible to the stderr report parser alone and must be caught before compilation by `auditCompileImportGraph`. This explains the three-layer test structure and fixture provenance in `test/release.compile.test.ts`. The entry below names the tool, its version, the behavior, what the code does and what would let the workaround go.

## Deno 2.9.9 collapses directories in the deno compile Embedded Files stderr tree

- **Tool and version:** Deno 2.9.9 (pinned in `.superman/ci/tool-assets.json`, `deno.version`, source commit `2dd4b99cebf52880ce1a8549fb4bdb2b5850335f`), specifically `deno compile --include schema src/main.ts`.
- **Behavior:** `deno compile` writes an `Embedded Files` tree (ANSI-colored unless `NO_COLOR=1`) listing individual files for `src/` and `src/affected/` while collapsing other directories into wildcard summary lines (`schema/* (38.88KB)`, `commands/* (44.74KB)`, `gates/* (1.55MB)`, `hooks/* (27.89KB)`, `mergeReady/* (217.64KB)`, `templates/* (101.5KB)`). Captured verbatim from pinned Deno 2.9.9 on this repository in `test/fixtures/deno-2.9.9-embedded-files.txt` (regenerated during the Deno 2.9.9 pin bump, `.scratch/tool-pins-2026-12/spec.md`). Because collapsed wildcard lines hide individual filenames, a forbidden module under a collapsed directory (such as a `*.test.ts` file under `src/commands/*`) does not appear in the report text.
- **What the code does:** `test/release.compile.test.ts` tests `inspectEmbeddedCompileReport` across three sets of cases: (1) representative ANSI-colored and `NO_COLOR` (CRLF) synthetic trees to exercise ANSI stripping, banner transitions, and tree-depth unwinding; (2) the ground-truth captured fixture `test/fixtures/deno-2.9.9-embedded-files.txt` confirming zero false positives on Deno 2.9.9's real collapsed `schema/*` and `commands/*` output; and (3) expanded-tree negative cases verifying that forbidden modules, directories, remote schemes, and malformed tree shapes fail closed whenever Deno prints them expanded. Separate cases in the same file test `auditCompileImportGraph`, which `buildCompileInvocationPlan` runs before every compile so forbidden files hidden behind collapsed directories are still rejected.
- **What would let it go:** a Deno release whose `deno compile` emits a complete uncollapsed or machine-readable embedded-file manifest (and recapturing the ground-truth fixture on each Deno pin bump).
