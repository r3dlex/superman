# Domain Docs

How the engineering skills should consume this repo's domain documentation when exploring the codebase.

## Before exploring, read these

- **`GLOSSARY.md`** at the repo root.
- **`docs/adr/`**: read ADRs that touch the area you're about to work in. Their enforced rules live in `.archgate/adrs/`, and so do the workaround ADRs that explain code compensating for a tool (ADR 0021).

## File structure

Single-context repo:

```
/
├── GLOSSARY.md
├── docs/adr/            ← why each decision was made
└── .archgate/adrs/      ← the decisions' enforced rules and the workaround ADRs
```

## Use the glossary's vocabulary

When your output names a domain concept (in a ticket title, a refactor proposal, a hypothesis, a test name), use the term as defined in `GLOSSARY.md`. Don't drift to synonyms the glossary explicitly avoids.

If the concept you need isn't in the glossary yet, that's a signal: either you're inventing language the project doesn't use (reconsider) or there's a real gap (note it for `/domain-modeling`).

## Flag ADR conflicts

If your output contradicts an existing ADR, surface it explicitly rather than silently overriding:

> _Contradicts ADR 0004 (no waivers), but worth reopening because…_
