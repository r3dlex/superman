# Gate 1 checklist

This file is the only place Gate 1 status lives. [Spec §17](spec.md#17-protected-path-follow-ups-and-bootstrap-readiness) holds the frozen list these rows track. [The preparation record](gate1-preparation.md#gate-1-freeze--2026-11-28) holds André's decisions of 2026-11-28 verbatim and the history.

**Rules.**

- A status changes only with its evidence in the same edit: a commit SHA, a run id, a receipt digest, a forge setting's id, or André's dated decision in the preparation record.
- A row is added, removed or reworded only by André's decision, recorded in the preparation record.

**Checked at:** `4389cc0`, 2026-11-28.

## Before ticket 01

| # | Row | Owner | Status | Evidence |
| --- | --- | --- | --- | --- |
| 1 | The three required legs are green at the head | `spec/superman-v0--headfix` | red | Run 45955784197 at `4389cc0`: `bootstrap (macos-15)` fails "Coverage below 90%: branches 88.76% (node)"; `bootstrap (ubuntu-24.04-arm)` fails 1 of 634 tests, at `quality-gates.test.ts:2175`; `bootstrap (ubuntu-24.04)` stays queued (row 4). Last green run: `90dc0af`, 2026-11-14 |
| 2 | Product-code measurement: G6's declared scope is product `src/` only, and `superman.ratchet.json` is gone | `spec/superman-v0--g6product` | open | `bootstrap.json:67` still declares `.superman/ci/**/*.ts`. With the ratchet present, `quality.ts:1577` refuses a PR whose base scope is empty, which ticket 01's PR is |
| 3 | The Deno 2.9.8 pin is accepted | André | done | André, 2026-11-28: "Accept 2.9.8" ([freeze record](gate1-preparation.md#gate-1-freeze--2026-11-28), decision 8). `tool-assets.json` pins each platform's archive and binary sha256 (darwin binary `d1e99265…`) |
| 4 | An x64 runner is online for `bootstrap (ubuntu-24.04)` | André | open | All four `r3dlex-linux-x64-*` runners offline, 2026-11-28 |
| 5 | The registered Archgate linux-arm64 asset is accepted | André | done | André, 2026-11-28: "Accept it" ([freeze record](gate1-preparation.md#gate-1-freeze--2026-11-28), decision 9). Release `archgate-v0.61.0-linux-arm64`: archive sha256 `a8b860ae…`, pinned in `tool-assets.json`; binary sha256 `181ef65d…`, in the release notes only. The Deno cutover pins the binary's digest (spec §17) |
| 6 | `main` is protected | André | done | Ruleset `main-protection`, id 26119791: the three required bootstrap checks, one approval, stale approvals dismissed, last-push approval, linear history, no bypass |
| 7 | André approves PR #1's exact head and merges it | André | open | Waits for rows 1–6 |

Ticket 01 then starts under today's Node gates.

## After merge

| # | Row | When | Status |
| --- | --- | --- | --- |
| A1 | The Deno cutover: its own spec PR; the Deno evaluator becomes the only one, and Node stays only until this PR merges | Alongside tickets, after Gate 1 merges | open |
| A2 | `spec/superman-v0-baselines` records the first product baseline | After ticket 01, before ticket 02 | open |
| A3 | `spec/superman-v0-flows` | Open question for André (below) | open |

**Open question for André: flows.** His 2026-11-08 decision put `spec/superman-v0-flows` right after Gate 1 merges and before ticket 01 (spec §17's follow-ups; ticket 01's `Blocked by:`). His 2026-11-28 freeze list does not name it. Until he decides, ticket 01's `Blocked by:` keeps it.
