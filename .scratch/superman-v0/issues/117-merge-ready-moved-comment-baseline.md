# 117: `merge-ready` recognizes a comment baseline that moves with its file

**Milestone:** M8

**What to build:** Let `superman merge-ready` judge a moved comment baseline as G4 does. When a ticket PR renames a file that has an entry in `.superman/comment-baselines.json`, the entry moves with it. G4 allows that if Git sees the rename and the count does not rise (`58648649:src/gates/pathPolicy.ts:361-393`). `merge-ready` runs the same code, but over a stand-in for Git that answers from the forge: `createForgeGitHost`, whose `handleDiff` answers `git diff` (`58648649:src/mergeReady/pathPolicy.ts:218-234`, `:279`). The stand-in does not know `git diff --name-status -z -M`. It answers with empty output and exit code 0, so no rename is found, and `merge-ready` refuses the PR:

`condition 5: .superman/comment-baselines.json: G4: baseline for "test/moved.audit.test.ts" added (6); a ticket PR may only lower, remove or move a baseline`

That reason is from a run of `runMergeReady` over a commit that only renames `test/affected.changeModel.test.ts` and moves its entry. G4 with real Git passes the same commit.

The forge's file list, which `merge-ready` already reads, names the old path of a renamed file in `previous_filename`. The stand-in keeps these pairs and answers the call with them.

**Blocked by:** None

**Status:** ready-for-agent

**Kind:** behavior

**Protected-path follow-up:** None.

**Order:** not urgent. 83 files under `test/` have an entry at `58648649`, none under `src/`. Tickets 72 and 111 rename no such file. It should merge before the first ticket PR that does. Tickets 26, 27, 28, 31, 32 and 33 of `comment-policy` do not need it: they rename such files too, but remove the entry, which `merge-ready` accepts. Ticket 127 moves `src/gates/pathPolicy.ts` and ticket 132 `src/mergeReady/pathPolicy.ts`, so landing before 126, the first of their row, is preferred, not required.

- [ ] **Red step.** One test at `evaluateForgePathPolicy` (`58648649:src/mergeReady/pathPolicy.ts:321`), the exported function of the module that has the fault (spec §16, *Bugfix seam*), is red on `main` and green with this change: a ticket PR renames a test file and moves its entry with the same count, the forge's list has the file as `renamed` with its `previous_filename`, and the function returns no reason. On `main` it returns `baseline for "<new path>" added`.
- [ ] **The whole command.** One test at `runMergeReady` shows that `merge-ready` accepts the same PR.
- [ ] A lowered count passes as well.
- [ ] Still refused, each with its own test: a count that rises with the move; an entry that moves to another path than the one the forge names; an entry for a new file that the forge does not list as renamed.
- [ ] **An unknown form of `git diff` is a tool failure.** The stand-in answers only the forms it knows. Any other form ends as an unknown subcommand does today (`58648649:src/mergeReady/pathPolicy.ts:275-276`), not with empty output.
- [ ] The forge and Git may disagree on what counts as a rename. Then the PR is refused, never admitted: `merge-ready` refuses a move that only Git sees, and G4 in CI one that only the forge sees. No threshold is copied into `src/`.
- [ ] `merge-ready` makes no additional forge call.
- [ ] No existing assertion changes, no protected path changes, and no file gains a prose comment.

**Scope:** `src/mergeReady/pathPolicy.ts` with the state it hands to the stand-in, `test/merge-ready.pathPolicy.test.ts` and `test/merge-ready.forgeGitHost.test.ts`. The rule itself in `src/gates/pathPolicy.ts` stays as it is.

Start with the red test at `evaluateForgePathPolicy`.
