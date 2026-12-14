# Comment-policy decisions — to-spec input

**Date:** 2026-12-12, with the `to-tickets` round on 2026-12-13, two rounds on 2026-12-14 and a correction on 2026-12-15. **Source:** André's request that superman's code carry "as little comments as possible moving forward", then `grill-with-docs` (`grilling` + `domain-modeling`) rounds answered in popups.
**Status:** decisions, not implementation. `spec.md` and the tickets carry them; this record keeps the questions and the answers as André chose them.

## The request

André's two messages, verbatim:

1. "I want to ensure that the code for superman (TS mostly) is having as little comments as possible moving forward because: (1) code should be the best documentation for agents to rely on (2) usually a comment is identifying workarounds that have been done in the code (3) are artificially inflating the codebase without providing additional value (4) can potentially grow out of sync with the code (5) Should in some case be represented as ADRs (6) most likely I would like a linter to ensure that only in some file exceptions the code can have comments for all of the supported languages, but especiall also for the superman repo (7) Some code potentially should migrate to meaningful naming and pattern(s) on the unit testing, integration and n:n testing sides"
2. "(8) Most comments of meaning should probably be part of GLOSSARY.md (as in matt DDD skills like grill with docs, etc)"

"n:n testing" in the request is read as end-to-end testing.

## Measurement

Taken on `main` at `13951e6` with `@babel/parser` 8.0.8 over every tracked `*.ts` and `*.mjs` file. A comment is one comment token; a logical comment merges adjacent `//` lines.

| Area | Files | Lines | Prose comments | Comment lines | Share of lines |
|---|---|---|---|---|---|
| `src/` | 105 | 40,609 | 689 (441 JSDoc) | 1,300 | 3.2% |
| `test/` | 99 | 98,574 | 1,933 | 2,035 | 2.1% |
| `.superman/deno-bootstrap/` code | 14 | 9,363 | 887 | 1,483 | 15.8% |
| `.superman/deno-bootstrap/` tests | 25 | 16,650 | 833 | 1,054 | 6.3% |
| `.superman/ci/` | 8 | 5,254 | 129 | 187 | 3.6% |
| `.archgate/` | 11 | 2,519 | 113 | 118 | 4.7% |
| `.scratch/` | 14 | 8,955 | 162 | 215 | 2.4% |
| **All** | **278** | **181,965** | **4,746** | **6,392** | **3.5%** |

- The total includes the two root Vitest configs, which hold none. 255 of the 278 files hold at least one prose comment. 3,820 are `//` comments and 926 are JSDoc blocks; no plain `/* */` block exists.
- The only tool directive in use is `/// <reference … />`, 12 times, 11 of them in `.archgate/`.
- By keyword over 3,405 logical comments, a comment may match several classes: about 65% only describe what the code does, 17% state a reason, 13% cite a record (an ADR, a decision, a spec section, a ticket), 8% mention mutation testing, 2% name a workaround or a tool version.
- Tests: 1,947 test cases in 132 files, and 1,425 of them hold no comment. Counted in logical comments, 247 cases hold three or more and together carry 1,580 of the 1,940 logical comments inside test bodies; 40 cases hold ten or more. The most-commented case is `test/gate.ciParity.test.ts:5700`: 41 logical comments (43 tokens), 1,278 lines and 80 assertions.
- YAML: `.github/workflows/ci.yml` holds 55 full-line comments and 8 trailing ones. No other tracked YAML file and no JSON file holds one.

## Round 1

| # | Question | André's answer | Effect |
|---|---|---|---|
| C1 | Does the ban cover every prose comment in source and test files, JSDoc included? | "All prose, JSDoc too (Recommended)" | `//`, `/* */` and `/** */` are all prose comments, in tests as in source. Only a closed list of tool directives survives |
| C2 | How are the existing comments handled when the rule lands? | "Ratchet, then burn down (Recommended)" | Each file's prose-comment count is recorded as its baseline. A file's baseline may fall or hold, and a new file starts at zero. Refactor tickets then remove comments area by area |
| C3 | Where does a workaround's explanation go? | "ADR per workaround" | An ADR, not a pinning test with a name alone (the recommendation) and not an exempt adapter file. C9 sets its grain |
| C4 | What starts outside the rule? | "Fixtures and generated only (Recommended)" | Whole files named in protected policy and changed only in spec-kind PRs. Authored source has no exemption and no inline escape marker (ADR 0004) |

## Round 2

| # | Question | André's answer | Effect |
|---|---|---|---|
| C5 | How granular are workaround ADRs? | "One ADR per pinned tool (Recommended)" | Superseded by C9 the same day |
| C6 | What links code to its governing record once a comment that only cited it is gone? | "Record cites the code (Recommended)" | The ADR, decision or ticket names the path it governs. A path can be checked for existence, though the spec builds no such check yet. Code never points at a record |
| C7 | Does the rule cover config formats from the start? | "Include YAML now" | YAML follows the same rule and the same ratchet as TypeScript and JavaScript from the first ticket. The recommendation was source languages only |

## Round 3

The first test-shape question drew a free-text answer instead of a choice: "I would like to make the grouping at the ADR level to be able to be done by file or folder. I think it will be better, right? Overall the instruction(s) should be to not generate comment(s) in code in general. What do you think?" C9 asked what the grouping meant, and C10 asked the test-shape question again. The sentence about the instruction came inside that answer, not as an answer to a question the agent asked; the agent answered it in prose, and C11 records it.

| # | Question | André's answer | Effect |
|---|---|---|---|
| C8 | Where does this work live in the tracker? | "Its own spec (Recommended)" | `.scratch/comment-policy/` with tickets from `01`, on `spec/comment-policy` |
| C9 | What did "grouping at the ADR level to be able to be done by file or folder" mean? | "Workaround ADRs per file or folder" | A workaround ADR is written for one file or folder and collects every workaround handled there, whichever tool causes it. It replaces C5. Each entry names its tool and version, so a pin bump can find it by search |
| C10 | What replaces the comment labels in multi-scenario test cases? | "One behavior per case (Recommended)" | Each scenario becomes its own `test` or a named `test.each` row. A title states subject, condition and outcome, never the process that produced the test (a review round, a mutant campaign, an AC number). The split happens during burn-down |
| C11 | None: the sentence came inside André's free-text answer to the first test-shape question | "Overall the instruction(s) should be to not generate comment(s) in code in general. What do you think?" | One general, language-neutral instruction, given beside the destinations a meaning moves to. The agent answered in prose. The wording and position of the `AGENTS.md` line are the agent's proposal, put to André for review in this PR |

## Round 4 (after the gate map)

Facts first, each checked at `13951e6`:

- A pull-request change that adds no line enters no G6 scope (`src/gates/stageMutation.ts:1809`), so a deletion-only comment removal measures nothing.
- `.superman/ci/mutation-dispositions.json` binds each disposition to its file's sha256; 84 of the 88 also bind the sha256 of the enclosing function's source and 4 that of a statement (`src/gates/mutation.ts:284-299`, `src/gates/mutationScope.ts:384-405`). 12 also bind other files' bytes, so removing a comment from one of those files reopens dispositions that other files own. 65 of the 88 are already stale.
- `quality.ts` and `replay.ts` under `.superman/deno-bootstrap/` are hashed into `qualityInputsHash` (`src/gates/stageMutation.ts:261-262`), so changing either forces a Gate 1 mutation-baseline refresh.
- A spec-kind PR may not change `src/**` or `test/**`, and a ticket PR may not change a protected path (`src/gates/pathPolicy.ts:380-385,424-432`). An area's ADRs and glossary terms therefore land in a spec-kind PR before the ticket PRs that remove its comments.
- Archgate 0.61.0 reports an informational finding without failing `check --strict`, fails it on a warning, blocks a rule file that imports a relative module, and refuses a rule file without the triple-slash reference directive.
- Archgate 0.61.0 hands a rule that runs every file in its scope. With `--staged` or a resolvable base it runs a rule only when a changed file falls in that rule's scope, and every rule when nothing changed. Deleting the last file in a rule's scope runs the rule; deleting a file outside it does not. This fact was probed on 2026-12-13, after André answered this round.
- Archgate 0.61.0 accepts an ADR with `rules: false` and a `files:` scope: `check --strict` passes, and `review-context --staged` lists the ADR for a changed file inside the scope and not for one outside. A scope that matches no file also passes, so that case needs its own check.

| # | Question | André's answer | Effect |
|---|---|---|---|
| C12 | Where do workaround ADRs live? | "Archgate ADRs, one file each (Recommended)" | `.archgate/adrs/WRK-NNN-<slug>.md` with a `files:` scope and `rules: false`, in a new `workaround` domain. Each names the comment-policy why ADR as its `Source:`, so GEN-001 holds. A check fails a scope that matches no file |
| C13 | In which order are existing comments burned down? | "src/ first (Recommended)" | `src/` (689), then `test/` (1,933, with C10's split), then the protected paths `.archgate/`, `.superman/ci/` and `ci.yml` in spec-kind PRs |
| C14 | How is `.superman/deno-bootstrap/` treated? | "Freeze under the ratchet (Recommended)" | Its 1,720 comments are recorded in the baseline file and cannot grow. No burn-down ticket targets it; they leave when its files are deleted |
| C15 | What is the written test-file convention? | "Two tiers by suffix (Recommended)" | `<area>.<topic>.test.ts` runs in-process through an exported function. `<area>.<topic>.process.test.ts` spawns the real CLI or tool and is the end-to-end tier. A file named for its origin (`killers`, `hardening`) is renamed by behavior during burn-down |

## Round 5 (after the research note)

Facts come from [research.md](research.md): no built-in rule of the linters superman's supported languages use bans every comment, and the one ready-made rule found is a third-party ESLint plugin, for a linter superman does not use; Biome 2.6.4 cannot see comments from a plugin, and a plugin rule that throws there is reported as information and the run exits 0; Archgate's own comment collector misreads regex literals and JSX; each language's own tokenizer yields an exact comment stream.

| # | Question | André's answer | Effect |
|---|---|---|---|
| C16 | Where does the check run? | "Biome plugin"; then, typed: "create archgate now first, and then later superman gate with biome plugin complementing"; then, typed: "actually already consider both as part of the spec and decide later on if they will be implemented together or separate and in which sequence" | As to order, the first two answers are superseded the same day by the third. Two mechanisms, both in the spec: an Archgate rule for this repository's TypeScript, JavaScript and YAML, and a `superman` gate for adopting repositories with a Biome plugin complementing it for TypeScript and JavaScript. Whether they are built together or separately, and in which order, is a `to-tickets` decision. Whether the plugin is the gate's TypeScript and JavaScript source or only complements superman's own scanner in the editor is open |
| C17 | What does the rule cover where documentation is not a comment? | "What the tokenizer calls a comment (Recommended)" | One definition for every language. JSDoc, C# `///`, Rust `///` and Haddock are comments and fall under the rule. Elixir doc attributes and Python docstrings are code and stay outside it. A doctest inside a removed documentation comment moves to an ordinary test |

## `to-spec` seams

| # | Question | André's answer | Effect |
|---|---|---|---|
| C18 | Do three existing seams match your expectations? | "Yes, those three (Recommended)" | The pinned Archgate process on a generated repository, for the rule. `superman gate <stage>` on a fixture repository, read through its receipt with the real pinned Biome behind it, for the gate and its plugin. `superman init` on an empty repository, for what an adopting repository receives. `superman gate pre-commit` already runs on a fixture repository with the real pinned Biome behind the exec seam; the real Biome behind a full stage and the plugin are new |
| C19 | Where does the check sit in the gate inventory? | "A new gate, G13 (Recommended)" | Its own outcome line in every receipt and its own ratchet, with one comment source per language behind it. The v0 spec's gate table and the glossary's Gate entry change in spec-kind PRs; the closed gate-id sets change in the ticket that builds G13 |

**Glossary.** `domain-modeling` added **Prose comment** and **Tool directive** once C1 separated what is banned from what a pinned tool reads, and **Workaround ADR** once C9 fixed its grain. **Ratchet** now names prose-comment counts. After the review, **Comment source** names the tool G13 reads one language's comments from, as C19 has it, and **Archgate ADR** also covers workaround ADRs. The request's "file exceptions" are written as files *outside the rule's scope*, because the glossary reserves an exemption from an applicable gate for **Waiver** and superman grants none.

## Round 6 (`to-tickets`, 2026-12-13)

André's message, verbatim: "Okay ensure all PR(s) are in place for spec(s) and ticket(s) but do not yet start with the implementation for this one".

Facts put to him with the questions, from [research.md](research.md), section 11: a Biome suppression comment hides the plugin's diagnostics, and Biome's plugin API and JSON reporter are a Developer Preview and an experimental feature. The breakdown was shown as a list of the thirteen tickets with their blockers, the spec-kind PRs that have no ticket, and the burn-down as a later round.

| # | Question | André's answer | Effect |
|---|---|---|---|
| C20 | How does the breakdown run when the `to-tickets` skill is reserved for André's own invocation? | "From its installed file (Recommended)" | The agent follows `to-tickets` step by step from its installed file and says so in the commit and the PR, as André chose for `implement` on 2026-11-29 |
| C21 | What is the Biome plugin's role in gate G13? | "Editor complement only (Recommended)" | superman's own scanner is G13's TypeScript and JavaScript comment source. The plugin marks comments in the editor and in `biome check` and is no part of G13's verdict. G13 needs no Biome bump, and a Biome suppression comment cannot silence it. This settles what C16 left open |
| C22 | In which order are the Archgate rule and G13 built? | "Archgate rule first, then G13 (Recommended)" | The rule is one spec-kind PR and stops new prose comments in this repository when it merges. G13 follows as tickets. While only the rule runs, a file's baseline falls only in a spec-kind PR. The question said that nothing is built until André says so and that the answer only fixes the order |
| C23 | Which tickets go into the tracker now? | "Mechanisms now, burn-down later (Recommended)" | Thirteen tickets for G13, the plugin, `init` and five more languages. The Archgate rule is a spec-kind PR and has no ticket. Burn-down tickets are cut per area once a mechanism runs |

**Where the tickets differ from the list André approved.** The list showed tickets 01 and 07 without a blocker. Ticket 01 names `spec/comment-policy-archgate-rule`, which is C22's order, and `spec/superman-v0-comment-gate`, because the v0 spec's gate table lists a gate before code adds its id. Ticket 07 names `spec/comment-policy-biome-pin`, because the pinned Biome 2.6.4 cannot read comments from a plugin. The list put the Biome pin in one spec-kind PR with the v0 gate table; they are two, so that the gate-table PR changes documents only. Every ticket is therefore blocked until a spec-kind PR merges, and nothing is ready for an agent to take.

## Round 7 (2026-12-14, after the tickets were built)

A session that had not yet read the merge of PR #75 asked André four questions on 2026-12-14 as if no ticket were built (C24 to C27). By then tickets 01 to 06 had merged. Once that session had read `main`, it put to him again the two answers that the built code contradicted (C28, C29).

Facts put to him with C24 to C27, from a review of PR #75's earlier head `3b02581`: ticket 06 needs the directive list and the baselines and so waits for ticket 03; the v0 spec's command table names no invocation for recording mode and must name one before ticket 05 can start; no ticket checks story 10. Three of the four questions rested on an out-of-date premise. `main` already held ticket 06 with `Blocked by: 03` (C24), ticket 02 on `main` already carried a criterion for story 10 (C27), and C25 said ticket 05 could not start until the table named the mode, while ticket 05 had merged with the flag (PR #103). The count rule's retirement (C26) was open on `main` as stated.

Facts put to him with C28 and C29: ticket 05 had merged (PR #103) with recording mode as a flag, `superman gate pre-pr --record-comments`, which `gate ci` and `gate nightly` accept too; ticket 02 had merged (PR #94) with a check that refuses a directive-list entry in a known suppression form.

| # | Question | André's answer | Effect |
|---|---|---|---|
| C24 | Do you approve the revised breakdown: ticket 06 behind 03, tickets 01 and 07 waiting for spec-kind PRs, and a spec-kind PR that arms G13 here after tickets 01 to 06? | "Approve as revised (Recommended)" | The breakdown on `main` is the approved one. Nothing changes |
| C25 | How is G13's recording mode invoked? | "New command (Recommended)" | `superman comments record` writes the baseline file and nothing else; see C28 |
| C26 | Once G13 is armed in this repository, does the Archgate count rule retire? | "Retire it (Recommended)" | `spec/comment-policy-g13-arm` declares G13 here and removes the count rule in the same PR. The workaround ADR check stays an Archgate rule |
| C27 | How is story 10 held for G13's directive list? | "By review only (Recommended)" | Superseded by C29 |
| C28 | Ticket 05 built recording mode as a flag on `superman gate`. Which stands, the flag or the command of C25? | "Move it to the command (Recommended)" | The v0 spec's command table gains the command in `spec/superman-v0-comments-record`, and ticket 14 replaces the flag |
| C29 | Ticket 02 built a check that refuses suppression forms in the directive list. Which stands, the check or C27? | "Keep the built check (Recommended)" | G13 keeps the check, and story 10 is held by it. A ticket that adds a language adds its suppression forms to the refused list |

Ticket 14 was written by following `to-tickets` from its installed file (C20). Its breakdown is the option André selected in C28, which named one new ticket.

**A tracker correction that is no decision.** Ticket 07 named `spec/comment-policy-biome-pin` as its blocker. That branch's PR #85 was closed unmerged on 2026-12-14 as obsolete, because PR #91 from `spec/tool-pins-2026-12` had already put Biome 2.6.11 on `main`. A blocker that names a branch is satisfied only by a merged PR from that branch, so ticket 07 could never start. Its blocker now names `spec/tool-pins-2026-12` and its status is `ready-for-agent`, so ticket 07 is available to an agent when this correction merges.

## Round 8 (burn-down, 2026-12-14)

André's message, verbatim:

> Ensure you are working on removing most comments, as recently specified. This should prevent issues caused by agents leaving comments as workarounds or test facilitators.
>
> Please review this and confirm you are focusing on comment removal overall. Arcade and the biome will now enforce this to ensure you are addressing the correct task.

"Arcade" in the message is read as Archgate, and "the biome" as Biome.

Facts put to him, measured on `main` at `eef1ea1e`:

- `.superman/comment-baselines.json` records 5,350 prose comments in 277 files: test suites 2,395 in 90 files; `.superman/deno-bootstrap/` 1,720 in 38; the top level of `src/` 259 in 38; `src/gates/` 211 in 24; `.scratch/` 162 in 14; `src/affected/` 145 in 21; `.superman/ci/` 127 in 8; `.archgate/` 113 in 8; `.github/` 63 in 1; `src/release/` 58 in 15; `src/mergeReady/` 45 in 8; `src/templates/` 27 in 9; `src/commands/` 12 in 1; `test/fixtures/` 7 in 1; `src/hooks/` 6 in 1.
- `.superman/ci/mutation-dispositions.json` holds 88 dispositions: `src/gates/` 49, `src/git.ts` 15, `src/diff.ts` 11, `src/commands/` 8, `src/forge.ts` 4, `src/glob.ts` 1.
- G13 is built but not armed in this repository. Until it is, SUP-011 lets a file's count fall below its baseline, reported as information, and the baseline itself falls only in a spec-kind PR.

C30's question said that `src/` holds 763 prose comments in 127 files. The baseline file lists 117 files under `src/`, which is what the counts above add up to. `main` moved to `a2ec162d` the same day (PR #108, ticket 11), which changes neither file nor any file a disposition binds.

| # | Question | André's answer | Effect |
|---|---|---|---|
| C30 | How is round 1 of the burn-down, `src/`, cut, when the spec wants each area's glossary terms and ADRs merged before its prose comments go? | "Tracer slice, then the rest (Recommended)", with the preview below | A tracer slice, `src/mergeReady/`, `src/release/` and `src/hooks/`, goes end to end first: its harvest PR `spec/comment-policy-burn-src-1`, then ticket 15. Then one harvest PR for the rest of `src/`, `spec/comment-policy-burn-src-2`, and tickets 16 to 20 in parallel, each blocked by 15 and that PR. After tickets 18 to 20, spec-kind PRs refresh the reopened dispositions. `test/` and the protected paths follow in later rounds. Not chosen: "One harvest PR per slice", "All of src/ at once". |
| C31 | When is G13 armed in this repository? | "In parallel (Recommended)" | Removal starts under SUP-011. `spec/comment-policy-g13-arm` is prepared alongside: it declares G13 here, records the counts as they then are, and removes the count rule (C26). A ticket PR merged before it leaves the baseline file unchanged, and a spec-kind PR lowers its baselines afterwards; a ticket PR merged after it lowers its own. Not chosen: "Arm first", "After round 1". |

The preview André selected with C30, verbatim:

```
Slice 1 (tracer)   src/mergeReady, src/release, src/hooks
                   109 comments, 24 files, no mutation dispositions
  harvest PR  -> glossary terms, why ADRs, workaround ADRs
  ticket 15   -> comments removed, names and tests carry the meaning

Then one harvest PR for the rest of src/, and:
  ticket 16   src/affected                 145 comments, 21 files
  ticket 17   src/templates + src top level
              without git/diff/forge/glob  ~250 comments
  ticket 18   src/git.ts, diff.ts, forge.ts, glob.ts
              reopens 31 mutation dispositions
  ticket 19   src/gates, first half
  ticket 20   src/gates, second half + src/commands
              tickets 19 and 20 reopen 57 dispositions

After 18 to 20: spec-kind PRs refresh the reopened dispositions.
Later rounds: test/, then .archgate, .superman/ci, workflows.
```

Tickets 15 to 20 were written by following `to-tickets` from its installed file (C20); its quiz step is C30. Their Kind is `refactor`, as *Per area* in the spec already names burn-down tickets.

**Where the tickets differ from the preview André approved.** Measured at `a2ec162d`:

- Ticket 17 holds 256 prose comments in 43 files; the preview said about 250. It lists one disposition, which the preview did not show: a disposition of `src/commands/init.ts` also binds the bytes of `src/canonicalJson.ts`, `src/receipt.ts`, `src/templates/config.ts`, `src/templates/lock.ts` and `src/templates/runtime.ts`.
- Ticket 18 lists 33 dispositions, not 31: two dispositions of `src/gates/protectedFields.ts` also bind the bytes of `src/git.ts`.
- The preview left the split of `src/gates/` to the tickets. The agent split it by count and by topic: 107 prose comments in nine mutation and quality files for ticket 19, 104 in fifteen gate runner, policy and replay files for ticket 20. Every disposition of `src/gates/` belongs to a file of ticket 20, so ticket 20 lists all 57 of the preview's figure, and ticket 19 lists none and needs no refresh.
- 65 of the 88 dispositions were already reopened: every one of `src/gates/`, `src/commands/` and `src/forge.ts`, and four of `src/git.ts` through the bytes of `.superman/ci/bootstrap.json`. Only ticket 18 reopens dispositions that still match their bytes, 23 of them.
- A PR that changes the dispositions file may leave no disposition with a stale assumption (`src/gates/gateRunner.ts:600`, `src/gates/inventories.ts:453`), so each refresh rebinds every disposition then reopened, not only one ticket's. Whether one spec-kind PR refreshes them after tickets 17, 18 and 20 have merged, or one follows each ticket, is open.
- The tickets measure each removal against a harvest record, `.scratch/comment-policy/harvest/src-1.md` and `src-2.md`, that the harvest PR writes. The record is the agent's addition (spec *Choices for review*).

## Open

- The choices the spec makes that are the agent's and not André's, listed under *Choices for review* in the spec's Further Notes, the wording and position of the `AGENTS.md` line (C11) among them.
- Whether the dispositions that tickets 17, 18 and 20 reopen are refreshed by one spec-kind PR after the three have merged, or by one after each (Round 8).

## Spec-kind amendment: Rust comment source (2026-12-14)

Ticket 12 verified on rustc 1.100.1 that the compiler's lexer is not usable outside the compiler: `-Z` is nightly-only, `-Zunpretty` has no token or comment mode and reflows the source so line and column no longer identify a comment, and the sysroot and `rust-src` ship no `rustc_lexer` crate. André authorized the spec-kind amendment: Rust's comment source is a recorded script implementing rustc's token rules, guarded on `rustc` on PATH, with output cross-checked against rustc's own comment stream and the recording naming rustc 1.100.1. Story 37 and the comment-source table carry this exception; ticket 12 implements it.

## Correction: ticket 14's exit codes (2026-12-15)

**A correction that is no decision.** PR #117 merged as `18f5aef0` on 2026-12-14 while a review round still held the finding that ticket 14's exit codes contradicted the v0 spec's §5.2, "Every command exits 0 (ok), 1 (gate failed), or 2 (misconfigured or tool error)": ticket 14 exited 1 when a comment source failed. `spec/comment-policy-recording-exit-codes` applies that finding. Ticket 14 now gives its exit codes as a closed list, in the same words as the v0 spec's row for the command, which `spec/superman-v0-comments-record-exit-codes` corrects: 1 when the command refuses to record, 2 when it cannot measure, when a run does both, on a usage error and when a step throws. The sorting and the criterion that the written file passes this repository's `biome ci` are the agent's, listed under *Choices for review* in the spec. Ticket 14's status is `ready-for-agent`, because both of its blockers have merged.
