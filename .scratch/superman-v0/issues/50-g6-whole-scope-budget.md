# 50: Raise the whole-scope mutation budget so the 94-file refresh fits the slow lane

**Milestone:** M7 (follow-up of 45/48)

**What to build:** The 94-file whole-scope baseline refresh (decision 68, PR #61) does not fit the executed slow-lane budget. `src/gates/stageMutation.ts` sets `SLOW_REFRESH_STRYKER_MS = 7_200_000` (120 min) as the aggregate deadline shared by the dry-run count (≤11 min), the measurement, and the isolated timeout replays (≤25 min). PR #61's `g6-slow` run 48808033983 died exactly on that deadline (`spawn pnpm ETIMEDOUT`, receipt `durationMs` 7,219,228) with `inputIntegrity` failing ("whole-tree mutated during gate run") as its deterministic consequence — at the declared concurrency 4, which is already on main (ticket 45's parity fix, PR #54, `65b59b2`). Raise the refresh budget so the corpus fits deterministically: `SLOW_REFRESH_STRYKER_MS` 120→135 min (`8_100_000` ms), `SLOW_REFRESH_JOB_CAP_MS` and `WHOLE_SCOPE_JOB_CAP_MS` 135→150 min (`9_000_000` ms), `WHOLE_SCOPE_MS` likewise 135 min — leaving the changed-line lanes, the fast lane, the dry-run cap, and the 140-minute workflow job ceiling (PR #61's `ci.yml`) unchanged.

**Blocked by:** 45

**Status:** ready-for-agent

**Kind:** behavior

**Protected-path follow-up:** `spec/superman-v0-gate-ci` (PR #61) aligns its spec.md/WORKFLOW.md/ci.yml lane-deadline text (75 vs 120 vs 135 vs 140) to the executed 135-minute deadline inside the 140-minute job cap, re-measures the 94-file baseline, and records the measured score in `superman.ratchet.json` before exact-head approval (decision 68(e)).

- [ ] Red-first tests asserting the executed constants (`SLOW_REFRESH_STRYKER_MS`, `SLOW_REFRESH_JOB_CAP_MS`, `WHOLE_SCOPE_MS`, `WHOLE_SCOPE_JOB_CAP_MS`) expect `8_100_000` / `9_000_000` and fail on `origin/main` (where they are `7_200_000` / `8_100_000`), then pass on the candidate (G9 red–green replay).
- [ ] The four constants change as declared; the changed-line slow lane, the fast lane, and the dry-run cap stay byte-identical; no other behavior changes.
- [ ] No `spec.md`, `WORKFLOW.md`, `ci.yml` or `bootstrap.json` edits (those belong to the protected-path follow-up); no policy/manifest changes.
- [ ] Full suite green; `superman gate pre-commit` / `superman gate pre-pr` pass.
