# Wiki Update Log

Record newest-first `YYYY-MM-DD` headings with one PR-number-keyed entry per PR before review.

## 2026-12-28

- PR #291: wire the nightly G12 execution step (ticket 160) - adds the Nightly G12 scoped step mirroring G13 between the G11 and G13 steps, adds G12 to NIGHTLY_BOOTSTRAP_GATES and the :1473 allowlist regex, and removes the 2026-12-27 deferral amendment from spec.md

## 2026-12-27

- PR #290: defer the nightly G12 claim and bring ticket 160 - appends a dated deferral amendment to spec.md superseding the nightly G12 execution clauses and brings the wiring follow-up ticket
- PR #289: clarify runtime repair tickets before implementation


## 2026-12-26

- PR #276: activate the G12 wiki gate (protected activation) - arms gates.wiki.enabled, retires the nine unarmed G12 declarations, and lands the governed vault/wiki scaffold
- PR #287: ticket 159 - let the version process test spawn the pinned Deno under Stryker inPlace (conditional scoped `--allow-env=__STRYKER_ACTIVE_MUTANT__` so the Step C whole-src G6 dry run passes)
- PR #288: declare the App installation's full repository coverage in identity.agent.app.repos (operator decision 2026-12-27) - identity config declaration and spec decision record only; no wiki content promoted
- PR #292: declare the App installation's actions write permission in EXPECTED_APP_PERMISSIONS (operator decision 2026-12-28) - identity fence declaration, ten mirrored test fixtures with catch-and-assert conversions in test/identity.test.ts for G9-classified base failures, and brought ticket 161 only; no wiki content promoted
