---
id: SUP-002
title: Child processes only through src/exec.ts, never through a shell
domain: superman
rules: true
files: ["src/**/*.{ts,tsx,mts,cts,js,jsx,mjs,cjs}", ".superman/deno-bootstrap/**", ".scratch/superman-v0/deno-*.ts", "**/deno.json", "**/deno.jsonc", "**/import_map.json"]
---

Source: docs/adr/0003-zero-runtime-deps-typescript-only.md

## Context

Gate commands come from config as argv arrays. Spawning them through a shell would reintroduce quoting bugs, injection risk and hidden processes, and scattered `child_process` calls would make the fake-tool test seam leak.

## Decision

Only `src/exec.ts` imports `node:child_process` (or `child_process`). No source file passes `shell: true`.

## Do's and Don'ts

- Do call external tools through the functions `src/exec.ts` exports, with an argv array.
- Do substitute fake `gh`/`git`/`archgate` in tests through PATH, behind that boundary.
- Don't import `child_process` anywhere else under `src/`, statically or dynamically.
- Don't pass `shell: true`, including inside `src/exec.ts`.

## Consequences

### Positive

- One place to audit process spawning, and one test seam.

### Negative

- Small indirection for one-off calls.

### Risks

- The check is text-level; an alias built at runtime could evade it. Code review at Gate 2 covers that.

## Compliance and Enforcement

Rules `child-process-only-in-exec` and `no-shell-true` grep the scoped `src/` sources.

Rule `deno-exec-boundary` extends the same boundary to the Deno runtime graph and the product `src/` tree (ticket 34 bullet 2, decision 60). The operational Deno root `.superman/deno-bootstrap/`, the Deno-named candidate surface `.scratch/superman-v0/deno-*.ts`, and `src/` are all checked for `Deno.Command`, `Deno.run`, or `Deno.spawn` outside the exec seam and for shell-interpreter spawns (`sh`, `bash`, `zsh`, `dash`, `ksh`, `cmd`, `cmd.exe`, including `sh -c`, `cmd /c`, and wrapped interpreters such as `env sh -c`). Inside `src/templates/runtime.ts` only (decision 56), the `Deno.(Command|run|spawn)` check reads the TypeScript AST (`MemberExpression` nodes and `comments`) so generated hook-body string literals do not false-positive while executable code (including computed `Deno["Command"]` and `${...}` template expressions), comments, `child_process` checks, and shell-interpreter spawn checks are enforced strictly, and no other file has an allowance. `no-shell-true` owns `shell: true` under `src/` so `deno-exec-boundary` does not double-report it there; `deno-exec-boundary` checks `shell: true` across the non-`src/` Deno sources. The `node:child_process` ban inside `deno-exec-boundary` stays restricted to `.superman/deno-bootstrap/`, and blanket permission grants (`-A`, `--allow-all`, excluding plain flag-declaration literals such as `["-A"]`) are checked in `.superman/deno-bootstrap/` and every Deno configuration input (`deno.json`, `deno.jsonc`, `import_map.json`) wherever it sits, including under `src/`. The exec seam is one exact-path definition per runtime — `src/exec.ts` for the product (ADR 0016) and `.superman/deno-bootstrap/exec.ts` for the operational Deno root; nested `exec.ts` paths are reported, not exempt.

## References

- docs/adr/0003-zero-runtime-deps-typescript-only.md
- spec §5.3 (rules for gate commands), §10
