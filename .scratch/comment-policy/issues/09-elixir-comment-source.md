# 09: Elixir comment source

**What to build:** A repository that holds Elixir declares Elixir's own tokenizer as its comment source, and G13 counts its prose comments from it: the compiler's parser with comments, which needs Elixir 1.13 or later. The adapter turns the tool's output into the path, line, column and text of every comment and leaves the count, the directive match and the ratchet to G13 (spec *Comment sources* and *Other languages*; stories 35 and 37). `research.md`, section 4, holds what correct lexing must handle.

**Blocked by:** 06

**Status:** resolved

**Kind:** behavior

**Protected-path follow-up:** `spec/superman-v0-engine-ci` provisions the pinned Elixir toolchain on the Linux-arm64 leg for the mutation engine; a spec-kind PR adds this source's real-tool process test on that leg.

- [ ] A `#` comment on its own line and one at the end of a line of code are each reported with their line, column and text.
- [ ] A `#` inside a string, a heredoc and a sigil is no comment. `@doc` and `@moduledoc` values are strings and are not reported.
- [ ] A hashbang line is no comment.
- [ ] An Elixir older than 1.13 fails G13 and is never a pass.
- [ ] The adapter is tested in-process against a fake executable that replays output recorded from the real tool, and the recording names the tool version it came from.
- [ ] The source's canary passes on the recorded output and fails when a comment is dropped from it.
- [ ] A missing toolchain fails G13 as a missing tool.

Start with one recorded Elixir file that holds every comment form above.
