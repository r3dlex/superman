---
id: WRK-003
title: Loops in src walk a finite array so that every Stryker mutant of them ends
domain: workaround
rules: false
files: ["src/**"]
---

Source: docs/adr/0021-no-prose-comments.md

## Decision

Code under `src/` may bound a loop by the array it walks, a fixed-length array or an array method such as `findIndex`, where a `while` loop or a counter loop would also do. Stryker can turn a `while` loop or a counter loop into one that never ends, and G6 counts no Timeout as Killed, so each such mutant on a changed line blocks G6 until a temporal disposition resolves it. The entry below names the tool, its version, the behavior, what the code does and what would let the workaround go.

## Stryker's mutants of a `while` or counter loop can run forever

- **Tool and version:** Stryker, `@stryker-mutator/core` and `@stryker-mutator/vitest-runner` 10.1.1 (`package.json`), with the mutators of `@stryker-mutator/instrumenter` 10.1.1.
- **Behavior:** an emptied loop body (BlockStatement), a reversed advance (UpdateOperator, AssignmentOperator), a changed condition (LogicalOperator, EqualityOperator) or a dropped `slice` call (MethodExpression) can leave the condition of a `while` loop or a counter loop true forever. Stryker then reports the mutant as Timeout, with the reason `Hit limit reached (n/m)` when the mutated code runs on every pass. Its ConditionalExpression mutator replaces a loop's condition only with `false`. Each of the 17 loop dispositions in `.superman/ci/mutation-dispositions.json` records one such mutant.
- **What G6 does with it:** `confirmTimeouts` in `src/gates/mutation.ts` replays each Timeout at most twice and confirms it only when the replay stops at the hit limit; an unconfirmed Timeout fails the measurement. A confirmed Timeout is still not Killed: the v0 spec says confirmed mutant Timeouts "are never relabeled Killed" (`.scratch/superman-v0/spec.md` §5.4). On a changed line or in a new file it therefore blocks G6 (`selectBlockingMutants` in `src/gates/stageMutation.ts`, `findUnresolvedMutants` in `src/gates/mutation.ts`) unless a temporal disposition resolves it.
- **What the code does:** it walks a finite array, so no mutant of the loop runs longer than the array is long. `decodeTarFrom` in `src/release/tar.ts` nests two `for…of` loops over one 512-slot array; `buildUnifiedDiff` in `src/mergeReady/pathPolicy.ts` finds the common prefix and suffix of two line lists with `findIndex`; the lexer in `src/gates/mutationScope.ts` walks `new Uint8Array(source.length)`. `src/diff.ts` computes the same prefix and suffix as `buildUnifiedDiff` with `while` loops and carries five temporal dispositions for them.
- **The other way out:** a temporal disposition in `.superman/ci/mutation-dispositions.json`, a protected path that changes only in a spec-kind PR. On 2026-12-14 the file holds 19, in six files: `src/gates/effectiveConfig.ts` 8 (6 for loops, 2 for recursion), `src/diff.ts` 5, `src/forge.ts` 3, `src/commands/init.ts` 1, `src/git.ts` 1 and `src/glob.ts` 1. ADR 0017 adds that a correct loop is not rewritten merely to erase a tool status: this entry explains the shape where code chose it, and gives no reason to rewrite a `while` loop that a disposition resolves.
- **What would let it go:** a Stryker release whose loop mutants always end, or a G6 that counts a confirmed nontermination as Killed, which would reverse the v0 spec's rule in §5.4.
