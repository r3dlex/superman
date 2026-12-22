---
id: WRK-009
title: The reviewed Lefthook template accepts Lefthook's effective dump with or without stage_fixed false
domain: workaround
rules: false
files: ["src/templates/lefthook.ts"]
---

Source: docs/adr/0021-no-prose-comments.md

## Decision

`src/templates/lefthook.ts` renders the reviewed Lefthook wrapper, whose one job sets `stage_fixed: false`. It also renders the effective configurations that the hook adapter accepts when comparing Lefthook's JSON dump with that wrapper. Lefthook leaves a false `stage_fixed` out of the dump, so two effective configurations are accepted: the wrapper's with `stage_fixed: false`, and the same without the key. This explains the two accepted configurations here and gives no license to accept extra configuration variants elsewhere. The entry below names the tool, its version, the behavior, what the code does and what would let the workaround go.

## Lefthook's JSON dump omits stage_fixed: false

- **Tool and version:** Lefthook 2.3.3 (`superman.lock.json`; the wrapper's `min_version`).
- **Behavior:** `lefthook dump --format json` writes a job's `stage_fixed` only when it is true. Measured on 2026-12-16 on darwin-arm64 and re-verified on 2026-12-20 with the pinned binary (`lefthook version` prints 2.3.3) in a fresh Git repository holding the reviewed wrapper: the dump's `superman` job holds only `run`. With `stage_fixed: true` in its place, the dump holds `"stage_fixed": true`.
- **What the code does:** for the version of the reviewed wrapper, the file exports both accepted effective configurations, one without `stage_fixed` and one with `stage_fixed: false`. Between the merges of ticket 110 and ticket 74, that version is 2.3.3 or 2.3.2. The hook adapter (`src/hooks/preCommit.ts`) accepts a dump whose canonical JSON equals either of them and refuses any other `stage_fixed` value (`true` or a non-boolean) or any other deviation. Three tests in `test/hook.precommit.test.ts` hold this: the one that accepts real Lefthook dump output without `stage_fixed`, "the adapter accepts an explicit stage_fixed: false effective dump" and "the effective Lefthook config rejects %s".
- **What would let it go:** either a Lefthook release whose dump keeps `stage_fixed: false`, or a wrapper that no longer sets `stage_fixed`. The wrapper keeps the key as the reviewed intent even though Lefthook 2.3.3 hides unstaged changes despite it; `WRK-001` records that hiding and the adapter's `--no-stage-fixed`.
