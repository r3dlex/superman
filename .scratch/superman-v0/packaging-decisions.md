# Packaging and versioning: decisions record

**Date:** December 2026. **Status:** decisions recorded through `grill-with-docs`, `to-spec` and `to-tickets`; not implementation. The spec-kind PR on `spec/superman-v0-semver-packaging` records them, amends [spec §12](spec.md#12-distribution) and related sections, adds required Gates G14/G15, adds [tickets 80–85](issues/) (approved as 79–84 and renumbered for a taken claim; see the renumbering note), amends [ticket 11](issues/11-trusted-npm-release.md), and adds ADRs 0024–0027.

This file records André's packaging and versioning answers, plus the test-seams and ticket-breakdown approval, verbatim with the questions and options shown to him, together with the renumbering note. The options in each round included the recommendations shown; André's numbered replies are quoted exactly.

## Decisions

| # | Subject | André's answer, verbatim | Effect |
|---|---|---|---|
| PD1 | Single release version, canonical root `plugin.json`, seed `0.1.0`, checks + release assembly derive, root Agent Plugins manifest with Codex re-verification | Round 1 answer quoted verbatim below | One repo-wide SemVer Release version with root Agent Plugins 1.1.0 `plugin.json` canonical; derived fields checked; ticket 80 and ADR 0023 |
| PD2 | Auto version bump derived from PR changes, no bump PR; strict SemVer with `none`; APM Option A; Waza Option A; Copilot CLI fourth Harness; npm `superman-ai` launcher + platform packages; merge-authorized release/npm publishing; G14/G15 on local pre-pr + three CI legs, not pre-commit | Round 1 and Round 2 answers quoted verbatim below | Strict SemVer classes; APM metadata-only layout + committed lock + G14; pinned offline Waza G15 with protected live workflow; Copilot CLI Harness; npm `superman-ai` launcher/platform packages with OIDC provenance; merge-authorized automated release; ADRs 0024–0027 |
| PD3 | Bump mechanics scenario | Tool dialog selected "Scenario E — post-merge bot"; André then wrote "actually revert to \"Scenario A — version bump in PR, declared in PR body\"" | Scenario A: PR edits canonical/derived versions and declares `Version-Bump:` plus rationale in its body; `merge-ready` binds it; no post-merge bot commit |
| PD4 | Complete shared-understanding readback, including `0.1.0` activation timing | "Agreed" | Confirms the release version/bump protocol, package forms/Harnesses, APM/Waza/npm/automated release, external-only boundaries, and Gate-1-reviewed first activation |
| PD5 | Test seams S1–S4 and ticket breakdown 79–84 + amended ticket 11 | "Approve seams and breakdown (Recommended)" | Authorizes S1–S4 seams and six new tickets plus amended ticket 11, renumbered to 80–85 below |

## Dialog records (verbatim)

### Round 1 — questions Q1–Q11

**Question shown to André, verbatim:**

> ### Refreshed Round 1 questions
>
> ❓ **Q1** - **One release version for every artifact, not per-artifact versions**: Do you accept a single repo-wide SemVer release version shared by CLI, root/Claude/Codex manifests, APM metadata (if present), `superman.lock.json` `overlay.version`, tag `vX.Y.Z` and archive names? Consumer-side locks like `apm.lock.yaml` never become sources. Trade-off: a CLI-only or skill-only change bumps the other package form, but one tag/one provenance identity survives (and the installed-plugin-version comparison in `src/skills-policy.ts:632` gets a real meaning).
>
> ➡️ Yes: one release version across all package forms.
>
> ---
>
> ❓ **Q2** - **Canonical version lives in root `plugin.json`**: Authoritative in root Agent Plugins `plugin.json` rather than `package.json` (spec §12 calls `package.json` a historical private placeholder, "not a second distribution promise"), a `VERSION` file, or a source constant? Everything else derived and gated: `.claude-plugin/plugin.json`, `.codex-plugin/plugin.json`, optional `apm.yml`, `package.json`, Lock `overlay.version`, build-time constant for `superman --version` (must not read a caller repo's `package.json`; compiled binary runs in arbitrary checkouts with `DENO_NO_PACKAGE_JSON`), and release assembly/provenance.
>
> ➡️ Yes: root `plugin.json` `version` is the sole source; all other locations derived and checked.
>
> ---
>
> ❓ **Q3** - **Start at `0.1.0`**: No release workflow is installed and no consumer depends on `0.0.0`. Start the unified release version at `0.1.0` (already both manifests and the Lock) and move CLI/conformance off `0.0.0` — not `1.0.0` while pre-1.0.
>
> ➡️ Yes: first release version is `0.1.0` everywhere.
>
> ---
>
> ❓ **Q4** - **Bump tooling is repo-maintainer tooling, not a new product command**: A checked-in repo script (e.g. `scripts/version.ts`, `pnpm run version:bump -- patch|minor|major`) rewrites canonical + derived version fields, refusing divergent/dirty state; no changesets framework, no new `superman` CLI subcommand in §5.2. The bump lands as a reviewed PR; per §12.2 only André creates/updates tags, and the release workflow refuses a tag unequal to the canonical version.
>
> ➡️ Yes: maintainer bump script + reviewed bump PR + human-only tag.
>
> ---
>
> ❓ **Q5** - **Checked-in manifests stay, release assembly consumes the canonical version**: Keep checked-in `.claude-plugin`/`.codex-plugin` manifests (needed for repo-root marketplace installs), make `src/release/assemble.ts` derive/validate from canonical instead of accepting any caller-supplied version, and derive `conformance.ts`'s hardcoded `EXPECTED_VERSION_LINE = "superman 0.0.0\n"` from the same input; rendered manifests must byte-equal expected checked-in content.
>
> ➡️ Yes: checked-in thin manifests + release assembly reading canonical; no second version source.
>
> ---
>
> ❓ **Q6** - **Drift enforcement without inventing Gate G14**: Put a version validator in release/product source, called by release assembly and covered by G2 tests; treat manifests as reviewed policy inputs (explicitly allowlisted version fields for bump PRs). Alternative: new numbered gate G14 or an Archgate rule. Recommend no new G14.
>
> ➡️ Yes: validator + G2 tests + assembly refusal; manifests reviewed, no G14.
>
> ---
>
> ❓ **Q7** - **Root `plugin.json` deliberately overturns Codex's verified manifest route**: Spec §12.1's verified Codex 0.173.0 precedence is root `plugin.json` > `.codex-plugin/plugin.json` > `.claude-plugin/plugin.json`, and Superman ships no root manifest today to keep the `.codex-plugin` route verified. Adding root Agent Plugins 1.1.0 `plugin.json` changes what Codex loads; accept re-proving Codex install/discovery/version on the release fixture, updating §12.1's verified facts/VERIFY items, and keeping `.codex-plugin/plugin.json` as synced compatibility?
>
> ➡️ Yes: adopt root Agent Plugins 1.1.0 manifest and re-verify Codex end-to-end.
>
> ---
>
> ❓ **Q8** - **Supported Harness set stays Claude Code, Codex and OpenCode**: Keep the glossary's three **Harness** definitions and support claims; conform to Agent Plugins/APM package formats without claiming supported runtimes beyond those three or widening glossary "Avoid: client/host". APM's consumer targets and Agent Plugins consumers stay package-format conformance, not new harness guarantees.
>
> ➡️ Yes: three supported Harnesses; packaging conformance is not a runtime support claim.
>
> ---
>
> ❓ **Q9** - **APM is a consumer compatibility channel, never a source of truth or internal gate**: Do **not** commit `apm.lock.yaml`, deployed per-harness skill copies, or `apm compile` output in Superman; do not run `apm install --frozen`/`apm audit --ci` as required repo gates. Verify a consumer can install `r3dlex/superman#vX.Y.Z` via APM using the existing root `plugin.json` + `skills/` (APM recognizes a package with just `plugin.json` or `skills/`); add only a minimal derived `apm.yml` if live APM needs it for metadata/pack, never as version/lock owner. APM itself is then a consumer-side tool, not a new pinned required tool in Superman's gate pipeline.
>
> ➡️ Yes: consumer compatibility verified in a ticket; no APM project layout, lock, or required gate inside Superman.
>
> ---
>
> ❓ **Q10** - **No Waza in required PR gates**: Do not adopt `waza run` as a merge-blocking gate (needs model credentials/paid calls/nondeterminism; Waza's own docs keep live runs out of PRs) and do not adopt Waza as a new required tool/gate in v0. If you want the static signal, treat `waza check`/`waza tokens check` as an **optional, non-blocking, offline advisory** experiment with a pinned binary and no merge authority — after testing whether our Agent Skills/Claude overlay SKILL.md files even pass its submission-readiness rules. Otherwise defer Waza entirely to post-v0.
>
> ➡️ Yes: no Waza in required gates; optional non-blocking offline advisory only, or defer.
>
> ---
>
> ❓ **Q11** - **External channels are documented, not Superman distribution or automated**: `skills/` flat layout already suits `npx skills add r3dlex/superman`; treat that as third-party user-driven installation from the git repo, not a Superman npm/npx channel (≤§12 / <PII type="CASE_ID" id="164"/>no-npm-route>), keep OpenCode JS/npm plugins out, and keep Anthropic/OpenAI directory listings as human-only portal submissions outside repo CI.
>
> ➡️ Yes: package-format conformance only; npx skills add is external; directories remain human-only; no npm publish or OpenCode JS plugin.
>
> Answer by number or “yes to all”; the next round only covers branches your answers open. When terms settle I'll update `<PII type="BIC_SWIFT" id="58"/>.md` and propose the why-ADR before any spec edit.

**André's answer, verbatim:**

> (Q1) yes (Q2) yes (Q3) yes (Q4) Yes, major.minor.patch automatically updates as per PR(s) as per agent(s) evaluation. Setup the scale and expectation here grilling additionally as necessary (Q5) yes (Q6) There should be no explicit bump PR(s) but PR(s) should bump the version automatically as per type of change(s) (Q7) yes (Q8) add GH Copilot oo (Q9) No, add APM project layout, lock and required gate inside of superman as well as ADR and archgate rule(s) as necessary (Q10) Waza is in the required gate(s) for the repo superman (Q11) I want automated distribution as well as npm/npx channel

### Round 2 — questions Q1–Q8

**Question shown to André, verbatim:**

> ### Refreshed questions — Round 2
>
> ❓ **Q1** - **SemVer scale, including pre-1.0 and no-release changes**: Accept a strict SemVer 2.0 scale with four classes: **major** = incompatible public contract change (remove/rename CLI command or flag, change exit codes/receipt schema/release layout, remove/rename an overlay skill contract) — from `0.1.0` this jumps to `1.0.0`; **minor** = backward-compatible new capability (new CLI feature, additive manifest/schema field, new overlay skill, adding Copilot Harness); **patch** = backward-compatible fix or wording/tool-pin change that still ships; **none** = internal-only changes (tests, CI, `.scratch`, non-shipped developer docs) that leave the version unchanged and trigger no release? I recommend strict SemVer with no `0.x` special-casing, and allowing `none` so every docs/CI PR doesn't mint a release. Do you accept this scale, or should breaking pre-1.0 changes bump `0.Y.0` instead of `1.0.0`, and should every PR bump at least patch?
>
> ➡️ Yes to strict SemVer + `none` for non-shipped changes; breaking changes increment major (`0.1.0` → `1.0.0`).
>
> ---
>
> ❓ **Q2** - **How a PR bumps without a bump PR**: With no separate bump PR, the authoring agent updates root `plugin.json` plus every derived version field inside the same PR to exactly `next(baseVersion, declaredClass)`, measured against the PR's base. The PR carries a machine-readable declaration (`Version-Bump: major|minor|patch|none` in the PR body, rationale sentence) that the gate checks against the actual canonical delta from base (no skipped versions, no decrease; `none` means unchanged); the approver verifies the class matches the diff; on rebase the agent recomputes against the new base (consistent with the existing fresh-base rule); no post-merge bot writes to `main`. Do you accept this, and is the PR body the right declaration carrier (versus commit trailer, label or ticket field)?
>
> ➡️ Yes: same-PR canonical bump derived from base with a `Version-Bump` PR-body declaration validated by CI; rebase recomputes; no bot commit.
>
> ---
>
> ❓ **Q3** - **Which APM layout wins**: Which of these do you mean by "APM project layout, lock and required gate inside superman"?
> - **A. Compatibility layout (my recommendation)**: keep root `plugin.json` + root `skills/` canonical; add a metadata-only root `apm.yml` (version synced) and a committed `apm.lock.yaml`; add required APM gate commands (`apm install --frozen`, `apm audit --ci`, `apm compile` drift check, `apm pack --force` manifest sync check, plus a fixture consumer-install test) and an ADR + Archgate rule. No `.apm/`, no committed deployed copies — keeps Agent Plugin classification for APM consumers.
> - **B. APM-first layout**: author primitives under `.apm/` (or dependency-declaring `apm.yml`), commit generated root `skills/` + `plugin.json` and APM-deployed harness files/lock; APM layout then wins over `plugin.json`, so we must rewrite <PII type="CASE_ID" id="165"/>/0016 parts, release assembly and re-baseline all Harness evidence (duplication is generated).
> - **C. Both canonical?** Rejected: two hand-edited skill trees violate one-canonical-tree/no-drift.
>
> Which do you choose? Also confirm whether you require deployed harness copies (`CLAUDE.md`, `.claude/skills`, `.agents/skills`, …) committed in this repo (only B does).
>
> ➡️ Yes to A: metadata-only `apm.yml` + `apm.lock.yaml`, required APM gate + consumer fixture + ADR/Archgate rule; root plugin tree stays canonical, no `.apm/` and no deployed copies committed.
>
> ---
>
> ❓ **Q4** - **Waza required-gate scope**: Pick the required surface:
> - **A (my recommendation)**: required gates are the deterministic offline checks — `waza check` (with per-skill `eval.yaml`/frontmatter adjustments so our overlay skills pass; this changes overlay files + Lock hashes) and `waza tokens check` on PR CI. Live `waza run` stays a manual/scheduled protected environment job (credentials stay out of PR jobs) and is not merge-blocking.
> - **B**: also make live `waza run` merge-blocking when `SKILL.md` changes — requires a security/credentials/cost exception to put model provider tokens in PR-triggered CI, plus accepting model nondeterminism as merge gate evidence; we would need a why-ADR and a concrete provider/environment.
> - **C**: only `waza tokens check` static, no readiness compliance/evals.
>
> Which do you want, and do you accept that adopting Waza may require restructuring the overlay `SKILL.md` files and adding eval fixtures for `waza check`?
>
> ➡️ Yes to A: offline `waza check` + `waza tokens check` required; live `waza run` manual/scheduled protected only; overlay skills/eval fixtures updated as needed.
>
> ---
>
> ❓ **Q5** - **GitHub Copilot as the fourth supported Harness — which surfaces**: Do you accept supporting **GitHub Copilot CLI** as the fourth Harness via the Agent Plugins 1.1 root `plugin.json` plus a new repo marketplace catalog `.github/plugin/marketplace.json` (`superman@superman`), with live install/discovery/version evidence against an installed Copilot CLI added to §12.1’s verified facts and ticket-10-style fixtures, plus the applicable `superman skills sync --harness copilot` project path? And keep VS Code Copilot, Copilot app and cloud coding agent as **not claimed** until separately verified (Copilot docs explicitly warn behavior differs per surface)? This updates the glossary **Harness** definition from three to four and ADR 0006.
>
> ➡️ Yes: add Copilot CLI as the fourth Harness via Agent Plugins + `.github/plugin/marketplace.json` and live verification; no claims for other Copilot surfaces yet.
>
> ---
>
> ❓ **Q6** - **npm/npx package architecture and scope**: Reuse the existing `superman-ai` placeholder (no unpublish; its description already says GitHub Actions releases with provenance) and publish it as a thin launcher package (`bin: superman`) with platform-specific `optionalDependencies` (`superman-ai-darwin-arm64`, `superman-ai-linux-x64`, `superman-ai-linux-arm64`) containing the compiled Deno binaries/canonical assets generated by the release pipeline; no postinstall scripts, no runtime downloads; Node is required only because npm/npx is the host (no Node CLI fallback for standalone archives); all versions lockstep with the canonical release version; npm provenance via GitHub OIDC trusted publishing, no long-lived token. Scope is the CLI only — **no** OpenCode JS plugin/npm skills package. Do you accept this architecture and scope, or do you want a single fat npm package, a runtime-download launcher, or additional npm-published plugin packages (e.g. OpenCode)?
>
> ➡️ Yes: `superman-ai` launcher + per-platform optional packages, compiled binaries, lockstep version, OIDC provenance, CLI only.
>
> ---
>
> ❓ **Q7** - **Automated release trigger, authority, and directory boundaries**: Do you accept replacing §12.2/André-only tag authority so that merging a version-changing PR (already reviewed/approved on exact head with fresh base) is the authorization and a post-merge GitHub Actions workflow automatically creates tag `vX.Y.Z`, runs the full release gates/native conformance/scans, and publishes the GitHub Release archives + npm package + tag-based APM/git-marketplace releases, with one-time human setup of npm trusted publishing/runners remaining? And keep external portal listings (Anthropic directory/claude.ai sync, OpenAI Codex directory, GitHub Awesome Copilot listing, APM public marketplace catalogs) as human/external submission steps outside repo automation? This reverses old §12.2 and ticket 11 assumptions and needs a new why-ADR.
>
> ➡️ Yes: merge authorizes automated tag/release/npm pipeline (OIDC, no long-lived tokens); external directory submissions remain human-only.
>
> ---
>
> ❓ **Q8** - **Two new numbered Gates, tool pins, and stages for APM and Waza**: Add **G14 APM gate** and **G15 Waza gate** to §5.4/spec CI contract with exact pinned tool versions in `.superman/ci/tool-assets.json` (Gate 1-reviewed acceptance; APM pinned version, Waza standalone CLI release e.g. v0.42.5), run on local `pre-pr` and all three native PR CI legs, omitted from `pre-commit` (not before every commit), with receipts/non-vacuous declarations and Archgate rules as needed? Do you accept this gate layout, or want either tool only on one leg (e.g. linux-x64 with declared delegation) / also in pre-commit?
>
> ➡️ Yes: G14 APM + G15 Waza, pinned tools, local `pre-pr` + all three native CI legs, not `pre-commit`.
>
> ---
>
> Answer by number or “yes to all”. When these settle I'll update the glossary (**Harness** becomes four, plus terms like **release version** / **version bump class**), propose the why-ADRs (single release version, APM gate/layout, Waza gate, npm/auto-release superseding §12.2’s human-only tag and npm ban), then move to `to-spec` and `to-tickets`.

**André's answer, verbatim:**

> (Q1) yes (Q2) give me different scenarios here first (Q3) A (Q4) A (Q5) Yes (Q6) Yes (Q7) Yes (Q8) Yes

### Bump mechanics scenarios

**Question shown to André, verbatim:**

> All other Round 2 answers are locked: strict SemVer scale, Q3 A (metadata-only `apm.yml` + lock + APM gate), Q4 A (offline Waza gates + protected live evals), Q5 Copilot CLI as fourth Harness, Q6 `superman-ai` launcher + platform packages, Q7 merge-authorized automated release/publish, Q8 G14/G15 with pinned tools. Only **Q2** is open.
>
> Two repo facts shape every scenario:
>
> - `main` is squash-only, linear history, **no bypass**, 1 approval, dismiss stale on new commits, last-push approval; public merge requires a **fresh base**; the final squash commit differs from the reviewed head.
> - Every consumer-visible merge triggers an automatic release (Q7), so the release version should exist and be reviewed **before** merge — otherwise automation has to write to `main`.
>
> Running example: base version is `0.2.0`. A PR adds a new CLI flag (should be **minor**). A concurrent PR fixes a bug (should be **patch**).
>
> ### Scenario A — version bump in PR, declared in PR body
>
> The authoring agent, evaluating the diff/ticket, edits root `plugin.json` `0.2.0 → 0.3.0` plus all derived fields in the PR, and adds to the PR body:
>
> ```text
> Version-Bump: minor
> Rationale: adds --affected selector flag (backward-compatible).
> ```
>
> CI/gate reads base B and head H: `H.version` must equal `next(B.version, declaredClass)` (`0.3.0`), `none` must leave it unchanged, and all derived fields must equal `H.version`. The approver sees the declaration and rationale and approves. Local `pre-pr` can verify synced fields and a valid forward step, but not the declaration class (no PR yet). The concurrent patch PR, after this merges, must rebase onto `0.3.0`, recompute to `0.3.1`, re-run CI and be re-approved because its head changes.
>
> - **Pros:** fits existing `superman pr open --body-file`/`pr` skill flow; no new git convention; declaration is visible to approver; no bot write; works with squash/fresh-base today.
> - **Cons:** PR body is not part of git history and isn't covered by head-SHA approval — editing the body after approval doesn't dismiss it, so the gate/merge-ready must bind the declaration into its receipt or re-verify at merge time; audit needs forge metadata; class not checkable locally.
>
> ### Scenario B — version bump in PR, declared as commit trailer
>
> Same version edits, but the class lives in the reviewed commit message, e.g. a trailer on the PR head commit:
>
> ```text
> Add --affected selector flag
>
> Version-Bump: minor
> ```
>
> CI reads the PR head commits and requires one consistent `Version-Bump:` value (or a head-commit trailer); delegation is bound to the approved SHA. Squash merge must preserve that trailer in the final commit message (merge invocation/body configuration must guarantee it). Rebase/amend preserves it; multi-commit PRs need a single consistent trailer rule.
>
> - **Pros:** declaration is cryptographically tied to the approved head; survives in `main` history for audit; readable locally; no forge body dependency.
> - **Cons:** depends on squash commit message preservation; multi-commit ambiguity; agent must maintain trailer correctly through rebases; Git history is less natural for rationale prose than PR body.
>
> ### Scenario C — version bump in PR, declared in the ticket
>
> Ticketed PRs add `**Version-Bump:** minor` beside the existing `**Kind:**` line in the ticket file; Gate G8 already reads the ticket from the PR head, so the gate can cross-check the ticket's bump class against the version delta. But chore/test-only PRs have no ticket (or would have to force `none` or use a fallback carrier), and retrofits ticket schema semantics.
>
> - **Pros:** reviewable in the diff, aligns with tracker conventions.
> - **Cons:** inconsistent coverage across the three flows (chore PRs lack tickets); couples packaging metadata to ticket format; doesn't help docs/CI PRs that might need patch bumps.
>
> ### Scenario D — version bump in PR, no machine-readable declaration
>
> The authoring agent evaluates the change and edits root `plugin.json` + derived fields to any valid next SemVer step (`0.2.1` or `0.3.0` or `1.0.0`, but not skipped levels); CI only enforces semver validity, a single allowed forward increment from base, and all derived fields equal; the approver judges whether the level matches the change. `none` = version untouched.
>
> - **Pros:** lowest ceremony, zero new metadata conventions; relies on the mandatory approver review to validate class (which is already the Gate 2 authority).
> - **Cons:** no mechanical check that declared level matches the change type; no structured bump record for audit/release notes; "agent(s) evaluation" isn't recorded anywhere structured; mistakes surface only in review.
>
> ### Scenario E — post-merge bot computes the bump (PR carries no version edits)
>
> PR only declares the class (body/label/trailer); PRs never touch version files. After merge, a workflow computes `next(base, class)`, commits the version changes to `main`, tags and releases.
>
> - **Pros:** no concurrent version conflicts; open PRs never need version recomputation; no version churn in review.
> - **Cons:** the bot commit to `main` has no exact-head approval and violates the current ruleset (no bypass, last-push approval, dismiss stale) — would require a major governance/ADR rewrite and audit changes; repo-hosted marketplaces read manifests from `main`, so version would lag the tag; essentially an unreviewed release change. If the workflow opens a bump PR instead, that's the explicit bump PR you rejected.
>
> ### Scenario F — version computed only at release/tag time
>
> PRs accumulate declarations; a release/tag workflow computes the version and tags `vX.Y.Z`, without PRs changing manifests (or with a separate release commit/PR). Similar pros to E (no review churn) but same "manifest lags tag" problem for repo-root marketplace installs and `root plugin.json` canonical version; conflicts with "PRs bump the version automatically."
>
> ### Cross-cutting consequence
>
> Under A–D every consumer-visible PR modifies root `plugin.json` + derived manifests, so the spec/G4 must explicitly exempt those version fields from "protected policy inputs" for ticket PRs (the gate checks they changed as a complete atomic set). Under E/F, two PRs merging in sequence never conflict, but `main` becomes unreviewed or opens a bump PR.

**Dialog question and options shown with the `question` tool, verbatim:**

> Which scenario should Superman's automatic per-PR version bump use?

- "Scenario A — PR body (Recommended)": "PR edits canonical+derived versions; PR body declares Version-Bump: major|minor|patch|none + rationale; CI/gate checks exact next(base,class); merge-ready binds declaration into receipt; approver reviews; fresh-base rebase recomputes; no bot commit."
- "Scenario B — commit trailer": "Same PR-carried version edits, but Version-Bump trailer lives in the reviewed commit message and must survive squash merge; declaration bound to approved SHA and git history."
- "Scenario C — ticket field": "Version-Bump line in the ticket beside Kind for ticketed PRs, with a fallback needed for chore/non-ticketed PRs."
- "Scenario D — no declaration": "PR edits version to one valid next SemVer step; CI checks synced fields and single forward step; approver alone judges whether major/minor/patch matches the change."
- "Scenario E — post-merge bot": "PRs carry no version edits; post-merge workflow computes version and commits to main, requiring ruleset/audit governance rewrite (or forbidden bump PR)."

**André's selection in the dialog, verbatim:** "Scenario E — post-merge bot"

**André then reverted, verbatim:**

> actually revert to "Scenario A — version bump in PR, declared in PR body"

### Shared-understanding readback

**Readback shown to André, verbatim:**

> Reverted: **Scenario A — version bump in PR, declared in PR body**. Round 3’s Scenario E questions are withdrawn: there is no post-merge bot commit to `main`, no ruleset bypass, and no unreviewed release commit. Automated tag/release/publish from a merged PR still stands from Q7, which needs a why-ADR but only touches tag/publish authority, not `main` protection.
>
> Here is the complete shared-understanding readback before any edits.
>
> ### 1. Release version and bump protocol
>
> - **One repo-wide release version**, canonical in root `plugin.json` `version`, starting **`0.1.0`**.
> - **Strict SemVer classes**: `major` = incompatible public contract change (`0.1.0` → `1.0.0`); `minor` = backward-compatible capability/additive manifest/skill/new Harness; `patch` = compatible fix or shipped wording/tool-pin change; `none` = tests/CI/`.scratch`/unshipped docs — no bump, no release.
> - **Scenario A mechanics**:
>   - The authoring agent evaluates the change and edits root `plugin.json` plus all derived version fields in the same PR to exactly `next(baseVersion, class)`.
>   - The PR body carries `Version-Bump: major|minor|patch|none` plus a rationale sentence.
>   - CI/gate compares PR head H against base B: version must be exactly `next(B.version, declared)` (`none` leaves it unchanged), and every derived field must equal canonical.
>   - The approver validates the class at Gate 2; local `pre-pr` checks synced fields and a single valid forward step; **`merge-ready` binds the declaration into its receipt/re-verifies at merge** so a post-approval body edit cannot change the class.
>   - Fresh-base rebase forces recomputation of the version and re-approval on the new head.
>   - Version fields are explicitly exempt from protected-policy-input blocks for ticket PRs, provided the complete atomic set changes; a validator in release source + G2 tests enforces drift; release assembly derives/validates from canonical and rejects caller-supplied mismatches; `conformance.ts` no longer hardcodes `superman 0.0.0`.
> - **Derived locations**: `.claude-plugin/plugin.json`, `.codex-plugin/plugin.json`, `package.json`, `apm.yml`, `superman.lock.json` `overlay.version`, build-time `superman --version` constant (`EXPECTED_VERSION_LINE` derived), release assembly/tag/archives, npm platform-package versions, release manifest/provenance inputs. A repo-maintainer sync helper (not a product CLI command) can rewrite them.
>
> ### 2. Package forms and supported Harnesses
>
> - **Glossary Harness becomes four**: Claude Code, OpenAI Codex, OpenCode, **GitHub Copilot CLI**.
> - **Claude Code**: existing `.claude-plugin/plugin.json` + marketplace, version synced, strict validation in CI.
> - **Agent Plugins 1.1.0**: root `plugin.json` (`$schema` 1.1.0, closed schema) + flat root `skills/<name>/SKILL.md`; canonical release/plugin root = repo root; checked-in thin manifests remain; Codex root-precedence verified end-to-end again (ticket 10/33-style evidence, §12.1 verified facts/VERIFY updated).
> - **Codex**: root Agent Plugins manifest primary, `.codex-plugin/plugin.json` synced compatibility, `.agents/plugins/marketplace.json` retained.
> - **GitHub Copilot CLI**: same Agent Plugins root manifest + new `.github/plugin/marketplace.json` repo catalog (`superman@superman`), live install/discovery/version evidence against an installed Copilot CLI, `skills sync --harness copilot` path as applicable. VS Code Copilot, Copilot app, cloud coding agent are **not claimed** until separately verified.
> - **OpenCode**: skills-only via the same tree — **no** OpenCode JS/npm plugin.
> - **APM — Option A**: metadata-only root `apm.yml` (version synced; **no `.apm/`**, no dependency declaration that flips classification), committed `apm.lock.yaml`, no committed deployed harness copies. New required **Gate G14** runs `apm install --frozen`, `apm audit --ci`, `apm compile` drift check, `apm pack --force` manifest-sync check, plus a fixture consumer-install test so the gate isn’t vacuous. Pinned APM version in tool assets + Gate-1 acceptance; why-ADR + Archgate rule.
> - **Waza — Option A**: new required **Gate G15** runs offline `waza check` + `waza tokens check`; overlay skills/evals/`.waza.yaml` adjusted as needed (Lock hashes updated). Live `waza run` stays manual/scheduled behind a protected environment, not merge-blocking, no model credentials in PR jobs. Pinned standalone Waza release in tool assets; why-ADR + Archgate rule.
> - **G14/G15 placement**: local `pre-pr` + all three native PR CI legs, omitted from `pre-commit`, receipts/non-vacuous statuses.
>
> ### 3. Distribution
>
> - **npm/npx**: reuse existing `superman-ai` placeholder (no unpublish; `redlex` maintainer); `package.json` becomes publishable; thin JS launcher `bin: superman` + platform optional packages (`darwin-arm64`, `linux-x64`, `linux-arm64`) carrying compiled Deno binaries/canonical assets generated by the release pipeline; no install scripts, no runtime downloads; Node only as npm/npx host; npm OIDC trusted publishing with provenance; CLI only — no separate npm plugin/skills package.
> - **Automated release**: merging a non-`none` Scenario A PR is the authorization; post-merge GitHub Actions runs full release gates/native conformance/scans on the merged revision, creates tag `vX.Y.Z`, and publishes GitHub Release archives/provenance/`SHA256SUMS` + npm package(s); tag-based APM and repo marketplaces pick it up. `none` merges skip release. Replaces §12.2 André-only tag authority and §12’s no-npm route via new why-ADR; no unreviewed commit to `main`.
> - **Human/external only**: one-time npm trusted-publisher/account + runner environment setup; directory portal listings (Anthropic directory/claude.ai sync, OpenAI Codex directory, GitHub Awesome Copilot listing, APM public marketplace catalogs) stay human submissions.
>
> ### 4. Docs, gates, and tickets to change after confirmation
>
> - Glossary: **Harness** four-way update; new terms for release version/version-bump class; check domain vocabulary.
> - Why-ADRs (draft set): single release version + canonical root manifest; Agent Plugins/Codex precedence + Copilot CLI Harness; APM compatibility/G14; Waza/G15; npm/auto-release superseding parts of <PII type="CASE_ID" id="165"/>/<PII type="CASE_ID" id="106"/> and §12.2.
> - Spec: §12 rewrite, §5.4 gate table + G14/G15, §9.3/audit relationship for merge-authorized auto-release, §12.1 verified-facts update; `WORKFLOW.md`/`<PII type="BIC_SWIFT" id="58"/>.md`; release manifest allowlists (root `plugin.json`, optional `apm.yml`, new npm assets) and ticket updates/new tickets via `to-spec` → `to-tickets`.
> - All existing repo rules still apply: Gate 1/Gate 2 exact-head approval, fresh base, TDD for behavior, no prose comments, no waivers, pinned tool assets, gated decision evidence.
>
> ### One point still to confirm: `0.1.0` activation timing
>
> The repo’s release pipeline prerequisites (ticket 11, native release gates, npm setup, etc.) are not yet met. My proposed default: build and test the auto-release/npm pipeline in tickets, keep **first publication behind a Gate-1-reviewed activation step** when release prerequisites pass, and let the first successful auto-release tag the canonical version on `main` at that time (`v0.1.0` if no pre-activation version bumps landed; a later version otherwise). Alternatively, if you want `v0.1.0` published immediately when the packaging implementation merges, that work must wait until the whole release pipeline is ready and active before landing — call that out.
>
> Please confirm this readback (and the `0.1.0` activation timing) or mark any point to correct. No files will change until you confirm.

**André's answer, verbatim:**

> Agreed

### Test seams and ticket breakdown dialog

**Proposal shown to André, verbatim:**

> Design confirmed. I created `spec/superman-v0-semver-packaging` from `origin/main` (working tree’s untracked files left alone) and will amend `.scratch/superman-v0/spec.md` in place, continuing ticket numbers at **79** (77–78 are claimed by open PR #140). Per the change-request flow, here are the test seams and ticket breakdown for your approval before I write the spec/ADRs/tickets.
>
> ### Test seams
>
> 1. **S1 — Release-version authority seam** (new small module consumed by existing surfaces): one authority reads canonical root `plugin.json`, derives/syncs/validates every version-bearing manifest and the CLI version constant, and validates a PR’s `Version-Bump:` class against base/head. Tested through public `superman --version`, `gate pre-pr`/`merge-ready` process tests, and release assembly/conformance fixtures. Prior art: current version process test, release assemble/conformance tests.
> 2. **S2 — Harness/package seam** (existing harness manifest/render/validate + `skills sync` seam, plus release-tree fixture seam): extended for root Agent Plugins 1.1 manifest, GitHub Copilot CLI marketplace and sync path, Codex root-manifest precedence re-verification, APM metadata/lock layout and fixture consumer installs. Prior art: ticket 10/33 manifest and fixture release-tree probes.
> 3. **S3 — Gate seam** (existing gate runner/direct-gate + receipt seam): add G14 (APM) and G15 (Waza offline) as ordinary gates with fixture/stub tool binaries for unit/process tests and pinned real tools for integration/CI; receipts show non-vacuous `pass`/`fail`, never undeclared `n/a`. Prior art: direct gate process tests and staged/pre-commit bootstrap tests.
> 4. **S4 — Distribution seam** (existing release assemble/provenance validation + workflow contract seam): npm launcher/platform packages assembled from release artifacts and tested with local `npm pack`/install fixtures (no registry calls); release workflow trigger/tag/npm-OIDC config covered by workflow-contract tests and fixture artifacts. Prior art: release provenance/assemble tests, CI parity/workflow checks.
>
> ### Proposed ticket breakdown (`.scratch/superman-v0/issues/79`–`84`, plus ticket 11 amended)
>
> | # | Title | Blocked by | What it delivers |
> |---:|---|---|---|
> | **79** | Canonical release version and root Agent Plugins manifest | None (start immediately) | Root Agent Plugins 1.0/1.1 manifest seeded `0.1.0` is canonical; derived thin manifests, CLI build-time version, Lock `overlay.version`, `package.json` version sync/validate; `superman --version` matches canonical; release assembly/conformance derive from canonical and reject drift; release allowlist carries root manifest; validator tests (S1/S2). |
> | **80** | Scenario A PR-carried version-bump protocol | 79 | `Version-Bump: major\|minor\|patch\|none` + rationale in PR body; CI/`pre-pr` gate checks head version equals exact next step from base and all derived fields; `none` untouched; `merge-ready` binds the declaration into its receipt/re-checks; fresh-base recompute guidance; version fields allowed in ticket PRs as one atomic set; Archgate/rule fixture alignment (S1/S3). |
> | **81** | APM compatibility layout and required G14 | 79, 80 | Metadata-only root `apm.yml` (version synced) + committed `apm.lock.yaml`; no `.apm/` or deployed copies; pinned APM tool asset/doctor checks; G14 runs frozen install, `audit --ci`, compile-drift, pack-sync, and fixture consumer install across supported targets; receipts/local `pre-pr`/all three CI legs; non-vacuous evidence (S2/S3). |
> | **82** | Waza offline G15 and protected live evaluation workflow | 79, 80 | Pinned standalone Waza CLI; `.waza.yaml` token budgets + per-skill evaluation suites/frontmatter adjustments so `waza check` passes (Lock hashes refreshed); G15 runs offline `waza check` + `waza tokens check` on `pre-pr` and all three CI legs; live `waza run` stays manual/scheduled behind a protected environment with no PR credentials; receipts (S2/S3). |
> | **83** | GitHub Copilot CLI Harness plus Agent Plugins/Codex re-verification | 79, 80 | `.github/plugin/marketplace.json` repo catalog; `skills sync --harness copilot` project path; live Copilot CLI install/discovery/version evidence and fixture probe; root Agent Plugins/Codex precedence re-proved and recorded; four-Harness docs/verified facts; no claims for other Copilot surfaces (S2). |
> | **84** | `superman-ai` npm CLI package assembly | 79, 80 | Publishable `package.json` metadata, JS launcher + per-platform optional packages built from release artifacts, lockstep canonical versions, no install scripts/runtime downloads, local `npm pack`/install fixture test; no publication authority (S4). |
> | **11 (amended)** | Merge-authorized automated release and npm publishing | existing blockers + 79, 80, 84 | Replaces tag-only/human-only design in §12.2: merge of a version-changing PR authorizes workflow tag creation `vX.Y.Z`, full unprivileged gates/scans/native conformance, minimal privileged publisher for GitHub Release + npm OIDC trusted publishing; `none` merges skip; concurrency; activation/first `v0.1.0` publication remains the protected `spec/superman-v0-release` follow-up after one-time human setup/prerequisites. |
>
> ### Spec/ADR/rule scope in the spec PR
>
> - **Spec** `.scratch/superman-v0/spec.md`: rewrite §12/§12.1/§12.2 and every contradicted clause (non-goals/user stories for “no npm”, three Harnesses, tag-only release), add G14/G15 to §5.4 and CI/bootstrap/command tables (§5.2 `skills sync --harness copilot`), update §9.3/merge-ready/audit for merge-authorized auto-release, §16 seams, §17 follow-ups; ticket 11 amended + tickets 79–84 added.
> - **Glossary** `<PII type="BIC_SWIFT" id="58"/>.md`: **Harness** becomes Claude Code, OpenAI Codex, OpenCode, GitHub Copilot CLI; add release-version / version-bump-class terms only where context-specific.
> - **ADRs** (new draft set): single release version + canonical root manifest/Scenario A; APM compatibility/G14; Waza/G15; npm/npx + merge-authorized automated release superseding the no-npm/human-tag parts of <PII type="CASE_ID" id="165"/><PII type="CASE_ID" id="106"/> (mark prior statuses accordingly).
> - **Archgate rules**: add mechanically checkable rule(s) (version lockstep across manifests; metadata-only APM layout) with red-before/green-after fixtures. Where a rule can only pass after a foundation ticket creates the canonical manifest, sequence it as that ticket’s named protected-path follow-up spec PR rather than breaking `main`.

**Dialog question shown with the `question` tool, verbatim:**

> Do these seams (S1–S4) and the 79–84 + amended-ticket-11 breakdown match your expectations so I can write the spec amendment, ADRs, glossary, rules, and tickets on the spec branch?

- "Approve seams and breakdown (Recommended)": "Proceed to edit .scratch/superman-v0/spec.md, glossary, ADRs, Archgate rules/fixtures where valid, ticket 11 and new tickets 79–84 on spec/superman-v0-semver-packaging, then run gates and report."
- "Adjust seams/tickets": "Tell me which seam or ticket to merge, split, renumber, or re-block before I write the spec PR."
- "Approve seams, revise ticket split": "Keep S1–S4; discuss the ticket granularity/edges first."

**André's selection, verbatim:** "Approve seams and breakdown (Recommended)"

## Renumbering note

The dialog approved ticket numbers **79–84** plus amended ticket 11. Before this PR was pushed, open PR #152 (branch `ticket/superman-v0-79`) and `.git/superman/claims/79.json` held ticket **79**. The six implementation tickets in this PR are therefore numbered **80–85** (80 canonical release version, 81 version-bump protocol, 82 APM/G14, 83 Waza/G15, 84 Copilot CLI/Codex, 85 npm package assembly), carrying the approved titles/topics with blockers shifted accordingly (80→81 etc.).

**Scope and follow-up sequencing note.** The readback table above is the approved breakdown at dialog time; it is kept verbatim as the record of what was put to André. As an agent structuring choice recorded in the PR description's "Agent's choices for review" section, the final tickets preserve the approved deliverables but sequence protected assets, allowlists, catalog/Lock/package-field adoption and rules into each ticket's named protected follow-up rather than the implementation ticket: `spec/superman-v0-release-version-rule` (shared by tickets 80–81), `spec/superman-v0-apm-g14` (ticket 82), `spec/superman-v0-waza-g15` (ticket 83), `spec/superman-v0-copilot-catalog` (ticket 84) and `spec/superman-v0-npm-package-adopt` (ticket 85). Thus the final tickets do not have identical scopes to the dialog-time table's in-ticket deliverables: the protected pin/rule/allowlist/catalog/package-field work is listed in those follow-ups, while the implementation tickets implement product behavior and fixtures. Amended ticket 11 names tickets 80–85 (80, 81, 82, 83, 84 and 85) as blockers, adds 82–84 as derived readiness blockers, and lists its five named protected follow-ups in its `Blocked by:` line alongside tickets 80–85 (with `spec/superman-v0-release` remaining the later activation follow-up). The renumbering and follow-up sequencing are listed in the PR description's "Agent's choices for review" section.
