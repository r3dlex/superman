---
id: WRK-017
title: The version process test separates Deno runtime errors from CLI output and bounds spawnSync timeouts
domain: workaround
rules: false
files: ["test/version.process.test.ts"]
---

Source: docs/adr/0021-no-prose-comments.md

## Decision

`test/version.process.test.ts` runs `src/main.ts --version` under the real pinned Deno binary and compensates for two tool behaviors. First, Deno 2.9.9 exits 1 with `"error: "` on stderr for its own runtime errors, permission denials, syntax errors, and uncaught exceptions, and prints a panic banner on panics, while G9's behavior replay (`src/gates/replay.ts`) counts only Vitest `AssertionError` failures as `feature-red` and treats any plain thrown `Error` as a non-assertion tool failure. Second, Node's `child_process.spawnSync` blocks Vitest's event-loop timeout, so each synchronous spawn carries its own timeout. This explains these compensations in `test/version.process.test.ts` and gives no license for heuristic stderr matching or blocking spawns elsewhere. Each entry below names the tool, its version, the behavior, what the code does and what would let the workaround go.

## Deno 2.9.9 runtime errors and panics vs CLI exits under G9 replay

- **Tool and version:** Deno 2.9.9 (pinned in `.superman/ci/tool-assets.json`, `deno.version`, source commit `2dd4b99cebf52880ce1a8549fb4bdb2b5850335f`), executed inside Vitest 5.1.2 (`package.json`) and replayed by G9 (`src/gates/replay.ts`).
- **Behavior:** Measured on 2026-12-19 on darwin-arm64 with pinned `deno 2.9.9` and `NO_COLOR=1`: Deno ends a run with exit status 1 and plain stderr starting `"error: "` on permission denials (`deno run --no-prompt --no-config --no-lock --no-npm --no-remote` reading `/etc/hosts` printed `error: Uncaught (in promise) NotCapable: ...` and exited 1), uncaught exceptions (`error: Uncaught (in promise) Error: ...`, exit 1), syntax errors (`error: SyntaxError: ...`, exit 1), and missing modules (`error: Module not found ...`, exit 1); runtime panics exit nonzero with a line starting `"Deno has panicked"` (`NO_COLOR=1` keeps both free of ANSI escapes). Meanwhile, G9 (`src/gates/replay.ts`) classifies a failed test as `feature-red` only when every failure message starts with `"AssertionError:"` (or matches a compiler-confirmed missing symbol/module on base), blocks on any plain thrown `Error`, and runs tests under a stripped environment keeping `PATH` plus trimmed `ARCHGATE_BIN` and `SUPERMAN_DENO_BIN` when set. CLI refusals exit 2 (pinned in `test/cli.test.ts` and `test/main.test.ts`), so `superman --version` never exits 1 with stderr starting `"error: "`.
- **What the code does:** `"superman --version exits 0 under the pinned Deno"` resolves the runtime from `SUPERMAN_DENO_BIN` or `"deno"` on `PATH`, probes `--version` against `.superman/ci/tool-assets.json`'s `deno.version`, isolates `HOME`, `TMPDIR` and `DENO_DIR` inside a fresh temp directory with `NO_COLOR: "1"`, `DENO_NO_UPDATE_CHECK: "1"` and `DENO_NO_PACKAGE_JSON: "1"`, and runs `deno run --no-prompt --no-config --no-lock --no-npm --no-remote src/main.ts --version`. It uses Vitest `expect` assertions for a missing `src/main.ts` entrypoint and for the `{ status: 0, stdout: "superman 0.0.0\n" }` check so missing behavior or wrong output registers as `feature-red` under G9. Everything else throws a plain `Error` so G9 never counts a broken runtime or Deno failure as red: a missing or wrong Deno version, a spawn error or signal kill, exit 1 with stderr starting `"error: "`, or any nonzero exit whose stderr matches `/^Deno has panicked/mu`. Any program that exited 1 with stderr starting `"error: "` would be classified as a Deno error, which `--version` never does.
- **What would let it go:** a Deno release that uses a dedicated exit code or structured error channel distinct from script exit 1, or a G9 runner that classifies process-test runtime failures without relying on stderr prefixes.

## child_process.spawnSync blocks Vitest's per-test timeout

- **Tool and version:** Node.js `child_process.spawnSync` (measured on Node 26.15.0; `engines.node: ">=26"` in `package.json`) running inside Vitest 5.1.2 (`package.json`).
- **Behavior:** `spawnSync` synchronously blocks the worker thread's event loop until the child exits or its own `timeout` option fires, preventing Vitest's timer-based per-test timeout from interrupting a hung child process.
- **What the code does:** passes `{ encoding: "utf8", env, timeout: 30_000 }` to both the `deno --version` probe and the `deno run` invocation so every synchronous child execution is bounded independently of Vitest's timeout.
- **What would let it go:** replacing `spawnSync` in `test/version.process.test.ts` with an asynchronous runner (such as `runOwned`) that yields to the event loop and carries its own timeout and cleanup.
