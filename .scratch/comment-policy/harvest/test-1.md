# Burn-down harvest: `test/` slice 1 (Release & Version)

**Slice:** Ticket `24` — Release & Version (`test/release-tree.test.ts`, `test/release.assemble.test.ts`, `test/release.compile.test.ts`, `test/release.conformance.test.ts`, `test/release.manifest.test.ts`, `test/release.platform-inspect.process.test.ts`, `test/release.provenance.test.ts`, `test/version.process.test.ts`), measured on `origin/main` at `5870c90b` on 2026-12-19. **Order:** André's choice C47 (2026-12-19) makes this 8-file, 155-prose-comment slice the tracer of round 2 (`test/`), with zero open-PR overlap; `spec/comment-policy-burn-test-1` lands this harvest record and workaround ADRs `WRK-017` through `WRK-020` (reserving `WRK-013` through `WRK-016` for Round 3, C49–C50) and flips ticket 24 (`Status: blocked` → `ready-for-agent`) after `spec/comment-policy-burn-test-down` merges.

This record decides, for every one of the 155 prose comment tokens that `.superman/comment-baselines.json` records across these 8 files at `5870c90b`, where its meaning lives once the prose comment is gone. Ticket 24 works from this record alone. Under Round 2's compact per-case format (spec *Round 2 (`test/`, C47–C49)*; *Further Notes*, item 25), every `workaround`, `name`, `restates`, `why`, `term`, or `test (missing)` comment gets an individual row, while pure C10 scenario-label comments inside multi-scenario test cases are grouped cleanly per test case with exact line numbers, token counts, existing titles, proposed split case titles (subject, condition, outcome; zero origin/process/record markers), and exact `expect(` assertion counts so code review can verify zero assertions are removed or loosened (spec *Further Notes*, item 22).

Under C48, no file in Ticket 24 is renamed, and `test/release.assemble.test.ts` stays in place as one of the six mixed-tier files not split in Round 2. Under C49, four single-file workaround ADRs (`WRK-017` through `WRK-020`, one file each per `SUP-011` `workaround-adr-valid`) capture the Deno 2.9.9 exit/panic and `spawnSync` timeout handling in `test/version.process.test.ts`, Deno 2.9.9 `deno compile` stderr tree collapsing in `test/release.compile.test.ts`, macOS `codesign`/`xattr`/`otool` and Linux `readelf`/`llvm-readelf` output shapes in `test/release.conformance.test.ts`, and host-tool real-process inspection in `test/release.platform-inspect.process.test.ts`. No file in this slice needs a new `GLOSSARY.md` term, a why ADR, or a C35 red-once missing test: every behavioral invariant named in a comment is already asserted by the test lines directly below it.

## Counts

### Per class

| Class | Prose comments | Rows | What Ticket 24 does |
|---|---:|---:|---|
| c10-split | 106 | 26 | Splits each multi-scenario test case into single-behavior `test` cases (or `test.each` rows) with subject-condition-outcome titles, keeping every assertion and deleting the scenario-label comments |
| workaround | 45 | 13 | Deletes the prose comments; `WRK-017` through `WRK-020` land in this PR. For `RC-W1`–`RC-W3` and `CF-W1`–`CF-W4`, also splits the enclosing monolith into the named single-behavior cases |
| name | 3 | 3 | Hoists/renames the three private test helpers named below so each helper name carries the comment's meaning, then deletes the prose comment |
| restates | 1 | 1 | Deletes `test/release.compile.test.ts:634`, which verbatim restates the enclosing test title at `:633` |
| why | 0 | 0 | Nothing |
| term | 0 | 0 | Nothing |
| test (missing) | 0 | 0 | Nothing: all 8 files are test suites and every behavior named by a comment is already asserted |
| directive | 0 | 0 | Nothing: no file in the slice holds a tool directive |
| **Total** | **155** | **43** | |

### Per file

"Scanned" is the count measured at `5870c90b` with G13's scanner (see *Method*). "Rows" is the sum of prose comments across the file's rows below. "Expects" is the static count of `expect(` calls at `5870c90b` (including helper `expect(` calls) that Ticket 24 must preserve without dropping or loosening any assertion.

| File | Baseline | Scanned | Rows | Equal | Expects |
|---|---:|---:|---|---|---:|
| `test/release-tree.test.ts` | 17 | 17 | 1+5+6+1+3+1 = 17 | yes | 109 |
| `test/release.assemble.test.ts` | 25 | 25 | 4+4+5+12 = 25 | yes | 195 |
| `test/release.compile.test.ts` | 22 | 22 | 3+3+3+4+1+2+2+4 = 22 | yes | 121 |
| `test/release.conformance.test.ts` | 38 | 38 | 1+1+2+5+3+2+1+1+1+11+2+1+7 = 38 | yes | 242 |
| `test/release.manifest.test.ts` | 3 | 3 | 1+2 = 3 | yes | 92 |
| `test/release.platform-inspect.process.test.ts` | 9 | 9 | 5+2+2 = 9 | yes | 9 |
| `test/release.provenance.test.ts` | 19 | 19 | 5+9+5 = 19 | yes | 110 |
| `test/version.process.test.ts` | 22 | 22 | 15+1+1+5 = 22 | yes | 2 |
| **8 files** | **155** | **155** | **155** | **yes** | **880** |

## Method

1. **Enumeration.** Every prose comment in the 8 files was enumerated at `5870c90b` with G13's own TypeScript scanner — `scanTsJsComments(text, { jsx: false, typescript: true })` from `src/gates/commentTsScanner.ts` followed by `filterProseComments(..., "typescript", directives)` from `src/gates/commentDirectives.ts` with `.superman/comment-baselines.json` — yielding `files=8 measured=155 mismatched=0` and zero tool directives (`all === measured` on every file). Every row's line set was cross-checked mechanically against the scanner's line list with zero missing or duplicate lines (`errors: 0`).
2. **Reading and origin-title audit.** Every line of all 8 files and all 42 existing `test(...)` titles (including comment-free cases) were audited for C6/C10 origin, process, and record citations (`§12.1`, `Q23`, `Q24`, `TDD slice (a)`, `TDD slice (b)`, `B-3 hardening`).
3. **Cross-file citation check.** `git grep` across `src/`, `docs/`, and `.archgate/` at `5870c90b` found zero line-number citations to any of the 8 files. The only reference is `.archgate/adrs/WRK-002-release-archive-codec.md:19`, which names `test/release.assemble.test.ts` by path only (`"`test/release.assemble.test.ts` asserts both bytes."`) and remains valid. Historical `.scratch/` records (`harvest/src-1.md`, `harvest/src-2.md`) stay anchored to their measured commits (`eef1ea1e`, `5f394bf7`), and `.scratch/superman-v0/issues/{71,72}-*.md` cite `test/release-tree.test.ts:15` (import), `test/release.compile.test.ts:635,1127` (`REPO_ROOT` import-audit/compile assertions, both preserved), and `test/release.manifest.test.ts:40-56` (`clonePolicyFixture`, unchanged).
4. **Comment-free tool-shaped sites (C40).** Two comment-free sites shaped by tool behavior exist in the slice; under C40 no new ADR is written for them, and they are listed here so Ticket 24 preserves them verbatim during splits:
   - `test/release.assemble.test.ts:146`: `spawnSync("tar", ["-tzf", archiveFile], { encoding: "utf8", timeout: 10_000 })` — passes an explicit `timeout` on synchronous `spawnSync` (same Node/Vitest behavior `WRK-017` records for `test/version.process.test.ts`) and uses unpinned host `tar` in a C48 mixed-tier file left in place.
   - `test/release.conformance.test.ts:2459-2489` and `:2507-2519`: `vi.spyOn(process, "kill")` guards prevent Stryker mutants in `src/release/conformance-checks.ts` from signaling `process.pid`, PGID `0`, or negative PGIDs (v0 ticket 95). Ticket 24 must keep every `vi.spyOn(process, "kill")` mock and `finally { spy.mockRestore(); }` guard intact when splitting `:2306`.
5. **Doctest check (story 47).** Zero JSDoc comments, `@example` tags, or fenced code blocks exist in the 8 files at `5870c90b`.

## What Ticket 24 does

1. **Delete all 155 prose comments** across the 8 files so each measures 0 under `superman gate pre-pr --gate G13`. Start with `test/release.manifest.test.ts` (3 comments) as the tracer file through the suite, G4, G9's refactor replay, and G13 before burning down the remaining 7 files.
2. **Three helper renames (`name` rows):**

   | Row | Now | New name | Where |
   |---|---|---|---|
   | `RT-N1` | `makeCustomPayload` (local inside `:284`) | `encodeMinimalArchiveWithOverrides` (module-level helper) | `test/release-tree.test.ts:449` |
   | `CF-N1` | `runTimeoutCase` (local inside `:2306`) | `runControlledTimeoutCleanupCase` (module-level helper) | `test/release.conformance.test.ts:2368` |
   | `VP-N1` | `probeDeno` | `requirePinnedDeno` | `test/version.process.test.ts:25`, `:50` |

   None of the three new names occurs in `src/` or `test/` at `5870c90b`. Optionally also rename local class `B3ProbeCommand` (`test/release.conformance.test.ts:2185`) to `TimeoutAndPermissionProbeCommand` (0 collisions) when splitting `:2159`.
3. **Rewrite all 6 origin/record-citation test titles (including 2 on comment-free cases):**

   | File & Line | Comments | Current title | Target title(s) |
   |---|---:|---|---|
   | `test/release-tree.test.ts:47` | 0 | `isAllowlistedReleasePath accepts only §12.1 allowlisted files and rejects excluded trees and prototype keys` | `isAllowlistedReleasePath accepts only allowlisted release files and rejects excluded trees and prototype keys` |
   | `test/release.manifest.test.ts:386` | 0 | `loadReleasePolicy enforces Q23 capabilities, Q24 startup neutralization, and compileRecipe/sourceLaunch parity` | `loadReleasePolicy enforces compile capabilities, env -i startup neutralization, and compileRecipe/sourceLaunch parity` (also clean row label at `:722` to `"runtime-env.json allowlist permits mandatory forbidden env var"`, leaving expected error substrings at `:457` and `:495` verbatim) |
   | `test/release.manifest.test.ts:740` | 2 | `assertNoForbiddenFlags, buildNeutralizedEnv, and buildEnvILaunchArgv enforce Q23/Q24 strictly` | Replaced by the 4 split titles in `RM-C2` |
   | `test/release.conformance.test.ts:356` | 1 | `TDD slice (a): public CLI conformance passes against an extracted source release from an unrelated cwd via neutralized env -i` | Replaced by the 2 split titles in `CF-C1` |
   | `test/release.conformance.test.ts:466` | 1 | `TDD slice (b): deliberately mismatched embedded-vs-on-disk schema asset fails loudly even when expectedEmbeddedSchemaDigests is omitted` | Replaced by the 2 split titles in `CF-C2` |
   | `test/release.conformance.test.ts:2159` | 2 | `B-3 hardening: timeout-signal-cleanup invokes the extracted release route with descendant cleanup and binary noninteractive-permission-denial probes actual sys denial under DENO_NO_PROMPT=0` | Replaced by the 2 split titles in `CF-C7` |

4. **Split multi-scenario monoliths without dropping assertions or regressing suite runtime.** Follow the per-case split tables below so every single one of the 880 `expect(` assertions stays intact and unloosened. Where several split cases share an expensive read-only fixture built from `REPO_ROOT` (`loadReleasePolicy`, `assembleSourceBundle`, `assemblePlatformBundle`, or `clean` provenance in `test/release.provenance.test.ts`, `test/release.assemble.test.ts`, `test/release.conformance.test.ts`), cache the read-only fixture in `beforeAll` (cleaning its temp dirs in `afterAll`, separate from `afterEach`'s per-test `tempDirs`) and pass `structuredClone` into mutating tests so split cases remain isolated without multiplying runtime under Vitest and Stryker.
5. **Keep four ADR-scoped paths intact.** `test/version.process.test.ts` (`WRK-017`), `test/release.compile.test.ts` (`WRK-018`), `test/release.conformance.test.ts` (`WRK-019`), and `test/release.platform-inspect.process.test.ts` (`WRK-020`) must keep their exact paths; `pnpm exec archgate check --strict` enforces `workaround-adr-valid` (SUP-011).
6. **Baselines and dispositions.** Remove all 8 entries from `.superman/comment-baselines.json` in Ticket 24's PR (G13 is armed, C31). Zero mutation dispositions reference `test/` (story 46).

## Rows

Individual rows list exact line numbers, token count (`#`), first words, class, destination, and ticket action. Pure C10 scenario-label rows group all scenario-label comment lines inside one existing `test(...)` case, naming the case start line, comment lines, token count, existing title, exact `expect(` count, and target single-behavior split titles (each stating subject, condition, and outcome).

### `test/release-tree.test.ts` (17 prose comments; 109 expects)

*Comment-free title rewrite:* `:47` (0 comments, 3 expects) drops `§12.1` per table in *What Ticket 24 does* #3.

#### Individual rows (1 token)

| Row | Line | # | First words | Class | Destination | Ticket 24 action |
|---|---:|---:|---|---|---|---|
| `RT-N1` | 448 | 1 | "Helper to build raw encoded payload from minimal archive with overrides." | name | Hoist `makeCustomPayload` (`:449`) to module scope as `encodeMinimalArchiveWithOverrides(minimal, overrides)` | Rename and hoist when splitting `:284` |

#### Per-case C10 split rows (16 tokens)

| Row | Case line | Comment lines | # | Existing title (expects) | Target split cases (subject, condition, outcome) |
|---|---:|---|---:|---|---|
| `RT-C1` | 122 | 164 | 1 | "fixture release archive builds from canonical repo independently of cwd, round-trips via gzip, and verifies cleanly" (23) | 1. `buildFixtureReleaseArchive builds from canonical repo, encodes deterministically, extracts, and verifies cleanly` (22)<br>2. `extractReleaseArchive succeeds idempotently when re-extracting over an existing extracted tree` (1–2; keep both `extractReleaseArchive` calls) |
| `RT-C2` | 178 | 197, 206, 220, 237, 245 | 5 | "buildFixtureReleaseArchive reads existing LICENSE or custom licenseText and fails closed on missing or symlinked inputs" (22) | 1. `buildFixtureReleaseArchive uses custom licenseText and excludes non-allowlisted files from sourceRoot` (5)<br>2. `buildFixtureReleaseArchive prefers an existing LICENSE file over default license text` (1)<br>3. `buildFixtureReleaseArchive rejects standalone runtime forwarding, empty version, and invalid overlaySkills` (7)<br>4. `buildFixtureReleaseArchive fails closed when an overlay skill directory contains a nested SKILL.md` (1)<br>5. `buildFixtureReleaseArchive fails closed when LICENSE is a symlink` (1)<br>6. `buildFixtureReleaseArchive fails closed when required source files or directories are missing or symlinked` (7) |
| `RT-C3` | 284 | 317, 336, 387, 404, 433, 469 | 6 | "decodeReleaseArchive rejects corrupt, non-base64, prototype-polluting, incomplete, and tampered payloads" (20) | 1. `decodeReleaseArchive rejects non-gzip, malformed JSON, unsupported format, and missing top-level fields` (7)<br>2. `decodeReleaseArchive rejects invalid, unpadded, or non-string base64 payloads` (1 in loop of 3)<br>3. `decodeReleaseArchive rejects prototype-polluting and non-allowlisted keys before payload decode` (2)<br>4. `decodeReleaseArchive rejects sha256 mismatches and extra sha256sums entries` (2)<br>5. `decodeReleaseArchive rejects an archive missing required release files` (1)<br>6. `decodeReleaseArchive rejects an archive with all required files but missing canonical overlay SKILL.md` (1)<br>7. `decodeReleaseArchive rejects a gzip payload exceeding the 32 MiB decompression limit` (1)<br>8. `decodeReleaseArchive rejects case-insensitive, NFC, and file-vs-directory path collisions and invalid plugin manifests` (5; uses `encodeMinimalArchiveWithOverrides` from `RT-N1`) |
| `RT-C4` | 499 | 516, 523, 577 | 3 | "extractReleaseArchive pre-validates everything atomically before writing any file or creating targetDir" (16) | 1. `extractReleaseArchive rejects a non-directory file path as targetDir` (2)<br>2. `extractReleaseArchive rejects a symlinked targetDir root without writing to the target` (2)<br>3. `extractReleaseArchive does not create targetDir when archive validation fails` (2 in loop of 6)<br>4. `extractReleaseArchive rejects pre-existing symlinked subdirectories or files before writing any entry` (10) |
| `RT-C5` | 602 | 664 | 1 | "verifyExtractedReleaseTree fails closed on tampered, missing, extra, malformed-manifest, duplicate-skill, or symlinked trees" (25) | 1. `verifyExtractedReleaseTree fails on missing required files, altered hashes, and unexpected overlay files` (7)<br>2. `verifyExtractedReleaseTree fails on non-allowlisted files, duplicate SKILL.md, malformed manifests, and missing overlays` (11)<br>3. `verifyExtractedReleaseTree fails when the extracted tree contains a symlink` (2)<br>4. `verifyExtractedReleaseTree reports missing plugin manifests as missing required files without invalid-JSON diagnostics` (5) |

---

### `test/release.assemble.test.ts` (25 prose comments; 195 expects)

*Comment-free cases left intact:* `:315` (14 expects), `:529` (1 expect), `:975` (11 expects), `:1028` (2 expects). Per C48, this mixed-tier file stays in place (system `tar` case remains in this file).

#### Per-case C10 split rows (25 tokens)

| Row | Case line | Comment lines | # | Existing title (expects) | Target split cases (subject, condition, outcome) |
|---|---:|---|---:|---|---|
| `RA-C1` | 79 | 95, 105, 126, 143 | 4 | "encodeTarGz and decodeTarGz are deterministic, POSIX-tar compatible, preserve modes, and handle USTAR prefix paths" (20) | 1. `encodeTarGz emits deterministic gzip bytes with zeroed mtime and Unix OS byte and decodeTarGz preserves modes and long paths` (7)<br>2. `encodeTarGz writes standard POSIX USTAR uid, gid, mtime, magic, version, and device fields` (7)<br>3. `encodeTarGz and decodeTarGz handle 100-byte names, 155/100 USTAR prefix splits, UTF-8 slashes, empty archives, and distinct ß vs ss paths` (2)<br>4. `decodeTarGz decodes 12,000 entries iteratively without stack overflow` (2)<br>5. `system tar lists every entry in an archive encoded by encodeTarGz` (2; keep `spawnSync` `timeout: 10_000`) |
| `RA-C2` | 151 | 277, 293, 299, 303 | 4 | "encodeTarGz and decodeTarGz fail closed on collisions, long unsplit paths, corrupt archives, symlinks, and hardlinks" (35) | 1. `encodeTarGz and writeOctal reject collisions, unsafe paths, out-of-range modes, and USTAR length overflows` (14)<br>2. `decodeTarGz rejects corrupt gzip, oversized payloads, misaligned blocks, bad checksums, links, bad modes, and truncated entries` (14)<br>3. `decodeTarGz rejects missing two-block EOF trailers and trailing entries after a single zero block` (3)<br>4. `decodeTarGz rejects duplicate entries in a concatenated tar stream` (1)<br>5. `encodeTarGz and decodeTarGz preserve mode 0 entries` (1)<br>6. `decodeTarGz treats legacy V7 typeflag NUL entries without ustar magic as regular files and ignores prefix bytes` (2) |
| `RA-C3` | 378 | 416, 428, 436, 461, 476 | 5 | "assembleSourceBundle, assemblePlatformBundle, extraction, and SHA256SUMS work end-to-end and fail closed on tampering" (35) | 1. `assembleSourceBundle and assemblePlatformBundle write deterministic archives with matching overlay and schema digests` (8)<br>2. `extractVerifiedTarGz extracts a platform bundle with executable binary mode and resolvable on-disk skills` (5)<br>3. `extractVerifiedTarGz succeeds when extracting over an existing directory of regular files` (1)<br>4. `extractVerifiedTarGz enforces caller-configured maxTarBytes bounds` (2)<br>5. `formatSha256Sums and verifySha256Sums sort deterministically and reject malformed, missing, mismatched, duplicate, and symlinked entries` (17)<br>6. `verifySha256Sums reports unaccounted extra files in deterministic UTF-16 code-unit order` (2) |
| `RA-C4` | 541 | 648, 663, 730, 742, 750, 776, 812, 858, 874, 896, 918, 938 | 12 | "assemble and verify fail closed on bad inputs, missing/non-MIT LICENSE, symlinks, tampering, and schema parity errors" (77) | 1. `assembleSourceBundle and assemblePlatformBundle reject invalid versions, disallowed overlay skills, unknown platforms, and invalid binaries` (15)<br>2. `assembleSourceBundle rejects non-MIT or incomplete LICENSE text` (3)<br>3. `assembleSourceBundle rejects missing or symlinked required files, source directories, walked entries, and output paths` (10)<br>4. `assembleSourceBundle rejects an in-memory licenseFile path traversal` (1)<br>5. `assembleSourceBundle rejects a nested SKILL.md inside an overlay skill directory` (1)<br>6. `extractVerifiedTarGz rejects tampered archives with forbidden files, duplicate SKILL.md, missing required files, or missing overlay skills` (4)<br>7. `verifyExtractedBundleTree rejects a non-MIT LICENSE and a non-executable platform binary` (3)<br>8. `verifyExtractedBundleTree reports non-allowlisted files, duplicate SKILL.md, corrupt manifests, missing overlays, and schema mismatches` (13)<br>9. `verifyExtractedBundleTree reports altered overlay hashes and omits invalid-JSON errors when plugin manifests are missing` (3)<br>10. `extractVerifiedTarGz rejects pre-existing symlinks at the extraction root, parent directory, or destination file without writing` (4)<br>11. `verifyEmbeddedSchemaParity reports missing expected keys, missing files, directories, symlinks, and rethrows ENOTDIR` (7)<br>12. `formatSha256Sums and verifySha256Sums reject dot, control-character, and case-colliding filenames and symlinked artifact directories` (6)<br>13. `verifySha256Sums and formatSha256Sums reject missing artifact directories, case-colliding entries, and ß vs SS collisions` (7) |

---

### `test/release.compile.test.ts` (22 prose comments; 121 expects)

*Comment-free cases left intact:* `:84` (14 expects), `:1106` (8 expects), `:1425` (5 expects). Keep file path intact (`WRK-018`).

#### Individual rows (11 tokens)

| Row | Line | # | First words | Class | Destination | Ticket 24 action |
|---|---:|---:|---|---|---|---|
| `RC-W1` | 486 (486–488) | 3 | "Representative Deno 2.9.9 compile stderr (ANSI-colored expanded tree plus a NO_COLOR report)…" | workaround | `.archgate/adrs/WRK-018-release-compile-deno-embedded-tree.md` | Split `:349` (53 expects total across `RC-W1`–`RC-W3`):<br>1. `validateCompileFlags accepts approved compile argv and rejects missing, duplicate, unapproved, or forbidden flags` (`:350–484`, 32)<br>2. `inspectEmbeddedCompileReport accepts ANSI-colored and NO_COLOR compile trees without false positives` (`:489–541`, 7) |
| `RC-W2` | 543 (543–545) | 3 | "Captured real Deno 2.9.9 output for this repository (regenerated with `deno compile --include schema src/main.ts`)…" | workaround | `.archgate/adrs/WRK-018-release-compile-deno-embedded-tree.md` | Split `:349` case 3: `inspectEmbeddedCompileReport accepts captured Deno 2.9.9 compile output with collapsed directories` (`:546–551`, 4) |
| `RC-W3` | 553 (553–556) | 4 | "Expanded-tree compatibility cases. Real Deno 2.9.9 emits per-file lines for this repository graph but collapses large directories…" | workaround | `.archgate/adrs/WRK-018-release-compile-deno-embedded-tree.md` | Split `:349` cases 4–5:<br>4. `inspectEmbeddedCompileReport rejects malformed trees and forbidden embedded directories or modules` (`:557–600`, 8)<br>5. `inspectEmbeddedCompileReport rejects forbidden dev, config, package, and remote specifier lines` (`:602–630`, 2 in loop of 23) |
| `RC-R1` | 634 | 1 | "Static module import-graph auditor accepts real REPO_ROOT and rejects every forbidden import form." | restates | Verbatim restatement of test title at `:633` | Delete when splitting `:633` in `RC-C2` |

#### Per-case C10 split rows (11 tokens)

| Row | Case line | Comment lines | # | Existing title (expects) | Target split cases (subject, condition, outcome) |
|---|---:|---|---:|---|---|
| `RC-C1` | 135 | 171, 185, 215 | 3 | "buildCompileInvocationPlan rejects mismatched digests, missing files, and extraFlags" (16) | 1. `buildCompileInvocationPlan rejects mismatched deno and denort binary digests, unsupported platforms, extraFlags, and missing or symlinked inputs` (11)<br>2. `buildCompileInvocationPlan treats an empty extraFlags array as a no-op` (1)<br>3. `buildCompileInvocationPlan rejects tampered denoZipPath and denortZipPath archives before spawning` (3)<br>4. `buildCompileInvocationPlan rejects an in-memory policy carrying an unapproved --allow-net flag` (1) |
| `RC-C2` | 633 | 653, 654 | 2 | "auditCompileImportGraph accepts REPO_ROOT and rejects every forbidden import form" (11; `:634` in `RC-R1`) | 1. `auditCompileImportGraph accepts REPO_ROOT with only non-test TypeScript modules under src` (3)<br>2. `auditCompileImportGraph accepts valid syntax with comments, templates, regexes, re-exports, and transitive local imports` (2)<br>3. `auditCompileImportGraph rejects forbidden specifiers, dynamic non-literal imports, unsafe entrypoints, and symlinked source trees` (6; hoist `makeGraphFixture` to module scope) |
| `RC-C3` | 1144 | 1150, 1192 | 2 | "compileReleaseBinary enforces timeout and version probe failures" (4) | 1. `compileReleaseBinary reports ETIMEDOUT when a compile subprocess exceeds timeoutMs` (1)<br>2. `compileReleaseBinary rejects version probe non-zero exits, spawn errors, and version mismatches` (3) |
| `RC-C4` | 1240 | 1246, 1281, 1299, 1319 | 4 | "compileReleaseBinary rejects compile command failures, embedded leaks, missing/empty/symlink outputs, and incomplete reports" (10) | 1. `compileReleaseBinary rejects compile non-zero exits and spawn errors` (2)<br>2. `compileReleaseBinary rejects compile output naming a forbidden embedded dev module` (1)<br>3. `compileReleaseBinary rejects missing, symlinked, or empty output binaries after compile exits 0` (3)<br>4. `compileReleaseBinary rejects compile output missing the Embedded Files or schema embedding report` (2)<br>5. `inspectEmbeddedCompileReport rejects http remote references inside Embedded Files output` (2) |

---

### `test/release.conformance.test.ts` (38 prose comments; 242 expects: 4 helper + 238 in tests)

*Comment-free case left intact:* `:2139` `"a Linux host without readelf inspects the binary with llvm-readelf"` (2 expects). Keep file path intact (`WRK-019`). Keep `vi.spyOn(process, "kill")` guards at `:2459–2489` and `:2507–2519` intact (C40).

#### Individual rows (6 tokens)

| Row | Line | # | First words | Class | Destination | Ticket 24 action |
|---|---:|---:|---|---|---|---|
| `CF-W1` | 1492 (1492–1493) | 2 | "Real macOS certificate-signed binary output (like `codesign -dv /bin/ls` with Signature size=4202)…" | workaround | `.archgate/adrs/WRK-019-release-conformance-platform-binary-tools.md` | Split `:1398` case 4: `inspectPlatformBinary verifies certificate-signed and Developer ID darwin-arm64 binaries with codesign --verify --strict` (`:1494–1555`, 6 expects) |
| `CF-W2` | 1557 | 1 | "xattr failing with Permission denied or empty stderr MUST NOT report quarantineChecked: true / quarantined: false!" | workaround | `.archgate/adrs/WRK-019-release-conformance-platform-binary-tools.md` | Split `:1398` case 5: `inspectPlatformBinary reports quarantineChecked false on xattr permission denied or empty stderr` (`:1558–1603`, 5 expects) |
| `CF-W3` | 1659 | 1 | "Non-zero codesign -dv with Signature size=0/1.5 falls back to signature \"unsigned\", while positive Signature size=4202 parses \"signed\"." | workaround | `.archgate/adrs/WRK-019-release-conformance-platform-binary-tools.md` | Split `:1398` case 7 (paired with `:1635` in `CF-C6`): `inspectPlatformBinary fails closed on non-zero codesign -dv exits and distinguishes zero, fractional, and positive Signature size` (`:1636–1702`, 5 expects) |
| `CF-W4` | 1704 | 1 | "Unsigned ARM64 binary fails closed (Apple Silicon requires at least adhoc signing)." | workaround | `.archgate/adrs/WRK-019-release-conformance-platform-binary-tools.md` | Split `:1398` case 8: `inspectPlatformBinary rejects unsigned, mismatched-minos, missing-minos, and missing-tool darwin-arm64 binaries` (`:1705–1776`, 10 expects) |
| `CF-N1` | 2367 | 1 | "Helper to run runTimeoutSignalCleanupCheck with controlled invocation results and child.pid fixtures." | name | Hoist `runTimeoutCase` (`:2368`) to module scope as `runControlledTimeoutCleanupCase` (retaining its 4 internal `expect(` assertions) | Rename and hoist when splitting `:2306` in `CF-C8` |

#### Per-case C10 split rows (32 tokens)

| Row | Case line | Comment lines | # | Existing title (expects) | Target split cases (subject, condition, outcome) |
|---|---:|---|---:|---|---|
| `CF-C1` | 356 | 428 | 1 | "TDD slice (a): public CLI conformance passes against an extracted source release from an unrelated cwd via neutralized env -i" (20) | 1. `runPublicCliConformance passes against an extracted source release from an unrelated cwd via neutralized env -i` (18)<br>2. `runPublicCliConformance rejects forbidden flags injected into sourceLaunch launchFlags or permissionFlags` (2) |
| `CF-C2` | 466 | 501 | 1 | "TDD slice (b): deliberately mismatched embedded-vs-on-disk schema asset fails loudly even when expectedEmbeddedSchemaDigests is omitted" (7) | 1. `verifyEmbeddedSchemaParity and assemblePlatformBundle fail on mismatched embedded-vs-on-disk schema digests` (5)<br>2. `runPublicCliConformance defaults omitted expectedEmbeddedSchemaDigests to embeddedSchemaDigests and fails on schema tampering` (2) |
| `CF-C3` | 534 | 556, 611 | 2 | "public CLI conformance runs identically against extracted compiled platform binary without deno on PATH" (14) | 1. `runPublicCliConformance passes against an extracted compiled platform binary while filtering deno directories and SUPERMAN_DENO_BIN from PATH` (12)<br>2. `runPublicCliConformance fails harness-on-disk-canonical-assets when the standalone binary is relocated outside extractedRoot` (2) |
| `CF-C4` | 636 | 662, 687, 773, 806, 844 | 5 | "conformance classifies missing runtime or binary as tool-failure and catches invalid receipts, errors, and non-native runs" (29) | 1. `runPublicCliConformance classifies a missing Deno binary as runtime-provisioned tool-failure` (4)<br>2. `runPublicCliConformance classifies Deno version probe non-zero exit, prefixed output, and wrong version as tool-failure` (2 in loop of 3)<br>3. `runPublicCliConformance accepts source net-probe PermissionDenied on stdout and fails on exit 0, other errors, or spawn errors` (7)<br>4. `runPublicCliConformance classifies a missing compiled platform binary as binary-present tool-failure` (3)<br>5. `runPublicCliConformance reports missing on-disk skills, non-native source host unknowns, git init failure, and default fallback PATH` (9)<br>6. `runPublicCliConformance fails doctor-receipt-and-tools on corrupt or schema-invalid receipt JSON` (4) |
| `CF-C5` | 892 | 923, 935, 953 | 3 | "conformance catches every individual CLI check violation, worktree/harness/timeout failure, and binary metadata failure/unknown" (16) | 1. `runPublicCliConformance passes with doctor exit 2, padded git --git-path output, and compact codex enabled=true` (1)<br>2. `runPublicCliConformance fails linked-worktree-behavior when the worktree omits its own receipt even if git-path falls back` (4)<br>3. `runPublicCliConformance short-circuits downstream git subcommands when git init, add, or commit fails` (6)<br>4. `runPublicCliConformance catches every individual CLI check, worktree, harness, timeout, and binary metadata violation` (5: 3 in loop of 75 + 2 otool assertions) |
| `CF-C6` | 1398 | 1402, 1417, 1460, 1605, 1635, 1778, 1816, 1945, 1958, 2007, 2053 | 11 | "inspectPlatformBinary rejects cross-host substitution and verifies macOS ARM64/Mach-O/codesign/quarantine and Linux ELF/GLIBC metadata" (98 total with `CF-W1`–`CF-W4`; `otool`/`readelf` tool formats also recorded in `WRK-019`) | 1. `inspectPlatformBinary rejects cross-host inspection and records non-native evidence` (7)<br>2. `inspectPlatformBinary accepts a clean non-quarantined ad-hoc signed darwin-arm64 binary` (8)<br>3. `inspectPlatformBinary rejects a quarantined, non-ARM64, non-EXECUTE, or non-system-linked darwin-arm64 binary` (10)<br>*(4–5 in `CF-W1`–`CF-W2`: 6 + 5)*<br>6. `inspectPlatformBinary falls back to default PATH when env is omitted and records trimmed otool failure stderr` (7)<br>*(7–8 in `CF-W3`–`CF-W4`: 5 + 10)*<br>9. `inspectPlatformBinary accepts valid linux-arm64 ELF64 PIE binaries with matching interpreter and GLIBC versions` (8)<br>10. `inspectPlatformBinary rejects wrong-arch, ELF32, non-PIE, musl-linked, malformed-GLIBC, missing-interpreter, and exceeding-GLIBC Linux binaries` (13)<br>11. `inspectPlatformBinary rejects a non-numeric GLIBC ceiling in mutated policy` (2)<br>12. `inspectPlatformBinary rejects single-field Mach-O header defects and otool -hv or -L failures` (3)<br>13. `inspectPlatformBinary ignores decoy non-LC_BUILD_VERSION commands and blank or indented otool -L lines` (4)<br>14. `inspectPlatformBinary validates linux-x64 ELF headers, rejects single-field defects and decoys, and reports readelf failures as unknowns` (10) |
| `CF-C7` | 2159 | 2264, 2265 | 2 | "B-3 hardening: timeout-signal-cleanup invokes the extracted release route with descendant cleanup and binary noninteractive-permission-denial probes actual sys denial under DENO_NO_PROMPT=0" (13) | 1. `runPublicCliConformance binary route runs timeout cleanup via the extracted binary and probes sys denial under DENO_NO_PROMPT=0` (8; optionally rename local `B3ProbeCommand` to `TimeoutAndPermissionProbeCommand`)<br>2. `runPublicCliConformance source route runs timeout cleanup via the extracted source CLI and preserves caller PATH entries` (5) |
| `CF-C8` | 2306 | 2309, 2426, 2433, 2457, 2491, 2504, 2521 | 7 | "runTimeoutSignalCleanupCheck and binary runNoninteractivePermissionCheck enforce descendant cleanup, lock cleanup, and exact status/signal bounds" (39: 4 in hoisted `runControlledTimeoutCleanupCase` + 35 across cases) | 1. `runNoninteractivePermissionCheck removes the reclaim lock in finally on spawn error or when the child already removed it` (8)<br>2. `runTimeoutSignalCleanupCheck trims padded child.pid, marks stub gh executable, and preserves routeBasePath` (4)<br>3. `runTimeoutSignalCleanupCheck polls via Atomics.wait until ESRCH and skips killDescendant when reaped` (5)<br>4. `runTimeoutSignalCleanupCheck fails and calls killDescendant when the descendant stays alive, tolerating ESRCH on default kill` (7; keep `vi.spyOn(process, "kill")` guards)<br>5. `runTimeoutSignalCleanupCheck treats EPERM on PID probe as an alive descendant and invokes killDescendant` (3)<br>6. `runTimeoutSignalCleanupCheck rejects symlinked, missing, or malformed child.pid without signaling process.kill` (5; keep `vi.spyOn(process, "kill")` guard)<br>7. `runTimeoutSignalCleanupCheck rejects wrong kill signal, non-null exit status, or missing ETIMEDOUT error` (3) |

---

### `test/release.manifest.test.ts` (3 prose comments; 92 expects)

*Comment-free cases left intact:* `:75` (32 expects), `:128` (17 expects), `:173` (1 expect in loop of 16).
*Comment-free title rewrite:* `:386` (0 comments, 1 expect in loop of 37) removes `Q23`/`Q24` per table in *What Ticket 24 does* #3.

#### Per-case C10 split rows (3 tokens)

| Row | Case line | Comment lines | # | Existing title (expects) | Target split cases (subject, condition, outcome) |
|---|---:|---|---:|---|---|
| `RM-C1` | 296 | 381 | 1 | "loadReleasePolicy fails closed on targets, tool-assets, and runtime manifest drift" (14) | 1. `loadReleasePolicy fails closed on target schema, tool-assets pin, and runtime manifest digest drift` (13)<br>2. `loadReleasePolicy rejects runtime-config denoVersion disagreement even when tool-assets digest is rehashed` (1) |
| `RM-C2` | 740 | 751, 811 | 2 | "assertNoForbiddenFlags, buildNeutralizedEnv, and buildEnvILaunchArgv enforce Q23/Q24 strictly" (27) | 1. `assertNoForbiddenFlags rejects blanket, family, and unapproved network flags and accepts approved flags` (8)<br>2. `buildNeutralizedEnv blocks mandatory forbidden startup variables even when forbiddenInheritedEnv is emptied in memory` (2)<br>3. `buildNeutralizedEnv and buildEnvILaunchArgv filter caller env, sort env -i assignments, and reject invalid assignments` (9)<br>4. `loadReleasePolicy rejects spoofed denoTarget, unsafe archive or binary paths, and stripped provenance field lists` (8) |

---

### `test/release.platform-inspect.process.test.ts` (9 prose comments; 9 expects)

Single-behavior process test (`:15`, `"inspectPlatformBinary parses a real native executable with the host platform tools"`, 9 expects) stays one test case with all 9 assertions preserved verbatim. Keep file path intact (`WRK-020`).

#### Individual rows (9 tokens)

| Row | Line | # | First words | Class | Destination | Ticket 24 action |
|---|---:|---:|---|---|---|---|
| `PI-W1` | 1 (1–5) | 5 | "Real-tool process coverage for native binary inspection (ticket 33 review)…" | workaround | `.archgate/adrs/WRK-020-release-platform-inspect-process-tools.md`; `(ticket 33 review)` citation deleted (C6) | Delete prose comments; keep file path |
| `PI-W2` | 38 (38–39) | 2 | "Minimal Linux hosts with neither binutils nor LLVM must report the gap as an unknown…" | workaround | `.archgate/adrs/WRK-020-release-platform-inspect-process-tools.md` | Delete prose comments; keep file path |
| `PI-W3` | 45 (45–46) | 2 | "Statically linked Node builds have no program interpreter; either way the ELF header and machine must parse…" | workaround | `.archgate/adrs/WRK-020-release-platform-inspect-process-tools.md` | Delete prose comments; keep file path |

---

### `test/release.provenance.test.ts` (19 prose comments; 110 expects)

#### Per-case C10 split rows (19 tokens)

| Row | Case line | Comment lines | # | Existing title (expects) | Target split cases (subject, condition, outcome) |
|---|---:|---|---:|---|---|
| `RP-C1` | 163 | 229, 259, 287, 336, 337 | 5 | "buildReleaseProvenance emits every required manifest field, propagates source unknowns, and validates release readiness" (30) | 1. `buildReleaseProvenance emits every required manifest field and blocks release readiness while Trivy scans are omitted` (11)<br>2. `buildReleaseProvenance yields releaseReady true when exact-digest Trivy scans pass at the 90 percent coverage boundary` (4)<br>3. `buildReleaseProvenance marks source conformance unverified and blocks releaseReady when ok is true with non-empty unknowns` (4)<br>4. `buildReleaseProvenance blocks releaseReady on explicit unverified Trivy status and fails on Trivy digest mismatch alone` (4)<br>5. `buildReleaseProvenance fails contradictory source or platform conformance ok and failures flags and deduplicates denort unknowns` (7) |
| `RP-C2` | 380 | 450, 485, 502, 530, 574, 657, 685, 703, 726 | 9 | "buildReleaseProvenance blocks on missing/skipped/cross-host legs, cross-binding mismatches, unverified denortZip, and NaN/bad source metrics" (66) | 1. `buildReleaseProvenance throws on invalid version, commitSha, workflow metadata, or sourceArchive mismatch` (5)<br>2. `buildReleaseProvenance records failures and unknowns for missing, skipped, and cross-host legs and omitted source evidence` (10)<br>3. `buildReleaseProvenance records missing status and unknown when sourceMeasurement status is explicitly missing` (4)<br>4. `buildReleaseProvenance marks source conformance failed on single-fault route, schema, or overlay mismatches even when ok is true` (1 in loop of 3)<br>5. `buildReleaseProvenance records single-fault platform archive and conformance mismatches and omitted conformance unknowns` (7)<br>6. `buildReleaseProvenance detects cross-binding mismatches across source, platforms, denort pins, delegation, and NaN metrics` (25)<br>7. `buildReleaseProvenance fails independently on survived, timed-out, uncovered, zero-killed, zero-score, or above-100 mutation metrics` (1 in loop of 6)<br>8. `buildReleaseProvenance fails trivyScans when an unexpected artifact entry is present` (2)<br>9. `buildReleaseProvenance fails closed on coverage above 100 and invalid Trivy scan status` (3)<br>10. `buildReleaseProvenance records missing coverage and mutation unknowns inside a passing sourceMeasurement and failing Trivy scan` (8) |
| `RP-C3` | 756 | 799, 2259, 2272, 2287, 2294 | 5 | "validateReleaseProvenance rejects every tampered top-level, sourceArchive, sourceMeasurement, Trivy, and platform field" (14) | 1. `validateReleaseProvenance rejects a non-object provenance payload` (1)<br>2. `validateReleaseProvenance blocks releaseReady for every tampered top-level, source, measurement, Trivy, and platform field` (4 in loop of 162 — or `test.each` sharing a `beforeAll` clean fixture)<br>3. `validateReleaseProvenance treats missing source conformance with empty checks as blockingUnknowns only while keeping ok true` (3)<br>4. `validateReleaseProvenance treats missing or unverified nativeConformance as blockingUnknowns only while keeping ok true` (3 in loop of 2)<br>5. `validateReleaseProvenance reports sourceArchive.archiveFile invalid even when provenance version is also invalid` (1)<br>6. `validateReleaseProvenance does not enqueue bogus expectedArchives Trivy entries when archiveFile or archiveSha256 is invalid` (2 in loop of 4) |

---

### `test/version.process.test.ts` (22 prose comments; 2 expects)

Single-behavior process test (`:34`, `"superman --version exits 0 under the pinned Deno"`, 2 expects) stays one test case with all assertions preserved verbatim. Keep file path intact (`WRK-017`).

#### Individual rows (22 tokens)

| Row | Line | # | First words | Class | Destination | Ticket 24 action |
|---|---:|---:|---|---|---|---|
| `VP-W1` | 8 (8–22) | 15 | "The one process test: the entry under the real pinned Deno. G9 replays tests…" | workaround | `.archgate/adrs/WRK-017-version-process-deno-and-spawnsync.md` (both entries: Deno 2.9.9/G9 replay contract, correcting the drifted claim that G9 forwards only `PATH` since `runnerEnv` in `src/gates/replay.ts:260-264` also forwards trimmed `SUPERMAN_DENO_BIN`; and `spawnSync` blocking Vitest's timeout). `§5.10` citation deleted (C6) | Delete prose comments; keep file path |
| `VP-N1` | 24 | 1 | "Throws a tool error unless `deno` reports the pinned version." | name | Rename `probeDeno` to `requirePinnedDeno` (`WRK-017` also explains why it throws rather than asserting) | Rename at `:25` and `:50`, then delete prose comment |
| `VP-W2` | 51 | 1 | "A missing entry is the missing behavior, so it is an assertion." | workaround | `.archgate/adrs/WRK-017-version-process-deno-and-spawnsync.md` (first entry: G9 counts `AssertionError` as `feature-red` and plain thrown `Error` as a non-assertion failure) | Delete prose comment; keep file path |
| `VP-W3` | 60 (60–64) | 5 | "Deno ends a run itself with exit 1 and stderr starting \"error: \", or with its panic banner…" | workaround | `.archgate/adrs/WRK-017-version-process-deno-and-spawnsync.md` (first entry: measured Deno 2.9.9 exit-1 `"error: "` prefix and panic banner with `NO_COLOR=1`) | Delete prose comment; keep file path |

## Destinations this PR writes

- **`.archgate/adrs/WRK-017-version-process-deno-and-spawnsync.md`** (rows `VP-W1`, `VP-W2`, `VP-W3`), scoped to `test/version.process.test.ts`, with two entries: Deno 2.9.9's exit-1 `"error: "` stderr prefix and panic banner under G9 replay (measured 2026-12-19 on darwin-arm64 with pinned Deno 2.9.9), and Node `child_process.spawnSync` blocking Vitest 5.1.2's event-loop timeout.
- **`.archgate/adrs/WRK-018-release-compile-deno-embedded-tree.md`** (rows `RC-W1`, `RC-W2`, `RC-W3`), scoped to `test/release.compile.test.ts`: pinned Deno 2.9.9 collapsing directories such as `schema/*` and `commands/*` in `deno compile` stderr (`test/fixtures/deno-2.9.9-embedded-files.txt`), paired with pre-compile `auditCompileImportGraph` coverage.
- **`.archgate/adrs/WRK-019-release-conformance-platform-binary-tools.md`** (rows `CF-W1` through `CF-W4`, plus `otool`/`readelf`/`llvm-readelf` shapes in `CF-C6` and `:2139`), scoped to `test/release.conformance.test.ts`, with three entries covering unpinned host platform tools (C38): macOS `codesign -dv` variants (measured on macOS 27.2.1 darwin-arm64 on 2026-12-19), macOS `xattr -p com.apple.quarantine` exit-1 ambiguity (measured same day), and macOS `otool` (`cctools-1040`) plus Linux `readelf` / `llvm-readelf` (LLVM 23.1.7 fixture `test/fixtures/llvm-readelf-23.1.7-denort-2.9.9-linux-x64.txt`).
- **`.archgate/adrs/WRK-020-release-platform-inspect-process-tools.md`** (rows `PI-W1`, `PI-W2`, `PI-W3`), scoped to `test/release.platform-inspect.process.test.ts`: running unpinned host `otool`/`codesign`/`xattr` or `readelf`/`llvm-readelf` against `process.execPath` (host Node minos vs release manifest, minimal Linux hosts without binutils/LLVM, and statically linked Node builds without `PT_INTERP`).
- **Ticket 24 status flip:** `.scratch/comment-policy/issues/24-burn-down-test-release-and-version.md` moves from `Status: blocked` to `Status: ready-for-agent` because this PR satisfies its sole blocker `spec/comment-policy-burn-test-1` (spec *Tickets*; *Further Notes*, item 27).
- **No glossary term, no why ADR, no C35 missing test.** Every behavioral invariant is already asserted in place, every domain term is already in `GLOSSARY.md`, and every architectural choice (ADR 0016 Q23/Q24, v0 spec §5.4/§5.10/§12.1–12.2) is already recorded.
