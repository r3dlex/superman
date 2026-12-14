# Review identity: glenn-the-frog

The agents hold a second GitHub identity for the review loop, distinct from the
agent identity that pushes and opens PRs. This page is the operational contract;
the spec records the decisions (`identity.approvers`, spec §9.3, operator
decisions 2026-12-09 and 2026-12-14).

## What it is

- **Account:** `glenn-the-frog`, a `write` collaborator on `r3dlex/superman`.
- **Role:** review actions on PRs authored by the agent identity
  (`r3dlex-superman-bot[bot]`): **approve**, **request changes**, comment,
  re-request review. Its exact-head `APPROVED` satisfies `merge-ready` like any
  approver; its `CHANGES_REQUESTED` blocks like any approver's. Since 2026-12-14
  an agent may also **merge** such a PR as this identity (see Merging).
- **It never** pushes branches or opens PRs: that stays the agent identity.
- **It merges only** with the command `superman merge-ready` prints, and only
  when every agent-merge condition of spec §9.3 holds.
- **It never** reviews a PR authored by `glenn-the-frog` itself — GitHub
  forbids self-approval, and the identity exists to be distinct from the author.

## Credentials

- The token is `GH_TOKEN_GLENN_THE_FROG` in `~/.zsh_exports` (sourced by
  `~/.zshrc`). It is a classic PAT (`repo`, `workflow`), stored in the macOS
  keychain under the review config dir — never in a file, never committed,
  never exported as `GH_TOKEN`/`GITHUB_TOKEN` in an agent shell (the agent
  identity's `doctor` rules refuse that).
- Config dir: `~/.config/superman-reviewer/gh` (`SUPERMAN_REVIEWER_GH_CONFIG_DIR`),
  the counterpart of the agent identity's `SUPERMAN_AGENT_GH_CONFIG_DIR`.

## Usage

Use the wrapper — review actions must never run under ambient personal `gh`:

```bash
~/.config/superman-reviewer/review-gh pr review <pr> --approve
~/.config/superman-reviewer/review-gh pr review <pr> --request-changes --body "…"
~/.config/superman-reviewer/review-gh pr comment <pr> --body "…"
```

Equivalent with the env var:

```bash
GH_CONFIG_DIR="$HOME/.config/superman-reviewer/gh" gh pr review <pr> --approve
```

Verify the identity before relying on it:

```bash
~/.config/superman-reviewer/review-gh auth status   # account glenn-the-frog
~/.config/superman-reviewer/review-gh api /user --jq .login
```

## Merging

Spec §9.3 lists the five agent-merge conditions (operator decision 2026-12-14,
`.scratch/superman-v0/agent-merge-decisions.md`). When all five hold on the
PR's current head, run `merge-ready` as this identity and then the command it
prints, unchanged, through the wrapper:

```bash
GH_CONFIG_DIR="$HOME/.config/superman-reviewer/gh" superman merge-ready <pr>
~/.config/superman-reviewer/review-gh pr merge <pr> --repo r3dlex/superman --squash --match-head-commit <head sha>
```

`merge-ready` prints `gh pr merge …`; the wrapper runs that `gh` as the review
identity. When a condition fails, leave the PR unmerged: fix the cause, or hand
the PR to André with the failing condition named. The merge goes through this
wrapper only: `audit` flags a merge by the agent identity, and ambient personal
`gh` would record André as the merge actor.

## On another machine

The account and its config are per-machine setup, like the App key. To make the
review identity usable somewhere new: export the same token as
`GH_TOKEN_GLENN_THE_FROG` in the shell's exports file, run
`gh auth login --with-token` under a dedicated `GH_CONFIG_DIR`, and grant the
account `write` on `r3dlex/superman` (an org admin or repo admin does the
latter). The wrapper and this doc apply unchanged.
