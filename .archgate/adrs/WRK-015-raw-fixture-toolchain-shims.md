---
id: WRK-015
title: The raw-fixture harness compensates for pnpm 12 symlink pruning, Deno optional import.meta.dirname and tsrs Node-only typing
domain: workaround
rules: false
files: [".superman/ci/**"]
---

Source: docs/adr/0021-no-prose-comments.md

## Decision

The shared process-fixture harness in `.superman/ci/raw-fixture.ts` and its test suite `.superman/ci/raw-fixture.test.ts` compensate for three tool behaviors across pnpm, Deno and `tsrs`: preventing pnpm 12 from auto-installing and pruning a symlinked host `node_modules` tree (and supplying `pnpm-lock.yaml` plus a `PATH` fallback for its `.tools/pnpm` shim), resolving the module directory via `fileURLToPath(import.meta.url)` so Deno typechecking accepts it when `.superman/deno-bootstrap/` tests import it, and loading `.superman/deno-bootstrap/replay.ts` through a computed `file://` URL in `.superman/ci/raw-fixture.test.ts` so `tsrs` does not pull Deno's ambient namespace into the Node-only typecheck. One folder-scoped ADR covers `.superman/ci/**` so `archgate review-context` reaches it from both the harness and its tests. Each entry below names the tool, its version, the behavior, what the code does and what would let the workaround go.

## pnpm 12 prunes symlinked host `node_modules`, requires `pnpm-lock.yaml` offline and needs a `PATH` shim fallback

- **Tool and version:** `pnpm` 12.29.0 (`package.json`, `.superman/ci/bootstrap.json`).
- **Behavior:** Fixture repositories link `node_modules` to the host checkout's installed tree through a symlink. When `pnpm exec` runs in a directory whose `node_modules` carries no matching install state, pnpm 12's default `verify-deps-before-run` starts an install that prunes the symlinked host `node_modules` tree (reproduced and recorded in `.scratch/superman-v0/gate1-preparation.md`), removing host tools for subsequent runs. Native pnpm 12's offline probe also requires `pnpm-lock.yaml` alongside `package.json`, and CI runners place pinned `pnpm` on `PATH` without a developer store at `~/.local/share/pnpm/.tools/pnpm/12.29.0/`.
- **What the code does:** `buildApprovedBaseTemplate` in `.superman/ci/raw-fixture.ts` writes `.npmrc` with `ignore-scripts=true`, `ignore-pnpmfile=true` and `verify-deps-before-run=false`, and copies the repository's `pnpm-lock.yaml` into the approved-base template. `fixture` resolves the pnpm executable from `SUPERMAN_TEST_PNPM`, then the optional developer store, and falls back to `which pnpm` so `.tools/pnpm` is always created and G11 does not fail with `ENOENT` instead of the expected gate verdict. `.superman/ci/raw-fixture.test.ts` ("a pnpm command in the fixture leaves the host's node_modules alone") runs `pnpm exec` offline against a symlinked host tree with no install state and asserts that the host binary remains on disk.
- **What would let it go:** A pnpm release that does not auto-prune a symlinked `node_modules` during `pnpm exec` without `.npmrc` opt-outs, or fixtures that no longer symlink host `node_modules`.

## Deno types `import.meta.dirname` as optional

- **Tool and version:** Deno 2.9.9 (`superman.lock.json`, `.superman/ci/tool-assets.json`), alongside Node 26 (`@types/node` 26.6.12).
- **Behavior:** `.superman/deno-bootstrap/` suites import `.superman/ci/raw-fixture.ts` under Deno, where `ImportMeta.dirname` is typed `string | undefined`, so passing `import.meta.dirname` directly to `path.resolve` fails `deno check`.
- **What the code does:** `.superman/ci/raw-fixture.ts` resolves its directory with `dirname(fileURLToPath(import.meta.url))`, which has type `string` under both Node 26 and Deno 2.9.9.
- **What would let it go:** Retiring `.superman/deno-bootstrap/` imports of `.superman/ci/raw-fixture.ts`, or Deno typing `import.meta.dirname` as non-optional `string` for file modules.

## `tsrs` checks `.superman/ci/` tests with Node types only and cannot traverse Deno operational modules

- **Tool and version:** `tsrs` 7.1.0-rc.4 (`package.json`) with `tsconfig.json` `"types": ["node"]` and `@types/node` 26.6.12, checking beside `.superman/deno-bootstrap/replay.ts` written for Deno 2.9.9.
- **Behavior:** A static import of `../deno-bootstrap/replay.ts` pulls that module's ambient `Deno` references (via `.superman/deno-bootstrap/exec.ts`) into the `tsrs --noEmit` program, which declares no `Deno` global (the same `tsrs` Node-only boundary recorded in `WRK-008` for `src/main.ts`).
- **What the code does:** `.superman/ci/raw-fixture.test.ts` ("the fixture's replay child leaves headroom above G9's replay timeout") builds a runtime URL with `pathToFileURL(resolve(import.meta.dirname, "../deno-bootstrap/replay.ts"))` and imports `replayUrl.href` dynamically so `tsrs` does not follow the module edge statically.
- **What would let it go:** Retiring `.superman/deno-bootstrap/replay.ts` so the test reads the replay timeout from a Node-typed `src/` module, or a primary typecheck whose program includes Deno declarations.
