# Comment policy

**Status:** proposed at Gate 1. No ticket exists yet; the build order of the two mechanisms is a `to-tickets` decision ([C16](decisions.md)).

*Shaped by `to-spec` from the [decisions](decisions.md) André took on 2026-12-12 and the [research note](research.md). Meanings are in `GLOSSARY.md` (**Prose comment**, **Tool directive**, **Workaround ADR**, **Ratchet**), the rationale in ADR 0021. **VERIFY** marks a fact to establish before the ticket that depends on it starts; it is not permission to assume.*

## Problem Statement

André maintains superman through agents, and agents take the code as the documentation. The code does not hold up as one. On 2026-12-12 `main` carried 4,746 prose comments in 255 of 278 TypeScript and JavaScript files, and one workflow file carried 63 more.

- About two thirds only describe what the next lines do, so they say nothing the code does not, and they are wrong as soon as the code changes and the comment does not.
- Some mark a workaround for a tool's behavior. The reason exists only beside the line, where no review of the tool's next version will look for it.
- Some cite a decision, a spec section or a ticket. The citation points from code to a record and goes stale silently.
- Some define a domain term or state a decision. `GLOSSARY.md` and the ADRs are where agents are told to look, and the term or decision is not there.
- In tests, 247 cases check several scenarios each and label them with comments; 40 cases hold ten or more. A failing case then names a review round or a mutation campaign instead of the behavior that broke.

Nothing stops an agent from writing the next comment, and no linter in any language superman supports forbids them. Adopting repositories have the same problem in Elixir, Rust, C#, Python and Haskell.

## Solution

Code, tests and configuration carry no prose comment. A meaning moves to the place that checks or governs it:

| What the comment held | Where it goes |
|---|---|
| What the code does | A name or a type. Otherwise it is deleted |
| A reason or an invariant | A test of one behavior, named for it |
| A domain term | `GLOSSARY.md` |
| A decision or a trade-off | A why ADR |
| A workaround for a tool | A workaround ADR scoped to the file or folder |
| A citation of a record | Deleted. The record cites the code by path |
| Disabled code or a note about later work | Deleted. Later work is a ticket |

Only tool directives from a closed list remain. Existing comments are recorded per file under a ratchet, so no file gains one from the first day, and refactor tickets then burn the counts down.

Two mechanisms enforce it:

- **An Archgate rule in this repository**, for TypeScript, JavaScript, JSON and YAML, in every stage that runs G1.
- **Gate G13 in `superman`**, for every adopting repository and every supported language. Each language's comments come from that language's own tokenizer. A Biome plugin is the TypeScript and JavaScript source and also shows the finding in the editor.

One instruction tells agents to write none, beside where the meaning goes instead.

## User Stories

Actors: **André** (the approver), **the agent** (an AI coding agent working as the agent identity), **a pilot repo maintainer** (André maintaining superman or legiox-workspace).

### The policy

1. As André, I want code to carry no prose comment, so that what an agent reads is what runs.
2. As André, I want documentation comments covered like every other comment, so that a signature is not restated in text that can drift.
3. As André, I want tests covered like source, so that a scenario is named by its test and not by a comment above an assertion.
4. As André, I want YAML covered from the start, so that workflows follow the same rule as the code they run.
5. As André, I want one definition of a comment for every language, namely what the language's own tokenizer calls one, so that the rule needs no judgement per language.
6. As the agent, I want one short instruction that names where a meaning goes, so that I do not delete a reason along with its comment.
7. As the agent, I want a finding to name the file, the line of each comment and the destinations, so that I can fix it without reading the policy.

### Tool directives

8. As André, I want only a closed list of tool directives to remain, so that a comment survives only because a pinned tool reads it.
9. As André, I want a directive matched on its position as well as its text, so that a type-reference line in the middle of a file is an ordinary comment.
10. As André, I want an inline suppression never to count as a tool directive, so that the rule cannot be used to carry a waiver.
11. As a pilot repo maintainer, I want to declare the directives my pinned tools require in protected config, so that a linter that demands a safety comment and this rule can both pass.

### Existing comments

12. As André, I want each file's count recorded and allowed only to fall, so that the rule protects from the first day while old comments remain.
13. As André, I want a new file to start at zero, so that nothing new is written with comments.
14. As André, I want no inline marker that allows one comment, so that a ticket PR cannot grant itself a waiver.
15. As André, I want only fixtures and generated files outside the rule, named in protected policy, so that the scope changes only in a spec-kind PR I review.
16. As André, I want the first record to equal a fresh measurement, so that it holds no room for new comments.
17. As the agent, I want a ticket PR to lower a record in the same PR that removes the comments, so that the record never sits above the truth.
18. As the agent, I want a record to follow a renamed file, so that moving a legacy file is not treated as creating one.
19. As André, I want a record above the measured count to fail once ticket PRs can lower it, so that slack cannot be spent on new comments.

### Where meaning goes

20. As the agent, I want a domain term that a comment defined to be in `GLOSSARY.md`, so that I find it where I am told to look.
21. As André, I want a workaround explained in a workaround ADR scoped to its file or folder, so that the reason is reviewed and found from the file being changed.
22. As the agent, I want `archgate review-context` to list the workaround ADRs for the files I change, so that I reach a reason without a pointer in the code.
23. As André, I want each workaround entry to name its tool and version, so that a pin bump finds every entry the new version may retire.
24. As André, I want a workaround ADR whose scope matches no file to fail, so that a record does not outlive its code.
25. As André, I want records to cite code by path and code never to cite a record, so that no citation in code can go stale.

### Tests

26. As André, I want each test case to check one behavior, so that a failure names what broke.
27. As André, I want a test title to state subject, condition and outcome, so that it reads as a statement about the product.
28. As André, I want no title or file name to state how the test came about, so that a review round or a mutation campaign is not the name of a behavior.
29. As the agent, I want two file tiers by suffix, in-process and process, so that I know from the name whether a test starts the real CLI or tool.

### The Archgate rule

30. As André, I want the rule to run wherever G1 runs, including on staged files at commit, so that a new comment is refused before it is pushed.
31. As André, I want the rule to fail closed when it cannot reconcile a file's source, so that an unreadable construct is not a clean result.
32. As André, I want the rule to refuse a missing or malformed record, so that deleting the record does not switch the rule off.
33. As the agent, I want removing comments to pass even before the record is lowered, so that burn-down is not blocked by a protected file.

### Gate G13

34. As a pilot repo maintainer, I want G13 to cover every language my repository holds, so that the policy does not stop at TypeScript.
35. As a pilot repo maintainer, I want a language with neither a declared comment source nor a declared `n/a` to fail, so that an undeclared scope is not an empty one.
36. As André, I want each language's comments read by that language's own tokenizer, so that superman does not maintain six lexers.
37. As André, I want a missing toolchain to be a tool error, so that an unavailable tokenizer is never a pass.
38. As André, I want every G13 run to prove its comment source still reports a known comment, so that a plugin that fails silently cannot pass the gate.
39. As a pilot repo maintainer, I want the finding in my editor as I type, so that I do not wait for a gate.
40. As André, I want a Biome pin bump to re-prove the plugin, so that a preview API change is caught at the bump.
41. As André, I want each receipt to carry G13's own outcome, so that I see it apart from lint.

### Burn-down

42. As André, I want burn-down to run through `src/`, then `test/`, then the protected paths, so that the code agents read most is clean first.
43. As André, I want `.superman/deno-bootstrap/` frozen under the ratchet, so that no work goes into files that are leaving.
44. As André, I want an area's ADRs and glossary terms merged before its comments are removed, so that no reason is lost between two PRs.
45. As André, I want a burn-down ticket to list the mutation dispositions its files reopen, so that the refresh is planned and not a surprise.
46. As the agent, I want a doctest inside a documentation comment moved to an ordinary test before the comment goes, so that removing prose does not remove a test.

### Adoption

47. As a pilot repo maintainer, I want `superman init` to render the instruction and the G13 declaration, so that a new repository starts under the policy.
48. As a pilot repo maintainer, I want a recording mode that writes my repository's first record, so that I adopt the ratchet without counting by hand.

## Implementation Decisions

### Policy, shared by both mechanisms

- **Comment.** Whatever the language's tokenizer yields as a comment token: each `//` line, each block, each documentation comment, each YAML `#` comment. A hashbang line is not a comment. Elixir doc attributes and Python docstrings are string values and are outside the policy.
- **Tool directive.** An entry in a closed list in protected policy. Each entry names a language, the directive's grammar and where in a file it is valid. A comment that matches the text but sits elsewhere is a prose comment. This repository's list has one entry: the triple-slash reference directive at the top of a file, which Archgate requires in every rule file. Where a tool's grammar allows free text after the directive, that text is part of the directive.
- **Count.** A file's count is its number of comment tokens that are not tool directives.
- **Record.** One protected policy input holds the recorded count of every file that has one, the patterns of files outside the scope, and the directive list. Both mechanisms read it. A file with no entry has the record zero.
- **Scope.** Every tracked file of a covered language, minus the patterns the record names. This repository starts with the generated lockfile as the only pattern.
- **Ratchet.** A record may fall or hold. A new or raised record is a spec-kind change that cites a decision and equals a fresh measurement, as for the mutation ratchet.
- **Workaround ADR.** An Archgate ADR in a new `workaround` domain, with a scope of one file or one folder and no rule. Its source is ADR 0021. Each entry names the tool and its pinned version, the behavior, and what the code does about it. A scope that matches no tracked file fails.
- **Test conventions.** One behavior per case; a title states subject, condition and outcome; a file is `<area>.<topic>.test.ts` in-process or `<area>.<topic>.process.test.ts` when it starts the real CLI or tool. Neither is checked mechanically.
- **Instruction.** One line in `AGENTS.md`: write code that carries no prose comment; put meaning in names and tests, a domain term in `GLOSSARY.md`, a decision or workaround in an ADR. In this repository it sits outside the block `superman init` renders, because `init` refuses a block that differs from its template. It enters the rendered block, which stays within its 25 lines, with G13.

### The Archgate rule

- A new Archgate ADR in the superman domain, sourced from ADR 0021, scoped to the TypeScript and JavaScript file family, JSON, JSONC and YAML.
- **Scanner.** It follows SUP-005: validate through the engine's syntax tree, then collect comments from the original source with literal, template and regular-expression state, using the tree's regular-expression spellings. Source that cannot be reconciled is a rule error. Archgate's own comment collector is not used; it misreads regular-expression literals and JSX. YAML comments are hash comments outside quoted and block scalars, as SUP-005 reads them.
- **Two copies of one scanner.** Archgate 0.61.0 blocks a rule file that imports another module, so the new rule carries its own copy of SUP-005's scanner, and one fixture set runs against both.
- **Findings.** A violation when a file's count exceeds its record. For a file without a record it names the line of each comment; for a recorded file it names the measured and the recorded count. A record above the measured count and an entry for a file that no longer exists are reported as information, which passes `--strict`; a warning would fail it.
- **A missing or malformed record** is a rule error.
- **Workaround ADR check.** A second rule in the same companion reads every ADR of the `workaround` domain: no rule, one file or folder as scope, source ADR 0021, and a scope that matches a tracked file.
- **Which files it sees.** In a checkout with a resolvable base, the engine ran a rule only when a changed file fell in its scope. **VERIFY** which files the rule is handed at each stage, so that a full run reads every file in scope.
- **Limits.** It needs no base revision, so it runs on staged files and on a snapshot. For the same reason it cannot tell a lowered record from a raised one: only a spec-kind PR changes the record while this rule stands alone, and a renamed file is a new file.

### Gate G13 and the Biome plugin

- **G13, prose comments.** A new gate with its own outcome in every receipt. It runs at pre-commit on staged files and in full at pre-pr, ci and nightly. The gate table of the v0 spec and the closed gate-id sets are amended in the ticket that builds it.
- **Declared per language.** Protected config declares a comment source for each language scope, or `n/a` with a reason. A language the providers detect with neither fails G13, as an undeclared mutation engine fails G6 (ADR 0020).
- **Comment sources.** One adapter per language behind the exec seam. Each returns the same shape: path, line, column and text of every comment. G13 owns the count, the directive match, the scope and the ratchet.

| Language | Source | Note |
|---|---|---|
| TypeScript, JavaScript | The Biome plugin | Needs a Biome release whose plugins can read comments; the pinned 2.6.4 cannot |
| YAML, JSON | superman's own scanner | No pinned tool tokenizes them for this purpose |
| Elixir | The compiler's parser with comments | Elixir 1.13 or later |
| Python | The standard library tokenizer | |
| C# | Roslyn syntax trivia | |
| Rust | The compiler's lexer | **VERIFY** that it is usable outside the compiler |
| Haskell | The GHC parser's comments | |

- **A missing toolchain** is a tool error, exit 2.
- **The Biome plugin does two jobs.** It is G13's source for TypeScript and JavaScript, and it shows each comment in the editor and in `biome check`. It reports at a severity that does not fail G10, because G10 would otherwise fail on every recorded file; the verdict is G13's.
- **Control.** Every G13 run feeds its source a canary with a known set of comments. A source that reports anything else for the canary is a tool error. Biome reports a plugin that throws as information and exits 0, so without the canary a broken plugin would be a pass.
- **Pin.** Biome's plugin comment API is a Developer Preview that may change in a patch release. A Biome pin bump is a spec-kind change that passes the plugin's fixtures before it lands.
- **Tightening in G4.** A ticket PR may lower a recorded count, remove the entry of a file it deletes and move an entry with a file it renames. It may not raise or add one. With G13 active, a record above the measured count fails.
- **Recording mode.** G13 can write the measured record. G4 accepts a new or raised record only in a spec-kind PR and only when it equals a fresh measurement.
- **`superman init`** renders the G13 declaration for the languages it detects and the instruction line. The plugin ships in the release tree and G13 runs Biome with it; adding it to the repository's own Biome config, for the editor, is the maintainer's step.
- **This repository under G13.** Whether the Archgate rule stays once G13 covers the same files belongs to the sequencing decision.

### Burn-down

- **Order.** `src/`, then `test/`, then the protected paths: the Archgate rules, the CI policy code and tests, and the workflows.
- **Frozen.** The Deno twin and the retained pre-cutover probes under the v0 tracker directory stay recorded and are not burned down; their comments leave with their files.
- **Per area.** First a spec-kind PR with the area's glossary terms, why ADRs and workaround ADRs. Then refactor tickets that delete, rename and restructure. Then the record falls: in the same ticket PR under G13, in a spec-kind PR while the Archgate rule stands alone.
- **Mutation.** A pull-request change that adds no line enters no G6 scope, so a deletion-only ticket measures nothing. A ticket that renames or restructures adds lines, and its file is then measured whole against the mutant budget.
- **Dispositions.** A mutation disposition is bound to its file's bytes and to its enclosing function's source. A burn-down ticket lists the dispositions it reopens, and a spec-kind follow-up refreshes them.
- **Tests.** A multi-scenario case is split into one case per scenario or a named row per scenario. A file named for its origin is renamed by behavior.

## Testing Decisions

- **A good test here** drives one of the three seams and asserts what a user or CI sees: an exit code, a finding, a receipt line, a rendered file. It never asserts a private helper, a call order or a call count.
- **Seams (C18), all existing.**
  1. The pinned Archgate process on a generated repository, for the rule and the workaround ADR check. The supplemental exported-rule callbacks keep the rule's coverage measurable; they are not parser evidence.
  2. `superman gate <stage>` on a fixture repository, read through its receipt, with the real pinned Biome behind the exec seam, for G13, its plugin and its ratchet. G4's tightening rule is tested where G4's other ratchet rules are.
  3. `superman init` on an empty repository, for what an adopting repository receives.
- **Rule fixtures, each paired valid and invalid.** A line comment, a block comment and a documentation comment. A comment inside a template substitution. `//` inside a string, a regular-expression literal and JSX text. The reference directive at the top of a file and in the middle. A hashbang. A YAML hash inside a quoted and a block scalar, and a real YAML comment. A count equal to, above and below its record. A file without a record. A file outside the scope. A missing and a malformed record. A staged run. A workaround ADR whose scope matches no file.
- **G13 fixtures.** The same comment cases through the gate. A broken plugin caught by the canary. An undeclared language. A missing toolchain. A record lowered, raised, added, moved with a rename and removed with a deletion.
- **Other languages.** Each adapter is tested in-process against a fake executable that replays output recorded from the real tool, and by a real-tool process test on the leg that holds the toolchain, as the mutation engines are (ADR 0020).
- **No red step for prose.** The ADR, the glossary terms and the instruction line are prose. Every rule, gate, config and template change goes red, green, refactor at its seam.
- **Prior art.** The pinned-Archgate policy tests and the rule-coverage callbacks for SUP-005; the gate ratchet-policy tests; the `init` completeness tests; the mutation-engine adapter tests with recorded fixtures.

## Out of Scope

- Markdown, commit messages and PR bodies.
- Elixir doc attributes and Python docstrings.
- TOML, Dockerfiles and HCL, until a ticket adds them.
- A check that a workaround still present in code keeps its entry in a workaround ADR.
- A check of path citations in why ADRs, spec decisions and tickets, beyond what G8 checks today.
- A size limit on test cases, and a mechanical check of test titles and file names.
- Moving tests into folders by tier.
- Burning down the Deno twin and the retained probes.
- The build order of the two mechanisms.

## Further Notes

- **Measurement and sources.** The counts are in [decisions.md](decisions.md), taken on `main` at `13951e6`. The per-language findings, with their sources and the tests run, are in [research.md](research.md).
- **Two additions for review.** JSON and JSONC were not asked about; all 36 tracked JSON files hold no comment today, and the rule covers them so that the first one fails. The retained probes under the v0 tracker directory are frozen like the Deno twin, by the same reasoning as C14.
- **Version tags in workflows.** Eight of the workflow's comments are a release tag after a pinned action commit. No pinned tool reads them, so they are prose comments and are recorded. Where that tag goes is decided in the spec-kind PR that burns down the workflows.
- **Conflicts in adopting repositories.** Some linters require comments: Clippy's rule for unsafe blocks, and C#'s warning for undocumented public members when the documentation file is generated. Such a repository declares the comment as a tool directive or turns the requirement off; G13 does not choose.
- **What the link does not check.** A workaround ADR is found from a changed file through its scope. Nothing detects a workaround added to code without an entry.
- **Cross-reference.** The v0 spec's gate table gains G13 in a spec-kind PR on that spec's own branch; this spec's branch may not change that directory.
