# 63: Update src templates and test oracles to the latest tool pins

**What to build:** Move the product-side pins in `src/templates/runtime.ts` (`DENO_VERSION` 2.9.9), `src/templates/lock.ts` (archgate 0.63.0, tsrs 7.1.0-rc.4, biome 2.6.11, trivy 0.77.0, lefthook 2.3.2, pnpm 12.29.0), `src/templates/lefthook.ts` (2.3.2), `src/codegraph.ts` (1.6.7 at `1dd70eb2f9987e2110f8962557f467f6107a94ae`), the `src/gates/stageQuality.ts` jscpd fallback (5.4.3), and every `test/**` oracle that pins a reviewed version or digest — including recapturing the compile-report fixture as `deno-2.9.9-embedded-files.txt` — so the full suite is green against the pins the spec PR (#91) already moved.

**Why this ticket is sequenced after the spec PR:** G4 forbids `spec/*` branches from modifying `src/**` or `test/**` and forbids `ticket/*` branches from touching protected paths, while the pin cross-checks (`templates.test` template-versus-lock, `gate.denoParity`, `release.compile` manifest-versus-probe) span both kinds. The spec PR therefore lands the protected pins, `.superman/**` suites and the ratchet refresh first; this `Kind: refactor` brought ticket then moves the product templates and their oracles with no behavior change, keeping the suite green at its commit. Spec: `.scratch/tool-pins-2026-12/spec.md` decisions 1-3.

**Blocked by:** spec/tool-pins-2026-12 (PR #91)

**Status:** open

**Kind:** refactor

- [ ] `src/templates/**`, `src/codegraph.ts` and the `src/gates/stageQuality.ts` jscpd fallback carry the new pins; generated lock/runtime/lefthook output matches the repo's updated `superman.lock.json`, `.superman/runtime.json` and `lefthook.yml`.
- [ ] `test/**` oracles assert the new versions (deno 2.9.9, archgate 0.63.0, biome 2.6.11, pnpm 12.29.0, tsrs/typescript pair, codegraph 1.6.7); the recaptured 2.9.9 compile fixture parses with zero false positives.
- [ ] No changes to protected paths, `.superman/**`, `.github/**`, `package.json`, `pnpm-lock.yaml`, or any `.scratch/` file other than this ticket.
- [ ] The commit passes `superman gate pre-commit`, and the head passes `superman gate pre-pr` (including G9 refactor replay keeping the test suite green at every commit).
