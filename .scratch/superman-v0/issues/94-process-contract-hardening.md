# 94: Harden tracker status vocabulary and PR body enforcement

**What to build:** Make `Status:` use the documented four-value vocabulary (`blocked`, `ready-for-agent`, `resolved`, `post-v0`) only — reject legacy `open` in `next`, `claim` and GC09 derived-readiness checks — and enforce the concise PR body template on both paths that propose a PR: `superman pr open --body-file` refuses a body missing any of `## Summary`, `## Agent's choices for review`, `## Evidence`, `## Merge Danger`, `## Rule conflict` or with an empty required section, and CI G8 fails closed when the GitHub `pull_request` event body omits one. Heading-shaped lines inside fenced code blocks or HTML comments do not satisfy a section, and subheadings inside a section do not end it early.

**Blocked by:** None

**Status:** resolved

**Kind:** behavior

**Protected-path follow-up:** None.

- [x] `next`, `claim` and GC09 reject `Status: open` while still accepting `blocked`, `ready-for-agent`, `resolved` and `post-v0`; no test or ticket fixture depends on `open`.
- [x] `superman pr open <ticket> --body-file <path>` refuses a body missing a required section or whose section is empty before any push or `gh` call, naming every missing section; a complete template body opens normally.
- [x] CI G8 reads the `pull_request` event body and fails closed with the missing section names when any required section is absent or empty; complete sections pass, and fenced headings do not count.
- [x] Local `gate pre-pr` without a pull-request event remains body-independent; a malformed event payload or missing event path fails closed when G8 body checking runs.
