# The full local gate run: decisions record

**Date:** 2026-12-22. **Status:** decisions LG1 and LG2, which André took in one dialog at 19:32 UTC, without a note. The spec-kind PR on `spec/superman-v0-gate-rule` writes the rule into [spec.md](spec.md) §9.3, condition 4, and into `WORKFLOW.md`. The rule takes effect when that PR is on `main`.

## Decisions

| # | Question | André's answer | Effect |
|---|---|---|---|
| LG1 | "May agent merges go on, although many earlier ones lacked the full local gate run?" | "Go on, keep them (Recommended)" | Earlier agent merges without the full local gate run stay merged and do not count toward spec §13's first trigger. Agent merges go on. From now on no PR that needs the run (LG2) is merged without it, unless its accepted list says so. |
| LG2 | "How should the rule for the full local gate run be from now on?" | "Once, code PRs only (Recommended)" | A PR that changes code or tests needs one green full run before it opens, and no second one after a rebase that changes none of its lines. A PR that changes only documents needs none. |

## The questions in full

### LG1

> May agent merges go on, although many earlier ones lacked the full local gate run?
>
> The workflow asks for a green `superman gate pre-pr`: all gates, run on one of our own machines, about 20 minutes. A reviewer noticed this evening that at least 14 of the 86 agent merges since 16 December did not have it, probably more. From today: #198, #200, #201, #202, #204, #205, #206, #209 and #210. I merged several of these myself, on the wrong assumption that PRs with only documents do not need the run.
>
> The descriptions say so or name only single gates, but the lists you accepted do not name it. A missing item in a list blocks an approval if a review finds it in time. No review did.
>
> What limits the damage: on all 86, the four required CI checks were green on the final commit before the merge. CI runs the same gates; only the mutation check and the coverage run differ in detail. You accepted a missing local run openly twice, in the lists of #196 and #203.
>
> The rules do not say clearly whether these count as merges outside the conditions. If they do, agent merges stop until you decide. So nothing is merged before your answer; #213, #214 and #212 wait.

Options, as shown:

- "Go on, keep them (Recommended)": "All of them stay merged and do not count as merges outside the rules. From now on no PR is merged without either a green full run or an item about it in the list you accepted. A spec PR records your answer." **Selected.**
- "Go on, but count them": "They stay merged, but the record counts them as merges outside the rules. Agent merges go on, with the same condition from now on. A spec PR records your answer."
- "Stop agent merges": "The agents prepare everything, but you merge yourself until you decide otherwise. #213, #214 and #212 wait for you."

### LG2

> How should the rule for the full local gate run be from now on?
>
> Today every PR needs it, and again after every rebase. Because `main` only takes up-to-date branches, each merge forces all waiting PRs to rebase. With about eight PRs waiting tonight, that means many extra runs of about 20 minutes each, and one Mac is too short of memory for them at the moment.
>
> What the local run adds to CI: failures show up before the push, and a second machine confirms the result. CI runs the gates on the final commit in any case, and both reviews look at every new commit again.
>
> Whatever you choose, a spec PR changes the text, and you see its list before it is merged. Until then the present rule holds, and each exception is named in the list of the PR.

Options, as shown:

- "Once, code PRs only (Recommended)": "PRs that change code or tests need one green full run before they open, and no second one after a rebase that changes none of their lines. PRs that change only documents need none; CI is enough for them." **Selected.**
- "Once, for every PR": "PRs with only documents need one green full run too. No second run after a rebase that changes none of the PR's lines."
- "Keep it as written": "Every PR, and again after every rebase. This is the strictest way and costs about 20 minutes more for each PR and each rebase."

## What the agent wrote and André did not

- **What counts as a document.** LG2 names code and tests on one side and documents on the other. It does not say where configuration, lockfiles, policies and workflows belong. In the rule, only Markdown files count as documents, and every other file counts as code. A Markdown file counts as a document also if it holds a script, as `docs/agents/review-identity.md` does, or settings of a gate, as the records in `.archgate/adrs/` do.
- **One gate that CI does not run in full yet.** The question named the mutation check and the coverage run as the differences between CI and the local run. There is a third: until ticket 118 is merged, G1 in CI skips rules that a change to `docs/adr/` or `.archgate/` can break. Until then the rule asks for that one gate, run locally, where a PR with only documents changes one of these folders.
- **A rebase, and a later change.** LG2 says that a rebase needs no second run if it changes none of the PR's lines. The rule reads this for a rebase between the run and the opening too. LG2 does not say what a fix after a review needs. The rule keeps what spec §6.1, step 8, asked for before: a new run.
- **A PR that starts as a draft.** LG2 asks for the run before a PR opens. In spec §6.1, *Draft-first handoff*, the draft opens first, because its number is needed. There the run comes before the PR is marked ready.
- **What a missing run means.** LG1 says that no PR is merged from now on without a green run or an accepted item about it. The rule makes this part of the agent-merge conditions, so a merge without either counts toward spec §13's first trigger.
- **Where it is written.** The two decisions have this record of their own. There is no new ADR. ADR 0017 asks for one quality standard locally and in CI, for one reason because agents then meet it before they push. It gets a dated note: the standard stays the same, but a PR that changes only documents meets it first in CI.

## Follow-up

`skills/ship/SKILL.md` asks for the full run on every PR and again after every rebase. A spec-kind PR may not change `skills/**`, so a `chore/skills-*` PR brings the rule into the skill. Until then the skill is read with spec §9.3, condition 4.
