# Comment-policy decisions — to-spec input

**Date:** 2026-12-12, with the `to-tickets` round on 2026-12-13, three rounds on 2026-12-14, a correction on 2026-12-15, two rounds on 2026-12-16 and two rounds on 2026-12-19. **Source:** André's request that superman's code carry "as little comments as possible moving forward", then `grill-with-docs` (`grilling` + `domain-modeling`) rounds answered in popups.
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

André's two messages, verbatim:

> Ensure you are working on removing most comments, as recently specified. This should prevent issues caused by agents leaving comments as workarounds or test facilitators.
>
> Please review this and confirm you are focusing on comment removal overall. Arcade and the biome will now enforce this to ensure you are addressing the correct task.

> Ensure Opus 55 continues as the super agent, handling all heavy lifting. Your role should be limited to planning and coordination. Keep the heavy lifting on Opus 55 at an extra‑high level.

"Arcade" in the first message is read as Archgate, and "the biome" as Biome. The second concerns how the session runs its agents; no decision in this record rests on it.

Facts put to him, measured on `main` at `eef1ea1e`:

- `.superman/comment-baselines.json` records 5,350 prose comments in 277 files: test suites 2,395 in 90 files; `.superman/deno-bootstrap/` 1,720 in 38; the top level of `src/` 259 in 38; `src/gates/` 211 in 24; `.scratch/` 162 in 14; `src/affected/` 145 in 21; `.superman/ci/` 127 in 8; `.archgate/` 113 in 8; `.github/` 63 in 1; `src/release/` 58 in 15; `src/mergeReady/` 45 in 8; `src/templates/` 27 in 9; `src/commands/` 12 in 1; `test/fixtures/` 7 in 1; `src/hooks/` 6 in 1.
- `.superman/ci/mutation-dispositions.json` holds 88 dispositions: `src/gates/` 49, `src/git.ts` 15, `src/diff.ts` 11, `src/commands/` 8, `src/forge.ts` 4, `src/glob.ts` 1.
- G13 is built but not armed in this repository. Until it is, SUP-011 lets a file's count fall below its baseline, reported as information, and the baseline itself falls only in a spec-kind PR.

C30's question said that `src/` holds 763 prose comments in 127 files. The baseline file lists 117 files under `src/`, which is what the counts above add up to. `main` moved to `a2ec162d` the same day (PR #108, ticket 11), which changes neither file nor any file a disposition binds.

The two questions and every option, verbatim, with the option he selected marked:

C30. "Comment removal, round 1 is `src/` per the spec's order: 763 prose comments in 127 files (`test/` with 2,402 and the protected paths with 303 follow; the Deno twin's 1,720 stay recorded). The spec wants each area's glossary terms and ADRs merged before its comments go. How should round 1 be cut?"

- "Tracer slice, then the rest (Recommended)": "One small slice goes end to end first and proves the process. Then one harvest PR covers the rest of src/ and five removal tickets run in parallel. Fewest PRs for you to see, and process faults surface on 109 comments, not 763." (selected)
- "One harvest PR per slice": "Six harvest PRs and six tickets. Each PR is small to review, and each slice finishes on its own, but it is twice as many spec-kind PRs."
- "All of src/ at once": "One harvest PR for all 763 comments, then six removal tickets in parallel. No tracer: a fault in the process shows up in every ticket at the same time."

C31. "G13 is built but not yet armed in this repository. Until it is, the Archgate rule SUP-011 lets a file's count fall below its baseline (reported as info), and the baseline itself falls only in a spec-kind PR. When is G13 armed here?"

- "In parallel (Recommended)": "Removal starts now under SUP-011. The arming PR is prepared alongside: it declares G13 here, records the counts as they then are, and removes the count rule (your decision C26). Tickets merged after it lower their baselines themselves." (selected)
- "Arm first": "No removal ticket starts until G13 runs here. Every removal PR then lowers its own baselines from the first one on, but removal waits for a protected-config PR."
- "After round 1": "src/ is burned down under SUP-011 alone, with one spec-kind PR lowering its baselines at the end. G13 is armed afterwards."

| # | Question | André's answer | Effect |
|---|---|---|---|
| C30 | How is round 1 of the burn-down, `src/`, cut? | "Tracer slice, then the rest (Recommended)", with the preview below | One small slice goes end to end first. Then one harvest PR covers the rest of `src/`, and five burn-down tickets run in parallel |
| C31 | When is G13 armed in this repository? | "In parallel (Recommended)" | Removal starts under SUP-011. The arming PR is prepared alongside: it declares G13 here, records the counts as they then are, and removes the count rule (C26). Tickets merged after it lower their baselines themselves |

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

**What the spec and the tickets add to the selected options, and where they differ from the preview.** The selected texts name no branch and no ticket number, and they do not say what a ticket merged before the arming PR does with its baselines. The spec adds both. The tracer slice is `src/mergeReady/`, `src/release/` and `src/hooks/`: its harvest PR `spec/comment-policy-burn-src-1`, then ticket 15. The harvest PR for the rest of `src/` is `spec/comment-policy-burn-src-2`, which follows ticket 15, and tickets 16 to 20 are each blocked by ticket 15 and that PR. A ticket PR whose base does not declare G13 leaves the baseline file unchanged, and a spec-kind baseline PR lowers its baselines afterwards, unless the arming PR merges before that baseline PR, because the arming PR records the counts as they then are (spec *Arming in parallel*). The preview's "After 18 to 20" is "after tickets 17, 18 and 20" in the spec, because a disposition binds a file of ticket 17 and none binds a file of ticket 19. Measured at `a2ec162d`:

- Ticket 17 holds 256 prose comments in 43 files; the preview said about 250. It lists one disposition, which the preview did not show: a disposition of `src/commands/init.ts` also binds the bytes of `src/canonicalJson.ts`, `src/receipt.ts`, `src/templates/config.ts`, `src/templates/lock.ts` and `src/templates/runtime.ts`.
- Ticket 18 lists 33 dispositions, not 31: two dispositions of `src/gates/protectedFields.ts` also bind the bytes of `src/git.ts`.
- The preview left the split of `src/gates/` to the tickets. The agent split it by count and by topic: 107 prose comments in nine mutation and quality files for ticket 19, 104 in fifteen gate runner, policy and replay files for ticket 20. Every disposition of `src/gates/` belongs to a file of ticket 20, so ticket 20 lists all 57 of the preview's figure, and ticket 19 lists none and needs no refresh.
- 65 of the 88 dispositions were already reopened: every one of `src/gates/`, `src/commands/` and `src/forge.ts`, and four of `src/git.ts` through the bytes of `.superman/ci/bootstrap.json`. Only ticket 18 reopens dispositions that still match their bytes, 23 of them.
- A PR that changes the dispositions file may leave no disposition with a stale assumption (`src/gates/gateRunner.ts`, `src/gates/inventories.ts`), so each refresh rebinds every disposition then reopened, not only one ticket's; Round 9 decides when (C34). That allowance covers stale hashes only: a disposition whose file or assumption path is missing fails G4 on every spec-kind PR (`src/gates/inventories.ts`), so a burn-down ticket renames and deletes no file that a disposition names (found on 2026-12-14 by a code review of this branch in the session that wrote it; that review is not in the repository).
- The tickets measure each removal against a harvest record, `.scratch/comment-policy/harvest/src-1.md` and `src-2.md`, that the harvest PR writes. The record is the agent's addition (spec *Choices for review*).
- G4 does not enforce that, while G13 is not armed, the baseline falls only in a spec-kind PR: as built by ticket 04, it judges a ticket PR's change to the baseline file by its ratchet rules whether or not G13 is declared, so it admits a lowered baseline (`src/gates/pathPolicy.ts`, `src/gates/commentBaselines.ts`; found on 2026-12-14 by a code review of this branch in the session that wrote it; that review is not in the repository). ADR 0004's 2026-12-13 amendment and v0 spec §5.3 ("where G13 runs") set the rule, and review holds it. This was not put to André.

## Round 9 (2026-12-14, arming G13, the refresh and tests in burn-down tickets)

Two dialogs on 2026-12-14. The first asked three questions about arming G13 and the disposition refresh (C32 to C34). A later one asked whether a burn-down ticket may add a test (C35). Each question and every option, verbatim, with the option he selected marked:

C32. "Arming G13 here (branch spec/comment-policy-g13-arm, built and passing locally) needs an entry for every language the repository holds. Since PR #108 the repository holds one C# file, src/gates/csharp-comment-source/Program.cs (34 lines, the C# comment source itself). What should G13 do with C# here?"

- "Declare n/a (Recommended)": "superman.config.json says C# is n/a with the reason that no CI leg provisions the .NET SDK. G13 does not scan Program.cs; review covers it. The Archgate rule never scanned C# either, so nothing is lost. This is what the branch holds now." (selected)
- "Provision .NET in CI": "A separate spec-kind PR adds the .NET SDK pin to every CI leg first. G13 then scans Program.cs with the C# comment source. Arming waits for that PR; each CI run gets slower by the SDK setup."
- "Move the file out of scope": "The baseline file's exclude list names src/gates/csharp-comment-source/. No C# declaration is needed. A later C# file elsewhere would fail G13 until C# is declared."

C33. "With G13 armed, CI runs it and a failing G13 fails the required check. But superman merge-ready does not insist that a G13 result is present in the CI receipt: it treats G13 as optional, because the stage lists in .superman/ci/bootstrap.json stop at G11 and the Deno twin refuses any other gate id. Should merge-ready require G13?"

- "Follow-up ticket (Recommended)": "Arming merges as built. One new ticket plus its spec-kind PR let the stage lists and the Deno twin name G13, so that merge-ready refuses a PR whose receipt lacks a G13 result. Until it lands, the required CI check is the only thing that enforces G13 at merge." (selected)
- "Require it before arming": "The ticket and its spec-kind PR come first, and arming waits for them. No window in which G13 is armed but optional for merge-ready; comment removal still starts under the Archgate rule."
- "Leave it optional": "No ticket. The required CI check already fails when G13 fails, and merge-ready keeps checking G1 to G11 only."

C34. "Burn-down tickets 17, 18 and 20 remove comments from files whose bytes 88 mutation dispositions are bound to, so those dispositions go stale and need a refresh in a spec-kind PR (65 of the 88 are already stale today from earlier changes). A PR that touches the dispositions file must re-bind every stale one. When should the refresh happen?"

- "Once, after all three (Recommended)": "One spec-kind PR refreshes all 88 after tickets 17, 18 and 20 have merged. One G6 measurement instead of three. Until then G6 re-judges any of those mutants a PR happens to touch." (selected)
- "After each ticket": "Three spec-kind PRs, one after each of tickets 17, 18 and 20. Dispositions are never stale for long, at the cost of three G6 measurements, each re-binding all stale entries."
- "Now, then once more": "One spec-kind PR refreshes the 65 that are already stale before any ticket starts, and a second one follows after the three tickets."

C35. "The harvest for the tracer slice found comments whose meaning no existing test states: 3 rows (7 comments) need a new test, and one rename needs a fourth. The removal tickets are Kind: refactor. WORKFLOW.md says a refactor \"adds no assertion\"; the v0 spec says refactor tickets \"need no new assertion\"; G9 as built accepts a new test in a refactor PR. May a burn-down ticket add a test for behavior the code already has?"

- "Yes, shown red once (Recommended)": "A burn-down ticket may add a test of behavior the code already has. The test is shown red once against a deliberately broken line and green on the real code, and the PR records both runs. WORKFLOW.md is amended to the v0 spec's wording in the tickets PR. No reason is lost and no comment has to stay." (selected)
- "Those comments stay": "A comment whose meaning needs a new test stays recorded until a behavior ticket touches that code. The removal ticket removes the rest: in the tracer slice 102 of 109, with 7 left in the baseline file. WORKFLOW.md stays as it is."
- "Yes, no red step": "A burn-down ticket may add such a test without showing it red. Simplest, but a test that can never fail would pass review unnoticed, and the TDD rule in WORKFLOW.md gets an exception."

Facts put to him, and their sources as the dialogs gave them:

- The C# file and its size: `src/gates/csharp-comment-source/Program.cs` on `origin/main` `a2ec162d` (PR #108).
- "merge-ready treats G13 as optional", "the stage lists stop at G11" and "the Deno twin refuses any other gate id": the arming agent's report, which no reviewer had confirmed when the question was asked. This PR found each in the code at `a2ec162d`: `src/mergeReady/qualityAccounting.ts`, `.superman/ci/bootstrap.json` and `.superman/deno-bootstrap/direct-gates.ts`.
- "88 dispositions" and "65 already stale": the tickets agent's report, which no reviewer had confirmed when the question was asked. Both reviews of head `29183a0e` recomputed them on 2026-12-14: 65 stale and 23 valid.
- For C35: the 3 rows and 7 prose comments, from the harvest record `.scratch/comment-policy/harvest/src-1.md` at `f109290a`; the fourth test, from the harvest's spec review (row A2); `WORKFLOW.md`'s "a refactor adds no assertion" and the v0 spec's "Refactor tickets need no new assertion" (`.scratch/superman-v0/spec.md`), read on `origin/main` `a2ec162d`; "G9 as built accepts a new test in a refactor PR", from the tickets' standards review, which had not been re-verified when the question was asked. This PR read it: G9's refactor replay runs the configured test command at each commit and nothing else (`src/gates/replay.ts`).

| # | Question | André's answer | Effect |
|---|---|---|---|
| C32 | What should G13 do with C# here? | "Declare n/a (Recommended)" | `superman.config.json` says C# is `n/a` with the reason that no CI leg provisions the .NET SDK. G13 does not scan `Program.cs`; review covers it |
| C33 | Should `merge-ready` require G13? | "Follow-up ticket (Recommended)" | Arming merges as built. One new ticket plus its spec-kind PR let the stage lists and the Deno twin name G13, so that `merge-ready` refuses a PR whose receipt lacks a G13 result. Until it lands, the required CI check is the only thing that enforces G13 at merge |
| C34 | When does the disposition refresh happen? | "Once, after all three (Recommended)" | One spec-kind PR refreshes all 88 after tickets 17, 18 and 20 have merged. Until then G6 re-judges any of those mutants a PR happens to touch |
| C35 | May a burn-down ticket add a test for behavior the code already has? | "Yes, shown red once (Recommended)" | A burn-down ticket may add a test of behavior the code already has. The test is shown red once against a deliberately broken line and green on the real code, and the PR records both runs. `WORKFLOW.md` is amended to the v0 spec's wording in the tickets PR (on 2026-12-16 the v0 spec's wording changed; see the dated entry below and C36) |

**What this PR adds to the selected options, and where it differs.**

- C32 is already in `spec/comment-policy-g13-arm`'s declaration, as its agent reported on 2026-12-14; the spec records it under *This repository under G13*.
- Ticket 21 was written by following `to-tickets` from its installed file (C20). Its quiz was C33's dialog, and its breakdown is the option selected: one ticket, blocked by `spec/comment-policy-g13-arm` and by its spec-kind PR, named `spec/comment-policy-g13-required`. Verifying the facts before writing its criteria found that the change the option describes lies in two protected paths, the stage lists in `.superman/ci/bootstrap.json` and the twin in `.superman/deno-bootstrap/`, and that the code a stage list naming G13 needs is in place at `a2ec162d`. The stage-list validators accept ids up to G13 (`src/gates/qualityPolicy.ts`, `src/gates/inventories.ts`), the stage runner runs a listed G13 and adds no second result (`src/gates/stageQuality.ts`), and `merge-ready` requires a result for every gate the `ci` list names (`src/mergeReady/qualityAccounting.ts`). Ticket 21's criteria therefore hold on its base once its spec-kind PR has merged, and G9's behavior replay, which needs a test that fails on the base, finds none. Whether ticket 21 stays a ticket, or its spec-kind PR carries the whole change, was put to André on 2026-12-14 and left open then (*Open*); the ticket says so and stayed `blocked` until André settled it on 2026-12-19 (C45, Round 12).
- C34's option says that the refresh covers all 88. The refresh is `spec/comment-policy-burn-src-dispositions`, and it rebinds every disposition then stale, as a PR that changes the dispositions file must (Round 8).
- C35 is written into the six tickets as a criterion, into the spec under *Burn-down*, *Tests*, and into `WORKFLOW.md` beside its TDD rule and in its refactor rule, the two `WORKFLOW.md` sentences each with a dated marker. Each place says that the PR's description records both runs and that the broken line is never committed, which the option does not say: a broken line committed on the branch would fail G9's refactor replay, which runs the suite at every commit. This PR is the tickets PR the option names.
- **2026-12-16: the v0 spec's wording changed.** PR #131 (`spec/superman-v0-architecture`, merged as `ca489720`) changed the v0 spec's wording that C35's option names. §5.4 read "Refactor tickets need no new assertion" and now reads "Refactor tickets add no assertion (`WORKFLOW.md:303`)" (`.scratch/superman-v0/spec.md:511`), and #131's amendment entry says that it "aligns §5.4's refactor-assertion wording with `WORKFLOW.md:303` ("a refactor adds no assertion")" (`:1718`), both at `ca489720`. C36 (Round 10) keeps C35. Once this PR has merged, and until `spec/superman-v0-burn-down-first` restores §5.4's wording with C35's burn-down exception, `main`'s v0 spec §5.4 and that entry cite `WORKFLOW.md:303` for words the line no longer holds. Tickets 15 to 20 do not wait for that PR: the contradiction is recorded here with its date, C35 is André's decision, and the tracer slice does not wait on the v0 spec's correction.
- Ticket 22 is the agent's (spec *Choices for review*): André approved no ticket for the tests and the fixture that name the retired count rule. On 2026-12-16 a comment from André's account on PR #125 accepted the agent's choices listed on the PR; the agent session posted it on his instruction, and André selected "The posted comments count" in a dialog the same day (v0 spec §9.3, condition 6).
- Ticket 23 is the agent's (spec *Choices for review*). The arming PR's spec review found on 2026-12-14 that G13 reads regular files only, so a tracked symlink at a path it would scan passes unread, where the retired count rule read the file. Following the pattern of C33, arming merges as built with the limit recorded in the spec, and ticket 23, blocked by `spec/comment-policy-g13-arm` because the limit exists here only once arming retires the count rule, makes G13 fail such a symlink. André approved no ticket for it; the comment of 2026-12-16 named under ticket 22 accepted it with the agent's other choices.
- The `GLOSSARY.md` entries **Burn-down ticket**, **Harvest PR** and **Harvest record** are the agent's: the tickets and the spec use each as a term with rules of its own (spec *Per area*), and the glossary lacked them. André approved no entry; the comment of 2026-12-16 named under ticket 22 accepted them with the agent's other choices.

## Round 10 (2026-12-16, PR #131 and the burn-down)

Both reviews of PR #125's head `b96a75e7` requested changes on 2026-12-16, because PR #131 (`spec/superman-v0-architecture`, merged as `ca489720` that day) reworded the v0 spec's §5.4 against C35, gave C34's PR a second job, and plans tickets 69 to 72 on files of tickets 15 to 20. The session put three questions to André in a dialog: C35 against #131's wording, the order of C34's refresh, and which body of work goes first on a shared file. He declined the dialog and asked for scenarios ("give me scenarios in relation to both approaches and what is changing"); the session answered with scenarios for each option and recommended "C35 holds", "Two PRs" and "Burn-down first".

André's message that followed, verbatim:

> hold 131 adapt 125 if necessary

Two dialogs followed the same day. The first asked which reading of that message he meant (C36). The second asked how the hold is written, after the session that writes `spec/superman-v0-burn-down-first` had measured the overlap and found that the tracker cannot read a comment-policy ticket as a v0 ticket's blocker (C37). Each question and its options, verbatim, with the option he selected marked:

C36. "I can read "hold 131, adapt 125 if necessary" in two ways that lead to opposite changes, so I am checking before I touch your decision C35. Which do you mean?"

- "Architecture work waits (Recommended)": "PR #131's tickets 69 to 72 are put on hold until the burn-down tickets for the files they touch have merged. C35 stays: a burn-down ticket may add a test shown red once. PR #125 gets dated notes on the conflict, and a small v0-spec PR restores the C35 wording and adds the blockers to tickets 69 to 72." (selected)
- "#131's wording stands": ""Refactor tickets add no assertion" holds. C35 is withdrawn: PR #125 drops it from WORKFLOW.md, the spec, six tickets and the decisions record, and PR #120's harvest is re-cut for its five test rows. The architecture tickets run as planned."

C37. "You decided that architecture tickets 69 to 72 wait for the comment burn-down. A v0 ticket cannot name a comment-policy ticket as its blocker: the tracker reads only ticket numbers of the same spec ("17" would mean v0's own ticket 17) or a spec/<branch> name, and refuses anything else. Measured: ticket 69 touches files of burn-down tickets 15, 16, 17, 19 and 20, and ticket 71 touches files of all six. How should the hold on tickets 69 to 72 be written?"

- "One release PR (Recommended)": "Tickets 69 to 72 each name one v0 spec-kind PR, spec/superman-v0-architecture-resume, as blocker. That PR may merge only after comment-policy tickets 15 to 20 have all merged, and it sets ticket 69 to ready. Review checks that condition, not the tracker. Ticket 69 then also waits for burn-down ticket 18, whose files only ticket 71 touches." (selected)
- "One release PR per ticket": "Four small spec-kind PRs, one per architecture ticket, each merging once the burn-down tickets for that ticket's files have merged. No ticket starts earlier than with one PR, because tickets 70, 72 and 71 already wait for 69, and 69 needs five of the six burn-down tickets."
- "Teach the tracker first": "A behavior ticket lets a ticket name a ticket of another spec (for example comment-policy/17), so each architecture ticket names exactly its burn-down tickets and the tracker enforces it. Needs code, tests and a spec change before any blocker can be written; until then ticket 69 stays listed as ready."

Facts the questions rested on, and where each was read:

- #131 changed the v0 spec's §5.4 from "Refactor tickets need no new assertion" to "Refactor tickets add no assertion (`WORKFLOW.md:303`)" (`.scratch/superman-v0/spec.md:511`), and its amendment entry says that it "aligns §5.4's refactor-assertion wording with `WORKFLOW.md:303` ("a refactor adds no assertion")" (`:1718`). `.scratch/superman-v0/architecture-restructuring.md:445` says that tickets 69, 70 and 71 "add no assertions (`WORKFLOW.md:303`, `spec.md:509`)". All on `main` at `ca489720`. This PR changes `WORKFLOW.md:303` to C35's wording.
- `architecture-restructuring.md` §5 coordinates #131 with the comment-policy PRs. §5.1 lets `spec/comment-policy-burn-src-2` skip harvesting `src/release-tree.ts`, which v0 ticket 71 moves out of `src/`, and has every file that tickets 69 to 72 create, split or move carry no prose comment. §5.2, step 3, has `spec/comment-policy-burn-src-dispositions` (C34) also remove the dispositions and assumption entries of the paths that ticket 71 leaves behind re-export shims. At `ca489720`.
- Tickets 69 to 72 at `ca489720`: ticket 69 is `ready-for-agent` and names no blocker; tickets 70 to 72 are `blocked`, and they run in the order 69, 70, 72, Step C, 71.
- By the file table in §4 of `architecture-restructuring.md` at `ca489720`, tickets 69 to 72 move, split or empty 70 of the 117 files of tickets 15 to 20 and leave 7 more to be moved or pinned (§5.2, step 2): 77 of the 117. Counting the files they only edit, they touch 99 of the 117 files and 638 of the 763 prose comments. Ticket 69 touches files of burn-down tickets 15, 16, 17, 19 and 20, ticket 70 of 16, 19 and 20, ticket 72 of 15, 17, 19 and 20, and ticket 71 of all six. The session that writes `spec/superman-v0-burn-down-first` measured this on `main` `ca489720` and PR #125's head `b96a75e7`, with a script and table outside the repository; this PR's own count of the 77 agrees.
- `src/tickets.ts` reads a blocker as a ticket number of the same spec or as `spec/<branch>`, which holds once that branch has merged (`:330`, `:331`), and G8's grammar refuses any other token but `Gate 1 bootstrap` (`src/gates/traceability.ts:444`). Both at `ca489720`, unchanged on `b96a75e7`.
- Both reviews of `b96a75e7` raised the points behind C36; they are not in the repository.

| # | Question | André's answer | Effect |
|---|---|---|---|
| C36 | Does "hold 131 adapt 125 if necessary" hold the architecture work or withdraw C35? | "Architecture work waits (Recommended)" | C35 stays as recorded. PR #131's tickets 69 to 72 wait until the burn-down tickets for the files they touch have merged. A spec-kind PR on the v0 spec's branch restores §5.4's wording with C35's burn-down exception, adds its own dated amendment entry after #131's, corrects `architecture-restructuring.md:445`, and adds the blockers to tickets 69 to 72 |
| C37 | How is the hold on tickets 69 to 72 written? | "One release PR (Recommended)" | Each of v0 tickets 69 to 72 names `spec/superman-v0-architecture-resume` as its blocker. That v0 spec-kind PR may merge only after tickets 15 to 20 have all merged, and it sets ticket 69 to ready; review checks that condition, not the tracker. Ticket 69 thereby also waits for ticket 18. `spec/superman-v0-burn-down-first` writes the blockers |

**What this PR adds to the selected options.**

- C36's option names no branch. The v0-spec PR is `spec/superman-v0-burn-down-first`, which another session writes, because this branch may not change `.scratch/superman-v0/`.
- C36's option did not say how the blockers are written; C37 does, and the spec states the order once, under *Tickets*.
- Neither option gives a ticket of this spec a blocker: tickets 15 to 20 wait for neither `spec/superman-v0-burn-down-first` nor `spec/superman-v0-architecture-resume` (the dated entry under C35 in Round 9).
- The option's dated records of the conflict are under C35 in Round 9, in *Open*, and in the spec's *Tests*, *Dispositions*, *Ticket 21 (C45)* and *Tickets*.
- The first dialog's question on the order of C34's refresh against v0 ticket 71 was not answered then and stayed open (*Open*); André settled it on 2026-12-19 (C46, Round 12).

## Round 11 (2026-12-16, the second harvest)

Two dialogs on 2026-12-16, after the five classifiers for tickets 16 to 20 had measured and classified the remaining 654 prose comments in 93 files of `src/` on `main` `f948c03b` (re-verified at `5f394bf7` after PRs #90, #136–#138 and #141–#149 merged). Dialog 1 asked four questions about workaround ADRs, their scope, comment-free sites and tool facts (C38 to C41); Dialog 2 asked three questions about the narrowed-typecheck citations, three gate problems found outside the comment work, and four clauses with no other home (C42 to C44). Each question and every option with its description, verbatim, with the option he selected marked:

C38. "Next harvest PR (the remaining 654 comments in src/): eleven comments explain code that is shaped by a tool's behaviour. The classifiers measured each behaviour and drafted six workaround ADRs: Stryker loop bounds in src/affected, tsrs knowing only Node types (src/main.ts), Lefthook's JSON dump (src/templates/lefthook.ts), gh's error and download output (src/forge.ts; gh is not a pinned tool), jscpd's ignore markers (src/gates/jscpd.ts) and Stryker workers sharing TMPDIR (src/gates/stageMutation.ts). Which should the harvest PR write?"

- "All six (Recommended)": "Each reason stays findable from its file once the comment is gone. The gh ADR names the measured version (2.107.0) and says gh is not pinned. No new ADR for src/provision.ts, because ADR 0003 already states its reason." (selected)
- "Five; none for gh": "Workaround ADRs only for pinned tools, since a version bump can then find them. The two gh comments are deleted and the existing tests alone carry the behaviour, as the first harvest did for the same pattern."
- "None; tests carry it": "All eleven comments are deleted and only the tests that hold the behaviour remain. No record says which tool and version shaped the code. This departs from ADR 0021's rule for workarounds."

C39. "Next harvest PR: a workaround ADR is scoped to one file or one folder. In src/affected, 16 of 30 files have the Stryker-bounded loop shape, and v0 ticket 71 will move those files. Elsewhere only single files are affected (src/main.ts, lefthook.ts, forge.ts, jscpd.ts, stageMutation.ts), and v0 tickets 69-72 will move three of them. What scope should the new ADRs take?"

- "Folder for affected, file elsewhere (Recommended)": "One ADR for src/affected/** survives ticket 71's moves. The five others are per file; one spec PR before v0 ticket 69 re-scopes the moved ones together with the existing WRK-004, which needs that PR anyway." (selected)
- "Per file everywhere": "Three ADRs for the three src/affected files that carry a comment, plus the five others. Most precise, but needs extra re-scope PRs before ticket 71 and leaves 13 files of the same shape unrecorded."
- "Folder everywhere": "Survives every planned move without re-scope PRs, but an ADR for src/gates/** or src/templates/** is then shown for dozens of files it has nothing to do with."

C40. "Next harvest PR: the classifiers also found code shaped for a tool that carries no comment at all (for example bounded loops in src/harness.ts and src/gates/effectiveConfig.ts, Deno casts in src/exec.ts, ignore-marker refusals in src/gates/coverage.ts). No comment is removed there, so nothing is lost by the burn-down. Should these sites get a record?"

- "List them in the harvest record only (Recommended)": "The record's Method section names each site, as the first harvest did. No ADR: for most of them no commit or measurement shows that a tool is the reason, and an ADR must state measured behaviour." (selected)
- "Also write ADRs for them": "Up to about fifteen more workaround ADRs, several for files that v0 tickets 69-71 move soon, and some resting on an inferred reason."
- "Record them when v0 moves the code": "Listed now; v0 tickets 69-71 write a record for a site when they extract or move it, through the v0 spec's own process."

C41. "Next harvest PR: nine comments state facts about a tool that the code relies on without working around a defect (six about tsrs 0.20.1's TS6307 rules in src/affected, three about GitHub's API in src/merge-ready.ts and src/audit.ts). Tests already hold each behaviour, but the tool version lives only in comments, some of them in test files that the later test/ round will also clean. Where should these facts live?"

- "Tests now; test/ round names versions (Recommended)": "This harvest treats them as held by the named tests. The later harvest for test/ decides where the versions and measured examples go (a workaround ADR scoped to the test file), so a pin bump still finds them." (selected)
- "Workaround ADR entries now": "The tsrs facts become entries of the src/affected ADR and the GitHub facts get per-file ADRs now, although the code compensates for no defect."
- "Tests only, no version": "The test titles carry the rules; no document names tsrs 0.20.1 or the GitHub behaviour once all comments are gone."

C42. "Next harvest PR: four comments in src/affected cite 'André, 2026-12-12' for three rules of the narrowed typecheck (it runs a subset of the full typecheck's own commands; no declared project's outputs may be present; a changed project with a reference runs the full typecheck). Tests hold all three rules, but apart from these comments the only written record is PR #71's commit message, and v0 spec section 5.7 reads looser than the code. What should happen to that record when the comments go?"

- "Delete only (Recommended)": "The tests hold the behaviour and the commit message keeps the history. The classifier judged the decisions easy to reverse, so they do not qualify for a why ADR."
- "Delete, and fix spec 5.7": "As above, plus a separate v0 spec PR that writes the three rules into section 5.7 so the spec no longer reads looser than the code." (selected)
- "Write a why ADR": "The harvest PR records the three rules as an ADR under docs/adr, against the classifier's judgement that they are not hard to reverse."

C43. "The harvest work turned up three gate problems on main that are outside the comment work: (1) G5 can be bypassed, because jscpd honours ignore markers inside string literals that G5's guard does not look for (measured: a clone drops from 31.8% to 0%); (2) one existing test fails its CPU budget on this machine and cannot run in the gate's snapshot, so the local pre-PR stage refuses on every PR; (3) the Deno twin's path policy lacks the comment-baseline check that the Node one has (not yet verified whether that is intended). Should I have v0 tickets written for them?"

- "One spec PR, three tickets (Recommended)": "An agent writes three v0 tickets in one spec-kind PR, with numbers after the reserved 68-72 and agreed with the session that owns that sequence. Ticket 3 first verifies whether the gap is intended." (selected)
- "Tickets for 1 and 2 only": "The G5 bypass and the failing test get tickets; the Deno twin's missing check is only noted in the carry-over list."
- "Record only, no tickets now": "All three stay in the carry-over list until the comment work is finished. The local pre-PR stage keeps refusing in the meantime."

C44. "Next harvest PR: four comments say something that no test, name or existing document can hold: a claim of 'full parity' with the Deno twin that is already false (src/gates/pathPolicy.ts), a stale number (135 minutes where the code has 60, src/gates/stageMutation.ts), a note on why a hook body is kept as text for the coverage inventory (src/templates/runtime.ts), and a remark that the generated diff need not be minimal (src/diff.ts). What should the harvest decide for them?"

- "Delete all four (Recommended)": "Two are false, and the other two grant latitude or explain placement without stating behaviour. No test or ADR is added for them." (selected)
- "Delete; add the diff test": "As above, but a new test pins that two separate changes become one hunk. That turns today's latitude into a requirement a later minimal diff would have to change."
- "Delete; ADR for generated text": "As the first option, plus a why ADR recording where generated text lives and why. The classifier judged it easy to reverse."

Facts the questions rested on, and where each was verified at `5f394bf7`:

- C38's "eleven comments": the 10 *workaround* rows (14 prose comment tokens: `16-CP15`, `16-MS1`, `16-TJ3+4`, `16-TJ5+6`, `17-MN1+2+3`, `17-TLH4`, `18-FG11`, `18-FG14`, `19-JS3`, `19-SM9`) plus `17-PV1` (`src/provision.ts`, whose reason is already in ADR 0003:19). Tool behavior was measured on 2026-12-16 on darwin-arm64 for `tsrs` 7.1.0-rc.4, Lefthook 2.3.2, `gh` 2.107.0, and jscpd 5.4.3; `WRK-007` reuses `WRK-002`–`WRK-006`'s Stryker 10.1.1 entry, and `WRK-012` cites `@stryker-mutator/core` 10.1.1 source (`child-process-proxy.js`, line 32) and Decision 67's `g6-slow` measurement.
- C39's "16 of 30 files" in `src/affected`: measured at `f948c03b`; PR #90 (`847278be`) added `src/affected/safetyLedger.ts` (0 prose comments, no bounded-walk shape), making 16 of 31 files under `src/affected/**`.
- C43's three defects: (1) measured on jscpd 5.4.3 (31.8% to 0% of 22 lines with markers in string literals, template literals or after `#`, `WRK-011`); (2) `test/affected.tsProvider.test.ts:501` runs `git ls-files` in the snapshot without `.git` and exceeds its 1000 ms CPU budget under G2's coverage collector; (3) `src/gates/pathPolicy.ts` runs `checkCommentBaselineFile` (lines 388, 427 and 464) while `.superman/deno-bootstrap/pr-policy.ts` has no comment-baseline check.

| # | Question | André's answer | Effect |
|---|---|---|---|
| C38 | Which of the six drafted workaround ADRs should the second harvest PR write? | "All six (Recommended)" | Writes `WRK-007` to `WRK-012`; `WRK-010` (`src/forge.ts`) names the measured `gh` version (2.107.0) and states superman does not pin `gh`. No new ADR for `src/provision.ts` (ADR 0003:19 already holds it). The spec's *Workaround ADR* bullet is updated to cover unpinned PATH tools |
| C39 | What scope should the new workaround ADRs take? | "Folder for affected, file elsewhere (Recommended)" | `WRK-007` scopes `src/affected/**` (surviving v0 ticket 71's moves); `WRK-008` to `WRK-012` scope one file each. One spec-kind PR before v0 ticket 69 re-scopes the moved ADRs (`WRK-010`, `WRK-011`, `WRK-012`) together with `WRK-004` |
| C40 | Should comment-free code shaped for a tool get a record? | "List them in the harvest record only (Recommended)" | `.scratch/comment-policy/harvest/src-2.md` (*Method*) lists every comment-free site by path, line and behavior; no new ADR is written for them |
| C41 | Where should the nine tool-fact prose comments (six tsrs 0.20.1, three GitHub API) live? | "Tests now; test/ round names versions (Recommended)" | All nine stay *test (held)* in `src-2.md`; the `test/` harvest round records the tool versions and measured examples in workaround ADRs scoped to those test files |
| C42 | What happens to the four "André, 2026-12-12" narrowed-typecheck citations in `src/affected/`? | "Delete, and fix spec 5.7" | Rows `16-CP1`, `16-CP16`, `16-CP26` and `16-CP28` delete the citations while tests hold the rules; a separate v0 spec-kind PR (`spec/superman-v0-harvest-findings`) writes the three rules into v0 spec §5.7 |
| C43 | Should v0 tickets be written for the three gate defects found on `main`? | "One spec PR, three tickets (Recommended)" | The separate v0 spec-kind PR `spec/superman-v0-harvest-findings` initially targeted three v0 tickets (jscpd ignore-marker guard, snapshot/CPU-budget dogfood test, Deno twin baseline-check verification) and carries two v0 tickets after verifying the Deno twin is unused, C14-frozen and retiring (dropping the Deno-twin ticket); this PR records the measured facts and names no ticket number |
| C44 | What should the harvest decide for the four clauses with no other home? | "Delete all four (Recommended)" | Rows `20-PP1`, `19-SM6`, `17-TRT3` and `18-DF1` delete those clauses without adding a test or ADR, each stating in one clause why (false at `5f394bf7`, stale, or states no behavior) |

**What this PR adds to the selected options.**

- C38's selection authorizes a workaround ADR for an unpinned PATH tool (`gh`); this PR repairs the one sentence in `.scratch/comment-policy/spec.md` (*Policy*, **Workaround ADR**) that required a pinned version, citing C38. `SUP-011-no-prose-comments.rules.ts` checks no version text and does not change.
- C42 and C43 name no branch; the separate v0 spec-kind PR is `spec/superman-v0-harvest-findings`. So that no reason is lost between two PRs (story 45), ticket 16 adds `spec/superman-v0-harvest-findings` to its `Blocked by:` line (`src/tickets.ts:18` and `src/gates/traceability.ts:71` admit any `spec/<branch>` blocker).
- Tickets 16 to 20 stay `Status: blocked` at `8c708b26`, because ticket 15 (PR #134) is still open (`Status: ready-for-agent`) even though `spec/superman-v0-harvest-findings` (PR #140) merged at `8c708b26` (after PR #135 merged at `926ae698`); a follow-up `spec/comment-policy-*` PR sets their `Status:` lines to `ready-for-agent` once ticket 15 has merged, since neither a ticket PR nor a `spec/superman-v0-*` PR may edit `.scratch/comment-policy/issues/` under G4.

## Round 12 (2026-12-19, ticket 21 and the C34 disposition refresh)

One consolidated six-question dialog on 2026-12-19 (where Q1 to Q4 concerned PRs #164, #163, #162 and #167 and are not recorded here, and Q5 and Q6 were presented under the heading "Optional — Two Open `comment-policy` Spec Decisions (from `.scratch/comment-policy/spec.md`)"), verified against `main` at `2bc13dd4`. André's reply, verbatim (selecting Option 1 on every question with no note):

> q1 - q6: all (1)

Q5 (C45) and Q6 (C46), each question and every option shown verbatim, with the option he selected marked:

C45. "Q5 — `comment-policy/21` (`merge-ready` requires G13):"

- "(Recommended) Implement the `src/` change (`merge-ready` requires a G13 result whenever protected `superman.config.json` declares G13) in Ticket 21 so it has a real red-on-base behavior test, leaving `.superman/ci/bootstrap.json` stage lists to `spec/comment-policy-g13-required` / Step C (Ticket 72)." (selected)
- "Drop Ticket 21 and let `spec/comment-policy-g13-required` (or Step C) carry the stage-list change alone."
- "Leave Ticket 21 blocked for now."

C46. "Q6 — C34 Stale Mutation Dispositions (`spec/comment-policy-burn-src-dispositions`):"

- "(Recommended) Run the C34 disposition refresh immediately after `comment-policy/17`, `18`, `20` merge (leaving Ticket 71's later shims to its own follow-up)." (selected)
- "Wait until `superman-v0/71` merges before refreshing stale dispositions."

Facts the questions rested on, verified at `2bc13dd4` and re-verified on `main` at `1f304415`:

- `spec/comment-policy-g13-arm` merged as PR #121 (`f948c03b`): `superman.config.json` declares `gates.comments.enabled: true`, and `isCommentGateEnabled` (`src/gates/commentGate.ts`) checks `config?.enabled === true`.
- `.superman/ci/bootstrap.json` lists `G1` to `G11` only in `pre-pr`, `ci` and `nightly`, while `selectStageGates` (`src/gates/stageQuality.ts`) appends `G13` whenever `isCommentGateEnabled(options.commentsConfig)` is true and the stage list omits `G13`.
- `evaluateQualityAccounting` (`src/mergeReady/qualityAccounting.ts`) derives `expectedGates` solely from `bootstrap.stages.ci.gates`, filters `G13` out of `accountingGates` when absent from `expectedSet`, refuses duplicate `G13` entries, and enforces completeness through `assertCompleteAccounting` (`src/gates/qualityPolicy.ts`). Neither `src/merge-ready.ts` nor `src/mergeReady/executionIdentities.ts` passes the evaluated `gates.comments.enabled` setting into `evaluateQualityAccounting`.
- `.scratch/superman-v0/architecture-restructuring.md` §5.2, step 3, and `.scratch/superman-v0/issues/71-platform-policy-comments-and-cli-domains.md` currently assign removal of v0 ticket 71's shimmed-path disposition entries to `spec/comment-policy-burn-src-dispositions`.

| # | Question | André's answer | Effect |
|---|---|---|---|
| C45 | How should ticket 21 (`merge-ready` requires G13) be handled now that stage-list-only enforcement left nothing in `src/` to change? | "`q1 - q6: all (1)`" (Option 1: "(Recommended) Implement the `src/` change (`merge-ready` requires a G13 result whenever protected `superman.config.json` declares G13) in Ticket 21 so it has a real red-on-base behavior test, leaving `.superman/ci/bootstrap.json` stage lists to `spec/comment-policy-g13-required` / Step C (Ticket 72).") | Ticket 21 stays a `Kind: behavior` ticket and implements the `src/` change making `superman merge-ready` (`src/mergeReady/qualityAccounting.ts`) require a passing G13 result whenever protected `superman.config.json` declares `gates.comments.enabled === true`, even when `.superman/ci/bootstrap.json`'s `ci` stage list omits G13. Ticket 21 drops `spec/comment-policy-g13-required` from `Blocked by:` (keeping the already-merged `spec/comment-policy-g13-arm`) and flips to `ready-for-agent`. `.superman/ci/bootstrap.json` stage-list updates stay with `spec/comment-policy-g13-required` or Step C (`spec/superman-v0-deno-bootstrap-retire-activate`, following v0 ticket 72) |
| C46 | Should C34's stale mutation disposition refresh (`spec/comment-policy-burn-src-dispositions`) run right after tickets 17, 18 and 20 merge or wait for v0 ticket 71? | "`q1 - q6: all (1)`" (Option 1: "(Recommended) Run the C34 disposition refresh immediately after `comment-policy/17`, `18`, `20` merge (leaving Ticket 71's later shims to its own follow-up).") | `spec/comment-policy-burn-src-dispositions` runs immediately after tickets 17, 18 and 20 merge, rebinding every stale disposition then present; v0 ticket 71's later re-export shims are left to `spec/comment-policy-burn-src-dispositions-ticket-71`, a separate follow-up spec-kind PR with its own G6 measurement |

**What this PR adds to the selected options.**

- C45's selected option specifies the `src/` behavior change without writing ticket 21's exact acceptance criteria. This PR (`spec/comment-policy-q5-q6-decisions`) rewrites `.scratch/comment-policy/issues/21-merge-ready-requires-g13.md` with the positive, duplicate-G13, negative (`gates.comments.enabled` false or absent), live-repo config/bootstrap, and stage-runner (`pre-pr`/`ci`/`nightly`) criteria, updates `Blocked by:` to `spec/comment-policy-g13-arm` (merged as PR #121, `f948c03b`), and flips `Status:` from `blocked` to `ready-for-agent`.
- Under G4, `spec/comment-policy-q5-q6-decisions` may edit `.scratch/comment-policy/**` only. Reconciling `.scratch/superman-v0/architecture-restructuring.md` §5.2, step 3, and v0 ticket 71 with C46 so they point ticket 71's shimmed-path disposition cleanup to `spec/comment-policy-burn-src-dispositions-ticket-71` rather than `spec/comment-policy-burn-src-dispositions` is left to `spec/superman-v0-c45-c46-reconciliation`.

## Round 13 (2026-12-19, Round-2 test/ burn-down, Round-3 order, and Ticket 07 Biome plugin)

One consolidated six-question dialog on 2026-12-19, after Round 1 (`src/`, tickets 15 to 20) completed and PR #169 (`spec/comment-policy-q5-q6-decisions`) was awaiting AM6 sign-off. Q1 in that batch was the AM6 sign-off for PR #169, recorded on PR #169 as `issuecomment-7875339067`, after which PR #169 merged onto `main` as `5870c90b`. Q2 to Q6 are recorded here as C47 to C51. André's reply, verbatim (selecting Option `(1) (Recommended)` on every question):

> q1-q6 accept all recommendations (1)

Q2 (C47) through Q6 (C51), each header, question and option reproduced verbatim, with the option he selected marked:

C47. "Q2 — Round-2 `test/` burn-down slicing (C30 analogue: 91 baselined `test/**` files / 2,392 prose comments, 0 mutation dispositions) — How should Round 2 (`test/`) be cut?"

- "(1) (Recommended) Tracer first (`spec/comment-policy-burn-test-1` + Ticket `24`: Release & Version, 8 files / 155 comments, zero open-PR overlap), then 2 thematic harvests (`test-2` Affected/Merge-Ready/Audit/Platform & `test-3` Gates) unlocking 9 parallel disjoint tickets (`25–33`)" (selected)
- "(2) One combined harvest PR for all 91 `test/` files, then 10 parallel tickets (`24–33`)"
- "(3) One harvest PR per ticket slice (10 harvest PRs + 10 tickets)"

C48. "Q3 — Round-2 `test/` C15 file naming & `.process.test.ts` tier boundary — Which file renames/splits should Round 2 carry?"

- "(1) (Recommended) Rename the 4 baselined origin files (`affected.killers`, `affected.tsProvider.hardening`, `gate.hardening`, `init.hardening`) + 2 pure real-process files (`gate.denoParity`, `overlay-skills` -> `.process.test.ts`); keep `.unit.test.ts` as an accepted in-process topic; leave the 6 mixed files in place; scope Round 2 strictly to the 91 baselined files" (selected)
- "(2) Same as (1), PLUS extract real-Deno/`jscpd`/`tar` cases from the 6 mixed files (`claim`, `codegraph.smoke`, `init.complete`, `gate.precommit`, `gate.jscpd`, `release.assemble`) into sibling `.process.test.ts` files AND add a follow-up ticket for zero-comment origin files (`affected.haskell.review.test.ts`, etc.)"
- "(3) Rename only the 4 baselined origin files; defer `.process.test.ts` renames and mixed-file splits"

C49. "Q4 — Round-2 `test/` C41 + newly discovered `test/` tool facts & `test/fixtures/elixirXref.ts` — Where should `test/` tool facts and `elixirXref.ts` metadata live?"

- "(1) (Recommended) Write `WRK-*` ADRs for C41's 3 files (`tsrs 0.20.1`, GitHub API/`gh`) plus Deno 2.9.9 exit/panic & compile-tree collapsing, macOS/Linux `codesign`/`readelf`, and `execHost.ts` G9 constraint; move `test/fixtures/elixirXref.ts`'s 7 capture-metadata comments to a sibling `MANIFEST.json`" (selected)
- "(2) Write `WRK-*` ADRs only for C41's 3 files; move `elixirXref.ts` metadata to `MANIFEST.json`; keep other test tool facts in test titles"
- "(3) Exclude `test/fixtures/elixirXref.ts` under C4 in `.superman/comment-baselines.json` instead of moving metadata to `MANIFEST.json`; write all recommended `WRK-*` ADRs"

C50. "Q5 — Round-3 protected-path burn-down order vs C13 — All 3 Round-3 branches (`spec/comment-policy-burn-archgate` 113→0, `spec/comment-policy-burn-superman-ci` 127→0, `spec/comment-policy-burn-workflows` 65→0; zero `qualityInputsHash` impact) are already built locally, whereas C13 fixed the order `src/` → `test/` → protected paths. May Round 3 proceed in parallel with Round 2?"

- "(1) (Recommended) Open and land the 3 already-built Round-3 protected-path PRs now in parallel with Round-2 `test/` (each still going through full 2-axis review, 4/4 CI, and AM6 choice sign-off)" (selected)
- "(2) Keep strict C13 order: hold the 3 Round-3 protected-path PRs until all Round-2 `test/` burn-down tickets merge"

C51. "Q6 — Ticket `07` Biome plugin activation (`biome.json` + `.superman/release/manifest.json`) — Empirical probe on pinned Biome 2.6.11 showed JSON G10 (`biome ci --reporter=json`) preserves all 1,603 complexity advisories (~3–4× slower: `11.2s → 34.9s`), while text-mode `biome check --staged` (`pre-commit`) hits a global 20-diagnostic cap that hides real errors whenever staged files hold ≥20 legacy comments; editing `biome.json` also changes `qualityInputsHash` (~50-min whole-scope `g6-slow` refresh, same as C34 dispositions). How should Ticket `07`'s follow-up proceed?"

- "(1) (Recommended) Activate `plugins` in `biome.json` + `.superman/release/manifest.json` coordinated with C34's whole-scope `g6-slow` refresh (after PR `#151` merges), passing `--skip=plugin` on text-mode `lintStaged`/`lint` so `pre-commit` never hides errors while editors keep live squiggles" (selected)
- "(2) Wait until Round-2 `test/` burn-down completes (eliminating the 2,392 `test/` comments first) before activating `plugins` in `biome.json`"
- "(3) Activate `plugins` in `biome.json` + `.superman/release/manifest.json` now in its own spec-kind PR without `--skip=plugin`"

Facts verified on `main` at `5870c90b`:

- `.superman/comment-baselines.json` holds 0 `src/` entries (all six Round-1 tickets 15 to 20 are resolved and merged) and 160 remaining entries totaling 4,577 prose comments: 91 `test/**` files (2,392 prose comments; down from Round 8's 2,402 after `spec/comment-policy-g13-arm` lowered `test/gate.ciParity.test.ts` from 267 to 257), 8 `.archgate/` files (113 prose comments), 8 `.superman/ci/` files (127 prose comments), 1 `.github/` file (`.github/workflows/ci.yml`, 63 baselined YAML `#` prose comments — Q5 wrote `65→0`, counting those 63 YAML `#` comments plus 2 inline JavaScript `//` comments inside the `bootstrap` Deno-provisioning heredoc, while `.superman/comment-baselines.json` on `5870c90b` records 63 in `.github/workflows/ci.yml` and 0 in `.github/workflows/archgate-linux-arm64-candidate.yml`, totaling 303 across the three protected-path areas), plus the frozen 38 `.superman/deno-bootstrap/` files (1,720 prose comments, C14) and 14 `.scratch/superman-v0/` probe files (162 prose comments).
- `.superman/ci/mutation-dispositions.json` holds 88 dispositions, 0 of which name any `test/` path as `.file` or in `.assumptions[].path`, so Round-2 `test/` burn-down tickets reopen no mutation disposition and require no disposition refresh.
- `.archgate/adrs/WRK-001` through `WRK-012` hold 0 frontmatter `files:` scopes targeting `test/`, so Round-2 `test/` renames do not invalidate any existing workaround ADR scope under SUP-011.
- None of the 91 baselined `test/**` files holds an `@example` tag or fenced code block inside a JSDoc comment (story 47).
- None of the paths targeted by the three local pre-staged Round-3 protected-path branches (`spec/comment-policy-burn-archgate`, `spec/comment-policy-burn-superman-ci`, `spec/comment-policy-burn-workflows`, not yet merged on `main` at `5870c90b`) appears in `.superman/ci/bootstrap.json:policyInputs` or `FIXED_QUALITY_POLICY_INPUTS` (`src/gates/stageMutation.ts`), so all three have zero `qualityInputsHash` impact.
- Empirical Biome 2.6.11 probe on this repository: JSON G10 (`biome ci --reporter=json`) preserves all 1,603 complexity advisories at ~3–4× runtime (`11.2s -> 34.9s`), whereas text-mode `biome check --staged` hits Biome 2.6.11's global 20-diagnostic text cap and hides real errors (such as `noExplicitAny`) whenever staged files carry 20 or more legacy comments. On `5870c90b`, `src/biome/no-comments.ts` exists at its release-tree path, `biome.json` declares no `plugins` key, `.superman/release/manifest.json` does not yet record `src/biome/no-comments.ts`, and `superman.config.json` sets `gates.lint` to `["pnpm", "exec", "biome", "ci"]` and `gates.lintStaged` to `["pnpm", "exec", "biome", "check", "--staged", "--no-errors-on-unmatched"]`.

| # | Question | André's answer | Effect |
|---|---|---|---|
| C47 | How should Round 2 (`test/`, 91 baselined files / 2,392 prose comments) be cut? | "`q1-q6 accept all recommendations (1)`" (Option `(1) (Recommended)`: Tracer first, then 2 thematic harvests unlocking 9 parallel disjoint tickets) | Tracer slice goes end to end first (`spec/comment-policy-burn-test-1` + Ticket 24: Release & Version, 8 files / 155 prose comments, zero open-PR overlap), then two thematic harvests (`spec/comment-policy-burn-test-2` for Affected/Merge-Ready/Audit/Platform and `spec/comment-policy-burn-test-3` for Gates) unlock nine parallel disjoint tickets (`25` to `33`) |
| C48 | Which C15 file renames and `.process.test.ts` tier-boundary changes should Round 2 carry? | "`q1-q6 accept all recommendations (1)`" (Option `(1) (Recommended)`: 4 origin files + 2 pure real-process files; keep `.unit.test.ts`; leave 6 mixed files in place; strictly the 91 baselined files) | Rename the 4 baselined origin files (`test/affected.killers.test.ts`, `test/affected.tsProvider.hardening.test.ts`, `test/gate.hardening.test.ts`, `test/init.hardening.test.ts`) by behavior and the 2 pure real-process files (`test/gate.denoParity.test.ts` to `test/gate.denoParity.process.test.ts`, `test/overlay-skills.test.ts` to `test/overlay-skills.process.test.ts`); keep `.unit.test.ts` as an accepted in-process topic; leave the 6 mixed files (`claim`, `codegraph.smoke`, `init.complete`, `gate.precommit`, `gate.jscpd`, `release.assemble`) in place; scope Round 2 strictly to the 91 baselined files |
| C49 | Where should `test/` tool facts (C41 plus newly discovered facts) and `test/fixtures/elixirXref.ts` capture metadata live? | "`q1-q6 accept all recommendations (1)`" (Option `(1) (Recommended)`: `WRK-*` ADRs for C41's 3 files plus Deno 2.9.9, `codesign`/`readelf`, and `execHost.ts`; sibling `MANIFEST.json` for `elixirXref.ts`) | Write `WRK-*` ADRs (numbered from `WRK-017`, reserving `WRK-013` to `WRK-016` for Round 3) for C41's 3 files (`tsrs 0.20.1` in `test/changeAware.compilerProjects.test.ts`, GitHub API/`gh` in `test/audit.test.ts` and `test/merge-ready.test.ts`), Deno 2.9.9 exit/panic and compile-tree collapsing (`test/version.process.test.ts`, `test/release.compile.test.ts`), macOS/Linux `codesign`/`readelf` (`test/release.conformance.test.ts`, `test/release.platform-inspect.process.test.ts`), and `test/support/execHost.ts`'s G9 base-replay constraint; move `test/fixtures/elixirXref.ts`'s 7 capture-metadata comments to a sibling `test/fixtures/MANIFEST.json` |
| C50 | May the 3 already-built Round-3 protected-path PRs proceed in parallel with Round-2 `test/` (amending C13)? | "`q1-q6 accept all recommendations (1)`" (Option `(1) (Recommended)`: Open and land the 3 Round-3 PRs now in parallel with Round 2) | Amends C13's strict serial ordering for Round 3: `spec/comment-policy-burn-archgate` (113→0, `WRK-013`), `spec/comment-policy-burn-superman-ci` (127→0, `WRK-014`/`WRK-015`), and `spec/comment-policy-burn-workflows` (63→0 baselined YAML `#` comments on `5870c90b` plus 2 inline JS `//` comments, `WRK-016`; zero `qualityInputsHash` impact) open and land in parallel with Round-2 `test/`, each passing full 2-axis review, 4/4 CI, and AM6 sign-off |
| C51 | How should Ticket 07's Biome plugin activation follow-up proceed? | "`q1-q6 accept all recommendations (1)`" (Option `(1) (Recommended)`: Activate `plugins` in `biome.json` + `.superman/release/manifest.json` coordinated with C34's `g6-slow` refresh, with `--skip=plugin` on text-mode `lintStaged`/`lint`) | Activate `"plugins": ["./src/biome/no-comments.ts"]` in `biome.json` and record `src/biome/no-comments.ts` in `.superman/release/manifest.json`, coordinated with C34's whole-scope `g6-slow` refresh (after PR `#151` merges), passing `--skip=plugin` on text-mode `lintStaged` and `lint` so `pre-commit` never hides errors behind Biome 2.6.11's global 20-diagnostic text cap while editors keep live squiggles |

**What this PR adds to the selected options.**

- **Exact ticket numbers, slugs and 91-file partition (`24` to `33`) and thematic harvest assignment:** C47 named the tracer (`Release & Version`, 8 files / 155 comments) and two thematic harvests unlocking nine parallel tickets (`25` to `33`) without assigning every file. This PR (`spec/comment-policy-burn-test-down`) writes the ten disjoint tickets covering all 91 baselined `test/**` files (2,392 prose comments, 0 overlaps): Tracer `spec/comment-policy-burn-test-1` → Ticket 24 (Release & Version, 8 files / 155 comments); Harvest 2 `spec/comment-policy-burn-test-2` → Tickets 25 (Merge-Ready & Audit, 6 / 224), 26 (Affected TS & Change-Aware, 11 / 335), 27 (Affected Monorepo & Elixir, 6 / 315), 32 (Vault, Skills, Harness & Codegraph, 9 / 228) and 33 (CLI, Init, Runtime & Support, 25 / 138) — 57 files / 1,240 comments; Harvest 3 `spec/comment-policy-burn-test-3` → Tickets 28 (Gate CI & Deno Parity, 2 / 267), 29 (Gate Direct, Runner & Replay, 5 / 270), 30 (Gate Stage Quality & Mutation, 5 / 282) and 31 (Gate Policy & Pre-Commit, 14 / 178) — 26 files / 997 comments.
- **Exact branch names:** `spec/comment-policy-burn-test-down` (this planning and tickets PR), `spec/comment-policy-burn-test-1`, `spec/comment-policy-burn-test-2` and `spec/comment-policy-burn-test-3` (the three Round-2 harvest PRs), alongside Round 3's `spec/comment-policy-burn-archgate`, `spec/comment-policy-burn-superman-ci` and `spec/comment-policy-burn-workflows`, and coordinating C51's Biome plugin activation with `spec/comment-policy-burn-src-dispositions` (C34's whole-scope `g6-slow` refresh after PR `#151` merges).
- **Workaround ADR number reservation (`WRK-013`–`WRK-016` vs `WRK-017+`):** Round 3's three already-built PRs already occupy `WRK-013` through `WRK-016`, so Round-2 `test/` harvest PRs reserve `WRK-013` to `WRK-016` for Round 3 and number new `test/` workaround ADRs starting from `WRK-017` so parallel merges cannot collide.
- **Compact per-case harvest record format for pure C10 scenario-label splits:** Unlike Round 1's `src/` harvest records (763 prose comments across `src-1.md` and `src-2.md`, recorded per logical comment), Round 2's harvest records (`.scratch/comment-policy/harvest/test-1.md`, `test-2.md` and `test-3.md`) group pure C10 multi-scenario divider comments by test case — recording each case's token count, line spans and target split case names, and reconciling per-file totals strictly against `.superman/comment-baselines.json` — while retaining individual per-comment rows for every `workaround`, `why`, `term`, `test (missing)`, `name` or fixture-metadata comment.
- **Behavior-based replacement filenames for the 4 baselined origin-named files under C48:** `test/affected.tsProvider.hardening.test.ts` → `test/affected.tsProvider.resolutionAndProjects.test.ts` (Ticket 26); `test/affected.killers.test.ts` → `test/affected.changeModelBoundaries.test.ts` (Ticket 27); `test/gate.hardening.test.ts` → `test/gate.precommit.policy.test.ts` (Ticket 31); `test/init.hardening.test.ts` → `test/init.validation.test.ts` (Ticket 33). (C48 directly named the two `.process.test.ts` renames: `test/gate.denoParity.test.ts` → `test/gate.denoParity.process.test.ts` in Ticket 28 and `test/overlay-skills.test.ts` → `test/overlay-skills.process.test.ts` in Ticket 32.)
- **Sibling manifest path for `test/fixtures/elixirXref.ts` under C49:** Placing the 7 capture-metadata comments into `test/fixtures/MANIFEST.json` (following the existing `test/fixtures/cargo-mutants-27.1.0/MANIFEST.json` pattern) while leaving `test/fixtures/elixirXref.ts`'s runtime exports unchanged.
- **Post-arming baseline removal and assertion-preservation review check:** Because G13 is already armed on `main` (PR #121, `f948c03b`), Tickets 24 to 33 remove their own `.superman/comment-baselines.json` entries directly (no pre-arming SUP-011 branch and no baseline follow-up PRs), and extend the spec's assertion-preservation review rule (*Further Notes*, item 22) to all ten Round-2 tickets.
- **`Status:` transition rules for Tickets 24 to 33:** All ten tickets start `Status: blocked` in this PR. `spec/comment-policy-burn-test-1` flips Ticket 24 to `ready-for-agent`. Once Ticket 24 merges, `spec/comment-policy-burn-test-2` flips Tickets 25, 26, 27, 32 and 33 to `ready-for-agent`, and `spec/comment-policy-burn-test-3` flips Tickets 28 to 31 to `ready-for-agent` (if either harvest PR merges before Ticket 24 has merged, it leaves its tickets `Status: blocked` and a follow-up `spec/comment-policy-*` PR flips them to `ready-for-agent` once Ticket 24 merges).

## Open

- The choices the spec makes that are the agent's and not André's, listed under *Choices for review* in the spec's Further Notes, the wording and position of the `AGENTS.md` line (C11) among them.
- No open design questions remain: ticket 21 and the C34 disposition refresh were settled on 2026-12-19 in Round 12 (C45 and C46), and Round-2 `test/` burn-down, Round-3 parallel order and Ticket 07's Biome plugin activation were settled later on 2026-12-19 in Round 13 (C47 to C51).

## Spec-kind amendment: Rust comment source (2026-12-14)

Ticket 12 verified on rustc 1.100.1 that the compiler's lexer is not usable outside the compiler: `-Z` is nightly-only, `-Zunpretty` has no token or comment mode and reflows the source so line and column no longer identify a comment, and the sysroot and `rust-src` ship no `rustc_lexer` crate. André authorized the spec-kind amendment: Rust's comment source is a recorded script implementing rustc's token rules, guarded on `rustc` on PATH, with output cross-checked against rustc's own comment stream and the recording naming rustc 1.100.1. Story 37 and the comment-source table carry this exception; ticket 12 implements it.

## Correction: ticket 14's exit codes (2026-12-15)

**A correction that is no decision.** PR #117 merged as `18f5aef0` on 2026-12-14 while a review round still held the finding that ticket 14's exit codes contradicted the v0 spec's §5.2, "Every command exits 0 (ok), 1 (gate failed), or 2 (misconfigured or tool error)": ticket 14 exited 1 when a comment source failed. `spec/comment-policy-recording-exit-codes` applies that finding. Ticket 14 now gives its exit codes as a closed list, in the same words as the v0 spec's row for the command, which `spec/superman-v0-comments-record-exit-codes` corrects: 1 when the command refuses to record, 2 when it cannot measure, when a run does both, on a usage error and when a step throws. The sorting and the criterion that the written file passes this repository's `biome ci` are the agent's, listed under *Choices for review* in the spec. Ticket 14's status is `ready-for-agent`, because both of its blockers have merged.
