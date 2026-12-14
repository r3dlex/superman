# 06: Declared comment sources per language

**What to build:** An adopting repository declares in protected config one comment source for each language scope, or the language `n/a` with a reason. G13 fails on a language the repository holds with neither; a repository holds a language when it tracks a file with one of that language's extensions inside the scope. An external comment source runs behind the exec seam through one adapter contract that returns the path, line, column and text of every comment. On every run G13 proves each external source with a canary, needs a result for every file it handed over, and records a missing tool as a tool failure. The directive list takes entries for any declared language. This ticket builds the seam against a fake external source; tickets 09 to 13 add the real ones (spec *Declared per language*, *Comment sources* and *Control*; stories 11, 35, 36, 38 and 39).

**Blocked by:** 03

**Status:** resolved

**Kind:** behavior

**Protected-path follow-up:** None.

- [ ] A fixture repository that tracks a file of a supported language with no declaration for it fails G13, and the finding names the language. Declaring a comment source, or `n/a` with a reason, satisfies it. `n/a` with an empty reason fails.
- [ ] A language whose every tracked file sits outside the scope needs no declaration.
- [ ] A fake source that reports anything but the known set for the canary fails G13. So does one that gives no result for a file it was handed.
- [ ] A declared source that is missing from `PATH` fails G13 as a missing tool, never as `n/a` or a pass.
- [ ] The fake source's comments are counted, matched against the directive list for its language and held to their baselines exactly as the built-in scanners' are. A directive that the repository added to the list passes, while an inline suppression is refused in the directive list and always counted as a prose comment (story 10).
- [ ] The receipt names, for each language scope, the source that read it, or `n/a` with its reason.

Start with the undeclared-language fixture, then the canary.
