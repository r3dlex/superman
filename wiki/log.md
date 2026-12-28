# Wiki Update Log

Record newest-first `YYYY-MM-DD` headings with one PR-number-keyed entry per PR before review.

## 2026-12-27

- PR #290: defer the nightly G12 claim and bring ticket 160 - appends a dated deferral amendment to spec.md superseding the nightly G12 execution clauses and brings the wiring follow-up ticket

## 2026-12-26

- PR #276: activate the G12 wiki gate (protected activation) - arms gates.wiki.enabled, retires the nine unarmed G12 declarations, and lands the governed vault/wiki scaffold
- PR #287: ticket 159 - let the version process test spawn the pinned Deno under Stryker inPlace (conditional scoped `--allow-env=__STRYKER_ACTIVE_MUTANT__` so the Step C whole-src G6 dry run passes)
- PR #288: declare the App installation's full repository coverage in identity.agent.app.repos (operator decision 2026-12-27) - identity config declaration and spec decision record only; no wiki content promoted
- PR #262: pin gate tool versions for runner fleet parity (tool-pins-2026-12 rounds 1-3) - CI Node 26.15.1 in every setup-node step, Archgate 0.63.1 and reviewed library pins, pnpm 12.31.0 deferred to round 4, re-measured jscpdPct floor and v4 qualityInputsHash; no wiki content promoted
