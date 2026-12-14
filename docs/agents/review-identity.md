# Review identity: glenn-the-frog

The agents hold a second GitHub identity for the review loop, distinct from the
agent identity that pushes and opens PRs. This page is the operational contract;
the spec records the decisions (`identity.approvers`, spec §9.3, operator
decisions 2026-12-09 and 2026-12-14).

## What it is

- **Account:** `glenn-the-frog`, an `admin` collaborator on `r3dlex/superman`
  (recorded on 2026-12-14, spec §9.3). Whoever holds its token can change the
  repository's settings, rulesets and collaborators, and the tag ruleset lists
  the admin role as a bypass actor, so this identity can create, move or delete
  tags, including the `v*` tags ADR 0006 reserves to André. Only the fence
  below holds these powers back.
- **Role:** review actions on PRs authored by the agent identity
  (`r3dlex-superman-bot[bot]`): **approve**, **request changes**, comment,
  re-request review. Its exact-head `APPROVED` satisfies `merge-ready` like any
  approver; its `CHANGES_REQUESTED` blocks like any approver's. Once the
  agent-merge amendment is on `main`, an agent may also **merge** such a PR as
  this identity (see Merging).
- **It never** pushes branches or opens PRs: that stays the agent identity.
- **It never** dismisses a review, resolves another reviewer's thread, updates a
  PR's branch, merges with `--admin`, or changes settings, rulesets,
  collaborators or tags. André's `CHANGES_REQUESTED` stands until André changes
  it.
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

An approval that an agent's merge relies on takes the form in Merging.

Equivalent with the env var:

```bash
env -u GH_TOKEN -u GITHUB_TOKEN GH_CONFIG_DIR="$HOME/.config/superman-reviewer/gh" gh pr review <pr> --approve
```

Verify the identity before relying on it:

```bash
~/.config/superman-reviewer/review-gh auth status   # account glenn-the-frog
~/.config/superman-reviewer/review-gh api /user --jq .login
```

## Merging

Spec §9.3 lists the agent-merge conditions (operator decision 2026-12-14,
`.scratch/superman-v0/agent-merge-decisions.md`). On the PR's current head:

1. Once the code review of condition 2 leaves no finding open on the reviewed
   head, approve that head with a body that names it, each axis's result and
   each accepted answer. This form binds the approval to the reviewed head, so a
   later push leaves it on a stale head:

   ```bash
   ~/.config/superman-reviewer/review-gh api --method POST repos/r3dlex/superman/pulls/<pr>/reviews -f commit_id=<reviewed head> -f event=APPROVE -F body=@<file>
   ```

2. When conditions 1 to 4 hold, check the identity, then run `merge-ready`
   without an inherited token:

   ```bash
   ~/.config/superman-reviewer/review-gh api /user --jq .login   # prints glenn-the-frog
   env -u GH_TOKEN -u GITHUB_TOKEN GH_CONFIG_DIR="$HOME/.config/superman-reviewer/gh" superman merge-ready <pr>
   ```

   The check is needed because the wrapper uses an inherited `GH_TOKEN` when
   `GH_TOKEN_GLENN_THE_FROG` is not loaded, and then acts as whatever account
   that token belongs to.

3. When `merge-ready` exits 0, run the printed command's arguments unchanged
   through the wrapper:

   ```bash
   ~/.config/superman-reviewer/review-gh pr merge <pr> --repo r3dlex/superman --squash --match-head-commit <head sha>
   ```

When a condition fails, leave the PR unmerged: fix the cause, or hand the PR to
André with the failing condition named. The merge goes through this wrapper
only: `audit` flags a merge by the agent identity, and ambient personal `gh`
would record André as the merge actor.

## On another machine

The account and its config are per-machine setup, like the App key. To make the
review identity usable somewhere new: export the same token as
`GH_TOKEN_GLENN_THE_FROG` in the shell's exports file and run
`gh auth login --with-token` under a dedicated `GH_CONFIG_DIR`. The account's
role belongs to the repository, not the machine: it is `admin` on
`r3dlex/superman` (spec §9.3), set by an org admin or repo admin. The wrapper
and this doc apply unchanged.
