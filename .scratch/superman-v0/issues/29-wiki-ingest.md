# 29: wiki-ingest and the ship handoff

**Milestone:** M7c, IN v0 **(M1 amendment 4)**

**What to build:** Canonical ≤100-line `wiki-ingest` in Pocock's format, explicitly called by ≤150-line ship after each ticket (spec §6.1/§6.4). Candidate-first promotion, provenance, exact links/index and a verified PR log stay in that ticket PR; open a draft first if necessary. Judgment is skill text, deterministic checks remain the CLI.

**Blocked by:** spec/superman-v0-wiki-gate-activate

**Status:** ready-for-agent

**Kind:** behavior

**Protected-path follow-up:** `spec/superman-v0-wiki-skills` (adopted): the reviewed draft-first `ship`→`wiki-ingest` handoff and catalog/config/lock contract (one shared skill tree, no Pocock edits, unchanged SUP-004 budgets `wiki-ingest` ≤100 / `ship` ≤150) are recorded in spec §5.6, §6.1 and §6.4. Concrete `wiki-ingest` and updated `ship` hashes and overlay registration enter `superman.config.json` (`skills.overlay`), `superman.lock.json`, and the catalogs (`.claude-plugin/marketplace.json` and `.agents/plugins/marketplace.json` after ticket 10 and `spec/superman-v0-harness-catalogs`) via the G4-permitted protected follow-up `spec/superman-v0-wiki-skills-activate` **after** ticket 29 (ticket 09 has merged at `e50205f` and `spec/superman-v0-overlay-catalog` has merged at `bf40bed`; remaining prerequisites are ticket 10 / `spec/superman-v0-harness-catalogs`, ticket 28, and G12 activation via `spec/superman-v0-wiki-gate-activate`), never on a ticket PR. **Live G4↔G7 atomic-landing blocker:** PR #39 (`44cf14b`) wired live G7 (`skills verify --ci`) on every PR and narrowed `superman.config.json` `skills.overlay` to `["ship", "adr-rule"]`, where `src/skills-policy.ts` rejects any overlay skill file or lock entry not declared in `superman.config.json` (`skills.overlay`) and any mismatch between canonical `skills/**` and `superman.lock.json`; meanwhile G4 (`.superman/deno-bootstrap/pr-policy.ts`) forbids `ticket/*` from editing `superman.config.json`/`superman.lock.json`/catalogs and forbids `spec/*` from editing `skills/**`. Landing canonical `skills/wiki-ingest/SKILL.md` and updated `skills/ship/SKILL.md` therefore requires a Gate 1 policy resolution before/with activation (either authorizing atomic `spec/*` landing of canonical `skills/**` alongside `superman.config.json`/`superman.lock.json`/catalogs without relaxing G4 on `ticket/*`, or scoping ticket 29's `ticket/*` PR to tests, fixtures and verifier proof while canonical `skills/**` and `superman.config.json`/`superman.lock.json`/catalogs activate atomically in the reviewed follow-up — never waiving G4 or G7). All four harnesses (Claude Code, Codex, OpenCode and GitHub Copilot CLI) are already required by §12.1, while the `VERIFY` manifest/discovery/`disable-model-invocation: true`/handoff smokes for Codex, OpenCode and Copilot CLI remain open activation blockers.

- [ ] Frontmatter sets name/description/disable-model-invocation: true; five-name SUP-004 individual/total budgets pass and an over-budget fixture fails.
- [ ] A ticket walkthrough writes a candidate before promotion, retains source/ticket provenance in the wiki, updates index/log and removes the promoted candidate; unresolved candidates stay explicitly pending. No duplicate memory body or second publication PR.
- [ ] No useful memory yields a considered no-promotion log outcome, not fabricated content. Stale/conflicting sources are rechecked/reported; raw/policy/secrets/personal data remain off-limits.
- [ ] Ship uses the same draft PR number, runs G12/final pre-pr before review and pushes the final head under verified bot authority; no future merge identities, approval, merge or direct main write.
- [ ] Packed/harness smoke fixtures resolve the installed skill handoff; no assumption that user-only skills auto-trigger.
- [ ] **(2026-11-08)** This PR replaces every today-step that `wiki-ingest` takes over in [WORKFLOW.md](../../../WORKFLOW.md#the-three-flows)'s three flows. Once every step of a flow runs through superman, that flow's superman diagram becomes the flow and today's is deleted.

Start with a draft ticket PR containing one promotable and one unresolved candidate, then a no-promotion case.
