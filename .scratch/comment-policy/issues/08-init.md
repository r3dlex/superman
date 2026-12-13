# 08: `init` renders the instruction line and the G13 declaration

**What to build:** `superman init` gives a new repository the policy from its first commit. It renders the instruction line inside its `AGENTS.md` block, the G13 declaration with superman's own scanners for TypeScript, JavaScript, YAML and JSON, and a baseline file that lists no file. Nothing that `init` renders holds a prose comment, so the rendered repository passes G13. A maintainer declares every other language the repository holds (spec *`superman init`*; stories 6 and 48).

**Blocked by:** 06

**Status:** blocked

**Kind:** behavior

**Protected-path follow-up:** None. `AGENTS.md` is no protected path, so this ticket changes this repository's own copy.

- [ ] `superman init` on an empty repository writes the instruction line inside the `AGENTS.md` block, and the block stays within its 25 lines.
- [ ] It writes the G13 declaration for the four built-in languages and a baseline file that lists no file.
- [ ] `superman gate pre-pr` on the rendered repository passes G13, with every rendered file inside the scope.
- [ ] Running `init` again shows no diff.
- [ ] This repository's own `AGENTS.md` block is rendered again in the same PR, and the instruction line that sits outside the block today is removed.
- [ ] A rendered repository that then tracks a file of another supported language fails G13 until that language is declared.

Start with the instruction line in the rendered block.
