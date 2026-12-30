# 173: Fix G9 refactor replay on merge commits from main

**What to build:** Identify and fix the root cause of G9 refactor replay failing on a merge commit from main, deterministically and without weakening G9. Reproduce PR #310's macOS bootstrap run `52722625893`, job `163171926150`, where G9 reported `G9: refactor commit 4e6a63f7a1ce846b47869df57e3532062954d8b5 failed: exit 1` and appended `29 variable(s) of the caller were not passed on; declare a needed name in gates.env of superman.config.json`. Capture the actual failing test/command output at that merge commit and its parents instead of treating the appended advisory as the cause: `withLeftOut` appends that line to any failed replay tool, and adding names to `gates.env` without proof would not fix an unrelated failure. Keep replaying every commit between base and candidate with the full suite; do not skip merge commits, exclude tests, narrow scope, accept flaky retries, or weaken assertions, timeouts or gate selection. Add regression coverage at the public G9/CLI process seam for a refactor branch whose range includes a merge commit from main, proving red on the current base and green on the fix.

**Blocked by:** None

**Status:** ready-for-agent

**Kind:** behavior

**Protected-path follow-up:** None if the fix stays in `src/gates/replay.ts`, directly related source/tests, and this ticket. If diagnosis proves a protected path (`superman.config.json`, `.superman/**`, `.github/workflows/**`, `.archgate/**`) must change, stop and record the exact spec-kind follow-up instead of editing protected paths here.

**Why this ticket exists:** A refactor PR branch that merges `origin/main` can fail G9 replay on the resulting merge commit even when the branch's ordinary test suite and local checks pass. The old CI output at `4e6a63f7a1ce846b47869df57e3532062954d8b5` shows only `exit 1` plus the environment advisory, so the real cause is not yet recorded and must be diagnosed from reproduction. G9 must remain a real full-suite replay over every commit; the fix must make refactor branches with main-merge commits pass deterministically rather than excluding merge commits or relaxing the replay.

- [ ] Root cause is demonstrated from the exact failing test/command output at `4e6a63f7a1ce846b47869df57e3532062954d8b5` and its parents, including why the merge commit from main differs from ordinary branch commits.
- [ ] A red-first regression at the public G9/CLI process seam covers a refactor branch with a merge commit from main and fails on the current base for the diagnosed cause; it passes on the fix.
- [ ] G9 still enumerates and replays every commit in the range with the full configured suite and unchanged assertions/timeouts; no merge commit, test file or failure is skipped, retried away or waived.
- [ ] Focused tests, G9 replay, `tsrs --noEmit`, `biome ci`, `knip`, and `superman gate pre-commit` pass with zero prose comments and zero protected-path edits (or the exact protected follow-up is recorded if diagnosis proves one necessary).
