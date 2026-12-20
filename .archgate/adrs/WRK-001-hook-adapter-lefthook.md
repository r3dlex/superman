---
id: WRK-001
title: The pre-commit hook adapter compensates for Lefthook's exit status and for its hiding of unstaged changes
domain: workaround
rules: false
files: ["src/hooks/preCommit.ts"]
---

Source: docs/adr/0021-no-prose-comments.md

## Decision

`src/hooks/preCommit.ts` hands the pre-commit stage to Lefthook, pinned at 2.3.3 (`superman.lock.json` and `lefthook.yml`; the reviewed template in `src/templates/lefthook.ts` and the `test/hook.precommit.test.ts` oracle move to the same pin in ticket 74), and compensates for two of Lefthook's behaviors. Lefthook exits 1 for every failed job, so the adapter takes superman's exit code from the receipt of the gate run. Lefthook hides a staged file's unstaged changes while its job runs unless told not to, so the one argv the adapter runs carries `--no-stage-fixed`. Each entry below names the tool, its version, the behavior, what the code does and what would let the workaround go.

## Lefthook exits 1 for every failed job

- **Tool and version:** Lefthook 2.3.3.
- **Behavior:** when a job fails, `lefthook run pre-commit` exits 1, whatever the job's own exit status was. Measured on 2026-12-14 on darwin-arm64 and re-verified on 2026-12-20 with Lefthook 2.3.3 using a job that exits 2: Lefthook printed `exit status 2` and exited 1. The v0 spec records the same behavior (`.scratch/superman-v0/spec.md` §5.6: "Lefthook collapses nonzero status to 1"), and so does ADR 0003 § Lefthook adoption ("Lefthook collapses failures to 1"). Git's pre-commit hook carries no more than pass or fail either: any nonzero status stops the commit.
- **What the code does:** the adapter takes superman's exit code from this run's gate receipt, not from Lefthook's status, records it beside Lefthook's in the hook receipt (`schema/hook.v1.json`), and returns 1 when both report a failure.
- **What would let it go:** a Lefthook release that exits with the failing job's own status. Only the source of `supermanExit` in the hook receipt would change: it could equal Lefthook's status. The code that reads the gate receipt stays either way: the adapter checks Lefthook's report against it, and Lefthook 2.3.3 also exits 0 without running the job when nothing is staged (measured on 2026-12-14 and re-verified on 2026-12-20 with Lefthook 2.3.3: `no matching staged files`, exit 0), which only the missing gate receipt shows.

## Lefthook hides unstaged changes around a pre-commit job

- **Tool and version:** Lefthook 2.3.3.
- **Behavior:** when a staged file also has unstaged changes, `lefthook run pre-commit` hides those changes while its job runs and restores them afterwards, although the config sets `stage_fixed: false`; the flag `--no-stage-fixed` turns the hiding off. Measured on 2026-12-15 on darwin-arm64 and re-verified on 2026-12-20 with Lefthook 2.3.3 using the reviewed template's form and a file staged as `2` and changed to `3` in the working tree: without the flag the job read `2` and saw no unstaged change; with it the job read `3` and saw the file unstaged; both runs left the file at `3` and the index at `2`. The v0 spec records the same for its earlier pin (`.scratch/superman-v0/spec.md` §5.6: "in this pin it disables Lefthook's default partial-staging stash/restore, whereas `stage_fixed: false` alone does not"), and SUP-003 requires the flag (M1 amendment 4).
- **What the code does:** the adapter runs exactly `lefthook run pre-commit --no-auto-install --no-stage-fixed`, so Lefthook neither hides nor restores the committer's unstaged changes. The adapter itself never stashes or stages, and superman owns the selection of staged files. `test/hook.precommit.test.ts` asserts the argv, the absence of a stash or stage call, and an unchanged index; ticket 74 updates the oracle's Lefthook version literals and real-dump test title to 2.3.3.
- **What would let it go:** a Lefthook release in which `stage_fixed: false`, which the reviewed template keeps, also turns the hiding off, or one that never hides unstaged changes. The flag could then leave the argv.
