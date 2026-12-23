---
id: WRK-026
title: The test ExecHost helper bridges Node child processes to Deno.Command and stays decoupled from src/toolEnv.ts for G9 replay
domain: workaround
rules: false
files: ["test/support/execHost.ts"]
---

Source: docs/adr/0021-no-prose-comments.md

## Decision

`test/support/execHost.ts` lets tests running under Vitest on Node.js exercise product code written against Deno's `ExecHost` seam (`src/exec.ts`), while remaining loadable when G9 replays candidate tests and support files against a base commit. It compensates for three tool and runner constraints: (1) Deno's `Deno.Command` resolves bare executable names against `PATH` and throws a synchronous `NotFound` error rather than emitting an async `ENOENT` event; (2) G9 (`src/gates/replay.ts`) replays `test/support/*` against the base tree where `src/toolEnv.ts` may differ or not exist, so `inheritedEnvironment` duplicates the `node_modules/.bin` `PATH` rule without importing `src/toolEnv.ts`; and (3) Vitest runs on Node.js rather than Deno, so `nodeHost` wraps `node:child_process.spawn` and Node streams behind the `Deno.Command` Web-stream interface with owned-PID signal guards. This explains these compensations in `test/support/execHost.ts` and gives no license to bypass `src/exec.ts` or duplicate product logic elsewhere. Each entry below names the tool, its version, the behavior, what the code does and what would let the workaround go.

## Deno 2.9.9 bare-name PATH lookup and synchronous NotFound spawn error

- **Tool and version:** Deno 2.9.9 (pinned in `.superman/ci/tool-assets.json`, `deno.version`, source commit `2dd4b99cebf52880ce1a8549fb4bdb2b5850335f`) vs Node.js `child_process.spawn` (measured on Node.js 26.15.0; CI pinned to `26.15.0` in `.github/workflows/ci.yml`, local `engines.node: ">=26"` in `package.json` and `"node": "26"` in `superman.lock.json`).
- **Behavior:** `Deno.Command.prototype.spawn()` resolves bare program names against the child `PATH` (using `:`-separated POSIX entries) without invoking a shell and throws a `NotFound`-named error synchronously when the executable does not exist. Node's `child_process.spawn` instead returns a `ChildProcess` handle and reports `ENOENT` asynchronously on the `'error'` event.
- **What the code does:** `resolveExecutable` checks direct file existence when `program` contains `"/"` and otherwise scans `PATH` split on `":"`. Inside `nodeHost().Command.prototype.spawn()`, if `resolveExecutable` returns `undefined`, it throws ``Object.assign(new Error(`spawn ${this.program} ENOENT`), { name: "NotFound" })`` synchronously before calling `node:child_process.spawn`, matching the `NotFound` check in `src/exec.ts`.
- **What would let it go:** running the Vitest suite directly under Deno rather than bridging `Deno.Command` onto Node's `child_process`.

## G9 base-replay independence of inheritedEnvironment from src/toolEnv.ts

- **Tool and version:** G9 behavior and refactor replay (`src/gates/replay.ts`) running Vitest 5.1.2 (`package.json`).
- **Behavior:** G9 checks out the base commit, copies the candidate's changed tests and `test/support/*` helper files onto that base tree, and runs Vitest there. If a test support module imports a product module added or modified on the candidate branch (such as `src/toolEnv.ts`), loading the support file on base fails with a module-load or missing-export error instead of running the test cases.
- **What the code does:** `inheritedEnvironment(cwd)` prepends `join(cwd, "node_modules", ".bin")` to `process.env.PATH` directly without importing `src/toolEnv.ts`, mirroring how `src/toolEnv.ts` puts a fixture's fake tools ahead of host binaries when product code spawns without an explicit environment. It leaves `TSRS_FAST` untouched from `process.env` so a product spawn that omits its explicit environment stays observable to `TSRS_FAST` tests. `test/toolEnv.test.ts` pins parity between `inheritedEnvironment` and `toolEnvironment`'s `PATH` rule so the two cannot silently drift.
- **What would let it go:** a G9 replay harness that treats `src/toolEnv.ts` as a frozen base invariant or no longer replays `test/support/execHost.ts` against commits predating `src/toolEnv.ts`.

## Node.js child_process and Web Streams behind Deno.Command under Vitest 5.1.2

- **Tool and version:** Node.js `node:child_process` and `node:stream` (measured on Node.js 26.15.0; CI pinned to `26.15.0` in `.github/workflows/ci.yml`, local `engines.node: ">=26"` in `package.json` and `"node": "26"` in `superman.lock.json`) running Vitest 5.1.2 (`package.json`) against Deno 2.9.9's `Deno.Command` / `ExecHost` interface (`src/exec.ts`).
- **Behavior:** Vitest executes tests under Node.js where `globalThis.Deno` is absent, while product commands expect `ExecHost.Command` to expose Web `ReadableStream<Uint8Array>` stdout/stderr, an optional Web `WritableStream<Uint8Array>` stdin, a `status` promise resolving `{ code, signal }`, and `host.kill(pid, signal)`. Additionally, Node emits an unhandled `'error'` event on `child.stdin` when a child closes before stdin finishes writing, and `process.kill(0 | -1 | unowned)` would signal the test runner's own process group if called by a mutant or buggy caller.
- **What the code does:** `nodeHost` adapts `node:child_process.spawn` to `ExecHost` using `Readable.toWeb` and `Writable.toWeb`, attaches a no-op `'error'` listener on `child.stdin`, records spawned and detached PIDs in `spawnedPids` and `detachedPids`, and throws `RangeError` in `host.kill` before calling `process.kill` for `0`, non-integer, or unowned PIDs/PGIDs (pinned by `test/exec.test.ts`).
- **What would let it go:** running the full test suite natively on Deno so tests use `Deno.Command` directly without a Node adapter.
