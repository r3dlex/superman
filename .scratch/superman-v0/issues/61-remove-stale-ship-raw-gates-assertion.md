# 61: Remove stale raw-gates.ts assertion from overlay-skills test

**What to build:** Remove the obsolete `/raw-gates\.ts --stage pre-pr/u` assertion from `test/overlay-skills.test.ts` while retaining `/superman gate pre-pr/u` and every other overlay contract check. Ticket 06 and `spec/superman-v0-gate-ci` have already cut local pre-PR and CI gates over to `superman gate pre-pr` / `superman gate ci`, leaving `.superman/deno-bootstrap/raw-gates.ts --stage pre-pr` in `skills/ship/SKILL.md:49` as stale bootstrap sediment.

**Why this ticket is sequenced before `chore/skills-ship-prepr-cmd`:** G4 forbids `chore/skills-*` branches from modifying `test/**`, forbids `spec/*` branches from modifying `test/**`, and forbids `ticket/*` branches from modifying the protected path `superman.lock.json`, while G7 (`superman skills verify --ci`) requires `superman.lock.json` to match `skills/ship/SKILL.md` on every PR and G2 runs `test/overlay-skills.test.ts` on every PR. Removing the stale regex first in this `Kind: refactor` brought ticket keeps the entire test suite green on `main` (since `skills/ship/SKILL.md:49` already contains `superman gate pre-pr`) and unblocks `chore/skills-ship-prepr-cmd` to retire the stale bootstrap command and update `superman.lock.json` cleanly without waivers.

**Blocked by:** None

**Status:** resolved

**Kind:** refactor

- [ ] `test/overlay-skills.test.ts` drops only the obsolete `/raw-gates\.ts --stage pre-pr/u` assertion while keeping `/superman gate pre-pr/u` and all remaining `ship` / `adr-rule` assertions intact.
- [ ] No changes to `src/**`, `skills/**`, `superman.lock.json`, protected paths, or any other `.scratch/` file.
- [ ] Every commit passes `superman gate pre-commit`, and the head passes `superman gate pre-pr --base origin/main` (including G9 refactor replay keeping the test suite green at every commit).
