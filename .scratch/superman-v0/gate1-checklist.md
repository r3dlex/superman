# Gate 1 checklist

This file is the only place Gate 1 status lives. [Spec §17](spec.md#17-protected-path-follow-ups-and-bootstrap-readiness) holds the frozen list these rows track. [The preparation record](gate1-preparation.md#gate-1-freeze--2026-11-28) holds André's decisions of 2026-11-28 verbatim and the history.

**Rules.**

- A status changes only with its evidence in the same edit: a commit SHA, a run id, a receipt digest, a forge setting's id, or André's dated decision in the preparation record.
- A row is added, removed or reworded only by André's decision, recorded in the preparation record.

**Checked at:** `41a62ce`, 2026-11-29.

## Before ticket 01

| # | Row | Owner | Status | Evidence |
| --- | --- | --- | --- | --- |
| 1 | The three required legs are green at the head | `spec/superman-v0--headfix` | done at `4c220d0` | CI run 46131282938 at `4c220d0`: `bootstrap (macos-15)`, `bootstrap (ubuntu-24.04)` and `bootstrap (ubuntu-24.04-arm)` all success; the Deno candidate workflow (run 46131282942) success. Earlier: red at `4389cc0` (run 45955784197), fixed by `c54ac99`…`d8af635`; at `2f68ecf` (run 46127013918) macOS and x64 passed and arm64 failed one order-dependent test, `quality-gates.test.ts:2553`, which row 2b's outcome sorting removes. Recheck at every landing |
| 2 | Product-code measurement: G6's declared scope is product `src/` only, `superman.ratchet.json` is gone, and G2 runs the pinned Deno's `deno check` over `src/` | `spec/superman-v0--g6product`; the `deno check` lane | done | G6 part done: `76422be` narrows `bootstrap.json`'s G6 scope to `src/`, `372ac79` deletes `superman.ratchet.json`, and `1b762fd` makes the nightly hand G11 to linux-x64. Head `52759d7` passed the run in row 1 (receipt `f77e82c6…`). André added `deno check` on 2026-11-28 ([freeze record](gate1-preparation.md#gate-1-freeze--2026-11-28), decision 11). `deno check` part done on `spec/superman-v0--denocheck`: `3f56db2` makes every whole-repository G2 run the pinned Deno's `deno check --no-config --no-lock --no-npm --no-remote` over tracked non-test `src/**/*.ts` after tsrs, n/a when there is no product source; the staged pre-commit G2 keeps its form. At `3f56db2` the Deno collector passed 125 of 125 tests, and the local run passed 649 of 649 tests with coverage verdict `pass`: node lines 96.36%, statements 95.53%, functions 96.77%, branches 91.28% (receipt sha256 `2f276eae…`, darwin-arm64) |
| 2b | G9 counts a compiler-confirmed missing `src/` module as red; G5 counts files below the clone floors as zero-duplication sources; G6 sorts its outcomes | `spec/superman-v0--t01ready` | done | `6f7fc3d` (G9 missing module), `18903ee` (G5 floors), `cd50fe1` (G6 order) and `c0ac10a` (G9 TS2307 from a loaded file), with `48d7707` dropping the dead ratchet copy. The local run at `48d7707` passed 668 of 668 tests with coverage verdict `pass` (node lines 96.49%, statements 95.64%, functions 97.07%, branches 91.51%; receipt sha256 `7973b2e8…`, darwin-arm64). A throwaway ticket 01 then passed every applicable gate against this head: `prototype/ticket-01-dry-run` (`1f4422a`), raw gates exit 0, product coverage 100% |
| 3 | The Deno 2.9.8 pin is accepted | André | done | André, 2026-11-28: "Accept 2.9.8" ([freeze record](gate1-preparation.md#gate-1-freeze--2026-11-28), decision 8). `tool-assets.json` pins each platform's archive and binary sha256 (darwin binary `d1e99265…`) |
| 4 | An x64 runner is online for `bootstrap (ubuntu-24.04)` | André | done | All four `r3dlex-linux-x64-*` runners were offline in the morning; the org's runner list showed all four online later that day, and `bootstrap (ubuntu-24.04)` of run 46127013918 started on one at 09:18:57 UTC |
| 5 | The registered Archgate linux-arm64 asset is accepted | André | done | André, 2026-11-28: "Accept it" ([freeze record](gate1-preparation.md#gate-1-freeze--2026-11-28), decision 9). Release `archgate-v0.61.0-linux-arm64`: archive sha256 `a8b860ae…`, pinned in `tool-assets.json`; binary sha256 `181ef65d…`, in the release notes only. The Deno cutover pins the binary's digest (spec §17) |
| 6 | `main` is protected | André | done | Ruleset `main-protection`, id 26119791: the three required bootstrap checks, one approval, stale approvals dismissed, last-push approval, linear history, no bypass |
| 7 | André approves PR #1's exact head and merges it | André | done | PR #1 merged on 2026-11-28 at 15:12 UTC as squash `209963d` on `main` (tree identical to the approved head `c3ec920`, which the App pushed: decision 18); recorded by decision 24 |

Ticket 01 then starts under today's Node gates.

## After merge

| # | Row | When | Status |
| --- | --- | --- | --- |
| A1 | The Deno cutover: its own spec PR; the Deno evaluator becomes the only one, and Node stays only until this PR merges. It also ports the Node collector's child-script seed into the twin's reachability walk: a `*.test.ts` named as the argument of an `execFileSync`/`spawnSync` call is runtime there, and the twin follows imports only. It records the twin's own first quality baseline in `.superman/deno-bootstrap/quality-baseline.json` and re-records the ratchet's identity from the twin's measurement, which ends the twin's pre-cutover G5/G6 `n/a` (decision 41) | Alongside tickets, after Gate 1 merges | open |
| A2 | `spec/superman-v0--baselines` records the first product baseline in `superman.ratchet.json` (decisions 12 and 39) | After ticket 01, before ticket 02 | done when this PR merges: `509a5a0` records jscpdPct 0 and mutationScore 100, ticket 01's measurement on every platform (PR #3, CI run 46252568619), with this head's own qualityInputsHash `4f063bd1…`; G5 and G6 report "verified first-baseline initialization". The three required legs are green at `f514f55` (CI run 46275913248) and at `7aa45d2` (CI run 46304655090). `f54391c` models `test/**` support files in both coverage collectors ([post-merge decisions](gate1-preparation.md#post-merge-decisions--2026-11-29)) |
| A3 | `spec/superman-v0--flows`: the brought-ticket policy and the Matt-skills setup, authorized by decisions 20–26 | Right after Gate 1 merges, before ticket 01 (decision 10) | done: PR #2 merged on 2026-11-29 at 07:24 UTC as squash `ddc91c3`, tree identical to the approved head `2d1eb6d`, which the App pushed |

**Open for André:** whether tickets 05 and 06, which build on the Deno evaluator's fixtures, wait for the Deno cutover (A1). How A1 passes G5 and G6: the recorded qualityInputsHash covers the policy inputs and the Node checker (`quality.ts`, `replay.ts`), so a PR that changes any of them is refused (`quality.ts:1655`) unless it carries a spec-kind refresh path in its own evaluator, which CI runs. The next changes that hit that path are ticket 04's pins and ticket 06, and any edit to `pnpm-lock.yaml`, `tsconfig.json` or `stryker.config.json`. ADR 0016:30 still calls the Archgate linux-arm64 acceptance a blocker; the documentation PR corrects it.
