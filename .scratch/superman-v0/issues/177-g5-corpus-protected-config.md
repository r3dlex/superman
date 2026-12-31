# 177: G5 corpus from protected `gates.jscpd.corpus` config

**What to build:** Today G5 reads its corpus from `.superman/ci/bootstrap.json` `quality.duplication.corpus`, a single glob string defaulting to the hardcoded `src/**/*.ts` (`41be322:src/gates/stageQuality.ts:397` `loadBootstrapPolicy`, `:438`; the same default at `41be322:src/gates/stageMutation.ts:949`); `superman.config.json` cannot declare it (`41be322:src/config.ts:166` has only `jscpd.enabled`/`minTokens`) and `.jscpd.json` is forbidden to own it (`41be322:src/gates/jscpd.ts:98`). After this ticket, a protected `gates.jscpd.corpus` glob list in `superman.config.json` declares the duplication corpus (spec §5.3 *Duplication corpus*, §5.4 G5 row); a Deno-only repository declares `"scripts/**/*.ts"` and `"tests/**/*.ts"`. An empty corpus stays a declared `n/a`, never a silent pass — an empty corpus returns `n/a` only through `enforceDeclaredOutcome`, so it must be declared or the gate fails — and the clone-floor check applies to the declared corpus (decision D2). When `gates.jscpd.corpus` is present it is the authoritative protected corpus; the bootstrap `quality.duplication.corpus` string stays as the compatibility fallback for repositories that do not declare the config field.

**Why this ticket exists:** a Deno-only repository's sources live under `scripts/` and `tests/`, not `src/`, so the hardcoded default measures nothing and the gate cannot produce its reviewed `n/a` without a declarable corpus ([deno-only-gate-decisions.md](../deno-only-gate-decisions.md), D2).

**Scope boundary:** the config validator (`src/config.ts`), the corpus load in `src/gates/stageQuality.ts` and `src/gates/stageMutation.ts`, `src/gates/jscpd.ts` only where the corpus reaches it, and their tests. Unchanged: `.jscpd.json`'s forbidden ownership, the ratchet semantics, and all protected paths.

Citations name `main` at `41be322`, because in this ticket's own PR G8 checks a citation without a commit against the changed tree.

**Blocked by:** none

**Status:** ready-for-agent

**Kind:** behavior

**Protected-path follow-up:** None.

- [ ] Red-first test at the §16 Deno-only repository fixture seam: a temporary Deno-only git repository declaring `gates.jscpd.corpus: ["scripts/**/*.ts", "tests/**/*.ts"]` runs G5 over exactly that corpus in `superman gate pre-pr` and `ci`, asserting exit code and receipt JSON; red on base, where the config validator rejects the field and the hardcoded `src/**/*.ts` default applies.
- [ ] Red-first test proves an empty declared corpus reports the declared `n/a` with a non-empty reason, never a silent pass, and that an undeclared `n/a` fails.
- [ ] Red-first test proves the clone-floor check applies to the declared corpus.
- [ ] The validator accepts the new protected field and G4 protects it like the other `gates.*` policy inputs (spec §5.3); `.jscpd.json` still cannot own the corpus.
- [ ] G9 red–green replay fails on the approved base and passes on the candidate, and all mutants on the changed lines are killed.
- [ ] Zero new prose comments are introduced (G13 passes cleanly) and no protected path is modified.
- [ ] `superman gate pre-commit` passes cleanly.
