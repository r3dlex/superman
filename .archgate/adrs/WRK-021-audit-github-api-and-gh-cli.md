---
id: WRK-021
title: The audit test fixture mirrors GitHub REST endpoint quirks and gh CLI framing
domain: workaround
rules: false
files: ["test/audit.test.ts"]
---

Source: docs/adr/0021-no-prose-comments.md

## Decision

`test/audit.test.ts` drives `superman audit` against an in-process fake `gh` host shaped to match four GitHub REST API and `gh` CLI behaviors that `src/audit.ts` relies on. superman does not pin `gh` (it is a checked PATH tool, C38). First, GitHub's closed-PR list endpoint omits `merged_by`, forcing a per-PR read (C41 `17-AU16`). Second, GitHub's repository activity endpoint ignores `?page=` and strictly uses cursor pagination (`after=...`) with RFC 8288 `Link` headers. Third, GitHub's diff-bearing `/commits/{sha}` endpoint can exceed 1 MiB for large commits, whereas `/git/commits/{sha}` returns lightweight commit objects with `tree.sha`. Fourth, `gh api` frames `--include` HTTP headers and `--slurp` pages, exits 1 on missing resources, and `gh run download` writes receipts per artifact directory or exits 1 when expired. This explains these fixture behaviors in `test/audit.test.ts` and gives no license for ad-hoc REST parsing elsewhere. Each entry below names the tool, its version, the behavior, what the code does and what would let the workaround go.

## GitHub closed-PR list omits merged_by

- **Tool and version:** GitHub REST API (`api.github.com`) accessed through unpinned `gh` (measured with `gh 2.107.0 (2026-12-10)` in `WRK-010` and `gh 2.108.0 (2026-12-16)` on 2026-12-19 on darwin-arm64; superman does not pin `gh`).
- **Behavior:** `GET /repos/{owner}/{repo}/pulls?state=closed` returns pull request summary objects that omit `merged_by`; only `GET /repos/{owner}/{repo}/pulls/{number}` includes `merged_by`.
- **What the code does:** `paginatedPulls` in `test/audit.test.ts` strips `merged_by` from every closed-PR list entry, and `route` returns the full pull object (with `merged_by`) only on `pulls/{number}`. `"a clean window lists each merge it judged and exits 0"` and every other merge-actor test therefore fail if `src/audit.ts` tries to read `merged_by` from the list endpoint instead of fetching each merged PR individually.
- **What would let it go:** a GitHub REST API change that includes `merged_by` on `GET /repos/{owner}/{repo}/pulls?state=closed` list items and `src/audit.ts` reading it from the list response.

## GitHub repository activity strictly uses cursor pagination

- **Tool and version:** GitHub REST API `GET /repos/{owner}/{repo}/activity` accessed through unpinned `gh` (measured with `gh 2.107.0` / `gh 2.108.0`; superman does not pin `gh`).
- **Behavior:** `/repos/{owner}/{repo}/activity` ignores `?page=` parameters and paginates exclusively via `after=<cursor>` query parameters emitted in RFC 8288 `Link: <...>; rel="next"` response headers.
- **What the code does:** `paginatedActivity` in `test/audit.test.ts` ignores `?page=`, advances only on `after=cursorN`, and emits `link: <https://api.github.com/repos/.../activity?...&after=cursorN>; rel="next"` headers when `--include` is passed. `"audit follows cursor Link rel=next (after=cursor2) for /activity past item 100"` and `"audit stops paginating closed PRs and activity once a page crosses since even when Link rel=next is present"` verify that `src/audit.ts` never sends `?page=` or `--paginate` and follows `Link rel="next"` cursors until the page crosses `--since`.
- **What would let it go:** GitHub supporting deterministic page-based or GraphQL-unified activity queries that replace cursor `Link`-header pagination in `src/audit.ts`.

## GitHub diff-bearing /commits/{sha} vs lightweight /git/commits/{sha}

- **Tool and version:** GitHub REST API (`api.github.com`) accessed through unpinned `gh` (measured with `gh 2.107.0` / `gh 2.108.0`; superman does not pin `gh`).
- **Behavior:** `GET /repos/{owner}/{repo}/commits/{sha}` embeds full file patch diffs and can exceed `exec`'s 1 MiB output limit on large merges, whereas `GET /repos/{owner}/{repo}/git/commits/{sha}` returns only the lightweight Git commit object (`sha`, `tree.sha`, `parents`).
- **What the code does:** `Forge.restCommits` serves >1 MiB patch payloads on `commits/{sha}` while `route` serves lightweight `{ sha, tree: { sha }, parents }` on `git/commits/{sha}`. `"audit queries git/commits rather than diff-bearing commits/ so >1 MiB commit diffs succeed"` asserts that `src/audit.ts` calls `git/commits/{sha}` and never `commits/{sha}`.
- **What would let it go:** removing the need to inspect commit trees via REST, or a GitHub API parameter on `/commits/{sha}` that omits diff patches.

## gh api --include/--slurp framing and gh run download exit codes

- **Tool and version:** `gh`, unpinned checked PATH tool (measured with `gh 2.107.0 (2026-12-10)` in `WRK-010` and `gh 2.108.0 (2026-12-16)` on 2026-12-19 on darwin-arm64; superman does not pin `gh`).
- **Behavior:** `gh api --slurp` wraps paginated JSON responses in an outer array; `gh api --include` prepends raw HTTP status lines and headers (optionally starting with `HTTP/1.1 100 Continue`, with CRLF or LF line endings) separated by a blank line from the JSON body; unknown endpoints exit 1; and `gh run download <runId> --dir <dir>` writes each artifact under `<dir>/<artifactName>/` or exits 1 when artifacts have expired.
- **What the code does:** `formatInclude` and `answer` in `test/audit.test.ts` reproduce `--include` header blocks (`httpPrefix`, `httpEol`, `linkHeader`, `extraHeader`, `rawInclude`), `--slurp` array wrapping, exit 1 on missing resources, and `gh run download` directory extraction/failure so pagination, header parsing, and expired-artifact handling are tested in-process.
- **What would let it go:** a `gh` release exposing structured JSON metadata (status, headers, next cursor, and artifact payloads) without raw HTTP header scraping or exit-code overloading.
