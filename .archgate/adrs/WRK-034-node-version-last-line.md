---
id: WRK-034
title: The coverage collector takes the last version line of node --version because a version manager may print other lines first
domain: workaround
rules: false
files: ["src/gates/coverage/collector.ts"]
---

Source: docs/adr/0021-no-prose-comments.md

## Decision

The coverage collector reads the Node version for its tool-pin check from the last version line of `node --version`, not from the first line, because a version manager on `PATH` may print other lines before the version. The reader stands in `src/gates/coverage/collector.ts` (`readNodeVersion` and `checkToolPins`), code that arrived with v0 ticket 72, whose ticket PR may not write this record, so this spec-kind PR writes it. The scope of this record is the one file that holds the code, because SUP-011 accepts only a file or a folder that exists. The entry below names the tool, its version, the behavior, what the collector does with it, what the code does and what would let the workaround go.

## A version manager may print other lines before the version of node --version

- **Tool and version:** Node 26 — the major pin `tools.node` = `"26"` in `.superman/ci/bootstrap.json`, provisioned in CI as Node 26.15.0 (`node-version: '26.15.0'` in `.github/workflows/ci.yml`) and measured locally on Node 26.5.0, whose `node --version` prints the single line `v26.5.0`.
- **Behavior:** a version manager on `PATH` may print lines before the version — install notices, download progress, warnings — so the first line of `node --version` is not guaranteed to be the version line.
- **What the collector does with it:** `checkToolPins` (`src/gates/coverage/collector.ts:305-317`) scans every line of the `node --version` output for a bare version line and takes the last one (`src/gates/coverage/collector.ts:307`), then accepts the reported full version or its major against the pin and fails closed with "Coverage node pin mismatch" when no version line exists or neither matches (`src/gates/coverage/collector.ts:308`).
- **What the code does:** `readNodeVersion` (`src/gates/coverage/collector.ts:288-291`) runs `node --version` through `execText` with the sanitized tool environment and returns the whole output for `checkToolPins` to scan.
- **What would let it go:** a Node distribution and version managers that always print exactly one line for `node --version`, or a pin check that reads the version from a file instead of the command output.
