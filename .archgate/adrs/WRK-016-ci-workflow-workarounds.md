---
id: WRK-016
title: The CI workflow compensates for missing unzip on linux-arm64 runners and ambiguous github.ref_name on tags
domain: workaround
rules: false
files: [".github/workflows/ci.yml"]
---

Source: docs/adr/0021-no-prose-comments.md

## Decision

`.github/workflows/ci.yml` provisions checksum-locked Deno archives across all three self-hosted platforms and computes `HEAD_REF` for pull-request and nightly runs. It compensates for two runner-environment and GitHub Actions context behaviors: the self-hosted `linux-arm64` runners ship no `unzip` binary while Deno releases ship as `.zip` archives, and GitHub Actions sets `github.ref_name` to the short tag name (`main`) for a tag named `main`. This explains both compensations in `.github/workflows/ci.yml` and gives no license for ad-hoc archive extractors or ref-parsing shortcuts elsewhere. Each entry below names the tool or environment, its version, the behavior, what the workflow does, and what would let the workaround go.

## Self-hosted linux-arm64 runners ship no unzip binary for Deno zip archives

- **Tool and version:** Deno `2.9.9` (`.superman/ci/tool-assets.json`, `deno.*.url` `.zip` archives), provisioned under Node `26.15.0` (`actions/setup-node`, `node-version: '26.15.0'`) on self-hosted `actions/runner` `2.334.0` and `2.338.2` hosts (`.superman/ci/execution-profiles.json`), including the `linux-arm64` runners (`r3dlex-linux-arm64-1`, `r3dlex-linux-arm64-2`, `r3dlex-linux-arm64-mini-1`, `r3dlex-linux-arm64-mini-2`).
- **Behavior:** Deno's official release artifacts are `.zip` archives (unlike Archgate and Trivy, which ship `.tar.gz` archives extracted with `tar`). Because Deno does not yet exist during its own provisioning step, extraction runs in Node; macOS and Linux x64 runners include an `unzip` binary on `PATH`, whereas the self-hosted `linux-arm64` runners do not.
- **What the workflow does:** every job in `.github/workflows/ci.yml` (`bootstrap`, `nightly-g6-shard`, `nightly-g6-shard-wave-1`, `nightly-corpus-merge`, `g6-slow`, `g6-slow-plan`, and `g6-slow-shard`) imports `.superman/ci/extract-zip.ts` (`zipEntry`, `zipContent`, zero dependencies, using Node's `node:zlib` `inflateRawSync`) to extract the `deno` binary uniformly on every platform before verifying `binarySha256` and `deno --version`. `.superman/ci/extract-zip.test.ts` tests the reader directly, and `.superman/ci/ci-workflow.test.ts` verifies that every job invokes `extract-zip.ts` during Deno provisioning before any pre-install G8 or `pnpm install` step.
- **What would let it go:** Deno publishing `.tar.gz` release archives (matching Archgate and Trivy), Node providing a built-in zip reader, or an operator-enforced guarantee that `unzip` is installed on every required runner image including `linux-arm64`.

## GitHub Actions github.ref_name collides between branch main and a tag named main

- **Tool and version:** GitHub Actions expression context (`github.ref_name`, `github.ref_type`, `github.ref`), hosted by GitHub Actions (unpinned platform service; `actions/runner` `2.334.0` and `2.338.2` in `.superman/ci/execution-profiles.json`).
- **Behavior:** for a tag named `main`, GitHub Actions populates `github.ref` as `refs/tags/main`, `github.ref_type` as `tag`, and `github.ref_name` as `main` — identical to `github.ref_name` for branch `refs/heads/main`. Passing bare `github.ref_name` into `HEAD_REF` would allow a tag named `main` to look like branch `main` to the nightly evaluator.
- **What the workflow does:** sets workflow-level `HEAD_REF` to `${{ github.head_ref || (github.ref_type == 'branch' && github.ref_name) || github.ref }}`, so branch runs pass the branch name while tag and other non-branch runs pass the full `github.ref` (`refs/tags/main`), which the nightly evaluator refuses (`.superman/deno-bootstrap/tests/bootstrap.test.ts`, "a dispatched nightly from a tag named main"; `test/affected.changeModelBoundaries.test.ts`, tag-spoofing guard cases). Independently, the first step of every nightly-capable job (`bootstrap`, `nightly-g6-shard`, `nightly-g6-shard-wave-1`, and `nightly-corpus-merge`; `The nightly runs on main only`) stops any scheduled or dispatched run whose `github.ref` is not `refs/heads/main` before checkout.
- **What would let it go:** a GitHub Actions context property that yields the branch name only for branch refs and never strips `refs/tags/` for tags, or an evaluator contract that consumes `GITHUB_REF` directly instead of short `HEAD_REF` names.
