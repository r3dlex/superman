# 150: init `--repo-kind deno`

**What to build:** extend `superman init --repo-kind ts|polyglot` (`079f322:src/commands/init.ts:58`) with a `deno` kind that renders the reviewed Deno gate shape — deno typecheck/lint/test commands, knip disabled, the jscpd corpus declared, mutation engines declared `n/a` with a reason — and user-owned gates like `polyglot` (`079f322:src/commands/init.ts:210`, `:317` mergeAdoptedJson; `079f322:src/templates/config.ts:75-89`) (spec §5.2 init cell; decision D8). The umbrella's hand-adapted config becomes the template, so adopting Deno repositories stop hand-editing protected config.

**Why this ticket exists:** the Deno-only adoption hand-edited its protected config to reach the reviewed gate shape; a `deno` kind makes that shape the reviewed template ([deno-only-gate-decisions.md](../deno-only-gate-decisions.md), D8).

**Scope boundary:** `src/commands/init.ts` and `src/templates/config.ts` and their tests. Unchanged: the `ts` and `polyglot` kinds' output, and all protected paths outside init's reviewed generated set.

**Order:** blocked by tickets 143 and 144, whose config semantics the deno shape renders (`gates.knip.enabled: false` from D1 and the protected `gates.jscpd.corpus` list from D2). Ticket 146 owns G11's split scope for the same repositories and is not a blocker of this ticket. Tickets 145, 147 and 148 edit the same init templates; landing order between them saves rebases but is not a readiness condition.

Citations name `main` at `079f322`, because in this ticket's own PR G8 checks a citation without a commit against the changed tree.

**Blocked by:** 143, 144

**Status:** blocked

**Kind:** behavior

**Protected-path follow-up:** None.

- [ ] Red-first test at the §16 process seam: `superman init --repo-kind deno` in a tiny temporary Deno-only git repository writes a config with deno typecheck/lint/test commands, `gates.knip.enabled: false`, the declared `gates.jscpd.corpus` list and mutation engines declared `n/a` with a reason, byte-stable on re-run; red on base, where the flag is refused.
- [ ] Red-first test proves user-owned gates render like `polyglot` through mergeAdoptedJson and that re-running init shows no diff.
- [ ] The generated shape passes `superman gate pre-pr` in the §16 Deno-only fixture with fake `pnpm`, `knip` and `trivy` first on `PATH`, with G3, G5 and G6 outcomes as declared (`n/a` with reasons where D1, D2 and the mutation-engine declarations say so).
- [ ] G9 red–green replay fails on the approved base and passes on the candidate, and all mutants on the changed lines are killed.
- [ ] Zero new prose comments are introduced (G13 passes cleanly; D6's comment-free output applies to the generated files) and no protected path is modified outside init's reviewed generated set.
- [ ] `superman gate pre-commit` passes cleanly.
