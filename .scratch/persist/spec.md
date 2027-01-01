# Persist

**Status:** findings recorded; Gate 1 persist spec not written. Open decisions remain in [issues/01-persist-findings.md](issues/01-persist-findings.md).

This file is the minimum a new `.scratch/<slug>/` directory needs. G4 discovers a spec slug from `.scratch/<slug>/spec.md` on the base (`.scratch/superman-v0/spec.md` §5.4, `src/gates/pathPolicy.ts`), and G8 requires that file on the base before a later `ticket/persist-<nn>` PR. It is not a persist design spec, and it does not accept persist as product behavior.

The findings, André's decisions, the proposed design, the conflicts with current Superman rules, the rule changes that would be needed, and the decisions still open live in the ticket. A later Gate 1 amendment on `spec/persist-gate1` writes the persist spec. This PR does not amend `.scratch/superman-v0/spec.md`, `WORKFLOW.md`, skills, ADRs, Archgate rules or code.
