# 84: GitHub Copilot CLI Harness and Agent Plugins/Codex re-verification

**Milestone:** M10d

**What to build:** Add GitHub Copilot CLI as the fourth supported Harness through the canonical Agent Plugins root manifest and a repository Copilot CLI marketplace catalog, and re-prove Codex against that root manifest replacing the historical no-root-manifest evidence. Copilot CLI consumes the same root `plugin.json` and flat `skills/` tree; the repository carries a `.github/plugin/marketplace.json` catalog exposing `superman@superman`, and `superman skills sync --harness copilot` writes or registers the project's applicable skill configuration/copy fallback. Live verification shows installation, skill discovery and version agreement from both the repository and an extracted fixture release tree; no claims are made for VS Code Copilot, Copilot app or cloud coding agent surfaces.

**Blocked by:** 80, 81

**Status:** resolved

**Kind:** behavior

**Order (2026-12-23):** ticket 129 moves `src/harness.ts` and `src/skills.ts`. This ticket runs before or after it, not at the same time.

**Protected-path follow-up:** `spec/superman-v0-copilot-catalog` — after implementation/fixtures, protect/register/verify the committed `.github/plugin/marketplace.json` and any protected catalog registration in policy/fixtures, record the verified Copilot CLI surface/evidence and update §12.1's Codex root-manifest precedence verified facts and VERIFY items. The follow-up also records the fourth-Harness results without claiming unverified Copilot surfaces.

- [ ] `.github/plugin/marketplace.json` identifies the `superman` marketplace and `superman` plugin with the canonical source, and installation through the installed GitHub Copilot CLI resolves the plugin and exposes `adr-rule` and `ship` from the root `skills/` tree with the canonical release version; invalid/mismatched catalog metadata fails validation.
- [ ] `superman skills sync --harness copilot` is implemented with the existing sync/skills behavior, preserves byte-stable/refusal semantics and uses the checked copy fallback only when the Harness cannot pin the plugin; Claude remains the default and existing harnesses keep their behavior.
- [ ] The `chore/skills-*` path-policy catalog allowlist includes `.github/plugin/marketplace.json` with positive/negative tests matching §5.4 and WORKFLOW.md, so later catalog updates can land through chore PRs; existing entries and refusal behavior are unchanged.
- [ ] Live evidence against a named installed Copilot CLI version proves install, marketplace registration, skill discovery and `--version`/manifest agreement from the repo and extracted release fixture; negative fixtures cover missing root manifest, wrong marketplace name/source, missing skill and drifted version. No unsupported Copilot surface is claimed.
- [ ] Codex is re-verified end-to-end with the root Agent Plugins manifest present: precedence, install, skill discovery, version and native marketplace behavior match the updated contract; fixture and live evidence replace the old no-root-manifest assumption in §12.1's VERIFY list.
- [ ] Applicable quality gates, behavior replay, Archgate checks and zero-prose-comment rules pass using existing public process/fixture seams; the named follow-up owns catalog protection/registration and verified-fact updates.
