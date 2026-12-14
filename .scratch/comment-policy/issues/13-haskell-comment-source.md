# 13: Haskell comment source

**What to build:** A repository that holds Haskell declares Haskell's own tokenizer as its comment source, and G13 counts its prose comments from it: the GHC parser's comments, which needs GHC or its parser library. The adapter turns the tool's output into the path, line, column and text of every comment and leaves the count, the directive match and the ratchet to G13 (spec *Comment sources* and *Other languages*; stories 35 and 37). `research.md`, section 6.3, holds what correct lexing must handle.

**Blocked by:** 06

**Status:** resolved

**Kind:** behavior

**Protected-path follow-up:** A spec-kind PR provisions a pinned GHC on a CI leg and adds this source's real-tool process test there.

- [ ] A `--` comment, a nested `{- -}` comment and a Haddock comment are each reported with their line, column and text.
- [ ] `--` inside a string and inside a quasi-quote is no comment. An operator that starts with `--` is no comment.
- [ ] **VERIFY** before starting what the GHC parser returns for a pragma, which shares the comment lexeme, and for a literate file; state both in the PR. A pragma that a pinned tool reads is a tool directive only when the directive list names it.
- [ ] The adapter is tested in-process against a fake executable that replays output recorded from the real tool, and the recording names the tool version it came from.
- [ ] The source's canary passes on the recorded output and fails when a comment is dropped from it.
- [ ] A missing toolchain fails G13 as a missing tool.

Start with one recorded Haskell file that holds every comment form above.
