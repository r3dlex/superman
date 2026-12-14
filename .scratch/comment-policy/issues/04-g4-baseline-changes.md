# 04: G4 lets a ticket PR lower, remove or move a baseline

**What to build:** G4 judges every change to the baseline file by PR kind. A ticket PR may lower a file's baseline, remove a file's baseline entry (when tightening an existing tracked file to zero, deleting the file, or renaming a file while clearing its prose comments; G13 enforces that every surviving unlisted file has count zero), and move a baseline with a file it renames. It may not add or raise a baseline, and it may not change the scope patterns, the directive list or the decision field. A spec-kind PR may change all of them, and a spec-kind PR that adds or raises a baseline cites a decision. What counts as a rename is decided here; the spec proposes Git's rename detection at its default similarity, so that a baseline cannot be carried to an unrelated new file (spec *Ratchet duties*; stories 12, 17 and 18).

**Blocked by:** 03

**Status:** resolved

**Kind:** behavior

**Protected-path follow-up:** None. ADR 0004 and the v0 spec's ratchet rules gain this permission in `spec/superman-v0-comment-gate`, which ticket 01 already waits for.

- [ ] A ticket PR that lowers a file's baseline passes G4. One that raises a baseline fails, and so does one that adds a baseline.
- [ ] A ticket PR that removes a file's baseline passes G4 whether the file is deleted, remains tracked (tightened to zero), or is renamed with all its prose comments cleared; G13 enforces that every surviving unlisted file has count zero.
- [ ] A ticket PR that renames a file and moves its baseline to the new path, unchanged or lowered, passes G4, and one that drops the baseline when clearing all prose comments from the renamed file also passes G4. Moving a baseline to a path that is not a rename of the old one fails.
- [ ] A ticket PR that changes a scope pattern, the directive list or the decision field fails.
- [ ] A spec-kind PR may add, raise, remove and move baselines and change the patterns and the directive list; adding or raising a baseline requires citing a decision, and G13 still fails a baseline that differs from the measured count.
- [ ] Each refusal names the file and the change that is not allowed.

Start with a ticket PR that raises one baseline, at the seam where G4's other ratchet rules are tested.
