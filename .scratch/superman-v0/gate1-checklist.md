# Gate 1 checklist

This file is the only place Gate 1 status lives. [Spec §17](spec.md#17-protected-path-follow-ups-and-bootstrap-readiness) holds the frozen list these rows track. [The preparation record](gate1-preparation.md#gate-1-freeze--2026-11-28) holds André's decisions of 2026-11-28 verbatim and the history.

**Rules.**

- A status changes only with its evidence in the same edit: a commit SHA, a run id, a receipt digest, a forge setting's id, or André's dated decision in the preparation record.
- A row is added, removed or reworded only by André's decision, recorded in the preparation record.

**Checked at:** `3f84949`, 2026-11-28.

## Before ticket 01

| # | Row | Owner | Status | Evidence |
| --- | --- | --- | --- | --- |
| 1 | The three required legs are green at the head | `spec/superman-v0--headfix` | fixed locally; CI pending | Red at `4389cc0` (run 45955784197): `bootstrap (macos-15)` failed "Coverage below 90%: branches 88.76% (node)"; `bootstrap (ubuntu-24.04-arm)` failed 1 of 634 tests, at `quality-gates.test.ts:2175`. The head-fix commits `c54ac99`…`d8af635` fix both. At `52759d7`, which contains them, the local run passed 641 of 641 tests with coverage verdict `pass`: node lines 96.35%, statements 95.52%, functions 96.76%, branches 91.26% (receipt sha256 `f77e82c6…`, darwin-arm64). The Deno collector passed 125 of 125 tests. CI run 46125489889 at `3f84949`: `bootstrap (ubuntu-24.04-arm)` success; `bootstrap (macos-15)` cancelled by the 15-minute limit after runner `r3dlex-mbp-arm64-1` spent 14½ minutes in "Set up job", before any test ran; `bootstrap (ubuntu-24.04)` cannot run until row 4 |
| 2 | Product-code measurement: G6's declared scope is product `src/` only, `superman.ratchet.json` is gone, and G2 runs the pinned Deno's `deno check` over `src/` | `spec/superman-v0--g6product`; the `deno check` lane | done | G6 part done: `76422be` narrows `bootstrap.json`'s G6 scope to `src/`, `372ac79` deletes `superman.ratchet.json`, and `1b762fd` makes the nightly hand G11 to linux-x64. Head `52759d7` passed the run in row 1 (receipt `f77e82c6…`). André added `deno check` on 2026-11-28 ([freeze record](gate1-preparation.md#gate-1-freeze--2026-11-28), decision 11). `deno check` part done on `spec/superman-v0--denocheck`: `3f56db2` makes every whole-repository G2 run the pinned Deno's `deno check --no-config --no-lock --no-npm --no-remote` over tracked non-test `src/**/*.ts` after tsrs, n/a when there is no product source; the staged pre-commit G2 keeps its form. At `3f56db2` the Deno collector passed 125 of 125 tests, and the local run passed 649 of 649 tests with coverage verdict `pass`: node lines 96.36%, statements 95.53%, functions 96.77%, branches 91.28% (receipt sha256 `2f276eae…`, darwin-arm64) |
| 3 | The Deno 2.9.8 pin is accepted | André | done | André, 2026-11-28: "Accept 2.9.8" ([freeze record](gate1-preparation.md#gate-1-freeze--2026-11-28), decision 8). `tool-assets.json` pins each platform's archive and binary sha256 (darwin binary `d1e99265…`) |
| 4 | An x64 runner is online for `bootstrap (ubuntu-24.04)` | André | done | All four `r3dlex-linux-x64-*` runners were offline in the morning; the org's runner list showed all four online later that day, and `bootstrap (ubuntu-24.04)` of run 46127013918 started on one at 09:18:57 UTC |
| 5 | The registered Archgate linux-arm64 asset is accepted | André | done | André, 2026-11-28: "Accept it" ([freeze record](gate1-preparation.md#gate-1-freeze--2026-11-28), decision 9). Release `archgate-v0.61.0-linux-arm64`: archive sha256 `a8b860ae…`, pinned in `tool-assets.json`; binary sha256 `181ef65d…`, in the release notes only. The Deno cutover pins the binary's digest (spec §17) |
| 6 | `main` is protected | André | done | Ruleset `main-protection`, id 26119791: the three required bootstrap checks, one approval, stale approvals dismissed, last-push approval, linear history, no bypass |
| 7 | André approves PR #1's exact head and merges it | André | open | Waits for rows 1–6 |

Ticket 01 then starts under today's Node gates.

## After merge

| # | Row | When | Status |
| --- | --- | --- | --- |
| A1 | The Deno cutover: its own spec PR; the Deno evaluator becomes the only one, and Node stays only until this PR merges | Alongside tickets, after Gate 1 merges | open |
| A2 | `spec/superman-v0-baselines` records the first product baseline in `superman.ratchet.json` (decision 12) | After ticket 01, before ticket 02 | open |
| A3 | `spec/superman-v0-flows` | Right after Gate 1 merges, before ticket 01 (decision 10) | open |

**Open for André:** whether tickets 05 and 06, which build on the Deno evaluator's fixtures, wait for the Deno cutover (A1). ADR 0016:30 still calls the Archgate linux-arm64 acceptance a blocker; the documentation PR corrects it.
