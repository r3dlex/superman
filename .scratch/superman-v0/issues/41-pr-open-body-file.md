# 41: Add `--body-file <path>` support to `superman pr open`

**Milestone:** M5

**What to build:** Add an optional `--body-file <path>` flag to `superman pr open <ticket> [--draft] [--body-file <path>]` so agents and operators can supply a composed Markdown PR body file instead of seeding `gh pr create` only from the ticket file, while keeping the ticket-seeded body default when `--body-file` is omitted, validating the body file fail-closed before any remote mutation or push, and preserving existing PR reuse behavior.

**Blocked by:** None

**Status:** resolved

**Kind:** behavior

**Protected-path follow-up:** None.

- [ ] `superman pr open <ticket> [--draft] [--body-file <path>]` accepts `--body-file <path>` in any argument order alongside `<ticket>` and `--draft`, updates the CLI usage string, and exits `2` with the usage string when `--body-file` is missing a value, given an empty or flag-like (`-...`) value, duplicated, or paired with unknown flags.
- [ ] When `--body-file <path>` is provided, `superman pr open` resolves `<path>` relative to `cwd` (supporting both relative and absolute paths), inspects it with `lstatSync` to refuse missing, unreadable, symlink, or non-regular paths (including directories) and empty or whitespace-only files with a clear one-line exit `1` refusal before running any `git push` or `gh` command.
- [ ] When creating a new PR with `--body-file <path>`, `superman pr open` passes the validated UTF-8 file content to `gh pr create --body` while preserving the ticket heading as `--title`; when `--body-file` is omitted, `gh pr create --body` continues to receive the ticket file content from `HEAD`.
- [ ] When an open PR already exists for the ticket branch, `superman pr open` validates `--body-file <path>` fail-closed before pushing and keeps existing PR reuse and draft-to-ready behavior intact without creating a second PR.
