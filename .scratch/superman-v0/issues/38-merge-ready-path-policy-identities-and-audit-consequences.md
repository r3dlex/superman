# 38: `merge-ready` path policy, execution identities and mutation-audit consequences

**Milestone:** M8

**What to build:** Build the `superman merge-ready` checks that §9.2's arming order gives this ticket (gate1-preparation decision 59). Condition 5's path policy, the effective policy compliance the original ticket 07 named, is recomputed from `gh api …/pulls/<n>/files` with ticket 05's G4 policy and never trusted from CI. The §5.5/§8 execution identities with complete quality accounting, and the §5.10 runtime identities, are read from ticket 06's CI receipts and checked against protected policy and forge/operator evidence. §5.4's mutation-audit consequences block source merges. This runs the PR-owned checker; it is not an independent evaluator (ADR 0001).

**Blocked by:** 05, 06, 07

**Status:** blocked

**Kind:** behavior

**Protected-path follow-up:** None.

- [ ] A fixture with a fake `gh` covers condition 5 failing alone: a changed file outside its PR kind's paths fails, recomputed from the forge's file list, while the CI receipt reports G4 `pass`.
- [ ] **(2026-11-28, M07's merge consequences from Gate 1, first proved here)** Consume §5.4's mutation-audit contract through public merge-ready fixtures and fixture audit records: unresolved critical findings block affected source work (all source work if attribution is unbounded), and fourteen days without accepted required broad evidence blocks source merges. Before first acceptance the clock starts at activation; failed/partial/unrelated runs do not reset it. Recovery requires fresh complete accepted evidence and resolved critical findings. Preserve owned findings/two-working-day triage and reject missing or failed canonical delegation; ticket 23's later optimization-safety ledger is a separate contract.
- [ ] Under §5.5/§8, reject unapproved/mismatched existing self-hosted profiles, forged environment-only identities and hosted substitutions. Verify actual native-platform/tool/environment/access identities and complete quality accounting against protected policy and forge/operator evidence; labels alone prove none of them. Historical receipts remain historical. No new VM/App/independent-publisher prerequisite is introduced.
- [ ] Required §5.10 actual-runtime/config/permission/source-or-compiled evidence is validated independently of Node-compatible labels and candidate assertions; missing/mismatched identities block. Runtime grants cannot establish credential separation, exact-head approval or a sandbox. Historical Node evidence, including the bounded SUP-005 fixture result, cannot become Deno/native-matrix admission proof.
- [ ] merge-ready's declared scope covers every §9.2 check: the output no longer names ticket 38, and the approver's by-hand checks for these parts end.

**Carried from ticket 07 (2026-12-04).** The execution-identity admission half of the former ticket 02 bullets 9–10: unknown or missing required runtime/profile/runner identities block.

`spec/superman-v0-gate-ci`'s broad-audit activation waits for this ticket, so §5.4's fourteen-day stop is enforced from the clock's first day (gate1-preparation decision 59).

Start with a PR whose forge file list touches a protected path while its CI receipt reports G4 `pass`; admission must fail.
