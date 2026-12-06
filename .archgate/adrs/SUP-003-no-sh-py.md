---
id: SUP-003
title: No shell or Python files, and hooks run on Deno
domain: superman
rules: true
files: ["**/*.sh", "**/*.py", ".superman/hooks/*", "src/**/*.{ts,tsx,mts,cts,js,jsx,mjs,cjs}", ".superman/deno-bootstrap/**", ".scratch/superman-v0/deno-*.ts"]
---

Source: docs/adr/0003-zero-runtime-deps-typescript-only.md

## Context

The tooling superman replaces carried about 6.7k lines of Python and 1.8k of bash. Superman's tracked tooling/hooks remain TypeScript on Deno (ADR 0016); Amendment 4 adopts external Lefthook only through a controlled adapter.

## Decision

The repository tracks no `*.sh` or `*.py` file, and every file in `.superman/hooks/` starts with the reviewed Deno hook shebang (`#!/usr/bin/env -S deno run --no-prompt --no-config --no-lock --no-npm --no-remote --allow-env --allow-run=superman`, matching `src/templates/runtime.ts`).

## Do's and Don'ts

- Do write scripts as TypeScript run by Deno, or as `superman` subcommands.
- Do generate git hooks as Deno-shebang files (`superman init`).
- Don't add helper scripts in bash or Python, including under CI folders.
- Don't hide shell logic in a hook without an extension.
- **M1 amendment 4:** the hook adapter delegates with `--no-auto-install --no-stage-fixed`; never use Lefthook's native shell-hook installer. Its external static `sh -c` executor is the explicit ADR 0003 exception, not tracked shell glue or permission to interpolate gate arguments.

## Consequences

### Positive

- One language and one runtime to review and test.

### Negative

- Short glue that would be one line of bash takes a few lines of TS.

### Risks

- Inline `run:` steps in workflows are still shell; keep them to single tool invocations.

## Compliance and Enforcement

Rule `no-sh-py-files` reports every scoped `.sh`/`.py` file; rule `deno-hooks` checks `.superman/hooks/*` for the exact reviewed Deno hook shebang (`src/templates/runtime.ts`). Both are active from cutover and reject shell, Python, and legacy `#!/usr/bin/env node` hooks.

Rule `deno-runtime-shebang` extends the runtime shebang contract to the Deno runtime graph and the product `src/` tree (decision 60): the product `src/` tree, the operational Deno root `.superman/deno-bootstrap/`, and the Deno-named candidate surface `.scratch/superman-v0/deno-*.ts` — a tracked shell helper is a tracked shell helper wherever it sits. A shebang there must name `node` or `deno` as its interpreter — the shebang is read as an interpreter line, so `#!/bin/sh -c deno run x` is a shell helper and not a Deno entry point; a shell or Python interpreter is a tracked helper in a language the repository does not run. The existing `.sh`/`.py` file rejection already covers the whole tree, including `src/` and the Deno graph. `deno-hooks` requires the exact Deno hook shebang for `.superman/hooks/*`, and `deno-runtime-shebang` accepts both `node` and `deno`.

## References

- docs/adr/0003-zero-runtime-deps-typescript-only.md
- spec §3, §5.6, §13
