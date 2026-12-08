# 30: wiki-lint and nightly knowledge-only PRs

**Milestone:** M7c, IN v0 **(M1 amendment 4)**

**What to build:** ≤80-line explicit `wiki-lint` skill and a separately restricted existing-self-hosted nightly agent template consuming uncached G12/freshness reports (spec §6.5/§8). It may propose `chore/wiki-*` PRs limited to wiki/candidate/log content, never merge. Deterministic validation remains unprivileged and never calls a model; no new VM/App/controller platform is part of this ticket.

**Blocked by:** 29, 24, spec/superman-v0-wiki-skills, spec/superman-v0-wiki-skills-activate

**Status:** blocked

**Kind:** behavior

**Protected-path follow-up:** `spec/superman-v0-wiki-maintenance` (adopted): the reviewed nightly maintenance contract and its explicit activation blockers are recorded in spec §6.5, §8 and §5.4. `superman.config.json` (`skills.overlay`), `superman.lock.json`, the catalogs (`.claude-plugin/marketplace.json`, `.agents/plugins/marketplace.json`), and the reviewed runner/workflow activate via `spec/superman-v0-wiki-maintenance-activate` only after André supplies approved bot/model credential **references**, harness/model selection, scheduling setup and §8's actual restricted existing self-hosted environment/tool/access identities. **Live G4↔G7 atomic-landing blocker:** PR #39 (`44cf14b`) wired live G7 (`skills verify --ci`) on every PR and narrowed `superman.config.json` `skills.overlay` to `["ship", "adr-rule"]`, where `src/skills-policy.ts` rejects any overlay skill file or lock entry not declared in `superman.config.json` (`skills.overlay`) and any mismatch between canonical `skills/**` and `superman.lock.json`; meanwhile G4 (`.superman/deno-bootstrap/pr-policy.ts`) forbids `ticket/*` from editing `superman.config.json`/`superman.lock.json`/catalogs and forbids `spec/*` from editing `skills/**`. Landing canonical `skills/wiki-lint/SKILL.md` therefore requires a Gate 1 policy resolution before/with activation (either authorizing atomic `spec/*` landing of canonical `skills/**` alongside `superman.config.json`/`superman.lock.json`/catalogs without relaxing G4 on `ticket/*`, or scoping ticket 30's `ticket/*` PR to tests, fixtures and verifier proof while canonical `skills/wiki-lint/SKILL.md` and `superman.config.json`/`superman.lock.json`/catalogs/workflow activate atomically in the reviewed follow-up — never waiving G4 or G7). Available image or native-host inventory must be factual; missing relevant facts/authority block, not a simulated nightly success, hosted substitution or new disposable-VM prerequisite. PR jobs/cache writers never gain maintenance credentials.

- [ ] Canonical Pocock-format frontmatter and SUP-004 budgets pass; invocation is explicit, not model auto-triggering.
- [ ] Expired knowledge triggers source review, not blind timestamp renewal. Ambiguity/code/policy/raw-import findings are reported as separate planned work, not edited in a maintenance PR.
- [ ] Fake forge/model process fixtures prove only wiki/candidates/log are written, a draft obtains its real PR number and G12 runs before review; no approval/merge/direct-main operation exists.
- [ ] Human exact-head approval and all applicable gates remain required; G9 code replay is n/a for wiki-only chores, never falsely passed. An attempted lock/code/raw/policy/workflow change is rejected.
- [ ] No project/PR execution receives bot/model credentials; missing authority/runner fails visibly. Live scheduling evidence is recorded before first usable release.
- [ ] Maintenance uses an operator-approved restricted existing self-hosted profile, with actual credential/access separation from PR/project execution and cache writers/uploaders before activation. Only its reviewed agent/skill receives bounded bot/model authority. Receipts identify real runtime/environment/tool/profile inputs and persistent-host limits; job/label/Environment names alone prove no separation. Missing relevant evidence blocks; no VM lifecycle attestation, hosted fallback or relaxed G12/approval is introduced.
- [ ] Superman-owned maintenance operations execute on Deno with reviewed runtime/config/capability/asset identities; external agent/model tools keep independently provisioned runtimes. Runtime permissions do not establish bot authority, worker isolation or a passing scheduled run. All existing human/credential/profile activation blockers remain.
- [ ] **(2026-11-08)** This PR replaces every today-step that `wiki-lint` takes over in [WORKFLOW.md](../../../WORKFLOW.md#the-three-flows)'s three flows. Once every step of a flow runs through superman, that flow's superman diagram becomes the flow and today's is deleted.

Start with a stale-page report and an attempted raw-source repair; only a knowledge-only proposal may proceed.
