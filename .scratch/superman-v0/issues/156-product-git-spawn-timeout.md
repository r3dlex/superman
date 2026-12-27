# 156: Fail closed on product Git spawn timeouts

**What to build:** Give the product Git wrapper a finite default timeout of 300 seconds and an explicit per-call `timeoutMs` override. Expiry kills the child and returns a tool error naming the Git operation instead of waiting indefinitely or leaving survivors. No environment variable or config field is added; the provisional default can be recalibrated later from ticket 154's observed P99 evidence through another spec PR.

**Blocked by:** None

**Status:** ready-for-agent

**Kind:** behavior

**Protected-path follow-up:** None.

**Why this ticket exists:** `src/git.ts` calls `exec` without `timeoutMs`, and `src/exec.ts` arms its kill timer only when that value is set. Snapshot materialization and gate inspection therefore have no product-level bound on a loaded machine. A finite default turns an indefinite hang into fail-closed, diagnosable evidence; explicit overrides preserve known slow operations.

**Scope boundary:** `src/git.ts`, `test/git.test.ts` and this ticket file. No config, schema, workflow or protected-path changes.

- [ ] A red-first test supplies a short `timeoutMs` override through the new option and proves the unmodified wrapper ignores it; the candidate returns a named tool error within that deadline and leaves no child process.
- [ ] The default constant is exactly 300000 ms, an explicit per-call value replaces it, and existing callers that supply no override retain their arguments and output behavior.
- [ ] Expiry tests cover both successful-output and failing-Git paths, preserve stderr/operation context without printing environment secrets, and verify child cleanup.
- [ ] G9 red–green replay passes, zero prose comments or protected-path edits are introduced, and `superman gate pre-commit` passes cleanly.

Next action: after this spec merges, claim ticket 156 on `ticket/superman-v0-156` and implement the short-deadline red-first test before changing the wrapper.
