# 135: G1 names a rule that broke off

**What to build:** When an Archgate rule breaks off, G1 fails with a reason that says so, names the rule and gives Archgate's error. Today the reason is `G1: archgate check --strict reported pass=false, totalViolations=1`, although no rule found a violation. No verdict changes: every report that fails G1 today still fails it, and every report that passes still passes.

**Blocked by:** none

**Status:** ready-for-agent

**Kind:** behavior

**Protected-path follow-up:** None.

Citations name `main` at `78182946`. The code is `archgateViolationCount` and `evaluateArchgateReport` in `78182946:src/gates/directGates.ts:190-278`.

1. **A rule that broke off** is an entry of the report's `results` with a text in `error`. Archgate 0.63.0 writes one when a rule throws, when it runs longer than 30 seconds, and when it refuses the rule file. The entry's `status` is then `error`, and the report counts it in `ruleErrors`.
2. **The reason** names each such rule in the order of the report, with Archgate's text unchanged:
   `G1: archgate did not finish SUP-005/no-inline-suppression: Rule no-inline-suppression timed out after 30000ms`.
   A second rule follows after `; `, without the words before it: `; SUP-002/no-shell-true: <its error>`.
3. **The kind** is `incomplete-report`, as for an ADR whose rules did not run (ticket 118): the check is not complete.
4. **When rules also found violations,** both stand in the reason and the kind stays `failed-command`: `G1: archgate check --strict reported pass=false, totalViolations=<n>; archgate did not finish <as in point 2>`. `<n>` no longer counts the rules that broke off, so it is `failed` + `errors`. This count was never the number of violations: a rule with one violation counts once in `failed` and once in `errors`. That stays.
5. **Everything else keeps its reason and kind,** also a report that counts `ruleErrors` and names no rule. Archgate 0.63.0 writes no such report; `78182946:test/gate.ciParity.test.ts:4387-4397` holds that case and stays as it is. The refusals before this check (no JSON report, no rule at all) come first, as today.

**Why this ticket exists:** Archgate gives each rule 30 seconds, and there is no option for it. On a busy machine a rule can reach that limit without a finding. The reason then reads like one violation, and whoever sees it looks for a violation that does not exist, or starts the gate again without knowing why it failed. `spec/superman-v0-sup-005-speed` makes the one rule fast that reached the limit. The next slow rule, or a rule file with a fault, would fail with the same misleading reason.

**`gate pre-commit` does not change.** It prints Archgate's own output, and that output names the rule and its error.

**Scope boundary:** `src/gates/directGates.ts` and tests. The rules, the 30 seconds, the arguments of `archgate check`, `src/gates/preCommit.ts` and every protected path stay as they are. G1 does not run a rule again after it broke off: a second run would hide a rule that is too slow.

**Order:** landing before ticket 70, which splits `src/gates/directGates.ts` and has to keep G1's results as they are, is preferred. It is not a condition. Tickets 111 and 115 change other lines of the same file; whoever merges second rebases.

**Where the tests enter:** at `runG1Archgate`, the exported function that holds the fault. The tests with a stand-in for Archgate join `test/gate.directGates.test.ts`. One test with the real pinned Archgate joins `test/gate.archgateRules.process.test.ts`: only it shows that Archgate's report has the form that point 1 reads.

- [ ] Red-first test with the real Archgate: a rule of the fixture repository throws. G1 fails with the kind and reason of points 2 and 3. It is red on base because the reason says `totalViolations=1`.
- [ ] Red-first tests with a stand-in: one rule that timed out, with the report that Archgate 0.63.0 writes for it; two rules that broke off; one that broke off beside one with a violation; one that reported a violation before it broke off. Each compares the whole result.
- [ ] A report that counts `ruleErrors` and names no rule, and an entry of `results` that is no object, keep today's reason and kind.
- [ ] No existing test changes.
- [ ] Zero new prose comments are introduced (G13 passes cleanly) and no protected path is modified.
- [ ] `superman gate pre-commit` passes cleanly.
