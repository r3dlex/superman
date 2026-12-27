---
id: WRK-033
title: G6 refuses a static named fault because Stryker with --testFiles switches a static mutant on only after the import
domain: workaround
rules: false
files: ["src/gates/**"]
---

Source: docs/adr/0021-no-prose-comments.md

## Decision

G6's named-fault judge refuses a detected static named fault instead of replaying the fault's own critical test, because Stryker run with `--testFiles` switches a static mutant on only after the import and its module-load code runs where Stryker counts no hits, so the replay cannot measure the fault again. The judge stands in `src/gates/mutation.ts` (`judgeNamedFaults`), code that arrived with v0 ticket 72, whose ticket PR may not write this record, so this spec-kind PR writes it; the `--testFiles` argument stands in `src/gates/mutationScope.ts` (`buildStrykerArgs`). The scope of this record is `src/gates/**` because v0 ticket 70 moves this code within `src/gates/` and SUP-011 accepts only a file or a folder that exists and a ticket PR may not change this record; after the move a spec-kind PR names the new file (`.scratch/comment-policy/spec.md`, *Per area*). The entry below names the tool, its version, the behavior, what G6 does with it, what the code does and what would let the workaround go.

## Stryker with --testFiles switches a static mutant on only after the import

- **Tool and version:** Stryker, `@stryker-mutator/core` and `@stryker-mutator/vitest-runner` 10.1.1 (`package.json`; `tools.stryker` = `"10.1.1"` in `.superman/ci/bootstrap.json`).
- **Behavior:** run with `--testFiles`, Stryker switches a static mutant on only after the import: a static mutant's code runs outside a test, usually while the module loads, where Stryker counts no hits, so replaying the fault's own critical test cannot measure the mutant again.
- **What G6 does with it:** `judgeNamedFaults` (`src/gates/mutation.ts:995-1024`) returns a policy refusal for a detected static named fault — "G6: static fault cannot be measured again in <file>: <mutator> of <replaced> to <replacement>" (`src/gates/mutation.ts:1008-1013`) — instead of replaying the fault's critical test to judge `intendedKill`, and `confirmTimeouts` appends the static-mutant advice to an unexplained static timeout (`src/gates/mutation.ts:983`, advice at `src/gates/mutation.ts:953-954`).
- **What the code does:** `buildStrykerArgs` appends `--testFiles <comma-joined test files>` when test files are selected (`src/gates/mutationScope.ts:368`); the mutant record carries the `static` flag that Stryker's own mutant event sets (`src/gates/mutation.ts:708` reads `m.static === true` into the record type at `src/gates/mutation.ts:361`), and each replay propagates it (`src/gates/mutation.ts:942`).
- **What would let it go:** a Stryker release that measures a static mutant under `--testFiles` by counting its module-load hits, or a G6 that judges a static named fault without measuring it again.
