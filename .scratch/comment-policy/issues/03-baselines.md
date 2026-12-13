# 03: Baselines: a file may not exceed its recorded count

**What to build:** G13 holds each file to its baseline. It reads the recorded counts from the baseline file and compares each with a fresh measurement: a file passes only when its count equals its baseline, so a new prose comment fails and so does a baseline that sits above the truth. A file the baseline file does not list has a baseline of zero. G13 reads the baseline file in the format the Archgate rule reads (spec *Policy, shared by both mechanisms* and *Ratchet duties*; stories 12, 13 and 19).

**Blocked by:** 02

**Status:** resolved

**Kind:** behavior

**Protected-path follow-up:** None.

- [ ] A file whose count equals its baseline passes. A file whose count is above its baseline fails, and the finding names the file, the measured count and the baseline.
- [ ] A file whose count is below its baseline fails in the same way.
- [ ] A file the baseline file does not list fails on its first prose comment, and the finding names each one's line.
- [ ] A baseline for a file that is no longer tracked fails G13.
- [ ] A baseline file with a duplicate path or with a count that is not a positive integer fails G13.
- [ ] `superman gate pre-commit` compares the staged content of each staged file with the staged baseline file.
- [ ] One fixture baseline file is accepted by both the Archgate rule's tests and G13's.

Start with a listed file one prose comment above its baseline.
