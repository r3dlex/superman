# 159: Let the version process test spawn the pinned Deno under Stryker inPlace

**What to build:** In `test/version.process.test.ts`, import `isUnderStryker` from `./support/timingBudget.ts` and, only while it is true, append `--allow-env=__STRYKER_ACTIVE_MUTANT__` to the flags the test passes to the pinned Deno. Outside Stryker runs the flag list is byte-identical to today's, so the test keeps proving that `superman --version` exits 0 with no permissions; inside a G6 run it grants exactly the one variable Stryker's instrumenter reads at module load — the header it injects into every instrumented file reads `g.process.env.__STRYKER_ACTIVE_MUTANT__` when `ns.activeMutant === undefined` — so the spawned Deno no longer refuses with `NotCapable: Requires env access to "__STRYKER_ACTIVE_MUTANT__"`.

**Blocked by:** none

**Status:** resolved

**Kind:** refactor

**Protected-path follow-up:** a workaround ADR scoping `test/version.process.test.ts` (the scoped `--allow-env` compensates for Stryker's instrumenter reading `__STRYKER_ACTIVE_MUTANT__` at module load in spawned children); `.archgate/**` is protected, so the record needs a spec-kind PR.

Evidence provenance: the red reproduction below ran on `main` at `6dfc65e0` and was re-confirmed on `main` at `3f5681ec73dbda4a741d90b41d0d7a77af6ffab0` (detached worktree, same command, byte-identical error); the Step C head it also reproduces on is `0aeb0495691f9e40947f291cf170bf7b5606e63b`. Line citations resolve against current `main`.

**Why this ticket exists:** Every G6 run invokes Stryker with `--inPlace --force` (`buildStrykerArgs`, `src/gates/mutationScope.ts`), and Stryker instruments before the dry run, writing instrumented bytes to the real `src/**` paths. The instrumenter's header reads `process.env.__STRYKER_ACTIVE_MUTANT__` at module load. `test/version.process.test.ts` spawns the pinned Deno on `src/main.ts` with a sanitized env and no `--allow-*` flag — deliberately, to prove `--version` needs no permissions (.scratch/superman-v0/spec.md:920 mandates this process test). On `main` the G6 mutate scope never includes `src/**` (the campaign root is `.superman/deno-bootstrap`), so the spawned entry's import graph is never instrumented and the test passes. Step C (PR #279) moves the campaign into `src/**` per `.scratch/superman-v0/architecture-restructuring.md:517` (§6.2), and its CI G6 scope is whole-`src/**` (215 files, receipt `evidence.scope.files`, run 52105705328): the spawned entry's import graph is then instrumented, the header's env read hits Deno's permission check, and every G6 leg fails the dry run with `NotCapable: Requires env access to "__STRYKER_ACTIVE_MUTANT__"` on `superman --version exits 0 under the pinned Deno` — the bootstrap legs, g6-slow and all eight g6-slow shards. A spec-kind PR may not change `test/**` (G4 path policy, `src/gates/pathPolicy.ts`), so this fix lands on `main`, where it is behavior-preserving, before Step C rebases onto it.

**What proves it:** Only `test/version.process.test.ts`, this ticket file, and the G12-mandated `wiki/log.md` log entry change, zero `src/**` changes, zero new or loosened assertions, and no test fails on `base` under normal Vitest, so the Kind is `refactor` (same as tickets 133, 137, 139 and 144).

- **Red reproduction on `main` at `6dfc65e0`** (scoped `stryker run --inPlace --force --dryRunOnly --testFiles test/version.process.test.ts`, config-default whole-`src/**` mutate, pinned Deno via `SUPERMAN_DENO_BIN`): the dry run fails with the byte-identical CI error — `NotCapable: Requires env access to "__STRYKER_ACTIVE_MUTANT__", run again with the --allow-env flag` from the pinned Deno running the entry. The same red reproduces on the Step C head `0aeb0495691f9e40947f291cf170bf7b5606e63b` (identical `src/**` and `test/**` content at the time). Re-confirmed on `main` at `3f5681ec73dbda4a741d90b41d0d7a77af6ffab0` (detached worktree, same command): the same byte-identical `NotCapable` red. Also re-confirmed on `main` at `5b41f7190968b40625dc5743d8f5c8f961d007e2` (detached worktree, same command): the same byte-identical `NotCapable` red.
- **Green verification after the change** (same command): `Initial test run succeeded. Ran 1 tests`; Stryker restores the originals.
- **Child mutant activation is unchanged by design:** the child env whitelist is untouched, so the spawned Deno never receives the marker value. Under the vitest runner the active mutant reaches instrumented code only through the injected global namespace (`node_modules/@stryker-mutator/vitest-runner/dist/src/stryker-setup.js` assigns `ns.activeMutant` via `inject` and never sets `process.env.__STRYKER_ACTIVE_MUTANT__`), so a spawned child, which has no injected namespace, runs unmutated with or without this fix; the scoped flag only permits the instrumenter header's fallback env read, which returns `undefined`, so the G6 dry run passes instead of failing with `NotCapable`. The green evidence above is a dry run — no mutant-run verification is claimed, and the process test's child-graph kill contribution is zero before and after.
- **Normal Vitest with the change** (pinned Deno): 1 passed — outside Stryker runs `isUnderStryker()` is false, the flag list is byte-identical to today's, and the zero-permission contract is unchanged.
- **Content-level checks:** `tsrs --noEmit` exit 0; `biome check test/version.process.test.ts` clean.

**Alternatives not taken:**

- **The flag unconditionally.** It would work, but the test's contract is that `--version` needs no permissions; carrying `--allow-env=…` in every normal run weakens that documented evidence for a variable that only exists during mutation runs. The conditional keeps normal runs byte-identical.
- **The `isUnderStryker()` skip guard** (tickets 137/139 pattern, `test/exec.test.ts:547`). That pattern fits tests that read instrumented files and would report false findings; this test's only problem is one missing permission, and skipping would drop the spec-mandated process test (.scratch/superman-v0/spec.md:920) from the mutation lane entirely. The scoped flag keeps it running.
- **Changing G6's scope or Stryker's config** to keep `src/**` out of the dry run. The whole-`src/**` scope is what Step C's campaign requires; narrowing it to accommodate one test would weaken the mutation evidence the spec mandates.
- **Activating mutants in the spawned child** (initializing the `__stryker__` namespace before import, the approach `.superman/ci/bootstrap-evidence.md` records for its probe children): rejected — this test's contract is that `--version` exits 0 with no permissions, not child-graph mutation coverage, and under the vitest runner a spawned child never receives the injected namespace, so it runs unmutated by design either way.

**Scope boundary:** `test/version.process.test.ts`, this ticket file, and the G12-mandated `wiki/log.md` entry (a writable knowledge path, not a protected path). Zero edits under `src/**`, no protected path changes, no gate or config change.

**Where the test enters:** G2 (plain Vitest, flag list unchanged) and inside G6's Stryker dry run (scoped flag added only while `isUnderStryker()` is true).

- [x] The scoped `--allow-env=__STRYKER_ACTIVE_MUTANT__` is added only while `isUnderStryker()` is true; outside Stryker runs the flags are byte-identical to today's.
- [x] No assertion is added, removed, or loosened; the test still asserts exit 0 and the exact `RELEASE_VERSION_LINE` stdout.
- [x] The red reproduction and the green verification above are recorded; the broken state is never committed.
- [x] Zero edits under `src/**` or protected paths, and zero new prose comments (G13 passes).
- [x] Content-level checks pass on this machine (`tsrs --noEmit`, biome); the pre-commit gate's pnpm test spawns exceed their timeouts here (external-tool network waits, the same environmental class documented on the Step C commit), so CI is authoritative for `superman gate pre-commit` and `superman gate pre-pr`.
