# 181: G7 arms on skills-config presence; init writes config and lock atomically

**What to build:** Today G7 arms on `superman.lock.json` existing (`41be322:src/gates/directGates.ts:1183` `runG7Skills`) and then runs `skills verify --ci`, which fails when `superman.config.json` carries no skills key (`41be322:src/skills.ts:105-109` `requireSkillsConfig`); the umbrella lock is a stub with empty files. After this ticket, G7 arms when the skills config is present, not on lock-file existence alone; no "disable skills" switch is added; the complete implementation must make init write the config/lock pair atomically for readers — pending markers (`superman.config.json.tmp`, `superman.lock.json.tmp`, `superman.config.json.bak`) must be created before either final file changes, every reader must refuse an interrupted pair while any marker exists (including when the corresponding final file is absent), and init must recover a consistent pair — so no reader may observe a stub lock without a config (spec §5.3 *Skills presence arms G7*, §5.4 G7 row). This is the required behavior of the complete implementation, not a claim that a partial implementation already guards every read path. A repository that adopts no skills declares G7 `n/a` through the existing reviewed declaration path (`bootstrap.json` declarations), never a silent pass (decision D3).

**Why this ticket exists:** on the Deno-only adoption the stub lock arms G7 and `skills verify --ci` then fails on the missing skills config, so the gate fails structurally instead of producing its reviewed `n/a` ([deno-only-gate-decisions.md](../deno-only-gate-decisions.md), D3).

**Scope boundary:** `runG7Skills` and its config read in `src/gates/directGates.ts`, init's config/lock writes in `src/commands/init.ts`, the marker-first guards in every working-tree reader of the config/lock pair, including `loadConfig`, `loadLock`, `collectCoverage` (`src/gates/coverage/collector.ts`), `runStageG6Wrapper` (`src/gates/stageQuality.ts`), `readExistingLock`, and the G14/G15 gate scans, with refusal before final-file existence checks, and their tests. Unchanged: `skills verify`'s CI strictness when the config is present, and all protected paths.

Citations name `main` at `41be322`, because in this ticket's own PR G8 checks a citation without a commit against the changed tree.

**Blocked by:** none

**Status:** ready-for-agent

**Kind:** behavior

**Protected-path follow-up:** None.

- [ ] Red-first exported-function unit test of `runG7Skills` proves G7 arms on skills-config presence: a stub lock without a skills config no longer arms the gate, and a present config with a mismatched lock still fails `skills verify --ci`; red on base.
- [ ] Red-first test at the §16 Deno-only repository fixture seam: `superman gate ci` in a temporary repository whose lock exists but whose config carries no skills key exits with G7's reviewed declared `n/a` (reason in `bootstrap.json`), asserting exit code and receipt JSON, never a silent pass.
- [ ] Red-first init and reader tests prove the required behavior of the complete implementation: the config/lock pair must be atomic for readers, not one physical write; pending markers must exist before either final file changes; every working-tree reader of the config/lock pair, including `loadConfig`, `loadLock`, `collectCoverage`, `runStageG6Wrapper`, `readExistingLock`, and the G14/G15 gate scans, must refuse interrupted pairs before checking whether the final files exist; tests must cover absent final files with pending markers, including `collectCoverage` with absent `superman.config.json` and `runStageG6Wrapper` with absent `superman.lock.json`; and init must recover a consistent pair, so an interrupted write never leaves a config without its lock or a lock without its config visible to any reader.
- [ ] G9 red–green replay fails on the approved base and passes on the candidate, and all mutants on the changed lines are killed.
- [ ] Zero new prose comments are introduced (G13 passes cleanly) and no protected path is modified.
- [ ] `superman gate pre-commit` passes cleanly.
