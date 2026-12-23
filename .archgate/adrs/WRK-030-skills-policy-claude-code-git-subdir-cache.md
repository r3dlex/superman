---
id: WRK-030
title: The skills-policy suite pins Claude Code 2.1.334 git-subdir stripped plugin cache layout and auto-discovered root components
domain: workaround
rules: false
files: ["test/skills-policy.test.ts"]
---

Source: docs/adr/0021-no-prose-comments.md

## Decision

`test/skills-policy.test.ts` tests `collectPluginCacheDrift` (`src/skills-policy.ts`) against the plugin cache layout produced by Claude Code when installing a marketplace plugin declared with `source: "git-subdir"` and `path: "skills"` (C38; paired with `WRK-032` for end-to-end `skills verify` fixtures in `test/skills.test.ts`). Claude Code is an unpinned external harness whose `git-subdir` installer unpacks the entire upstream `skills/` subtree stripped of its leading `skills/` prefix — including unconfigured sibling skills — while auto-discovering root plugin components if injected into `installPath`. This explains why cache drift checks in `test/skills-policy.test.ts` tolerate unconfigured sibling directories in the stripped layout while rejecting any injected root component or `skills/` directory. The entry below names the tool, its version, the behavior, what the code does and what would let the workaround go.

## Claude Code 2.1.334 git-subdir plugin cache unpacking and root component auto-discovery

- **Tool and version:** Claude Code `2.1.334` (unpinned external agent harness; verified against `mattpocock/skills@59db609eb1e18aaf59b63284d0e52255aff0c63c`, C38).
- **Behavior:** When Claude Code installs a marketplace plugin using `source: { source: "git-subdir", path: "skills", ... }` (recorded in `~/.claude/plugins/installed_plugins.json` v2 with `installPath` and `gitCommitSha`), it unpacks the upstream `skills/` directory directly into `installPath` with the leading `skills/` segment stripped (e.g. `engineering/tdd/SKILL.md` rather than `skills/engineering/tdd/SKILL.md`) and includes every sibling directory under upstream `skills/` — including skills superman does not configure or explicitly excludes (such as `engineering/ask-matt` and `engineering/implement-spec`). At the same time, Claude Code auto-discovers plugin manifests and executable components placed at the root of `installPath`: `.claude-plugin`, `hooks`, `agents`, `commands`, `.mcp.json`, and `.lsp.json`.
- **What the code does:** `test/skills-policy.test.ts` verifies that `collectPluginCacheDrift`: (1) accepts a stripped `git-subdir` cache containing the configured locked skills alongside unconfigured upstream siblings with zero warnings; (2) flags any extra or tampered file or nested `implement-spec` inside configured skill directories in deterministic sorted order; (3) rejects all six auto-discovered root components (`.claude-plugin`, `hooks`, `agents`, `commands`, `.mcp.json`, `.lsp.json`) whether added as directories, regular files, or symlinks; and (4) chooses stripped vs full `skills/` layout once per `installPath` and rejects a dropped `skills/` directory or symlink inside a stripped cache. (`WRK-032` records the paired end-to-end `skills verify` cache fixtures in `test/skills.test.ts`.)
- **What would let it go:** a Claude Code plugin installer that isolates only the configured skill paths into `installPath` and disables implicit root component discovery when a marketplace entry declares no root components.
