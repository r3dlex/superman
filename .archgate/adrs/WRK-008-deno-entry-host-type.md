---
id: WRK-008
title: The Deno entry declares the host it uses because the primary typecheck has only Node's types
domain: workaround
rules: false
files: ["src/main.ts"]
---

Source: docs/adr/0021-no-prose-comments.md

## Decision

`src/main.ts` runs on Deno, but `tsrs` typechecks it first with Node's types only. So it declares the part of the Deno host it uses and reads the host through that declaration. ADR 0008's Deno amendment keeps `tsrs` the primary checker and adds a supplemental `deno check`, which G2 runs over the same file. This explains the declaration in `src/main.ts` and gives no license for unchecked host casts elsewhere. The entry below names the tool, its version, the behavior, what the code does and what would let the workaround go.

## The primary typecheck has no declaration of the Deno global

- **Tool and version:** `tsrs` 7.1.0 (`package.json`), with `tsconfig.json`'s `"types": ["node"]` and `@types/node` 26.6.12. The supplemental checker is the pinned Deno 2.9.9 (`superman.lock.json` and `.superman/ci/tool-assets.json`; `deno check` in `src/gates/directGates.ts`).
- **Behavior:** the program `tsrs` checks declares no `Deno` global. Code that names `Deno` directly fails G2's primary typecheck: measured on 2026-12-16 on darwin-arm64 and re-verified on 2026-12-20 with `tsrs` 7.1.0 with the entry reading `const host = Deno;` at `src/main.ts(12,14)`, `pnpm exec tsrs --noEmit` reported `error TS2304: Cannot find name 'Deno'`.
- **What the code does:** it declares a structural type of the five host members it uses — the arguments, the working directory, the two output streams and `exit` — reads `globalThis` as an object holding a `Deno` of that type, and passes that host on to the CLI. `test/main.test.ts` installs a recording host of the same shape before importing the entry ("the Deno entry writes the reviewed version through its host and exits 0", "the Deno entry writes a refused argument's usage to stderr and exits 2", "the Deno entry passes its cwd into doctor").
- **What would let it go:** either a primary typecheck whose program includes Deno's own declarations beside Node's, or an entry that `deno check` alone checks.
