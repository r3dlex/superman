# 142: Raise G9 refactor-replay per-test vitest timeout to 180s via argv override

**What to build:** Append a --testTimeout=180000 argv override to the vitest command constructed in runRefactorReplay (src/gates/replay.ts) so that the full-suite per-commit refactor replay is not bound by the repository's vitest.config.ts testTimeout of 60_000 ms. The override is added only when the configured test argv is a vitest command and does not already carry a --testTimeout flag. Behavior replay (runBehaviorReplay) is unchanged.

**Blocked by:** None

**Status:** ready-for-agent

**Kind:** behavior

1. Add REFACTOR_REPLAY_TEST_TIMEOUT_MS = 180_000 next to the existing timeout constants in src/gates/replay.ts.
2. In runRefactorReplay, build testArgv for vitest commands by appending --no-cache (when absent) and --testTimeout=180000 (when no --testTimeout* or --test-timeout* flag is already present). Non-vitest runners and behavior replay are untouched.
3. Update the existing argv assertion in test/gate.replay.test.ts to expect ["exec", "vitest", "run", "--no-cache", "--testTimeout=180000"].
4. Add red-first tests proving: (a) a pre-configured --testTimeout is not duplicated; (b) --testTimeout=180000 is appended when absent; (c) non-vitest runners receive no --testTimeout.

**Why this ticket exists:** PR #264 (ticket 138, refactor kind) fails G9 on GitHub's ubuntu-24.04-arm runner. The refactor replay runs the full uncached test suite at each commit. Ticket 87 raised the overall per-commit subprocess timeout to DEFAULT_REFACTOR_REPLAY_TIMEOUT_MS = 600_000, but the per-test timeout inside vitest remains 60_000 ms from vitest.config.ts. Spawn-heavy test files (gate.*, wiki.check, comments.record, init.complete, vault) individually exceed 60s per test on the slow ARM cloud runner, causing per-test timeouts roughly 186s into the replay. The behavior replay is unaffected because it runs only the changed-file subset. Raising the per-test timeout to 180s for the refactor replay path only gives spawn-heavy tests sufficient headroom on slow runners without weakening the behavior replay's tighter bound.

**Scope boundary:** src/gates/replay.ts, test/gate.replay.test.ts, and this ticket file. Zero protected paths. Zero prose comments. Behavior replay path unchanged.