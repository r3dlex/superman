# 11: C# comment source

**What to build:** A repository that holds C# declares C#'s own tokenizer as its comment source, and G13 counts its prose comments from it: Roslyn syntax trivia, which needs the .NET SDK. The adapter turns the tool's output into the path, line, column and text of every comment and leaves the count, the directive match and the ratchet to G13 (spec *Comment sources* and *Other languages*; stories 35 and 37). `research.md`, section 6.1, holds what correct lexing must handle.

**Blocked by:** 06

**Status:** resolved

**Kind:** behavior

**Protected-path follow-up:** A spec-kind PR provisions a pinned .NET SDK on a CI leg and adds this source's real-tool process test there.

- [ ] A `//` comment, a block comment and a `///` documentation comment are each reported with their line, column and text.
- [ ] `//` inside a string, a verbatim string and a raw string literal is no comment. A preprocessor directive is not reported.
- [ ] **VERIFY** before starting how Roslyn is started from a command line without a network restore, and record it in the PR.
- [ ] The adapter is tested in-process against a fake executable that replays output recorded from the real tool, and the recording names the tool version it came from.
- [ ] The source's canary passes on the recorded output and fails when a comment is dropped from it.
- [ ] A missing toolchain fails G13 as a missing tool.

Start with one recorded C# file that holds every comment form above.
