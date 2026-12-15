# 22: G13's tests and their fixture no longer name the retired count rule

**What to build:** An agent reading G13's tests finds no title, helper or fixture name that says the Archgate rule reads or accepts a baseline file, because once `spec/comment-policy-g13-arm` has merged no Archgate rule reads one (C26). Each is named by the behavior it checks or by what the fixture holds. At `0afa701c` three places name the rule: the test in `test/gate.comments.baselines.test.ts` titled "gate pre-pr passes G13 on the SUP-011 fixture baseline the Archgate rule's tests accept when a listed file's count equals its baseline", the helper it calls, `sup011FixtureBaseline`, with the fixture that helper reads, `test/fixtures/comment-baselines.sup011.json`, and the test in `test/commentBaselines.unit.test.ts` titled "accepts a decision, directives and counts in the shape the Archgate rule reads". Behavior does not change (spec *Testing Decisions*; C26; stories 28 and 29).

**Blocked by:** spec/comment-policy-g13-arm

**Status:** ready-for-agent

**Kind:** refactor

**Protected-path follow-up:** None.

- [ ] Neither test title names SUP-011 or the Archgate rule; each states subject, condition and outcome (story 28).
- [ ] The helper and the fixture file are named by what the fixture holds, not by the rule it was first written for (story 29), and the test that reads the fixture checks what it checked before.
- [ ] `grep -rnE "sup011|SUP-011 fixture|Archgate rule's tests|shape the Archgate rule reads" test/` prints nothing.
- [ ] Behavior is unchanged: G9's refactor replay passes the full suite at every commit, G6 passes or is `n/a`, and no behavior a test checks is dropped. Code review checks that no assertion is removed or loosened, and that a case split into one case per scenario keeps every assertion of the case it replaces.
- [ ] Every file the PR changes measures at most as many prose comments on the head as on the base.

Start with the fixture and its helper, renamed together in one commit.
