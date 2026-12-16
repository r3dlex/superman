---
id: GEN-001
title: Every Archgate ADR links an existing docs/adr decision
domain: general
rules: true
files: [".archgate/adrs/*.md"]
---

Source: docs/adr/0002-two-adr-tiers.md

## Context

superman keeps two ADR tiers: short Pocock "why" ADRs in `docs/adr/` and Archgate ADRs here — enforced rules with companion `.rules.ts` files, plus ADR 0021 workaround ADRs (`domain: workaround`, `rules: false`) that record tool-compensating code with a `files:` scope for `archgate review-context`. Without a link to an accepted why-ADR, a rule or workaround record can outlive, precede, or drift from the decision that justified it.

## Decision

The first non-empty line of every Archgate ADR body is `Source: docs/adr/NNNN-slug.md`, that file exists in the repository, and its YAML frontmatter declares `Status: accepted` (GC07). Workaround ADRs (`rules: false`) obey this rule too, linking `Source: docs/adr/0021-no-prose-comments.md` alongside `SUP-011/workaround-adr-valid`.

## Do's and Don'ts

- Do write the `Source:` line directly under the frontmatter.
- Do create the `docs/adr/` decision first (Pocock `domain-modeling`), then derive the rule (overlay `adr-rule`).
- Don't point several unrelated rules at a decision that does not mention them.
- Don't leave the line out for "obvious" rules.

## Consequences

### Positive

- Every enforced rule is traceable to a reviewed decision.

### Negative

- One more line per ADR.

### Risks

- The link proves existence, not relevance; Gate 1 review covers relevance.

## Compliance and Enforcement

- Rule `source-link` reads each scoped ADR and reports a missing, malformed or dangling `Source:` line.
- Rule `source-accepted` reads each linked why-ADR and fails closed unless its YAML frontmatter declares a single `Status: accepted` entry (rejecting `Status: proposed`, any other status, duplicate `Status` fields, or missing frontmatter).

Both rules check every `.archgate/adrs/*.md` (including this ADR and ADR 0021 workaround ADRs with `rules: false`), so they are always active.

## References

- docs/adr/0002-two-adr-tiers.md
- docs/adr/0021-no-prose-comments.md
- spec §10, §11.1 (GEN-001)
