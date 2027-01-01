# superman workflows

**Status.** The `superman` CLI (`doctor`, `pr open`, `init`, `gate pre-commit`, `gate pre-pr|ci|nightly`, `next`, `claim`, `skills sync|lock|verify`, `merge-ready` and `audit`) and the overlay skills `ship` and `adr-rule` run, and the rest is specified. This PR, `spec/superman-v0-gate-ci`, switches protected CI from the Deno bootstrap in [Today's bootstrap](#todays-bootstrap--what-actually-runs) to `superman gate ci` / `superman gate nightly` (`src/main.ts`) on all three native legs plus `g6-slow`, with coverage moving to `src/main.ts gate coverage` (`src/gates/coverage/collector.ts`) in `spec/superman-v0-deno-bootstrap-retire-activate`, which retires the `.superman/deno-bootstrap/` twin.

**How to read this.** The command *contract* — exact flags, exit codes, what each command must refuse — lives in [spec §5.2](.scratch/superman-v0/spec.md#52-cli-commands) and is not repeated here. This document holds the operational map: **which command answers which question, in what order, and what its result does and does not prove.** Where a row here says "contract", the spec is the authority; where it says a number or a path, the repository is the authority and the environment wins.

Every command exits `0` (ok), `1` (a gate failed) or `2` (misconfigured or a tool error). Every gate command writes a [receipt](GLOSSARY.md), except the read-only planning command `gate slow-plan`, which writes no receipt (D26), and `gate coverage`, which writes one only after a measurement (spec §5.2). **Exception (2026-12-22; ticket 120):** stopped by a signal, superman exits with `130`, `143` or `129`, and a gate may then write no receipt.

## Matt skills first, then superman

André's rule (2026-11-08) for every implementation and activity in this repository.

**Until the `superman` CLI exists** — the Gate 1 preparation and the v0 build — each activity runs through the Matt Pocock skill that fits it, and each executed step's record names the skill invocation that ran it. A step with no fitting skill records why.

| Activity | Skill |
| --- | --- |
| A decision, a design question, a stress test | `grill-with-docs` (grilling and domain-modeling) |
| A spec amendment | `to-spec`, amending the existing spec in place |
| A backlog change | `to-tickets`, reconciling the existing ticket ids |
| An implementation slice | `implement`, which runs `tdd` and `code-review` |
| A red run or a bug | `diagnosing-bugs` |
| A review | `code-review`, from a fixed point that includes the work under review |
| A PR body | `pr` |
| A session or harness change | `handoff` |
| The skills' repository configuration | `setup-matt-pocock-skills` |

A fitting Matt skill outside this set runs too. The set superman delivers and pins is the one [spec §5.6](.scratch/superman-v0/spec.md#56-skills-installation-and-context-budget) names; growing it is a §5.6 decision.

The skills run configured for this repository: the tracker is `.scratch/<slug>/`, and the domain documents are [GLOSSARY.md](GLOSSARY.md) and [docs/adr/](docs/adr/). `setup-matt-pocock-skills` wrote that configuration into [AGENTS.md](AGENTS.md) and [docs/agents/](docs/agents/).

**Once `superman` exists**, every command runs through it. superman invokes the skills — `ship` runs `implement`, `tdd`, `code-review` and `pr`, and planning stays `grill-with-docs` → `to-spec` → `to-tickets` — and keeps their configuration current through `superman init` and `superman skills lock|sync|verify`.

**Authority stays with superman's rules.** A commit, push, publication, label or merge that a skill would make by default happens only where [the three flows](#the-three-flows) or the preparation record allow it. One ticket is one PR with one exact-head approval, so `implement-spec` stays outside the flow (spec §5.6). Upstream skill files stay byte-identical to the pin; this repository's configuration carries every adaptation.

## The three flows

Every piece of work follows one of three flows. Each flow shows today's form, run with Matt skills, and then its form with superman, which is specified, not implemented ([spec §5.2](.scratch/superman-v0/spec.md#52-cli-commands), §6.1 and §7). GitHub renders the diagrams; agents read their source and follow the numbered steps.

| The work | Flow |
| --- | --- |
| Changes nothing a user or the spec can observe: tool pins, CI, configs, documents, the skill lock, the wiki | [Chore](#chore) |
| Behaves differently from what the spec or a ticket already accepted | [Bugfix](#bugfix) |
| Changes the accepted behavior, new or different, or restructures code without changing behavior (a refactor) | [Change request](#change-request) |

When it is unclear which flow applies, run `grill-with-docs` first.

**Every flow keeps these rules.**

- **TDD is the only way to implement.** Every change to code, tests, config, workflows or policy goes red → green → refactor through `tdd`, directly or inside `implement`, with the red at the public seam that observes the change. Prose-only changes (records, WORKFLOW/README/GLOSSARY, ADR text) and evidence-only steps carry no red step. A test of behavior the code already has goes red against a deliberately broken line of that code and green on the real code; the PR's description records both runs, and the broken line is never committed (2026-12-14, comment-policy C35). Besides a burn-down ticket (C35), a behavior ticket may add such a test if its text asks for it or if its new behavior needs a counterpart that shows what stays as it is, and a refactor ticket may add one if code it moves has a surviving mutant (for v0 tickets 126–132 and 71 only, also for the other surviving mutants of a file that stays in place under [architecture-restructuring.md](.scratch/superman-v0/architecture-restructuring.md) §5.2 step 2(b); see its §5.4 rule 4 and §9.2 choice 4, `spec/superman-v0-g6-moved-code`). For a critical case, the Stryker run of its declared fault counts as the red run (2026-12-22, v0 AO7). A test-only ticket whose purpose is locking in behavior the code already has is declared `Kind: regression-test` at Gate 1 (spec §5.4): its PR changes only test or test-support files, its own Status line and `wiki/log.md` for its required entry, its G9 is `n/a (regression-test ticket)`, and its description records the same deliberately broken line or uncommitted mutant evidence with the broken change never committed (2026-12-31).
- **André decides three things:** his grilling answers, `to-spec`'s test seams and `to-tickets`' breakdown. The exact-head approval and the merge are an approver's: André, or an agent as the review identity under spec §9.3. The agent pushes and opens PRs as the App identity, so main's last-push rule always finds an approver other than the pusher. By operator decision (spec §9.3), `glenn-the-frog` is a second approver whose credentials the agents hold for the review actions §9.3 listed on 2026-12-09; its exact-head approval satisfies `merge-ready` like André's. The rule covers any PR the agent identity authored: an agent may take both acts without asking André, except for the acts the spec or this file gives him by name (spec §9.3, condition 6), and merges only when spec §9.3's agent-merge conditions hold, with the command `merge-ready` prints, run as `glenn-the-frog` ([`docs/agents/review-identity.md`](docs/agents/review-identity.md)). In each flow below, the agent-merge conditions include condition 2's code review on the pushed head, before the approval. Where a diagram below shows André approving and merging, read an approver. **(2026-12-16, decisions AM11 and AM16 in [the agent-merge decisions](.scratch/superman-v0/agent-merge-decisions.md))** Every PR description has a section titled "Agent's choices for review": the agent's own choices as a list, or "none". Spec §9.3's conditions 2 and 6 say how the list is reviewed and what André's act on it is. Until the follow-ups for `skills/ship/SKILL.md` and `superman pr open` in those decisions merge, a PR opened through them gets the section before it merges (AM18). **(2026-12-22, decisions AM22 to AM24)** For a named group of PRs, André can accept these lists in advance with a standing acceptance, under spec §9.3, condition 6. It also approves a ticket breakdown that the list names; the grilling answers, the test seams and the approval of a brought ticket stay André's. The list of a PR that merges this way starts with every gate that the PR weakens, with its old and its new value.
- **Gates are named by stage:** `pre-commit` on every commit, `pre-pr` before a PR that changes code or tests opens (a draft: before it is marked ready), `ci` on the PR. [Today's bootstrap](#todays-bootstrap--what-actually-runs) holds each stage's command; with superman each becomes `superman gate <stage>`. **(2026-12-22, decisions LG1 and LG2 in [the local-gate decisions](.scratch/superman-v0/local-gate-decisions.md))** One green full `pre-pr` run is enough: a rebase that changes none of the PR's lines needs no second one, before or after the PR opens; any later change to its own lines does. A PR that changes only documents needs none. Only Markdown files count as documents here; every other file counts as code. Until ticket 118 is merged, such a PR shows a green `superman gate pre-pr --gate G1` in its description if it changes `docs/adr/` or `.archgate/`. If a run that the PR needs is missing, its accepted list of the agent's choices has to say so; otherwise no agent merges it (spec §9.3, condition 4).
- **A bugfix or a [small](#change-request) change request brings its own ticket, a brought ticket.** The branch is `ticket/<slug>-<nn>` with a `<nn>` that no ticket on main and no open PR holds, and the PR adds exactly that ticket file under `.scratch/`; G8 reads the ticket from the PR's head and G9 applies by the `Kind:` the PR declares, `behavior` or `refactor` (spec §5.4).
- **Each superman command replaces today's steps in the PR that makes it real.** When every step of a flow runs through superman, its superman diagram becomes the flow and today's is deleted.

Optional in every flow:

| Skill | Take it when |
| --- | --- |
| `research` | a fact needs primary sources |
| `handoff` | the session or the harness changes |
| `wait-what` | a message is unclear |
| `diagnosing-bugs` | a gate goes red unexpectedly |
| `retro` | the PR has merged, to improve the setup |

### Chore

```mermaid
sequenceDiagram
    actor A as André
    participant Ag as Agent
    participant S as superman
    participant GH as GitHub
    opt the scope is unclear
        Ag->>A: /grill-with-docs questions
        A-->>Ag: answers
    end
    alt skill lock or catalog only
        Ag->>Ag: branch chore/skills-NAME
    else wiki content
        Ag->>Ag: branch chore/wiki-NAME
    else protected file, skill pin config, or root document
        Ag->>Ag: branch spec/SLUG
        opt skill pin bump
            Ag->>S: skills lock --pocock SHA
        end
    else anything else
        Ag->>Ag: leave for the change-request flow, Kind refactor
    end
    opt an agent-read document or skill changes
        Ag->>Ag: /writing-for-agents
    end
    opt a human-only step, such as a secret or a setting
        Ag->>A: /wizard script, kept outside the repository
        A-->>Ag: done
    end
    Ag->>Ag: /tdd for each code, config, workflow or policy change
    loop each commit
        Ag->>S: gate pre-commit
    end
    Ag->>S: gate pre-pr, if the PR needs it
    S-->>Ag: green receipt
    Ag->>Ag: /pr writes the body
    Ag->>GH: push and open the PR as the App
    GH->>S: gate ci
    S-->>GH: required checks green
    A->>GH: approve the exact head
    A->>S: merge-ready PR
    S-->>A: the merge command, pinned to the head
    A->>GH: merge
```

1. **Route** the change by what it touches: changes limited to the skill lock, overlay skill files, thin manifests, catalogs, or wiki log (`superman.lock.json`, `skills/**`, `plugin.json`, `package.json`, `apm.yml`, the CLI build-time version constant, `.claude-plugin/plugin.json`, `.codex-plugin/plugin.json`, `.claude-plugin/marketplace.json`, `.agents/plugins/marketplace.json`, `.github/plugin/marketplace.json`, `wiki/log.md`; the root/package/APM/CLI/native-manifest/lock fields only as the complete atomic §12.3 version-field bump attached to a shipped overlay change) go on `chore/skills-<name>`; wiki content goes on `chore/wiki-<name>`; a protected file, root document, or `superman skills lock --pocock <sha>` pin bump (which updates protected `superman.config.json` and `.claude/settings.json` alongside the lock and catalog) goes on `spec/<slug>`. Anything else takes the [change request](#change-request) flow with a `Kind: refactor` ticket. *Done when* every changed path is one the branch kind allows.
2. **Implement** each code, config, workflow or policy change with `tdd`. *Done when* each red was seen at its seam and is green now.
3. **Check** with `superman gate pre-commit` on each commit and, if [the PR needs it](#the-three-flows), `superman gate pre-pr` on the head. *Done when* every receipt is green.
4. **Propose**: `pr` writes the body, and the agent pushes and opens the PR as the App. *Done when* `superman gate ci`'s required checks pass on the exact head.
5. **An approver** approves the exact head, runs `superman merge-ready <pr>` and merges with the command it prints: André, or an agent as the review identity under [spec §9.3](.scratch/superman-v0/spec.md)'s agent-merge conditions.

Optional: `grill-with-docs` when the scope is unclear; `writing-for-agents` when an agent-read document or skill changes; `wizard` for a human-only step such as a secret or a setting, with its script kept outside the repository.

With superman (`doctor`, `pr open`, `init`, `gate pre-commit`, `gate pre-pr|ci|nightly`, `next`, `claim`, `skills sync|lock|verify`, `merge-ready`, `audit`, `ship` and `adr-rule` implemented; the rest specified, not implemented):

```mermaid
sequenceDiagram
    actor A as André
    participant Ag as Agent
    participant S as superman
    participant GH as GitHub
    alt skill lock or catalog only
        Ag->>Ag: branch chore/skills-NAME
    else wiki content
        Note over Ag,S: the nightly wiki-lint opens chore/wiki-NAME as a draft
    else protected file, skill pin config, or root document
        Ag->>Ag: branch spec/SLUG
        opt skill pin bump
            Ag->>S: skills lock --pocock SHA
        end
    end
    Ag->>Ag: /tdd for each code, config, workflow or policy change
    loop each commit
        Ag->>S: gate pre-commit, through the hook
    end
    Ag->>S: gate pre-pr, if the PR needs it
    Ag->>Ag: /pr writes the body
    Ag->>GH: push and open the PR as the App
    GH->>S: gate ci
    A->>GH: approve the exact head
    A->>S: merge-ready PR
    S-->>A: the merge command, pinned to the head
    A->>GH: merge
```

### Bugfix

```mermaid
sequenceDiagram
    actor A as André
    participant Ag as Agent
    participant S as superman
    participant GH as GitHub
    opt the report comes raw from someone else
        Ag->>Ag: /triage, local tracker only
    end
    Ag->>Ag: /diagnosing-bugs, a unit test at the exported function
    Note over Ag: red before any diagnosis or fix
    opt the bug cannot show at that seam
        Ag->>Ag: move the test to the process seam, record why
    end
    Ag->>Ag: diagnose the cause from the red loop
    Ag->>S: claim TICKET, its new number
    Ag->>A: /to-tickets, a Kind behavior brought ticket NN naming the red test
    A-->>Ag: approved
    Note over Ag,S: /ship drives the steps below with its brought ticket
    Ag->>S: doctor (and verify claim on TICKET)
    Ag->>Ag: worktree ticket/SLUG-NN, /implement, tdd, then code-review
    loop each commit
        Ag->>S: gate pre-commit
    end
    Ag->>S: gate pre-pr
    S-->>Ag: green receipt
    Ag->>Ag: /pr composes the handoff/PR summary (wiki-ingest: not installed)
    Ag->>S: pr open TICKET
    S->>GH: push and open the PR as the App
    GH->>S: gate ci, G9 replays the test red on the base and green on the head
    S-->>GH: required checks green
    A->>GH: approve the exact head
    A->>S: merge-ready PR
    S-->>A: the merge command, pinned to the head
    A->>GH: merge
    Ag->>S: claim TICKET --release after verified merge
```

1. **Reproduce** with `diagnosing-bugs`: a unit test at the exported function of the module where the bug lives. *Done when* it is red for the bug itself (an assertion or a missing behavior, not a syntax, fixture or tool failure), before any diagnosis or fix.
2. **Climb** only when the bug cannot show at that seam: move the test to the process seam and record why. *Done when* that test is red.
3. **Diagnose** from the red loop. *Done when* the cause is named with the loop's evidence.
4. **Ticket**: `superman claim <ticket>` reserves a new number across the clone's worktrees (verifying no base ticket, live claim, or open PR holds it), and `to-tickets` writes a `Kind: behavior` brought ticket whose acceptance criterion is the red test. *Done when* André approves it.
5. **Ship** with `ship` (taking its brought ticket from the PR's head): `superman doctor`, verify the reserved claim on `<ticket>`, work in an isolated worktree on `ticket/<slug>-<nn>`, run `implement` (`tdd` and `code-review`), check each green commit with `superman gate pre-commit` and the head with `superman gate pre-pr`, compose the handoff/PR summary with `pr` (reporting `wiki-ingest: not installed` until ticket 29), and run `superman pr open <ticket>` to push and open the PR as the App. *Done when* the red test is green, stays as the regression test, `implement`'s code-review has no open finding, `superman gate pre-pr` is green, and `superman gate ci` passes with G9 replaying the regression test red on the base and green on the head.
6. **An approver** approves the exact head, runs `superman merge-ready <pr>` and merges with the command it prints (André, or an agent as the review identity under [spec §9.3](.scratch/superman-v0/spec.md)'s agent-merge conditions); then `ship` releases the shared claim with `superman claim <ticket> --release` after verifying merge.

Optional: `triage` when the report comes raw from someone else, with the local tracker only.

With superman (`doctor`, `pr open`, `init`, `gate pre-commit`, `gate pre-pr|ci|nightly`, `next`, `claim`, `skills sync|lock|verify`, `merge-ready`, `audit`, `ship` and `adr-rule` implemented; the rest specified, not implemented):

```mermaid
sequenceDiagram
    actor A as André
    participant Ag as Agent
    participant S as superman
    participant GH as GitHub
    Ag->>Ag: /diagnosing-bugs, a unit test red first
    Ag->>S: claim TICKET, its new number
    Ag->>A: /to-tickets, the brought ticket
    A-->>Ag: approved
    Note over Ag,S: ship drives the steps below with its brought ticket
    Ag->>Ag: /implement, tdd, then code-review
    loop each commit
        Ag->>S: gate pre-commit, through the hook
    end
    Ag->>S: gate pre-pr
    Ag->>Ag: /pr composes the handoff/PR summary
    Ag->>S: pr open TICKET
    S->>GH: push and open the PR as the App
    GH->>S: gate ci, G9 replays the test
    A->>GH: approve the exact head
    A->>S: merge-ready PR
    S-->>A: the merge command, pinned to the head
    A->>GH: merge
    Ag->>S: claim TICKET --release after verified merge
```

### Change request

```mermaid
sequenceDiagram
    actor A as André
    participant Ag as Agent
    participant S as superman
    participant GH as GitHub
    opt a refactor
        Ag->>Ag: /improve-codebase-architecture picks the candidate
    end
    Ag->>A: /grill-with-docs questions
    A-->>Ag: answers, with the size, glossary and ADRs settled
    opt a design question needs a throwaway answer
        Ag->>Ag: /prototype, its branch stays local
    end
    opt a module interface is being designed
        Ag->>Ag: /codebase-design
    end
    opt the work is too foggy for one spec
        Ag->>A: /wayfinder decision map
        A-->>Ag: decisions
    end
    opt someone else holds the knowledge
        Ag->>A: /to-questionnaire for that person
        A-->>Ag: their answers
    end
    alt small
        Ag->>A: /to-tickets, one brought ticket, Kind behavior or refactor
        A-->>Ag: approved, as a brought ticket
    else larger
        Ag->>A: /to-spec, the test seams
        A-->>Ag: confirmed
        Ag->>A: /to-tickets, the breakdown
        A-->>Ag: approved
        opt a decision is mechanically checkable
            Ag->>Ag: /adr-rule, an Archgate rule and its fixture
        end
        Ag->>S: gate pre-pr, if the PR needs it
        Ag->>GH: spec/SLUG PR as the App
        GH->>S: gate ci
        A->>GH: approve the exact head
        A->>S: merge-ready PR
        S-->>A: the merge command, pinned to the head
        A->>GH: merge
    end
    loop each ticket
        Note over Ag,S: /ship drives each ticket below
        Ag->>S: doctor
        alt the ticket is already on main
            Ag->>S: next, then claim TICKET
        else a brought ticket
            Ag->>S: claim TICKET, its new number
        end
        Ag->>Ag: worktree ticket/SLUG-NN, /implement, tdd, then code-review
        Ag->>S: gate pre-commit on each commit
        Ag->>S: gate pre-pr on the head
        S-->>Ag: green receipts
        Ag->>Ag: /pr composes the handoff/PR summary (wiki-ingest: not installed)
        Ag->>S: pr open TICKET
        S->>GH: push and open the PR as the App
        GH->>S: gate ci, G9 by Kind
        A->>GH: approve the exact head
        A->>S: merge-ready PR
        S-->>A: the merge command, pinned to the head
        A->>GH: merge
        Ag->>S: claim TICKET --release after verified merge
    end
```

1. **Grill** with `grill-with-docs`. *Done when* André confirms the shared understanding, including the size: **small** is one ticket's worth that changes no spec section, ADR, Archgate rule or protected path; anything else, and anything unsure, is **larger**.
2. **Small**: `to-tickets` writes one brought ticket, `Kind: behavior`, or `Kind: refactor` when no behavior changes. *Done when* André approves it.
3. **Larger**: `to-spec` amends `.scratch/<slug>/spec.md` in place, then `to-tickets` writes the tickets, and `adr-rule` turns any mechanically checkable why-ADR decision into an Archgate rule proved with red-before / green-after fixtures. *Done when* André has confirmed the test seams and approved the breakdown, and the `spec/<slug>` PR, with `superman gate pre-pr` green if [the PR needs it](#the-three-flows), pushed as the App and `superman gate ci` green, is approved on its exact head and merged with the command `superman merge-ready <pr>` prints.
4. **Ship** each ticket with `ship`: `superman doctor`, pick an eligible ticket with `superman next` and reserve it with `superman claim <ticket>` (a brought ticket skips `next`, starts at `claim`, and is taken from the PR's head), work in an isolated worktree on `ticket/<slug>-<nn>`, run `implement` (`tdd` and `code-review`), check each green commit with `superman gate pre-commit` and the head with `superman gate pre-pr`, compose the handoff/PR summary with `pr` (reporting `wiki-ingest: not installed` until ticket 29), and run `superman pr open <ticket>` to push and open the PR as the App. *Done when* every acceptance criterion has a test that went red first and is green now (a refactor needs no new assertion and keeps the suite green at every commit; a test of behavior the code already has, which only the kinds of ticket named in the TDD rule above may add, goes red against a deliberately broken line and green on the real code, the PR's description records both runs, and the broken line is never committed, 2026-12-14, comment-policy C35; 2026-12-22, v0 AO7; 2026-12-23, scoped exception for v0 tickets 126–132 and 71 in [architecture-restructuring.md](.scratch/superman-v0/architecture-restructuring.md) §5.4 rule 4 and §9.2 choice 4), `implement`'s code-review has no open finding, `superman gate pre-pr` is green, and `superman gate ci` passes (G9 replays a behavior ticket's tests red on the base and green on the head, and a refactor keeps the suite green and the mutation score from dropping; a `Kind: regression-test` ticket changes only tests/test-support files, its own Status line and `wiki/log.md` for its required entry, G9 is `n/a (regression-test ticket)`, and the PR description records the mutated red run and restored green run, with the broken change never committed).
5. **An approver** approves the exact head, runs `superman merge-ready <pr>` and merges with the command it prints (André, or an agent as the review identity under [spec §9.3](.scratch/superman-v0/spec.md)'s agent-merge conditions); then `ship` releases the shared claim with `superman claim <ticket> --release` after verifying merge.

Optional: `improve-codebase-architecture` as the way into a refactor; `prototype` when a design question needs a throwaway answer, with its branch kept local; `codebase-design` when a module interface is being designed; `wayfinder` when the work is too foggy for one spec, its tracker writes under the authority rule; `to-questionnaire` when someone else holds the knowledge.

With superman (`doctor`, `pr open`, `init`, `gate pre-commit`, `gate pre-pr|ci|nightly`, `next`, `claim`, `skills sync|lock|verify`, `merge-ready`, `audit`, `ship` and `adr-rule` implemented; the rest specified, not implemented):

```mermaid
sequenceDiagram
    actor A as André
    participant Ag as Agent
    participant S as superman
    participant GH as GitHub
    Ag->>A: /grill-with-docs questions
    A-->>Ag: answers, with the size settled
    opt a plan worth a second opinion
        Ag->>Ag: plan-critic, at most two rounds, then André
    end
    alt small
        Ag->>A: /to-tickets, one brought ticket
        A-->>Ag: approved, as a brought ticket
    else larger
        Ag->>A: /to-spec, then /to-tickets
        A-->>Ag: seams confirmed, breakdown approved
        opt a decision is mechanically checkable
            Ag->>Ag: adr-rule, an Archgate rule and its fixture
        end
        Ag->>GH: spec/SLUG PR as the App
        A->>GH: approve the exact head
        A->>S: merge-ready PR
        S-->>A: the merge command, pinned to the head
        A->>GH: merge
    end
    loop each ticket
        alt the ticket is already on main
            Ag->>S: next, then claim TICKET
        else a brought ticket
            Ag->>S: claim TICKET, its new number
        end
        Note over Ag,S: ship drives the steps below
        Ag->>Ag: /implement, tdd, then code-review
        Ag->>S: gate pre-commit through the hook, on each commit
        Ag->>S: pr open TICKET --draft
        opt the ticket taught something worth keeping
            Ag->>Ag: wiki-ingest
        end
        Ag->>S: gate pre-pr
        Ag->>Ag: /pr composes the handoff/PR summary
        Ag->>S: pr open TICKET
        S->>GH: push the final head as the App, mark ready
        GH->>S: gate ci
        A->>GH: approve the exact head
        A->>S: merge-ready PR
        S-->>A: the merge command, pinned to the head
        A->>GH: merge
        Ag->>S: claim TICKET --release after verified merge
    end
```

## The workflows

### Adopt superman in a repository

Once, in a reviewed spec-kind PR. Works in any GitHub repository, public or private; `superman init` takes the deployment repository from the CI profile's `repository` and writes no repository allowlist or fixed upstream owner/repository. One deployment governs one repository: the App installation must cover it, and coverage of additional repositories is accepted silently (spec §9.3).

```text
superman init --repo-kind ts     # configs, lock, ratchet, hook, AGENTS block, CODEOWNERS, CI
superman doctor                   # is the installation coherent? identities, tools, pins, hook config
```

`init` is byte-stable: re-running it shows no diff, and it refuses a modified generated file unless `--force` is explicit. It sets only a safe repo-local `core.hooksPath`. It never force-resets, installs or stages.

### Work a ticket

The agent's loop. Each ticket is exactly one PR.

```text
superman next                    # which ticket is eligible, from merged-base state
superman claim <ticket>          # reserve it across the clone's worktrees
   … implement, one slice at a time …
superman pr open <ticket>        # one PR, as the agent identity
```

`next` reads eligibility from merged-base state and excludes tickets that are claimed or already have a PR. `claim` is explicit about release and recovery; it never steals a live claim. `pr open` refuses a conflicting claim or PR, and it never approves or merges. A brought ticket skips `next` and starts at `claim`.

### Get fast feedback before committing

```text
superman gate pre-commit
```

Runs on the staged files and nothing else: `archgate check --staged`, typecheck, `biome check --staged --no-errors-on-unmatched`, the affected tests, knip, a protected-path check, the duplication check over the changed files, and the assertion that the staged content is green. It is **partial staged feedback** and its receipt says so; it never satisfies the full bar.

### Propose a branch as a PR

```text
superman gate pre-pr --base origin/main
```

The full blocking quality portfolio: tsrs plus the supplemental Deno checks, tests and overall coverage, fresh critical acceptance, strict Archgate, Biome, Trivy, knip, the full-corpus duplication baseline, risk-affected Stryker, and the applicable policy, integrity, traceability, replay and wiki checks.

**PR body template.** The repository flow (`pr` skill plus `ship` rules) composes every PR description from this one template; a missing or empty section is not `none`, and `## Agent's choices for review` lists every choice the approver did not decide, and under a standing acceptance every weakened gate (spec §9.3, condition 6), or reads `none`. Every ticket PR starts with its `Ticket:` line. The `pr open --body-file` validation and CI G8 check that the five required sections are present and non-empty, not their order or the `Ticket:` line.

```markdown
Ticket: .scratch/<spec-slug>/issues/<NN>-<ticket-slug>.md

## Summary

## Agent's choices for review

## Evidence

## Merge Danger

## Rule conflict
```

### Understand what a change requires

```text
superman affected --staged --json   # changed files, affected targets, each one's reason chain
superman gate pre-pr --affected      # only the selected checks; unknown graphs force the full selection
```

`affected` is read-only and prints the change model the gates use. `--affected` narrows the work; a missing or untrustworthy safety state forces the uncached full run, and a missing tool never becomes an `n/a`.

### Decide whether a PR can merge

The approver's side, against the live forge.

```text
superman merge-ready <pr>
```

It verifies conditions 1–6, 8 and 9 of [spec §9.2](.scratch/superman-v0/spec.md) against the forge rather than against a receipt: the approver's latest review is `APPROVED` with `commit_id == headSha`; the required workflow/job/App identities are present and successful for the integration evidence, with head H, tested base B and tested merge M checked against each other; the PR kind matches its branch and its changed files obey that kind's path policy recomputed from the forge; the base is `main`, the PR is mergeable and the evidence covers the current base; the PR body's `Version-Bump:` declaration matches the canonical and derived release-version transition and CI receipts; and, when `identity.reviewer` approves the head, the description's choices section matches its quote in that approval and the latest choice record. Its first output line names what it checked: conditions 1–6, 8 and 9, the execution and runtime identities, the quality accounting and the mutation-audit consequences. `audit` checks condition 7 after the merge.

It **prints** the merge command with `--match-head-commit` and stops. An approver runs it: André, or an agent as the review identity when spec §9.3's agent-merge conditions hold. The head flag guards the head only; strict base freshness is a separate, independently verified condition. An approval submitted by an agent as the review identity (`glenn-the-frog`, spec §9.3) is an approver's review: `merge-ready` treats every account in `identity.approvers` alike for condition 3, and **(2026-12-22; activated 2026-12-25)** `identity.reviewer` names the review identity in `superman.config.json`, so when its latest review approves the head `merge-ready` also compares the list of the agent's own choices with the quote in that approval and with the latest choice record (spec §9.2, condition 9).

### A gate refuses

Read the receipt before you retry. The taxonomy names the reason: a missing tool, an ignored failure, skipped or absent required work, an incomplete or stale report, and a policy refusal are different failures and none of them is green. Retrying until green is not a repair.

### Audit and maintenance

```text
superman audit --since <date>     # approval/merge/direct-push violations, selection misses, stale passes
superman skills sync [--harness claude|codex|opencode|copilot] # make the installed catalog/harness config match the lock
superman skills verify            # locally a warning; in CI a hard gate (G7)
superman wiki check --pr <number> # the G12 validator for a governed-knowledge change
```

## The command map

One row per command. The question is the operational trigger; the contract is the spec.

| Command | The question it answers | Contract |
| --- | --- | --- |
| `superman init` | "Set this repository up." | [§5.2](.scratch/superman-v0/spec.md) |
| `superman doctor` | "Is this installation coherent?" | [§5.2](.scratch/superman-v0/spec.md) |
| `superman gate pre-commit` | "Is my staged change good enough to commit?" | [§5.2](.scratch/superman-v0/spec.md), [§5.4](.scratch/superman-v0/spec.md) |
| `superman gate pre-pr` | "Is this branch ready to propose as a PR?" | [§5.2](.scratch/superman-v0/spec.md), [§5.4](.scratch/superman-v0/spec.md) |
| `superman gate ci` | "Does this head's integration with the base hold?" | [§5.4](.scratch/superman-v0/spec.md) |
| `superman gate nightly` | "Does main pass full uncached checks and applicable broad audits?" | [§5.2](.scratch/superman-v0/spec.md), [§5.4](.scratch/superman-v0/spec.md) |
| `superman gate pre-pr\|ci --affected` | "Which checks does this change actually require?" | [§5.2](.scratch/superman-v0/spec.md), [§5.7](.scratch/superman-v0/spec.md) |
| `superman affected` | "Which targets does this change affect, and why?" | [§5.2](.scratch/superman-v0/spec.md), [§5.7](.scratch/superman-v0/spec.md) |
| `superman merge-ready <pr>` | "May this PR be merged right now?" | [§5.2](.scratch/superman-v0/spec.md), [§9.2](.scratch/superman-v0/spec.md) |
| `superman pr open <ticket>` | "Open this ticket's one PR." | [§5.2](.scratch/superman-v0/spec.md) |
| `superman next` | "Which ticket can I claim next?" | [§5.2](.scratch/superman-v0/spec.md) |
| `superman claim <ticket>` | "Reserve this ticket across the clone's worktrees." | [§5.2](.scratch/superman-v0/spec.md) |
| `superman audit` | "Has anything bypassed the approval rules?" | [§5.2](.scratch/superman-v0/spec.md) |
| `superman skills sync` | "Make the installed catalog match the lock." | [§5.2](.scratch/superman-v0/spec.md), [§5.6](.scratch/superman-v0/spec.md) |
| `superman skills lock --pocock <sha>` | "Move the pinned Pocock/overlay version." | [§5.2](.scratch/superman-v0/spec.md) |
| `superman skills verify` | "Does the installed plugin cache still match the lock?" | [§5.2](.scratch/superman-v0/spec.md) |
| `superman wiki check` | "Is the governed wiki valid for this change?" | [§5.2](.scratch/superman-v0/spec.md), [§5.8](.scratch/superman-v0/spec.md) |
| `superman --version` | "Which build is this?" | [§5.2](.scratch/superman-v0/spec.md) |

## Today's bootstrap — what actually runs

The CLI exists for `doctor`, `pr open`, `init`, `gate pre-commit`, `gate pre-pr|ci|nightly`, `gate slow-plan`, `gate slow-merge`, `gate nightly-merge`, `next`, `claim`, `skills sync|lock|verify`, `merge-ready` and `audit`. Protected CI (`.github/workflows/ci.yml`) runs `src/main.ts gate ci` / `gate nightly` / `gate slow-plan` / `gate ci --gate G6 --mutation-lane slow [--mutation-shard <i>/8 --shard-leg linux-x64]` / `gate slow-merge` / `gate nightly-merge` / pre-install `gate ci --gate G8` under `exec env -i` with `SUPERMAN_WORKFLOW` and `SUPERMAN_JOB` bound to the approved execution profiles, with `src/main.ts gate coverage` (`src/gates/coverage/collector.ts`) as the coverage collector validated by G2. The `.superman/deno-bootstrap/` twin is retired in `spec/superman-v0-deno-bootstrap-retire-activate`: its `coverage.ts`, `raw-gates.ts` and `pr-policy.ts` evaluators are deleted, its eight critical cases run from `test/critical/` against the `src/` gates, and its contract tests live under `.superman/ci/`. These are the real entry points in this repository.

**Runner overflow status (spec §8.6).** Overflow is defined but not active. As of 2026-12-27 (this spec PR), `main` has no `.superman/ci/overflow-profiles.json`, `.github/workflows/ci-overflow.yml`, or ticket 157 `gate overflow` command. The required checks in `.superman/ci/bootstrap.json` remain the only admission evidence. Do not dispatch overflow work or use `overflow-*` artifacts for admission until the operator inventory, tickets 157 and 158, and the relevant one-lane activation PR merge. Each activation PR must refresh this note.

| Command | What it does |
| --- | --- |
| `<pinned deno> run --no-prompt --no-config --no-lock --no-npm --no-remote --allow-read --allow-write --allow-env --allow-run src/main.ts gate pre-commit` | The staged pre-commit stage (ticket 04). It runs `archgate check --staged`, the typecheck, the staged lint, the affected tests, knip, the protected-path check, the changed-file duplication check and the staged-content assertion. Its receipt is partial staged feedback, never the full bar. |
| `<pinned deno> run --no-prompt --no-config --no-lock --no-npm --no-remote --allow-read --allow-write --allow-env --allow-run src/main.ts gate ci --gate G8` | Protected-path and traceability preflight (`G4`/`G8`) run before dependency installation in `.github/workflows/ci.yml` (`bootstrap`, `g6-slow-shard`, and `g6-slow`). |
| `<pinned deno> run --no-prompt --no-config --no-lock --no-npm --no-remote --allow-read --allow-write --allow-env --allow-run src/main.ts gate pre-pr\|ci [--base <ref>] [--gate <gate>] [--receipt <path>] [--mutation-lane <fast\|slow>] [--incremental]` | The full local pre-PR and live CI quality driver (ticket 06 / `spec/superman-v0-gate-ci`): G1–G11, the G13 comment gate and the G12 wiki gate armed by `spec/superman-v0-wiki-gate-activate` through `gates.wiki.enabled`; the packaging amendment adds required G14 (APM) and G15 (Waza) on local `pre-pr` and all three native CI legs once their protected pin/activation follow-ups merge, omitted from `pre-commit` and not required on nightly; GC01/GC02/GC05 enforcement, full-corpus G5 jscpd, risk-affected G6 Stryker with aggregate deadlines, and H/B/M-bound CI receipts carrying `executionIdentity` and `runtimeIdentity`. `--incremental` is a local iteration passthrough: the first local run is fresh (the CI fast lane), later runs after edits reuse Stryker's previous local results so only the surviving subset re-executes, its cache stays inside the ignored `.stryker-tmp/`, and the `ci`/`nightly` stages refuse it because a CI head is never reused evidence. One policy for local and CI; a partial `--gate` run reports partial feedback and never the full bar. |
| `<pinned deno> run --no-prompt --no-config --no-lock --no-npm --no-remote --allow-read --allow-write --allow-env --allow-run src/main.ts gate slow-plan [--base <ref>]` | Read-only Git-blob-only Stryker ratchet planner for pull-request `g6-slow` (decision D26, writing no receipt under spec §5.2): runs Deno-only in `g6-slow-plan` with no `pnpm install`, emitting `mode=sharded-refresh` on whole-scope `proposed` baseline refreshes/initializations and whole-scope `tightening`, or `mode=single` otherwise. |
| `<pinned deno> run --no-prompt --no-config --no-lock --no-npm --no-remote --allow-read --allow-write --allow-env --allow-run src/main.ts gate ci --gate G6 --mutation-lane fast\|slow [--mutation-shard <i>/<K> [--shard-leg <leg\|csv>] [--shard-weights <csv>]]` | The pull-request G6 lane on its own: the changed-line selection, a spec-kind PR's proposed whole-scope baseline refresh / first-baseline initialization, or whole-scope ratchet tightening (`stryker.config.json` declares `dryRunTimeoutMinutes: 20`). `fast` is the lane the `ci` leg applies (`--dryRunOnly` count runs decoupled under bounded `DRY_RUN_COUNT_MS` = 21 minutes and records `slowLane.dryRunMs`; the normal-lane candidate Stryker measurement's internal initial test run is likewise bounded under `DRY_RUN_COUNT_MS` and excluded from elapsed mutation-budget time while recorded in `quality.phases.dryRun`, with `quality.wallMs` excluding that decoupled duration; changed-line measurement and isolated timeout replays target 15 s p95 via `FAST_CHANGED_LINE_TARGET_MS` / `targetMs: 15000` — emitting `performanceDebt` on miss — under the currently enforced 300 s aggregate deadline `LANE_LIMITS.normal.aggregateDeadlineMs` in `src/gates/mutation.ts`, or 25 minutes for an in-budget proposed refresh/initialization/ratchet tightening) and fails as `slow-lane-required` over the declared budget. On `mode=sharded-refresh` (decision D26), `g6-slow-shard` runs `K=8` homogeneous `linux-x64` corpus shards with `strategy.max-parallel: 2` (`--mutation-shard 0/8..7/8 --shard-leg linux-x64`), skipping redundant `--dryRunOnly`, running the 8 fresh critical cases natively under a 120-minute internal deadline inside a 135-minute job cap, and uploading attempt-scoped partial shard receipts `g6-slow-shard-attempt-<attempt>-<i>` (`satisfiesFullBar: false`, `verdict: "partial-feedback"`). On `mode=single`, unsharded `slow` runs in `g6-slow` (targeting 30 min p95 under the 60-minute `LANE_LIMITS.slow.aggregateDeadlineMs` in `src/gates/mutation.ts`, and retaining the 270m/300m single-runner backstop, reporting `n/a` whenever the fast budget covers the scope or an unproposed initialization belongs to the fast job). |
| `<pinned deno> run --no-prompt --no-config --no-lock --no-npm --no-remote --allow-read --allow-write --allow-env --allow-run src/main.ts gate slow-merge [--base <ref>] --shards <dir> --expected-shards <K> [--shard-leg <leg\|csv>] [--shard-weights <csv>] --receipt <path>` | Fail-closed pull-request `g6-slow` shard aggregator (decision D26): runs Deno-only in `g6-slow` on `mode=sharded-refresh` (`--expected-shards 8 --shard-leg linux-x64`), verifying H/B/M, `runId`/`attempt`, execution/runtime profiles, 12-tool consensus, `inputIntegrity`, recomputed `lpt-blob-bytes/1` `partitionDigest` and disjoint union `S`, tightening changed/new-file kills, and ratchet floor/refresh rules before emitting the single required `g6-slow` receipt carrying `quality.shardMerge` (a failed single shard requires GitHub "Re-run all jobs"). |
| `<pinned deno> run --no-prompt --no-config --no-lock --no-npm --no-remote --allow-read --allow-write --allow-env --allow-run src/main.ts gate nightly [--base <ref>] [--gate <gate>] [--mutation-shard <i>/<K>] [--broad-audit] [--release-revision <sha>] [--receipt <path>]` | The uncached nightly stage on `main` (ticket 06, refusing `--affected`), triggered on schedule or `gh workflow run ci.yml --ref main` on `main` only: `bootstrap` runs uncached non-G6 nightly gates (`G1`, `G2`, `G3`, `G5`, `G7`, `G10`, `G11` on `linux-x64`, `G13`), while `nightly-g6-shard`, `nightly-g6-shard-wave-1`, `nightly-g6-shard-wave-2`, and `nightly-g6-shard-wave-3` run `K=12` deterministic `lpt-blob-bytes/1` corpus shards (`--gate G6 --mutation-shard 0/12..11/12`) in four sequential 60-minute waves of three across `darwin-arm64`, `linux-x64`, and `linux-arm64` (retuned from K=6 by ticket 143 after run 52005935716 measured per-shard load over the 50-minute internal deadline) (decision D25; broad-audit schedule deferred in `.superman/ci/bootstrap.json` until `spec/superman-v0-broad-audit`, decision 59). |
| `<pinned deno> run --no-prompt --no-config --no-lock --no-npm --no-remote --allow-read --allow-write --allow-env --allow-run src/main.ts gate nightly-merge --shards <dir> --expected-shards <K> --receipt <path>` | Fail-closed nightly corpus shard aggregator (decision D25): runs Deno-only in `nightly-corpus-merge` (`--expected-shards 12`), verifying all 12 shards `0..11`, recomputed `partitionDigest` and disjoint union `S`, execution/runtime profiles, tool pins, critical cases, and the `superman.ratchet.json` floor to emit one aggregate `gate.nightly` receipt. |
| `<pinned deno> run --no-prompt --no-config --no-lock --no-npm --no-remote --allow-read --allow-write --allow-env --allow-run src/main.ts gate coverage [--mode full\|incremental\|nightly]` | The coverage gate (`src/gates/coverage/collector.ts`; the bounded c8/Istanbul/Vitest/Vite imports live in `src/gates/coverage/hosts.ts` as program text for a Node child process). Each declared inventory is measured and reported on its own against its independent 90% floor (100% target), and the receipt is written only after a measurement. Replaces the retired `.superman/deno-bootstrap/coverage.ts`. |
| `<pinned archgate> check --strict --output json` | The rule engine for `.archgate/adrs/**`. |
| `node --test .superman/ci/*.test.ts` | The rule and workflow-contract suites under `.superman/ci/`; they import nothing from `src/`. |

The declared gate inventory per stage lives in `.superman/ci/bootstrap.json` under `stages` — read it there, not from this document. The pinned tool versions live in the same file under `tools`.

## What a result proves

Each result is evidence for one question. Stating what it proves keeps the rest honest.

| Result | What it proves | What it does not prove |
| --- | --- | --- |
| A pre-commit receipt | The staged files pass the staged checks, and the staged snapshot is the one that was checked. | The full quality bar. Its `feedback` is `partial` and it says so. |
| A pre-pr receipt | The branch passes the full local blocking portfolio with the reviewed pins. | Live forge approval, the required native-matrix evidence, or that the merge base is fresh. |
| A coverage receipt | The four independent overall floors of the inventory it names. | PR H/B/M admission, merge authority, or that another inventory's floor is met. |
| A red–green replay | Regression sensitivity: the behaviour test fails on the approved base and passes on the candidate. | The order in which the change was authored. |
| A candidate measurement | The Deno surface's own numbers, attributed to the collector that produced them. | A substitute for the Node required result before approval and merge. |
| A green gate | That gate's own deterministic check passed on the evaluated revision. | An approval. Only the [approver](GLOSSARY.md) merges, on the exact head. |
| A pull-request G6 result | The changed product files' added/modified lines (against the merge-base) and new files, `src/` only, candidate-only (or, on a spec-kind PR with a proposed baseline refresh / first-baseline initialization or a ticket PR with whole-scope ratchet tightening, the whole declared scope): Stryker mutates a node only when it lies wholly inside a selected range, every selected mutant and every new-file mutant is killed or resolved by a reviewed disposition (spanning nodes and unchanged lines are the corpus lane's and the broad audit's), and the declared critical cases execute fresh outside affected selection and result caches. A `slow-lane-required` result says the selection's, proposed refresh/initialization's, or ratchet tightening's pre-run mutant count exceeded the declared budget; its `slowLane` field names the count, the budget, and `dryRunMs`. In the `ci` stage it is `deferred` (the run's verdict `deferred`, never `pass`) and `g6-slow` carries the verdict; a local run reports it as a failure, and `--gate G6 --mutation-lane slow` measures it. | The whole-scope measurement on an ordinary ticket PR. It is the nightly's and the approver's. |
| A `g6-slow` result | On `mode=sharded-refresh` (decision D26), fail-closed `slow-merge` verification across all `K=8` homogeneous `linux-x64` `lpt-blob-bytes/1` corpus shards (`quality.shardMerge`, verified independently by `merge-ready` against Forge Jobs/Check-Runs APIs, `baseSha` policies, and `evaluatedSha`'s Forge Git tree; partial shard receipts with `quality.shard` are unconditionally refused on required jobs). On `mode=single`, the pull-request changed-line selection measured under the slow cap (60 minutes changed-line, `LANE_LIMITS.slow.aggregateDeadlineMs` in `src/gates/mutation.ts`, with 30-minute p95 target, and 270m/300m retained single-runner backstop (decision 68, ticket 50, ticket 101)) when the fast lane routed it there; otherwise `n/a` with its reason (including in-budget runs and unproposed initializations). | A pass of the fast check: the `bootstrap` receipt keeps G6 `deferred`, with its `slowLane` field. |
| A full-corpus G6 result | The measurement of the whole declared product `src/` scope across `K=12` deterministic four-wave `lpt-blob-bytes/1` nightly corpus shards aggregated fail-closed by `nightly-merge` against `superman.ratchet.json` (decision D25; partial shards alone carry `satisfiesFullBar: false`). | A pull-request result, or mutation evidence for the bootstrap, which is the critical campaign's. It is its own lane, and it is the one that carries the survivor treatment. |

## Where the authority lives

| | |
| --- | --- |
| The command contract | [spec §5.2](.scratch/superman-v0/spec.md) |
| The gate contract and the local/CI/nightly behaviour | [spec §5.4](.scratch/superman-v0/spec.md) |
| The change model and affected selection | [spec §5.7](.scratch/superman-v0/spec.md) |
| The merge conditions | [spec §9.2](.scratch/superman-v0/spec.md) |
| Who approves and merges, and the agent-merge conditions | [spec §9.3](.scratch/superman-v0/spec.md) |
| What blocks ticket 01 | [spec §17](.scratch/superman-v0/spec.md) |
| How a preparation step is judged | [ADR 0018](docs/adr/0018-admission-evidence-not-tool-correctness.md) |
| The vocabulary | [GLOSSARY.md](GLOSSARY.md) |
| The decisions | [docs/adr/](docs/adr/) (why) and [.archgate/adrs/](.archgate/adrs/) (enforced) |
| The preparation's live status | [.scratch/superman-v0/gate1-checklist.md](.scratch/superman-v0/gate1-checklist.md) |
| The preparation's decisions and history | [.scratch/superman-v0/gate1-preparation.md](.scratch/superman-v0/gate1-preparation.md) |
| The measurements | [.superman/ci/bootstrap-evidence.md](.superman/ci/bootstrap-evidence.md) |
