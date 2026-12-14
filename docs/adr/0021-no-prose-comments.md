---
Status: accepted
---

# Code carries no prose comments: meaning lives in names, tests, the glossary and ADRs

On 2026-12-12 `main` held 4,746 prose comments in 255 of its 278 TypeScript and JavaScript files. By keyword over 3,405 logical comments, in classes that overlap, about 65% only describe what the code does, 17% state a reason, 13% cite a record, 8% mention mutation testing and 2% name a workaround or a tool version. Agents read the code as the documentation, nothing checks a comment, and its text drifts from the code beside it. André decided that day that code, tests and configuration carry no prose comment ([decisions C1–C19](../../.scratch/comment-policy/decisions.md), on [primary-source research](../../.scratch/comment-policy/research.md)). A meaning moves to the place that checks or governs it: a name, a test of one behavior, a `GLOSSARY.md` term, a why ADR for a decision, a workaround ADR for code that compensates for a tool. Only tool directives remain, each listed in protected policy.

## Considered Options

| Choice | Reason |
|---|---|
| Every prose comment is covered, documentation comments included, in tests as in source | Selected over keeping JSDoc on exported symbols. A documentation comment restates a signature and drifts like any other comment; `src/` held 441 of them |
| A comment is whatever the language's own tokenizer calls one | Selected over banning all documentation prose and over deciding per language. One definition covers JSDoc, C# `///`, Rust `///` and Haddock. Elixir doc attributes and Python docstrings are code and stay outside the decision |
| A per-file ratchet, then burn-down | Selected over removing every prose comment first, which is many large PRs while nothing yet stops a new one, and over checking added lines only, which never lowers the count and re-flags moved code |
| No inline marker that allows one prose comment | A marker a ticket PR can write is a waiver it grants itself (ADR 0004). A file leaves the rule's scope only by a pattern in protected policy, and only fixtures and generated files do |
| A workaround's reason goes in a workaround ADR | André's choice over the recommended test that pins the tool's behavior beside a name that says what the code compensates for |
| One workaround ADR per file or folder | André's choice over the recommended one per pinned tool. The record is found from the file being changed; each entry names its tool and version so that a pin bump finds it by search |
| The record cites the code by path | Selected over a record id in a test name and over no link at all. Nothing in code can go stale. A path could be checked for existence, but the spec builds no such check beyond the workaround ADR check |
| YAML is covered with TypeScript and JavaScript from the start | André's choice over the recommended source languages first |
| Two mechanisms: an Archgate rule in this repository, built first, and gate G13 for adopting repositories, with a Biome plugin that complements it in the editor | André's choices. C16, whose first answer was "Biome plugin", put both mechanisms in the spec. On 2026-12-13 C22 ordered the rule before G13, and C21 made superman's own scanner G13's TypeScript and JavaScript source rather than the plugin: G13 then needs no Biome bump, and a Biome suppression comment cannot silence it. No built-in rule of the linters superman's supported languages use forbids every comment; a third-party ESLint plugin does, and superman does not use ESLint. A Biome plugin can read comments from 2.6.9; on the pinned 2.6.4 it cannot, and a plugin rule that throws there is reported as information with exit 0; from 2.6.5 such a rule fails the run. Archgate's own comment collector misreads regular-expression literals and JSX, so the rule keeps SUP-005's scanner. Not chosen: a Deno lint plugin, which read every comment in the research test; superman's lint gate is Biome (ADR 0009), and the Deno lint plugin API is experimental too ([research](../../.scratch/comment-policy/research.md), section 3). On 2026-12-14 C26 decided that the rule's count check retires when G13 is armed in this repository, and its workaround ADR check stays |

## Consequences

- Not enforceable yet. The [spec](../../.scratch/comment-policy/spec.md) holds both mechanisms, the Archgate rule first, and until it merges the decision binds through review and the instruction in `AGENTS.md`.
- This amends ADR 0002, under which a decision that cannot be checked mechanically stays only in `docs/adr/`: a workaround ADR is an Archgate ADR with no rule of its own. Archgate's `files:` scope is what lets `archgate review-context` find the record from a changed file, and its mechanical checks are GEN-001's `Source:` line and the rule the comment-policy spec adds, which includes that the scope matches a tracked file.
- A reason that sat beside its line now sits one file away. `archgate review-context` lists the workaround ADRs whose scope holds a changed file, which is how a reader reaches a reason without a pointer in the code.
- Nothing checks that a workaround still present in code keeps its entry in a workaround ADR. The spec's rule adds the reverse check: a workaround ADR whose scope matches no file fails. Archgate itself passes such an ADR silently.
- Existing prose comments are counted per file. Each file's baseline may fall or hold, and rises only in a spec-kind PR that cites a decision. Burn-down runs through `src/`, then `test/`, then the protected paths. `.superman/deno-bootstrap/` stays recorded and is not burned down; its prose comments leave with its files.
- Where G13 runs, this extends ADR 0004's expressly permitted ratchet tightening: a ticket PR may lower a file's baseline, remove a baseline entry when tightening an existing tracked file to zero, deleting a file, or renaming a file while clearing its prose comments (G13 enforces that every surviving unlisted file has count zero), and move a baseline with a file it renames. Unlike a mutation profile, removing or moving a baseline needs no Gate 1 review. The comment-policy spec proposes that for André's review. ADR 0004 gains its dated amendment in the spec-kind PR that adds G13 to the v0 spec's gate table.
- A spec-kind PR may not change `src/` or `test/`, and a ticket PR may not change a protected path. An area's ADRs and glossary terms therefore merge before the ticket PRs that remove its prose comments.
- Removing a comment from a `src/` file reopens the mutation dispositions bound to that file's bytes; a burn-down ticket says which ones it reopens.
- A documentation comment that a test runner executes loses its examples with the comment. They move to ordinary tests first.
- Scenario labels become test names, one behavior per case; the spec holds the naming conventions.
