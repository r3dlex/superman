# 149: Official Trivy linux-arm64 asset in the reviewed pins

**What to build:** `.superman/ci/tool-assets.json` today lists only linux-x64 and darwin-arm64 for trivy (archgate and deno have linux-arm64 entries), and spec §5.1 carried only a prose note. After this ticket, the official `trivy_0.77.0_Linux-ARM64.tar.gz` asset (sha256 fd74c0251b136a68532f1cdbe38c3a52c2da1b4f11b0b81f643babfbc36ca595, size 47708446) is added to the reviewed pins so the linux-arm64 leg runs G11 natively instead of delegating (spec §5.1 Trivy row, §8 *Biome and Trivy in CI*). Release age satisfies ADR 0022 (0.77.0 is far older than 24 hours) (decision D7).

**Why this ticket exists:** without a reviewed linux-arm64 Trivy asset the linux-arm64 leg can only delegate G11, so a native leg is impossible on that platform ([deno-only-gate-decisions.md](../deno-only-gate-decisions.md), D7).

**Scope boundary:** the reviewed pin catalog (`src/templates/lock.ts`) and the tool-assets render, plus their tests. Unchanged: every other tool's pins and assets, the candidate/accepted semantics, and all protected paths outside the reviewed pin update.

Citations name `main` at `079f322`, because in this ticket's own PR G8 checks a citation without a commit against the changed tree.

**Blocked by:** none

**Status:** ready-for-agent

**Kind:** behavior

**Protected-path follow-up:** None.

- [ ] Red-first test proves the reviewed pins carry the linux-arm64 trivy entry with the exact sha256 `fd74c0251b136a68532f1cdbe38c3a52c2da1b4f11b0b81f643babfbc36ca595` and size 47708446, and that the linux-arm64 leg runs G11 natively with no delegation declaration once the entry is accepted; red on base.
- [ ] The entry enters at `candidate` status per D5's semantics; accepted status and digest approval require human review in a spec PR, never auto-acceptance, and a required leg refuses a candidate.
- [ ] The existing linux-x64 and darwin-arm64 trivy entries and every other tool's pins are unchanged.
- [ ] G9 red–green replay fails on the approved base and passes on the candidate, and all mutants on the changed lines are killed.
- [ ] Zero new prose comments are introduced (G13 passes cleanly) and no protected path is modified outside the reviewed pin update this ticket owns.
- [ ] `superman gate pre-commit` passes cleanly.
