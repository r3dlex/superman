---
id: WRK-001
title: The pre-commit hook adapter compensates for Lefthook's exit status
domain: workaround
rules: false
files: ["src/hooks/preCommit.ts"]
---

Source: docs/adr/0021-no-prose-comments.md

## Decision

`src/hooks/preCommit.ts` hands the pre-commit stage to Lefthook, pinned at 2.3.2 (`superman.lock.json`, `LEFTHOOK_VERSION` in `src/templates/lefthook.ts`), and compensates for one of Lefthook's behaviors: Lefthook exits 1 for every failed job, so the adapter takes Superman's exit code from the receipt of the gate run. The entry below names the tool, its version, the behavior, what the code does and what would let the workaround go.

## Lefthook exits 1 for every failed job

- **Tool and version:** Lefthook 2.3.2.
- **Behavior:** when a job fails, `lefthook run pre-commit` exits 1, whatever the job's own exit status was. Measured on 2026-12-14 on darwin-arm64 with a job that exits 2: Lefthook printed `exit status 2` and exited 1. The v0 spec records the same behavior (`.scratch/superman-v0/spec.md` §5.6: "Lefthook collapses nonzero status to 1"), and so does ADR 0003 § Lefthook adoption ("Lefthook collapses failures to 1"). Git's pre-commit hook carries no more than pass or fail either: any nonzero status stops the commit.
- **What the code does:** `hookPreCommit` takes Superman's exit code from this run's gate receipt, not from Lefthook's status, records it beside Lefthook's in the hook receipt (`schema/hook.v1.json`), and returns 1 when both report a failure.
- **What would let it go:** a Lefthook release that exits with the failing job's own status. Only the source of `supermanExit` in the hook receipt would change: it could equal Lefthook's status. The code that reads the gate receipt stays either way: the adapter checks Lefthook's report against it, and Lefthook 2.3.2 also exits 0 without running the job when nothing is staged (measured on 2026-12-14: `no matching staged files`, exit 0), which only the missing gate receipt shows.
