---
Status: accepted
---

# No waivers: a gate changes only through a reviewed spec PR

lx contained standing "override and do not stop" merge-authority waivers and an `agent-self` approval mode, which turned every gate into a suggestion. A gate, rule, protected policy input or ticket `Kind:` changes only in a spec-kind (Gate 1) PR that André reviews. Ticket PRs may only make the expressly permitted ratchet tightening: mutation up or unchanged, duplication down or unchanged, with equivalent mutation scopes (spec §5.3–5.4). A disabled gate reports `n/a`, never `pass`; an agent raises a "Rule conflict" rather than weakening a gate inside its implementation PR.

On 2026-10-30 André confirmed that effective policy includes compiler/test-runner configs, knip/jscpd/Stryker settings, referenced policy inputs and gate-tool pin fields, not just workflows and `biome.json`. Unrelated package metadata remains editable. This closes configuration-based goal-post moving, while the separate PR-owned-checker risk remains accepted in ADR 0001.

**M1 amendment 4:** Gate 1 may declare a content-only `Kind: knowledge` ticket (32). It can change only regular Markdown wiki/candidate content and its own Status, not code/tests/policy/raw/locks/ratchets. G9 code replay is inapplicable, not waived; G12, privacy checks and an approver's approval (ADR 0001; the review identity since 2026-12-09, its merge under the 2026-12-14 amendment) still apply. Kind is read from the approved base, so an implementation PR cannot self-select this route.

**2026-11-28 (brought tickets):** A ticket PR may declare the Kind of the one new ticket it brings, when the base holds no ticket of its number: `behavior` or `refactor`, never `knowledge`. Any later change to that Kind is spec-kind. G9 judges a brought ticket by the Kind its PR declares and is never inapplicable for it (spec §5.4).

**2026-12-13 (prose-comment baselines under G13):** Where G13 runs, expressly permitted ratchet tightening in ticket PRs extends to prose-comment baselines in `.superman/comment-baselines.json` (ADR 0021, `.scratch/comment-policy/spec.md`, spec §5.3–5.4). A ticket PR may lower an existing file's baseline, remove a file's baseline entry when tightening an existing tracked file's baseline to zero (G13 enforces count 0 for any unlisted surviving file), when deleting a file, or when renaming a file while clearing its prose comments, and move a file's baseline entry (unchanged or lowered) with a Git-detected rename; unlike a mutation profile, removing or moving a baseline under those rules requires no Gate 1 review. A ticket PR may not add or raise a baseline, move a baseline without a Git-detected rename, change scope patterns or the tool-directive list, or alter a decision citation; spec-kind PRs (Gate 1) may add or raise baselines with a decision citation and change those policy fields, while G13 verifies measured equality on every PR kind.

**2026-12-14 (agent merge):** A spec-kind PR is reviewed by an approver: André, or an agent as the review identity under spec §9.3's agent-merge conditions (ADR 0001, amended on 2026-12-14). A gate, rule, protected policy input or ticket `Kind:` still changes only in a spec-kind PR. André chose no exception by kind or by path, so a spec-kind PR that changes this ADR is covered ([decisions](../../.scratch/superman-v0/agent-merge-decisions.md)).

**2026-12-22 (standing acceptance):** A spec-kind PR that weakens a gate can merge before any human has seen the change, if an instruction that André wrote in advance covers it (spec §9.3, condition 6, decision AM24). This is no waiver: every PR still has to pass the gates, and a gate's change still needs a spec-kind PR, both review axes, the checks and an approver's approval. The PR's list, its record and the message to André after the merge start with each weakened gate. Such an instruction does not cover a PR that changes this ADR.

## Consequences

- Adopt SUP-005 before ticket 01: reject effective `archgate-ignore`, `biome-ignore` and `trivy:ignore` directives in ticket PRs. Inert fixture/example strings are not suppressions; a violation is fixed or its governing rule changes through Gate 1. The Gate 1 bootstrap adds the executable rule; [bootstrap evidence](../../.superman/ci/bootstrap-evidence.md) records its verified scope and the remaining readiness blockers.
- The previously accepted linux-arm64 Archgate self-build is still required: a reviewed v0.61.0 build, release asset and locked checksum replace stale `n/a` notes. Platform execution remains to be proved before the first implementation merge.
- Work that needs a protected-path change (CI workflows, lock, `.claude/settings.json`) is split into a ticket PR plus a spec-kind follow-up PR, which costs an approver one more review (André until the 2026-12-14 amendment above).
- Initial gate configuration and raw checks are an earlier prerequisite, not a follow-up to ticket 01; see the bootstrap completion criteria in spec §17. Later follow-ups activate capabilities only after their implementation is merged.
