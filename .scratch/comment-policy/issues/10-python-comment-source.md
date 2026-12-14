# 10: Python comment source

**What to build:** A repository that holds Python declares Python's own tokenizer as its comment source, and G13 counts its prose comments from it: the standard library tokenizer. The adapter turns the tool's output into the path, line, column and text of every comment and leaves the count, the directive match and the ratchet to G13 (spec *Comment sources* and *Other languages*; stories 35 and 37). `research.md`, section 6.2, holds what correct lexing must handle.

**Blocked by:** 06

**Status:** resolved

**Kind:** behavior

**Protected-path follow-up:** A spec-kind PR provisions a pinned Python on a CI leg and adds this source's real-tool process test there.

- [ ] A `#` comment on its own line and one at the end of a line of code are each reported with their line, column and text.
- [ ] A `#` inside a string is no comment. A docstring is a string and is not reported.
- [ ] A hashbang line is no comment. An encoding declaration is a prose comment unless the directive list names it at its position.
- [ ] The adapter is tested in-process against a fake executable that replays output recorded from the real tool, and the recording names the tool version it came from.
- [ ] The source's canary passes on the recorded output and fails when a comment is dropped from it.
- [ ] A missing toolchain fails G13 as a missing tool.

Start with one recorded Python file that holds every comment form above.
