---
id: WRK-028
title: The Deno entry test resets Vitest module state and asserts entrypoint existence for G9 replay
domain: workaround
rules: false
files: ["test/main.test.ts"]
---

Source: docs/adr/0021-no-prose-comments.md

## Decision

`test/main.test.ts` tests `src/main.ts` in-process under Vitest by installing a temporary recording `globalThis.Deno` and dynamically importing `../src/main.ts`. It compensates for two runner behaviors: Vitest caches evaluated ES modules across imports so top-level entrypoint side effects would only run once without `vi.resetModules()`, and G9's behavior replay (`src/gates/replay.ts`) counts only Vitest `AssertionError` failures as `feature-red` while blocking on syntax or module-load errors. This explains `expect(existsSync(...)).toBe(true)` and `vi.resetModules()` in `runEntry` and gives no license to mock globals or reset module caches elsewhere. The entry below names the tools, their versions, the behavior, what the code does and what would let the workaround go.

## Vitest 5.1.2 ESM module caching and G9 AssertionError-only replay

- **Tool and version:** Vitest 5.1.2 (`package.json`) on Node.js (measured on Node.js 26.15.0; CI pinned to `26.15.0` in `.github/workflows/ci.yml`, local `engines.node: ">=26"` in `package.json` and `"node": "26"` in `superman.lock.json`) and G9 behavior replay (`src/gates/replay.ts`).
- **Behavior:** `src/main.ts` executes immediately on module evaluation, reading `globalThis.Deno` (`args`, `cwd`, `stdout`, `stderr`, `exit`, `Command`). Under Vitest 5.1.2, a second dynamic `import("../src/main.ts")` returns the cached module namespace without re-evaluating top-level statements unless `vi.resetModules()` clears the module registry first. Meanwhile, G9 (`src/gates/replay.ts`) accepts a failed test as `feature-red` only when every failure is an `AssertionError` (or a compiler-confirmed missing symbol/module on base) and treats raw load or syntax exceptions as blocking non-assertion errors.
- **What the code does:** `runEntry` first asserts `expect(existsSync(fileURLToPath(new URL("../src/main.ts", import.meta.url)))).toBe(true)` so a missing entrypoint fails as an `AssertionError` that G9 recognizes as red, installs a recording `globalThis.Deno`, calls `vi.resetModules()` before `await import("../src/main.ts")`, lets any syntax or runtime load error propagate unmodified so G9 never counts a broken entrypoint as red, and deletes `globalThis.Deno` in `finally`. The three test titles pinned by `WRK-008` remain unchanged.
- **What would let it go:** exporting a pure entry function from `src/main.ts` invoked explicitly by tests rather than testing top-level module evaluation, or a G9 replay classifier that distinguishes missing-entrypoint load failures from syntax errors directly.
