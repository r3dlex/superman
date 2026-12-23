---
id: WRK-029
title: The init integration suite enables extensions.worktreeConfig to isolate repo-local core.hooksPath tests from Git's --worktree fallback
domain: workaround
rules: false
files: ["test/init.complete.test.ts"]
---

Source: docs/adr/0021-no-prose-comments.md

## Decision

`test/init.complete.test.ts` drives `superman init` against real temporary Git repositories via `nodeHost()`. In Git, `git config --worktree` falls back to reading `.git/config` (the `--local` file) unless `extensions.worktreeConfig` is enabled. Because `hooksPathConflict` (`src/commands/init.ts`) checks `--local` before `--worktree` and both refusal messages contain `"core.hooksPath is <value>"`, testing the `--local` conflict branch without enabling `extensions.worktreeConfig` allows `--worktree` to mask the `--local` branch. This explains why `"a foreign repo-local hooksPath is refused and never reset"` sets `extensions.worktreeConfig` to `true` before writing `--local core.hooksPath`. The entry below names the tool, its version, the behavior, what the code does and what would let the workaround go.

## Git config --worktree falls back to --local when extensions.worktreeConfig is disabled

- **Tool and version:** Git (unpinned host tool; superman does not pin `git`; verified via `git config --help` on `git version 2.54.0 (Apple Git-157)` on 2026-12-19).
- **Behavior:** As documented by `git-config(1)`: `--worktree` reads from `$GIT_DIR/config.worktree` only when `extensions.worktreeConfig` is enabled; otherwise `--worktree` behaves identically to `--local`. Consequently, in a default repository where only `--local core.hooksPath` is set, `git config --worktree --get core.hooksPath` also returns the local value. Because `"worktree core.hooksPath is .git/hooks"` still matches `.toContain("core.hooksPath is .git/hooks")`, a mutant or regression removing the `--local` check in `src/commands/init.ts:hooksPathConflict` would still fail via `--worktree` unless the two scopes are separated.
- **What the code does:** `"a foreign repo-local hooksPath is refused and never reset"` runs `git(cwd, "config", "extensions.worktreeConfig", "true")` before `git(cwd, "config", "--local", "core.hooksPath", ".git/hooks")` so `--worktree` reads an empty worktree config and only the `--local` branch can produce the refusal.
- **What would let it go:** asserting the exact non-worktree refusal prefix (`"init: core.hooksPath is .git/hooks"`) or a Git version that stops aliasing `--worktree` to `--local`.
