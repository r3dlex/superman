# 01: Record persist-mode findings for a later Gate 1 amendment

**What to record:** One ticket that a later Gate 1 persist spec amendment can be written from. It holds André's decisions, the proposed design, the conflicts with current Superman rules, the rule changes that would be needed, the decisions still open, and the proposed skill draft and mandate form as reference. This ticket does not implement persist, does not amend the v0 spec, and does not authorize a persist run.

**Blocked by:** spec/persist-gate1

**Status:** blocked

**Kind:** knowledge

**Protected-path follow-up:** None. The blocker `spec/persist-gate1` writes the persist spec after André settles the open decisions. That later spec-kind PR also updates this ticket's `Status:` line, because a merged `spec/persist-gate1` satisfies the blocker and a remaining `blocked` status would then disagree with derived readiness.

This ticket is a findings record. `Kind: knowledge` keeps a later ticket PR from treating persist as product behavior. `Status: blocked` with the unsatisfied selector `spec/persist-gate1` keeps `superman next` and `superman claim` from starting persist work while the open decisions remain. `post-v0` is the wrong status: André decided persist need not wait for v0. `ready-for-agent` would let an agent pick the ticket up.

Citations below were checked against `main` at `d9f3638b` on 2027-01-01, after this branch was merged with main. PRs #335, #336 and #338 added §14 ticket rows 185 and 186 after every cited line, and edited earlier spec lines in place, so every cited line still matches. An earlier check used `7e5948b6`. PR #329 edited spec line 333 in place and left the line count unchanged. PR #324 added the regression-test kind and one bullet in §5.4, moving every cited spec line after line 542 up by one. PR #325 then inserted three lines after line 327, two G11 fallback dependency-audit lines after the G11 delegation-source amendment, and two Deno replay lines after the behavior-replay steps and the unimplemented-report paragraph, before the `Normal TDD` paragraph, so cited spec lines after line 327 moved up by three and after line 542 by eight in total across both PRs. PR #325 also added §14 ticket rows and the Deno-only fixture seams after every cited line; PR #323 changed only `superman.config.json` and `wiki/log.md`. Earlier PR #321 added §14 rows before old line 1728 without moving any cited line, following PR #317's two-line shift after line 499 and PR #318's earlier two-line shift before old line 391. The design review that this ticket records was written against `dbf5c26` on 2026-12-27. Drift is listed under *Citation check against current main*.

## What André decided

These are André's decisions, as recorded on the persist design review updated 2026-12-28. They are not yet written into a persist spec.

| Topic | André's decision |
| --- | --- |
| Scope | One or more tickets through plan, Gate 1, ship, approve and merge. A run may cover only some of these steps. |
| Gates | No mandatory gate is skipped. A plan goes through Gate 1, and approve and merge need every applicable gate, including pre-pr. |
| Autonomy | Chosen by the human: fully autonomous, human-on-the-loop, human-in-the-loop or hybrid. In autonomous operation the agent iterates, changes strategy, splits work and decides on its own, within Superman's rules. |
| Mandate | By default the mandate delegates all planning decisions: grilling answers, test seams, ticket breakdown, brought-ticket approval and the agent's choices list. At launch the human can keep some of them or not hand over full control. |
| Human input | In autonomous operation it is not expected. If it comes, it can guide the run. |
| Merging | Through the review identity `glenn-the-frog`, the only identity an agent may merge with on `r3dlex/superman`. |
| Deadline | Soft for the trial. A hard deadline can come later. |
| Caps | Per-run caps for time and tickets, and a choice of whether PRs stay open or merge. |
| Review | Independent, zero-trust automated review is the basis for approval in autonomous operation. The reviewer is a subagent that only reviews and has no access to earlier context. |
| Timing | No need to wait for v0. |

André also asked for this ticket: record the persist findings so a later Gate 1 spec amendment can be written from them. He described persist as a new command, so the findings live under `.scratch/persist/` rather than in the v0 backlog.

## What is only proposed

Everything in this section is a design proposal from the review. None of it is accepted Superman behavior, and none of it is André's decision unless the table above already records it.

### Placement

The review recommends a separate `persist` overlay skill, because `ship` starts after Gate 1 and persist sequences plan, Gate 1, ship, approve and merge. A section of `ship` would avoid a sixth overlay name, but `ship`'s precondition is a merged spec, and its spare lines are shared with other pending updates.

The proposed skill budget is 80 lines, raising the overlay total from 470 to 550. ADR 0007, SUP-004 and spec §5.6 currently allow five overlay names and 470 lines. A sixth name needs an observed unmet failure and Gate 1. `src/release-tree.ts` has its own list of allowed overlay names.

If André wants to stay at five names, persist could take the slot of the unbuilt optional `plan-critic` and keep its critic step. The review does not recommend that by default, because it would drop `plan-critic` for interactive planning.

Landing a new name runs into the known G4 and G7 blocker: spec PRs cannot edit `skills/**`, and ticket PRs cannot register a skill in `superman.config.json`. The persist spec PR would have to settle that the same way `wiki-ingest` does.

### Proposed loop

Persist would drive one or more tickets through plan, Gate 1, ship, approve and merge. It could start at any of those steps and loop between them, but every gate's prerequisites would still apply. At launch André would pick an autonomy mode and authorize the run with a mandate. In autonomous operation, approval would rest on an independent automated review.

A run would start only from a session the user started, never from a schedule. It would run `superman doctor` and require exit `0`. The mandate in force would come from a register on GitHub, following the standing-acceptance pattern. Words typed into a session would not count.

The proposed ledger lives under the Git common directory, holds pointers and decisions only, is never committed, and is never gate evidence. On resume, the run re-reads the register, tickets, branches, worktrees and PRs before trusting the ledger.

Each step would go to a fresh built-in subagent with no inherited conversation. User-invoked skills would be read from their installed `SKILL.md` files, because those skills cannot be invoked by the model.

### Autonomy modes (proposed)

| Mode | How it would run | Planning decisions |
| --- | --- | --- |
| Fully autonomous | Runs alone and reports at the end. | The agent decides the delegated ones and records them as agent choices. Any the human kept wait. |
| Human-on-the-loop | The human supervises and can intervene. The run reports decisions and merges as they happen and does not wait. | As in fully autonomous, reported at once. The human can correct a delegated decision afterwards. |
| Human-in-the-loop | The run waits for the human at defined points. | The human decides all of them, as `WORKFLOW.md` and condition 6 require today. |
| Hybrid | A different mode per phase or per risk. | Follows the mode of that phase or risk. |

The human could always move to a less autonomous mode. Moving to a more autonomous one would be allowed only up to the mandate's limit.

### Outer boundary (proposed)

A mandate would let one agent plan, approve and merge its own work. Spec §9.1 names an agent approving its own work as the first threat. The review therefore proposes a fixed outer boundary:

- A run never weakens a gate, even though a standing acceptance may today.
- A run's spec PRs change only the named spec's `.scratch/<slug>/` files. No protected paths, ADRs, Archgate rules, `WORKFLOW.md` or agent configuration.
- A run never changes who approves or merges, the identity settings, or the persist rules.
- A run cannot widen its mandate, extend its end or raise its caps.
- Ticket PRs do not touch gate or checker code such as `src/gates/` and `src/merge-ready.ts`.
- The boundary lives in the spec, not in the mandate, and `merge-ready` run from clean `main` enforces the parts it can check.

This boundary would still be a rule the agent follows, backed by checks that run on the same machine. Spec §4 says the review identity's fence is not enforced by any identity.

### Independent review (proposed)

Most of the proposed review already exists as spec §9.3 condition 2. The review proposes these additions for autonomous operation:

- The review becomes the basis for approval, so it also checks that the mandate covers the PR and that the outer boundary holds.
- The brief comes from a fixed template in the skill, because today the authoring session writes the reviewers' prompt.
- Reviewers are read-only and receive the gate receipts and CI results explicitly.
- A different model from the author's is preferred, and the approval records which model reviewed.
- Every finding gets a recorded outcome, including low ones. Medium stays the blocking bar.

### Caps and deadline (proposed defaults, not André's numbers)

| Limit | Proposed default |
| --- | --- |
| Time | 2 hours; at most 8 hours |
| Tickets per run | 5 |
| Replans per run | 2 |
| Open PRs awaiting review | 3 |
| Spend | Set per run where the harness can enforce it |
| Failures | `ship`'s 3 per gate, then park or replan |
| Concurrency | 1 step at a time |

The review states that these numbers are suggestions. André decided that there are per-run caps and that the trial deadline is soft; he did not decide these defaults.

### Order and splitting (proposed)

A run could start at ship for tickets that already passed Gate 1, or at approve for a PR that is already open. A run that plans would take that plan to Gate 1. Splitting work would mean a new plan and a new Gate 1 spec PR on a `spec/<slug>-<lane>` branch. A ticket PR can only change its own `Status:` line, or add its own brought ticket when the base holds no ticket with that number; other new tickets cannot be added there.

## Conflicts with current Superman rules

Under today's rules, a fully autonomous run that also follows every Superman rule is impossible once planning is involved. The citations are current `main` at `d9f3638b`.

| Conflict | Current rule | Status |
| --- | --- | --- |
| Grilling answers | `WORKFLOW.md:50` and `WORKFLOW.md:300`: André decides his grilling answers and confirms the shared understanding and the size. | Human act |
| Test seams | `WORKFLOW.md:50` and `WORKFLOW.md:302`: André confirms `to-spec`'s test seams. Spec §6.3 (`:1007`) calls the seam check a human-in-the-loop point. | Human act |
| Ticket breakdown | `WORKFLOW.md:50` and `WORKFLOW.md:302`: André approves `to-tickets`' breakdown. A standing acceptance can already cover a breakdown the PR's list names (spec `:1301`). | Partly covered |
| Brought-ticket approval | `WORKFLOW.md:195` and `WORKFLOW.md:301`: a bugfix or small change request that adds its own ticket waits for André's approval. The standing acceptance leaves this with André (spec `:1301`). | Human act |
| Condition 6, André's named acts | Spec `:1295`–`:1299`: any act the spec or `WORKFLOW.md` gives André by name must be recorded, and every list of the agent's choices needs his dialog or approval. No tool checks this. | Human act |
| Standing acceptance (AM22–AM24) | Spec `:1301`–`:1315`: covers the choices list and a named breakdown, but only for tickets, branches or PRs named one by one. Tickets a run creates later cannot be named in advance. It also covers weakened gates (`:1308`). Decisions AM22–AM24 are in `.scratch/superman-v0/agent-merge-decisions.md:50`–`:52`. | Too narrow |
| Gate 1 spec PRs | Spec `:1289`: agent merge covers every PR kind, spec PRs included. What blocks an autonomous Gate 1 is condition 6, not the PR kind. | Allowed in kind |
| Scheduled sessions | Spec `:1319` and `skills/ship/SKILL.md:82`: a scheduled session never acts as the review identity. A persist run that merges must be started by the user. | Constraint |
| Three-failure stop | `skills/ship/SKILL.md:90` and spec `:967`: the same gate failing three times in a row stops the work. `WORKFLOW.md:443` says retrying until green is not a repair. | Constraint |
| Rule conflicts | `skills/ship/SKILL.md:37` and `:91`: a conflicting rule is recorded under Rule conflict for a separate spec PR, and gates are never waived or lowered. | Constraint |
| Unmanaged persistent processes | Spec `:46` and `:76` exclude unmanaged persistent processes such as ralph loops. A bounded, user-started session is closer to the allowed session-scoped work, but the spec should say so. | Clarify |
| `implement-spec` ban | Spec `:675`, `WORKFLOW.md:33` and `src/skills-policy.ts:18`. One ticket stays one PR, so persist keeps this ban. | Kept |
| Human comments on a PR | Spec `:1299` and `:1311`: any review or comment from André's account on a PR sends it to a dialog. Guidance left on a PR would stall that PR. | Conflict |
| Opening a spec PR | `superman pr open` only accepts ticket branches (`src/pr.ts:272`–`:287`). No CLI command opens a spec PR as the agent identity. | Gap |
| Overlay budget | ADR 0007, SUP-004, spec `:13`, `:678` and `src/release-tree.ts:30` allow five overlay names and 470 lines. A sixth needs an observed unmet failure and Gate 1. | Gate 1 |
| Landing a new skill name | Spec `:685`: spec PRs cannot edit `skills/**`, and ticket PRs cannot register a skill in `superman.config.json`. | Gate 1 |
| Self-approval threat | Spec §9.1 (`:1237`) names an agent approving its own work as the first threat. ADR 0001 records the remaining identity split. | Risk |
| Review identity fence | Spec `:72`: the review identity's fence is a rule an agent follows; no identity enforces it. | Risk |
| G4 protected paths | Spec `:477` and `superman.config.json` `paths.protected` cover `.archgate/**`, `docs/adr/**`, CI workflows and gate configs. Ticket PRs are refused those paths (`src/gates/pathPolicy.ts:475`). `AGENTS.md`, `WORKFLOW.md` and `docs/agents/**` are not in that protected list. | Risk |

A persist run that follows every current rule cannot decide grilling answers, test seams, ticket breakdown or brought-ticket approval. Condition 6 then blocks an agent merge of those PRs. The standing acceptance is too narrow to cover tickets a run creates later.

## Rule changes a later Gate 1 amendment would need

These are proposed changes. They are not made by this PR. Because they would narrow acts reserved for André, that later spec PR itself needs his dialog or approval (spec `:1309`).

1. Spec §9.3 condition 6: add the persist mandate as a way to record André's acts for grilling answers, test seams, ticket breakdown, brought-ticket approval and the agent's choices, scoped to one spec slug with caps and an end. All five are delegated by default, and André can keep any of them at launch. His recorded act on a kept decision must not by itself send a mandate-covered PR to a dialog.
2. Spec §9.3: add the outer boundary for mandate-covered PRs, including no weakened gates.
3. Spec §9.3 condition 2: add the fixed review brief, read-only reviewers, gate receipts as input, the recorded reviewer model, and a recorded outcome for every finding.
4. `WORKFLOW.md:50`, `:195` and `:300`–`:302`: say that a mandate in force stands in for the acts it delegates during a persist run, and that kept acts stay André's.
5. Spec §6: add a persist outline with the four autonomy modes and the rules for switching between them. Spec §7: show the persist loop.
6. Spec §3: state that a bounded, user-started persist session is not an unmanaged persistent process.
7. Spec §5.6, ADR 0007 and SUP-004: add persist with an 80-line budget and raise the total to 550, and settle how a new overlay name lands.
8. Spec §5.2: let `superman pr open` open spec PRs, and have `merge-ready` check the mandate and the boundary.
9. `docs/agents/review-identity.md`: the mandate register and record form. `GLOSSARY.md`: define persist, mandate and the autonomy modes.
10. `skills/ship/SKILL.md`: allow persist to skip the choices dialog and to resume its own claim.

After that spec PR, a ticket PR would carry the CLI changes and tests, and a `chore/skills-*` PR would carry the skill files. Pocock's skills stay unedited; the spec would say how their user questions are answered under a mandate.

## Decisions still open

These are not decided. A later Gate 1 amendment cannot treat them as settled.

1. Is the outer boundary right, in particular no weakened gates and no protected paths inside a run?
2. Separate persist skill as a sixth overlay name, or take over the unbuilt `plan-critic` slot?
3. Should a comment from André on a PR keep holding that PR, or count as guidance during a persist run?
4. Should a different reviewer model be required, or only preferred as proposed?
5. Should medium stay the blocking severity, with every low finding given a recorded outcome?
6. Which autonomy mode is the default when none is named, and are the proposed caps right?

The review also left these as proposed rather than decided: the 80-line persist budget, the 2 h / 8 h time defaults, the ticket, replan and open-PR caps, the ledger path, and the exact skill text below.

## Citation check against current main

Checked on 2027-01-01 against `main` at `d9f3638b`, after this branch was merged with main. An earlier check used `7e5948b6`; before that `0f0e9a04`, `41be3224`, `8474d7bd`, `60e2e384`, `d39443c`, and the first recording used `eb4bb27`. PRs #289 and #296 moved spec line numbers and the installation-coverage rule; PR #318 inserted two lines before old line 391, moving every spec line reference at or after old line 391 up by two; PR #317 inserted two lines after line 499, moving every spec line reference after line 499 up by two more; PR #321 added §14 rows before old line 1728, after every cited line. PR #324 added the regression-test kind and inserted one bullet in §5.4, moving every cited spec line after line 542 up by one; PR #325 inserted three lines after line 327 (moving the G4 row from `:474` to `:477`) and four more lines in §5.4 (two G11 fallback dependency-audit lines, and two Deno replay lines after the behavior-replay steps and unimplemented-report paragraph and before the `Normal TDD` paragraph), moving every cited spec line after line 542 up by eight in total across both PRs; its §14 rows and Deno-only seams follow every cited line. PR #329 then edited spec line 333 in place and left the line count unchanged. PRs #335, #336 and #338 then edited earlier spec lines in place and added §14 rows 185 and 186 after every cited line, so the current `d9f3638b` cited line numbers are unchanged. These drifted or went stale after the review's `dbf5c26` snapshot:

| Review citation | Current main |
| --- | --- |
| Spec `:1324` for the PR #197 dialog record | Spec `:1342`. |
| Spec line 1466 for §12.1 harness plugins | Spec `:1484` is the §12.1 heading. |
| Spec `:468`, `:647`, `:659`, `:662`, `:669`, `:951`, `:991`, `:1221`, `:1253`, `:1273`, `:1275`, `:1279`–`:1285`, `:1292`, `:1293`, `:1295`, `:1303`, `:1317` | Those review lines moved. Current lines are `:477`, `:663`, `:675`, `:678`, `:685`, `:967`, `:1007`, `:1237`, `:1269`, `:1289`, `:1291`, `:1295`–`:1301`, `:1308`, `:1309`, `:1311`, `:1319`, `:1335`. |
| `src/gates/pathPolicy.ts` line 421 for G4 protected paths | That line is blank on current main. Ticket-PR protected-path refusal is `:475`. Spec G4 row is `:477`. The protected glob list is `superman.config.json` `paths.protected`. |
| `src/gates/stageQuality.ts` line 501 for uncommitted-tree / evaluated commit | That line is now `src/gates/stageQuality.ts:507` (`captureStatusSnapshot`). The review's claim that tests on an uncommitted tree prove nothing about HEAD remains a design note; this ticket does not re-cite that drifted line as evidence. |
| PR #288: `doctor`, `claim` and `pr open` refuse because the App installation covers 12 repositories | PR #288 merged as `974bd16` and declared the twelve-repository list. PR #296 then superseded that declaration: spec `:1333` now requires only that the installation covers `forge.repo`, and says `identity.agent.app` has no repository list. `superman.config.json` on this main still carries the thirteen-repository `repos` array after PR #323 added its thirteenth entry; ticket 165 is the follow-up that removes legacy `repos` schema acceptance. The review's refusal is no longer current. PR #292, which declared `actions: write`, closed without merging. |
| Review snapshot of open PRs #288, #279, #290, #289, #262 | #288, #289, #290, #291, #295, #296, #307, #327, #329, #330, #331, #332, #335, #336 and #338 have merged. #292 closed without merging. Still open at this check, besides this PR: #262, #279, #294, #298, #306, #319, #320, #322, #326, #328, #333, #334. |

Unchanged citations used above include `WORKFLOW.md:33`, `:50`, `:195`, `:300`–`:302`, `:443`; spec `:13`, `:46`, `:72`, `:76`; `skills/ship/SKILL.md:37`, `:82`, `:90`, `:91`; `src/pr.ts:272`–`:287`; `src/skills-policy.ts:18`; `src/release-tree.ts:30`; ADR 0007; SUP-004.

## Proposed `skills/persist/SKILL.md` (reference only)

This draft assumes the rule changes above have merged. It is not installed, not accepted, and not to be copied into `skills/` by this PR. The review counted 67 lines. The review brief would sit in a companion file, `skills/persist/review-brief.md`, so the authoring session does not write it.

```markdown
---
name: persist
description: Run one or more tickets through plan, Gate 1, ship, approve and merge under a mandate André posted.
disable-model-invocation: true
---

# Persist

**Precedence:** `superman` CLI output, CI receipts, the spec and `WORKFLOW.md` override this file. Persist sequences Superman's workflow; it replaces none of its skills and waives no gate.

## 1. Launch

- Start only from a session the user started. Never from a schedule.
- Run `superman doctor` and require exit `0`.
- Take the autonomy mode the user names: `autonomous`, `on-the-loop`, `in-the-loop`, or `hybrid` (a mode per phase or risk). Ask once if none is named.
- Read the mandate in force from the register (spec §9.3). Outside `in-the-loop`, stop if none is in force or it is unclear. The mode may not be more autonomous than the mandate allows.
- The mandate delegates every planning decision by default: grilling answers, test seams, ticket breakdown, brought-ticket approval and the agent's choices. At launch the user may keep any of them.
- Record the run setup in the ledger: steps allowed (plan, gate1, ship, merge), deadline (default 2 h, at most 8 h), ticket cap (default 5), open-PR cap (default 3), replan cap (default 2). The setup may narrow the mandate, never widen it.
- Ledger: `$(git rev-parse --path-format=absolute --git-common-dir)/superman/persist/<run>.md`. Pointers and decisions only, secrets redacted, never committed, never gate evidence.
- On resume, re-read the register, tickets, branches, worktrees and PRs before trusting the ledger.

## 2. Loop

- Before each step, check the clock, the caps and the register. `git fetch origin` and pick the next step whose prerequisites hold on merged-base state.
- Give each step to a fresh built-in subagent with no inherited conversation (Codex: `fork_turns: none`). Pass it the mandate, the ticket or spec, and the decisions so far.
- Read user-invoked skills from their installed `SKILL.md` files.

## 3. Steps

- **Plan:** run `grill-with-docs`, `to-spec` and `to-tickets` on a `spec/<slug>` or `spec/<slug>-<lane>` branch. Settle their user questions by the mode in section 6. Have a fresh read-only critic challenge the plan, at most two rounds. A plan always continues to Gate 1.
- **Gate 1:** open the spec PR as the agent identity, run the gates it needs, and take it through approve and merge below. No ticket from that plan ships before the spec PR is on `origin/<baseBranch>`.
- **Ship:** follow `ship` sections 1–7 for one eligible ticket of the mandate's spec. Skip the choices dialog unless the mode is `in-the-loop` or the user kept that decision.
- **Approve and merge:** only when the setup allows merge and every spec §9.3 condition holds on the exact head: required pre-pr, green CI on the current base, both independent `code-review` axes approving, the condition 6 record, and `superman merge-ready` exit `0` from clean `main`. Act as the review identity through its wrapper. Otherwise leave the PR open.
- **Review:** each axis is a fresh, read-only subagent that only reviews. Use the fixed brief in `review-brief.md`: diff, spec and ticket, standards, gate receipts, mandate, prior findings and answers. Never the authoring thread or the author's argument. Use a different model from the author's when one is available. Every finding is fixed, withdrawn or answered; `>= medium` findings must be closed.
- *Done when:* each step's own done condition holds.

## 4. Adapting

- On a red gate, read the receipt first. Use `diagnosing-bugs` for an unexpected red.
- Change strategy inside the same ticket and branch. After ship's three-failure stop, park the ticket or replan it.
- Split or reshape work only through a new plan and Gate 1 spec PR. Count it against the replan cap.
- On a rule conflict, record `## Rule conflict` and park the ticket. Do not change the rule.

## 5. Boundary

- Never weaken a gate, loosen a protected path, or change approval, merge, identity or persist rules.
- Never edit the mandate, the register's meaning, or this run's caps. Never add to the mandate's scope.
- Never record a dialog answer the user did not give. Never use André's account.
- No integration branch and no `implement-spec`. One ticket, one PR.
- No `git reset`, `git clean`, `git checkout --`, `git restore`, `git stash drop`, force push or history rewrite.

## 6. Autonomy mode and human input

- `autonomous`: decide delegated questions inside the mandate and record them as agent choices. Never wait.
- `on-the-loop`: decide as in `autonomous`, and report each decision and merge as it happens. Never wait.
- A decision the user kept waits for the user in every mode. Park that item and anything that depends on it, and continue other eligible work.
- `in-the-loop`: wait for the user at grilling answers, seams, breakdown, brought tickets and the choices dialog, as `WORKFLOW.md` says today.
- `hybrid`: apply the mode named for the current phase or risk.
- Take input that arrives in the session as guidance for the next step and log it. The user may switch to a less autonomous mode at any time, and to a more autonomous one only within the mandate.
- A stop from André ends the run at once and posts a stop notice on the register.
- Outside `in-the-loop`, anything from André's account on a PR holds that PR unless it is his recorded act on a kept decision. Leave a held PR open and continue with other work.

## 7. Wind down

- At the deadline, a cap, the end of the mandate, or when no step is eligible: start nothing new, allow a running command 10 minutes, and leave unfinished work uncommitted in its worktree.
- Report merged, open and parked PRs, decisions waiting for the user, each split, and every agent choice made under the mandate.
- *Done when:* the ledger shows a final state.
```

## Proposed mandate form (reference only)

This form is proposed. It is not a standing acceptance, and posting it is not authorized by this ticket. Only André would post a mandate, from his own account, on a register on GitHub.

```text
Persist mandate
Spec: <slug>
Goal: <one paragraph of what done looks like>
Autonomy: autonomous | on-the-loop | in-the-loop | hybrid
Steps: plan, gate1, ship, merge
Caps: 5 tickets, 2 replans, 3 open PRs
End: <date and time, UTC>
Delegated: all planning decisions (default): grilling answers, test seams, ticket breakdown, brought-ticket approval, agent's choices
Kept by André: none (default), or any of the above
```

## Done when

- This ticket, and the minimum `.scratch/persist/spec.md` the gates require, are on `main`.
- A later Gate 1 persist spec amendment can be written from this ticket without treating proposed design as accepted behavior.
- No persist skill, CLI command, mandate register or v0 spec amendment is introduced by this recording PR.

## Comments

- 2026-12-28: CI on `0805eda` failed only `bootstrap (ubuntu-24.04-arm)` with `G2: tests failed` and no named test. The same job's coverage suite passed 230 files, and the macos-15 and ubuntu-24.04 legs passed. The earlier head `8c9896c` ARM check passed. This note retriggers CI.
- 2026-12-30: CI on `1f5d02b` failed only `bootstrap (ubuntu-24.04)`: coverage Deno process tests hit the 20-minute timeout (`SIGKILL` / `ETIMEDOUT`) and printed no test names. The macos-15 and ubuntu-24.04-arm legs passed, and recent ubuntu-24.04 coverage on other PRs against current `main` finished inside the budget. This note retriggers CI.
