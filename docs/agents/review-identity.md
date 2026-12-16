# Review identity: glenn-the-frog

The agents hold a second GitHub identity for review actions and merges,
distinct from the agent identity that pushes and opens PRs. This page is the
operational contract; the spec records the decisions (`identity.approvers`,
spec §9.3, operator decisions 2026-12-09, 2026-12-14 and 2026-12-16).

## What it is

- **Account:** `glenn-the-frog`, an `admin` collaborator on `r3dlex/superman`
  (recorded on 2026-12-14, spec §9.3). Whoever holds its token can change the
  repository's settings, rulesets and collaborators, and the tag ruleset lists
  the admin role as a bypass actor, so this identity can create, move or delete
  tags, including the `v*` tags ADR 0006 reserves to André. It is also an
  owner of the `r3dlex` organization, which makes it `admin` on every
  repository of the organization; spec §9.3 gives it acts on `r3dlex/superman`
  only, and the fence's "every other act on the forge" covers every other
  repository. Only the fence below holds these powers back.
- **Role:** review actions on PRs authored by the agent identity
  (`r3dlex-superman-bot[bot]`): **approve**, **request changes**, comment,
  re-request review. Its exact-head `APPROVED` satisfies `merge-ready` like any
  approver; its `CHANGES_REQUESTED` blocks like any approver's. An agent may
  also **merge** such a PR as this identity (see Merging).
- **Its acts:** as the review identity an agent reads `r3dlex/superman`, takes
  the review actions §9.3 listed on 2026-12-09 (approve, request changes,
  comment and re-request review), and, under the 2026-12-14 amendment, merges
  with the printed command. Every other act on the forge is the agent
  identity's or André's: pushing branches and opening PRs stay the agent
  identity's.
- **It never** resolves a review thread, updates a PR's branch, merges with
  `--admin`, or changes settings, rulesets, collaborators or tags. A thread it
  opened is André's to resolve: the agent identity resolves no approver's
  thread (spec §6.1, step 8), and `main`'s ruleset requires every thread
  resolved before a merge.
- **No agent**, under either identity, dismisses a review. André's
  `CHANGES_REQUESTED` stands until André changes it.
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

Use the wrapper — review actions must never run under ambient personal `gh`.
Check the identity before the first use: when `GH_TOKEN_GLENN_THE_FROG` is not
loaded, an inherited `GH_TOKEN` or `GITHUB_TOKEN` wins, and the wrapper then
acts as whatever account that token belongs to.

```bash
~/.config/superman-reviewer/review-gh auth status   # account glenn-the-frog
~/.config/superman-reviewer/review-gh api /user --jq .login
```

Then:

```bash
~/.config/superman-reviewer/review-gh pr review <pr> --approve
~/.config/superman-reviewer/review-gh pr review <pr> --request-changes --body "…"
~/.config/superman-reviewer/review-gh pr comment <pr> --body "…"
```

An approval that an agent's merge relies on takes the form in Merging.

**(2026-12-16)** The record of André's answer in condition 6's dialog is no
review action: it is the agent identity's comment, posted as
`r3dlex-superman-bot[bot]` (spec §9.3, *Agent identity*), not through this
wrapper (decisions AM6, AM9).

## Merging

Spec §9.3 lists the agent-merge conditions (operator decision 2026-12-14,
`.scratch/superman-v0/agent-merge-decisions.md`). Every command below runs
without an inherited `GH_TOKEN` or `GITHUB_TOKEN`. On the PR's current head:

1. Check the identity before the wrapper's first use:

   ```bash
   env -u GH_TOKEN -u GITHUB_TOKEN ~/.config/superman-reviewer/review-gh api /user --jq .login   # prints glenn-the-frog
   ```

2. Check condition 6. If the PR makes a change for which the spec or
   `WORKFLOW.md` gives André an act by name, find that act recorded as spec
   §9.3's condition 6 says: a review or a comment that he makes himself on the
   PR, a dialog that the PR's decision record reproduces verbatim, or, for the
   agent's own choices, the agent identity's record of a dialog. Read every
   review, comment and review comment from his account, `br4vesirrobin`, with
   its time:

   ```bash
   env -u GH_TOKEN -u GITHUB_TOKEN ~/.config/superman-reviewer/review-gh api --paginate repos/r3dlex/superman/pulls/<pr>/reviews --jq '.[] | select(.user.login == "br4vesirrobin") | [.submitted_at, .state, .commit_id, .body] | @tsv'
   env -u GH_TOKEN -u GITHUB_TOKEN ~/.config/superman-reviewer/review-gh api --paginate repos/r3dlex/superman/issues/<pr>/comments --jq '.[] | select(.user.login == "br4vesirrobin") | [.created_at, .body] | @tsv'
   env -u GH_TOKEN -u GITHUB_TOKEN ~/.config/superman-reviewer/review-gh api --paginate repos/r3dlex/superman/pulls/<pr>/comments --jq '.[] | select(.user.login == "br4vesirrobin") | [.created_at, .body] | @tsv'
   ```

   These reads select by login: they show what his account wrote, not who
   typed it (spec §9.3, *Residual risk*). A dialog that the PR's decision
   record reproduces is read in that record, as `agent-merge-decisions.md`
   reproduces AM1 to AM4.

   **(2026-12-16, decisions AM5 to AM18)** For the agent's own choices, read
   the PR's description, whose section "Agent's choices for review" holds the
   list, and the agent identity's comments: first each one's id, times and
   whether its rendered text mentions `br4vesirrobin`, then their text:

   ```bash
   env -u GH_TOKEN -u GITHUB_TOKEN ~/.config/superman-reviewer/review-gh api repos/r3dlex/superman/pulls/<pr> --jq .body
   env -u GH_TOKEN -u GITHUB_TOKEN ~/.config/superman-reviewer/review-gh api --paginate -H "Accept: application/vnd.github.full+json" repos/r3dlex/superman/issues/<pr>/comments --jq '.[] | select(.user.login == "r3dlex-superman-bot[bot]") | [.id, .created_at, .updated_at, (.body_html | test("class=\"user-mention[^\"]*\"[^>]*href=\"https://github.com/br4vesirrobin\""))] | @tsv'
   env -u GH_TOKEN -u GITHUB_TOKEN ~/.config/superman-reviewer/review-gh api --paginate repos/r3dlex/superman/issues/<pr>/comments --jq '.[] | select(.user.login == "r3dlex-superman-bot[bot]") | .body'
   ```

   A description without that section stops the merge until the agent adds
   the section (AM18). Unless the section reads "none": while no comment of
   the agent identity records an answer of André's on the list, his act is a
   review or a comment of his read above; once one does, the act is recorded
   when the latest such comment:

   - carries the question, every option offered, his selection, his note if
     he wrote one, the list and the head commit at that moment;
   - mentions him outside code (the fourth column is `true`) and was never
     edited (its two times are equal);
   - holds a selection that accepts the whole list, with or without a note;
   - lists the description's items as text, bullets and numbering ignored;
   - is newer than every review, comment and review comment of his read above.

   Otherwise the PR waits for a new dialog, whatever a newer review or
   comment of his says (AM17). The decisions record lists the
   acts found on 2026-12-15; an act of the kind counts whether or not the
   list names it.

3. A finding of medium severity or above is closed in one of three ways: fixed
   on a new head; withdrawn by the axis that raised it, or by a fresh review of
   that axis on the same head; or answered by the session that authored the
   change and accepted by a later fresh review of that axis, which may also
   re-raise it. An answer alone closes nothing. A context that reviews the
   change is given the diff, the decisions and standards it is judged by, the
   earlier findings and the answer to each; it is not given the argument for the
   change, or the authoring conversation. Each axis also reports every choice
   of the agent that the list of condition 6 omits (spec §9.3, condition 2).

   Once every axis of the code review of condition 2 approves the reviewed
   head, approve that head with a body that names it, every review verdict
   given on it, in order, and every finding left open; and that names each
   finding of medium severity or above raised on the PR as fixed (on which
   head), withdrawn (by which review, with its reason) or answered and
   accepted (by which review). This form binds the approval to the reviewed
   head, so a later push leaves it on a stale head:

   ```bash
   env -u GH_TOKEN -u GITHUB_TOKEN ~/.config/superman-reviewer/review-gh api --method POST repos/r3dlex/superman/pulls/<pr>/reviews -f commit_id=<reviewed head> -f event=APPROVE -F body=@<file>
   ```

4. When conditions 1 to 4 and 6 hold, run `merge-ready` from an unmodified
   checkout of the current `main`, never from the PR's worktree. `merge-ready`
   reads its checker and `superman.config.json` from the working directory, so
   in the PR's worktree the PR's own code and config would judge the PR.
   `<checkout>` is the checkout of `r3dlex/superman` you work from:

   ```bash
   git -C <checkout> fetch origin main
   git -C <checkout> worktree add --detach "$TMPDIR/superman-main-<pr>" origin/main
   cd "$TMPDIR/superman-main-<pr>"
   env -u GH_TOKEN -u GITHUB_TOKEN GH_CONFIG_DIR="$HOME/.config/superman-reviewer/gh" <pinned deno> run --no-prompt --no-config --no-lock --no-npm --no-remote --allow-read --allow-write --allow-env --allow-run src/main.ts merge-ready <pr>
   ```

   `src/main.ts` is `superman`, launched as in `WORKFLOW.md`'s bootstrap
   table. `merge-ready` writes its receipt into this worktree's git directory,
   which `git worktree remove` deletes with it. Still in the worktree, copy the
   receipt into the receipts directory of `<checkout>`, then remove the
   worktree:

   ```bash
   mkdir -p "$(git -C <checkout> rev-parse --path-format=absolute --git-path superman/receipts)"
   cp "$(git rev-parse --path-format=absolute --git-path superman/receipts)"/merge-ready-<head sha>-*.json "$(git -C <checkout> rev-parse --path-format=absolute --git-path superman/receipts)"/
   cd <checkout>
   git worktree remove "$TMPDIR/superman-main-<pr>"
   ```

   The receipt then lies in `<checkout>`'s `git rev-parse --git-path
   superman/receipts`: `.git/superman/receipts/` in the main checkout, or
   `.git/worktrees/<name>/superman/receipts/` in a linked worktree, which goes
   when that worktree is removed. It stays a local file; nothing of it reaches
   the forge.

5. When `merge-ready` exits 0, run the printed command's arguments unchanged in
   one command line that drops both inherited tokens, checks the wrapper's
   login and only then merges:

   ```bash
   env -u GH_TOKEN -u GITHUB_TOKEN sh -c '[ "$(~/.config/superman-reviewer/review-gh api /user --jq .login)" = glenn-the-frog ] && ~/.config/superman-reviewer/review-gh pr merge <pr> --repo r3dlex/superman --squash --match-head-commit <head sha>'
   ```

When a condition fails, leave the PR unmerged. A finding raised later, or a
head that moved (a fix, or a rebase onto a moved base), sends the PR back to
the code review of condition 2 (step 8 of a `ship` run): the agent identity
pushes any fix, and the review runs on the new head before a new approval. A
condition that no fix meets goes to André, with the failing condition named.
The merge goes through this wrapper only: `audit` flags a merge by the agent
identity, and ambient personal `gh` would record André as the merge actor.

## On another machine

The account and its config are per-machine setup, like the App key. To make the
review identity usable somewhere new: export the same token as
`GH_TOKEN_GLENN_THE_FROG` in the shell's exports file and run
`gh auth login --with-token` under a dedicated `GH_CONFIG_DIR`. The account's
role belongs to the repository, not the machine: it is `admin` on
`r3dlex/superman` (spec §9.3), set by an org admin or repo admin. The wrapper
and this doc apply unchanged.
