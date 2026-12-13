# Comment policy

**Status:** proposed at Gate 1. No ticket exists yet. Two questions stay open for André: the build order of the two mechanisms, a `to-tickets` decision ([C16](decisions.md)), and whether the Biome plugin is G13's TypeScript and JavaScript comment source or only complements superman's own scanner in the editor (*The Biome plugin does two jobs*).

*Shaped by `to-spec` from the [decisions](decisions.md) André took on 2026-12-12 and the [research note](research.md). Meanings are in `GLOSSARY.md` (**Prose comment**, **Tool directive**, **Comment source**, **Workaround ADR**, **Ratchet**), the rationale in ADR 0021. **VERIFY** marks a fact to establish before the ticket that depends on it starts; it is not permission to assume.*

## Problem Statement

André maintains superman through agents, and agents take the code as the documentation. The code does not hold up as one. On 2026-12-12 `main` carried 4,746 prose comments in 255 of 278 TypeScript and JavaScript files, and one workflow file carried 63 more.

- By keyword, about 65% of the 3,405 logical comments only describe what the code does, so they say nothing the code does not, and they are wrong as soon as the code changes and the comment does not.
- Some mark a workaround for a tool's behavior. The reason exists only beside the line, where no review of the tool's next version will look for it.
- Some cite a decision, a spec section or a ticket. The citation points from code to a record and goes stale silently.
- Some define a domain term or state a decision. `GLOSSARY.md` and the ADRs are where agents are told to look, and the term or decision is not there.
- In tests, 247 of 1,947 cases hold three or more logical comments and carry 1,580 of the 1,940 logical comments inside test bodies; 40 hold ten or more. The most-commented case runs 1,278 lines with 80 assertions and 41 logical comments. A scenario that a comment labels inside such a case has no test name of its own.

Nothing stops an agent from writing the next prose comment. No built-in rule of the linters that superman's supported languages use forbids every comment, in TypeScript, JavaScript, Elixir, Rust, C#, Python or Haskell. A third-party ESLint plugin does, and superman does not use ESLint.

## Solution

Code, tests and configuration carry no prose comment. The proposed routing sends each meaning to the place that checks or governs it:

| What the comment held | Where it goes |
|---|---|
| What the code does | A name or a type. Otherwise it is deleted |
| A reason or an invariant | A test of one behavior, named for it. A reason that is a decision goes to a why ADR |
| A domain term | `GLOSSARY.md` |
| A decision or a trade-off | A why ADR |
| A workaround for a tool | A workaround ADR scoped to the file or folder |
| A citation of a record | Deleted. The record cites the code by path |
| Disabled code or a reminder of later work | Deleted. Later work is a ticket |

Only tool directives remain, each listed in protected policy. Each file's existing prose comments are counted and recorded as its baseline under a ratchet, so no file gains one from the first day, and refactor tickets then burn the counts down.

Two mechanisms enforce it:

- **An Archgate rule in this repository**, for TypeScript, JavaScript, JSON and YAML, in every stage that runs G1.
- **Gate G13 in `superman`**, for every adopting repository and every supported language. Each language's comments come from that language's own tokenizer. A Biome plugin shows each comment in the editor and, as proposed, is G13's TypeScript and JavaScript source; whether it is the source or only complements superman's own scanner is open.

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
7. As the agent, I want a finding to name the file, the line of each prose comment for a file the baseline file does not list or the measured count and the baseline for a listed file, and the destinations, so that I can fix it without reading the policy.

### Tool directives

8. As André, I want only a closed list of tool directives to remain, so that a comment survives only because a pinned tool reads it.
9. As André, I want a directive matched on its position as well as its text, so that a type-reference line in the middle of a file is a prose comment.
10. As André, I want an inline suppression never to count as a tool directive, so that the rule cannot be used to carry a waiver.
11. As a pilot repo maintainer, I want to declare the directives my pinned tools require in protected config, so that a linter that demands a safety comment and this rule can both pass.

### Existing comments

12. As André, I want each file's count recorded as its baseline and allowed only to fall, so that the rule protects from the first day while old prose comments remain.
13. As André, I want a new file to start at zero, so that nothing new is written with prose comments.
14. As André, I want no inline marker that allows one prose comment, so that a ticket PR cannot grant itself a waiver.
15. As André, I want only fixtures and generated files outside the rule, named in protected policy, so that the scope changes only in a spec-kind PR I review.
16. As André, I want each file's first baseline to equal a fresh measurement, so that it holds no room for new prose comments.
17. As the agent, I want a ticket PR to lower a file's baseline in the same PR that removes its prose comments where G13 runs, so that the baseline never sits above the truth.
18. As the agent, I want a file's baseline to follow the file when it is renamed where G13 runs, so that moving a legacy file is not treated as creating one.
19. As André, I want G13 to fail a baseline above the measured count, so that slack cannot be spent on new prose comments.

### Where meaning goes

20. As the agent, I want a domain term that a comment defined to be in `GLOSSARY.md`, so that I find it where I am told to look.
21. As André, I want a decision or a trade-off that a comment stated to be in a why ADR, so that it is reviewed as a decision and found where agents are told to look.
22. As André, I want a workaround explained in a workaround ADR scoped to its file or folder, so that the reason is reviewed and found from the file being changed.
23. As the agent, I want `archgate review-context` to list the workaround ADRs for the files I change, so that I reach a reason without a pointer in the code.
24. As André, I want each workaround entry to name its tool and version, so that a pin bump finds every entry the new version may retire.
25. As André, I want a workaround ADR whose scope matches no file to fail, so that a record does not outlive its code.
26. As André, I want records to cite code by path and code never to cite a record, so that no citation in code can go stale.

### Tests

27. As André, I want each test case to check one behavior, so that a failure names what broke.
28. As André, I want a test title to state subject, condition and outcome, so that it reads as a statement about the product.
29. As André, I want no title or file name to state how the test came about, so that a review round or a mutation campaign is not the name of a behavior.
30. As the agent, I want two file tiers by suffix, in-process and process, so that I know from the name whether a test starts the real CLI or tool.

### The Archgate rule

31. As André, I want the rule to run wherever G1 runs, including on staged files at commit, so that a new prose comment is refused before it is pushed.
32. As André, I want the rule to fail closed when it cannot reconcile a file's source, so that an unreadable construct is not a clean result.
33. As André, I want the rule to refuse a missing or malformed baseline file, so that deleting the baseline file does not switch the rule off.
34. As the agent, I want removing prose comments to pass even before the file's baseline is lowered, so that burn-down is not blocked by a protected file.

### Gate G13

35. As a pilot repo maintainer, I want G13 to cover every language my repository holds, so that the policy does not stop at TypeScript.
36. As a pilot repo maintainer, I want a language with neither a declared comment source nor a declared `n/a` to fail, so that an undeclared scope is not an empty one.
37. As André, I want each language's comments read by that language's own tokenizer, so that superman does not maintain six lexers.
38. As André, I want a missing toolchain to fail G13 as a missing tool, so that an unavailable tokenizer is never a pass.
39. As André, I want every G13 run to prove that its comment source still reports a known set of comments, so that a source or an output format that a pin bump changed cannot pass the gate.
40. As a pilot repo maintainer, I want each comment marked in my editor as I type, so that I do not wait for a gate.
41. As André, I want a Biome pin bump to re-prove the plugin, so that a preview API change is caught at the bump.
42. As André, I want each receipt to carry G13's own outcome, so that I see it apart from lint.

### Burn-down

43. As André, I want burn-down to run through `src/`, then `test/`, then the protected paths, so that the code agents read most is clean first.
44. As André, I want `.superman/deno-bootstrap/` to stay recorded and not be burned down, so that no work goes into files that are leaving.
45. As André, I want an area's ADRs and glossary terms merged before its prose comments are removed, so that no reason is lost between two PRs.
46. As André, I want a burn-down ticket to list the mutation dispositions its files reopen, so that the refresh is planned and not a surprise.
47. As the agent, I want a doctest inside a documentation comment moved to an ordinary test before the comment goes, so that removing prose does not remove a test.

### Adoption

48. As a pilot repo maintainer, I want `superman init` to render the instruction and the G13 declaration, so that a new repository starts under the policy.
49. As a pilot repo maintainer, I want a recording mode that writes my repository's first baseline file, so that I adopt the ratchet without counting by hand.

## Implementation Decisions

### Policy, shared by both mechanisms

- **Comment.** Whatever the language's tokenizer yields as a comment token: each `//` line, each block, each documentation comment, each YAML `#` comment. A hashbang line is not a comment. Elixir doc attributes and Python docstrings are string values and are outside the policy.
- **Tool directive.** An entry in a closed list in protected policy. Each entry names a language, the directive's grammar and where in a file it is valid. A comment that matches the text but sits elsewhere is a prose comment. This repository's list has one entry: the triple-slash reference directive at the top of a file, which Archgate requires in every rule file. Where a tool's grammar allows free text after the directive, that text is part of the directive.
- **Count.** A file's count is its number of comment tokens that are not tool directives.
- **Baseline.** One protected policy input, the baseline file, lists files with their recorded counts, the patterns of files outside the scope, and the directive list. Both mechanisms read it. A file's recorded count is its baseline; a file the baseline file does not list has a baseline of zero.
- **Scope.** Every tracked file of a covered language, minus the patterns the baseline file names. This repository starts with its two generated lockfiles, `pnpm-lock.yaml` and `superman.lock.json`, as the only patterns.
- **Ratchet.** A file's baseline may fall or hold. A new or raised baseline is a spec-kind change that cites a decision, as a mutation-ratchet refresh does. G4 decides who may change a baseline and in which direction; the comparison with a fresh measurement is the measuring gate's (*Ratchet duties*).
- **Workaround ADR.** An Archgate ADR in a new `workaround` domain, with a scope of one file or one folder and no rule of its own. Its source is ADR 0021. Each entry names the tool and its pinned version, the behavior, and what the code does about it. A scope that matches no tracked file fails.
- **Test conventions.** One behavior per case; a title states subject, condition and outcome; a file is `<area>.<topic>.test.ts` in-process or `<area>.<topic>.process.test.ts` when it starts the real CLI or tool. Neither is checked mechanically.
- **Instruction.** One line in `AGENTS.md` tells agents to write code, tests and configuration without prose comments and names where the main kinds of meaning go instead. Its wording and position are the agent's proposal (*Choices for review*). In this repository it sits outside the block `superman init` renders, because `init` refuses a block that differs from its template. It enters the rendered block, which stays within its 25 lines, with G13.

### The Archgate rule

- A new Archgate ADR in the superman domain, sourced from ADR 0021, scoped to the TypeScript and JavaScript file family, JSON, JSONC and YAML, the baseline file and the workaround ADRs.
- **Scanner.** It follows SUP-005: validate through the engine's syntax tree, then collect comments from the original source with literal, template and regular-expression state, using the tree's regular-expression spellings. Source that cannot be reconciled is a rule error. Archgate's own comment collector is not used; it misreads regular-expression literals and JSX. YAML comments are hash comments outside quoted and block scalars, as SUP-005 reads them.
- **Two copies of one scanner.** Archgate 0.61.0 blocks a rule file that imports a relative module, so the new rule carries its own copy of SUP-005's scanner, and one fixture set runs against both.
- **Findings.** A violation when a file's count exceeds its baseline. A finding names the file; for a file the baseline file does not list, the line of each prose comment; for a listed file, the measured count and the baseline. Every finding's message names the destinations. A baseline above the measured count and a baseline for a file that no longer exists are reported as information, which passes `--strict`; a warning would fail it.
- **A missing or malformed baseline file** is a rule error.
- **Workaround ADR check.** A second rule in the same companion reads every ADR of the `workaround` domain: no rule, one file or folder as scope, source ADR 0021, and a scope that matches a tracked file.
- **Which files it sees.** A rule that runs is handed every file in its scope. With `--staged` or a resolvable base, the engine runs a rule only when a changed file falls in its scope; when nothing is staged, or HEAD equals the base, every rule runs. G1 in the full stages passes no `--base`, so the Archgate config's base branch decides whether a run narrows. The rule's scope therefore includes the baseline file and the workaround ADRs, so that a change to either runs it. On the pinned Archgate 0.61.0, deleting the last file in a rule's scope runs that rule, and deleting a file that sits under a workaround ADR's scope but outside the checking rule's own scope does not run it. A workaround ADR scoped to a file kind the rule does not cover is therefore rechecked only when a later change runs the rule.
- **Limits.** The rule reads no base revision, by choice: the engine offers a file's base content only where a base resolves, which excludes staged files and a local snapshot, and G4 already keeps a ticket PR from changing the protected baseline file. The rule therefore cannot tell a lowered baseline from a raised one. While the Archgate rule runs without G13, only a spec-kind PR changes the baseline file, and a renamed file is a new file. There is then no recording mode: the spec-kind PR that adds the rule carries the first baselines, measured by the rule's own scanner, and only review and the rule's informational findings hold them to the measurement.

### Gate G13 and the Biome plugin

- **G13, prose comments.** A new gate with its own outcome in every receipt. It runs at pre-commit on staged files and in full at pre-pr, ci and nightly. The v0 spec's gate table and the glossary's Gate entry change in spec-kind PRs, the gate table on that spec's own branch; the closed gate-id sets in code change in the ticket that builds G13. ADR 0004's list of permitted tightening and the v0 spec's ratchet rules (§5.3) gain prose-comment baselines in the same spec-kind PRs as the gate table.
- **Declared per language.** Protected config declares a comment source for each language scope, or `n/a` with a reason. A language the repository holds with neither fails G13, as ADR 0020 decides for G6's mutation engines. Nothing detects a repository's languages at `13951e6`: the affected providers registered are `glob` and `projects`, and `superman init` takes the repository kind from its caller. Language detection is a prerequisite that the ticket breakdown must carry.
- **Comment sources.** One adapter per language behind the exec seam. Each returns the same shape: path, line, column and text of every comment. G13 owns the count, the directive match, the scope and the ratchet.

| Language | Source | Note |
|---|---|---|
| TypeScript, JavaScript | The Biome plugin (proposed) | Needs Biome 2.6.9 or later; the pinned 2.6.4 cannot read comments from a plugin |
| YAML, JSON | superman's own scanner | No pinned tool tokenizes them for this purpose |
| Elixir | The compiler's parser with comments | Elixir 1.13 or later |
| Python | The standard library tokenizer | |
| C# | Roslyn syntax trivia | |
| Rust | The compiler's lexer | **VERIFY** that it is usable outside the compiler |
| Haskell | The GHC parser's comments | |

- **A missing toolchain** fails G13 as a missing tool, as G1, G10 and G11 record one, and is never a pass.
- **The Biome plugin does two jobs.** As proposed, it is G13's source for TypeScript and JavaScript, and it shows each comment in the editor and in `biome check`. The alternative is that superman's own scanner is the source and the plugin only complements it in the editor; André decides which (Status). The rest of this spec follows the proposal; under the alternative G13 does not run Biome, and the plugin's fixtures and canary leave G13's seam. The plugin reports at a severity that does not fail G10, because G10 would otherwise fail on every file with a baseline above zero; the verdict is G13's. A plugin takes no options, cannot read a file and cannot import JSON. It can import a relative JavaScript or TypeScript module; that is observed, undocumented behavior under the Developer Preview (`research.md` section 11.4). So it cannot read a JSON baseline file. As proposed, it reports every comment, and G13 owns the directive match and the ratchet; in the editor it then also marks a tool directive and a prose comment that a baseline still allows. Whether the plugin instead takes the directive list from a module belongs to the open question about its role. On this repository its count matched the measurement exactly: 4,758 comment tokens, the 4,746 prose comments plus the 12 directives (`research.md` section 11.3). Editor display was tested through Biome's language-server proxy and not in an editor: **VERIFY** it in an editor.
- **Files a run passes over.** On 2.6.11 a run can still pass over a file or a diagnostic and exit 0 (`research.md` section 11.2): a Biome suppression comment for the plugin's category or for all of lint hides the plugin's diagnostics over the range it covers, up to the whole file, its own included; a file above Biome's size limit is skipped; `--skip-parse-errors` skips a file with a syntax error; a query that omits the declaration-file root never runs on `.d.ts`, `.d.mts` or `.d.cts` files; `--skip=plugin`, an `--only` that names something else, a linter disabled by an override, an `includes` that does not match and the VCS ignore file stop the plugin without a trace; and a diagnostic at severity `hint` is never printed. G13 therefore needs a positive result from its source for every file in scope, and fails when one is missing. The research infers that the suppression path needs a check outside the plugin. **VERIFY** that no suppression form hides a comment's diagnostic while leaving its file's result.
- **Control.** Every G13 run feeds its source a canary with a known set of comments, which proves that the source and its output format still report that set after a pin bump. A source that reports anything else for the canary fails G13. On the pinned Biome 2.6.4 a plugin rule that throws is reported as information and the run exits 0; from 2.6.5 it fails the run (`research.md` section 11.2).
- **Pin.** On this repository 2.6.10 passes `biome ci` with only the schema line migrated, and 2.6.11 also needs three `src/` files reformatted (`research.md` section 11.1). Biome's JavaScript plugin API is a Developer Preview that may change in a patch release, and the JSON reporter G13 would read is documented as experimental and may change in a patch release too. A Biome pin bump is a spec-kind change that passes the plugin's fixtures before it lands.
- **Ratchet duties.** G4 decides who may change a baseline and in which direction: a ticket PR may lower a file's baseline, remove the baseline of a file it deletes and move a baseline with a file it renames, and may not add or raise one. What counts as a rename is defined in the ticket that builds G4's part; the proposal is Git's rename detection at its default similarity, so that a baseline cannot be carried to an unrelated new file. The comparison with a fresh measurement is G13's, as G6's is for the mutation ratchet: G13 fails a baseline that differs from the measured count.
- **Recording mode.** G13 can write each file's measured count as its baseline, for a spec-kind PR to propose. G4 admits a new or raised baseline only in a spec-kind PR, and G13 fails it if it differs from the measured count.
- **`superman init`** renders the G13 declaration for the repository's languages and the instruction line. The plugin ships in the release tree and G13 runs Biome with it; adding it to the repository's own Biome config, for the editor, is the maintainer's step.
- **This repository under G13.** If both run on the same files, whether the Archgate rule stays is part of the sequencing decision. If G13 is built first or alone, it covers this repository's TypeScript, JavaScript, JSON and YAML as it does an adopting repository's, and the workaround ADR check remains an Archgate rule in either order.

### Burn-down

- **Order.** `src/`, then `test/`, then the protected paths: the Archgate rules, the CI policy code and tests, and the workflows.
- **Not burned down.** The Deno twin and the retained pre-cutover probes under `.scratch/superman-v0/` stay recorded and are not burned down; their prose comments leave with their files.
- **Per area.** First a spec-kind PR with the area's glossary terms, why ADRs and workaround ADRs. Then refactor tickets that delete, rename and restructure. Then the baselines fall: in the same ticket PR where G13 runs, in a spec-kind PR while the Archgate rule runs without G13. A ticket that renames or deletes a file a workaround ADR names as its scope follows a spec-kind PR that re-scopes that ADR to its folder or retires it, because the ticket PR may not change `.archgate/adrs/`.
- **Mutation.** A pull-request change that adds no line enters no G6 scope, so a deletion-only ticket measures nothing. A ticket that renames or restructures adds lines, and its file is then measured whole against the mutant budget.
- **Dispositions.** Each mutation disposition binds its file's bytes; 84 of the 88 also bind the enclosing function's source and 4 a statement. 12 also bind other files' bytes, so removing a prose comment from one of those files reopens dispositions that other files own. A burn-down ticket lists every disposition it reopens, those included, and a spec-kind follow-up refreshes them.
- **Tests.** A multi-scenario case is split into one case per scenario or a named row per scenario. A file named for its origin is renamed by behavior.

## Testing Decisions

- **A good test here** drives one of the three seams and asserts what a user or CI sees: an exit code, a finding, a receipt line, a rendered file. It never asserts a private helper, a call order or a call count.
- **Seams (C18).** All three seams exist. For seam 2, `superman gate pre-commit` already runs on a fixture repository with the real pinned Biome behind the exec seam. New are the real Biome behind a full stage, and the plugin.
  1. The pinned Archgate process on a generated repository, for the rule and the workaround ADR check. The supplemental exported-rule callbacks keep the rule's coverage measurable; they are not parser evidence.
  2. `superman gate <stage>` on a fixture repository, read through its receipt, with the real pinned Biome behind the exec seam, for G13, its plugin and its ratchet. G4's part of the ratchet is tested where G4's other ratchet rules are.
  3. `superman init` on an empty repository, for what an adopting repository receives.
- **Rule fixtures, each paired valid and invalid.** A line comment, a block comment and a documentation comment. A comment inside a template substitution. `//` inside a string, a regular-expression literal and JSX text. The reference directive at the top of a file and in the middle. A hashbang. A YAML hash inside a quoted and a block scalar, and a real YAML comment. A count equal to, above and below its baseline. A file the baseline file does not list. A file outside the scope. A missing and a malformed baseline file. A staged run. A workaround ADR whose scope matches no file.
- **G13 fixtures.** The same comment cases through the gate. A broken plugin caught by the canary. A file in scope that its source gives no result for. An undeclared language. A missing toolchain. A baseline lowered, raised, added, moved with a rename and removed with a deletion.
- **Other languages.** Each adapter is tested in-process against a fake executable that replays output recorded from the real tool, and by a real-tool process test on the leg that holds the toolchain, as ADR 0020 specifies for the mutation engines.
- **No red step for prose.** The ADR, the glossary terms and the instruction line are prose. Every rule, gate, config and template change goes red, green, refactor at its seam.
- **Prior art.** The pinned-Archgate policy tests and the rule-coverage callbacks for SUP-005; the pre-commit gate test that runs the real pinned Biome on a fixture repository; the gate ratchet-policy tests; the `init` completeness tests.

## Out of Scope

- Markdown, commit messages and PR bodies.
- Elixir doc attributes and Python docstrings.
- TOML, Dockerfiles and HCL, until a ticket adds them.
- A check that a workaround still present in code keeps its entry in a workaround ADR.
- A check of the paths that why ADRs, decisions and tickets cite, beyond the workaround ADR check.
- A size limit on test cases, and a mechanical check of test titles and file names.
- Moving tests into folders by tier.
- Burning down the Deno twin and the retained probes.
- The build order of the two mechanisms, and whether the Biome plugin is G13's TypeScript and JavaScript source: both are André's (Status).

## Further Notes

- **Measurement and sources.** The counts are in [decisions.md](decisions.md), taken on `main` at `13951e6`. The per-language findings, with their sources and the tests run, are in [research.md](research.md).
- **Choices for review.** These choices are the agent's, not André's:
  1. JSON and JSONC are covered although they were not asked about: the 36 tracked JSON files hold no comment today, and coverage makes the first one fail.
  2. The retained pre-cutover probes under `.scratch/superman-v0/` stay recorded and are not burned down, like the Deno twin, because they are leaving too (C14's reasoning).
  3. The wording and position of the `AGENTS.md` line are the agent's answer to André's "What do you think?" (C11): the line names the destinations so that a reason is not deleted with its comment, and it sits outside the rendered block because `init` refuses a block that differs from its template.
  4. Free text after a directive counts as part of the directive, because several pinned tools' directives require or allow a reason; the cost is that prose survives inside a directive where a pinned tool's grammar asks for it, such as a safety comment that a linter requires.
  5. The routing table in *Solution* is the agent's, so that every kind of meaning has one destination: André named ADRs (reason 5 of the request), `GLOSSARY.md` (reason 8) and naming and test patterns (reason 7); the mapping of each kind of meaning, a test as the home of a reason, and the ticket are the agent's.
  6. The path-citation check is out of scope although C6 was chosen partly because a path can be checked: this spec builds no check of the paths that why ADRs, decisions or tickets cite beyond the workaround ADR check. Checking citations in records is not a comment check and needs its own decision.
  7. Adopting repositories may add directives in protected config (story 11), so that a linter that demands a comment and G13 can both pass, and get a recording mode (story 49), so that they adopt the ratchet without counting by hand.
  8. Workaround ADRs amend ADR 0002, because André chose Archgate ADRs for them (C12) while ADR 0002 keeps a decision without a mechanical check in `docs/adr/` only (ADR 0021, Consequences).
  9. Where G13 runs, a ticket PR may remove the baseline of a file it deletes and move a baseline with a file it renames (*Ratchet duties*), although v0 spec §5.3 sends removing a mutation profile or changing its scope to Gate 1. A baseline that cannot follow its file would force a spec-kind PR for every rename or deletion.
  10. A ticket that renames or deletes a file a workaround ADR names as its scope follows a spec-kind PR that re-scopes or retires that ADR (*Per area*), because a scope that matches no tracked file fails and the ticket PR may not change `.archgate/adrs/`. Each such ticket adds a PR to André's review load.
- **Version tags in workflows.** Eight of the workflow's comments are a release tag after a pinned action commit. No pinned tool reads them, so they are prose comments and count toward the workflow's baseline. Where that tag goes is decided in the spec-kind PR that burns down the workflows.
- **Conflicts in adopting repositories.** Some linters require comments: Clippy's rule for unsafe blocks, and C#'s warning for undocumented public members when the documentation file is generated. Such a repository declares the comment as a tool directive or turns the requirement off; G13 does not choose.
- **Cross-reference.** The v0 spec's gate table gains G13 in a spec-kind PR on that spec's own branch; this spec's branch may not change that directory.
