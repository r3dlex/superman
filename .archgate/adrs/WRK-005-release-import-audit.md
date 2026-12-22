---
id: WRK-005
title: The release import audit walks finite arrays so that every Stryker mutant of it ends
domain: workaround
rules: false
files: ["src/release/import-audit.ts"]
---

Source: docs/adr/0021-no-prose-comments.md

## Decision

The release compile's import audit in `src/release/import-audit.ts` finds each file's imports with the lexer of `src/gates/mutationScope.ts`, or of `src/core/syntax/tsLexer.ts` once v0 ticket 69 has moved it, whose loops WRK-004 explains, rather than with a scanner of its own, and it walks the import graph over the finite list of files under `src/`, not with a `while` loop over its queue, so that every Stryker mutant of it ends. This explains the shape where the code has it and gives no reason to rewrite a correct `while` loop elsewhere: decision D11 (`.scratch/superman-v0/gate1-preparation.md`) and ADR 0017 keep such a loop and resolve its mutants by disposition. The entry below names the tool, its version, the behavior, what G6 does with it, what the code does and what would let the workaround go.

## Stryker's mutants of a `while` or counter loop can run forever

- **Tool and version:** Stryker, `@stryker-mutator/core` and `@stryker-mutator/vitest-runner` 10.1.1 (`package.json`), with the mutators of `@stryker-mutator/instrumenter` 10.1.1.
- **Behavior:** an emptied loop body (BlockStatement), a reversed advance (UpdateOperator, AssignmentOperator), a changed condition (LogicalOperator, EqualityOperator, or ConditionalExpression, which can turn an operand of `&&` into `true`) or a dropped `slice` call (MethodExpression) can leave the condition of a `while` loop or a counter loop true forever. Stryker reports a mutant as Timeout when its run passes its time limit or its hit limit, which is 100 times the hits of the mutated code in the dry run (`HIT_LIMIT_FACTOR` in `@stryker-mutator/core`), with the reason `Hit limit reached (n/m)`. The hit limit counts hits, not passes to the end, so a mutant of a loop that ends is also reported as Timeout when its code runs more than 100 times as often as in the dry run.
- **What G6 does with it:** G6 replays a Timeout at most twice and confirms it as mutant-induced only when a replay stops at the hit limit; an unconfirmed Timeout fails the measurement (`src/gates/mutation.ts`). A confirmed Timeout is still not Killed: the v0 spec says confirmed mutant Timeouts "are never relabeled Killed" (`.scratch/superman-v0/spec.md` §5.4). On a changed line or in a new file it therefore blocks G6 (`src/gates/stageMutation.ts`) unless a temporal disposition in `.superman/ci/mutation-dispositions.json`, a protected path that changes only in a spec-kind PR, resolves it. On 2026-12-14 that file holds 19 temporal dispositions, of 88 in all; 17 of them resolve such a loop mutant, in `src/gates/effectiveConfig.ts`, `src/diff.ts`, `src/forge.ts`, `src/commands/init.ts`, `src/git.ts` and `src/glob.ts`.
- **What the code does:** the audit has no loop of its own over a file's characters: it takes each file's tokens from the lexer of `src/gates/mutationScope.ts`, or of `src/core/syntax/tsLexer.ts` once v0 ticket 69 has moved it. It walks the import graph by taking one file from its queue per pass over the list of regular files under `src/`, so the walk makes at most as many passes as that list holds, and stops earlier when the queue is empty. Every such walk is over a finite array, so it ends under every mutant; whether Stryker then reports a Timeout depends on its hit limit. On 2026-12-14 the file carries no disposition.
- **What would let it go:** a Stryker release whose loop mutants always end, or a G6 that counts a confirmed nontermination as Killed, which would reverse the v0 spec's rule in §5.4.
