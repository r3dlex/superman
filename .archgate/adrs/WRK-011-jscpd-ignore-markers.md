---
id: WRK-011
title: G5 looks for jscpd's source-level ignore markers in slash comments, and jscpd 5.4.3 also honors them elsewhere
domain: workaround
rules: false
files: ["src/gates/jscpd.ts"]
---

Source: docs/adr/0021-no-prose-comments.md

## Decision

The source-level ignore-range scan in `src/gates/jscpd.ts` refuses a corpus file that holds a jscpd ignore marker in a `//` or `/* */` comment, because jscpd leaves the lines between a start and an end marker out of its clone detection, and a clone it leaves out is a clone G5 does not count. For the same reason the config validator in the same file refuses a `.jscpd.json` that declares `ignore` or `ignorePattern`. Commit `65c4c5ff` brought the scan, the pin bump `2e829a53` (PR #91) moved jscpd to 5.4.3 in `package.json` and `.superman/ci/bootstrap.json`, and `aa6d1040` (PR #93) updated the prose comment in `src/gates/jscpd.ts`. Measured on 2026-12-16 on darwin-arm64, jscpd 5.4.3 honors the markers outside slash comments too — inside string literals, inside template literals and after `#` — so the guard finds fewer markers than jscpd honors. This record states both behaviors as measured; it does not approve the gap and is no license for code to come. The entry below names the tool, its version, the behavior, what G5 does with it, what the code does and what would let the workaround go.

## jscpd leaves the lines between its ignore markers out of clone detection

- **Tool and version:** jscpd 5.4.3 (`package.json`; `tools.jscpd` in `.superman/ci/bootstrap.json`).
- **Behavior:** jscpd leaves out of clone detection the lines from a line holding `jscpd:ignore-start` to a later line holding `jscpd:ignore-end`. Measured on 2026-12-16 on darwin-arm64 with `jscpd --min-tokens 20 --min-lines 3 --format typescript --reporters json`: a seven-line function copied into a second file whose other lines are unique is one clone, 31.8 % of 22 lines; with the copy between the lines `const s = "jscpd:ignore-start";` and `const t = "jscpd:ignore-end";` it is no clone, 0 % of the same 22 lines, and both files still count as sources. A marker pair in `//` comments, in `/* */` comments, in template literals and after `#` also removed the clone. A start marker without an end, or an end without a start, removed nothing.
- **What G5 does with it:** G5 refuses a corpus file in which the scan finds a marker, as a policy refusal "G5: source-level jscpd ignore range is forbidden: <file>", and refuses `.jscpd.json` with `threshold`, `ignore` or `ignorePattern`.
- **What the code does:** the scan reads every run that starts with `//` to the end of its line, and every run from `/*` to the next `*/` or the end of the file, as raw text, so a `//` inside a string literal starts a run too. It returns true when a run holds either marker, paired or not. A marker outside such a run is not read: `test/gate.jscpd.test.ts`, "detects source-level jscpd ignore ranges in line and block comments", asserts that `const s = "jscpd:ignore-start";` returns false. A pair of such markers therefore hides a clone from G5. At `5f394bf7` the corpus `src/**/*.ts` holds no marker outside a comment except line 124 of `src/gates/jscpd.ts`, where both markers are the string literals the scan compares with. At `5f394bf7` the file carries no mutation disposition.
- **What would let it go:** a pinned jscpd that can be run with source-level ignore markers turned off, if a release offers that; the harvest did not look for one.
