# 182: init output without prose comments

**What to build:** the generated hook body and CODEOWNERS carry prose comments today (`41be322:src/templates/runtime.ts` `HOOK_BODY` and `41be322:src/templates/agents.ts` `codeownersTemplate`; ADR 0021). After this ticket, init's generated hook body and CODEOWNERS carry no prose comments; meaning moves to names, tests and docs (decision D6).

**Why this ticket exists:** G13's no-prose-comments policy (ADR 0021, `.scratch/comment-policy/spec.md`) applies to generated files too, and init's templates are the largest remaining source of generated prose comments ([deno-only-gate-decisions.md](../deno-only-gate-decisions.md), D6).

**Scope boundary:** `src/templates/runtime.ts` and `src/templates/agents.ts` and their tests. Unchanged: the generated files' behavior, byte-stability, and all protected paths; the committed `.superman/hooks/pre-commit` asset is handled only by the named protected-path follow-up.

Citations name `main` at `41be322`, because in this ticket's own PR G8 checks a citation without a commit against the changed tree.

**Blocked by:** none

**Status:** ready-for-agent

**Kind:** behavior

**Protected-path follow-up:** `spec/superman-v0-init-comment-free-hook`: regenerate the committed protected `.superman/hooks/pre-commit` asset from the comment-free `hookTemplate()` so `test/committed.assets.test.ts` passes without a ticket-PR protected-path edit.

- [ ] Red-first test proves the generated hook body and CODEOWNERS contain zero prose comments using the template output and an explicit comment scanner (G13's extension-based language dispatch does not scan extensionless `.superman/hooks/pre-commit` or `CODEOWNERS`), while remaining byte-stable and functional; red on base.
- [ ] Every constraint a removed comment carried is still enforced by a named identifier, a test or a doc, named in the PR description.
- [ ] G9 red–green replay fails on the approved base and passes on the candidate, and all mutants on the changed lines are killed.
- [ ] Zero new prose comments are introduced anywhere (G13 passes cleanly) and no protected path is modified by the ticket PR; the committed `.superman/hooks/pre-commit` asset is regenerated only in the named follow-up.
- [ ] `superman gate pre-commit` passes cleanly.
