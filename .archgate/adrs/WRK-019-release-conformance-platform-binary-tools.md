---
id: WRK-019
title: The release conformance suite pins macOS codesign, xattr, and otool and Linux readelf and llvm-readelf output shapes
domain: workaround
rules: false
files: ["test/release.conformance.test.ts"]
---

Source: docs/adr/0021-no-prose-comments.md

## Decision

`test/release.conformance.test.ts` drives `inspectPlatformBinary` (`src/release/platform-inspect.ts`) against fake responses and captured recordings of host binary-inspection tools that superman does not pin: macOS `/usr/bin/codesign`, `/usr/bin/xattr`, and `/usr/bin/otool`, and Linux `readelf` and `llvm-readelf` (C38, C49). Each tool reports status and metadata through platform-specific text conventions or overloaded exit codes. This explains the tool-specific assertions and fixture provenance in `test/release.conformance.test.ts` and gives no license for unverified text scraping elsewhere. Each entry below names the tool, the version it was measured with, the behavior, what the code does and what would let the workaround go.

## macOS codesign -dv reports ad-hoc, certificate-signed, Developer ID, and unsigned binaries differently

- **Tool and version:** macOS `/usr/bin/codesign`, measured on macOS 27.2.1 (build 26B131, darwin-arm64) on 2026-12-19. superman does not pin macOS system tools.
- **Behavior:** `codesign -dv <binary>` writes signing metadata to stderr in distinct formats: ad-hoc / linker-signed binaries emit `Signature=adhoc` with exit 0 (measured on `/opt/homebrew/Cellar/node/26.15.0/bin/node`); Apple certificate-signed system binaries emit `Signature size=4202` with exit 0 and neither a `Signature=` nor an `Authority=` line (measured on `/bin/ls` on 2026-12-19); Developer ID binaries emit one or more `Authority=<name>` lines alongside `Signature size=<n>` with exit 0; and unsigned binaries exit 1 with stderr containing `code object is not signed at all`. Apple Silicon (`darwin-arm64`) requires at least an ad-hoc signature to execute a Mach-O binary.
- **What the code does:** `test/release.conformance.test.ts` pins every variant: ad-hoc (`Signature=adhoc`), certificate-signed (`Signature size=4202` without `Signature=` or `Authority=`), and Developer ID (`Authority=Developer ID ...`) must all invoke `codesign --verify --strict` and never be misclassified as unsigned; non-zero `codesign -dv` with `Signature size=0` or `Signature size=1.5` falls back to `"unsigned"` while positive integer `Signature size=4202` parses `"signed"` (still failing closed); and an unsigned ARM64 binary fails closed.
- **What would let it go:** a macOS signing inspection interface that emits structured machine-readable status instead of free-text stderr lines, or replacing external `codesign` invocation.

## macOS xattr exits 1 for both missing quarantine attribute and permission errors

- **Tool and version:** macOS `/usr/bin/xattr`, measured on macOS 27.2.1 (build 26B131, darwin-arm64) on 2026-12-19. superman does not pin macOS system tools.
- **Behavior:** `xattr -p com.apple.quarantine <binary>` exits 0 and prints the attribute value when `com.apple.quarantine` is present, and exits 1 both when the attribute is absent (measured on `/bin/ls` and `/opt/homebrew/bin/node` on 2026-12-19: exit 1, stderr `xattr: <path>: No such xattr: com.apple.quarantine`) and when the read fails for another reason (such as `Permission denied` or empty stderr). Exit status 1 alone therefore does not prove the binary is free of quarantine.
- **What the code does:** `test/release.conformance.test.ts` asserts that `inspectPlatformBinary` sets `quarantineChecked: true` and `details.quarantined: false` only when `xattr` exits nonzero with stderr matching `/no such xattr/iu`, and leaves `quarantineChecked: false` with an `unknown` when `xattr` exits 1 with `Permission denied`, empty stderr, or `ENOENT`.
- **What would let it go:** a quarantine check whose exit code or API distinguishes `ENOATTR` from permission and I/O errors.

## macOS otool and Linux readelf / llvm-readelf text formats and fallback

- **Tool and version:** macOS `/usr/bin/otool` (`Apple Inc. version cctools-1040`, LLVM 21.0.0, measured on macOS 27.2.1 darwin-arm64 on 2026-12-19); Linux GNU binutils `readelf`; and LLVM `llvm-readelf` (measured with Homebrew LLVM 23.1.7 on 2026-12-14 against pinned Deno 2.9.9 `denort-x86_64-unknown-linux-gnu.zip` from `.superman/ci/tool-assets.json`, saved verbatim in `test/fixtures/llvm-readelf-23.1.7-denort-2.9.9-linux-x64.txt`). superman does not pin host OS binary-inspection tools.
- **Behavior:** `otool -hv` prints Mach-O header tokens (`MH_MAGIC_64`, `ARM64`, `EXECUTE`), `otool -l` scopes `minos` and `sdk` inside `cmd LC_BUILD_VERSION`, and `otool -L` prints the binary path on line 1 followed by indented `<path> (compatibility version ...)` lines. On Linux, minimal hosts may ship LLVM (`llvm-readelf`) without GNU binutils (`readelf`); both accept `-h -l -d -V` and emit the GNU-style `ELF Header:` fields (`Class:`, `Data:`, `Type:`, `Machine:`), `[Requesting program interpreter: ...]`, `NEEDED` (`ld-musl`/`libc.musl`), and `GLIBC_*` symbols that `src/release/platform-inspect.ts` parses.
- **What the code does:** `test/release.conformance.test.ts` pins parser boundaries against decoy non-`LC_BUILD_VERSION` commands, blank/indented `otool -L` lines, non-system dylib paths, non-anchored `readelf` decoys, and ELF32/big-endian/non-PIE/musl/GLIBC violations, and `"a Linux host without readelf inspects the binary with llvm-readelf"` verifies the `readelf` → `llvm-readelf` fallback against the captured `test/fixtures/llvm-readelf-23.1.7-denort-2.9.9-linux-x64.txt` fixture.
- **What would let it go:** replacing external `otool` and `readelf`/`llvm-readelf` text parsing with direct Mach-O and ELF header inspection in TypeScript.
