---
id: WRK-002
title: The release archive codec compensates for zlib's platform byte and for Stryker's loop mutants
domain: workaround
rules: false
files: ["src/release/tar.ts"]
---

Source: docs/adr/0021-no-prose-comments.md

## Decision

`src/release/tar.ts` encodes and decodes the release archives and compensates for two tools: after compressing an archive with `gzipSync` from `node:zlib` it overwrites the gzip header's OS byte (RFC 1952, section 2.3), so that the same entries give the same bytes on every build host; and it decodes the entry headers in two nested `for…of` loops over one fixed-length array, not in a `while` loop, so that every Stryker mutant of the decoder ends. Each entry below names the tool, its version, the behavior, what the code does and what would let the workaround go.

## zlib writes its build platform into the gzip header

- **Tool and version:** the zlib inside the runtime: Deno 2.9.9, which builds the release, and Node 26, which runs the tests (`superman.lock.json`).
- **Behavior:** the header's OS byte (byte 9) names the platform zlib was built for. Measured on 2026-12-14 on darwin-arm64: Deno 2.9.9 and Node 26.5.0 (zlib `1.3.2.1-motley`) both wrote 19. zlib's `zutil.h` writes 3 (Unix) on every platform it does not name, Linux among them.
- **What the code does:** after compression it sets byte 9 to 3. The archive's SHA-256, which `SHA256SUMS` and the release provenance record bind, then does not depend on the platform of the host that built it. It also sets the modification time (bytes 4 to 7) to 0, which both runtimes already wrote in the same measurement, so that half compensates for no measured behavior and only guards the same digest. `test/release.assemble.test.ts` asserts both bytes.
- **What would let it go:** a gzip encoder in the runtime that takes the OS byte as an option or writes one fixed value on every platform.

## Stryker's mutants of a `while` or counter loop can run forever

- **Tool and version:** Stryker, `@stryker-mutator/core` and `@stryker-mutator/vitest-runner` 10.1.1 (`package.json`), with the mutators of `@stryker-mutator/instrumenter` 10.1.1.
- **Behavior:** an emptied loop body (BlockStatement), a reversed advance (UpdateOperator, AssignmentOperator), a changed condition (LogicalOperator, EqualityOperator) or a dropped `slice` call (MethodExpression) can leave the condition of a `while` loop or a counter loop true forever, and Stryker then reports the mutant as Timeout. G6 counts no Timeout as Killed (`.scratch/superman-v0/spec.md` §5.4), so on a changed line or in a new file such a mutant blocks G6 until a temporal disposition in `.superman/ci/mutation-dispositions.json` resolves it. On 2026-12-14, 17 of that file's 19 temporal dispositions resolve such a loop mutant, in `src/gates/effectiveConfig.ts`, `src/diff.ts`, `src/forge.ts`, `src/commands/init.ts`, `src/git.ts` and `src/glob.ts`.
- **What the code does:** the decoder reads one entry header per pass of two nested `for…of` loops over one 512-slot array. No mutant of those loops makes more than 512 × 512 passes, and the file carries no disposition.
- **What would let it go:** a Stryker release whose loop mutants always end, or a G6 that counts a confirmed nontermination as Killed, which would reverse the v0 spec's rule in §5.4.
