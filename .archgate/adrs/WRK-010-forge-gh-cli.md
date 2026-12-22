---
id: WRK-010
title: The forge reader compensates for how gh reports a refused request and lays out a downloaded artifact
domain: workaround
rules: false
files: ["src/forge.ts"]
---

Source: docs/adr/0021-no-prose-comments.md

## Decision

The forge reader reads GitHub through `gh`, the GitHub CLI. The reader is `src/forge.ts`, or `src/platform/forge.ts` if v0 ticket 71 moves it. That ticket keeps a file at `src/forge.ts` in either case (`.scratch/superman-v0/architecture-restructuring.md` §5.2), so the scope of this record stays that file. If the reader moves, a spec-kind PR names the new file afterwards. superman does not pin `gh`: the v0 spec lists it among the external tools that are pinned devDependencies, pinned CI binaries or checked PATH tools (`.scratch/superman-v0/spec.md` §2, item 6), and `gh` is a checked PATH tool (C38). The forge reader compensates for two of the behaviors of `gh`. `gh` exits 1 for every HTTP error and names the status only in its error text, so the read that treats a hidden or refused resource as absent matches that text. `gh` extracts a single requested artifact straight into the download directory but several artifacts into one directory each, so the receipt reader accepts both layouts. This explains these two compensations in the forge reader and gives no license for other unpinned-tool parsing elsewhere. Each entry below names the tool, the version it was measured with, the behavior, what the code does and what would let the workaround go.

## gh api names a refused request's HTTP status only on stderr

- **Tool and version:** `gh`, measured with gh 2.107.0 (2026-12-10) on 2026-12-16 on darwin-arm64. superman does not pin `gh`.
- **Behavior:** `gh api` exits 1 for an HTTP error response and prints the status in its error text on stderr. Measured on 2026-12-16 on darwin-arm64: `gh api repos/r3dlex/superman/this-path-does-not-exist` exited 1 and printed `gh: Not Found (HTTP 404)`. `gh help exit-codes` gives 1 for any failure, 2 for a cancelled command and 4 for missing authentication, so the exit status does not tell a missing resource from a refused one, a rate limit or a network failure. GitHub answers some reads with HTTP 403 that do not mean the run failed, such as a private repository's rulesets without a paid plan.
- **What the code does:** the read of a resource that may be absent returns "absent" only when `gh` ran, exited nonzero, and its stderr names `HTTP 404`, or `HTTP 403` without `rate limit`. Every other failure stays a tool failure, a spawn error or a timeout included. `test/merge-ready.test.ts` holds each case: "rulesets GitHub hides or lacks (HTTP 404) mean best effort", "a ruleset read GitHub refuses (HTTP 403) means best effort", "a rate-limit HTTP 403 on branch rulesets fails closed as a tool error", "a zero-exit ruleset response with HTTP 404 warning text on stderr is still parsed as strict", and the row "ghOrAbsent ruleset with 404 stderr" of "a hanging %s times out and returns exit 2". The test's fake `gh` prints the measured 404 line.
- **What would let it go:** a `gh` release whose exit status or error output names the HTTP status in a form meant for programs, or a read through `gh api --include`, whose output starts with the status line, as the Link-header pagination in the same file already reads it.

## gh run download extracts a single artifact flat

- **Tool and version:** `gh`, measured with gh 2.107.0 (2026-12-10) on 2026-12-16 on darwin-arm64. superman does not pin `gh`.
- **Behavior:** `gh run download --help` in gh 2.107.0: "The contents of each artifact will be extracted under separate directories based on the artifact name. If only a single artifact is specified, it will be extracted into the current directory." `--dir` names the directory to download into, the current one by default.
- **What the code does:** after `gh run download` with one `--name` per requested artifact, the receipt reader reads the `.json` files of each top-level directory whose name was requested. When exactly one name was requested, it also reads the top-level `.json` files, as that artifact's. It skips any other top-level directory or file. `test/merge-ready.test.ts` holds both layouts: "a single-artifact gh download extracted flat into --dir is attributed to that artifact and ignores internal subdirs" and "a stray non-directory file or top-level .json in a multi-artifact download directory is ignored".
- **What would let it go:** a `gh` release that extracts a single artifact into a directory of its own too. The reader's branch for top-level files could then go.
