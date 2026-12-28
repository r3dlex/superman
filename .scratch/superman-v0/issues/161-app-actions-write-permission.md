# 161: Declare the App installation's actions write permission in the identity fence

**What to build:** Change `EXPECTED_APP_PERMISSIONS` in `src/identity.ts` from `actions: "read"` to `actions: "write"` and update the ten test fixtures that mirror it (test/identity.test.ts, test/doctor.test.ts, test/doctor.affectedSafety.test.ts, test/pr.open.test.ts, test/doctor.elixir.test.ts, test/doctor.mutationEngines.test.ts, test/gateCache.remoteDoctor.test.ts, test/codegraph.doctor.test.ts, test/doctor.cargoMutants.test.ts, test/support/forgeFixture.ts) in lockstep. App-mode assertions in test/identity.test.ts that mint or refuse a token are written in catch-and-assert form (capture the outcome, assert on the value) so the G9 behavior replay classifies every base failure as an AssertionError instead of a runtime rejection; the asserted token values and error substrings are unchanged. No other source, test, config, or workflow change.

**Blocked by:** None

**Status:** ready-for-agent

**Kind:** behavior

**Why this ticket exists:** The r3dlex-superman-bot App installation (176536987) holds `actions: write`; the exact-set permission fence in `src/identity.ts` declared `actions: read`, so once #288 fixed the repository coverage, `superman claim` and `superman doctor` refused with "installation permissions differ from the expected set (actions is write, expected read)", blocking all ticket claiming. All six other permissions match exactly; `actions` is the only diff (verified via JWT-authenticated `GET /app/installations/176536987`). André chose declaring `actions: write` in the expected set over reducing the installation's Actions permission to read (operator decision 2026-12-28). The fence still refuses any permission beyond the declared set, in both directions.

**Scope boundary:** `src/identity.ts`, the ten mirrored test fixtures (including the catch-and-assert conversions in test/identity.test.ts), `wiki/log.md` (G12-required PR entry), and this ticket file only. The operator-decision paragraph for `.scratch/superman-v0/spec.md` (section 9.3, after "Installation coverage declaration") is a spec-kind follow-up PR; a `ticket/*` PR may not edit other `.scratch/` files under G4.

- [ ] Red-first: the updated fixtures fail against the unmodified `src/identity.ts` and pass against the changed one; the G9 base replay (base source with the candidate test inputs overlaid) fails 158 tests, every failure message starting with `AssertionError:` (zero runtime rejections); `superman doctor` on main exits 2 with the permissions-differ error and on the head reports no permissions or coverage error.
- [ ] `EXPECTED_APP_PERMISSIONS` declares `actions: "write"`; all ten fixtures mirror it.
- [ ] The nine affected vitest suites pass (360 tests).
- [ ] `superman gate pre-commit` passes on each commit; CI green on all required jobs.
- [ ] Zero prose comments; no protected-path edits outside the listed scope.

Next action: implement on `ticket/superman-v0-161` and open the PR as the App identity; record the spec.md operator-decision paragraph in a spec-kind follow-up.
