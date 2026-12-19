---
name: adr-rule
description: Turn an accepted why-ADR decision into an enforced Archgate ADR and rule proved with fixtures.
disable-model-invocation: true
---

# ADR Rule

**Precedence:** `archgate check --strict` and `superman.config.json` override this file; flag any drift. Never add waivers; as the agent identity, never approve, never merge (spec §9.3).

## 1. Guard (`spec/*` only)

- Read `superman.config.json` to resolve `paths.whyAdrs` (default `docs/adr`) and `branches.spec` (default `spec/{slug}`). Archgate ADRs and `.rules.ts` live under `.archgate/adrs/` (Archgate 0.61 and generated `GEN-001` target `.archgate/adrs/`).
- Confirm the active branch matches `spec/*` (`branches.spec`). Stop immediately on `main` or any ticket branch; both `<whyAdrs>/**` and `.archgate/adrs/**` are protected paths (Gate 1 only).
- Confirm `<whyAdrs>/NNNN-slug.md` exists **and** declares `Status: accepted` (never enforce a `proposed` why-ADR, because `GEN-001` requires an accepted source ADR while `src/templates/gen001.ts` checks file existence only). If no accepted why-ADR exists yet, stop and author or accept it first with Pocock's `domain-modeling` skill by installed name.
- *Done when:* branch is `spec/*` and `<whyAdrs>/NNNN-slug.md` exists with `Status: accepted`.

## 2. Decide enforceability

- Check whether the decision can be enforced deterministically via file paths, imports, text grep, file presence, JSON/YAML structure, or TypeScript AST.
- If it cannot be checked mechanically, record `not enforceable` in `<whyAdrs>/NNNN-slug.md` under `## Consequences` and stop.
- *Done when:* the mechanical check seam is identified, or `not enforceable` is recorded.

## 3. Create the Archgate ADR

- Run `ARCHGATE_TELEMETRY=0 archgate adr create --title "<title>" --domain <domain> --files "<globs>" --rules --json`.
- Place `Source: <whyAdrs>/NNNN-slug.md` as the **first non-empty body line** directly under the YAML frontmatter so `GEN-001` links the enforced rule to the configured why-ADR path.
- Fill in Context, Decision, Do's and Don'ts, Consequences, and Compliance and Enforcement.
- *Done when:* `.archgate/adrs/<ID>-<slug>.md` has `rules: true`, scoped `files` globs, and the valid `Source:` line.

## 4. Author the smallest `.rules.ts`

- Write `.archgate/adrs/<ID>-<slug>.rules.ts` starting with `/// <reference path="../rules.d.ts" />` and exporting `{ rules: { ... } } satisfies RuleSet`.
- Use only Archgate `ctx` APIs (`scopedFiles`, `glob`, `grep`, `readFile`, `readJSON`, `readYAML`, `ast`, `findAstNodes`, `report.violation`).
- Restrict imports to `node:path`, `node:url`, `node:util`, and `node:crypto`; never import third-party packages or other rule files.
- For non-TypeScript repositories, use text-level checks (`grep`, `readFile`, `glob`) instead of TypeScript AST.
- Report every violation with `message`, `file` (and `line` when applicable), and an actionable `fix`. Never add waivers or inline suppressions.
- *Done when:* `.archgate/adrs/<ID>-<slug>.rules.ts` implements the minimal deterministic check.

## 5. Prove with red-before / green-after fixtures

- Build an isolated temporary fixture repository containing `.archgate/config.json`, `<whyAdrs>/NNNN-slug.md` (with `Status: accepted`), `GEN-001` (for `<whyAdrs>`), and `.archgate/adrs/<ID>-<slug>.{md,rules.ts}`:
  - **Red before:** Add a file violating the decision; run `ARCHGATE_TELEMETRY=0 archgate check --adr <ID> --strict --output json` and verify exit `1` with the expected rule ID, `message`, and `fix`.
  - **Green after:** Replace with a compliant change; run `ARCHGATE_TELEMETRY=0 archgate check --strict --output json` and verify exit `0` with `0` violations across `GEN-001` and `<ID>`.
- Run `ARCHGATE_TELEMETRY=0 archgate check --strict --output json` on the live repository and verify exit `0`.
- Never commit broken violating fixture files into the live repo tree. Because G4 forbids `src/**` and `test/**` on `spec/*` branches, keep any committed automated rule test under an allowed protected path (such as `.superman/ci/` when present) or attach the isolated fixture run as Gate 1 PR evidence.
- *Done when:* the fixture fails before, passes after, and repo-wide strict Archgate passes.

## 6. Hand to Gate 1

- Invoke Pocock's `pr` skill by installed name for the `spec/<slug>` PR body, listing the Archgate ADR ID, linked `<whyAdrs>/NNNN-slug.md`, rule IDs, `files` globs, the red-before / green-after fixture output, and `## Agent's choices for review` (list any choices made by the agent, or `none`; missing section blocks merge — `WORKFLOW.md`, AM11, AM16, AM18).
- Stop for an approver's Gate 1 review (human approver, or the review identity strictly where `docs/agents/review-identity.md` and spec §9.3 authorize it for this repository); as the agent identity, never approve or merge.
- *Done when:* Gate 1 PR body carries the rule inventory and fixture proof.
