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

Product subprocesses spawn via `Deno.Command` only inside `src/exec.ts` (and `.superman/deno-bootstrap/exec.ts` for the Deno bootstrap; ADR 0016). No file under `src/` (including `src/exec.ts`) or `.superman/deno-bootstrap/` imports `node:child_process` (or `child_process`). No source file passes `shell: true`, spawns a shell interpreter, or grants blanket Deno permissions (`-A`/`--allow-all`).

## Do's and Don'ts

- Do call external tools through the functions `src/exec.ts` exports (backed by `Deno.Command`), with an argv array.
- Do substitute fake `gh`/`git`/`archgate` in tests through PATH, behind that boundary.
- Don't import `node:child_process` (or `child_process`) anywhere under `src/` (including `src/exec.ts`) or `.superman/deno-bootstrap/`, statically or dynamically.
- Don't call `Deno.Command`, `Deno.run`, or `Deno.spawn` outside `src/exec.ts` / `.superman/deno-bootstrap/exec.ts`.
- Don't pass `shell: true`, spawn a shell interpreter (`sh`, `bash`, `cmd`, etc.), or grant `-A`/`--allow-all`, including inside `src/exec.ts`.

## Consequences

### Positive

- One place to audit process spawning, and one test seam.

### Negative

- Small indirection for one-off calls.

### Risks

- The check is text-level; an alias built at runtime could evade it. Code review at Gate 2 covers that.

## Compliance and Enforcement

Rules `child-process-only-in-exec` and `no-shell-true` grep the scoped `src/` sources (`child-process-only-in-exec` keeps its rule ID for non-`src/exec.ts` `child_process` imports while `deno-exec-boundary` below enforces the full ADR 0016 ban on `node:child_process` across all of `src/`, including `src/exec.ts`).

Rule `deno-exec-boundary` extends the same boundary to the Deno runtime graph and the product `src/` tree (ticket 34 bullet 2, decision 60). The operational Deno root `.superman/deno-bootstrap/`, the Deno-named candidate surface `.scratch/superman-v0/deno-*.ts`, and `src/` are all checked for `Deno.Command`, `Deno.run`, or `Deno.spawn` outside the exec seam and for shell-interpreter spawns (`sh`, `bash`, `zsh`, `dash`, `ksh`, `cmd`, `cmd.exe`, including `sh -c`, `cmd /c`, and wrapped interpreters such as `env sh -c`). Outside `src/templates/runtime.ts`, the `Deno` spawn check is a line-level grep covering direct (`Deno.Command`), optional-chaining (`Deno?.Command`), repeated or spaced non-null (`Deno!.Command`, `Deno! .Command`, `Deno!!.Command`, `Deno!?.Command`), and literal-bracket (`Deno["Command"]`, `Deno['run']`, `` Deno[`spawn`] ``, `Deno?.["Command"]`, `Deno?. ["Command"]`, `Deno!["Command"]`, `Deno! ["Command"]`) accesses; runtime aliases or multi-expression indirection in those files remain outside line-grep scope and are covered by Gate 2 code review (as noted in Risks). Inside `src/templates/runtime.ts` only (decision 56), the `Deno.(Command|run|spawn)` check validates the file through the TypeScript parser, skips leading ES2023 `#!...` hashbang lines, and blanks only string literals, template quasis, and lexically scanned regex literals across all ECMAScript line terminators (`\r\n`, `\r`, `\n`, `\u2028`, `\u2029`) instead of relying on pinned Archgate 0.63.0's `tree.comments` (which skips comments inside `${...}` and after regexes containing quotes/backticks). While the lexical-blanking strategy is motivated by the same `tree.comments` gap as `SUP-005`, `SUP-002`'s reconciliation is stricter: whereas `SUP-005` inspects extra regex-shaped division spellings as code, `SUP-002` tracks regex-permitting lexical contexts (including control-flow headers, declaration headers, statement/declaration/method blocks, type-operator prefixes, `await`/`yield`, `for..of`, and non-generic `>`), enforces **strict exact multiset equality** between scanned source regexes and AST regexes (failing closed on any division-ambiguous, dead-code-eliminated/extra, or missing regex as well as any unclosed literal or interpolation), and requires **AST matching** for every blanked string literal or template quasi whose raw or decoded text contains a `Deno` spawn spelling (rejecting fail-closed if no matching AST string/quasi exists or if an AST literal matching a `Deno` spawn spelling remains unconsumed; TypeScript string-literal types containing `Deno` spawn spellings also fail closed because Bun's transpiler strips type annotations before ESTree). For `src/templates/runtime.ts`, the rule also inspects TypeScript AST `MemberExpression`, `CallExpression` (`Reflect.get`), `VariableDeclarator`, `AssignmentExpression`, `AssignmentPattern`, `ObjectPattern`, and `Identifier` nodes — unwrapping TS casts (`as`, `satisfies`, `<T>`), non-null assertions, parentheses, optional chains, logical/conditional/sequence/assignment/await wrappers, folded static strings (failing closed if candidate expansion overflows the limit), `globalThis.Deno`, and nested destructured accesses, and forbidding bare non-literal runtime references to `Deno`, `globalThis`, `self`, `window`, `Reflect`, `eval`, and `Function` (closing local-alias, dynamic-key, reflection, and eval lookup paths while permitting non-computed property keys such as `{ Deno: ... }`; remaining JS metaprogramming such as `({}).constructor.constructor` stays in Gate 2 code review) — so generated hook-body string literals do not false-positive while executable code, `${...}` template expressions, comments, `child_process` checks, and shell-interpreter spawn checks are enforced strictly, and no other file has an allowance. `no-shell-true` owns `shell: true` under `src/` so `deno-exec-boundary` does not double-report it there; `deno-exec-boundary` checks `shell: true` across the non-`src/` Deno sources. The `node:child_process` ban inside `deno-exec-boundary` covers `.superman/deno-bootstrap/` and `src/` (including `src/exec.ts`, leaving only the Node-hosted `.scratch/superman-v0/deno-*.ts` probes outside it), and blanket permission grants (`-A`, `--allow-all`, excluding plain flag-declaration literals such as `["-A"]`) are checked in `.superman/deno-bootstrap/`, `src/`, and every Deno configuration input (`deno.json`, `deno.jsonc`, `import_map.json`) wherever it sits, including under `src/`. The exec seam is one exact-path definition per runtime — `src/exec.ts` for the product (ADR 0016) and `.superman/deno-bootstrap/exec.ts` for the operational Deno root; nested `exec.ts` paths are reported, not exempt.

## References

- docs/adr/0003-zero-runtime-deps-typescript-only.md
- docs/adr/0016-deno-operational-runtime-and-release-bundles.md
- spec §5.3 (rules for gate commands), §10
