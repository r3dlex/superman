---
id: WRK-020
title: The native binary inspection process test runs unpinned host tools against the host Node binary
domain: workaround
rules: false
files: ["test/release.platform-inspect.process.test.ts"]
---

Source: docs/adr/0021-no-prose-comments.md

## Decision

`test/release.platform-inspect.process.test.ts` runs `inspectPlatformBinary` (`src/release/platform-inspect.ts`) through `nodeHost()` against the running host Node binary (`process.execPath`) using the host's own binary-inspection tools (`otool`, `codesign`, `xattr` on macOS; `readelf` or `llvm-readelf` on Linux), none of which superman pins (C38, C49). It exists so a format drift in real host platform tools fails in the test suite rather than at release time, while accommodating three host-environment realities that mocked tests in `test/release.conformance.test.ts` do not face. The entry below names the tools, their measured versions, the behavior, what the code does and what would let the workaround go.

## Host platform tool availability, host Node minos, and statically linked Linux Node builds

- **Tool and version:** macOS `/usr/bin/otool` (`Apple Inc. version cctools-1040`, LLVM 21.0.0), `/usr/bin/codesign`, and `/usr/bin/xattr` (measured on macOS 27.2.1 build 26B131 darwin-arm64 on 2026-12-19 against `/opt/homebrew/bin/node` 26.15.0); Linux GNU binutils `readelf` or LLVM `llvm-readelf`; and the host Node binary `process.execPath` (`engines.node: ">=26"` in `package.json`). superman does not pin host OS binary-inspection tools.
- **Behavior:** Three host properties shape what the process test can assert: (1) `process.execPath` belongs to the host toolchain rather than the pinned release binary — for example, Homebrew Node 26.15.0 on darwin-arm64 measured `minos 13.5` on 2026-12-19 while the release manifest expects `12.0` — so `minimumOsVerified` against release policy does not hold for the host Node binary; (2) minimal Linux hosts with neither GNU binutils (`readelf`) nor LLVM (`llvm-readelf`) fail to execute either tool, causing `inspectPlatformBinary` to record `"readelf/llvm-readelf unavailable or failed"` in `unknowns` (which release conformance fails closed on) with `elfClass` and `interpreter` undefined; and (3) statically linked Linux Node builds carry no `PT_INTERP` header, so `readelf` emits no program interpreter (`details.interpreter === null`) while still printing `Class: ELF64` and `Machine:`.
- **What the code does:** `"inspectPlatformBinary parses a real native executable with the host platform tools"` calls `inspectPlatformBinary` on `process.execPath` for `currentHostPlatform()` and asserts `nativeHostVerified === true` without claiming release `minimumOsVerified`. On `darwin-arm64`, it asserts `details.cpuType === "ARM64"` and `typeof details.minos === "string"`. On `linux-x64` and `linux-arm64`, if `unknowns` reports `"readelf/llvm-readelf unavailable or failed"`, it asserts `details.elfClass` and `details.interpreter` stay `undefined`; otherwise it asserts `details.elfClass === "ELF64"`, `details.elfMachine` matches `X86-64` or `AArch64`, and `details.interpreter` is either `null` (static Node build) or a string (dynamic Node build).
- **What would let it go:** replacing external `otool`/`codesign`/`xattr`/`readelf`/`llvm-readelf` parsing with direct Mach-O and ELF header reading in TypeScript, or running this process test exclusively on a pinned image that always provides `readelf` and a known dynamically linked binary.
