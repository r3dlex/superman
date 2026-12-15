---
id: WRK-003
title: The merge-ready line diff walks finite arrays so that every Stryker mutant of it ends
domain: workaround
rules: false
files: ["src/mergeReady/**"]
---

Source: docs/adr/0021-no-prose-comments.md

## Decision

The line diff in `src/mergeReady/pathPolicy.ts`, which answers `git diff -U0` for one file of the forge-backed Git host, finds the common prefix and suffix of two line lists with `findIndex` over the lists, not with `while` loops. Stryker can turn a `while` loop into one that never ends, and G6 counts no Timeout as Killed, so each such mutant on a changed line would block G6 until a temporal disposition resolves it. The entry below names the tool, its version, the behavior, what the code does and what would let the workaround go.

## Stryker's mutants of a `while` or counter loop can run forever

- **Tool and version:** Stryker, `@stryker-mutator/core` and `@stryker-mutator/vitest-runner` 10.1.1 (`package.json`), with the mutators of `@stryker-mutator/instrumenter` 10.1.1.
- **Behavior:** an emptied loop body (BlockStatement), a reversed advance (UpdateOperator, AssignmentOperator), a changed condition (LogicalOperator, EqualityOperator) or a dropped `slice` call (MethodExpression) can leave the condition of a `while` loop or a counter loop true forever. Stryker then reports the mutant as Timeout, with the reason `Hit limit reached (n/m)` when the mutated code runs on every pass. Its ConditionalExpression mutator replaces a loop's whole condition only with `false`, but an operand of `&&` inside the condition can still become `true`.
- **What G6 does with it:** `confirmTimeouts` in `src/gates/mutation.ts` replays each Timeout at most twice and confirms it only when the replay stops at the hit limit; an unconfirmed Timeout fails the measurement. A confirmed Timeout is still not Killed: the v0 spec says confirmed mutant Timeouts "are never relabeled Killed" (`.scratch/superman-v0/spec.md` §5.4). On a changed line or in a new file it therefore blocks G6 (`selectBlockingMutants` in `src/gates/stageMutation.ts`, `findUnresolvedMutants` in `src/gates/mutation.ts`) unless a temporal disposition resolves it.
- **What the code does:** the line diff in `src/mergeReady/pathPolicy.ts` finds the first differing line with `findIndex` over the old lines, and the last one with `findIndex` over the reversed remainders. Each `findIndex` stops at the end of its array, so no mutant of it runs longer than the lists are long, and the file carries no disposition. `src/diff.ts` computes the same span with two `while` loops and carries five temporal dispositions for them.
- **The other way out:** a temporal disposition in `.superman/ci/mutation-dispositions.json`, a protected path that changes only in a spec-kind PR. On 2026-12-14 the file holds 19 temporal dispositions, of 88 in all, in six files: `src/gates/effectiveConfig.ts` 8 (6 for loops, 2 for recursion), `src/diff.ts` 5, `src/forge.ts` 3, `src/commands/init.ts` 1, `src/git.ts` 1 and `src/glob.ts` 1. Decision D11 (`.scratch/superman-v0/gate1-preparation.md`: "Accept classification work instead of changing correct loops to satisfy a status filter") and ADR 0017 (proposed) keep a correct `while` loop as it is and resolve its mutants by disposition; this entry explains the shape where the line diff has it, and gives no reason to rewrite such a loop.
- **What would let it go:** a Stryker release whose loop mutants always end, or a G6 that counts a confirmed nontermination as Killed, which would reverse the v0 spec's rule in §5.4. The line diff could then use `while` loops as `src/diff.ts` does.
