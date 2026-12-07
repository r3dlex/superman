# 39: Raise CI receipt artifact size ceiling for merge-ready and audit

**What to build:** Allow `superman merge-ready` and `superman audit` to read legitimate CI receipt artifacts up to 32 MiB (`33554432` bytes) instead of failing closed at 2 MiB as a tool error, so historical full-scope `g6-slow` receipts (such as PR #27's 17.4 MiB receipt and PR #28's 9.8 MiB receipt) remain readable while still failing closed above 32 MiB.

**Blocked by:** None

**Status:** resolved

**Kind:** behavior

- [ ] `superman merge-ready` accepts valid CI receipts larger than 2 MiB (including 18 MiB receipts) up to and including 32 MiB (`33554432` bytes), and fails closed with exit code `2` when an artifact JSON file exceeds 32 MiB.
- [ ] `superman audit` accepts valid CI receipts larger than 2 MiB up to 32 MiB from merged PR artifacts (including historical PR #27 and PR #28 `g6-slow` receipts) and fails closed with exit code `2` when an artifact JSON file exceeds 32 MiB.
- [ ] Internal subdirectories inside a single-artifact download remain ignored even when they contain files larger than 32 MiB.
