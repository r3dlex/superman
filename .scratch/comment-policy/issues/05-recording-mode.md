# 05: Recording mode writes the baseline file

**What to build:** A maintainer runs G13 in recording mode and gets a baseline file in which every count equals a fresh measurement, with the scope patterns, the directive list and any existing decision field kept as they were (leaving any new spec-kind decision citation to the PR), to propose in a spec-kind PR. An adopting repository takes up the ratchet this way without counting by hand (spec *Recording mode*; stories 16 and 49). How the mode is invoked is decided here. **VERIFY** before starting whether a new command or flag needs the v0 spec's command table amended first.

**Blocked by:** 03

**Status:** resolved

**Kind:** behavior

**Protected-path follow-up:** None.

- [ ] On a fixture repository with prose comments and no recorded baselines, recording mode writes each file's measured count, and `superman gate pre-pr` then passes G13.
- [ ] It keeps the scope patterns, the directive list and any existing decision field unchanged, without inventing a decision citation.
- [ ] It drops the entry of a file that is no longer tracked and of a file whose count is zero.
- [ ] It writes nothing and fails when a comment source fails or a file cannot be reconciled.
- [ ] Run twice without a change in between, it writes the same bytes.

Start with one file that holds two prose comments and no baseline.
