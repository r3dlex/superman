# 14: Recording mode is its own command

**What to build:** A maintainer writes the baseline file with `superman comments record`, and `superman gate` no longer writes it, so that a gate command only judges. The command records what ticket 05's flag `--record-comments` recorded and refuses what it refused, and the flag is gone from `superman gate` (spec *Recording mode*; C25, C28; story 49).

**Blocked by:** 05, spec/superman-v0-comments-record

**Status:** blocked

**Kind:** behavior

**Protected-path follow-up:** None.

- [ ] On a fixture repository with prose comments and no recorded baselines, `superman comments record` writes each file's measured count, and `superman gate pre-pr` then passes G13.
- [ ] It keeps the scope patterns, the directive list and any existing decision field unchanged, drops the entry of a file that is no longer tracked and of a file whose count is zero, and writes the same bytes when it runs twice without a change in between.
- [ ] It writes nothing and exits non-zero when a comment source fails, when a file cannot be reconciled, or when the baseline path is not a regular file.
- [ ] Every test that drove ticket 05's recording mode through `superman gate … --record-comments` drives it through `superman comments record` and passes.
- [ ] `superman gate pre-commit`, `pre-pr`, `ci` and `nightly` refuse `--record-comments` as they refuse any unknown flag, and the usage line names `comments record` and no longer names the flag.
- [ ] No stage of `superman gate` writes the baseline file.

Start with one file that holds two prose comments and no baseline, recorded by the command.
