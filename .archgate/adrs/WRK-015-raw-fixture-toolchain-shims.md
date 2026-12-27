---
id: WRK-015
title: The raw-fixture harness compensates for pnpm 12 pruning a symlinked host node_modules during pnpm exec
domain: workaround
rules: false
files: [".superman/ci/**"]
---

Source: docs/adr/0021-no-prose-comments.md

## Decision

The shared process-fixture harness in `.superman/ci/raw-fixture.ts` and its test suite `.superman/ci/raw-fixture.test.ts` compensate for pnpm 12's behaviors: preventing pnpm 12 from auto-installing and pruning a symlinked host `node_modules` tree (and supplying `pnpm-lock.yaml` plus a `PATH` fallback for its `.tools/pnpm` shim). One folder-scoped ADR covers `.superman/ci/**` so `archgate review-context` reaches it from both the harness and its tests. The entry below names the tool, its version, the behavior, what the code does and what would let the workaround go.

## pnpm 12 prunes symlinked host `node_modules`, requires `pnpm-lock.yaml` offline and needs a `PATH` shim fallback

- **Tool and version:** `pnpm` 12.29.0 (`package.json`, `.superman/ci/bootstrap.json`).
- **Behavior:** Fixture repositories link `node_modules` to the host checkout's installed tree through a symlink. When `pnpm exec` runs in a directory whose `node_modules` carries no matching install state, pnpm 12's default `verify-deps-before-run` starts an install that prunes the symlinked host `node_modules` tree (reproduced and recorded in `.scratch/superman-v0/gate1-preparation.md`), removing host tools for subsequent runs. Native pnpm 12's offline probe also requires `pnpm-lock.yaml` alongside `package.json`, and CI runners place pinned `pnpm` on `PATH` without a developer store at `~/.local/share/pnpm/.tools/pnpm/12.29.0/`.
- **What the code does:** `buildApprovedBaseTemplate` in `.superman/ci/raw-fixture.ts` writes `.npmrc` with `ignore-scripts=true`, `ignore-pnpmfile=true` and `verify-deps-before-run=false`, and copies the repository's `pnpm-lock.yaml` into the approved-base template. `fixture` resolves the pnpm executable from `SUPERMAN_TEST_PNPM`, then the optional developer store, and falls back to `which pnpm` so `.tools/pnpm` is always created and G11 does not fail with `ENOENT` instead of the expected gate verdict. `.superman/ci/raw-fixture.test.ts` ("a pnpm command in the fixture leaves the host's node_modules alone") runs `pnpm exec` offline against a symlinked host tree with no install state and asserts that the host binary remains on disk.
- **What would let it go:** A pnpm release that does not auto-prune a symlinked `node_modules` during `pnpm exec` without `.npmrc` opt-outs, or fixtures that no longer symlink host `node_modules`.
