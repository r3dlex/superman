# knip pin rollback

**Status:** ADR-0022 recorded; the knip rollback was withdrawn once the release-age window closed.

## 1. Record the minimum release age rule

The reviewed pin update (#91) selected knip 6.56.0, published 2026-12-13T15:26Z. pnpm's `minimumReleaseAge` policy refuses it in every frozen install until 2026-12-14T15:26Z, so no branch based on main could install dependencies or pass its gates. André's instruction on 2026-12-14: record the durable rule in [ADR-0022](../../docs/adr/0022-tool-pin-upgrades-respect-minimum-release-age.md), and roll knip back only if needed.

The temporary rollback to knip 6.55.0 was prepared but never merged: ticket 63 (#93) merged knip 6.56.0 itself once the window closed at 15:26Z on 2026-12-14, so no pin rollback remains and every pin file matches main. This record keeps the ADR and its decision, cited as `.scratch/knip-pin-rollback/spec.md#1`; it changes no tool pin.
