# Regression-test ticket kind — decisions

**Date:** 2026-12-31. **Source:** André's ruling on r3dlex/ai-tool-workspace ticket 07 (#146).

## Ruling (verbatim)

> Reclassify ticket 07 as a regression-test ticket via spec PR after confirming it was never a bug fix; keep G9 as-is.

## Confirmation for ticket 07

- Commit `68ee75f` on the ticket 07 branch adds 13 assertions to `tests/link_repos_test.ts` and changes no other file; `scripts/link-repos.ts` is unchanged. The ticket asks only for those assertions, and PR #146 records that the script and all protected paths are unchanged. Ticket 07 was never a bug fix.
- The added assertions lock in behavior the approved base already has: a refused link run leaves `.git/info/exclude` untouched (umbrella spec decision 6). They pass against the real script because no product behavior changes.
- Mutation evidence already reported by PR #146: with an uncommitted mutant that hoists the exclude write above planning, 27 tests pass and 7 fail on the new exclude assertions; after restoring the script, 34 pass.
- `Kind: behavior` cannot admit this change: with ai-tool-workspace's configured Deno test command, G9 records `unimplemented` and fails closed because approved-base replay is not implemented for that runner (ticket 179 implements Deno behavior replay). Once such replay exists, overlaying the candidate test file on the approved-base implementation still fails with `G9: tests already pass on base`, because the assertions lock in behavior the base already has. Reclassifying to `refactor` would drop new-assertion evidence for a test-only change; `knowledge` is content-only. The narrow `regression-test` kind gives test-only existing-behavior work its own route while leaving G9 unchanged for every other ticket.

## Agent's choices for review

- **Kind name and scope:** `Kind: regression-test`, declared at Gate 1 and read from the approved base like `knowledge`. Only an approved-base ticket may declare it; a brought ticket may not declare it.
- **Path boundary:** the ticket PR may change only regular files matching the configured `paths.tests` or `paths.testSupport` globs, its own ticket `Status:` line, and `wiki/log.md` for its required current-PR entry (as `chore/skills-*` allows it; G12 still validates the entry). Deletions of test or test-support files are refused, at least one changed test file matching `paths.tests` must remain on the candidate, and protected paths, governed writes, ratchets, comment baselines, source, docs, other wiki paths, config and other tracker paths are refused.
- **G9 and evidence:** for `Kind: regression-test`, G9 is `n/a (regression-test ticket)` through the existing reviewed declared-`n/a` path, for every configured test runner, while G6 reports its existing test-only `n/a` (`no changed product mutation scope`); `merge-ready` accounts for both and requires neither `behaviorReplay` nor `refactorReplay`. G9 does not change for `behavior`, `refactor` or `knowledge`. The PR's `## Evidence` section records mutation evidence: the new or tightened test fails against a deliberately broken line or uncommitted mutant of the existing implementation and passes once restored; both runs and the injected fault are recorded and the broken change is never committed. As with a burn-down ticket's broken-line evidence (comment-policy C35), the exact-head review and approval hold this description text; no gate parses it.
- **Upstream support and pinning:** ticket 184 implements this in `r3dlex/superman` with tests, leaving G9 behavior/refactor/knowledge and Deno behavior-replay ticket 179 unchanged. After ticket 184 lands and a Superman build containing it is installed or pinned on the adopting repository's runners, a separate r3dlex/ai-tool-workspace spec PR may change ticket 07's Kind line to `regression-test`; that reclassification and the runner pin update are outside this Superman spec PR. Ticket #146 keeps its test-only diff and its recorded mutation evidence.
