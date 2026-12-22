# 74: Update src templates and test oracles to Lefthook 2.3.3

**What to build:** Move the product-side Lefthook pin to the version that `lefthook.yml` and `superman.lock.json` hold, and end the transition that ticket 110 opened: `LEFTHOOK_VERSION` in `src/templates/lefthook.ts`, the `lefthook` entry of `lockTemplate()` in `src/templates/lock.ts`, and the oracles in `test/templates.test.ts`, `test/init.complete.test.ts` and `test/hook.precommit.test.ts`. From this merge on, `superman hook pre-commit` refuses the 2.3.2 wrapper.

**Why:** G4 forbids `spec/*` branches from modifying `src/**` or `test/**`, and ticket branches from touching protected paths, so one PR cannot move both halves. Ticket 110 lets the hook accept the 2.3.2 and the 2.3.3 wrapper meanwhile, and that exception ends here. Spec: `.scratch/tool-pins-2026-12/spec.md` decision 4.

**Blocked by:** 110

**Status:** ready-for-agent

**Kind:** behavior

- [ ] `LEFTHOOK_VERSION` is `"2.3.3"` and it is the only reviewed version, so `lefthookTemplate()` equals `lefthook.yml`; `lockTemplate()` renders `lefthook: "2.3.3"`, matching `superman.lock.json`.
- [ ] `superman hook pre-commit` refuses the 2.3.2 wrapper even with the 2.3.2 binary and dump, and it refuses the 2.3.3 wrapper with the 2.3.2 binary or dump. The first of these tests is red on the base.
- [ ] No 2.3.2 Lefthook literal remains in `src/**`. In `test/**` it remains only in those refusal tests.
- [ ] The commit passes `superman hook pre-commit` with the Lefthook 2.3.3 binary, and the head passes `superman gate pre-pr`.
- [ ] No other file changes, except this ticket's `Status:` line. The tsrs, typescript and knip pins stay out: they move with their own spec-kind PR and ticket.
