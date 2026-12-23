---
id: WRK-027
title: The runtime suite models Deno 2.9.9 compiled virtual mainModule and deno eval mainModule behavior
domain: workaround
rules: false
files: ["test/runtime.test.ts"]
---

Source: docs/adr/0021-no-prose-comments.md

## Decision

`test/runtime.test.ts` verifies `probeRuntime` and `verifyRuntime` (`src/runtime.ts`) against fake `ExecHost` fixtures that reproduce two Deno 2.9.9 `Deno.mainModule` behaviors: compiled standalone binaries keep a virtual source `file:///.../*.ts` `Deno.mainModule` while setting `Deno.build.standalone === true`, and `deno eval` always reports `file:///.../$deno$eval.mts` as `Deno.mainModule`. This explains why the compiled-form fixture sets `standalone: true` on a source-like `mainModule` and why `routes()` keeps a realistic `deno eval` stub even though candidate code never invokes `deno eval`. Each entry below names the tool, its version, the behavior, what the code does and what would let the workaround go.

## Deno 2.9.9 compiled binaries retain a virtual source Deno.mainModule

- **Tool and version:** Deno 2.9.9 (pinned in `.superman/ci/tool-assets.json`, `deno.version`, source commit `2dd4b99cebf52880ce1a8549fb4bdb2b5850335f`), specifically executables built by `deno compile`.
- **Behavior:** In Deno 2.x compiled standalone binaries, `Deno.mainModule` retains a virtual source URL (such as `file:///.../src/main.ts`) rather than matching `Deno.execPath`, while `Deno.build.standalone` is `true`. Checking only `mainModule === execPath` would therefore misclassify a real compiled binary as `"source"`.
- **What the code does:** `"a compiled runtime form is refused at doctor scope"` passes `identityFor(root, { standalone: true })` (which keeps `mainModule: "file:///repo/src/main.ts"` alongside `standalone: true`) alongside `mainModule === execPath` fixtures so `formOf` in `src/runtime.ts` is pinned on both real compiled Deno 2.9.9 identities and direct executable-path identities.
- **What would let it go:** a Deno release where compiled standalone binaries no longer expose a virtual source `Deno.mainModule` and instead identify compiled form through a single canonical API.

## Deno 2.9.9 deno eval reports $deno$eval.mts as Deno.mainModule under G9 replay

- **Tool and version:** Deno 2.9.9 (pinned in `.superman/ci/tool-assets.json`, `deno.version`) running inside Vitest 5.1.2 (`package.json`) and replayed by G9 (`src/gates/replay.ts`).
- **Behavior:** Measured on 2026-12-19 on darwin-arm64 with pinned `deno 2.9.9`: `deno eval 'console.log(Deno.mainModule)'` prints `file:///.../$deno$eval.mts` (a synthetic eval module URL), never the caller's `mainModule`. When G9 replays `test/runtime.test.ts` against an older base or regression that invokes `deno eval` instead of reading `hostRuntimeIdentity`, an unstubbed `deno eval` route would throw an uncaught probe error instead of letting the test reach its Vitest `AssertionError`.
- **What the code does:** `routes()` includes `{ program: "deno", startsWith: "eval", stdout: '{"main":"file:///tmp/$deno$eval.mts","exec":"/opt/deno"}\n' }` while `"the probe accepts actual Deno and real Node and records the evidence"` asserts `fake.calls.some((call) => call.program.endsWith("deno") && call.args[0] === "eval")` is `false`. That keeps any `deno eval` regression failing cleanly via `AssertionError` rather than an unrouted spawn crash.
- **What would let it go:** removing the `deno eval` stub once G9 no longer replays against implementations that spawn `deno eval` and unrouted host errors are no longer confused with tool failures.
