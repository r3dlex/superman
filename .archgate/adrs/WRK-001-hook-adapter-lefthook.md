---
id: WRK-001
title: The pre-commit hook adapter compensates for Lefthook's exit status and shell
domain: workaround
rules: false
files: ["src/hooks/preCommit.ts"]
---

Source: docs/adr/0021-no-prose-comments.md

## Decision

`src/hooks/preCommit.ts` hands the pre-commit stage to Lefthook, pinned at 2.3.2 (`superman.lock.json`, `LEFTHOOK_VERSION` in `src/templates/lefthook.ts`), and compensates for two of Lefthook's behaviors: it takes Superman's exit code from the receipt of the gate run and not from Lefthook's exit status, and it lets Lefthook's shell run only the one reviewed static job. Each entry below names the tool, its version, the behavior, what the code does and what would let the workaround go.

## Lefthook exits 1 for every failed job

- **Tool and version:** Lefthook 2.3.2.
- **Behavior:** when a job fails, `lefthook run pre-commit` exits 1, whatever the job's own exit status was. Measured on 2026-12-14 on darwin-arm64 with a job that exits 2: Lefthook printed `exit status 2` and exited 1. The v0 spec records the same behavior (`.scratch/superman-v0/spec.md` §5.6: "Lefthook collapses nonzero status to 1"). Git's pre-commit hook carries no more than pass or fail either: any nonzero status stops the commit.
- **What the code does:** `hookPreCommit` does not take Superman's exit code from Lefthook's exit status. It reads the receipt that this run of `superman gate pre-commit` wrote. It picks that receipt by its `startedAt`, at or after the hook run's own start, and not by its file name, because receipt names sort by HEAD SHA and not by time; an unreadable receipt counts for no run, and two receipts of this run are ambiguous. It then writes a hook receipt (`schema/hook.v1.json`) that holds Superman's exit code (0, 1 or 2) beside Lefthook's, and it returns 0 only when both are 0, 1 when both report a failure, and 2 when they disagree or when no single receipt of this run exists.
- **What would let it go:** a Lefthook release that exits with the failing job's own status. The adapter could then take Superman's exit code from Lefthook's status instead of searching the receipt directory; the hook receipt would still record the refusals that happen before Lefthook runs.

## Lefthook runs even a static command through `sh`

- **Tool and version:** Lefthook 2.3.2.
- **Behavior:** Lefthook executes a job's `run` string through `sh -c`. Measured on 2026-12-14: a job that printed `$0` printed `sh`. The v0 spec admits this one wrapper as a bounded external-wrapper exception and no permission for shell gate commands (`.scratch/superman-v0/spec.md` §5.6; ADR 0003).
- **What the code does:** the adapter runs Lefthook only when `lefthook.yml` equals the reviewed template and the effective config that `lefthook dump --format json` prints equals one of `lefthookEffectiveVariants()` in `src/templates/lefthook.ts`: the one static job `superman gate pre-commit`. It starts Lefthook with the fixed argv `lefthook run pre-commit --no-auto-install --no-stage-fixed`. No file placeholder or interpolated argument reaches the shell, and the gate itself runs argv-only with Superman's own staged selection.
- **What would let it go:** a Lefthook release that runs a job as an argv without a shell. The comparison with the reviewed effective config stays either way, because it also refuses a Lefthook setting that would skip the job or redirect it.
