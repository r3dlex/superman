---
id: WRK-032
title: The skills integration suite models Claude Code 2.1.334 git-subdir stripped plugin caches alongside configured Pocock skills
domain: workaround
rules: false
files: ["test/skills.test.ts"]
---

Source: docs/adr/0021-no-prose-comments.md

## Decision

`test/skills.test.ts` exercises `superman skills verify` end-to-end against temporary plugin caches modeled on Claude Code's `git-subdir` marketplace installer (paired with `WRK-030` for `test/skills-policy.test.ts`). Claude Code is an unpinned external agent harness whose `git-subdir` installer unpacks the entire upstream `skills/` subtree stripped of its leading `skills/` prefix — including unconfigured sibling directories — while auto-discovering root plugin manifests such as `.claude-plugin/plugin.json` placed at `installPath` (C38). This explains why `TWELVE_SKILLS` pins the configured skill subset against `mattpocock/skills@59db609eb1e18aaf59b63284d0e52255aff0c63c` and why `createPluginCache` populates unconfigured upstream siblings (`ask-matt`, `implement-spec`) alongside configured skills in `test/skills.test.ts`. The entry below names the tool, its measured version, the behavior, what the code does and what would let the workaround go.

## Claude Code 2.1.334 git-subdir cache layout in end-to-end skills verify tests

- **Tool and version:** Claude Code `2.1.334` (unpinned external agent harness; verified against `mattpocock/skills@59db609eb1e18aaf59b63284d0e52255aff0c63c`, C38).
- **Behavior:** As recorded in `WRK-030`, when Claude Code installs a marketplace plugin declared with `source: "git-subdir"` and `path: "skills"`, it unpacks the whole upstream `skills/` directory stripped of its leading `skills/` prefix into `installPath`, including unconfigured upstream sibling skills (`engineering/ask-matt`, `engineering/implement-spec`), while auto-discovering root plugin components such as `.claude-plugin/plugin.json` if injected into `installPath`.
- **What the code does:** `TWELVE_SKILLS` defines the 12 configured Pocock flow skills verified against `mattpocock/skills@59db609eb1e18aaf59b63284d0e52255aff0c63c` and Claude Code `2.1.334`, and `createPluginCache` builds a stripped `git-subdir` cache containing both the configured skills and unconfigured upstream siblings. End-to-end `skills verify` cases assert that an unmodified stripped cache passes with zero warnings even under `onDrift: "fail"`, that injecting `.claude-plugin/plugin.json` fails under `onDrift: "fail"`, and that a 1-byte cache edit or `installed_plugins.json` SHA drift triggers the expected `onDrift: "warn"` or `onDrift: "fail"` behavior.
- **What would let it go:** a Claude Code plugin installer that isolates only configured skill paths into `installPath` and disables implicit root component discovery when a marketplace entry declares no root components.
