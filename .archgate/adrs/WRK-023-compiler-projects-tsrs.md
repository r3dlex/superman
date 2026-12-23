---
id: WRK-023
title: Compiler-project narrowing tests pin tsrs TS6307, composite, output, and symlink behaviors
domain: workaround
rules: false
files: ["test/changeAware.compilerProjects.test.ts"]
---

Source: docs/adr/0021-no-prose-comments.md

## Decision

`test/changeAware.compilerProjects.test.ts` pins the compiler invariants `src/affected/compilerProjects.ts` relies on before narrowing `G2`'s typecheck to per-project `tsrs --noEmit -p <config>` commands (C41). Those invariants stem directly from how `tsrs` enforces (and when it does not enforce) TypeScript project-reference isolation (`TS6307`), reads emitted outputs, and follows `node_modules` or filesystem symlinks. The original empirical probes were recorded on `tsrs 0.20.1` (`TypeScript 7.1.0-beta`), and `package.json` pins `tsrs 7.1.0-rc.4` (`TypeScript 7.1.1-rc`, `microsoft/TypeScript@752806420946`). This explains these compiler-behavior checks in `test/changeAware.compilerProjects.test.ts` and gives no license to relax compiler-evidence verification elsewhere. Each entry below names the tool, its version, the behavior, what the code does and what would let the workaround go.

## tsrs TS6307 requires composite: true, exact per-project -p argv, and still allows .d.ts/.json

- **Tool and version:** `tsrs` `7.1.0-rc.4` (`TypeScript 7.1.1-rc`, pinned in `package.json`; original probes measured on `tsrs 0.20.1` / `TypeScript 7.1.0-beta`).
- **Behavior:** `tsrs` reports `TS6307` on cross-project source imports only when the importing project compiles under its own config with `compilerOptions.composite: true`. Running `tsrs --noEmit` against a root config compiles cross-project imports without `TS6307`; passing `-p a -p b` compiles only `b`; passing `tsrs --noEmit --composite false -p packages/app/tsconfig.json` suppresses `TS6307` and exits 0; and even a `composite: true` project imports declaration (`.d.ts`) and JSON (`.json`) files across projects without triggering `TS6307`.
- **What the code does:** `test/changeAware.compilerProjects.test.ts` verifies that `evaluateChangeModel` falls back to the full configured typecheck whenever any declared project lacks `composite: true`, whenever the configured full typecheck is not the exact set of per-project `tsrs --noEmit -p|--project <config>` commands (alone or after `pnpm exec`, with no extra flags such as `--composite false`, `-b`, `--build`, or a second `-p`), or whenever a changed file is a `.d.ts` or `.json` file.
- **What would let it go:** a `tsrs` compiler mode that enforces strict cross-project boundaries for non-composite projects, `.d.ts`/`.json` imports, and arbitrary CLI flag combinations, or a native compiler-graph API emitted by `tsrs`.

## tsrs --noEmit -p reads emitted declarations and writes tsconfig.tsbuildinfo

- **Tool and version:** `tsrs` `7.1.0-rc.4` (`TypeScript 7.1.1-rc`, pinned in `package.json`; original probes measured on `tsrs 0.20.1` / `TypeScript 7.1.0-beta`).
- **Behavior:** Under `tsrs --noEmit -p packages/app/tsconfig.json`, `tsrs` reads a referenced project's emitted `dist/a.d.ts` instead of its source (failing with `TS6305` when missing, and passing silently against a stale emitted `.d.ts`), and running `tsrs --noEmit -p` on a `composite: true` project writes `tsconfig.tsbuildinfo`.
- **What the code does:** `test/changeAware.compilerProjects.test.ts` asserts that tracked or untracked/ignored working-tree outputs (`outDir`, `declarationDir`, `outFile`, `tsBuildInfoFile`, beside-source `.d.ts`/`.d.mts`/`.d.cts`, and `.tsbuildinfo`) in any declared project — as well as unlistable output directories (`ELOOP`) — refuse narrowing and force the full typecheck.
- **What would let it go:** a `tsrs` flag that type-checks purely from sources without consulting or emitting `.d.ts` or `.tsbuildinfo` artifacts.

## tsrs follows workspace links, pnpm store peer links, and source symlinks without TS6307

- **Tool and version:** `tsrs` `7.1.0-rc.4` (`TypeScript 7.1.1-rc`, pinned in `package.json`; original probes measured on `tsrs 0.20.1` / `TypeScript 7.1.0-beta`).
- **Behavior:** Three filesystem/resolution paths let a `composite: true` project compile another project's sources without a project reference and without `TS6307` (failing with `TS2345` on type errors in the importer while the target exits 0): (1) a workspace package symlink in any resolved `node_modules` pointing into the repository (e.g. `node_modules/@p/core -> ../../packages/core` with `types: src/index.ts`); (2) a pnpm store peer link (`node_modules/.pnpm/ext@1.0.0/node_modules/@p/core -> packages/core`) reached through `packages/app/node_modules/ext`; and (3) a symlink under a project's source root (`packages/app/src/linked -> ../../core/src`) or under a declared external input (`shared/linked -> ../packages/core/src`, `shared/node_modules/@p/core -> ../../../packages/core`).
- **What the code does:** `test/changeAware.compilerProjects.test.ts` verifies that `evaluateChangeModel` falls back to the full typecheck when any resolved `node_modules` links into the repository, when any lockfile or `package.json` declares a local package (`link:`, `workspace:`, `file:`, `injected`, checked instead of walking `.pnpm`), or when any symlink or unlistable directory (`ENAMETOOLONG`) sits under a project root or declared external input (while still permitting external/pnpm-store links, top-level worktree `node_modules` links, and `.git`).
- **What would let it go:** a `tsrs` mode that resolves realpaths before enforcing `TS6307` project boundaries across `node_modules` and symlinks.
