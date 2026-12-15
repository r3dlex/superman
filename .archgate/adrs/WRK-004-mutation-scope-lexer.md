---
id: WRK-004
title: The mutation-scope lexer bounds its loops by the source's length so that every Stryker mutant of them ends
domain: workaround
rules: false
files: ["src/gates/mutationScope.ts"]
---

Source: docs/adr/0021-no-prose-comments.md

## Decision

The TypeScript and JavaScript lexer in `src/gates/mutationScope.ts` bounds each of its three loops by the length of the source it reads, not with a `while` loop or a counter, so that every Stryker mutant of them ends. The commit that brought the lexer (`65c4c5ff`) states no reason. The shape is this repository's answer to Stryker's loop mutants: commit `8fe31570` (PR #72) gives that reason for another walk ("closes reachability with a fixed sweep count, so a cycle cannot recurse and no re-entry guard can be mutated into nontermination"), comparable scanners written as counter loops carry temporal dispositions, and the prose comment at `src/release/import-audit.ts:2` at `0afa701c` calls this lexer "bounded". This explains the shape where the code has it and gives no reason to rewrite a correct `while` loop elsewhere: decision D11 (`.scratch/superman-v0/gate1-preparation.md`) and ADR 0017 (proposed) keep such a loop and resolve its mutants by disposition. The entry below names the tool, its version, the behavior, what G6 does with it, what the code does and what would let the workaround go.

## Stryker's mutants of a `while` or counter loop can run forever

- **Tool and version:** Stryker, `@stryker-mutator/core` and `@stryker-mutator/vitest-runner` 10.1.1 (`package.json`), with the mutators of `@stryker-mutator/instrumenter` 10.1.1.
- **Behavior:** an emptied loop body (BlockStatement), a reversed advance (UpdateOperator, AssignmentOperator), a changed condition (LogicalOperator, EqualityOperator, or ConditionalExpression, which can turn an operand of `&&` into `true`) or a dropped `slice` call (MethodExpression) can leave the condition of a `while` loop or a counter loop true forever. Stryker reports a mutant as Timeout when its run passes its time limit or its hit limit, which is 100 times the hits of the mutated code in the dry run (`HIT_LIMIT_FACTOR` in `@stryker-mutator/core`), with the reason `Hit limit reached (n/m)`. The hit limit counts hits, not passes to the end, so a mutant of a loop that ends is also reported as Timeout when its code runs more than 100 times as often as in the dry run.
- **What G6 does with it:** G6 replays a Timeout at most twice and confirms it as mutant-induced only when a replay stops at the hit limit; an unconfirmed Timeout fails the measurement (`src/gates/mutation.ts`). A confirmed Timeout is still not Killed: the v0 spec says confirmed mutant Timeouts "are never relabeled Killed" (`.scratch/superman-v0/spec.md` §5.4). On a changed line or in a new file it therefore blocks G6 (`src/gates/stageMutation.ts`) unless a temporal disposition in `.superman/ci/mutation-dispositions.json`, a protected path that changes only in a spec-kind PR, resolves it. On 2026-12-14 that file holds 19 temporal dispositions, of 88 in all; 17 of them resolve such a loop mutant, in `src/gates/effectiveConfig.ts`, `src/diff.ts`, `src/forge.ts`, `src/commands/init.ts`, `src/git.ts` and `src/glob.ts`.
- **What the code does:** the lexer's scanner of quoted literals, its scanner of regular-expression literals and its main token loop each walk a `Uint8Array` as long as the source and advance their own index inside, so each makes at most as many passes as the source has characters. Comparable scanners written as counter loops carry temporal dispositions: three for the quote-aware scanner of `src/gates/effectiveConfig.ts`, one for the pattern translator of `src/glob.ts`. Every such walk is over a finite array, so it ends under every mutant; whether Stryker then reports a Timeout depends on its hit limit. On 2026-12-14 the file carries no disposition.
- **What would let it go:** a Stryker release whose loop mutants always end, or a G6 that counts a confirmed nontermination as Killed, which would reverse the v0 spec's rule in §5.4.
