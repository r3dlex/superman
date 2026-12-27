# 145: G7 arms on skills-config presence; init writes config and lock atomically

**What to build:** Today G7 arms on `superman.lock.json` existing (`079f322:src/gates/directGates.ts` runG7Skills) and then runs `skills verify --ci`, which fails when `superman.config.json` carries no skills key (`079f322:src/skills.ts` runSkillsVerify, requireSkillsConfig); the umbrella lock is a stub with empty files. After this ticket, G7 arms when the skills config is present, not on lock-file existence alone; no "disable skills" switch is added; init writes the skills config and the lock atomically, so a stub lock without a config cannot exist (spec §5.3 *Skills presence arms G7*, §5.4 G7 row). A repository that adopts no skills declares G7 `n/a` through the existing reviewed declaration path (`bootstrap.json` declarations), never a silent pass (decision D3).

**Why this ticket exists:** on the Deno-only adoption the stub lock arms G7 and `skills verify --ci` then fails on the missing skills config, so the gate fails structurally instead of producing its reviewed `n/a` ([deno-only-gate-decisions.md](../deno-only-gate-decisions.md), D3).

**Scope boundary:** `runG7Skills` in `src/gates/directGates.ts`, the arming read in `src/skills.ts`, init's config/lock writes in `src/commands/init.ts`, and their tests. Unchanged: `skills verify`'s CI strictness when the config is present, and all protected paths.

Citations name `main` at `079f322`, because in this ticket's own PR G8 checks a citation without a commit against the changed tree.

**Blocked by:** none

**Status:** ready-for-agent

**Kind:** behavior

**Protected-path follow-up:** None.

- [ ] Red-first exported-function unit test of `runG7Skills` proves G7 arms on skills-config presence: a stub lock without a skills config no longer arms the gate, and a present config with a mismatched lock still fails `skills verify --ci`; red on base.
- [ ] Red-first test at the §16 Deno-only repository fixture seam: `superman gate ci` in a temporary repository whose lock exists but whose config carries no skills key exits with G7's reviewed declared `n/a` (reason in `bootstrap.json`), asserting exit code and receipt JSON, never a silent pass.
- [ ] Red-first init test proves the skills config and the lock are written atomically: an interrupted write leaves neither a config without its lock nor a lock without its config.
- [ ] G9 red–green replay fails on the approved base and passes on the candidate, and all mutants on the changed lines are killed.
- [ ] Zero new prose comments are introduced (G13 passes cleanly) and no protected path is modified.
- [ ] `superman gate pre-commit` passes cleanly.
