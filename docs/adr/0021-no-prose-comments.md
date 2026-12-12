---
Status: accepted
---

# Code carries no prose comments: meaning lives in names, tests, the glossary and ADRs

On 2026-12-12 `main` held 4,746 prose comments in 255 of its 278 TypeScript and JavaScript files. About two thirds only describe what the code does, an eighth only cite a record, and the rest state a reason or a workaround that no test and no record carries. Agents read the code as the documentation, nothing checks a comment, and its text drifts from the code beside it. André decided that day that code, tests and configuration carry no prose comment ([decisions C1–C19](../../.scratch/comment-policy/decisions.md), on [primary-source research](../../.scratch/comment-policy/research.md)). A meaning moves to the place that checks or governs it: a name, a test of one behavior, a `GLOSSARY.md` term, a why ADR for a decision, a workaround ADR for code that compensates for a tool. Only tool directives from a closed list remain.

## Considered Options

| Choice | Reason |
|---|---|
| Every prose comment is covered, documentation comments included, in tests as in source | Selected over keeping JSDoc on exported symbols. A documentation comment restates a signature and drifts like any other comment; `src/` held 441 of them |
| A comment is whatever the language's own tokenizer calls one | Selected over banning all documentation prose and over deciding per language. One definition covers JSDoc, C# `///`, Rust `///` and Haddock. Elixir doc attributes and Python docstrings are code and stay outside the decision |
| A per-file ratchet, then burn-down | Selected over removing every comment first, which is many large PRs while nothing yet stops a new comment, and over checking added lines only, which never lowers the count and re-flags moved code |
| No inline marker that allows one comment | A marker a ticket PR can write is a waiver it grants itself (ADR 0004). A file leaves the rule's scope only by name in protected policy, and only fixtures and generated files do |
| A workaround's reason goes in a workaround ADR | André's choice over the recommended test that pins the tool's behavior beside a name that says what the code compensates for |
| One workaround ADR per file or folder | André's choice over the recommended one per pinned tool. The record is found from the file being changed; each entry names its tool and version so that a pin bump finds it by search |
| The record cites the code by path | Selected over a record id in a test name and over no link at all. A path can be checked for existence, and nothing in code can go stale |
| YAML is covered with TypeScript and JavaScript from the start | André's choice over the recommended source languages first |
| Two mechanisms: an Archgate rule in this repository, and gate G13 with a Biome plugin for adopting repositories | No supported language has a linter rule that forbids every comment. Biome 2.6.4, the pinned linter, cannot see comments from a plugin, and a plugin that throws there still exits 0. Archgate's own comment collector misreads regular-expression literals and JSX, so the rule keeps SUP-005's scanner |

## Consequences

- Not enforceable yet. The [spec](../../.scratch/comment-policy/spec.md) holds both mechanisms, and until one merges the decision binds through review and the instruction in `AGENTS.md`.
- A reason that sat beside its line now sits one file away. `archgate review-context` lists the workaround ADRs whose scope holds a changed file, which is how a reader reaches a reason without a pointer in the code.
- Nothing checks that a workaround still present in code keeps its entry in a workaround ADR. Only the reverse is checked: an ADR whose scope matches no file fails.
- Existing comments are recorded per file and may only fall. Burn-down runs through `src/`, then `test/`, then the protected paths. `.superman/deno-bootstrap/` stays frozen under the ratchet until its files are deleted.
- A spec-kind PR may not change `src/` or `test/`, and a ticket PR may not change a protected path. An area's ADRs and glossary terms therefore merge before the ticket PRs that remove its comments.
- Removing a comment from a `src/` file reopens the mutation dispositions bound to that file's bytes; a burn-down ticket says which ones it reopens.
- A documentation comment that a test runner executes loses its examples with the comment. They move to ordinary tests first.
- A test case checks one behavior, and its title states subject, condition and outcome. A test file is `<area>.<topic>.test.ts` when it runs in-process and `<area>.<topic>.process.test.ts` when it starts the real CLI or tool. Neither a title nor a file name states how the test came about.
