---
id: WRK-022
title: The merge-ready test fixture mirrors GitHub artifact ordering, commit endpoints, and gh CLI behaviors
domain: workaround
rules: false
files: ["test/merge-ready.test.ts"]
---

Source: docs/adr/0021-no-prose-comments.md

## Decision

`test/merge-ready.test.ts` drives `superman merge-ready` against an in-process fake `gh` host shaped to match four GitHub REST API and `gh` CLI behaviors (paired with `WRK-010` for `src/forge.ts`). superman does not pin `gh` (it is a checked PATH tool, C38). First, GitHub lists the newest upload of a duplicate artifact name first, matching the upload `gh run download --name` fetches (C41 `17-MR30`). Second, GitHub's diff-bearing `/commits/{sha}` can exceed 1 MiB, so `merge-ready` queries lightweight `/git/commits/{sha}`. Third, `gh api` exits 1 for every HTTP error and reports 404/403/rate-limit statuses only in stderr text, and wraps `--slurp` output in an outer JSON array. Fourth, `gh run download` extracts multiple artifacts into named subdirectories but extracts a single artifact flat into `--dir`, where real bootstrap artifacts also contain internal coverage subdirectories. This explains these fixture behaviors in `test/merge-ready.test.ts` and gives no license for heuristic CLI output scraping elsewhere. Each entry below names the tool, its version, the behavior, what the code does and what would let the workaround go.

## GitHub artifact listings order the newest duplicate-name upload first

- **Tool and version:** GitHub Actions REST API `GET /repos/{owner}/{repo}/actions/runs/{run_id}/artifacts` and unpinned `gh run download --name` (measured with `gh 2.107.0 (2026-12-10)` in `WRK-010` and `gh 2.108.0 (2026-12-16)` on 2026-12-19 on darwin-arm64; superman does not pin `gh`).
- **Behavior:** When a workflow run is re-run and uploads a newer artifact with the same name as a previous attempt, GitHub's artifacts endpoint lists the newest upload first, and `gh run download --name <name>` downloads that newest upload.
- **What the code does:** `"a re-run passes: carried-over jobs keep their uploads, a re-run job brings its own"` lists artifact id `8` (`gates-linux-x64`, `11:15:00Z`) before earlier artifact id `4` (`gates-linux-x64`, `10:21:00Z`), verifying that `src/merge-ready.ts` keeps the first (newest) entry per artifact name to match what `gh run download` fetches.
- **What would let it go:** downloading artifacts by immutable artifact ID rather than by `--name`, removing reliance on list ordering.

## GitHub diff-bearing /commits/{sha} vs lightweight /git/commits/{sha}

- **Tool and version:** GitHub REST API (`api.github.com`) accessed through unpinned `gh` (measured with `gh 2.107.0` / `gh 2.108.0`; superman does not pin `gh`).
- **Behavior:** `GET /repos/{owner}/{repo}/commits/{sha}` includes full patch diffs and can exceed 1 MiB on large merge commits, whereas `GET /repos/{owner}/{repo}/git/commits/{sha}` returns only commit metadata and parent SHAs.
- **What the code does:** `Forge.restCommits` serves >1 MiB patch payloads on `commits/{sha}` while `route` serves parent SHAs on `git/commits/{sha}`. `"merge-ready queries git/commits rather than diff-bearing commits/ so >1 MiB tested merge diffs succeed"` asserts that `src/merge-ready.ts` calls `git/commits/{sha}` and never `commits/{sha}`.
- **What would let it go:** a GitHub REST option to omit patches on `/commits/{sha}` or an alternative API returning tested-merge parents without commit diffs.

## gh api --slurp wrapping and HTTP status stderr lines

- **Tool and version:** `gh`, unpinned checked PATH tool (measured with `gh 2.107.0 (2026-12-10)` in `WRK-010` and `gh 2.108.0 (2026-12-16)` on 2026-12-19 on darwin-arm64; superman does not pin `gh`).
- **Behavior:** As recorded in `WRK-010`, `gh api` exits 1 for every HTTP error and names the HTTP status only on stderr (`gh: Not Found (HTTP 404)`, `gh: Forbidden (HTTP 403)`, `gh: API rate limit exceeded (HTTP 403)`), and `--slurp` wraps pages in an outer JSON array.
- **What the code does:** `answer` in `test/merge-ready.test.ts` emits those exact stderr strings for `hidden`, `refused`, and `rateLimited` resources, wraps `--slurp` responses in `[body]`, and exits 1 on unknown resources so all `ghOrAbsent` and pagination tests exercise the exact `gh` wire shapes.
- **What would let it go:** a `gh` release exposing structured HTTP status codes on failure without stderr text matching, alongside retiring `WRK-010`.

## gh run download flat single-artifact extraction and bootstrap internal subdirs

- **Tool and version:** `gh`, unpinned checked PATH tool (measured with `gh 2.107.0 (2026-12-10)` in `WRK-010` and `gh 2.108.0 (2026-12-16)` on 2026-12-19 on darwin-arm64; superman does not pin `gh`).
- **Behavior:** As recorded in `WRK-010`, `gh run download` extracts multiple `--name` artifacts into separate `<dir>/<name>/` subdirectories but extracts a single `--name` artifact flat into `<dir>/`. Real CI bootstrap artifacts also contain internal subdirectories such as `coverage-incremental-*` and `coverage-deno-*` holding large or unrelated JSON files (such as `coverage-final.json`).
- **What the code does:** `answer` writes multi-artifact downloads under `<dir>/<name>/`, and `"a single-artifact gh download extracted flat into --dir is attributed to that artifact and ignores internal subdirs"` plants top-level `bootstrap.json` beside `coverage-incremental-123/coverage-final.json` (>32 MiB) and `coverage-deno-456/failing.json` to verify that `carriedReceipts` reads only top-level `.json` files and never descends into internal subdirectories.
- **What would let it go:** a `gh` release that always extracts each artifact into its own named subdirectory and receipt artifacts containing no sibling coverage subdirectories.
