# 176: G3 honors `gates.knip.enabled` in every stage that runs G3, as a declared n/a

**What to build:** Today `runG3Knip` is called unconditionally in the full stages (`41be322:src/gates/stageQuality.ts:1382` `runStageG3` calls it at `:1384`, dispatched at `:1454`) and fails closed without `knip.json` (`41be322:src/gates/directGates.ts:1109-1111` `validateKnipConfig`, called by `runG3Knip` at `:1152-1154`), while `gates.knip.enabled` is read only by the pre-commit stage (`41be322:src/gates/preCommit.ts:581`, `:643`). After this ticket, `"gates.knip.enabled": false` in `superman.config.json` produces a declared `n/a` for G3 in every full stage that runs G3 (pre-pr, ci, and nightly where the stage list includes G3) without requiring `knip.json`, pnpm or knip, declared per gate, stage and leg with a reason in `bootstrap.json` and reviewed at Gate 1 like every n/a (spec §5.3 *Knip enablement*, §5.4 G3 row). A repository with knip enabled stays fail-closed: a missing tool, a missing config or a nonzero run still fails. The existing pre-commit disabled-config `n/a` stays unchanged; this extends it to the full stages and contradicts nothing (decision D1).

**Why this ticket exists:** on a Deno-only repository the executed full-stage receipt fails G3 structurally — no pnpm, no knip, no `knip.json` — and the full stages never consult `gates.knip.enabled`, so the gate cannot produce its reviewed `n/a` ([deno-only-gate-decisions.md](../deno-only-gate-decisions.md), D1).

**Scope boundary:** the G3 driver in `src/gates/stageQuality.ts` and `src/gates/directGates.ts`, the config read where the full stages share it, and their tests. Unchanged: G3's pre-commit behavior, every other gate, and all protected paths.

Citations name `main` at `41be322`, because in this ticket's own PR G8 checks a citation without a commit against the changed tree.

**Blocked by:** none

**Status:** ready-for-agent

**Kind:** behavior

**Protected-path follow-up:** None.

- [ ] Red-first test at the §16 Deno-only repository fixture seam: `superman gate pre-pr` (and `ci`, and `nightly` where the stage list includes G3) in a tiny temporary Deno-only git repository with fake `pnpm`, `knip`, `trivy` and Deno audit stand-ins first on `PATH` exits 0 with G3's receipt status `n/a` and the `bootstrap.json` declaration reason when `gates.knip.enabled` is false, asserting exit code and receipt JSON; red on base, where G3 fails structurally without `knip.json`.
- [ ] Red-first tests prove a repository with knip enabled stays fail-closed in the full stages: a missing knip tool, a missing `knip.json` and a nonzero knip run each fail G3.
- [ ] The `n/a` is declared per gate, stage and leg with a non-empty reason, and an undeclared `n/a` fails (spec §5.4 *No vacuous green*).
- [ ] G9 red–green replay fails on the approved base and passes on the candidate, and all mutants on the changed lines are killed.
- [ ] Zero new prose comments are introduced (G13 passes cleanly) and no protected path is modified.
- [ ] `superman gate pre-commit` passes cleanly.
