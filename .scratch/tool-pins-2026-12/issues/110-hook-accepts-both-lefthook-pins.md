# 110: Let the commit hook accept both reviewed Lefthook pins during the 2.3.3 move

**What to build:** `superman hook pre-commit` accepts exactly two reviewed `lefthook.yml` wrappers, 2.3.2 and 2.3.3. The Lefthook binary on `PATH` and the effective dump must be of the wrapper's own version. `superman init` and `lockTemplate()` keep writing 2.3.2.

**Why:** the hook compares `lefthook.yml` with the template in the same tree. G4 keeps `src/**` out of a spec-kind PR and `lefthook.yml` out of a ticket PR, so no commit can move both, and the hook refuses either half alone. PR #151's description records that its commit was created with Git plumbing for this reason. `WORKFLOW.md` sends every change to `src/**` through a ticket, so this ticket, brought by its own PR, is the lightest form the fix can take.

**End of the transition:** the spec-kind PR that moves `lefthook.yml` and `superman.lock.json` to 2.3.3 follows this ticket and adds ticket 74. Ticket 74 removes 2.3.2 from the reviewed versions, and from its merge on the hook refuses 2.3.2. If that spec-kind PR is dropped, a follow-up ticket removes 2.3.3 instead.

**Relaxed until then:** `.scratch/superman-v0/spec.md` §5.6 and `WRK-001` name 2.3.2 as the one exact pin. Until ticket 74 merges, the hook accepts 2.3.3 beside it.

**Blocked by:** None

**Status:** resolved

**Kind:** behavior

- [x] A tree with the 2.3.3 wrapper runs the gate with the 2.3.3 binary. The test is red on the base.
- [x] A wrapper with the other version's binary or dump is refused.
- [x] An edited or empty wrapper and a wrapper for any other version are refused before Lefthook runs.
