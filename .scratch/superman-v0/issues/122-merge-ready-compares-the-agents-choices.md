# 122: `merge-ready` compares the list of the agent's choices with the approval and the record

**Milestone:** M8

**What to build:** Let `superman merge-ready` refuse a PR when the list of the agent's own choices is not the one that the reviewers checked and André accepted (spec §9.2, condition 9). The list stands in three places: in the PR's description, as a quote in the review identity's approval (AM19), and in the agent identity's choice record (AM9, AM22). Today `merge-ready` reads no such text: its `Review` type has no body (`d86acb90:src/forge.ts:16`), and it reads no comment. Four PRs were merged with a gap ([decisions](../agent-merge-decisions.md), AM25). Until this ticket and its follow-up are on `main`, a script makes the comparison (`docs/agents/review-identity.md`, *The comparison before the merge*).

**The setting.** `identity.reviewer` in `superman.config.json` is optional and names the one login in `identity.approvers` that agents use. Without it nothing changes: other repositories have no such identity, and an approver's own merge needs no quote. A login that is not in `identity.approvers` makes the config invalid.

**The rules**, where the setting is there:

1. **When it applies.** The reviewer's latest review is `APPROVED` on the head. If it is not, condition 9 is `n/a`. Either condition 3 then refuses, or another approver has approved the head, and one output line says that only that approver may merge.
2. **The description** has the section `## Agent's choices for review` once, and it is not empty.
3. **The quote.** That latest approval has the same section, once. An earlier approval of the same head does not count.
4. **`none`.** If the section reads `none` and no comment looks like a record (rule 5), none is needed. If the PR has a record, it is compared all the same: a list that was changed to `none` after André's answer, accepted or not, needs a new dialog (AM11, AM19).
5. **The record.** The latest choice record counts. A choice record is a comment by the agent identity that starts with `**Choice record: accepted.**`, `**Choice record: not accepted.**` or `**Choice record: standing acceptance.**`. No other wording is interpreted, but none is skipped either: a comment of the agent identity whose first line contains "choice record", in any letter case, or that has the heading of the list, at any level and also with a typographic apostrophe, looks like a record. If the latest such comment has none of the three labels, the condition fails. The latest record was never edited, its label is not `not accepted`, and it has the same section, once.
6. **Standing acceptance.** A record of a standing acceptance passes the same comparison. It does not count if the PR also has a record of a dialog (spec §9.3, condition 6, *Not covered: anything from André*). A comment that looks like a record and has none of the three labels counts as one here, because it may be a mistyped refusal, unless its first line says "standing acceptance", in any letter case.
7. **No record.** If no comment looks like a record, an approval of the head by another approver takes its place (AM20). PR #184 and five others were merged this way.
8. **The comparison** goes line by line, in order. It ignores bullets, numbering, quote markers, indentation, repeated spaces and empty lines. An introductory sentence is part of the section. A section ends at the next heading of level 1 or 2, so a text right after the list counts as a difference. In the approval and in the record no such heading follows the list.

Each refusal is one reason that starts with `condition 9:`. It names the review or the comment and, where texts differ, the first differing line of the section.

**Blocked by:** None

**Status:** ready-for-agent

**Kind:** behavior

**Protected-path follow-up:** `spec/superman-v0-quote-check-activate` sets `identity.reviewer` to `glenn-the-frog` in `superman.config.json`, which a ticket PR may not change, and removes the script and spec §9.3's outside comparison. The condition is off until then. Both PRs change how merges are checked, so André is asked about their lists in a dialog, whatever a standing acceptance names (spec §9.3, condition 6).

**Order:** soon, because each agent merge needs the script until then, but it blocks nothing.

- Ticket 116 changes `src/merge-ready.ts` too. Step C waits for 116, so 116 goes first if both are ready; the PR that merges second rebases.
- Ticket 117 changes `src/mergeReady/pathPolicy.ts`, and ticket 72 the gates and the coverage collector. Neither shares a source file with this ticket.
- Ticket 81 also has `merge-ready` read the description, for condition 8. The PR that merges second rebases.
- Ticket 111 changes imports in the same files. The PR that merges second rebases.
- Later tickets move these files: 126 `src/forge.ts`, 127 `src/config.ts` and `src/prBody.ts`, 132 `src/merge-ready.ts` and `src/mergeReady/`, the new module included. Landing before 126 is preferred, not required.

- [ ] **The setting first.** Tests show that a config with a valid `identity.reviewer` loads, and that one with a login outside `identity.approvers` is refused as an invalid config (exit 2).
- [ ] **Red step.** With the setting there, one test at the seam of `runMergeReady` is red before the check and green with it: all other conditions hold, the approval has no quote, and `merge-ready` exits 1 with a `condition 9:` reason. Before the check it exits 0 and prints the merge command.
- [ ] **The four real cases are refused,** each in its own test at the same seam. Description, approvals and record are the public texts of the PR, shortened, brought into the fixed forms and with the times they had. In the fixed forms, only the real gap is left. Each test has a counterpart that closes the gap and passes.

  | PR | The gap | Expected reason names |
  |---|---|---|
  | #183 | The quote (review 6428873490) and the record (issuecomment-7882363682) lack the same sentence of item 3 | the approval and the record. With the later, complete record (issuecomment-7883073688) only the approval |
  | #190 | Review 6431229616 quotes the list, the later review 6451476026 of the same head does not | the later approval |
  | #204 | Review 6463734359 has no quote; the record is complete | the approval |
  | #205 | Review 6464136436 says that the section with its 20 items was checked, and does not quote it | the approval |

- [ ] **Each rule has its own refusal test,** which differs from an accepted case in that one point: no section; an empty one; two of them; a quote with one item more, fewer or in another order; no record; a record by another account; a label that is not at the very start; an edited record; `not accepted`; `none` after an accepted list, and after a refused one; a newer refusal with a mistyped label, and one without a label, although an older record is accepted; a comment that looks like a record but has no label, although another approver has approved the head; a standing acceptance after a dialog record, with and without a label, and after a mistyped refusal; a newer record that differs, although an older one agrees; a sentence right after the list; a section after it, in the approval and in the record.
- [ ] **Accepted, each with its own test:** other bullets or numbers; quote markers and other spacing; `none` without a record, and with a record that holds `none`; a record of a standing acceptance, also after a mistyped one of the same kind; no record, but another approver's approval of the head.
- [ ] **One parser.** A heading in a code block or an HTML comment opens no section, as `validatePrBody` reads it today (`d86acb90:src/prBody.ts:129`). Both use the same function.
- [ ] **Without the setting** `merge-ready` makes the same forge calls and gives the same output and receipt as before.
- [ ] **With the setting** there is one more read, the comments of the PR's conversation, all pages. If it fails, `merge-ready` exits 2, as for every other failed read. The receipt gets a result `§9.2 condition 9` with `pass`, `fail` or `n/a` and its reason, and the output line that names what was checked names condition 9.
- [ ] The functions of `src/forge.ts` that a mutation disposition names, `splitHttpResponse` and `listSince`, stay unchanged.
- [ ] No existing assertion changes, no protected path changes, and no file gains a prose comment.

**Scope:** a new module `src/mergeReady/agentChoices.ts`, which gets the description, the reviews, the comments and the setting, returns the outcome, and makes no forge call; `src/merge-ready.ts`, which reads and reports; `src/prBody.ts` for the shared section reader; `src/forge.ts` for the body of a review and the read of comments; `src/config.ts` and `schema/config.v1.json` for the setting; a new `test/merge-ready.agentChoices.test.ts`, `test/prBody.test.ts` and `test/config.test.ts`.

**Not in this ticket:**

- **Whether a dialog took place.** PR #197's record quoted a dialog that André never saw. Apart from the missing quote in its approval, `merge-ready` would accept it.
- **Whether the list is complete.** That stays with the two review axes (AM14).
- **Whether anything of André's is newer than the record** (AM12, AM17, AM21). The agent reads it as before.
- **Whether the rest of the record is right:** the mention, the question, the options, and that the selection fits the label. The agent reads them as before.
- **A record in an older form without the label and without the heading.** It is not recognized.
- **Whether a standing acceptance is in force and covers the PR** (AM22 to AM24). Both axes and the agent decide that. No tool interprets André's comment.
- **An edit of the description between `merge-ready` and the merge.** The printed command pins the head, not the description.
- **A check after the merge.** `audit` stays as it is and does not look for a merge with a gap.

Start with the setting and the red test, then add the rules one by one, each with its refusal test first.
