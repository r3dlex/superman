---
id: WRK-014
title: The CI zip extractor reads Deno release archives with Node built-ins because linux-arm64 runners ship no unzip binary
domain: workaround
rules: false
files: [".superman/ci/extract-zip.ts"]
---

Source: docs/adr/0021-no-prose-comments.md

## Decision

`.superman/ci/extract-zip.ts` implements a minimal zero-dependency ZIP reader over Node's `node:zlib` built-in (`inflateRawSync`), and `.github/workflows/ci.yml` imports it to extract the pinned Deno executable from its release archive before Deno exists on the runner. Shelling out to an external `unzip` binary depends on runner host images and fails on the self-hosted `linux-arm64` runners, while Node 26 has no built-in ZIP container reader and ADR 0003 (`SUP-001`) forbids third-party runtime dependencies. This explains why `.superman/ci/extract-zip.ts` exists and gives no reason to expand it into a general-purpose archive library. The entry below names the tools, their versions, the behavior, what the code does and what would let the workaround go.

## Deno ships as a ZIP archive while self-hosted linux-arm64 runners lack `unzip` and Node has no built-in ZIP reader

- **Tool and version:** Deno 2.9.9 (`.superman/ci/tool-assets.json`, `superman.lock.json`), whose upstream release assets ship as `.zip` archives (`deno-aarch64-apple-darwin.zip`, `deno-x86_64-unknown-linux-gnu.zip`, `deno-aarch64-unknown-linux-gnu.zip`); Node 26 (`package.json`, `.superman/ci/bootstrap.json`, measured with Node 26.5.0); and the self-hosted `linux-arm64` runner environment (`r3dlex-linux-arm64-*`, `.superman/ci/execution-profiles.json`).
- **Behavior:** Invoking an external `unzip` command during CI Deno provisioning failed on the self-hosted `linux-arm64` runner with `Error: spawnSync unzip ENOENT` (recorded on 2026-11-07 in `.scratch/superman-v0/gate1-preparation.md`), whereas the `macos-15` and `ubuntu-24.04` hosts preinstalled `unzip`. Node 26's `node:zlib` exposes raw DEFLATE (`inflateRawSync`) without a ZIP container parser, and ADR 0003 (`SUP-001`) permits no third-party runtime npm dependencies.
- **What the code does:** `.superman/ci/extract-zip.ts` scans the bounded trailing 65,535-byte ZIP comment window for the end-of-central-directory record, parses central-directory and local-file headers with `Buffer` reads, and returns stored (`0`) or `inflateRawSync`-inflated (`8`) bytes while refusing malformed records, size mismatches and unsupported compression methods. `.superman/ci/extract-zip.test.ts` constructs in-memory single-entry ZIP buffers and verifies stored and deflated extraction, missing entries, non-zip input and unsupported compression methods. `.github/workflows/ci.yml` verifies both the downloaded archive SHA-256 and the extracted binary SHA-256 around the extraction.
- **What would let it go:** Upstream Deno shipping `.tar.gz` release archives (extractable with `tar`, as Archgate and Trivy are), Node adding a built-in ZIP container reader, or every approved self-hosted runner profile guaranteeing an audited `unzip` binary.
