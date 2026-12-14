# 12: Rust comment source

**What to build:** A repository that holds Rust declares a recorded script implementing rustc's token rules as its comment source, guarded on `rustc` on PATH, and G13 counts its prose comments from it because the compiler's lexer is not usable outside the compiler. The adapter turns the script's output into the path, line, column and text of every comment and leaves the count, the directive match and the ratchet to G13 (spec *Comment sources* and *Other languages*; stories 35 and 37). `research.md`, section 5, holds what correct lexing must handle.

**Blocked by:** 06

**Status:** resolved

**Kind:** behavior

**Protected-path follow-up:** `spec/superman-v0-engine-ci` provisions the pinned Rust toolchain for the mutation engine; a spec-kind PR adds this source's real-tool process test on that leg.

- [ ] A `//` comment, a nested block comment and the `///`, `//!`, `/** */` and `/*! */` documentation comments are each reported with their line, column and text.
- [ ] `//` inside a string and a raw string is no comment. A hashbang line is no comment.
- [x] Verified on rustc 1.100.1 that the compiler's lexer is not usable outside the compiler (no stable token mode, `-Zunpretty` reflows source, no `rustc_lexer` in the sysroot); the recorded token-rule script landed through the spec-kind amendment `spec/comment-policy-rust-source`.
- [ ] The adapter is tested in-process against a fake executable that replays output recorded from the real tool, and the recording names the tool version it came from.
- [ ] The source's canary passes on the recorded output and fails when a comment is dropped from it.
- [ ] A missing toolchain fails G13 as a missing tool.

Start with one recorded Rust file that holds every comment form above.
