---
id: WRK-002
title: The release archive encoder fixes the gzip header's platform byte
domain: workaround
rules: false
files: ["src/release/tar.ts"]
---

Source: docs/adr/0021-no-prose-comments.md

## Decision

`encodeTarGz` in `src/release/tar.ts` compresses every release archive with `gzipSync` from `node:zlib` and then overwrites the gzip header's OS byte (RFC 1952, section 2.3), so that the same entries give the same bytes on every build host. The entry below names the tool, its version, the behavior, what the code does and what would let the workaround go.

## zlib writes its build platform into the gzip header

- **Tool and version:** the zlib inside the runtime: Deno 2.9.9, which builds the release, and Node 26, which runs the tests (`superman.lock.json`).
- **Behavior:** the header's OS byte (byte 9) names the platform zlib was built for. Measured on 2026-12-14 on darwin-arm64: Deno 2.9.9 and Node 26.5.0 (zlib `1.3.2.1-motley`) both wrote 19. zlib's `zutil.h` writes 3 (Unix) on every platform it does not name, Linux among them.
- **What the code does:** after compression it sets byte 9 to 3. The archive's SHA-256, which `SHA256SUMS` and the release provenance record bind, then does not depend on the platform of the host that built it. It also sets the modification time (bytes 4 to 7) to 0, which both runtimes already wrote in the same measurement, so that half compensates for no measured behavior and only guards the same digest. `test/release.assemble.test.ts` ("encodeTarGz and decodeTarGz are deterministic, POSIX-tar compatible, ...") asserts both fields.
- **What would let it go:** a gzip encoder in the runtime that takes the OS byte as an option or writes one fixed value on every platform.
