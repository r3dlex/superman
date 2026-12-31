---
id: WRK-033
title: Stryker reports its internal initial test run timing only in stdout, so G6 reads that line
domain: workaround
rules: false
files: ["src/gates/**"]
---

Source: docs/adr/0021-no-prose-comments.md

## Decision

`strykerInternalDryRunMs` in `src/gates/stageMutation.ts` derives the duration of Stryker's internal initial test run from Stryker's stdout log line `Initial test run succeeded. Ran ... tests in ... (net N ms, overhead M ms).` and G6 uses it to bind and exclude that decoupled dry run from the normal-lane candidate mutation deadline while recording it in `quality.phases.dryRun`. The scope of this record is `src/gates/**`, which holds `stageMutation.ts` now and its moved Stryker engine later, and a ticket PR may not change this record. This explains why the code reads Stryker's output instead of a structured report field and gives no license to parse any other tool output. Each entry below names the tool, its version, the behavior, what G6 does with it, what the code does and what would let the workaround go.

## Stryker has no structured field for the internal initial-test-run timing

- **Tool and version:** Stryker, `@stryker-mutator/core` 10.1.1 (`package.json`), with `@stryker-mutator/vitest-runner` 10.1.1.
- **Behavior:** Stryker's `DryRunExecutor` logs the initial test run timing through its logger as `Initial test run succeeded. Ran %s tests in %s (net %s ms, overhead %s ms).` (`@stryker-mutator/core/dist/src/process/3-dry-run-executor.js`), constructs the `net` and `overhead` values locally, and passes only the test results, timing object and capabilities to `onDryRunCompleted`; the JSON mutation report carries mutants and tests but no initial-test-run timing field.
- **What G6 does with it:** the normal-lane candidate Stryker invocation runs its own initial test run before measuring mutants; charging that time to the 300-second aggregate mutation deadline made otherwise in-budget changed-line runs fail on loaded runners (PR #327 CI run `52952251644` attempt 2: macOS 877,940 ms and Linux x64 640,655 ms `--dryRunOnly` preflight, candidate runs killed at 300,051 / 300,040 ms with the `DryRunExecutor` start in the failure tail). G6 records the internal dry run in `quality.phases.dryRun` and excludes it from `quality.wallMs`/elapsed mutation budget while preserving the 300-second mutation deadline and isolated timeout-replay cap.
- **What the code does:** `strykerInternalDryRunMs(stdout, totalRunMs)` keeps the last line anchored to Stryker's logger prefix `\d{1,2}:\d{2}:\d{2} \(\d+\) INFO DryRunExecutor Initial test run succeeded\.[^\n]*?\(net (\d+) ms, overhead (\d+) ms\)\.`, rejects a missing/malformed match or non-safe-integer values by returning `0`, and clamps the sum of `net` and `overhead` to `Math.min(totalRunMs, DRY_RUN_COUNT_MS, net + overhead)`. The last matching line wins because Stryker logs `DryRunExecutor`'s summary after the initial test run completes, so test-worker output emitted during that run precedes it; the anchored prefix ignores unanchored test-output lookalikes. `runSingleStrykerMeasurement` applies it only to a normal-lane `candidateRun` measurement (candidate-only calls carry no explicit timeout cap; timeout replays have no phase), records that bounded span via `MutationBudgetTracker.recordPhase("dryRun", durationMs, { decoupled: true })`, and attributes the remainder of the invocation to `candidateRun`. `test/gate.stageMutation.test.ts` pins the pass, over-budget, baseRun/slow-lane non-decoupling, missing, malformed, unsafe-net/unsafe-overhead, unanchored-noise, multiple-line and clamp cases.
- **What would let it go:** a Stryker release that exposes the initial-test-run timing from `onDryRunCompleted` in its JSON report or another supported structured output, or a supported option or hook that reports that timing without parsing human-readable logs.
