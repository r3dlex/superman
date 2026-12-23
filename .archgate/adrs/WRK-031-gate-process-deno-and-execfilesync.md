---
id: WRK-031
title: The gate process test captures execFileSync stderr and turns Deno missing-module exits into a boolean assertion under G9 replay
domain: workaround
rules: false
files: ["test/gate.process.test.ts"]
---

Source: docs/adr/0021-no-prose-comments.md

## Decision

`test/gate.process.test.ts` executes a real `preCommit` driver under the pinned Deno runtime (so `src/exec.ts` resolves the real `Deno.Command` host while Vitest runs under Node) and compensates for two tool behaviors. First, Node's `child_process.execFileSync` writes child stderr directly to parent `process.stderr` by default and blocks Vitest's event-loop timeout, so the spawn explicitly pipes both streams and carries its own timeout. Second, Deno 2.9.9 exits 1 with `"error: Module not found ..."` on stderr when the driver imports a module absent on an approved base, whereas G9's behavior replay (`src/gates/replay.ts`) classifies a failed test as `feature-red` only on Vitest `AssertionError` failures or compiler-confirmed Vitest `TS2305`/`TS2307` missing-symbol/missing-module failures (none of which matches an unhandled `execFileSync` Deno subprocess error) and rejects leaked child stderr. This explains these compensations in `test/gate.process.test.ts` and gives no license for blocking spawns or stderr-prefix classification elsewhere. Each entry below names the tool, its version, the behavior, what the code does and what would let the workaround go.

## Node.js execFileSync stderr forwarding and Vitest timeout blocking

- **Tool and version:** Node.js `child_process.execFileSync` (measured on Node.js 26.15.0; CI pins exact Node `26.15.0` in `.github/workflows/ci.yml` `actions/setup-node`, enforced by `.superman/ci/ci-workflow.test.ts`, while `.superman/ci/bootstrap.json` (`"26"`) and `package.json` (`engines.node: ">=26"`) declare only the major version for local hosts) running inside Vitest 5.1.2 (`package.json`) and replayed by G9 (`src/gates/replay.ts`).
- **Behavior:** When `stdio` is omitted, `execFileSync` writes child diagnostic lines directly to the parent's `process.stderr` (while also buffering them onto `err.stderr`), forwarding subprocess stderr directly into Vitest's stderr, which G9's replay rejects as unexpected runner stderr. In addition, `execFileSync` blocks the worker event loop synchronously until the child exits or its own `timeout` fires, preventing Vitest's timer-based per-test timeout from interrupting a hung Deno driver.
- **What the code does:** invokes `execFileSync(deno(), [...], { cwd: directory, encoding: "utf8", timeout: 120_000, stdio: ["ignore", "pipe", "pipe"] })` so child stderr stays captured on the thrown error object rather than leaking to parent stderr and the synchronous execution is bounded independently of Vitest's timeout.
- **What would let it go:** replacing `execFileSync` in `test/gate.process.test.ts` with an asynchronous process runner that yields to the event loop and captures `stdout`/`stderr` by default.

## Deno 2.9.9 missing-module exit vs G9 replay AssertionError classification

- **Tool and version:** Deno 2.9.9 (pinned in `.superman/ci/tool-assets.json`, `deno.version`, source commit `2dd4b99cebf52880ce1a8549fb4bdb2b5850335f`), executed inside Vitest 5.1.2 (`package.json`) and replayed by G9 (`src/gates/replay.ts`).
- **Behavior:** Measured on 2026-12-19 on darwin-arm64 with pinned `deno 2.9.9`: running `deno run --no-prompt --no-config --no-lock --no-npm --no-remote` on a missing entrypoint or broken local import exits 1 and prints `error: Module not found "<url>".` on stderr. When G9 replays a test against an approved base that lacks `src/gates/preCommit.ts`, an unhandled `execFileSync` error is classified as a non-assertion failure rather than `feature-red`, and echoing raw child stderr inside the failure message would leak tool output into the replay report.
- **What the code does:** catches `execFileSync` errors, runs the boolean Vitest assertion `expect(String(failure.stderr ?? "").includes("Module not found")).toBe(false)` so a missing-module exit surfaces as a completed `AssertionError` without embedding raw child stderr in the report, and rethrows any other error verbatim.
- **What would let it go:** a G9 runner that natively classifies Deno subprocess missing-module exits on approved bases without requiring a test-side `AssertionError` wrapper.
