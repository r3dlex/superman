# 179: G9 approved-base behavior replay for a Deno test runner

**What to build:** Today `runBehaviorReplay` accepts only a Vitest command (`isVitestCommand` in `41be322:src/gates/replay.ts`) and records `kind: "unimplemented"` with `G9: approved-base replay is not implemented for runner ...` for a repository whose `gates.test` is the Deno test command (for example `["deno", "test", "--allow-read", "--allow-write", "--allow-run=deno", "tests"]`). After this ticket, G9's approved-base behavior replay supports a configured Deno test command: it runs the added or changed test files from the candidate against the approved-base implementation and against the candidate with the same explicit test argv, and classifies a genuine assertion failure or missing behavior/symbol on the base with all replayed tests passing on the candidate as the existing red–green `behaviorReplay` receipt. It preserves G9's existing fail-closed rules: syntax, fixture, tool, config, unhandled error, skipped/ignored/pending test, missing or incomplete reporter/completion evidence, wrong exit status and undeclared test identities all fail closed, never pass and never produce a feature-red result. Refactor replay continues to execute every commit in the range with the configured command and keeps all commits green. The replay stays uncached and independent of narrowed G2 selection (spec §5.4 *Behavior replay (G9)*, ticket 179).

**Why this ticket exists:** a Deno-only repository configures `gates.test` as `deno test ...`; the umbrella adoption's behavior ticket PR (r3dlex/ai-tool-workspace ticket 07, PR #146) reached G9 and received the `unimplemented` failure for `runner deno test --allow-read --allow-write --allow-run=deno tests`, which fails closed but prevents every behavior ticket from passing G9 until Deno replay exists ([deno-only-gate-decisions.md](../deno-only-gate-decisions.md), *G9 — approved-base behavior replay for a Deno test runner*).

**Scope boundary:** `src/gates/replay.ts` and its tests (plus the Deno-only repository fixture seam tests); unchanged: Vitest replay behavior, refactor replay's commit enumeration, the G9 receipt schema and classification vocabulary, all gates and all protected paths. If a protected path must change, stop and record the exact spec-kind follow-up instead.

Citations name `main` at `41be322`, because in this ticket's own PR G8 checks a citation without a commit against the changed tree.

**Blocked by:** none

**Status:** ready-for-agent

**Kind:** behavior

**Protected-path follow-up:** None.

- [ ] Red-first test at the §16 Deno-only repository fixture seam: a temporary Deno-only git repository whose `gates.test` is a Deno test command, with a behavior change whose added/changed test fails an assertion (or a compiler-confirmed missing behavior/symbol) on the approved base and passes on the candidate, returns exit 0 from G9 with a `behaviorReplay` receipt carrying base feature-red and candidate pass; red on base with `kind: "unimplemented"`.
- [ ] Red-first tests keep G9 fail-closed for a Deno runner: a candidate test failure, a syntax/tool/config/fixture or unhandled error, an ignored/skipped test, a missing or corrupt report/completion, inconsistent test identities or counters, a non-configured/unsupported runner, and an undeclared `n/a` each fail and never report a pass or feature-red success.
- [ ] Refactor replay still enumerates and replays every commit in the base..candidate range with the configured Deno test command, including a commit whose suite fails; it never skips tests or commits and never weakens the refactor-green rule.
- [ ] Vitest replay behavior and all existing G9 tests stay green unchanged.
- [ ] G9 red–green replay fails on the approved base and passes on the candidate, and all mutants on the changed lines are killed.
- [ ] Zero new prose comments are introduced (G13 passes cleanly) and no protected path is modified.
- [ ] `superman gate pre-commit` passes cleanly.
