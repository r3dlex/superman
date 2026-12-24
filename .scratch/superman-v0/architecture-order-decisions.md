# Architecture order: decisions record

**Date:** 2026-12-21 to 2026-12-23. **Status:** decisions AO1 to AO7, and AO8 proposed in `spec/superman-v0-g6-moved-code` (not implementation). The spec-kind PR on `spec/superman-v0-architecture-resume` records AO1 to AO7, rewrites [ticket 72](issues/72-retire-deno-bootstrap-and-migrate-critical-cases.md), updates tickets [69](issues/69-core-kernel-and-cycle-break.md), [70](issues/70-gates-decomposition-and-mutation-engine-seam.md) and [71](issues/71-platform-policy-comments-and-cli-domains.md), adds tickets [111](issues/111-core-primitives-and-policy-defaults.md), [112](issues/112-core-jsonc-and-toml-parsers.md) and [113](issues/113-stop-reading-the-deno-twins-paths.md), changes single lines in tickets 98, 99, 102, 104 and 105, amends [architecture-restructuring.md](architecture-restructuring.md) and [spec §5.1, §5.2, §5.4, §14 and §17](spec.md), and extends the rule for tests in `WORKFLOW.md:49` and `:303` (AO7). The spec-kind PR on `spec/superman-v0-g6-moved-code` proposes AO8 (Option 2A) for André's explicit approval under [spec §9.3](spec.md) condition 6, adds tickets [126](issues/126-core-and-platform-modules.md) to [132](issues/132-admission.md), rewrites [ticket 71](issues/71-platform-policy-comments-and-cli-domains.md), updates tickets 69, 70, 81, 84, 112, 115, 117 and 122, and amends [architecture-restructuring.md](architecture-restructuring.md), [spec §5.1, §5.4, §12.1, §14 and §17](spec.md), `WORKFLOW.md`, and [ADR 0015](../../docs/adr/0015-preferred-self-hosted-ci-with-hosted-exceptions.md).

This file records how André ordered the four architecture tickets, with every question and every option offered, verbatim, the facts checked on `main` at `79a91790`, and what the agents chose without him.

## Decisions

AO1 was not a dialog: André asked for the scenarios, an agent compared three of them in a chat answer, and he replied in the chat. AO2 to AO7 were dialogs with the options listed further down; for AO1 to AO7 the answer column holds what André wrote or the label he selected, verbatim. AO8 was one of three questions in one written message on 2026-12-23 without a prior reply; `spec/superman-v0-g6-moved-code` proposes Option 2A and takes effect upon André's explicit approval of that PR ([spec §9.3](spec.md), condition 6).

| # | Question | André's answer | Effect |
|---|---|---|---|
| AO1 | "what are the secarios for 72 before 70 and vice-versa" | "B: 72 → Step C → 70 -> 71" | Ticket 72 runs first, then Step C, then 70, then 71. This replaces 69 -> 70 -> 72 -> Step C -> 71 |
| AO2 | What should ticket 72 wait for? | "Only 15–20 (Recommended)" | The hold of 2026-12-16 (comment-policy C36, C37) covers only comment-policy tickets 15 to 20, which are resolved. Tickets 69 to 72 do not wait for the test burn-down tickets 24 to 33 |
| AO3 | What should ticket 72 do about critical case 5? | "Add a live guard (Recommended)" | Ticket 72 adds a check of the clone floors to `src/gates/stageQuality.ts` and points case 5 at it |
| AO4 | What should that guard refuse? | "Any change (Recommended)" | It refuses any difference from the base commit, in either direction. This corrects AO3's question, which had the direction wrong. Repositories with their own floors keep working |
| AO5 | Where should ticket 69 go? | "Alongside 72 (Recommended)" | Ticket 69 starts after this PR and the re-scope of the workaround ADRs, and must merge before 70 |
| AO6 | What should Step C wait for? | "PR sharding first (Recommended)" | Step C waits for tickets 102, 104 and 105 and for `spec/superman-v0-corpus-sharding-activate` |
| AO7 | May tickets other than burn-down tickets add a test of behavior the code already has? | "Yes, both cases (Recommended)" | Besides a burn-down ticket, a behavior ticket may add such a test if its text asks for it or if its new behavior needs a counterpart that shows what stays as it is, and a refactor ticket may add one if code it moves has a surviving mutant. The question came from ticket 72, and from tickets 111, 112, 69, 70 and 71. The test goes red once against a deliberately broken line of that code and green on the real code, the PR's description records both runs, and the broken line is never committed. For a critical case, the Stryker run of its declared fault counts as the red run. `WORKFLOW.md:49` and `:303` and spec §5.4 say so |
| AO8 | May ticket 71 be split into 8 tickets, with one PR each? | Proposed in `spec/superman-v0-g6-moved-code` (Option 2A, no prior dialog answer; takes effect upon André's explicit approval of that PR per [spec §9.3](spec.md) condition 6) | Ticket 71 becomes tickets 126 to 132 and 71, G6 does not change, and ticket 70 stays one ticket. Where no test can notice a mutant, each of the eight rewrites that code without changing what it does, or the file stays where it is; every other gap gets a test. An agent may propose to split ticket 70 or one of the eight further without a new question; that takes a spec PR, which André approves |

**AO1 (chat, 2026-12-21), the answer to his question that André then replied to, in full.**

> There are three realistic orders, because **Step C** can also go before or after 70. Step C is what switches G6's critical cases from the old twin to live code and deletes the twin. Until then, the tests 72 adds under `test/critical/` run only as normal tests.
>
> These hold in every order:
> - 70 waits for tickets 102 and 104, because they edit the same files.
> - 72 → Step C → 71 is fixed.
> - Only Step C forces a full mutation refresh.
>
> ## Scenarios
>
> | | A: 72 → 70 → Step C → 71 | B: 72 → Step C → 70 → 71 | C: 70 → 72 → Step C → 71 (current plan) |
> |---|---|---|---|
> | **When 72 can start** | After #195, its spec PRs and a rewrite | Same as A | After 102, 104, the ADR re-scope and every slice of 70 |
> | **Safety net while 70 splits the G6 code** | New critical tests, run as normal tests | Full G6 critical cases on live code | Existing tests only; critical cases still check the twin |
> | **How long the twin lives** | Medium | Shortest | Longest |
> | **Limits on 70** | Must keep the code the critical cases anchor to in place | Same, and already enforced | None |
> | **Main risk** | 72 may overlap with 102 in `cli.ts` and `stageQuality.ts` | 70 waits for PR sharding, or Step C has to fit in one tight job | The biggest refactor runs with the weakest protection |
>
> ## What 72 first costs
> - **A smaller ticket:** it can only point critical cases at files 70 won't move, such as `gateRunner.ts`, `stageQuality.ts` and `exec.ts`. Seven of the eight cases can do that.
> - **One new guard:** case 5 (lowered clone floor) has no live check to test. Adding one to `stageQuality.ts` also closes that gap, and 72 is allowed to change behaviour.
> - **Paperwork:** remove `Blocked by: 70`, fix the stale line references, and open the Step A spec PR, which doesn't exist yet.
>
> ## What 70 first gains
> - The ticket's planned paths would exist, so the critical cases go straight to their final locations.
> - 72 needs less rewriting, though its stale items still need fixing.
>
> ## Recommendation
> **Start with 72, then choose between A and B when 104 lands:**
> - If PR sharding is active by then, take **B**. It's the safest, because 70 would run with live critical cases.
> - If not, take **A**, so 70 isn't stuck waiting for Step C.
>
> I'd only pick C if you want 72 to stay as written and don't mind the twin living longer. Its main cost is that 72 sits idle behind 102, 104 and 70, when most of it doesn't depend on them.

His answer, verbatim: "B: 72 → Step C → 70 -> 71"

**AO2 (dialog "Hold on 72", 2026-12-21), the question in full and the options as shown.** "You chose 72 → Step C → 70 → 71. Tickets 69–72 are on hold until the comment burn-down is done. Decision C37 names only burn-down tickets 15–20, which are all merged. Decision C36 says "the burn-down tickets for the files they touch", which could also cover the newer test burn-downs 24–33 (all still unmerged). Ticket 72 edits test files owned by burn-downs 24, 26, 28, 31 and 33. What should 72 wait for?"

- "Only 15–20 (Recommended)": "The hold is over once the release PR merges, so 72 can start without waiting for the test burn-downs. Whichever merges second on a shared test file has to rebase. This fits your order best, because Step C and 70 both wait on 72."
- "Also its own test files": "72 also waits for burn-downs 24, 26, 28, 31 and 33. That avoids conflicts, but delays 72, Step C, 70 and 71 until those five have merged. 70 and 71 would wait for theirs too."
- "All of 24–33": "The whole test burn-down finishes before any of 69–72 starts. Cleanest history, longest delay."

Selection, verbatim: "Only 15–20 (Recommended)"

Note of 2026-12-22, not part of the dialog: test burn-down ticket 30 (`test/gate.stageQuality.test.ts`) overlaps with ticket 72 as well, because the clone-floor guard (AO3) needs tests in that file. The question did not list it. Ticket 72 does not wait for it either, and the PR that merges second rebases.

**AO3 (dialog "Clone floor", 2026-12-21), the question in full and the options as shown.** "Critical case 5 checks that a PR can't lower the duplication floor (50 tokens, 5 lines). Only the old Deno twin enforces that; the live G5 gate accepts any floor as long as .jscpd.json and bootstrap.json agree. Step C deletes the twin. What should ticket 72 do?"

- "Add a live guard (Recommended)": "Ticket 72 adds the check to stageQuality.ts and points case 5 at it, so the protection survives Step C. It has to refuse a lowered floor for superman without breaking other repositories that set their own floors, which an existing test allows."
- "Use the weaker check": "Point case 5 at the existing check that the two files agree. No new behaviour, but a PR lowering both would only be stopped by protected-path review and the forced baseline refresh. That check is also in a file 70 moves, so 70 would need an extra spec PR."

Selection, verbatim: "Add a live guard (Recommended)"

**Superseded by AO4 on what the guard refuses.** This question described the direction wrongly: it is a raised floor that hides clones. The quote stays as asked. The decision to add a live guard stands.

**AO4 (second dialog "Clone floor", 2026-12-22), the question in full and the options as shown.** "Correction to my earlier clone-floor question: I had the direction wrong. Raising the floor (now 50 tokens, 5 lines) is what hides clones; lowering it reports more. The old twin refuses any change in either direction, and live G5 refuses neither. What should ticket 72's new guard refuse?"

- "Any change (Recommended)": "Compares the PR's floors with its base commit and refuses any difference, as strict as the twin. Repositories with their own floors keep working as long as they don't change them. The floors then stay fixed until you add a rule for approved changes."
- "Only a raised floor": "Blocks the direction that hides clones and still allows a stricter floor. This is looser than the twin, and critical case 5 would need new wording, because it currently tests a lowered floor."
- "Only a lowered floor": "What my earlier question described. It keeps case 5's wording but lets through the change that actually weakens the gate."

Selection, verbatim: "Any change (Recommended)"

**AO5 (dialog "Ticket 69", 2026-12-22), the question in full and the options as shown.** "Your order (72 → Step C → 70 → 71) leaves out ticket 69, the core kernel extraction. Ticket 70 can't finish without it, because only 69 removes the import from src/affected/tsResolve.ts into src/gates. Where should 69 go?"

- "Alongside 72 (Recommended)": "69 starts once the release PR and the PR updating the WRK records have merged, and runs while Step C waits. It overlaps little with 72, and 70 can start sooner. It still may not move the six files the twin's tests use, which the ticket already says."
- "After Step C, before 70": "One ticket at a time: 72 → Step C → 69 → 70 → 71. The limits on the six files are gone by then, but all of 69's work is added to the wait before 70."

Selection, verbatim: "Alongside 72 (Recommended)"

Note of 2026-12-22, not part of the dialog: the agents then split ticket 69 into three, 111 -> 112 -> 69, because its G6 run might not fit one PR. The question spoke of one ticket. All three run alongside 72 and merge before 70. Tickets 111 and 112 do not wait for the PR updating the WRK records, because they make no statement in one false. The split needs André's acceptance ([architecture-restructuring.md](architecture-restructuring.md) §9.1, choice 18).

**AO6 (dialog "Step C", 2026-12-22), the question in full and the options as shown.** "Step C forces one full mutation refresh with a 270-minute limit. The only measured run of this size failed at about 247 minutes, during its first timeout replay. That replay problem has since been fixed, but no full run has passed yet. After #195 and 72, I estimate about 12 minutes to spare. What should Step C wait for?"

- "PR sharding first (Recommended)": "Step C waits until tickets 102, 104 and 105 have merged and sharding is switched on, so the refresh is split across jobs. It's the safest for time, but Step C, 70 and 71 wait for it. 70 has to wait for 102 anyway."
- "Trial run after 72": "Run one full refresh on the merged 72 code first. If it passes with enough time left, Step C goes ahead without sharding; if not, it waits. This could be faster, but costs a runner for up to 5 hours."

Selection, verbatim: "PR sharding first (Recommended)"

**AO7 (dialog "Test rule", 2026-12-22), the question in full and the options as shown.** "May tickets other than burn-down tickets add a test of behavior the code already has? Today only burn-down tickets may (comment-policy C35). Case (a): a behavior ticket pins what has to stay as it is; ticket 72 does that. Case (b): a refactor ticket moves code in which a mutant survives; by a preliminary count that happens in ticket 112. The conditions of C35 would stay: the test fails once against a deliberately broken line, the PR body records both runs, and the broken line is never committed."

- "Yes, both cases (Recommended)": "The rule becomes: Besides a burn-down ticket (C35), a behavior ticket may add such a test if its text asks for it or if its new behavior needs a counterpart that shows what stays as it is, and a refactor ticket may add one if code it moves has a surviving mutant. For a critical case, the Stryker run of its declared fault counts as the red run. This is wide: it opens such tests to practically every behavior ticket, and the conditions of C35 are the limit. Ticket 72 can merge with its tests, and tickets 111, 112, 69, 70 and 71 may add tests for survivors."
- "Only behavior tickets": "The rule becomes: Besides a burn-down ticket (C35), a behavior ticket may add such a test if its text asks for it or if its new behavior needs a counterpart that shows what stays as it is. For a critical case, the Stryker run of its declared fault counts as the red run. For behavior tickets this is as wide as the first option, and ticket 72 can merge with its tests. Refactor tickets add no test and stop at a surviving mutant. If G6 confirms the count for ticket 112, it stops, and 69, Step C, 113, 70 and 71 stop with it."
- "No, only burn-down tickets": "The rule stays as it is. Ticket 72 cannot merge as written: it becomes blocked until a new spec PR cuts it or says how its tests come in another way, and Step C, 113, 70 and 71 wait for that too. Refactor tickets stop at a surviving mutant, as in the second option. If the rule covers counterparts, this holds for every behavior ticket that adds a refusal or a command. Choice 14 of the release PR then names only ticket 111 as ready."

Selection, verbatim: "Yes, both cases (Recommended)"

**The count of surviving mutants behind this question, as of 2026-12-22.** It is preliminary, made on `79a91790` with a separate mutation runner and not with Stryker: today's tests leave 10 of the 1,396 mutants of tickets 111, 112 and 69 alive, all in 112. The files of tickets 70 and 71 are not measured.

**AO8 (one of three questions in a written message, 2026-12-23, 07:28 CET), the question in full with its options.** The questions about PR sharding and about tickets 124 and 125 stood beside it in the same message. The question was first asked at 06:43 CET, corrected at 07:06 CET, and replaced by this text at 07:28 CET, all before any answer.

> **Question 2: May ticket 71 be split into 8 tickets, with one PR each?**
> Ticket 71 moves 99 source files into the planned folders. The mutation gate treats moved code as new and checks all of it. In one PR that takes 70 to 146 minutes, but the gate stops after 60.
>
> | Ticket | Contents | Gate in CI (locally about 10 min more) | To do besides the move |
> |---|---|---|---|
> | 1 | basics, Git, GitHub access, starting tools | 8 to 18 min | 78 gaps |
> | 2 | configuration, receipts, path rules | 12 to 25 min | 5 gaps |
> | 3 | quality record, ratchet, coverage rules, schema | 19 to 39 min | 41 gaps; ticket 124 closes 29 of them, if you approve it. No test can notice the other 12 |
> | 4 | comment gate, skills | 10 to 21 min | |
> | 5 | affected files: TypeScript, monorepos, Haskell, C# | 12 to 26 min | |
> | 6 | affected files: Python, Rust, Elixir | 16 to 33 min | 7 planted bugs in one file only slow it down, and ordinary tests cannot notice that: rewrite that code, or the file stays where it is |
> | 7 | merge-ready, audit | 18 to 39 min | |
> | 8 | ticket commands, init, doctor, command line | 10 to 22 min | 84 gaps; 1 planted bug causes an endless loop: rewrite that loop |
>
> A "gap" is a planted bug that no test notices today. Each ticket closes its gaps with new tests; one test can catch several. Where no test can notice the bug, the ticket rewrites that code without changing what it does, or the file stays where it is. So far we know of 12 such bugs, all in ticket 3; in tickets 1, 2 and 8 nobody has checked yet.
>
> The gate itself stays as it is. Only the spec's text changes: it still says 50 minutes where the code uses 60, and the PR corrects that. 87 approved exceptions end with the move, because they belong to the old path; that code is rewritten or its file stays, as already planned. Ticket 70 stays one ticket (20 to 42 minutes).
>
> **2A. Split into 8 (recommended).** If ticket 70 or one of the 8 is still too slow, the agent may split it further without a new question; you still approve that PR.
>
> **2B. Split into 8, but ask me before splitting further.**
>
> **2C. Cut it differently:** tell me how. Six would also work.
>
> The price: 8 PRs instead of one, and old and new folders side by side until the last one. I do not recommend one large PR with a higher limit: every other merge would restart its run of 1 to 2.5 hours.

No answer had been given in that thread when `spec/superman-v0-g6-moved-code` was opened: the PR proposes Option 2A ("Split into 8") together with the agent's choices in [architecture-restructuring.md](architecture-restructuring.md) §9.2 and takes effect upon André's explicit approval of that PR under [spec §9.3](spec.md) condition 6.

**What was compared for AO8**, with the numbers of a full trial on `6624b93c` ([architecture-restructuring.md](architecture-restructuring.md) §5.4 says how they are calculated):

- **Split into eight.** Each run takes 8 to 39 minutes in CI. The price is eight pull requests, each with its own CI run and two reviews, and a layout that is half old and half new in between.
- **One pull request, measured in shards.** It needs new code in the gate, a ticket for it, and a change of the CI workflow. The local full gate would still not fit, because G6 runs there in one process. Every other merge restarts the whole run.
- **One pull request with a higher limit.** It needs little code, but the limit would have to exceed 150 minutes, would hold for every other pull request too, and every other merge restarts a run of 1 to 2.5 hours.
- **Six tickets instead of eight.** They would fit as well, but one of them would join two parts that have nothing in common, and another the two parts with most of the dispositions.

## Facts checked at `79a91790`

Line numbers in this section are those of that commit. Later merges shift them.

- **AO2.** Comment-policy tickets 15 to 20 read `Status: resolved`. Tickets 69 and 72 still share test files with the test burn-down; the PR that merges second rebases.
- **AO3, AO4.** The Deno twin, `.superman/deno-bootstrap/`, compares the floors with fixed values. G5 (`runStageG5`, `src/gates/stageQuality.ts:1133`) only checks that `.jscpd.json` and `.superman/ci/bootstrap.json` agree. `test/gate.stageQuality.test.ts:3005-3029` runs a repository with floors 75 and 8, so the guard compares with the base commit, not with fixed values.
- **AO5.** `src/affected/tsResolve.ts:2` imports `src/gates/effectiveConfig.ts`. Ticket 70 asks for zero imports from `src/affected/` into `src/gates/`, and this one goes with ticket 112, the second part of what was ticket 69.
- **AO6.** The limits are 270 minutes for Stryker and 300 for the job (`src/gates/stageMutation.ts:197-198`). The run the question refers to is 50658491704 on PR #151, with 90,766 mutants. The estimate of 12 minutes to spare scales that run's time with the size of `src/`; nobody measured it.
- **AO1.** Before Step C, `.superman/ci/critical-campaign.json` points at the twin, so the tests that ticket 72 adds run as ordinary tests. A `ticket/*` PR may not change that file and a `spec/*` PR may not change `src/` or `test/`, so text that the campaign anchors cannot move in one PR. Tickets 111, 112, 69, 70, 71, 104 and 113 therefore leave it in place.
- **After these checks.** Ticket 102 has merged (PR #197). At `d1cca515`, of the three PR-sharding tickets, Step C still waits for 104 and 105 (AO6), and ticket 70 for 104 (the comparison that AO1 answers; choice 11 in [architecture-restructuring.md](architecture-restructuring.md) §9.1).

## What the agents wrote and André did not

The full list is in [architecture-restructuring.md](architecture-restructuring.md) §9.1, and the PR body repeats it for André's acceptance. For AO8 the list is in §9.2 there.

This order amends comment-policy C37. Its release PR, the one PR whose merge ends the hold on tickets 69 to 72, was to set ticket 69 to `ready-for-agent`. That PR is `spec/superman-v0-architecture-resume`, and it now sets tickets 72 and 111. The matching edits in `.scratch/comment-policy/` need their own PR, `spec/comment-policy-architecture-order`, because a `spec/superman-v0-*` branch may not change that spec. It does not exist yet.
