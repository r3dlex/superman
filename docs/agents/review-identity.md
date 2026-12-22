# Review identity: glenn-the-frog

The agents hold a second GitHub identity for review actions and merges,
distinct from the agent identity that pushes and opens PRs. This page is the
operational contract; the spec records the decisions (`identity.approvers`,
spec §9.3, operator decisions 2026-12-09, 2026-12-14, 2026-12-16 and
2026-12-22).

## What it is

- **Account:** `glenn-the-frog`, an `admin` collaborator on `r3dlex/superman`
  (recorded on 2026-12-14, spec §9.3). Whoever holds its token can change the
  repository's settings, rulesets and collaborators, and the tag ruleset lists
  the admin role as a bypass actor, so this identity can create, move or delete
  tags. The packaging amendment supersedes André-only tag authority: the
  reviewed release workflow alone is authorized to create release tags for
  merged non-`none` PRs under spec §12.2 (except the one-time human-authorized
  first-publication path in `spec/superman-v0-release`); no agent identity is
  authorized to create, update or delete tags
  or publish; the fence below forbids tag creation, moving or deletion, and
  publication (this identity's admin bypass remains a technical permission the
  fence forbids using, §9.3). It is also an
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
  with the printed command. Every other act by an agent on the forge is the agent
  identity's or André's, except the reviewed release workflow's §12.2
  tag/release/npm publication: pushing branches and opening PRs stay the agent
  identity's.
- **It never** resolves a review thread, updates a PR's branch, merges with
  `--admin`, creates, moves or deletes tags, publishes release artifacts, or
  changes settings, rulesets or collaborators. A thread it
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

2. Check condition 6. Read the PR's head and description, every review,
   comment and review comment from André's account, `br4vesirrobin`, the
   agent identity's comments and the review identity's approving reviews,
   one JSON line per item:

   ```bash
   env -u GH_TOKEN -u GITHUB_TOKEN ~/.config/superman-reviewer/review-gh api repos/r3dlex/superman/pulls/<pr> --jq '{head: .head.sha, body} | @json'
   env -u GH_TOKEN -u GITHUB_TOKEN ~/.config/superman-reviewer/review-gh api --paginate repos/r3dlex/superman/pulls/<pr>/reviews --jq '.[] | select(.user.login == "br4vesirrobin" or (.user.login == "glenn-the-frog" and .state == "APPROVED")) | {login: .user.login, id, submitted_at, state, commit_id, body} | @json'
   env -u GH_TOKEN -u GITHUB_TOKEN ~/.config/superman-reviewer/review-gh api --paginate -H "Accept: application/vnd.github.full+json" repos/r3dlex/superman/issues/<pr>/comments --jq '.[] | select(.user.login == "br4vesirrobin" or .user.login == "r3dlex-superman-bot[bot]") | {login: .user.login, id, created_at, updated_at, mention: (.body_html | test("class=\"user-mention[^\"]*\"[^>]*href=\"https://github.com/br4vesirrobin\"")), body} | @json'
   env -u GH_TOKEN -u GITHUB_TOKEN ~/.config/superman-reviewer/review-gh api --paginate repos/r3dlex/superman/pulls/<pr>/comments --jq '.[] | select(.user.login == "br4vesirrobin") | {id, created_at, updated_at, body} | @json'
   ```

   These reads select by login: they show what his account wrote, not who
   typed it (spec §9.3, *Residual risk*). Against either a dialog record (its
   `created_at`) or André's approving review (its `submitted_at`), a comment
   or review comment of his is newer when its `created_at` or `updated_at`
   is later, and a review of his is newer when its `submitted_at` is later
   (a review has only its `submitted_at`; AM12, AM21).

   If the PR makes a change for which the spec or `WORKFLOW.md` gives André
   an act by name, find that act recorded as spec §9.3's condition 6 says: a
   review or a comment that he makes himself on the PR, read above, or a
   dialog that the PR's decision record reproduces verbatim, read in that
   record as `agent-merge-decisions.md` reproduces AM1 to AM4. The decisions
   record lists the acts found on 2026-12-15; an act of the kind counts
   whether or not the list names it.

   **(2026-12-16, decisions AM5 to AM21)** For the agent's own choices, the
   list is the description's section "Agent's choices for review". A
   description without that section stops the merge until the agent adds
   the section (AM18). Compare the section with the quote in the review
   identity's latest `APPROVED` review whose `commit_id` is the head read
   above, as text, ignoring bullets, numbering and quote markers; if they
   differ, the PR goes back to review (step 3), and to André if its items
   changed (AM19). If no `APPROVED` review of the review identity exists on
   that head yet, this comparison cannot pass until step 3 posts one on that
   head quoting the section, and the agent verifies it before merging in
   step 5 (spec §9.3, condition 2; step 4). Unless the section reads "none",
   the agent identity's comments that record an answer of André's on the
   list decide:

   - While there is none, his act is a review of his whose `state` is
     `APPROVED` and whose `commit_id` is the head read above, only if no
     comment, review comment or review of his is newer than its
     `submitted_at`; any newer review, comment or review comment of his,
     whatever it says, makes the PR wait for a dialog, while older comments
     or reviews before his approval that are not newer than it do not block
     (AM20, AM21). Where he has no `APPROVED` review on that head, any other
     review or comment of his makes the agent ask him in a dialog (AM20).
   - Once there is one, the act is recorded when the latest such record
     carries the question, every option offered, his selection, his note if
     he wrote one, the list and the head commit at that moment; has
     `mention` true and equal `created_at` and `updated_at`; holds a
     selection that accepts the whole list, with or without a note; lists
     the section's items as text, ignoring bullets, numbering and quote
     markers; and no review, comment or review comment of his is newer than
     it. Otherwise the PR waits for a new dialog, whatever a newer review or
     comment of his says (AM17).

   **(2026-12-22, decision AM25)** Three things in a record of a dialog answer
   are fixed. Its first words are the label `**Choice record: accepted.**`, or
   `**Choice record: not accepted.**` for every other answer. The list has the
   heading `## Agent's choices for review`. It is the last section, and nothing
   follows it. The mention of André's account, the head at the dialog, the
   question, the options, the selection and the note have to be there too, in
   any layout. An example:

   ```markdown
   **Choice record: accepted.** André (@br4vesirrobin) answered the dialog on this PR's list on <date> at <time> UTC. This comment records the answer. It was given in a dialog of an agent session, not posted from André's account.

   **Head at the dialog:** `<head sha>`

   **Question:**

   > <the question, word for word>

   **Options, as shown:** <each option with its label and its description>

   **Selection:** "<the label>"

   **Note:** <the note, word for word, or "none">

   ## Agent's choices for review

   <the section of the description, word for word>
   ```

   A record in an older form does not pass the comparison in step 5. Post it
   again in this form as a new comment. The answer stays the same, so André is
   not asked again (AM15). For every record that you post again, whatever the
   reason:

   - Post only the latest record again, never an older one.
   - Repeat the reads above directly before. If anything from André's account
     is newer than the first record of that answer, do not post it again: the
     PR needs a new dialog (AM12, AM17).
   - After its first paragraph, the new record names the first one with its
     link and its time: `**First record:** <link>, <created_at>`.
   - "Newer than the record" above then means newer than that first record's
     `created_at`. Otherwise the new record would hide what André wrote.

   If the section reads "none" but the PR has a record, compare that record
   too: a list that was changed to "none" after André's answer needs a new
   dialog (AM11, AM19).

   **(2026-12-22, decisions AM22 to AM24)** If the PR has no record of a dialog
   answer and nothing from André's account, a standing acceptance can take the
   dialog's place (spec §9.3, condition 6). Its register is the conversation
   of PR #204. Run the reads of reviews, comments and review comments above
   for that PR too, and read when it merged:

   ```bash
   env -u GH_TOKEN -u GITHUB_TOKEN ~/.config/superman-reviewer/review-gh api repos/r3dlex/superman/pulls/204 --jq .merged_at
   ```

   These reads do not show a deleted comment. Read the deletions on the
   register from its timeline:

   ```bash
   env -u GH_TOKEN -u GITHUB_TOKEN ~/.config/superman-reviewer/review-gh api graphql -f query='{ repository(owner:"r3dlex",name:"superman"){ pullRequest(number:204){ timelineItems(last:100,itemTypes:[COMMENT_DELETED_EVENT]){ nodes{ ... on CommentDeletedEvent{ createdAt deletedCommentAuthor{ login } } } } } } }' --jq '.data.repository.pullRequest.timelineItems.nodes[] | @json'
   ```

   If the instruction names the merge of a PR as its end, read that PR:

   ```bash
   env -u GH_TOKEN -u GITHUB_TOKEN ~/.config/superman-reviewer/review-gh api repos/r3dlex/superman/pulls/<end pr> --jq '{state, merged_at} | @json'
   ```

   Of everything on the register that is newer than its merge, only the newest
   entry decides. The instruction is in force if all of this holds:

   - The newest entry is a comment by `br4vesirrobin` with equal `created_at`
     and `updated_at`. An edited comment counts from its `updated_at`. A
     comment by `r3dlex-superman-bot[bot]` is a stop notice.
   - It accepts the lists of the agent's own choices, and names this PR's
     branch or number, or the ticket whose own branch this PR comes from.
   - No `CommentDeletedEvent` for a comment by `br4vesirrobin` or by the agent
     identity is newer than it. This read shows the agent identity as
     `r3dlex-superman-bot`, without the `[bot]` that the other reads show. A
     deletion without an author's login ends the instruction too.
   - Its end has not come: the date has not passed in UTC, or the PR that it
     names as its end is open. Closed without a `merged_at` means paused, with a
     `merged_at` ended. Whoever reopens that PR makes the instruction count
     again.

   Otherwise the PR needs a dialog.

   When you find that an instruction is paused, tell André so in the session.
   When it has ended, tell André in the session before you go on: what ended
   it, and that every list needs a dialog until André writes a new instruction
   there. If André asked a question there, answer it there as the agent
   identity. The question ends the instruction like any other comment, and the
   answer does not bring it back.

   If André tells you in a session to stop, stop at once and post a comment on
   PR #204 as the agent identity, not through this wrapper. It is the stop
   notice that every other session reads.

   A new instruction replaces the one before it and adds nothing to it. If it
   drops a ticket, a branch or a PR that the earlier one still covered, tell
   André so in the session, name what is no longer covered, and offer a
   wording that contains both groups. Until André posts it, only the newest
   instruction counts.

   When you propose a wording, name every PR that is meant, a spec-kind PR by
   its branch or number, and prefer a date as the end: it does not depend on
   what an agent does with a PR. For example:

   ```text
   I accept the lists of agent's choices for ticket/superman-v0-72 and ticket/superman-v0-111 until 2026-12-31.
   ```

   After both axes have approved the head and found the PR covered (step 3),
   the agent identity records it on the PR in this form, without a question,
   options or a selection:

   ```markdown
   **Choice record: standing acceptance.** André (@br4vesirrobin) was not shown this list in a dialog. This comment records a standing acceptance (spec §9.3, condition 6, AM22).

   **Weakened gates:** <each with its old and its new value, or "none">

   **Instruction**, written by André at <created_at>, https://github.com/r3dlex/superman/pull/204#issuecomment-<id>:

   > <the comment, word for word>

   **Covers this PR through:** "<the words that name it>"
   **End:** "<the words that name it>", not reached
   **Head:** `<head sha>`, on which both review axes found the PR covered

   ## Agent's choices for review

   <the section of the description, word for word>
   ```

   The record counts under the same terms as a dialog record: `mention` true,
   equal `created_at` and `updated_at`, and the section's items as its list.
   If the list changes after the record, the PR goes back to review (step 3)
   and gets a new record; this takes the place of André's new dialog. If André
   replaces the instruction and the new one names this PR again, both axes give
   a new finding on whether it is covered, and the PR gets a new record.

   The section starts with the weakened gates, each as an item of its own, and
   so does your message to André after the merge (spec §9.3, condition 6).

3. A finding of medium severity or above is closed in one of three ways: fixed
   on a new head; withdrawn by the axis that raised it, or by a fresh review of
   that axis on the same head; or answered by the session that authored the
   change and accepted by a later fresh review of that axis, which may also
   re-raise it. An answer alone closes nothing. A context that reviews the
   change is given the diff, the decisions and standards it is judged by, the
   earlier findings and the answer to each; it is not given the argument for the
   change, or the authoring conversation. Each axis also reports every choice
   of the agent that the list of condition 6 omits (spec §9.3, condition 2).
   Where a standing acceptance is to take the place of the dialog, each axis
   also says in its verdict whether it covers the PR, with the instruction,
   the words that cover the PR, and a finding on each exclusion, the three
   *Not covered* points of spec §9.3, condition 6. It names every gate that
   the PR weakens, with its old and its new value, or says that there is
   none.

   Once every axis of the code review of condition 2 approves the reviewed
   head, approve that head with a body that names it, every review verdict
   given on it, in order, and every finding left open; and that names each
   finding of medium severity or above raised on the PR as fixed (on which
   head), withdrawn (by which review, with its reason) or answered and
   accepted (by which review); and that quotes the PR description's section
   "Agent's choices for review" as the reviewers checked it, a section that
   reads "none" as "none" (spec §9.3, condition 2, AM19). The quote is the last
   section of the body, under the heading `## Agent's choices for review` and
   outside a block quote (AM25). An approval that replaces an earlier one on the
   same head needs the quote again: only the latest counts. This form binds
   the approval to the reviewed head, so a later push leaves it on a stale
   head:

   ```bash
   env -u GH_TOKEN -u GITHUB_TOKEN ~/.config/superman-reviewer/review-gh api --method POST repos/r3dlex/superman/pulls/<pr>/reviews -f commit_id=<reviewed head> -f event=APPROVE -F body=@<file>
   ```

4. Where the PR needs the full local gate run, condition 4 also asks for that
   run, or for an item in the accepted list that says it is missing
   (2026-12-22, LG1 and LG2).
   When conditions 1 to 4 and 6 hold, run `merge-ready` from an unmodified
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

5. Write the script of *The comparison before the merge*, below, to a file, in
   the version that `main` holds:

   ```bash
   git -C <checkout> show origin/main:docs/agents/review-identity.md | sed -n '/^```js$/,/^```$/p' | sed '1d;$d' > "$TMPDIR/choices-check.js"
   ```

   When `merge-ready` exits 0, run the printed command's arguments unchanged in
   one command line that drops both inherited tokens, checks the wrapper's
   login, runs the script and only then merges. The line compares the script's
   output with the expected sentence, so a missing or empty file stops the merge
   too.
   For a PR that merges on a standing acceptance, repeat the reads of the
   register and of the PR directly before this command. If no instruction that
   names the PR is in force, or the PR now holds anything from André's account,
   do not merge; the PR needs a dialog. If the instruction in force is a newer
   one than the record quotes, do not merge before both axes have given a new
   finding and the PR has a new record (step 2).

   ```bash
   env -u GH_TOKEN -u GITHUB_TOKEN sh -c '[ "$(~/.config/superman-reviewer/review-gh api /user --jq .login)" = glenn-the-frog ] && [ "$(<pinned deno> run --no-prompt --no-config --no-lock --no-npm --no-remote --allow-env=HOME --allow-run="$HOME/.config/superman-reviewer/review-gh" "$TMPDIR/choices-check.js" <pr> <head sha>)" = "choices agree: PR <pr>, head <head sha>" ] && ~/.config/superman-reviewer/review-gh pr merge <pr> --repo r3dlex/superman --squash --match-head-commit <head sha>'
   ```

   If the script refuses, its message says why. A missing quote needs a new
   approval that has it. A missing record is posted only if the dialog took
   place, from its saved answer, or if a standing acceptance covers the PR
   (step 2). If no dialog took place, the dialog is what is missing: ask André,
   and never write a record without it. A malformed record is posted again
   under the conditions of step 2. If a text differs from the description, the
   PR goes back to review (step 3), and to André if the items changed. If only
   an introductory sentence changed, the record is posted again under the same
   conditions and says that this sentence is newer than the dialog.

   After the merge of a PR on a standing acceptance, your next message to
   André starts with every gate that it weakened, with the old and the new
   value. It then names each PR merged this way, links its record, and states
   every item that splits a ticket, changes an earlier decision or gives up a
   protection. If André objects, open a follow-up ticket or PR, and do not use
   the instruction again until André has said in a session that it still
   holds. Other sessions go on until a stop notice or a comment of André's on
   the register ends it (spec §9.3, condition 6, *After the merge*).

When a condition fails, leave the PR unmerged. A finding raised later, or a
head that moved (a fix, or a rebase onto a moved base), sends the PR back to
the code review of condition 2 (step 8 of a `ship` run): the agent identity
pushes any fix, and the review runs on the new head before a new approval. A
condition that no fix meets goes to André, with the failing condition named.
The merge goes through this wrapper only: `audit` flags a merge by the agent
identity, and ambient personal `gh` would record André as the merge actor.

## The comparison before the merge

**(2026-12-22, decision AM25)** André let agent merges go on, with a check
before each: a script compares the section "Agent's choices for review" in the
description with its quote in the approval and with the choice record, and
refuses if they differ (spec §9.3, condition 5). Every session uses this
script, in the version on `main`. Ticket 122 builds the same check into
`merge-ready`. Once `spec/superman-v0-quote-check-activate` has switched it on,
this section goes.

The script compares the section line by line and ignores bullets, numbering,
quote markers and spacing. An introductory sentence is part of the section. A
section that reads `none` needs the quote, but no record. If the PR has a
record, that is compared all the same: a list that was changed to `none` after
André's answer needs a new dialog (AM11, AM19). Without a record, an approval
of the head by `br4vesirrobin` takes its place (AM20). In the approval and in
the record no section may follow the list.

A comment of the agent identity looks like a record if its first line contains
"choice record" or if it has the heading of the list, at any level. If the
latest such comment does not start with one of the three labels, the script
refuses, so that a mistyped refusal is not skipped. For the same reason a
standing acceptance does not count if any other such comment has the label of
a dialog answer or none of the labels. The one exception is a comment whose
first line says "standing acceptance": a mistyped record of a standing
acceptance can be corrected by a new one.

It reads only these three texts. Whether André has written something newer,
whether the rest of the record is right, whether a standing acceptance covers
the PR and whether the list is complete stay with steps 2 and 3.

```js
const [pr, head] = Deno.args;
const heading = "## Agent's choices for review";
const isHeading = (line) => /^ {0,3}##[ \t]+agent's choices for review[ \t]*#*[ \t]*$/i.test(line);
const labels = ["accepted", "not accepted", "standing acceptance"];
const looksLikeRecord = (text) => /^\s*.*choice record/i.test(text) || /^[>\s]*#+\s+agent.s choices for review/im.test(text);
const saysStanding = (text) => /^\s*.*standing acceptance/i.test(text);

function read(path) {
  const wrapper = `${Deno.env.get("HOME")}/.config/superman-reviewer/review-gh`;
  const args = ["api", "--paginate", "--slurp", `repos/r3dlex/superman/${path}`];
  const { success, stdout } = new Deno.Command(wrapper, { args }).outputSync();
  if (!success) refuse(`cannot read ${path}`);
  return JSON.parse(new TextDecoder().decode(stdout)).flat();
}

function refuse(reason) {
  console.error(`do not merge PR ${pr}: ${reason}`);
  Deno.exit(1);
}

function section(text, where, last = false) {
  const lines = (text ?? "").replaceAll("\r\n", "\n").split("\n");
  const starts = [];
  const ends = [];
  let fence = "";
  lines.forEach((line, index) => {
    const mark = /^ {0,3}(`{3,}|~{3,})/.exec(line)?.[1] ?? "";
    if (fence) {
      if (mark.startsWith(fence) && line.trim() === mark) fence = "";
      return;
    }
    fence = mark;
    if (isHeading(line)) starts.push(index);
    else if (/^ {0,3}#{1,2}(\s|$)/.test(line)) ends.push(index);
  });
  if (starts.length !== 1) refuse(`${where} has the heading "${heading}" ${starts.length} times, not once`);
  const end = ends.find((index) => index > starts[0]) ?? lines.length;
  if (last && end !== lines.length) refuse(`${where} has a section after "${heading}"`);
  const items = lines
    .slice(starts[0] + 1, end)
    .map((line) => line.replace(/^\s*(?:>\s*)*(?:(?:[-*+]|\d+[.)])\s+)?/, "").replace(/\s+/g, " ").trim())
    .filter((line) => line !== "");
  if (items.length === 0) refuse(`the section in ${where} is empty`);
  return items;
}

function compare(listed, text, where, last = false) {
  const there = section(text, where, last);
  const at = Array.from({ length: Math.max(listed.length, there.length) }, (_, index) => index).find(
    (index) => listed[index] !== there[index],
  );
  if (at !== undefined) refuse(`${where} differs from the description at line ${at + 1} of the section`);
}

function checkRecord(record, records) {
  if (!record.kind) refuse(`comment ${record.id} looks like a choice record, but does not start with a known label`);
  if (record.created_at !== record.updated_at) refuse(`record ${record.id} was edited`);
  if (record.kind === "not accepted") refuse(`record ${record.id} says that André did not accept the list`);
  const answer = records.find((other) => (other.kind ? other.kind !== "standing acceptance" : !saysStanding(other.body)));
  if (record.kind === "standing acceptance" && answer) {
    refuse(`record ${record.id} is a standing acceptance, but comment ${answer.id} is or may be the record of a dialog`);
  }
  compare(listed, record.body, `record ${record.id}`, true);
}

const byTime = (field) => (left, right) => Date.parse(left[field]) - Date.parse(right[field]) || left.id - right.id;

const [pull] = read(`pulls/${pr}`);
if (pull.head.sha !== head) refuse(`its head is ${pull.head.sha}`);
const listed = section(pull.body, "the description");

const approvals = read(`pulls/${pr}/reviews?per_page=100`)
  .filter((review) => review.state === "APPROVED" && review.commit_id === head)
  .sort(byTime("submitted_at"));
const approval = approvals.findLast((review) => review.user?.login === "glenn-the-frog");
if (!approval) refuse("the review identity has not approved this head");
compare(listed, approval.body, `approval ${approval.id}`, true);

const records = read(`issues/${pr}/comments?per_page=100`)
  .filter((comment) => comment.user?.login === "r3dlex-superman-bot[bot]" && looksLikeRecord(comment.body ?? ""))
  .map((comment) => ({ ...comment, kind: labels.find((label) => comment.body.startsWith(`**Choice record: ${label}.**`)) }))
  .sort(byTime("created_at"));
const record = records.at(-1);
if (record) checkRecord(record, records);
else if (listed.join("\n") !== "none" && !approvals.some((review) => review.user?.login === "br4vesirrobin")) {
  refuse("no comment of the agent identity looks like a choice record");
}
console.log(`choices agree: PR ${pr}, head ${head}`);
```

## On another machine

The account and its config are per-machine setup, like the App key. To make the
review identity usable somewhere new: export the same token as
`GH_TOKEN_GLENN_THE_FROG` in the shell's exports file and run
`gh auth login --with-token` under a dedicated `GH_CONFIG_DIR`. The account's
role belongs to the repository, not the machine: it is `admin` on
`r3dlex/superman` (spec §9.3), set by an org admin or repo admin. The wrapper
and this doc apply unchanged.
