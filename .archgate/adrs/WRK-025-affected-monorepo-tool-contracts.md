---
id: WRK-025
title: The monorepo provider test replays recorded moon, nx, and turbo CLI contracts via fake Node executables
domain: workaround
rules: false
files: ["test/affected.monorepo.test.ts"]
---

Source: docs/adr/0021-no-prose-comments.md

## Decision

`test/affected.monorepo.test.ts` tests the `moon`, `nx`, and `turbo` affected providers end-to-end by writing runtime-generated Node executables onto an isolated `PATH` (keeping zero tracked `.sh`/`.py` files per `SUP-003`) that replay verbatim JSON outputs captured on 2026-12-08 from real tool installations. superman does not pin `moon`, `nx`, or `turbo` (they are external checked PATH tools in adopting repositories, C38). Each provider compensates for specific CLI subcommand dialects, stdin/temp-file protocols, and environment variables of those tools. This explains the recorded fixtures and fake-tool contracts in `test/affected.monorepo.test.ts` and gives no license for unverified mocks elsewhere. Each entry below names the tool, its measured version, the behavior, what the code does and what would let the workaround go.

## moon 2.4.3 v1 vs v2 affected queries and stdin changed-files protocol

- **Tool and version:** `moon`, measured with `moon 2.4.3` on 2026-12-08 (superman does not pin `moon`).
- **Behavior:** `moon project-graph --json` prints the workspace project graph with numeric node indices and `data` map; v1 queries affected projects via `moon query projects --affected --downstream deep` reading changed file paths from stdin, while v2 workspaces answer `moon query affected --downstream deep` with a flat `projects` object. Because changed paths pass over stdin, `--staged` works without requiring a committed git ref.
- **What the code does:** `RECORDED_MOON_2_4_3` holds verbatim `projectGraph`, `queryProjectsAffected` (v1), and `queryAffectedV2` (v2) JSON payloads, and the fake `moon` Node script reads stdin (with a `1500 ms` timeout guard) and switches between v1 and `FAKE_MOON_V2_ONLY=1` v2 fallback so both dialects and `--staged` are verified end-to-end.
- **What would let it go:** a single stable `moon` affected-graph command across supported moon versions, retiring the v1/v2 fallback branch.

## nx 24.1.1 graph --file output and non-interactive daemon-free environment

- **Tool and version:** `nx`, measured with `nx 24.1.1` on 2026-12-08 (superman does not pin `nx`).
- **Behavior:** `nx graph --file=<tmp>` writes the workspace dependency graph to the given file path instead of stdout, `nx show projects --affected --base=<base> --head=<head> --json` prints the affected project array, and running `nx` reliably in CI/headless automation requires `CI=true`, `NX_DAEMON=false`, and `NX_INTERACTIVE=false` to suppress interactive prompts and background daemon state.
- **What the code does:** `RECORDED_NX_24_1_1` holds verbatim `showAffected` and `graph` payloads; the fake `nx` Node script writes `graph` to the `--file=` path and logs `CI`, `NX_DAEMON`, and `NX_INTERACTIVE`, which the test asserts equal `"true"`, `"false"`, and `"false"`.
- **What would let it go:** an `nx` release outputting the affected graph directly to stdout without daemon or interactive prompts by default.

## turbo 2.11.14 turbo ls --output=json vs dry-run task-graph fallback

- **Tool and version:** `turbo`, measured with `turbo 2.11.14` on 2026-12-08 (superman does not pin `turbo`).
- **Behavior:** `turbo ls --output=json` and `turbo ls --filter=... --output=json` enumerate all and affected workspace packages, while `turbo run test --dry-run=json` emits the task dependency graph (`packages`, `tasks`, `globalCacheInputs`). Older `turbo` versions lack the `ls` subcommand and exit 1 with `error: unrecognized subcommand 'ls'`, requiring fallback to `turbo run test --dry-run=json --filter=...`.
- **What the code does:** `RECORDED_TURBO_2_11_14` holds verbatim `lsAll`, `lsAffected`, and `dryRunAffected` payloads; the fake `turbo` Node script serves `ls` by default and returns exit 1 with the unrecognized-subcommand stderr under `FAKE_TURBO_NO_LS=1` to exercise the dry-run fallback path.
- **What would let it go:** dropping support for `turbo` releases without `turbo ls --output=json`, allowing the `FAKE_TURBO_NO_LS` fallback branch to retire.
