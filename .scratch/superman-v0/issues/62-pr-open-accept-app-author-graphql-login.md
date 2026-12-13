# 62: Accept GitHub App GraphQL `app/<slug>` author in `superman pr open` view verification

**Milestone:** M7

**What to build:** Extend `PullRequestView` and `verifyView` in `src/pr.ts` so `superman pr open` accepts GitHub CLI's GraphQL `gh pr view --json author` representation for a GitHub App agent identity (`{ "is_bot": true, "login": "app/<slug>" }` or omitted `is_bot`) alongside the exact `<slug>[bot]` login, while still failing closed on `is_bot: false` or non-boolean `is_bot` values, wrong App slugs, `app/<login>` in `machine-user` mode, missing, empty, or non-string `author.login`, missing `author`, and human or approver logins, and keeping REST `repos/.../pulls` open-PR listing (`entry.authorLogin`) strictly matched against `identity.expectedAuthor()`.

**Blocked by:** None

**Status:** resolved

**Kind:** behavior

**Protected-path follow-up:** None.

- [ ] `PullRequestView["author"]` in `src/pr.ts` includes optional `is_bot?: boolean`, and `verifyView` delegates author checks to a helper (`matchesViewAuthor`) using strict `===` comparison that accepts exact `author?.login === expected` (preserving `machine-user` mode and `<slug>[bot]` REST/mock views) and, when `expected` is a GitHub App bot login (`<slug>[bot]`), also accepts GraphQL `login === "app/<slug>"` only when `author?.is_bot` is `true` or `undefined`.
- [ ] `verifyView` refuses (exit `1`) `author: { is_bot: false, login: "app/<slug>" }`, non-boolean `is_bot` values (`null`, `"false"`, `0`, `{}`), `author: { is_bot: true, login: "app/<other>" }`, `app/<login>` in `machine-user` mode, missing `author`, missing, empty, or non-string `author.login`, and human or approver logins.
- [ ] REST open-PR listing (`repos/.../pulls` `entry.authorLogin !== identity.expectedAuthor()`) remains strict exact-match.
- [ ] Red-first behavior tests in `test/pr.open.test.ts` fail with `AssertionError` against `origin/main` and pass against the candidate (G9 red–green replay), with 100% line/branch coverage and 100% Stryker changed-hunk mutation kill on `src/pr.ts`.
