# 147: init generates a candidate `tool-assets.json`

**What to build:** init today writes neither `.superman/ci/tool-assets.json` nor `schema/config.v1.json` (`079f322:src/commands/init.ts` generatedFiles():300-361; the schema ships in the npm launcher package, `079f322:src/templates/npmLauncher.ts:21`). After this ticket, init writes `.superman/ci/tool-assets.json` from its reviewed pin catalog (`079f322:src/templates/lock.ts:6-17`: deno 2.9.9, archgate 0.63.0, tsrs 7.1.0-rc.4, biome 2.6.11, trivy 0.77.0, lefthook 2.3.3, node 26, pnpm 12.29.0) with every entry at status `candidate` (spec §5.2 init cell). Accepted status and digest approval require human review in a spec PR, never auto-acceptance, matching the existing candidate/accepted semantics (`079f322:src/gates/toolAssets.ts`; gap-decision A5, spec §5.4 *Tool-asset status*) (decision D5).

**Why this ticket exists:** an adopting repository currently hand-writes its tool-asset pins, so the reviewed pin catalog and the repository's declared assets can drift ([deno-only-gate-decisions.md](../deno-only-gate-decisions.md), D5).

**Scope boundary:** init's generated-files list in `src/commands/init.ts`, the pin catalog render in `src/templates/`, and their tests. Unchanged: the candidate/accepted gate semantics in `src/gates/toolAssets.ts`, and all protected paths outside init's reviewed generated set.

Citations name `main` at `079f322`, because in this ticket's own PR G8 checks a citation without a commit against the changed tree.

**Blocked by:** none

**Status:** ready-for-agent

**Kind:** behavior

**Protected-path follow-up:** None.

- [ ] Red-first test at the §16 process seam: `superman init` in a tiny temporary git repository writes `.superman/ci/tool-assets.json` with every entry at status `candidate`, byte-stable on re-run; red on base, where the file is not written.
- [ ] Red-first test proves init never writes an `accepted` status and never approves a digest on its own.
- [ ] A required leg still refuses a `candidate` entry (spec §5.4 *Tool-asset status*); only the reviewed spec-PR acceptance arms it.
- [ ] G9 red–green replay fails on the approved base and passes on the candidate, and all mutants on the changed lines are killed.
- [ ] Zero new prose comments are introduced (G13 passes cleanly) and no protected path is modified outside init's reviewed generated set.
- [ ] `superman gate pre-commit` passes cleanly.
