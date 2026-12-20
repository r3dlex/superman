# 74: Update src templates and test oracles to the rounds 2-3 tool pins

**What to build:** Move the product-side pins to the versions the protected spec PR (`spec/tool-pins-2026-12`) registered for rounds 2-3: `src/templates/lock.ts` (`lockTemplate()` tools `tsrs: "7.1.0"` and `lefthook: "2.3.3"`), `package.json` and the test oracles `typescript: "7.1.2"`, `src/templates/lefthook.ts` (`LEFTHOOK_VERSION = "2.3.3"`), and every `test/**` oracle that pins a reviewed version or generated template byte for those tools. Audit the full suite for remaining old reviewed-pin literals (`7.1.0-rc.4`, `7.1.0-rc.5`, `7.1.1-rc`, `2.3.2`, `6.56.0`, `26.14.0`): the primary oracles are `test/templates.test.ts` (`lockTemplate includes deno and aligns with the repository lock pins`), `test/init.complete.test.ts` (`init writes every reviewed surface byte-stably`, `min_version: 2.3.3`) and `test/hook.precommit.test.ts` (the Lefthook version fake/expectation literals, the wrong-version error expectation and the real-Lefthook dump acceptance test title and payload). The CI `actions/setup-node` `26.15.0` and `knip` `6.56.2` pins move in the protected half (`.github/workflows/ci.yml`, `package.json`, `pnpm-lock.yaml`, `.superman/ci/bootstrap.json`, `superman.lock.json`, `knip.json`); update any `test/**` oracle that still asserts them. No behavior change.

**Why:** G4 forbids `spec/*` branches from modifying `src/**` or `test/**` (and ticket branches from protected paths), while the template-versus-lock and generated-bytes cross-checks span both kinds. The spec PR therefore lands the protected pins, `.superman/**` suites and the ratchet refresh first; this `Kind: refactor` ticket then moves `src/templates/**` and its `test/**` oracles, keeping the suite green at its commit. Same sequencing precedent as PR #91 -> ticket 63 (PR #93). Spec: `.scratch/tool-pins-2026-12/spec.md` decisions 4-6 and Acceptance.

**Blocked by:** None

**Status:** ready-for-agent

**Kind:** refactor

- [ ] `src/templates/lock.ts` (`lockTemplate()`) renders `tsrs: "7.1.0"` and `lefthook: "2.3.3"` matching `superman.lock.json`; `src/templates/lefthook.ts` exports `LEFTHOOK_VERSION = "2.3.3"` so `lefthookTemplate()` renders `min_version: 2.3.3` matching `lefthook.yml`.
- [ ] `test/**` oracles assert the reviewed pins, including `test/templates.test.ts`, `test/init.complete.test.ts` and `test/hook.precommit.test.ts`; no stale reviewed-pin literal (`tsrs 7.1.0-rc.4`, `tsrs 7.1.0-rc.5`, `typescript 7.1.1-rc`, `lefthook 2.3.2`, `knip 6.56.0`, CI `node 26.14.0`) remains in `src/templates/**` or in a `test/**` oracle.
- [ ] Red-then-green evidence at the oracles (C35): the updated template/oracle tests fail against the previous pinned output and pass against the new one; the broken line is never committed.
- [ ] `superman doctor` shows no drift between `superman.lock.json`, `.superman/ci/bootstrap.json`, tool assets, `lefthook.yml` and `src/templates/**`; `pnpm exec vitest run` is green against the pins the spec PR landed.
- [ ] The commit passes `superman gate pre-commit` and the head passes `superman gate pre-pr` (including the refactor replay keeping the suite green at every commit).
- [ ] No changes to protected paths, `.superman/**`, `.github/**`, `package.json`, `pnpm-lock.yaml`, `superman.config.json`, or any `.scratch/` file other than this ticket's `Status:` line; the ticket PR flips `Status:` to `resolved` on merge.
