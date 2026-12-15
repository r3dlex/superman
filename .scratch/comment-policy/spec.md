# Comment policy

**Status:** active implementation; PR #75 passed Gate 1 on 2026-12-13. Tickets 01 to 23 are in [issues/](issues/), and each ticket's `Status:` line says whether it is built. On 2026-12-13 André decided the build order, the Archgate rule first and then G13 ([C22](decisions.md)), and the Biome plugin's role, an editor complement that is no part of G13 (C21). On 2026-12-14 he decided that the Archgate count rule retires when G13 is armed in this repository (C26), that recording mode is its own command, `superman comments record` (C25, C28), and that G13's refusal of suppression forms in the directive list stays (C29). The same day he cut the burn-down's first round, `src/`, into a tracer slice and five more tickets behind two harvest PRs (C30), tickets 15 to 20, and decided that G13 is armed here in parallel with it (C31). Later that day he decided that C# is declared `n/a` here (C32), that ticket 21 and its spec-kind PR make `merge-ready` require G13 after arming (C33), that one spec-kind PR refreshes every stale disposition after tickets 17, 18 and 20 have merged (C34), and that a burn-down ticket may add a test of behavior the code already has, shown red once (C35). One question, put to André on 2026-12-14, is open: whether ticket 21 stays a ticket, since its criteria hold on its base once its spec-kind PR has merged (*This repository under G13*). The choices that are the agent's are listed under *Choices for review* in the Further Notes.

*Shaped by `to-spec` from the [decisions](decisions.md) André took on 2026-12-12 and the [research note](research.md), and broken into tickets by `to-tickets` on 2026-12-13, with ticket 14 and tickets 15 to 23 on 2026-12-14. Meanings are in `GLOSSARY.md` (**Prose comment**, **Tool directive**, **Comment source**, **Workaround ADR**, **Ratchet**, **Burn-down ticket**, **Harvest PR**, **Harvest record**), the rationale in ADR 0021. **VERIFY** marks a fact to establish before the ticket that depends on it starts; it is not permission to assume.*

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

- **An Archgate rule in this repository**, for TypeScript, JavaScript, JSON and YAML, in every stage that runs G1. It is built first, in one spec-kind PR (C22).
- **Gate G13 in `superman`**, for every adopting repository and every supported language, built after the rule by this spec's tickets. superman's own scanner reads TypeScript, JavaScript, YAML and JSON (C21); every other language's comments come from that language's own tokenizer.

A Biome plugin marks each comment in the editor and in `biome check`. It complements G13 and is no part of its verdict (C21).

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
37. As André, I want Elixir, Python, C# and Haskell comments read by each language's own tokenizer and Rust comments read by a recorded script implementing rustc's token rules, so that superman maintains no lexer for a language it does not already read beyond the verified Rust exception.
38. As André, I want a missing toolchain to fail G13 as a missing tool, so that an unavailable tokenizer is never a pass.
39. As André, I want every G13 run to prove that each external comment source still reports a known set of comments, so that a source or an output format that a pin bump changed cannot pass the gate.
40. As a pilot repo maintainer, I want a Biome plugin to mark each comment in my editor as I type, so that I do not wait for a gate.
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
- **Tool directive.** An entry in a closed list in protected policy. Each entry names a language, the directive's grammar and where in a file it is valid. A comment that matches the text but sits elsewhere is a prose comment. This repository's list has one entry: the triple-slash reference directive at the top of a file, which Archgate requires in every rule file. Where a tool's grammar allows free text after the directive, that text is part of the directive. G13 refuses a directive-list entry in a known suppression form and counts such a comment as a prose comment, which holds story 10 (ticket 02; C29).
- **Count.** A file's count is its number of comment tokens that are not tool directives.
- **Baseline.** One protected policy input, the baseline file, lists files with their recorded counts, the patterns of files outside the scope, and the directive list. Both mechanisms read it. A file's recorded count is its baseline; a file the baseline file does not list has a baseline of zero.
- **Scope.** Every tracked file of a covered language, minus the patterns the baseline file names. This repository starts with its two generated lockfiles, `pnpm-lock.yaml` and `superman.lock.json`, as the only patterns.
- **Ratchet.** A file's baseline may fall or hold. A new or raised baseline is a spec-kind change that cites a decision, as a mutation-ratchet refresh does. G4 decides who may change a baseline and in which direction; the comparison with a fresh measurement is the measuring gate's (*Ratchet duties*).
- **Workaround ADR.** An Archgate ADR in a new `workaround` domain, with a scope of one file or one folder and no rule of its own. Its source is ADR 0021. Each entry names the tool and its pinned version, the behavior, and what the code does about it. A scope that matches no tracked file fails.
- **Test conventions.** One behavior per case; a title states subject, condition and outcome; a file is `<area>.<topic>.test.ts` in-process or `<area>.<topic>.process.test.ts` when it starts the real CLI or tool. Neither is checked mechanically.
- **Instruction.** One line in `AGENTS.md` tells agents to write code, tests and configuration without prose comments and names where the main kinds of meaning go instead. Its wording and position are the agent's proposal (*Choices for review*). In this repository ticket 08 (PR #106) moved it into the block `superman init` renders, which stays within its 25 lines.

### The Archgate rule

- A new Archgate ADR in the superman domain, sourced from ADR 0021, scoped to the TypeScript and JavaScript file family, JSON, JSONC and YAML, the baseline file and the workaround ADRs.
- **Scanner.** It follows SUP-005: validate through the engine's syntax tree, then collect comments from the original source with literal, template and regular-expression state, using the tree's regular-expression spellings. Source that cannot be reconciled is a rule error. Archgate's own comment collector is not used; it misreads regular-expression literals and JSX. YAML comments are hash comments outside quoted and block scalars, as SUP-005 reads them.
- **Two copies of one scanner.** On Archgate 0.61.0, the pin until PR #91, a rule file that imports a relative module was blocked, so the new rule carries its own copy of SUP-005's scanner, and one fixture set runs against both.
- **Findings.** A violation when a file's count exceeds its baseline. A finding names the file; for a file the baseline file does not list, the line of each prose comment; for a listed file, the measured count and the baseline. Every finding's message names the destinations. A baseline above the measured count and a baseline for a file that no longer exists are reported as information, which passes `--strict`; a warning would fail it.
- **A missing or malformed baseline file** is a rule error.
- **Workaround ADR check.** A second rule in the same companion reads every ADR of the `workaround` domain: no rule, one file or folder as scope, source ADR 0021, and a scope that matches a tracked file.
- **Which files it sees.** A rule that runs is handed every file in its scope. With `--staged` or a resolvable base, the engine runs a rule only when a changed file falls in its scope; when nothing is staged, or HEAD equals the base, every rule runs. G1 in the full stages passes no `--base`, so the Archgate config's base branch decides whether a run narrows. The rule's scope therefore includes the baseline file and the workaround ADRs, so that a change to either runs it. On Archgate 0.61.0, the pin until PR #91, deleting the last file in a rule's scope runs that rule, and deleting a file that sits under a workaround ADR's scope but outside the checking rule's own scope does not run it. A workaround ADR scoped to a file kind the rule does not cover is therefore rechecked only by a run that runs every rule, as pre-pr's does on a snapshot with no base to narrow against, or by a later change in the rule's scope.
- **Limits.** The rule reads no base revision, by choice: the engine offers a file's base content only where a base resolves, which excludes staged files and a local snapshot. The rule therefore cannot tell a lowered baseline from a raised one. G4 as built by ticket 04 judges a ticket PR's change to the baseline file by its ratchet rules whether or not G13 is declared, so it admits a lowered, removed or moved baseline (`src/gates/pathPolicy.ts`, `src/gates/commentBaselines.ts`). While the Archgate rule runs without G13's ratchet, only a spec-kind PR changes the baseline file, a rule that ADR 0004's 2026-12-13 amendment and v0 spec §5.3 ("where G13 runs") set and review holds, not a gate (found on 2026-12-14 by a code review of `spec/comment-policy-burn-down` in the session that wrote it; that review is not in the repository); and a renamed file is a new file. Three things follow for that time. A ticket may add prose comments to a file up to a baseline that no spec-kind PR has lowered yet, because story 19's guard is G13's. A ticket that renames a file removes every prose comment from it in the same PR, or follows a spec-kind PR that lists the new path, since a baseline for a path that does not exist yet is only reported as information. And there is no recording mode: the spec-kind PR that adds the rule carries the first baselines, measured by the rule's own scanner, and only review and the rule's informational findings hold them to the measurement.

### Gate G13 and the Biome plugin

- **G13, prose comments.** A new gate with its own outcome in every receipt. It runs at pre-commit on staged files and in full at pre-pr, ci and nightly, in a repository whose protected config declares it. The v0 spec's gate table and the glossary's Gate entry change in a spec-kind PR on that spec's own branch, `spec/superman-v0-comment-gate`; the closed gate-id sets in code change in the ticket that builds G13. ADR 0004's list of permitted tightening and the v0 spec's ratchet rules (§5.3) gain prose-comment baselines in that same spec-kind PR.
- **Declared per language.** Protected config declares a comment source for each language scope, or `n/a` with a reason. A language the repository holds with neither fails G13, as ADR 0020 decides for G6's mutation engines. A repository holds a language when it tracks a file with one of that language's extensions that the baseline file's patterns do not place outside the scope. That test is the agent's proposal (*Choices for review*) and needs no provider: at `64cb647` the registered affected providers are `glob`, `ts`, `projects`, `moon`, `nx`, `turbo` (PR #80) and `elixir` (ticket 16, PR #82), while the Rust (ticket 17), C# (ticket 18), Python (ticket 19) and Haskell (ticket 20) providers remain unbuilt, and `superman init` takes the repository kind from its caller.
- **Comment sources.** One adapter per language, an external tool behind the exec seam. Each returns the same shape: path, line, column and text of every comment. G13 owns the count, the directive match, the scope and the ratchet.

| Language | Source | Note |
|---|---|---|
| TypeScript, JavaScript | superman's own scanner (C21) | Built in ticket 02 |
| YAML, JSON | superman's own scanner | No pinned tool tokenizes them for this purpose |
| Elixir | The compiler's parser with comments | Elixir 1.13 or later |
| Python | The standard library tokenizer | |
| C# | Roslyn syntax trivia | |
| Rust | A recorded script implementing rustc's token rules, guarded on `rustc` on PATH | Verified in ticket 12 on rustc 1.100.1: `rustc_lexer` is not usable outside the compiler, `-Zunpretty` has no token mode and reflows source; the script is cross-checked against rustc's comment stream and records rustc 1.100.1 |
| Haskell | The GHC parser's comments | |

- **superman's own scanner for TypeScript and JavaScript.** It reads comment tokens with string, template, regular-expression and JSX state, and source it cannot reconcile fails G13, as it is a rule error for the Archgate rule. The Archgate rule's scanner cannot serve G13, because it validates through the Archgate engine's syntax tree. Since `8fe3157` the import-graph provider holds a lexer without dependencies that skips comments, strings, templates and regular-expression literals and reports source it cannot lex; whether G13's scanner extends it is ticket 02's decision. The rule fixtures of *Testing Decisions* run against G13's scanner too.
- **A missing toolchain** fails G13 as a missing tool, as G1, G10 and G11 record one, and is never a pass.
- **Control.** Every G13 run feeds each external comment source a canary with a known set of comments, which proves that the source and its output format still report that set after a pin bump. A source that reports anything else for the canary fails G13. G13 also needs a result from an external source for every file it handed over, and fails when one is missing. superman's own scanners need neither: no pin moves them, and their fixtures run in the product's own tests.
- **The Biome plugin.** It marks each comment in the editor and in `biome check`. G13 neither runs Biome nor reads the plugin's output (C21). The plugin needs Biome 2.6.9 or later: 2.6.4, the pin until PR #91, cannot read comments from a plugin, and a plugin rule that throws there is reported as information while the run exits 0 (`research.md` section 11.2). It reports at a severity that does not fail G10, because G10 would otherwise fail on every file with a baseline above zero. A plugin takes no options, cannot read a file and cannot import JSON, so it knows neither the baselines nor the directive list: it marks every comment, a tool directive and a prose comment that a baseline still allows included. It can import a relative JavaScript or TypeScript module; that is observed, undocumented behavior under the Developer Preview (`research.md` section 11.4), and the plugin does not depend on it. On this repository its count matched the measurement exactly: 4,758 comment tokens, the 4,746 prose comments plus the 12 directives (`research.md` section 11.3). Editor display was tested through Biome's language-server proxy and not in an editor: **VERIFY** it in an editor.
- **What the plugin does not show.** A Biome suppression comment for the plugin's category or for all of lint hides the plugin's diagnostics over the range it covers, up to the whole file. A file above Biome's size limit, `--skip-parse-errors`, a query that omits the declaration-file root, `--skip=plugin`, an `--only` that names something else, a linter disabled by an override, an `includes` that does not match and the VCS ignore file each stop the plugin without a trace (`research.md` section 11.2). None of this reaches G13's verdict. A suppression comment is itself a comment that is no tool directive, so G13 counts it as a prose comment.
- **Pin.** Only the plugin needs a newer Biome. On this repository 2.6.10 passes `biome ci` with only the schema line migrated, and 2.6.11 also needs three `src/` files reformatted (`research.md` section 11.1). Biome's JavaScript plugin API is a Developer Preview that may change in a patch release. A Biome pin bump is a spec-kind change. The first precedes ticket 07, which builds the plugin: it arrived with PR #91 from `spec/tool-pins-2026-12`, which pinned Biome 2.6.11; `spec/comment-policy-biome-pin` (PR #85) was then closed unmerged as obsolete. Every later bump passes the plugin's fixtures before it lands.
- **Ratchet duties.** G4 decides who may change a baseline and in which direction: a ticket PR may lower a file's baseline, remove a baseline entry (when tightening an existing tracked file to zero, deleting the file, or renaming a file while clearing its prose comments) and move a baseline with a file it renames, and may not add or raise one or change the scope patterns, the directive list or the decision field. A spec-kind PR that adds or raises a baseline cites a decision. What counts as a rename is defined in the ticket that builds G4's part; the proposal is Git's rename detection at its default similarity, so that a baseline cannot be carried to an unrelated new file. The comparison with a fresh measurement is G13's, as G6's is for the mutation ratchet: G13 fails a baseline that differs from the measured count (including any surviving unlisted file whose count is above zero), and a baseline for a file that is no longer tracked.
- **Recording mode.** `superman comments record` writes each file's count, measured as G13 measures it, as its baseline, for a spec-kind PR to propose. It writes the baseline file and nothing else, so that a gate command only judges (C25, C28). G4 admits a new or raised baseline only in a spec-kind PR, and G13 fails it if it differs from the measured count. Ticket 05 built recording mode as the flag `--record-comments` on `superman gate`; ticket 14 moves it to the command and removes the flag.
- **`superman init`** renders the instruction line, the G13 declaration with superman's own scanners for TypeScript, JavaScript, YAML and JSON, and a baseline file that lists no file and populates the directive list with Archgate's top-of-file triple-slash reference directive (`/// <reference ... />`) so the rendered `.archgate/adrs/GEN-001-adr-source.rules.ts` passes G13. `src/templates/ci.ts` renders `.github/workflows/superman.yml` without YAML `#` prose comments so every rendered file passes G13 at zero. A maintainer declares every other language the repository holds. The plugin ships in the release tree; adding it to the repository's Biome config is the maintainer's step.
- **This repository under G13.** The Archgate rule is built first (C22). G13 reaches this repository when a spec-kind PR, `spec/comment-policy-g13-arm`, declares it, after the tickets that build its ratchet; that PR is prepared alongside the burn-down's round 1 (C31).
  - **Arming.** The same PR removes the Archgate count rule (C26), so that one scanner is maintained and G13 holds every baseline. G13's first run on that PR compares every file with the baseline file the rule kept, and a difference, whether burn-down that the rule reported as information or a file the two scanners count differently, is corrected in that PR (*Choices for review*), so that the PR records the counts as they then are (C31). The workaround ADR check stays an Archgate rule.
  - **C#.** The arming PR declares C# `n/a`, with the reason that no CI leg provisions the .NET SDK, so G13 does not scan `src/gates/csharp-comment-source/Program.cs` and review covers it (C32).
  - **Symlinks.** G13 reads regular files only, modes `100644` and `100755` (`src/gates/commentGate.ts`), so a tracked symlink at a path it would scan passes unread at pre-pr and at pre-commit, where the retired count rule read the file at that path. G4 refuses a symlink only on protected and knowledge paths (`src/gates/pathPolicy.ts`), and `main` tracks no symlink at `0afa701c`. Arming merges with that limit, and ticket 23 closes it: G13 fails a tracked symlink inside its scope, naming the path (*Choices for review*).
  - **`merge-ready`.** After arming, `superman merge-ready` requires a result for every gate the `ci` stage list of `.superman/ci/bootstrap.json` names and leaves G13 out of that accounting when the list does not name it (`src/mergeReady/qualityAccounting.ts`); no stage list names G13, the full stages listing G1 to G11, and the stage runner appends G13 where protected config declares it (`src/gates/stageQuality.ts`), and the Deno twin refuses a stage list that names any other gate (`.superman/deno-bootstrap/direct-gates.ts`). Until ticket 21 and its spec-kind PR, `spec/comment-policy-g13-required`, let the stage lists and the twin name G13, the required CI check is the only thing that enforces G13 at merge (C33). `.superman/ci/bootstrap.json` and the twin are protected paths, and the code that a stage list naming G13 needs is in place at `0afa701c`: the stage-list validators accept ids up to G13 (`src/gates/qualityPolicy.ts`, `src/gates/inventories.ts`), and merge-ready requires every gate the list names.
  - **Ticket 21's open question.** Ticket 21 therefore finds nothing outside protected paths to change. Whether it stays a ticket, or its spec-kind PR carries the whole change, was put to André on 2026-12-14 and is open. The v0 spec says that G13 runs "with its own outcome in every receipt whenever protected `superman.config.json` declares it" (`.scratch/superman-v0/spec.md`, *Prose comments*). The arming PR's spec review proposed another way: a `src/` change that makes `merge-ready` require a G13 result whenever the evaluated `superman.config.json` declares G13, which would give ticket 21 a red on its base. Until he answers, ticket 21 stays `blocked` and says why. The spec-kind PR that carries his answer, `spec/comment-policy-g13-required`, also rewrites or removes ticket 21.

### Burn-down

- **Order.** `src/`, then `test/`, then the protected paths: the Archgate rules, the CI policy code and tests, and the workflows. Round 1 is `src/`, 763 prose comments in 117 files at `0afa701c` (C30). `test/` and the protected paths are later rounds, cut once round 1 has run.
- **Round 1 (C30).** A tracer slice goes end to end first: `src/mergeReady/`, `src/release/` and `src/hooks/`, 109 prose comments in 24 files, through the harvest PR `spec/comment-policy-burn-src-1` and then ticket 15. Then one harvest PR, `spec/comment-policy-burn-src-2`, which follows ticket 15, covers the rest of `src/`, and tickets 16 to 20 run in parallel, each blocked by ticket 15 and that PR (*Tickets*). `spec/comment-policy-burn-src-1` sets the `Status:` line of ticket 15 and `spec/comment-policy-burn-src-2` those of tickets 16 to 20, by the rule under *Tickets*.
- **Not burned down.** The Deno twin and the retained pre-cutover probes under `.scratch/superman-v0/` stay recorded and are not burned down; their prose comments leave with their files.
- **Per area.** First a spec-kind PR, the area's harvest PR, with the area's glossary terms, why ADRs and workaround ADRs, and a harvest record, `.scratch/comment-policy/harvest/<slice>.md`, that names each prose comment of the area by file and line at the commit it measured and where its meaning goes, or says that it only restated the code. That commit stays the reference when a ticket's base has moved on, for example after ticket 14 changes `src/cli.ts`, `src/skills.ts`, `src/gates/gateRunner.ts` and `src/gates/stageQuality.ts`. A harvest record sends no meaning to a change that would reopen a disposition its ticket does not list, such as a change to a file outside the ticket's own that a disposition still matching its bytes binds (*Dispositions*). Then refactor tickets that delete, rename and restructure. Then the baselines fall: in the same ticket PR where G13 runs, in a spec-kind PR while the Archgate rule runs without G13. A ticket that renames, deletes or empties a file or folder a workaround ADR names as its scope follows a spec-kind PR that re-scopes that ADR to an enclosing folder or retires it, because the ticket PR may not change `.archgate/adrs/`. After a rename a second spec-kind PR re-scopes the ADR to the new path; nothing checks that a workaround in moved code is still inside a workaround ADR's scope (*Out of Scope*).
- **Arming in parallel (C31).** `spec/comment-policy-g13-arm` is prepared alongside round 1, and the base a ticket PR is tested against decides its baseline case. A base declares G13 here when its `superman.config.json` sets `gates.comments.enabled`, which `git show <base>:superman.config.json | jq -e '.gates.comments.enabled'` shows by exiting 0. While the base does not declare G13, the ticket PR leaves the baseline file unchanged, which `git diff --quiet <base>...HEAD -- .superman/comment-baselines.json` shows by exiting 0, and SUP-011 reports as information each listed file the PR emptied, in the rule's words "Prose comment count in <file> fell to 0 (baseline <n>); lower its entry in .superman/comment-baselines.json", and each listed file the PR renamed or deleted as "Baseline entry <path> (baseline <n>) no longer exists; remove it from .superman/comment-baselines.json" (`.archgate/adrs/SUP-011-no-prose-comments.rules.ts`). A spec-kind baseline PR then lowers or removes those baselines, unless the arming PR merges before that baseline PR, because it records the counts as they then are. Once the base declares G13, the ticket PR lowers or removes the baseline of every file whose count it lowers, its own files and any other, because G13 fails a baseline that differs from the measured count. A burn-down ticket cites this bullet for its baseline criterion and follow-up.
- **Mutation.** A pull-request change that adds no line enters no G6 scope, so a deletion-only ticket measures nothing and G6 is `n/a`. A ticket that renames or restructures adds lines: under decision D15 (PR #70), changed existing files use changed-line selection since v0 ticket 54, resolved at `0afa701c`, while new files are measured whole against the mutant budget. A renamed file is a new file, because G6 selects a path absent at the base whole (`src/gates/stageMutation.ts`).
- **Dispositions.** Each mutation disposition binds its file's bytes; 84 of the 88 also bind the enclosing function's source and 4 a statement. 12 also bind other files' bytes, so removing a prose comment from one of those files reopens dispositions that other files own. A burn-down ticket lists every disposition that binds its files, those included, and a spec-kind follow-up refreshes them. At `0afa701c` 65 of the 88 are already reopened. A PR that changes the dispositions file may leave no disposition with a stale assumption (`src/gates/gateRunner.ts:600`, `src/gates/inventories.ts:453`), so a refresh rebinds every disposition then reopened. One spec-kind PR, `spec/comment-policy-burn-src-dispositions`, refreshes every stale disposition after tickets 17, 18 and 20 have merged; until then G6 re-judges any of those mutants on a line a PR adds or modifies (C34). A burn-down ticket renames and deletes no file that a disposition names as its `file` or as an assumption path: G6 measures a path absent at the base as a new file and a disposition matches on file and identity (`src/gates/stageMutation.ts`, `src/gates/mutation.ts`), so the file's mutants would lose their dispositions, and a disposition whose file or assumption path is missing fails G4 on every later spec-kind PR, which the refresh's allowance for stale hashes does not cover (`src/gates/inventories.ts`).
- **Tests.** A multi-scenario case is split into one case per scenario or a named row per scenario. A file named for its origin is renamed by behavior. A burn-down ticket may add a test of behavior the code already has, so that a meaning only a test can carry leaves its prose comment; the test goes red against a deliberately broken line and green on the real code, the PR's description records both runs, and the broken line is never committed (C35). `WORKFLOW.md` says so beside its TDD rule and its refactor rule.

## Testing Decisions

- **A good test here** drives one of the four seams and asserts what a user or CI sees: an exit code, a finding, a receipt line, a rendered file. It never asserts a private helper, a call order or a call count.
- **Seams (C18).** All three seams exist.
  1. The pinned Archgate process on a generated repository, for the rule and the workaround ADR check. The supplemental exported-rule callbacks keep the rule's coverage measurable; they are not parser evidence.
  2. `superman gate <stage>` on a fixture repository, read through its receipt, for G13 and its ratchet. G4's part of the ratchet is tested where G4's other ratchet rules are.
  3. `superman init` on an empty repository, for what an adopting repository receives.
- **The plugin's seam.** C21 takes Biome out of G13, so the plugin's fixtures leave seam 2. They start the real pinned Biome on a fixture repository with the plugin enabled and assert its diagnostics; `superman gate pre-commit` already starts the real pinned Biome on a fixture repository for G10. That placement is the agent's (*Choices for review*).
- **Rule fixtures, each paired valid and invalid.** A line comment, a block comment and a documentation comment. A comment inside a template substitution. `//` inside a string, a regular-expression literal and JSX text. The reference directive at the top of a file and in the middle. A hashbang. A YAML hash inside a quoted and a block scalar, and a real YAML comment. A count equal to, above and below its baseline. A file the baseline file does not list. A file outside the scope. A missing and a malformed baseline file. A staged run. A workaround ADR whose scope matches no file.
- **G13 fixtures.** The same comment cases through the gate. A fake external source that fails its canary, and one that gives no result for a file it was handed. An undeclared language. A missing toolchain. A baseline lowered, raised, added, moved with a rename and removed on burn-down to zero or deletion.
- **Plugin fixtures.** Each comment form marked, a file without comments unmarked, and G10 passing on a file the plugin marks.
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
- Burn-down tickets for `test/` and the protected paths. They are cut in later rounds, after round 1, `src/` (C23, C30).


## Further Notes

- **Measurement and sources.** The counts are in [decisions.md](decisions.md), taken on `main` at `13951e6`. The per-language findings, with their sources and the tests run, are in [research.md](research.md).
- **Choices for review.** These choices are the agent's, not André's:
  1. JSON and JSONC are covered although they were not asked about: at `13951e6` the 36 tracked JSON files held no comment, and coverage makes the first one fail.
  2. The retained pre-cutover probes under `.scratch/superman-v0/` stay recorded and are not burned down, like the Deno twin, because they are leaving too (C14's reasoning).
  3. The wording and position of the `AGENTS.md` line are the agent's answer to André's "What do you think?" (C11): the line names the destinations so that a reason is not deleted with its comment, and it sat outside the rendered block, because `init` refused a block that differed from its template, until ticket 08 (PR #106) moved it inside.
  4. Free text after a directive counts as part of the directive, because a comment that a linter requires, such as Clippy's safety comment, is all reason; the cost is that prose survives inside a directive where a pinned tool's grammar asks for it.
  5. The routing table in *Solution* is the agent's, so that every kind of meaning has one destination: André named ADRs (reason 5 of the request), `GLOSSARY.md` (reason 8) and naming and test patterns (reason 7); the mapping of each kind of meaning, a test as the home of a reason, and the ticket are the agent's.
  6. The path-citation check is out of scope although C6 was chosen partly because a path can be checked: this spec builds no check of the paths that why ADRs, decisions or tickets cite beyond the workaround ADR check. Checking citations in records is not a comment check and needs its own decision.
  7. Adopting repositories may add directives in protected config (story 11), so that a linter that demands a comment and G13 can both pass, and get a recording mode (story 49), so that they adopt the ratchet without counting by hand.
  8. Workaround ADRs amend ADR 0002, because André chose Archgate ADRs for them (C12) while ADR 0002 keeps a decision without a mechanical check in `docs/adr/` only (ADR 0021, Consequences).
  9. Where G13 runs, a ticket PR may remove a file's baseline entry (when tightening an existing tracked file to zero, deleting the file, or renaming a file while clearing its prose comments) and move a baseline with a file it renames (*Ratchet duties*), although v0 spec §5.3 sends removing a mutation profile or changing its scope to Gate 1. Because a baseline file never stores zero, blocking entry removal on surviving files would deadlock burn-down to zero, and a baseline that cannot follow its file would force a spec-kind PR for every rename or deletion; G13 enforces that every surviving unlisted file has count zero.
  10. A ticket that renames, deletes or empties a file or folder a workaround ADR names as its scope follows a spec-kind PR that re-scopes or retires that ADR (*Per area*), because a scope that matches no tracked file fails and the ticket PR may not change `.archgate/adrs/`. Each such ticket adds a PR to André's review load, and a rename adds a second.
  11. A repository holds a language when it tracks a file with one of that language's extensions inside the scope (*Declared per language*). ADR 0020 has a provider detect a language for G6; at `64cb647` the Rust (17), C# (18), Python (19) and Haskell (20) providers remain unbuilt (only TS/JS, monorepo providers and Elixir have merged), and a tracked file is a fact a ticket PR cannot hide.
  12. The plugin's fixtures start the real pinned Biome on a fixture repository and are read through Biome's diagnostics (*The plugin's seam*). C18 confirmed three seams when the plugin was still proposed as G13's source; C21 moved it out of G13, and its test had to move with it.
  13. Every G13 ticket waits for the Archgate rule's PR, and the plugin's ticket waits only for the Biome pin (*Tickets*). C22 orders the rule before G13; the plugin is neither, so the agent left it outside that order.
  14. G13's first run on `spec/comment-policy-g13-arm` compares every file with the baseline file the Archgate rule kept, and that PR corrects every difference (*This repository under G13*). The rule reports a file below its baseline only as information, while G13 fails any difference, so burn-down fails G13 there as a scanner disagreement would: a review measurement on 2026-12-14 found one such file, `test/gate.ciParity.test.ts`, measured at 257 against a baseline of 267, and no file the two scanners count differently.
  15. Each harvest PR writes a harvest record that names every prose comment of its area and where its meaning goes (*Per area*). C30's preview names the harvest PR's glossary terms and ADRs; the record is the agent's addition, so that each ticket's removals can be measured against it.
  16. The split of `src/gates/` between tickets 19 and 20 follows count and topic: 107 prose comments in nine mutation and quality files for ticket 19, 104 in fifteen gate runner, policy and replay files for ticket 20. Every disposition of `src/gates/` belongs to a file of ticket 20, so ticket 19 reopens none.
  17. Two test titles, a helper and a fixture that name the retired count rule are renamed in a ticket of their own, ticket 22, blocked by `spec/comment-policy-g13-arm`, and not as a criterion of an existing ticket. No round-1 ticket holds a file under `test/`, the `test/` round is not cut yet, the arming PR may not change `test/`, and the names are wrong only once that PR has removed the rule (C26). André approved no ticket for it.
  18. The spec-kind PR whose merge satisfies a ticket's last blocker sets that ticket's `Status:` line to what its blockers then compute (*Tickets*), because a ticket PR may change only its own `Status:` line and `superman next` reads readiness from the blockers, so a `Status:` line would otherwise stay `blocked` after its blockers merged. For round 1 this fixes the merge order: `spec/comment-policy-burn-down` merges before `spec/comment-policy-burn-src-1` and `spec/comment-policy-g13-arm`, so that the tickets whose lines they set are on `main`.
  19. G13 fails a tracked symlink at a path it would scan, whatever the link's target, in ticket 23, blocked by `spec/comment-policy-g13-arm` because the limit exists in this repository only once arming retires the count rule, which reads through a link; arming merges with the limit recorded under *This repository under G13*. The arming PR's spec review found the limit on 2026-12-14: the retired count rule read such a file and G13 does not, a check that no decision of André's drops. Failing the symlink, rather than reading through it, keeps G13 from reading outside the repository. André approved no ticket for it.
  20. Code review checks, in tickets 15 to 20 and 22, that no assertion is removed or loosened and that a case split into one case per scenario keeps every assertion of the case it replaces. G9's refactor replay runs the suite at every commit but cannot tell a kept assertion from a dropped one, and *Tests* splits a multi-scenario case, so the check counts assertions, not cases.
- **Version tags in workflows.** Eight of the workflow's comments are a release tag after a pinned action commit. No pinned tool reads them, so they are prose comments and count toward the workflow's baseline. Where that tag goes is decided in the spec-kind PR that burns down the workflows.
- **Conflicts in adopting repositories.** Some linters require comments: Clippy's rule for unsafe blocks, and C#'s warning for undocumented public members when the documentation file is generated. Such a repository declares the comment as a tool directive or turns the requirement off; G13 does not choose.
- **Cross-reference.** The v0 spec's gate table gains G13 in `spec/superman-v0-comment-gate`, a spec-kind PR on that spec's own branch; this spec's branch may not change that directory. Its command table gains `superman comments record` the same way, in `spec/superman-v0-comments-record` (C28).
- **Tickets.** The breakdown is André's (C23): thirteen tickets for G13, the plugin, `init` and five more languages, each one file in [issues/](issues/) with its own `Blocked by` line. Ticket 14 followed on 2026-12-14 (C28) and moves recording mode to its own command. Tickets 15 to 20, round 1 of the burn-down (`src/`), followed the same day (C30); the burn-down of `test/` and the protected paths is cut in later rounds. Ticket 21 followed (C33), for `merge-ready` to require G13, and waits on an open question (*This repository under G13*); ticket 22 renames tests that name the retired count rule, and ticket 23 makes G13 refuse a tracked symlink in its scope (*Choices for review*). Five changes to protected paths, one to the v0 spec's command table, the amendment of the Rust comment source, the two harvest PRs of round 1 and the PR that adds tickets 15 to 23, `spec/comment-policy-burn-down`, are spec-kind PRs and have no ticket; a ticket that waits for one names its branch as a blocker. The spec-kind PR whose merge satisfies a ticket's last blocker sets that ticket's `Status:` line to what its blockers then compute (*Choices for review*). For round 1, `spec/comment-policy-burn-down` merges first; then `spec/comment-policy-burn-src-1` sets ticket 15's line and `spec/comment-policy-g13-arm` those of tickets 22 and 23; `spec/comment-policy-burn-src-2` later sets those of tickets 16 to 20, and `spec/comment-policy-g13-required` rewrites or removes ticket 21. The baseline PRs that tickets 15 to 20 need and the disposition refresh that tickets 17, 18 and 20 need, `spec/comment-policy-burn-src-dispositions` (C34), are protected-path follow-ups, named in each ticket.

| Spec-kind PR | What it changes | Waiting for it |
|---|---|---|
| `spec/comment-policy-archgate-rule` | The Archgate rule, the first baseline file and the workaround ADR check | Ticket 01, and through it every G13 ticket |
| `spec/superman-v0-comment-gate` | The v0 spec's gate table and ratchet rules, the glossary's Gate entry and ADR 0004's amendment | Ticket 01 |
| `spec/tool-pins-2026-12` | The Biome pin, to a release that lets a plugin read comments. It merged as PR #91 with Biome 2.6.11; `spec/comment-policy-biome-pin` (PR #85) was closed unmerged as obsolete | Ticket 07 |
| `spec/comment-policy-g13-arm` | G13's declaration for this repository, with C# declared `n/a` (C32), the counts as they then are, and the removal of the Archgate count rule (C26, C31) | Tickets 21, 22 and 23; it follows tickets 01 to 06 and `spec/comment-policy-burn-down`, is prepared alongside the burn-down's round 1 (C31), and sets the `Status:` lines of tickets 22 and 23 |
| `spec/comment-policy-g13-required` | The Deno twin's gate list, so that a stage list may name G13, and the `pre-pr`, `ci` and `nightly` stage lists of `.superman/ci/bootstrap.json`, which name it (C33) | Ticket 21; it follows `spec/comment-policy-g13-arm` (C33), carries André's answer on ticket 21, and rewrites or removes it |
| `spec/comment-policy-rust-source` | The Rust comment source's recorded token-rule script, replacing the compiler's lexer after ticket 12 verified it unusable outside rustc | Nothing; it unblocks ticket 12 |
| `spec/superman-v0-comments-record` | The v0 spec's command table, which gains `superman comments record` (C28) | Ticket 14 |
| `spec/comment-policy-burn-src-1` | The tracer slice's harvest PR: the glossary terms, why ADRs, workaround ADRs and harvest record for `src/mergeReady/`, `src/release/` and `src/hooks/` (C30) | Ticket 15; it follows `spec/comment-policy-burn-down` and sets ticket 15's `Status:` line |
| `spec/comment-policy-burn-src-2` | The harvest PR for the rest of `src/` (C30) | Tickets 16 to 20; it follows ticket 15 (C30) and sets their `Status:` lines |
| `spec/comment-policy-burn-down` | Tickets 15 to 23, the record's Rounds 8 and 9, the glossary's **Burn-down ticket**, **Harvest PR** and **Harvest record**, and the `WORKFLOW.md` rule for a test of existing behavior (C30 to C35) | Nothing; it merges before `spec/comment-policy-burn-src-1` and `spec/comment-policy-g13-arm` (*Tickets*) |
| `spec/comment-policy-burn-src-dispositions` | Every disposition stale after tickets 17, 18 and 20 have merged, rebound in `.superman/ci/mutation-dispositions.json` (C34) | Nothing; it follows tickets 17, 18 and 20 |

| Stories | Delivered by |
|---|---|
| 1 to 5, 26 to 30 | The policy itself: ADR 0021, the glossary and the instruction line. Nothing checks 26 to 30 mechanically. Ticket 22 renames two test titles, a helper and a fixture by stories 28 and 29. Ticket 23 makes G13 fail a tracked symlink in its scope (story 1) |
| 6 | The instruction line in `AGENTS.md`, and ticket 08 for adopting repositories |
| 7 to 10, 12 to 16, 22 to 25, 31 to 34 | `spec/comment-policy-archgate-rule` for this repository |
| 7 to 10, 13 to 15, 42 | Tickets 01 and 02 for G13; ticket 21 makes `merge-ready` require story 42's outcome (C33) |
| 12, 16 to 19, 49 | Tickets 03, 04 and 05. Ticket 14 moves story 49's recording mode to its own command |
| 11, 35, 36, 38, 39 | Ticket 06 |
| 37 | Tickets 09 to 13 |
| 40, 41 | Ticket 07 and `spec/tool-pins-2026-12` |
| 48 | Ticket 08 |
| 20, 21, 43 to 47 | The burn-down. For `src/`: the harvest PRs `spec/comment-policy-burn-src-1` and `spec/comment-policy-burn-src-2`, and tickets 15 to 20. For `test/` and the protected paths: later rounds |
