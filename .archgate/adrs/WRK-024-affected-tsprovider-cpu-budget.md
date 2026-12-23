---
id: WRK-024
title: The TS provider test relaxes its CPU budget under CI and V8 coverage and skips it under Stryker
domain: workaround
rules: false
files: ["test/affected.tsProvider.test.ts"]
---

Source: docs/adr/0021-no-prose-comments.md

## Decision

`test/affected.tsProvider.test.ts` enforces the TypeScript affected provider's `< 1 s` CPU-time target on developer machines, but compensates for two test-runner tool overheads in `expectWithinProviderBudget`. First, under Stryker mutation testing, the provider module itself is instrumented with mutant switches, so measured CPU time reflects instrumentation overhead rather than provider cost. Second, under Vitest V8 coverage instrumentation and shared CI runners (measured ~2.5x slower than reference hardware), the ceiling is raised from `1,000 ms` to `6,000 ms` so order-of-magnitude regressions still fail without runner-load flakiness. This explains `expectWithinProviderBudget` in `test/affected.tsProvider.test.ts` and gives no license to disable performance assertions elsewhere. The entry below names the tools, their versions, the behavior, what the code does and what would let the workaround go.

## Stryker mutant instrumentation and Vitest V8 coverage / CI CPU slowdown

- **Tool and version:** Stryker (`@stryker-mutator/core` and `@stryker-mutator/vitest-runner` 10.1.1, `package.json`) and Vitest V8 coverage (`vitest` and `@vitest/coverage-v8` 5.1.2, `package.json`) on shared CI runners.
- **Behavior:** Stryker instruments `src/affected/*.ts` with per-mutant switches and hit counters (`__stryker__` / `__stryker2__` / `STRYKER_MUTATOR_WORKER`), inflating CPU time far beyond uninstrumented execution. Under V8 coverage (`NODE_V8_COVERAGE` / Vitest coverage enabled) or shared CI runners (`CI` set), CPU execution of the provider was measured ~2.5x slower than local reference hardware.
- **What the code does:** `expectWithinProviderBudget` in `test/affected.tsProvider.test.ts` returns immediately when `isUnderStryker()` is true (while all structural assertions in `"changing a gate module selects its narrow unit tests..."` remain unconditional; `"dogfoods Superman's own repository under 1s..."` also returns early at entry when `isUnderStryker() || process.env.STRYKER_MUTATOR_RUNNER !== undefined`), and selects `ceilingMs = process.env.CI || isCoverageInstrumented() ? 6000 : 1000` before asserting `expect(cpuMs).toBeLessThan(ceilingMs)`.
- **What would let it go:** dedicated uncontended benchmark runners separate from coverage and mutation lanes, or moving the `< 1 s` budget check to a dedicated non-instrumented performance lane.
