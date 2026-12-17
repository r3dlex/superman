# Harvest record: `src/` slice 2

**Slice:** the rest of `src/` outside slice 1 (`src/affected/`, `src/templates/`, the top level of `src/`, `src/gates/`, `src/commands/`), measured on `origin/main` at `5f394bf7` on 2026-12-18. **Order:** André's choice C30 (2026-12-14) puts this slice behind the tracer slice (ticket 15, PR #134) in one harvest PR (`spec/comment-policy-burn-src-2`) followed by five parallel burn-down tickets, tickets 16 to 20. André's seven selections of 2026-12-16 (C38 to C44, `.scratch/comment-policy/decisions.md`) govern this record and the six workaround ADRs it writes (`WRK-007` to `WRK-012`).

This harvest record decides, for each of the 654 prose comments that `.superman/comment-baselines.json` records in these 93 files, where its meaning lives once the prose comment is gone. Every burn-down ticket works from this record alone. The five parts first classified at `f948c03b`; PR #90 (`21: Gate cache: content-hash key, local and Actions tiers`) merged at `847278be` (adding 11 zero-comment files, shifting 45 rows and 7 test citations, and making 11 `src/git.ts` mutation dispositions D12–D22 already stale on `main`), PRs #136 (`ticket/comment-policy-22`, `f253cfa3`), #137 (`ticket/comment-policy-23`, `52ec4a5d`) and #138 (`ticket/superman-v0-22`, `b85800f2`) merged through `52ec4a5d` (adding 5 more zero-comment files under `src/cache/` and shifting 3 rows in `src/doctor.ts` by +1), PRs #141 (`ticket/superman-v0-75`, `e22f9ae9`), #142 (`ticket/comment-policy-14`, `342e9a75`), #143 (`ticket/superman-v0-23`, `3d2a1be5`), #144 (`ticket/superman-v0-28`, `9daea82f`) and #145 (`ticket/superman-v0-35`, `b21bea4e`) merged through `e22f9ae9` (adding 22 more zero-comment files, shifting 155 prose comments in 150 rows across 19 baseline files — including swapping `19-SM13+18`'s inline comment and `19-SM17`'s JSDoc in `src/gates/stageMutation.ts` — shifting 14 test-case citations and updating `USAGE` in `src/cli.ts`), PRs #148 (`vite 8.3.7`, `9c31779f`) and #147 (`ticket/superman-v0-76`, `819b4c43`) merged through `819b4c43` (touching zero `src/` files and shifting 5 `test/gate.ciParity.test.ts` test-case citations and their inner line references by +67 beyond line 2221), and PRs #146 (`ticket/superman-v0-37`, `481e1f73`) and #149 (`ticket/superman-v0-36`, `5f394bf7`) then merged through `5f394bf7` (adding 2 more zero-comment files under `src/gates/` — `cargoMutantsEngine.ts` and `muexEngine.ts` — shifting 45 prose comments across 42 rows in 5 baseline files plus non-row source, silent-site and red-run line references, and leaving all cited test lines unchanged). Every row's file, line number, first words, test citation, neighbor and disposition was re-verified at `5f394bf7`. Per-file baseline counts for all 93 files are unchanged across `0afa701c`, `f948c03b`, `847278be`, `52ec4a5d`, `e22f9ae9`, `819b4c43` and `5f394bf7`.

This PR writes six workaround ADRs under `.archgate/adrs/` (C38, C39): `WRK-007` scoped to `src/affected/**` (Stryker loop bounds, surviving v0 ticket 71's moves inside that folder), and five per-file ADRs — `WRK-008` (`src/main.ts`, `tsrs` with Node types only), `WRK-009` (`src/templates/lefthook.ts`, Lefthook's JSON dump omitting `stage_fixed: false`), `WRK-010` (`src/forge.ts`, `gh` stderr HTTP status and flat single-artifact download; unpinned checked PATH tool, measured with gh 2.107.0), `WRK-011` (`src/gates/jscpd.ts`, jscpd 5.4.3 ignore markers as measured), and `WRK-012` (`src/gates/stageMutation.ts`, Stryker workers sharing `TMPDIR`). `src/provision.ts` gets no new ADR because ADR 0003:19 already states its reason (17-PV1). `src/gates/mutationScope.ts` already carries `WRK-004` from slice 1, so this PR writes no second ADR over it; ticket 19 deletes its 12 prose comments and keeps the file at its path, and one spec-kind PR before v0 ticket 69 re-scopes `WRK-004` together with `WRK-010`, `WRK-011` and `WRK-012` (C39).

The five burn-down tickets add 22 tests under André's choice C35 (2026-12-14), add no fixture file, and rename no identifier. Each test is shown red once against a deliberately broken line and green on the real code, with both runs quoted in the ticket PR's description and the broken line never committed. On `8c708b26`, PR #135 (`926ae698`) and `spec/superman-v0-harvest-findings` (PR #140, `8c708b26`, which wrote the three narrowed-typecheck rules into v0 spec §5.7 before ticket 16 deletes their citations, C42 and story 45) have merged, while ticket 15 (PR #134) is still open (`Status: ready-for-agent`); tickets 16 to 20 therefore remain `Status: blocked` in this PR (with `spec/superman-v0-harvest-findings` kept in ticket 16's `Blocked by:` as an already-merged historical blocker), and a follow-up `spec/comment-policy-*` PR sets their `Status:` lines to `ready-for-agent` once ticket 15 has merged.

## Counts

### Per class

| Class | Prose comments | Rows | What the burn-down tickets do |
|---|---|---|---|
| restates | 207 | 193 | Deletes the prose comment |
| name | 0 | 0 | Nothing: no identifier is renamed |
| test (held) | 402 | 347 | Deletes the prose comment; the cited existing test holds the behavior (four rows also drop a false, stale or non-behavioral clause under C44) |
| test (missing) | 30 | 22 | First adds the test described under *What the burn-down ticket does* (C35), then deletes the prose comment |
| term | 1 | 1 | Deletes the prose comment (`16-TY6`, already **Provider** in `GLOSSARY.md`) |
| why | 0 | 0 | Nothing |
| workaround | 14 | 10 | Deletes the prose comment; `WRK-007` to `WRK-012` land in this PR; keep the ADR-scoped file paths |
| directive | 0 | 0 | Nothing: no file in the slice holds a tool directive |
| **Total** | **654** | **573** | |

Per ticket and class (prose comments / rows):

| Ticket | Area | Files (listed / total) | restates | test (held) | test (missing) | term | workaround | Total |
|---|---|---|---|---|---|---|---|---|
| 16 | `src/affected/` | 21 / 31 | 57 / 57 | 79 / 77 | 2 / 2 | 1 / 1 | 6 / 4 | 145 / 141 |
| 17 | `src/templates/` + `src/` top level | 43 / 46 | 68 / 55 | 172 / 124 | 12 / 8 | 0 / 0 | 4 / 2 | 256 / 189 |
| 18 | `git.ts`, `diff.ts`, `forge.ts`, `glob.ts` | 4 / 4 | 10 / 9 | 12 / 12 | 6 / 4 | 0 / 0 | 2 / 2 | 30 / 27 |
| 19 | `src/gates/` (mutation & quality) | 9 / 15 | 46 / 46 | 57 / 55 | 2 / 1 | 0 / 0 | 2 / 2 | 107 / 104 |
| 20 | `src/gates/` (rest) + `src/commands/` | 16 / 29 | 26 / 26 | 82 / 79 | 8 / 7 | 0 / 0 | 0 / 0 | 116 / 112 |
| **Total** | **Tickets 16 to 20** | **93 / 125** | **207 / 193** | **402 / 347** | **30 / 22** | **1 / 1** | **14 / 10** | **654 / 573** |

Thirty-one additional zero-comment files live outside tickets 15 to 20 — 5 under `src/audit/` (added by PR #143 at `3d2a1be5`), 16 under `src/cache/` (9 added by PR #90 at `847278be`, 5 by PR #138 at `b85800f2` and 2 by PR #143 at `3d2a1be5`), and 10 under `src/wiki/` (added by PR #144 at `9daea82f`) — bringing `src/` outside slice 1 to 156 TypeScript files (93 listed in `.superman/comment-baselines.json` + 63 measuring 0).

### Per file

"Scanned" is the count G13's own TypeScript scanner measured at `5f394bf7` (see *Method*). "Rows" is the sum of prose comments covered by the file's rows below.

| Ticket | File | Baseline | Scanned | Rows | Equal |
|---|---|---|---|---|---|
| 16 | `src/affected/cli.ts` | 2 | 2 | 1+1 = 2 | yes |
| 16 | `src/affected/compilerProjects.ts` | 33 | 33 | 33 rows, sum = 33 | yes |
| 16 | `src/affected/elixir.ts` | 5 | 5 | 1+1+1+1+1 = 5 | yes |
| 16 | `src/affected/elixirMix.ts` | 6 | 6 | 1+1+1+1+1+1 = 6 | yes |
| 16 | `src/affected/forceFull.ts` | 14 | 14 | 13 rows, sum = 14 | yes |
| 16 | `src/affected/gitDiff.ts` | 3 | 3 | 1+1+1 = 3 | yes |
| 16 | `src/affected/model.ts` | 3 | 3 | 1+1+1 = 3 | yes |
| 16 | `src/affected/monorepoShared.ts` | 13 | 13 | 13 rows, sum = 13 | yes |
| 16 | `src/affected/moonProvider.ts` | 2 | 2 | 1+1 = 2 | yes |
| 16 | `src/affected/mutationConsumer.ts` | 3 | 3 | 1+1+1 = 3 | yes |
| 16 | `src/affected/nxProvider.ts` | 2 | 2 | 1+1 = 2 | yes |
| 16 | `src/affected/providers.ts` | 2 | 2 | 1+1 = 2 | yes |
| 16 | `src/affected/runtimeIdentity.ts` | 5 | 5 | 1+1+1+1+1 = 5 | yes |
| 16 | `src/affected/ts.ts` | 7 | 7 | 1+1+1+2+1+1 = 7 | yes |
| 16 | `src/affected/tsParser.ts` | 2 | 2 | 1+1 = 2 | yes |
| 16 | `src/affected/tsProjects.ts` | 8 | 8 | 1+1+2+2+1+1 = 8 | yes |
| 16 | `src/affected/tsResolve.ts` | 9 | 9 | 1+1+1+1+1+1+1+1+1 = 9 | yes |
| 16 | `src/affected/tsRules.ts` | 1 | 1 | 1 = 1 | yes |
| 16 | `src/affected/turboProvider.ts` | 3 | 3 | 1+1+1 = 3 | yes |
| 16 | `src/affected/types.ts` | 8 | 8 | 1+1+1+1+1+1+1+1 = 8 | yes |
| 16 | `src/affected/workingTree.ts` | 14 | 14 | 14 rows, sum = 14 | yes |
| **16 subtotal** | **21 files** | **145** | **145** | **141 rows, 145 prose comments** | **yes** |
| 17 | `src/audit.ts` | 16 | 16 | 14 rows, sum = 16 | yes |
| 17 | `src/canonicalJson.ts` | 1 | 1 | 1 = 1 | yes |
| 17 | `src/claim.ts` | 5 | 5 | 3+1+1 = 5 | yes |
| 17 | `src/claimRecord.ts` | 4 | 4 | 2+1+1 = 4 | yes |
| 17 | `src/cli.ts` | 3 | 3 | 1+1+1 = 3 | yes |
| 17 | `src/codegraph.ts` | 16 | 16 | 3+3+1+1+1+1+1+1+1+1+1+1 = 16 | yes |
| 17 | `src/codegraphProbe.ts` | 9 | 9 | 3+1+1+1+1+1+1 = 9 | yes |
| 17 | `src/config.ts` | 8 | 8 | 3+1+1+1+1+1 = 8 | yes |
| 17 | `src/doctor.ts` | 8 | 8 | 4+1+2+1 = 8 | yes |
| 17 | `src/exec.ts` | 12 | 12 | 4+1+1+1+1+1+1+1+1 = 12 | yes |
| 17 | `src/harness.ts` | 4 | 4 | 3+1 = 4 | yes |
| 17 | `src/identity.ts` | 7 | 7 | 4+1+1+1 = 7 | yes |
| 17 | `src/json.ts` | 2 | 2 | 2 = 2 | yes |
| 17 | `src/lefthookPaths.ts` | 3 | 3 | 1+1+1 = 3 | yes |
| 17 | `src/line.ts` | 1 | 1 | 1 = 1 | yes |
| 17 | `src/load.ts` | 3 | 3 | 3 = 3 | yes |
| 17 | `src/lock.ts` | 2 | 2 | 2 = 2 | yes |
| 17 | `src/main.ts` | 3 | 3 | 3 = 3 | yes |
| 17 | `src/merge-ready.ts` | 34 | 34 | 32 rows, sum = 34 | yes |
| 17 | `src/next.ts` | 3 | 3 | 3 = 3 | yes |
| 17 | `src/pr.ts` | 5 | 5 | 5 = 5 | yes |
| 17 | `src/provision.ts` | 2 | 2 | 1+1 = 2 | yes |
| 17 | `src/receipt.ts` | 13 | 13 | 5+1+1+1+1+1+1+1+1 = 13 | yes |
| 17 | `src/release-tree.ts` | 4 | 4 | 2+2 = 4 | yes |
| 17 | `src/remote.ts` | 3 | 3 | 3 = 3 | yes |
| 17 | `src/repoConfig.ts` | 1 | 1 | 1 = 1 | yes |
| 17 | `src/runTool.ts` | 7 | 7 | 1+1+1+1+1+1+1 = 7 | yes |
| 17 | `src/runtime.ts` | 11 | 11 | 5+1+1+1+2+1 = 11 | yes |
| 17 | `src/schema.ts` | 4 | 4 | 4 = 4 | yes |
| 17 | `src/skills-policy.ts` | 3 | 3 | 2+1 = 3 | yes |
| 17 | `src/skills.ts` | 5 | 5 | 4+1 = 5 | yes |
| 17 | `src/templates/agents.ts` | 4 | 4 | 1+1+1+1 = 4 | yes |
| 17 | `src/templates/ci.ts` | 5 | 5 | 1+1+1+1+1 = 5 | yes |
| 17 | `src/templates/config.ts` | 1 | 1 | 1 = 1 | yes |
| 17 | `src/templates/gen001.ts` | 1 | 1 | 1 = 1 | yes |
| 17 | `src/templates/identity.ts` | 4 | 4 | 1+1+1+1 = 4 | yes |
| 17 | `src/templates/lefthook.ts` | 4 | 4 | 1+1+1+1 = 4 | yes |
| 17 | `src/templates/lock.ts` | 1 | 1 | 1 = 1 | yes |
| 17 | `src/templates/runtime.ts` | 6 | 6 | 1+1+1+3 = 6 | yes |
| 17 | `src/templates/vault.ts` | 1 | 1 | 1 = 1 | yes |
| 17 | `src/tickets.ts` | 6 | 6 | 3+1+1+1 = 6 | yes |
| 17 | `src/toolEnv.ts` | 1 | 1 | 1 = 1 | yes |
| 17 | `src/vault.ts` | 20 | 20 | 16 rows, sum = 20 | yes |
| **17 subtotal** | **43 files** | **256** | **256** | **189 rows, 256 prose comments** | **yes** |
| 18 | `src/diff.ts` | 1 | 1 | 1 = 1 | yes |
| 18 | `src/forge.ts` | 20 | 20 | 19 rows, sum = 20 | yes |
| 18 | `src/git.ts` | 4 | 4 | 1+1+1+1 = 4 | yes |
| 18 | `src/glob.ts` | 5 | 5 | 1+1+3 = 5 | yes |
| **18 subtotal** | **4 files** | **30** | **30** | **27 rows, 30 prose comments** | **yes** |
| 19 | `src/gates/broadAudit.ts` | 6 | 6 | 1+1+1+1+1+1 = 6 | yes |
| 19 | `src/gates/coverage.ts` | 5 | 5 | 1+1+1+1+1 = 5 | yes |
| 19 | `src/gates/jscpd.ts` | 5 | 5 | 1+1+1+1+1 = 5 | yes |
| 19 | `src/gates/mutation.ts` | 31 | 31 | 31 rows, sum = 31 | yes |
| 19 | `src/gates/mutationScope.ts` | 12 | 12 | 1+1+1+1+1+1+1+1+1+1+1+1 = 12 | yes |
| 19 | `src/gates/qualityPolicy.ts` | 6 | 6 | 1+1+1+1+1+1 = 6 | yes |
| 19 | `src/gates/qualityRecord.ts` | 9 | 9 | 1+1+1+1+1+1+1+1+1 = 9 | yes |
| 19 | `src/gates/stageMutation.ts` | 18 | 18 | 17 rows, sum = 18 | yes |
| 19 | `src/gates/stageQuality.ts` | 15 | 15 | 13 rows, sum = 15 | yes |
| **19 subtotal** | **9 files** | **107** | **107** | **104 rows, 107 prose comments** | **yes** |
| 20 | `src/commands/init.ts` | 12 | 12 | 1+1+1+1+1+1+1+1+1+2+1 = 12 | yes |
| 20 | `src/gates/ciAccounting.ts` | 5 | 5 | 1+1+1+1+1 = 5 | yes |
| 20 | `src/gates/directGates.ts` | 11 | 11 | 1+1+1+1+1+1+1+1+1+1+1 = 11 | yes |
| 20 | `src/gates/effectiveConfig.ts` | 13 | 13 | 13 rows, sum = 13 | yes |
| 20 | `src/gates/executionProfiles.ts` | 10 | 10 | 1+1+1+1+1+1+1+1+2 = 10 | yes |
| 20 | `src/gates/gateRunner.ts` | 7 | 7 | 1+1+1+1+1+1+1 = 7 | yes |
| 20 | `src/gates/gateScopes.ts` | 16 | 16 | 16 rows, sum = 16 | yes |
| 20 | `src/gates/inventories.ts` | 2 | 2 | 1+1 = 2 | yes |
| 20 | `src/gates/pathPolicy.ts` | 4 | 4 | 1+1+1+1 = 4 | yes |
| 20 | `src/gates/preCommit.ts` | 7 | 7 | 1+1+1+1+1+1+1 = 7 | yes |
| 20 | `src/gates/protectedFields.ts` | 7 | 7 | 1+1+1+1+2+1 = 7 | yes |
| 20 | `src/gates/ratchetPolicy.ts` | 2 | 2 | 1+1 = 2 | yes |
| 20 | `src/gates/replay.ts` | 4 | 4 | 1+1+2 = 4 | yes |
| 20 | `src/gates/scope.ts` | 5 | 5 | 1+1+1+1+1 = 5 | yes |
| 20 | `src/gates/toolAssets.ts` | 3 | 3 | 1+1+1 = 3 | yes |
| 20 | `src/gates/traceability.ts` | 8 | 8 | 1+1+1+1+1+1+1+1 = 8 | yes |
| **20 subtotal** | **16 files** | **116** | **116** | **112 rows, 116 prose comments** | **yes** |
| **Total** | **93 files** | **654** | **654** | **573 rows, 654 prose comments** | **yes** |

**Files under `src/` outside slice 1 measuring 0 prose comments at `5f394bf7` (63 files, no baseline entry):**

- **Ticket 16 (`src/affected/`, 10 files):** `changedPaths.ts`, `dependents.ts`, `haskell.ts`, `haskellParsers.ts`, `python.ts`, `pythonConfig.ts`, `pythonParser.ts`, `rust.ts`, `rustFeatures.ts`, `safetyLedger.ts` (added by PR #90).
- **Ticket 17 (`src/` top level + `src/templates/`, 3 files):** `src/comments.ts` (added by PR #142), `src/runnerRouting.ts` (added by PR #143), `src/templates/comments.ts`.
- **Ticket 19 (`src/gates/`, 6 files):** `src/gates/cargoMutantsEngine.ts` (added by PR #146), `src/gates/muexEngine.ts` (added by PR #149), `src/gates/mutationEngine.ts` (added by PR #145), `src/gates/mutationEngineRunner.ts` (added by PR #145), `src/gates/mutationSelection.ts`, `src/gates/strykerEngine.ts` (added by PR #145).
- **Ticket 20 (`src/gates/`, 13 files):** `commentBaselines.ts`, `commentDirectives.ts`, `commentGate.ts`, `commentLanguages.ts`, `commentScanner.ts`, `commentSourceCsharp.ts`, `commentSourceElixir.ts`, `commentSourceHaskell.ts`, `commentSourcePython.ts`, `commentSourceRust.ts`, `commentSources.ts`, `commentTsScanner.ts`, `g2Units.ts` (added by PR #90).
- **Outside tickets 15 to 20 (31 files):**
  - `src/audit/` (5 files added by PR #143): `evidence.ts`, `incidents.ts`, `recovery.ts`, `replay.ts`, `types.ts`.
  - `src/cache/` (16 files added by PRs #90, #138 and #143): `checker.ts`, `eligibility.ts`, `executor.ts`, `hostProbe.ts`, `key.ts`, `remoteDoctor.ts`, `remoteSigning.ts`, `remoteTransport.ts`, `remoteWriter.ts`, `safetyLedgerEnvelope.ts`, `safetyLedgerWriter.ts`, `sigv4.ts`, `stageContext.ts`, `stageInputs.ts`, `store.ts`, `types.ts`.
  - `src/wiki/` (10 files added by PR #144): `check.ts`, `cli.ts`, `links.ts`, `log.ts`, `markdown.ts`, `okf.ts`, `timestamp.ts`, `types.ts`, `yaml.ts`, `yamlScalar.ts`.

## Method

1. **Enumeration.** Every TypeScript file under `src/` outside `src/mergeReady/`, `src/release/` and `src/hooks/` was scanned with G13's own scanner: `scanTsJsComments` from `src/gates/commentTsScanner.ts` with `{ jsx: false, typescript: true }`, then `filterProseComments` from `src/gates/commentDirectives.ts` with the directives of `.superman/comment-baselines.json`, matching `src/gates/commentGate.ts`. Run under Node 26.15.0 against `5f394bf7`, its `counts` output ended with the tab-separated line `files 156	baseline files 93	measured 654	baseline 654	mismatched files 0	baseline entries without file 0`.

```ts
import { readFileSync, readdirSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { scanTsJsComments } from "<repo>/src/gates/commentTsScanner.ts";
import { filterProseComments, type CommentDirective } from "<repo>/src/gates/commentDirectives.ts";

const root = process.argv[2];
const mode = process.argv[3] ?? "counts";
const slice1 = ["src/mergeReady/", "src/release/", "src/hooks/"];
const baseline = JSON.parse(readFileSync(resolve(root, ".superman/comment-baselines.json"), "utf8"));
const directives: CommentDirective[] = baseline.directives.map((d: Omit<CommentDirective, "regex">) => ({ ...d, regex: new RegExp(d.pattern, "u") }));
const inScope = (f: string) => f.startsWith("src/") && !slice1.some((p) => f.startsWith(p));
function walk(dir: string, out: string[]) {
  for (const name of readdirSync(resolve(root, dir)).sort()) {
    const rel = `${dir}/${name}`;
    if (statSync(resolve(root, rel)).isDirectory()) walk(rel, out);
    else if (/\.(ts|tsx|js|mjs|cjs|mts|cts)$/u.test(name)) out.push(rel);
  }
}
const all: string[] = [];
walk("src", all);
const files = all.filter(inScope).sort();
const baseFiles = Object.keys(baseline.counts).filter(inScope).sort();
let total = 0, mismatch = 0, listed = 0;
for (const file of files) {
  const text = readFileSync(resolve(root, file), "utf8");
  const prose = filterProseComments(scanTsJsComments(text, { jsx: false, typescript: true }), "typescript", directives);
  const b = baseline.counts[file];
  if (b !== undefined) listed++;
  total += prose.length;
  if ((b ?? 0) !== prose.length) mismatch++;
  if (mode === "counts") console.log(`${file}\t${prose.length}\t${b ?? "-"}`);
  else if (mode === "list") prose.forEach((c, i) => console.log(`${file}:${c.line}:${c.column}\t#${i + 1}\t${c.text.replace(/\n/g, "\\n")}`));
}
const missingFromDisk = baseFiles.filter((f) => !files.includes(f));
if (mode === "counts") console.log(`files ${files.length}\tbaseline files ${listed}\tmeasured ${total}\tbaseline ${baseFiles.reduce((s, f) => s + baseline.counts[f], 0)}\tmismatched files ${mismatch}\tbaseline entries without file ${missingFromDisk.length}`);
```

2. **Reading and test citations.** Each prose comment was read with its surrounding code, callers and tests. Every *test (held)* row names its test by file, the line of its `test(`, `it(` or `describe(` call at `5f394bf7`, and its quoted title (with the specific row or assertion when a case covers several scenarios). Every *test (missing)* row was proved missing by breaking the line across every test file that exercises the code, then verified red on the new test alone and green on the real code.
3. **Classing and settled facts.**
   - Classes follow `src-1.md`: *restates*, *name*, *test (held)*, *test (missing)*, *term*, *why*, *workaround*, *directive*.
   - **Empty `catch` blocks:** Stryker 10.1.1's `BlockStatement` mutator skips an empty block, Biome 2.6.11 formats an emptied `catch {` … `}` as `} catch {}`, and Stryker mutates only nodes wholly inside a selected range (**Spanning node** in `GLOSSARY.md`). Deleting a catch-only prose comment therefore leaves one modified line holding no selected mutant — except `src/exec.ts:216` (`catch` followed by `finally`), `src/doctor.ts:531` (`if` followed by `else if`) and `src/gates/pathPolicy.ts:466` (`else if` followed by `else if`), which Biome 2.6.11 keeps on two lines with no modified line.
   - **Trailing prose comments:** One prose comment follows code on its line (`src/codegraphProbe.ts:23`, row 17-CGP4). Deleting it modifies that line, which G6 selects.
   - **New test placement:** A new test in a test file that has no `describe` sits at the top level beside its named neighbor, matching the file's own form (10 files, 13 tests across tickets 17 to 20). Where a file already uses `describe`, the new test sits inside the named `describe` (7 files, 9 tests).
   - **`src/runTool.ts` (`runInTurn`):** Both ticket 17 and ticket 20 examined `runInTurn`. `test/runTool.test.ts` tests only `runTool`, and replacing `runInTurn` with `Promise.all` leaves all 1,503 tests of 67 files green; ticket 17 owns `src/runTool.ts` and holds the new sequential-order test under row 17-RTL4, while ticket 20's row 20-RP3+4 tests base-before-candidate ordering in `src/gates/replay.ts`.
4. **Grouping.** A row groups prose comments only where they carry one meaning; every row keeps its ticket-prefixed identifier (`16-` through `20-`).
5. **Silent sites (comment-free code shaped for a tool, C40).** Listed here only; no new ADR is written for them beyond sites already covered by `WRK-007`'s `src/affected/**` scope:
   - **`src/affected/` (inside `WRK-007`'s `src/affected/**` scope):** `Uint8Array` walks at `src/affected/ts.ts:188`, `src/affected/tsParser.ts:362`, `src/affected/tsResolve.ts:475`, `:518`, `:546`, `src/affected/tsRules.ts:99`; growing `Set` at `src/affected/workingTree.ts:86`; one sweep per element at `src/affected/elixir.ts:728` (`for (const _step of workspace.apps)`), `src/affected/haskell.ts:434`, `src/affected/python.ts:421`, `:458`; skip counters inside `for…of` over finite arrays at `src/affected/elixirMix.ts:179`, `:238`, `:266`, `:380`, `src/affected/gitDiff.ts:60`, `src/affected/haskellParsers.ts:776–787`, `src/affected/pythonConfig.ts` and `src/affected/pythonParser.ts`. Counter loops not of this shape: `src/affected/monorepoShared.ts:266`, `src/affected/tsParser.ts:402`, `:418`, `:482`, `src/affected/tsProjects.ts:90`.
   - **Ticket 17 files (no ADR):**
     - `src/harness.ts`: Stryker-bounded step loops over source (`:505` `for (const _ch of src)`, `:687` `for (const _ch of raw)`), forward-only `matchAll` scans (`:467`, `:538`, `:608`), and walks over precomputed line starts (`:644`, `:715`; commit `bbe3b298`, PR #42).
     - `src/exec.ts`: three `globalThis` casts to a typed `Deno` (`:88`, `:97`, `:106–107`), same shape as `WRK-008`; Deno/Node error and API shims (`:168–170` `NotFound`/`ENOENT`, `:295` `stdin` getter, `:366` `PermissionDenied`/`EPERM`/`ESRCH`), held by `test/exec.test.ts`.
     - `src/runtime.ts:119`: compiled-binary `standalone` detection, held by `test/runtime.test.ts`.
     - `src/cli.ts:47`, `:107` and `src/identity.ts:159`: ordinary counter loops (no disposition).
     - `src/merge-ready.ts:400–420`: augmenting-path recursion marking visited uploads.
   - **Ticket 18 files (no ADR):** all loops in `src/diff.ts` (`:11`, `:13`), `src/git.ts` (`:78`), `src/glob.ts` (`:27`) and `src/forge.ts` (`:192`, `:302`) stay `while` or counter loops resolved by temporal dispositions (D1, D7, D9–D11, D13, D23–D25, D27); `src/forge.ts:304` (`MAX_PAGES` + visited set) prevents pagination loops (`test/audit.test.ts:874`). Outside slice 2, `src/mergeReady/policyLoader.ts:69` matches `HTTP 404` in `gh` stderr (settled as *test (held)* in `src-1.md`, row L4).
   - **Ticket 19 files (no ADR):** `src/gates/coverage.ts:68–69` (`SUPPRESSION_PATTERN`) refuses c8, v8, istanbul, `node:coverage` and `deno-coverage-ignore` markers, held by `test/gate.coverage.test.ts:44` (unmeasured across those five tools).
   - **Ticket 20 files (no ADR):** header-advancing loops at `src/gates/effectiveConfig.ts:130` (`parseJsoncStrict`) and `:175` (`stripJsComments`, commit `0a255cd3`); body-advancing counter loops with temporal dispositions at `src/gates/effectiveConfig.ts:241`, `:272`, `:495` and `src/commands/init.ts:100`; visited-set guard with temporal dispositions at `src/gates/effectiveConfig.ts:439–440`; growing-`Map` walk at `src/gates/effectiveConfig.ts:777`; fixed two-pass load at `src/gates/gateRunner.ts:411–412` (commit `55e7d03a`); finite-array range at `src/gates/traceability.ts:569`; counter loops at `src/gates/replay.ts:999` and `src/gates/traceability.ts:616`, `:777`.
   - **`src/cache/` (outside tickets 15 to 20, added by PR #90):** bounded depth counter loop (`:114`) and queue counter loop (`:145`) in `src/cache/checker.ts`.
6. **Moving code.** When a ticket's base moves after `5f394bf7`, the implementer re-reads any shifted row by its *First words* column (spec, *Per area*).
   - **PR #90 (`ticket/superman-v0-21`):** merged at `847278be`. All line shifts in `src/git.ts`, `src/gates/stageMutation.ts`, `src/gates/stageQuality.ts`, `src/gates/directGates.ts`, `src/gates/gateRunner.ts` and `test/affected.gateAndMutation.test.ts`, all 11 newly added zero-comment files, and the newly stale `src/git.ts` dispositions (D12–D22) are already reflected in this record.
   - **PRs #136 (`ticket/comment-policy-22`, `f253cfa3`), #137 (`ticket/comment-policy-23`, `52ec4a5d`) and #138 (`ticket/superman-v0-22`, `b85800f2`):** merged through `52ec4a5d`. All 5 new zero-comment files under `src/cache/` and all `src/doctor.ts` line shifts (`+1` from line 6) are already reflected in this record; `src/gates/commentGate.ts` remains at 0 prose comments.
   - **PRs #141 (`ticket/superman-v0-75`, `e22f9ae9`), #142 (`ticket/comment-policy-14`, `342e9a75`), #143 (`ticket/superman-v0-23`, `3d2a1be5`), #144 (`ticket/superman-v0-28`, `9daea82f`) and #145 (`ticket/superman-v0-35`, `b21bea4e`):** merged through `e22f9ae9`. All 22 newly added zero-comment files (`src/comments.ts`, `src/runnerRouting.ts`, `src/gates/mutationEngine.ts`, `src/gates/mutationEngineRunner.ts`, `src/gates/strykerEngine.ts`, `src/audit/*`, `src/cache/safetyLedger*.ts` and `src/wiki/*`), all 155 shifted prose comments across 19 baseline files (including the swap of `19-SM13+18`'s inline comment and `19-SM17`'s JSDoc in `src/gates/stageMutation.ts`), all 14 shifted test-case citations and the updated `USAGE` string in `src/cli.ts` (`17-CLI3`) are already reflected in this record.
   - **PRs #148 (`vite 8.3.7`, `9c31779f`) and #147 (`ticket/superman-v0-76`, `819b4c43`):** merged through `819b4c43`. Zero `src/` files changed; all 5 shifted `test/gate.ciParity.test.ts` test-case citations (10 occurrences) and inner line references (`+67` beyond line 2221) are already reflected in this record.
   - **PRs #146 (`ticket/superman-v0-37`, `481e1f73`) and #149 (`ticket/superman-v0-36`, `5f394bf7`):** merged through `5f394bf7`. Both new zero-comment files (`src/gates/cargoMutantsEngine.ts` and `src/gates/muexEngine.ts`), all 45 shifted prose comments across 42 rows in 5 baseline files (`src/commands/init.ts`, `src/doctor.ts`, `src/exec.ts`, `src/gates/stageMutation.ts` and `src/templates/ci.ts`), and all shifted non-row source, silent-site and red-run line references are already reflected in this record; `test/exec.test.ts` appended new cases after line 682, leaving all cited test lines unchanged.
   - **PR #132 (`ticket/superman-v0-73`, open):** edits only `src/affected/rust.ts` (0 prose comments, no row).
   - **PR #134 (`ticket/comment-policy-15`, open):** edits slice 1 files and four test files not touched by tickets 16 to 20 (`test/hook.precommit.test.ts`, `test/merge-ready.pathPolicy.test.ts`, `test/release.assemble.test.ts`, `test/release.conformance.test.ts`).
   - **PR #135 (`spec/superman-v0-choice-dialog`, merged at `926ae698`)** and **PR #140 (`spec/superman-v0-harvest-findings`, merged at `8c708b26`):** edited no file under `src/` or `test/`, leaving all 156 non-slice-1 `src/` files, 654 prose comments and cited test lines unchanged from `5f394bf7`.
   - **In-progress C# provider work (`ticket/superman-v0-18`):** touches `src/affected/forceFull.ts`, `src/affected/workingTree.ts` and `src/affected/providers.ts`. If it merges before ticket 16, ticket 16 re-reads rows `16-FF5`–`16-FF14` and `16-WT9`–`16-WT14` by their first words.
   - **v0 tickets 69 to 72 (PR #131):** held behind `spec/superman-v0-architecture-resume` until tickets 15 to 20 have all merged (C36, C37). Ticket 17 harvests `src/release-tree.ts` (4 prose comments) here because ticket 17 runs before v0 ticket 71 moves it to `test/support/releaseTree.ts`, and ticket 17 requires every file on its list to measure 0.

## What the burn-down ticket does

All five tickets delete every prose comment in their files, make **no rename**, add **no fixture file**, hold **no doctest** (story 47), and remove their listed entries from `.superman/comment-baselines.json` themselves because G13 is armed on `main` (`superman.config.json` sets `gates.comments.enabled: true`; C31). Every new test is verified red once against its named broken line and green on the real code, with both runs quoted in the PR description and the broken line never committed (C35).

### Ticket 16: `src/affected/`

- **Scope & blockers:** 145 prose comments in 21 listed files (10 more files under `src/affected/` measure 0, including `src/affected/safetyLedger.ts`). Blocked by ticket 15, this PR (`spec/comment-policy-burn-src-2`), and `spec/superman-v0-harvest-findings` (C42, story 45: v0 spec §5.7 gains the three narrowed-typecheck rules before rows `16-CP1`, `16-CP16`, `16-CP26` and `16-CP28` delete their citations).
- **Tests to add (2, both in `test/changeAware.compilerProjects.test.ts`, inside its `describe`, directly after `:394` "a tsconfig a project extends by relative path is verified as the project's own: its path inputs, its outputs and its composite setting", 16-CP25 first; using the file's `modelFor`, `typecheckArgvs` and `GLOB_UNAVAILABLE`):**
  1. **16-CP25** — title: `"an output option in a config a project extends counts even where the project's own config overrides it, so tracked outputs there run the full typecheck"`.
     ```ts
       test("an output option in a config a project extends counts even where the project's own config overrides it, so tracked outputs there run the full typecheck", async () => {
         const json = (value: Record<string, unknown>) => `${JSON.stringify(value)}\n`;
         const model = await modelFor("packages/util/src/u.ts", {
           "packages/util/tsconfig.json": json({
             extends: "./tsconfig.base.json",
             compilerOptions: { outDir: "dist" },
             include: ["src/**/*.ts"],
           }),
           "packages/util/tsconfig.base.json": json({ compilerOptions: { composite: true, outDir: "lib" } }),
           "packages/util/lib/u.d.ts": "export declare const u: number;\n",
         });
         expect(typecheckArgvs(model)).toEqual([]);
         expect(model.typecheckFallback?.reason).toBe(
           `${GLOB_UNAVAILABLE}; compiler project util has tracked output packages/util/lib/u.d.ts (outDir packages/util/lib); generated outputs are not proof`,
         );
       });
     ```
     Red run: in `src/affected/compilerProjects.ts:258`, replace `return typeof value === "string" ? [resolveOption(file, ownDir, value)] : [];` with `return typeof value === "string" && !loaded.chain.slice(0, loaded.chain.indexOf(file)).some((own) => typeof asObject(own.config.compilerOptions)?.[option] === "string") ? [resolveOption(file, ownDir, value)] : [];`. Only 16-CP25 fails; the other 19 tests in the file pass.
  2. **16-CP29** — title: `"composite: true in a project's own config cannot hide composite: false in a config it extends, so the full typecheck runs"`.
     ```ts
       test("composite: true in a project's own config cannot hide composite: false in a config it extends, so the full typecheck runs", async () => {
         const json = (value: Record<string, unknown>) => `${JSON.stringify(value)}\n`;
         const model = await modelFor("packages/util/src/u.ts", {
           "packages/util/tsconfig.json": json({
             extends: "./tsconfig.base.json",
             compilerOptions: { composite: true },
             include: ["src/**/*.ts"],
           }),
           "packages/util/tsconfig.base.json": json({ compilerOptions: { composite: false } }),
         });
         expect(typecheckArgvs(model)).toEqual([]);
         expect(model.typecheckFallback?.reason).toBe(
           `${GLOB_UNAVAILABLE}; packages/util/tsconfig.json does not set compilerOptions.composite: true, so the compiler does not refuse an import outside compiler project util; an undeclared project edge is not proven absent`,
         );
       });
     ```
     Red run: in `src/affected/compilerProjects.ts:365`, replace `if (values.length > 0 && values.every((value) => value === true)) return undefined;` with `if (values[0] === true) return undefined;`. Only 16-CP29 fails; the other 19 tests pass.
- **Lines that change:** 1 catch-only line (`src/affected/compilerProjects.ts:81`, row 16-CP13) collapses to `} catch {}` under Biome 2.6.11 and holds no selected mutant (do not restore `return undefined`). The two new tests add lines only in `test/changeAware.compilerProjects.test.ts`.
- **Files to keep in place:** `src/affected/**` is the scope of `WRK-007`; keep `src/affected/` non-empty.
- **Dispositions:** 0 (matches ticket 16's list; verified at `5f394bf7` on both `.file` and `.assumptions[]?.path`). `test/changeAware.compilerProjects.test.ts` binds no disposition.
- **Cross-ticket rows:** none modify another ticket's files. Rows `16-MS5` (`src/glob.ts`), `16-MC2` (`src/gates/stageMutation.ts`) and `16-TR2` cite outside files without changing them.

### Ticket 17: `src/templates/` and the top level of `src/`

- **Scope & blockers:** 256 prose comments in 43 listed files (`src/comments.ts`, `src/runnerRouting.ts` and `src/templates/comments.ts` measure 0). Blocked by ticket 15 and this PR.
- **Tests to add (8, covering 12 prose comments; 1 inside `describe` in `test/codegraph.doctor.test.ts`, and 7 at the top level in files that have no `describe`):**
  1. **17-CL5** — `test/claim.test.ts`, **top level** directly after `:664` ("reclaim restores a concurrent winner on rawAfter mismatch and fails if another worker wins final link", ends at `:716`). Uses the file's `staleClaimFixture`, `runClaim`, `DEFAULT_CLAIM_FS`, `NOW` and `CLAIM_08_FILE`.
     ```ts
     test("a newer claim another worker places while the stale one is moved aside stays, and reclaim reports it as already claimed", async () => {
       const { root, host, env, claimsDir, claimPath, freshText, resetStale } = staleClaimFixture();
       resetStale();
       const otherText = freshText.replace('"hostname": "host-a"', '"hostname": "host-b"');
       const raced = await runClaim({
         cwd: root,
         host,
         env,
         ticket: "08",
         reclaim: true,
         now: () => NOW + 7,
         fs: {
           ...DEFAULT_CLAIM_FS,
           rename(oldPath: string, newPath: string) {
             writeFileSync(oldPath, freshText);
             DEFAULT_CLAIM_FS.rename(oldPath, newPath);
             writeFileSync(oldPath, otherText);
           },
         },
       });
       expect(raced.code).toBe(1);
       expect(raced.stderr).toContain(`already claimed by pid ${process.pid} on host-b`);
       expect(readFileSync(claimPath, "utf8")).toBe(otherText);
       expect(readdirSync(claimsDir)).toEqual([CLAIM_08_FILE]);
     });
     ```
     Red run: in `src/claim.ts:125–127`, rethrow `error` inside the `catch` block. Only 17-CL5 fails (22 of 23 pass).
  2. **17-CGP5** — `test/codegraph.doctor.test.ts`, inside `describe("Ticket 31 — warning-only superman doctor CodeGraph diagnostics")`, directly after `:442` ("warns on symlinked index/config, multiple host configs, wrong lock pin, and JSON-RPC probe errors"). Uses `createDoctorFixture`, `makeFakeHost`, `mcpInitResponse` and `probeCodegraphMcpSession`.
     ```ts
       test("a non-JSON stdout line before the initialize reply is skipped, so the MCP probe still succeeds", async () => {
         const fx = createDoctorFixture();
         const { host } = makeFakeHost(
           [
             {
               program: "codegraph",
               startsWith: "serve --mcp --no-watch --path ",
               stdout: `codegraph: indexing\n${mcpInitResponse()}`,
             },
           ],
           fx.denoBin,
         );
         const probe = await probeCodegraphMcpSession({ repoPath: fx.root, env: fx.env, host, owned: false });
         expect(probe.ok).toBe(true);
         expect(probe.protocolVersion).toBe("2024-11-05");
         expect(probe.instructionsIgnored).toBe(false);
       });
     ```
     Red run: in `src/codegraphProbe.ts:117`, replace the catch prose comment with `return {};`. Only 17-CGP5 fails (12 of 13 pass).
  3. **17-RC1+2+3+4+5** — `test/receipt.test.ts`, **top level** directly after `:185` ("writeReceipt refuses a receipt that does not validate against its schema"). Add `existsSync` to the `node:fs` import.
     ```ts
     test("writeReceipt writes no file for a receipt that does not validate against its schema", () => {
       const directory = mkdtempSync(join(tmpdir(), "superman-receipt-invalid-"));
       directories.push(directory);
       const bad = { ...input(), kind: "doctor" as const, prKind: "bogus" as "ticket" };
       const path = join(directory, "nested", "bad.json");
       expect(() => writeReceipt(path, bad)).toThrow("invalid receipt");
       expect(existsSync(path)).toBe(false);
       expect(existsSync(join(directory, "nested"))).toBe(false);
     });
     ```
     Red run: in `src/receipt.ts:407–410`, move `mkdirSync(dirname(path), { recursive: true });` and `writeFileSync(path, serializeReceipt(receipt), "utf8");` above the two validation lines. Only 17-RC1+2+3+4+5 fails (16 of 17 pass).
  4. **17-EX12** — `test/exec.test.ts`, **top level** directly after `:319` ("a stderr overflow is bounded and killed").
     ```ts
     test("an overflow whose child has already exited when it is killed still reports ENOBUFS", async () => {
       const host: ExecHost = {
         Command: class {
           spawn() {
             return {
               pid: 325,
               stdout: stream("x".repeat(64)),
               stderr: stream(""),
               status: Promise.resolve({ code: 0, signal: null }),
               kill() {
                 throw new TypeError("the child has already exited");
               },
             };
           }
         } as unknown as ExecHost["Command"],
         kill() {},
         cwd: () => "/fake/cwd",
       };
       await expect(exec(["tool"], { maxBytes: 8 }, host)).resolves.toMatchObject({
         status: 0,
         error: { code: "ENOBUFS" },
       });
     });
     ```
     Red run: in `src/exec.ts:273–277`, replace the `try { child.kill(killSignal); } catch { … }` with `child.kill(killSignal);`. Only 17-EX12 fails (23 of 24 pass).
  5. **17-RT8** — `test/runtime.test.ts`, **top level** directly after `:364` ("a missing tool-assets policy is a probe failure").
     ```ts
     test("an unparseable tool-assets policy is a probe failure", async () => {
       const root = directory();
       mkdirSync(join(root, ".superman", "ci"), { recursive: true });
       writeFileSync(join(root, ".superman", "ci", "tool-assets.json"), "{");
       await expect(
         probeRuntime({
           cwd: root,
           env: { SUPERMAN_DENO_BIN: join(root, "deno") },
           host: fakeHost(routes()).host,
           platform: "test-platform",
           nodeMajor: "26",
         }),
       ).rejects.toThrow("tool-assets.json is missing or invalid");
     });
     ```
     Red run: in `src/runtime.ts:234–236`, replace the catch block with `} catch (error) { if (error instanceof SyntaxError) throw error; }`. Only 17-RT8 fails (46 of 47 pass).
  6. **17-RTL4** — `test/gate.precommit.test.ts`, **top level** directly after `:200` ("a typecheck configured as a list runs every command and reports each failing one with its output").
     ```ts
     test("a typecheck list starts each command only after the one before it has exited", async () => {
       const marker = JSON.stringify(join(".git", "first-typecheck.done"));
       const { cwd } = fixture({
         branch: "ticket/demo-01",
         gates: {
           typecheck: [
             ["node", "-e", `setTimeout(() => require("node:fs").writeFileSync(${marker}, ""), 300)`],
             ["node", "-e", `process.exit(require("node:fs").existsSync(${marker}) ? 0 : 1)`],
           ],
           lint: ["node", "tools/fake.mjs", "lint"],
           lintStaged: ["node", "tools/fake.mjs", "lint", "--staged"],
           test: ["node", "tools/fake.mjs", "test"],
           testRelated: ["node", "tools/fake.mjs", "testRelated"],
           knip: { enabled: false },
           jscpd: { enabled: false },
           archgate: { strict: false },
         },
       });
       writeFileSync(join(cwd, "src", "a.ts"), "export const a = 2;\n");
       stage(cwd, "src/a.ts");
       expect((await preCommit(cwd, { host: nodeHost() })).code).toBe(0);
     });
     ```
     Red run: in `src/runTool.ts:47–49`, replace the sequential loop with `const all = await Promise.all([first, ...rest].map((argv) => run(argv))); return all as [Run, ...Run[]];`. Only 17-RTL4 fails (22 of 23 pass).
  7. **17-ID7** — `test/identity.test.ts`, **top level** directly after `:327` ("an app key that is not a PEM private key fails closed").
     ```ts
     test("app mode mints a token with a PKCS#1 App key", async () => {
       const { privateKey } = generateKeyPairSync("rsa", {
         modulusLength: 2048,
         publicKeyEncoding: { type: "spki", format: "pem" },
         privateKeyEncoding: { type: "pkcs1", format: "pem" },
       });
       expect(privateKey).toMatch(/^-----BEGIN RSA PRIVATE KEY-----\n/u);
       const identity = createIdentity(config({ mode: "app", app }), {
         cwd: "/repo",
         env: { SUPERMAN_APP_KEY_PATH: keyFileWith(privateKey) },
         http: fakeHttp(appRoutes()).http,
         now: () => now,
       });
       await expect(identity.token()).resolves.toBe("ghs_installation_token");
     });
     ```
     Red run: in `src/identity.ts:81`, replace `return createPrivateKey(pem);` with `return createPrivateKey(pem.includes("-----BEGIN RSA PRIVATE KEY-----") ? "" : pem);`. Only 17-ID7 fails (38 of 39 pass).
  8. **17-CLI3** — `test/merge-ready.test.ts`, **top level** directly after `:1049` ("superman %j prints the usage and exits 2"). Copy the exact usage string from the neighbor at `:1049`.
     ```ts
     test.each([[["merge-ready", "0"]], [["merge-ready", "042"]]])(
       "superman %j, a PR number GitHub never assigns, prints the usage and exits 2",
       async (args) => {
         expect(await cliRun(args, { cwd: "/nonexistent" })).toEqual({
           code: 2,
           stdout: "",
           stderr:
             "usage: superman --version | doctor | pr open <ticket> [--draft] [--body-file <path>] | init [--force] | gate pre-commit | gate pre-pr|ci|nightly [--base <ref>] [--gate <gate>] [--receipt <path>] [--mutation-lane <fast|slow>] [--incremental] [--affected] [--broad-audit] [--release-revision <sha>] | affected [--base <ref>] [--staged] [--json] | comments record | next | claim <ticket> [--release|--reclaim] | skills sync [--harness claude|codex|opencode] [--copy] | skills lock --pocock <sha> | skills verify [--ci] | merge-ready <pr> | audit [--since <date>] | wiki check [--base <ref>] [--staged] [--full] [--pr <number>] [--receipt <path>]\n",
         });
       },
     );
     ```
     Red run: in `src/cli.ts:341`, replace `/^[1-9]\d*$/u` with `/^\d+$/u`. Only the two new cases fail (169 of 171 pass).
- **Lines that change (18 modified lines in `src/`):**
  - 17 catch-only prose comments collapse to `} catch {}` under Biome 2.6.11 and hold no selected mutant: `src/claim.ts:95`, `:126`; `src/claimRecord.ts:35`, `:81`; `src/codegraph.ts:318`; `src/codegraphProbe.ts:117`, `:360`, `:404`; `src/doctor.ts:84`; `src/exec.ts:91`, `:270`, `:276`; `src/runtime.ts:79`, `:235`, `:274`; `src/skills-policy.ts:58`; `src/tickets.ts:101`.
  - `src/exec.ts:216` (row 17-EX10, catch before `finally`) and `src/doctor.ts:531` (row 17-DR8, empty `if` before `else if`) stay on two lines under Biome 2.6.11 and add no modified line.
  - 1 trailing prose comment (`src/codegraphProbe.ts:23`, row 17-CGP4) modifies `const INDEX_MAX_AGE_MS = 604_800_000;`, which G6 selects.
- **Files to keep in place:** `src/main.ts` (`WRK-008`), `src/templates/lefthook.ts` (`WRK-009`), and the five disposition assumption paths `src/canonicalJson.ts`, `src/receipt.ts`, `src/templates/config.ts`, `src/templates/lock.ts` and `src/templates/runtime.ts`.
- **Dispositions:** 1 (matches ticket 17's list: `src/commands/init.ts` `ConditionalExpression:function:ccc29fb9…+362:!isRecord(left)->false`). Already stale at `0afa701c` and `5f394bf7` (4 of its 5 ticket-17 assumption paths plus `src/commands/init.ts` are already stale; deleting 17-CJ1 changes `src/canonicalJson.ts`, the one remaining matching path). No test file changed binds a disposition.
- **Cross-ticket rows & shared test files:** no `src/` file of another ticket changes. Two test files are also edited by parallel tickets: `test/gate.precommit.test.ts` (ticket 17 adds 17-RTL4 after `:200`; ticket 20 adds 20-PC2 after `:177` and 20-PC7 after `:200` — if one merges first, the other inserts after the first's new test, before `:254`) and `test/merge-ready.test.ts` (ticket 17 adds 17-CLI3 after `:1049`; ticket 18 adds 18-FG8 after `:1191`, non-overlapping).

### Ticket 18: `src/git.ts`, `src/diff.ts`, `src/forge.ts` and `src/glob.ts`

- **Scope & blockers:** 30 prose comments in 4 files. Blocked by ticket 15 and this PR.
- **Tests to add (4, covering 6 prose comments; 3 inside `describe`, 1 at top level):**
  1. **18-GT3** — `test/git.test.ts`, inside `describe("git facts")`, directly after `:129` ("stagedEntries keeps spaces and newlines inside a filename"). Add `import { git, initRepo } from "./support/git.ts";`.
     ```ts
       test("stagedEntries reports a staged rename as a delete of the old path and an add of the new one", async () => {
         const cwd = initRepo("superman-git-rename-");
         directories.push(cwd);
         writeFileSync(join(cwd, "old.ts"), "export const kept = 1;\n");
         git(cwd, "add", "old.ts");
         git(cwd, "commit", "-q", "-m", "base");
         git(cwd, "mv", "old.ts", "new.ts");
         expect(await stagedEntries(cwd, nodeHost())).toEqual([
           { status: "A", path: "new.ts" },
           { status: "D", path: "old.ts" },
         ]);
       });
     ```
     Red run: in `src/git.ts:74`, replace `["diff", "--cached", "--name-status", "-z", "--no-renames"]` with `["diff", "--cached", "--name-status", "-z", "--no-renames", "--find-renames"]` (do not remove `--no-renames`, which `test/affected.gateAndMutation.test.ts:730` routes on). Only 18-GT3 fails across 426 tests in 24 files.
  2. **18-GB1** — `test/glob.test.ts`, inside `describe("matchesAny")`, directly after `:68` ("Unicode NFC and case-insensitive matching catch protected-path aliases").
     ```ts
       test("a decomposed pattern matches its path in either Unicode form", () => {
         expect(matchesAny(["café/**"], "café/rule.ts")).toBe(true);
         expect(matchesAny(["café/**"], "café/rule.ts")).toBe(true);
       });
     ```
     Red run: in `src/glob.ts:13`, replace `const normalizedPattern = pattern.normalize("NFC");` with `const normalizedPattern = pattern;`. Only 18-GB1 fails (19 of 20 pass).
  3. **18-GB3+4+5** — `test/glob.test.ts`, inside `describe("compileTicketBranch and parseTicketBranch")`, directly after `:128` ("parseTicketBranch extracts valid positive safe-integer tickets and rejects invalid refs").
     ```ts
       test("a parenthesis in a ticket template is literal, so the placeholders keep their group numbers", () => {
         const compiled = compileTicketBranch("fix(x)/{slug}-{nn}");
         expect(compiled).toEqual({ pattern: /^fix\(x\)\/([A-Za-z0-9._-]+)-(\d+)$/u, slugGroup: 1, nnGroup: 2 });
         expect(compiled && parseTicketBranch(compiled, "fix(x)/demo-03")).toEqual({ slug: "demo", number: 3 });
       });
     ```
     Red run: in `src/glob.ts:57`, replace `const escaped = escapeRegex(template);` with `const escaped = escapeRegex(template).replaceAll("\\(", "(").replaceAll("\\)", ")");`. Only 18-GB3+4+5 fails (19 of 20 pass).
  4. **18-FG8** — `test/merge-ready.test.ts`, **top level** directly after `:1191` ("the latest review decides by time, whatever order GitHub lists the reviews in").
     ```ts
     test("an approver's comment after their approval does not withdraw it", async () => {
       const forge = passingForge();
       forge.reviews = [
         ...forge.reviews,
         { id: 10, user: { login: APPROVER }, state: "COMMENTED", commit_id: H, submitted_at: "2026-12-04T12:00:00Z" },
       ];
       const result = await mergeReady(forge);
       expect(result.stderr).toBe("");
       expect(result.code).toBe(0);
     });
     ```
     Red run: in `src/forge.ts:48`, replace `const DECIDING = new Set(["APPROVED", "CHANGES_REQUESTED", "DISMISSED"]);` with `const DECIDING = new Set(["APPROVED", "CHANGES_REQUESTED", "DISMISSED", "COMMENTED"]);`. Only 18-FG8 fails (169 of 170 pass).
- **Lines that change:** 1 catch-only line (`src/forge.ts:271`, row 18-FG17) collapses to `} catch {}` on line 270 and holds no selected mutant (and `parseArray` binds no disposition). The four new tests add lines only in `test/git.test.ts`, `test/glob.test.ts` and `test/merge-ready.test.ts`.
- **Files to keep in place:** `src/forge.ts` (`WRK-010`) and all four ticket files (bound by the 33 dispositions below).
- **Dispositions (33 bound — matches ticket 18's list entry for entry; 12 newly reopened at `5f394bf7`):**
  - **D1–D11 (`src/diff.ts`, 11 entries — valid at `5f394bf7`, newly reopened by 18-DF1):** all bind `unifiedDiff` (lines 6–34: 5 temporal Timeout, 6 equivalent Survived). Deleting 18-DF1 leaves `unifiedDiff` byte-for-byte intact.
  - **D12–D22 (`src/git.ts`, 11 entries — already stale at `5f394bf7`):** PR #90 added `gitCommonDirectory` to `src/git.ts` at `847278be`, so D12–D22 are already reopened on `main` (not newly reopened by ticket 18); deleting 18-GT1–18-GT4 leaves their bound functions (`mergeParents`, `stagedEntries`, `parseObjectMap`, `parseMode`) byte-for-byte intact.
  - **D23 (`src/glob.ts`, 1 temporal entry — valid at `5f394bf7`, newly reopened by 18-GB1/2/3+4+5):** binds `toRegExp` (lines 25–50); deleting the prose comments leaves `toRegExp` byte-for-byte intact.
  - **D24–D27 (`src/forge.ts`, 4 entries — already stale at `0afa701c` and `5f394bf7`):** `splitHttpResponse` and `listSince`, unchanged by deletion.
  - **D28–D29 (`src/gates/protectedFields.ts`, 2 entries — already stale)** and **D30–D33 (`src/git.ts`, 4 entries — already stale via `.superman/ci/bootstrap.json`)**: already stale at `0afa701c` and `5f394bf7`.
  - No row modifies a line holding any dispositioned mutant. No test file changed binds a disposition.
- **Cross-ticket rows & shared test files:** no `src/` file of another ticket changes; `test/merge-ready.test.ts` is shared with ticket 17 at non-overlapping lines (`:1049` vs `:1191`).

### Ticket 19: mutation and quality files of `src/gates/`

- **Scope & blockers:** 107 prose comments in 9 listed files (`src/gates/cargoMutantsEngine.ts`, `src/gates/muexEngine.ts`, `src/gates/mutationEngine.ts`, `src/gates/mutationEngineRunner.ts`, `src/gates/mutationSelection.ts` and `src/gates/strykerEngine.ts` measure 0). Blocked by ticket 15 and this PR. Before starting ticket 19, check open PRs and claims touching `src/gates/stageMutation.ts` (its 18 rows in `stageMutation.ts` delete prose comments only and touch nothing in `superman.ratchet.json`).
- **Tests to add (1, covering 2 prose comments):**
  1. **19-SQ9+10** — `test/ci.template.test.ts`, **top level** directly after `:222` ("ciTemplate renders no YAML comments and the matrix platform lines"). Uses `profile()` and `ciTemplate`.
     ```ts
     test("ciTemplate's workflow holds the access a CI receipt declares: a read-only token, no persisted checkout credentials and no secret", () => {
       const rendered = ciTemplate(profile() as unknown as CiProfile);
       expect(rendered.match(/permissions:/gu)).toHaveLength(1);
       expect(rendered).toContain("\npermissions:\n  contents: read\nenv:\n");
       expect(rendered.match(/persist-credentials: false/gu)?.length).toBe(rendered.match(/actions\/checkout@/gu)?.length);
       expect(rendered).not.toContain("secrets.");
     });
     ```
     Red run: in `src/templates/ci.ts:694`, replace `"  contents: read",` with `"  contents: write",`. Only 19-SQ9+10 fails (126 of 127 pass in `ci.template`, 161 of 162 across `ci.template` + `init.complete`).
- **Lines that change:** 3 catch-only lines collapse to `} catch {}` under Biome 2.6.11 and hold no selected mutant: `src/gates/stageMutation.ts:1396` (19-SM11), `src/gates/stageQuality.ts:1595` (19-SQ12) and `src/gates/stageQuality.ts:1673` (19-SQ14). The new test adds lines only in `test/ci.template.test.ts`.
- **Files to keep in place:** `src/gates/mutationScope.ts` (`WRK-004`, from slice 1 — no second ADR is written; ticket 19 deletes its 12 prose comments and keeps the path and lexer loops intact), `src/gates/jscpd.ts` (`WRK-011`) and `src/gates/stageMutation.ts` (`WRK-012`).
- **Dispositions:** 0 (matches ticket 19's list; verified at `5f394bf7` on both `.file` and `.assumptions[]?.path`). `test/ci.template.test.ts` binds no disposition.
- **Cross-ticket rows:** no `src/` file of another ticket changes. `19-SQ9+10`'s red run temporarily breaks and restores `src/templates/ci.ts:694` (ticket 17's file). `19-SM3` cites `.superman/ci/mutation-budget.test.ts:30` (run by `node --test`).

### Ticket 20: remaining `src/gates/` files and `src/commands/`

- **Scope & blockers:** 116 prose comments in 16 listed files (13 more files under `src/gates/` measure 0, including `src/gates/g2Units.ts` added by PR #90). Blocked by ticket 15 and this PR.
- **Tests to add (7, covering 8 prose comments; 3 inside `describe`, 4 at top level):**
  1. **20-IN9** — `test/init.complete.test.ts`, **top level** directly after `:445` ("init spawns only its read-only Git queries and the one repo-local hooksPath write", ends at `:461`).
     ```ts
     test("init --force spawns the same read-only Git queries and one repo-local hooksPath write as init without it", async () => {
       const cwd = fixture();
       const calls: string[] = [];
       expect((await init(cwd, ["--force"], calls)).code).toBe(0);
       expect(calls).toEqual([
         "git rev-parse --show-toplevel",
         "git rev-parse --git-path hooks",
         "git config --global --get core.hooksPath",
         "git config --local --get core.hooksPath",
         "git config --worktree --get core.hooksPath",
         "git config --local --get core.hooksPath",
         "git config --worktree --get core.hooksPath",
         "git rev-parse --path-format=absolute --git-dir --git-common-dir",
         "git config --local core.hooksPath .superman/hooks",
       ]);
     });
     ```
     Red run: in `src/commands/init.ts:558`, replace `const hooksOff = await enableHooks(root, gitTarget);` with `const hooksOff = flags.force && !(await setLocalConfig(root, "core.hooksPath", HOOKS_PATH, gitTarget)) ? "x" : await enableHooks(root, gitTarget);`. Only 20-IN9 fails (35 of 36 pass).
  2. **20-PF7** — `test/protectedFields.test.ts`, inside `describe("protectedFieldChangesForRevisions")`, directly after `:533` ("fails closed on invalid RFC 6901 pointers, unsafe file paths, symlinks, invalid JSON, and case aliases", ends at `:720`).
     ```ts
       test("a protected-field file that is a submodule at the candidate fails closed as a non-regular file mode", async () => {
         const cwd = tmp();
         const submoduleHost = fakeHost(
           { "base:linked.json": { stdout: "{}" }, "head:linked.json": { stdout: "{}" } },
           undefined,
           { "base:linked.json": "100644", "head:linked.json": "160000" },
         );
         expect(
           await protectedFieldChangesForRevisions(
             cwd,
             "base",
             "head",
             [],
             [{ file: "linked.json", pointers: ["/k"] }],
             submoduleHost,
           ),
         ).toEqual([{ file: "linked.json", pointer: "/", reason: "non-regular file mode" }]);
       });
     ```
     Red run: in `src/gates/protectedFields.ts:18`, replace `const REGULAR_MODE = /^100(?:644|755)$/u;` with `const REGULAR_MODE = /^(?:100(?:644|755)|160000)$/u;`. Only 20-PF7 fails (30 of 31 pass).
  3. **20-SC2** — `test/scope.test.ts`, inside `describe("computeScope")`, directly after `:51` ("classifies source, test and protected files", ends at `:70`).
     ```ts
       test("a config that protects no path still protects the effective config, the lock, the hook adapter and its wrapper", () => {
         const scope = computeScope(
           [
             entry("M", "superman.config.json"),
             entry("M", "superman.lock.json"),
             entry("M", "lefthook.yml"),
             entry("M", ".superman/hooks/pre-commit"),
           ],
           config(),
           "main",
         );
         expect(scope.protectedPaths).toEqual([
           "superman.config.json",
           "superman.lock.json",
           "lefthook.yml",
           ".superman/hooks/pre-commit",
         ]);
       });
     ```
     Red run: in `src/gates/scope.ts:72`, replace `const protectedPatterns = [...BUILT_IN_PROTECTED, ...config.paths.protected];` with `const protectedPatterns = [...config.paths.protected];`. Only 20-SC2 fails (27 of 28 pass).
  4. **20-PC2** — `test/gate.precommit.test.ts`, **top level** directly after `:177` ("the first failing test command is the gate outcome") and before `:200`.
     ```ts
     test("when two test commands fail, the first one's output is the gate's report", async () => {
       const { cwd } = fixture({
         branch: "ticket/demo-01",
         gates: {
           typecheck: ["node", "tools/fake.mjs", "typecheck"],
           lint: ["node", "tools/fake.mjs", "lint"],
           lintStaged: ["node", "tools/fake.mjs", "lint", "--staged"],
           test: ["node", "-e", "process.stdout.write(['explicit', 'test'].join(' ')); process.exit(1)"],
           testRelated: ["node", "-e", "process.stdout.write(['related', 'test'].join(' ')); process.exit(1)"],
           knip: { enabled: false },
           jscpd: { enabled: false },
           archgate: { strict: false },
         },
       });
       mkdirSync(join(cwd, "test"), { recursive: true });
       writeFileSync(join(cwd, "test", "a.test.ts"), "export const t = 1;\n");
       writeFileSync(join(cwd, "src", "a.ts"), "export const a = 2;\n");
       stage(cwd, "test/a.test.ts");
       stage(cwd, "src/a.ts");
       const result = await preCommit(cwd, { host: nodeHost() });
       expect(result.code).toBe(1);
       expect(result.stderr).toContain("explicit test");
       expect(result.stderr).not.toContain("related test");
     });
     ```
     Red run: in `src/gates/preCommit.ts:145`, replace `return listOutcome(runs).decisive;` with `return listOutcome([...runs].reverse() as typeof runs).decisive;`. Only 20-PC2 fails.
  5. **20-PC7** — `test/gate.precommit.test.ts`, **top level** directly after `:200` ("a typecheck configured as a list runs every command and reports each failing one with its output") and before `:254` (if ticket 17's 17-RTL4 merged first after `:200`, place 20-PC7 directly after 17-RTL4).
     ```ts
     test("a failing typecheck does not hide a failing lint: both are reported and recorded", async () => {
       const { cwd } = fixture({
         branch: "ticket/demo-01",
         gates: {
           typecheck: ["node", "-e", "process.stdout.write(['TS2322', 'in core'].join(' ')); process.exit(1)"],
           lint: ["node", "tools/fake.mjs", "lint"],
           lintStaged: ["node", "-e", "process.stdout.write(['lint', 'finding'].join(' ')); process.exit(1)"],
           test: ["node", "tools/fake.mjs", "test"],
           testRelated: ["node", "tools/fake.mjs", "testRelated"],
           knip: { enabled: false },
           jscpd: { enabled: false },
           archgate: { strict: false },
         },
       });
       writeFileSync(join(cwd, "src", "a.ts"), "export const a = 2;\n");
       stage(cwd, "src/a.ts");
       const result = await preCommit(cwd, { host: nodeHost() });
       expect(result.code).toBe(1);
       expect(result.stderr).toContain("TS2322 in core");
       expect(result.stderr).toContain("lint finding");
       const failed = (receipt(cwd).results as { gate: string; status: string }[]).filter((r) => r.status === "fail");
       expect(failed.map((r) => r.gate)).toEqual(["G2 typecheck", "G10"]);
     });
     ```
     Red run: in `src/gates/preCommit.ts:679`, replace `const failed = checks.filter((check) => check.status === "fail");` with `const failed = checks.filter((check) => check.status === "fail").slice(0, 1);`. Only 20-PC7 fails.
  6. **20-IV2** — `test/gate.inventories.test.ts`, inside `describe("validatePolicyInventories — disk reader and bootstrap.json")`, directly after `:209` ("fails closed when root does not exist", ends at `:213`).
     ```ts
       it("fails closed when a policy file is missing from an existing root", () => {
         const files = validFixtureFiles();
         files.delete(".superman/ci/bootstrap.json");
         const root = writeFixtureTree(files);
         expect(validatePolicyInventories({ root })).toEqual({
           ok: false,
           errors: [".superman/ci/bootstrap.json: missing required policy declaration"],
         });
       });
     ```
     Red run: in `src/gates/inventories.ts:63`, replace the catch prose comment with `try { realpathSync(root); } catch { return undefined; } throw new Error("unreadable");`. Only 20-IV2 fails (18 of 19 pass).
  7. **20-RP3+4** — `test/gate.replay.test.ts`, **top level** directly after `:963` ("a typecheck configured as a list compiles base and candidate with every command: …", ends at `:1002`). Uses `replayWithTypecheck`.
     ```ts
     test("a typecheck configured as a list compiles the base with every command before the candidate's first command", async () => {
       const list = [
         ["pnpm", "exec", "tsrs", "--noEmit", "-p", "packages/core/tsconfig.json"],
         ["pnpm", "exec", "tsrs", "--noEmit", "-p", "packages/app/tsconfig.json"],
       ];
       const missing = {
         status: 2,
         stdout: "test/sym.test.ts(1,1): error TS2305: Module '\"../src/newMod.ts\"' has no exported member 'missingFn'.\n",
       };
       const clean = { status: 0, stdout: "" };
       const { result, tsrs } = await replayWithTypecheck(
         (call) => (call.args.includes("packages/core/tsconfig.json") ? clean : missing),
         clean,
         { typecheck: list },
       );
       expect(result.ok, result.reason).toBe(true);
       expect(result.behaviorReplay?.baseOutcome).toMatchObject({ classification: "missing-symbol" });
       expect(tsrs.map((call) => `${call.cwd?.split("/").at(-1)} ${call.args[call.args.indexOf("-p") + 1]}`)).toEqual([
         "base packages/core/tsconfig.json",
         "base packages/app/tsconfig.json",
         "candidate packages/core/tsconfig.json",
         "candidate packages/app/tsconfig.json",
       ]);
     });
     ```
     Red run: in `src/gates/replay.ts:460–461`, replace the two sequential `await compile(…)` lines with `const [baseTypes, candidateTypes] = await Promise.all([compile(ctx.basePath), compile(ctx.candidatePath)]);`. Only 20-RP3+4 fails (19 of 20 pass).
- **Lines that change:** 4 catch-only lines collapse to `} catch {}` under Biome 2.6.11 and hold no selected mutant: `src/gates/directGates.ts:653` (20-DG6), `src/gates/gateRunner.ts:426` (20-GR4), `src/gates/inventories.ts:63` (20-IV2) and `src/gates/replay.ts:368` (20-RP2). `src/gates/pathPolicy.ts:466` (20-PP3, empty `else if`) stays on two lines under Biome 2.6.11 with no modified line (do not invert line 465's condition). None of these five files binds a disposition. The seven new tests add lines only in six test files under `test/`.
- **Files to keep in place:** no new workaround ADR scopes ticket 20's files. Keep `src/commands/init.ts`, `src/gates/effectiveConfig.ts`, `src/gates/protectedFields.ts` and `src/gates/scope.ts` in place (bound by the 57 dispositions below).
- **Dispositions (57 bound — matches ticket 20's list entry for entry; 0 newly reopened at `5f394bf7`):** `src/commands/init.ts` (8), `src/gates/effectiveConfig.ts` (44), `src/gates/protectedFields.ts` (4) and `src/gates/scope.ts` (1). All 57 are already stale at `0afa701c` and `5f394bf7`, and no prose-comment deletion modifies any line or unit bound by a disposition. None of the six edited test files binds a disposition.
- **Cross-ticket rows & shared test files:** no `src/` file of another ticket changes; `test/gate.precommit.test.ts` is shared with ticket 17 after `:200` (see Ticket 17 above).

## Rows

Columns: the row id, the line where the prose comment starts at `5f394bf7` (with the lines a multi-line prose comment spans or each prose comment's line in a group), the prose comments the row covers, the first words, the class, the destination, and what the burn-down ticket does beyond deleting the prose comment.

### Ticket 16: `src/affected/` (145)

#### `src/affected/cli.ts` (2)

| Row | Line | # | First words | Class | Destination | Burn-down ticket |
|---|---|---|---|---|---|---|
| 16-CLI1 | 1 (1–5) | 1 | "Read-only `superman affected [--base <ref>] [--staged] [--json]` CLI command (spec §5.2, §5.7). Emits the…" | test (held) | `test/affected.process.test.ts:25` "superman affected --json runs read-only under real pinned Deno without wiping child git env" (no `--allow-write`); `test/affected.gateAndMutation.test.ts:335` "superman affected --json equals gate pre-pr --affected receipt affected block, and --staged matches gate pre-commit receipt" (`toEqual(receipt.affected)`). The citations are deleted | None |
| 16-CLI2 | 93 | 1 | "Executes read-only `superman affected [--base <ref>] [--staged] [--json]`." | restates | The function name and `AFFECTED_USAGE` say it | None |

#### `src/affected/compilerProjects.ts` (33)

| Row | Line | # | First words | Class | Destination | Burn-down ticket |
|---|---|---|---|---|---|---|
| 16-CP1 | 1 (1–9) | 1 | "Compiler evidence for configured typecheck projects (spec §5.7 "Verified typecheck scope", ADR 0010). A…" | test (held) | `test/changeAware.compilerProjects.test.ts:131` "the configured full typecheck must be one tsrs --noEmit -p command per declared project, so a narrowed run is a subset of its commands; anything else runs the full typecheck" (full typecheck exact); `test/changeAware.compilerProjects.test.ts:74` "a change to an independent project narrows to its own command; a changed project with a reference, a changed project another one references, or missing reference evidence runs the full typecheck" and `test/changeAware.compilerProjects.test.ts:208` "a compiler reference the config does not declare, or one naming no declared project, falls back to the full typecheck" (edges); `test/changeAware.compilerProjects.test.ts:357` "tracked outputs of any declared project, in its outDir, declarationDir, outFile or tsBuildInfoFile, are not proof, so the full typecheck runs", `test/changeAware.compilerProjects.test.ts:465` "declarations any declared project would emit beside its sources, and build info there, are outputs when tracked, so the full typecheck runs", `test/changeAware.compilerProjects.test.ts:490` "outputs an earlier build or typecheck of any declared project left in the working tree, untracked or ignored, are not proof, so the full typecheck runs" (outputs); `test/changeAware.compilerProjects.test.ts:789` "a changed file another project's include or files could compile, outside that project's match and inputs, runs the full typecheck"; `test/changeAware.compilerProjects.test.ts:543` "a workspace package linked into any node_modules a declared project resolves through is an edge with no reference and no TS6307, so the full typecheck runs", `test/changeAware.compilerProjects.test.ts:604` "a local package any lockfile or package.json declares may be linked or copied at any depth of node_modules, so the full typecheck runs", `test/changeAware.compilerProjects.test.ts:669` "a symlink where any declared project reads sources, its root or a declared input outside it, is an edge the compiler follows with no reference and no TS6307, so the full typecheck runs" (working-tree edges). The "André, 2026-12-12" citation is deleted (C42; `spec/superman-v0-harvest-findings` writes the three rules into v0 spec §5.7) | None |
| 16-CP2 | 25 | 1 | "Why narrowing is refused, or undefined when the compiler evidence holds." | restates | The type `Refusal` and its use say it | None |
| 16-CP3 | 32 | 1 | "A project's own tsconfig first, then every tsconfig it extends by relative path." | restates | `loadChain` pushes `path` first and `ownConfig` reads `chain[0]`; the relative-path refusal is held by `test/changeAware.compilerProjects.test.ts:259` "an ambient compiler input outside the project root must be a declared input, or the full typecheck runs" (message at line 296) | None |
| 16-CP4 | 35 | 1 | "The candidate's tracked files and the working tree a narrowed typecheck compiles in." | restates | The type `Checkout` and its fields say it | None |
| 16-CP5 | 38 | 1 | "A place a declared project emits files: the directory to list, and which files…" | restates | The type `OutputRule` and its fields say it | None |
| 16-CP6 | 41 | 1 | "Files the compiler never emits, so even a composite project imports them with no…" | test (held) | `test/changeAware.compilerProjects.test.ts:197` "a composite project still imports declaration and JSON files with no reference, so changing one runs the full typecheck" | None |
| 16-CP7 | 46 | 1 | "Options naming a directory that receives emitted files." | restates | The constant's name and values say it | None |
| 16-CP8 | 49 | 1 | "Options naming one emitted file; an `outFile`'s declarations and build info are named after…" | test (held) | `test/changeAware.compilerProjects.test.ts:357` "tracked outputs of any declared project, in its outDir, declarationDir, outFile or tsBuildInfoFile, are not proof, so the full typecheck runs" (row at line 374: `out/bundle.js` gives `out/bundle.d.ts`) | None |
| 16-CP9 | 52 | 1 | "Each source extension and the declaration the compiler emits beside it." | restates | The constant's name and pairs say it | None |
| 16-CP10 | 60 | 1 | "TypeScript's template for the directory of the config being compiled, at the start of…" | test (held) | `test/changeAware.compilerProjects.test.ts:394` "a tsconfig a project extends by relative path is verified as the project's own: its path inputs, its outputs and its composite setting" (lines 416 and 446–462) | None |
| 16-CP11 | 65 | 1 | "What a project's command may start with: nothing, or the `pnpm exec` launcher superman's…" | test (held) | `test/changeAware.compilerProjects.test.ts:131` "the configured full typecheck must be one tsrs --noEmit -p command per declared project, so a narrowed run is a subset of its commands; anything else runs the full typecheck" (lines 159–193) | None |
| 16-CP12 | 72 | 1 | "A `-p`/`--project` or reference path names a tsconfig file or the directory holding `tsconfig.json`." | test (held) | `test/changeAware.compilerProjects.test.ts:226` "a project argv naming its tsconfig's directory narrows; an unreadable tsconfig, or one that is not strict JSON, falls back to the full typecheck" | None |
| 16-CP13 | 81 | 1 | "Unparseable JSON is not an object." | test (held) | `test/changeAware.compilerProjects.test.ts:226` "a project argv naming its tsconfig's directory narrows; an unreadable tsconfig, or one that is not strict JSON, falls back to the full typecheck" (lines 245–256, "is not a strict JSON object"). The prose comment is the catch block's only content: commit `13951e6c` put it there in place of `return undefined` to remove an equivalent BlockStatement mutant | Leaves `} catch {}` (no selected mutant; do not restore `return undefined`) |
| 16-CP14 | 89 | 1 | "A path `file` names, from the repository root; `${configDir}` is the compiled project's own…" | test (held) | `test/changeAware.compilerProjects.test.ts:394` "a tsconfig a project extends by relative path is verified as the project's own: its path inputs, its outputs and its composite setting" (`${configDir}` and relative paths, lines 446–462) | None |
| 16-CP15 | 96 (96–99) | 1 | "Reads `path` and every tsconfig it extends into `chain`. A Set visits each path…" | workaround | `.archgate/adrs/WRK-007-affected-bounded-walks.md` (scope `src/affected/**`, C38, C39): the `Set` worklist at lines 101–112. The cycle is held by `test/changeAware.compilerProjects.test.ts:394` "a tsconfig a project extends by relative path is verified as the project's own: its path inputs, its outputs and its composite setting" (`cyclic`, lines 409–410); "a package config is not read" by `test/changeAware.compilerProjects.test.ts:259` "an ambient compiler input outside the project root must be a declared input, or the full typecheck runs" (line 296) | None |
| 16-CP16 | 118 (118–123) | 1 | "The tsconfig a project's command compiles, when the command is exactly `tsrs --noEmit -p\|--project…" | test (held) | `test/changeAware.compilerProjects.test.ts:131` "the configured full typecheck must be one tsrs --noEmit -p command per declared project, so a narrowed run is a subset of its commands; anything else runs the full typecheck" (list at lines 172–193: `--composite false`, `--build`, a second `--project`, `-b`). The tsrs 0.20.1 facts stay in that test's prose comments until the `test/` round (C41); the citation is deleted (C42; `spec/superman-v0-harvest-findings` updates v0 spec §5.7) | None |
| 16-CP17 | 152 | 1 | "Path-valued compiler inputs as `[key, resolved path]`; an absolute path stays as written." | test (held) | `test/changeAware.compilerProjects.test.ts:838` "edge cases of compiler evidence: a reference without a path, absolute inputs and root spelling" (line 850, `/opt/shared/**/*.ts`) | None |
| 16-CP18 | 172 | 1 | "Every path-valued compiler input of a project's config chain, with the config and option…" | restates | The function's name and body say it | None |
| 16-CP19 | 180 | 1 | "A project's root, from the repository root, without a trailing slash." | test (held) | `test/changeAware.compilerProjects.test.ts:838` "edge cases of compiler evidence: a reference without a path, absolute inputs and root spelling" (`spelledRoot`, `./packages/util/`) | None |
| 16-CP20 | 185 | 1 | "A project's compiler inputs outside its root." | restates | The function's name and body say it | None |
| 16-CP21 | 191 | 1 | "Wildcards a tsconfig include may hold (`*`, `**`, `?`); every other character is read…" | restates | The constant's name and value say it | None |
| 16-CP22 | 194 | 1 | "The directory a compiler input reads from: above its last segment and above every…" | test (held) | `test/changeAware.compilerProjects.test.ts:669` "a symlink where any declared project reads sources, its root or a declared input outside it, is an edge the compiler follows with no reference and no TS6307, so the full typecheck runs" (the shared cases at lines 721–752 and `elsewhere`) | None |
| 16-CP23 | 209 (209–213) | 1 | "A project is selected by its match and inputs, but compiles what its include…" | test (held) | `test/changeAware.compilerProjects.test.ts:789` "a changed file another project's include or files could compile, outside that project's match and inputs, runs the full typecheck" (`{include:["src","test"]}`, `files` and `{}`) | None |
| 16-CP24 | 237 | 1 | "A build info file, or the declaration the compiler emits beside a tracked source." | test (held) | `test/changeAware.compilerProjects.test.ts:465` "declarations any declared project would emit beside its sources, and build info there, are outputs when tracked, so the full typecheck runs" | None |
| 16-CP25 | 248 (248–251) | 1 | "Where a declared project emits files: every output option in its config chain, overridden…" | test (missing) | "each directory holding its tracked files" is held by `test/changeAware.compilerProjects.test.ts:465` "declarations any declared project would emit beside its sources, and build info there, are outputs when tracked, so the full typecheck runs"; "every output option in its config chain, overridden or not" is held by no test: under the break for 16-CP25 (see Ticket 16, *Tests to add*) all 18 tests of the file pass, and so do those of `affected.gateAndMutation`, `affected.killers`, `affected.providersAndTypecheck` and `changeAware.scopePlan` | First adds test 16-CP25 (see Ticket 16, *Tests to add*) |
| 16-CP26 | 278 (278–282) | 1 | "Emitted declarations and build info are not evidence of a project's current sources: a…" | test (held) | `test/changeAware.compilerProjects.test.ts:357` "tracked outputs of any declared project, in its outDir, declarationDir, outFile or tsBuildInfoFile, are not proof, so the full typecheck runs", `test/changeAware.compilerProjects.test.ts:465` "declarations any declared project would emit beside its sources, and build info there, are outputs when tracked, so the full typecheck runs", `test/changeAware.compilerProjects.test.ts:490` "outputs an earlier build or typecheck of any declared project left in the working tree, untracked or ignored, are not proof, so the full typecheck runs". The citation is deleted (C42; `spec/superman-v0-harvest-findings` updates v0 spec §5.7) | None |
| 16-CP27 | 304 | 1 | "The tsconfig each of `file`'s project references names, or why one names none." | restates | The function's name says it; "a reference without a path" is held by `test/changeAware.compilerProjects.test.ts:838` "edge cases of compiler evidence: a reference without a path, absolute inputs and root spelling" | None |
| 16-CP28 | 335 (335–338) | 1 | "A narrowed typecheck compiles each changed project alone under its own config, so a…" | test (held) | `test/changeAware.compilerProjects.test.ts:74` "a change to an independent project narrows to its own command; a changed project with a reference, a changed project another one references, or missing reference evidence runs the full typecheck". The citation is deleted (C42; `spec/superman-v0-harvest-findings` updates v0 spec §5.7) | None |
| 16-CP29 | 356 (356–360) | 1 | "A composite project's compiler refuses a source file outside its own file list (TS6307),…" | test (missing) | The TS6307 sentence is held by `test/changeAware.compilerProjects.test.ts:105` "a project that is not composite may import another project's sources with no reference anywhere, so a change there runs the full typecheck" and `test/changeAware.compilerProjects.test.ts:394` "a tsconfig a project extends by relative path is verified as the project's own: its path inputs, its outputs and its composite setting" (`overridden`); "every `composite` in the extends chain must be true" only for a `false` in the project's own config: under the break for 16-CP29 (see Ticket 16, *Tests to add*) all 18 tests of the file pass | First adds test 16-CP29 (see Ticket 16, *Tests to add*) |
| 16-CP30 | 369 (369–372) | 1 | "A narrowed typecheck runs the changed projects' own commands from the configured full typecheck,…" | test (held) | `test/changeAware.compilerProjects.test.ts:131` "the configured full typecheck must be one tsrs --noEmit -p command per declared project, so a narrowed run is a subset of its commands; anything else runs the full typecheck" | None |
| 16-CP31 | 390 | 1 | "Verifies every declared project edge against the projects' compiler configs at the candidate revision." | restates | The function's name and signature say it | None |
| 16-CP32 | 394 | 1 | "The configured full typecheck, one argv per command." | restates | The parameter's name and type say it | None |
| 16-CP33 | 426 | 1 | "Where the projects read sources: each root, and the directory of each declared input…" | restates | The refusal message at `src/affected/workingTree.ts:93` and the title of `test/changeAware.compilerProjects.test.ts:669` "a symlink where any declared project reads sources, its root or a declared input outside it, is an edge the compiler follows with no reference and no TS6307, so the full typecheck runs" carry it | None |

#### `src/affected/elixir.ts` (5)

| Row | Line | # | First words | Class | Destination | Burn-down ticket |
|---|---|---|---|---|---|---|
| 16-EX1 | 1 (1–17) | 1 | "Elixir affected provider (Ticket 16, ADR 0010, spec §5.7). Detects Elixir repositories by root…" | test (held) | `test/affected.elixir.unit.test.ts:133` "detect checks root mix.exs in candidateFiles or baseFiles" (detect); `test/affected.elixir.test.ts:218` "fake mix replaying recorded Elixir 1.20.5 graph selects complete affected app + in_umbrella reverse dependent and runs process-mediated tests (including --staged)" (in_umbrella reverse dependent, staged); `test/affected.elixir.unit.test.ts:526` "handles deletions, renames, base-only in_umbrella edges, deleted umbrella apps, cycles, and plain *_test.exs non-propagation" (base-only edges); `test/affected.elixir.test.ts:370` "missing, unsupported, or incomplete graph evidence selects all required targets and never conventional-name test files" (missing evidence); `test/affected.elixir.test.ts:397` "unverified typecheck argv (e.g. mix dialyzer) keeps verified test selection and falls back to whole-repo typecheck command"; `test/affected.elixir.test.ts:411` "Elixir < 1.19 degrades to app-level selection with precision: 'package' without invoking mix xref graph" (below 1.19, `precision: "package"`); `test/affected.elixir.test.ts:498` "unknown root file and --stale refusal behave conservatively" (`--stale`); `test/affected.elixir.unit.test.ts:1427` "review findings: lexical masking, strict mix.exs validation, fail-closed base/xref, rootGlobals heuristic, and nits" (lines 1739–1740, `--failed` and `--dry-run`). The citations are deleted | None |
| 16-EX2 | 85 | 1 | "Parses the `Elixir X.Y.Z` line from `elixir --version` output." | restates | The function's name says it; held by `test/affected.elixir.unit.test.ts:94` "parses Elixir versions including prerelease and enforces the >= 1.19 boundary" | None |
| 16-EX3 | 97 | 1 | "`mix xref graph --format json` was introduced in Elixir 1.19.0." | test (held) | `test/affected.elixir.unit.test.ts:94` "parses Elixir versions including prerelease and enforces the >= 1.19 boundary" (lines 123–128) | None |
| 16-EX4 | 530 (530–533) | 1 | "The one configured typecheck argv, or `undefined` when the config lists several argvs (one…" | test (held) | `test/affected.elixir.unit.test.ts:623` "handles tool failures, argv validation edge cases, non-Elixir touches, UNBORN base, staged fallback, and single-app edge cases" (scenario 6b, lines 726–741) | None |
| 16-EX5 | 993 | 1 | "Creates the built-in Elixir affected provider (`id: "elixir"`)." | restates | The function's name and return say it | None |

#### `src/affected/elixirMix.ts` (6)

| Row | Line | # | First words | Class | Destination | Burn-down ticket |
|---|---|---|---|---|---|---|
| 16-EM1 | 1 (1–9) | 1 | "Conservative Elixir `mix.exs` lexical normalizer and manifest parser (Ticket 16). Masks comments, heredocs, strings,…" | test (held) | `test/affected.elixir.unit.test.ts:144` "strips Elixir comments outside strings/escapes, parses quoted atoms, nested braces, and ignores in_umbrella: false"; `test/affected.elixir.unit.test.ts:219` "rejects malformed root/app mix.exs, dynamic options, duplicate apps, unknown deps, and missing blobs conservatively"; `test/affected.elixir.unit.test.ts:1427` "review findings: lexical masking, strict mix.exs validation, fail-closed base/xref, rootGlobals heuristic, and nits"; `test/affected.elixir.unit.test.ts:2356` "round-2 hardening (B1–B5, NB1–NB3): UTF-16 indexing, sigils/interp, argv/path injection, atom/dup/escape, case/path guards, proto/tuple/single-app" | None |
| 16-EM2 | 18 | 1 | "Validates one relative path segment against empty/traversal segments, leading flags, and ExUnit `:line` filters." | test (held) | `test/affected.elixir.unit.test.ts:2356` "round-2 hardening (B1–B5, NB1–NB3): UTF-16 indexing, sigils/interp, argv/path injection, atom/dup/escape, case/path guards, proto/tuple/single-app" (cases at lines 2559, 2568 and 2579); `test/affected.elixir.unit.test.ts:219` "rejects malformed root/app mix.exs, dynamic options, duplicate apps, unknown deps, and missing blobs conservatively" (lines 242–258) | None |
| 16-EM3 | 167 | 1 | "Lexes Elixir source using exact UTF-16 code-unit offsets, stripping comments and masking literals." | test (held) | `test/affected.elixir.unit.test.ts:2356` "round-2 hardening (B1–B5, NB1–NB3): UTF-16 indexing, sigils/interp, argv/path injection, atom/dup/escape, case/path guards, proto/tuple/single-app" (UTF-16 indexing) | None |
| 16-EM4 | 223 | 1 | "Extracts a unique static `app: :atom` declaration from lexed `mix.exs`, failing closed on duplicates." | test (held) | `test/affected.elixir.unit.test.ts:2356` "round-2 hardening (B1–B5, NB1–NB3): UTF-16 indexing, sigils/interp, argv/path injection, atom/dup/escape, case/path guards, proto/tuple/single-app" ("duplicate app: :<atom> in child", line 2742) | None |
| 16-EM5 | 468 | 1 | "Parses optional `apps_path:` from lexed root `mix.exs`, rejecting atom-tuple, duplicate, or dynamic forms." | test (held) | `test/affected.elixir.unit.test.ts:2356` "round-2 hardening (B1–B5, NB1–NB3): UTF-16 indexing, sigils/interp, argv/path injection, atom/dup/escape, case/path guards, proto/tuple/single-app" (lines 2680–2684, 2715 and 2775); `test/affected.elixir.unit.test.ts:219` "rejects malformed root/app mix.exs, dynamic options, duplicate apps, unknown deps, and missing blobs conservatively" (line 237) | None |
| 16-EM6 | 484 | 1 | "Parses and conservatively validates one app's `mix.exs` manifest." | restates | The function's name and return say it | None |

#### `src/affected/forceFull.ts` (14)

| Row | Line | # | First words | Class | Destination | Burn-down ticket |
|---|---|---|---|---|---|---|
| 16-FF1 | 1 (1–5) | 1 | "Built-in force-full trigger classification, ignore precedence, and runtime asset protection for the shared change…" | restates | It lists the module's exports, whose rows below carry the behaviors | None |
| 16-FF2 | 12 | 1 | "Default documentation ignores. Never emits blanket `**\/*.md`." | test (held) | `test/affected.changeModel.test.ts:308` "AC 3: protected/global/unclaimed-skill win over doc ignores, plain docs ignore cleanly, and blanket **/*.md is not emitted"; `test/affected.killers.test.ts:155` "isIgnorableDocumentation honors declaredAssets, rule runtimeAssets/nonImportInputs, links, forceFull, case aliases, blanket markdown defense, and empty ignore" | None |
| 16-FF3 | 15 | 1 | "§5.10 deno runtime, launch, config, lock, import-map, declaration, capability, env, compile, denort and build…" | restates | The constant's name and patterns say it | None |
| 16-FF4 | 44 | 1 | "Detected-language lockfiles and toolchain version pins (spec §5.7)." | restates | The constant's name and patterns say it | None |
| 16-FF5 | 71 | 1 | "Root build, workspace, and compiler configuration inputs (spec §5.7)." | restates | The constant's name and patterns say it | None |
| 16-FF6 | 102 | 1 | "Provider configuration files that alter the whole workspace graph (spec §5.7)." | restates | The constant's name and patterns say it | None |
| 16-FF7 | 105 | 1 | "Built-in protected policy inputs (spec §5.3, §5.7)." | restates | The constant's name and patterns say it | None |
| 16-FF8 | 159 | 1 | "Code-unit string comparator for locale-independent byte-stable sorting." | test (held) | `test/affected.monorepo.unit.test.ts:3657` "B1: case-variant Nx.json / Turbo.json read exact matched blob, unreadable config fails closed, and dual turbo.json+turbo.jsonc rejects" (line 3732 expects `NX.JSON, nx.json`, code-unit order); `test/affected.python.unit.test.ts:2035` "Wave 1 hardening: translateFnmatch handles astral Unicode characters before and inside character classes" (line 2059, an astral character). Checked by a break: `return left.localeCompare(right);` fails 6 tests in `affected.monorepo.unit`, `affected.python.unit` and the Haskell parser tests. A rename was rejected: 131 call sites in 18 files | None |
| 16-FF9 | 169 | 1 | "Expands each changed file into both old and new paths so base + candidate…" | test (held) | `test/affected.providersAndTypecheck.test.ts:43` "a deleted file and a renamed file appear with status D/R and select targets owning the old paths, including via --staged"; `test/affected.killers.test.ts:690` "expandChangedPaths, glob provider sorting/links/cli-process exclusions, and detect()" | None |
| 16-FF10 | 202 | 1 | "Classifies a single repository path into its highest-specificity force-full trigger, if any." | restates | The function's name and return type say it | None |
| 16-FF11 | 238 | 1 | "Collects force-full triggers across changed files (including renamed old paths)." | test (held) | `test/affected.unit.test.ts:70` "knowledge exceptions allow only Markdown, while protectedFields, custom policy dirs, path traversal, and case-insensitive globs force full" (lines 159–161, a renamed file whose old path was protected) | None |
| 16-FF12+13 | 255, 290 | 2 | "Checks whether a path is a declared runtime asset or packaged skill that doc…" | test (held) | `test/affected.killers.test.ts:155` "isIgnorableDocumentation honors declaredAssets, rule runtimeAssets/nonImportInputs, links, forceFull, case aliases, blanket markdown defense, and empty ignore"; `test/affected.changeModel.test.ts:308` "AC 3: protected/global/unclaimed-skill win over doc ignores, plain docs ignore cleanly, and blanket **/*.md is not emitted" | None |
| 16-FF14 | 305 | 1 | "Deterministic deduplication and ordering of force-full triggers into a `ForceFullRecord`." | test (held) | `test/affected.unit.test.ts:172` "buildForceFullRecord deduplicates and sorts deterministically by group precedence, file, provider, and reason"; `test/affected.killers.test.ts:198` "buildForceFullRecord deduplicates with optional file/provider and orders strictly by rank, file, provider, reason" | None |

#### `src/affected/gitDiff.ts` (3)

| Row | Line | # | First words | Class | Destination | Burn-down ticket |
|---|---|---|---|---|---|---|
| 16-GD1 | 1 (1–5) | 1 | "Read-only Git inspection for the shared change model: H/B/M separation, rename/delete-aware `--name-status -z -M`…" | test (held) | `test/affected.gateAndMutation.test.ts:243` "PR H/B/M separation (real git): branch diffs use PR head H, NOT GITHUB_SHA=M, and affected --json equals receipt.affected" (H/B/M); `test/affected.unit.test.ts:272` "collectStagedDiff and collectBranchDiff fail closed on git errors instead of returning empty arrays or falling back from M to H" (fail closed, no fallback from M to H); `test/affected.unit.test.ts:196` "parses renames, copies, deletions, additions, modifications, type changes, and sorts deterministically"; `test/affected.changeModel.test.ts:113` "AC 1/2/3/4 real-git integration: glob baseline, human summary, flags, protected, unclaimed, runtime Markdown, failing providers, and shallow clone" (shallow clone); `test/affected.killers.test.ts:323` "collectStagedDiff verifies snapshotHash OID sensitivity, path sorting, ENOENT handling, readContent/readBlob, and error formatting" (snapshotHash). The citations are deleted | None |
| 16-GD2 | 55 | 1 | "Parses `git diff --name-status -z -M` output preserving rename old paths and deletions." | test (held) | `test/affected.unit.test.ts:196` "parses renames, copies, deletions, additions, modifications, type changes, and sorts deterministically" | None |
| 16-GD3 | 258 | 1 | "Extracts a branch name from GitHub ref env vars without letting tags spoof branches." | test (held) | `test/affected.killers.test.ts:405` "collectBranchDiff covers HEAD error, PR event payloads, branch precedence, baseBranchPush, whitespace merge-base, and ls-tree count" (rows at lines 597–640, the tag-push spoofing guard) | None |

#### `src/affected/model.ts` (3)

| Row | Line | # | First words | Class | Destination | Burn-down ticket |
|---|---|---|---|---|---|---|
| 16-MD1 | 1 (1–5) | 1 | "Shared change-model orchestrator (GLOSSARY.md, ADR 0010, ADR 0016, spec §5.5, §5.7, §5.10). Produces the…" | test (held) | `test/affected.gateAndMutation.test.ts:335` "superman affected --json equals gate pre-pr --affected receipt affected block, and --staged matches gate pre-commit receipt". **Change model** is already in `GLOSSARY.md`; the citations are deleted | None |
| 16-MD2 | 613 | 1 | "Pure change-model evaluator given resolved Git diff, config, and providers." | restates | The function's name and options type say it | None |
| 16-MD3 | 646 | 1 | "Resolves the Git diff and computes the `AffectedReceiptBlock` for a repository." | restates | The function's name and return type say it | None |

#### `src/affected/monorepoShared.ts` (13)

| Row | Line | # | First words | Class | Destination | Burn-down ticket |
|---|---|---|---|---|---|---|
| 16-MS1 | 1 (1–7) | 1 | "Shared monorepo provider core (Ticket 15, ADR 0010, spec §5.4–5.7): native project/package graph validation,…" | workaround | `.archgate/adrs/WRK-007-affected-bounded-walks.md` (scope `src/affected/**`, C38, C39): "bounded reverse-dependent transitive closure (zero `while` loops)", the `byId.forEach` closures at lines 458–472 and 479–489. The rest lists the module's parts: the cycle is held by `test/affected.monorepo.unit.test.ts:305` "evaluateMonorepoGraph covers diamond+cycle closure, deletes/renames, extraInputs/runtimeAssets/nonImportInputs, config fallbacks, over-selection, and typecheck unavailable", SUP-008 by `test/affected.monorepo.unit.test.ts:2342` "Finding 2: isForbiddenMonorepoRunnerArgv blocks all 16 reproduced SUP-008 bypasses while permitting non-monorepo tools". The citations are deleted | None |
| 16-MS2 | 100 | 1 | "Collects deduplicated, code-unit sorted repo-relative paths across changes, deletes, and renames." | restates | The function's name and body say it; held by `test/affected.monorepo.unit.test.ts:152` "uniqueChangedPaths, hasRepoFile, isSafeGitRevision, isUnderProjectRoot, and parseJsonStrict edge cases" | None |
| 16-MS3 | 105 | 1 | "Returns exact sorted candidate paths matching any of the given repo-relative filenames (case-insensitively)." | restates | `toLowerCase` in the body says it; held by `test/affected.monorepo.unit.test.ts:152` "uniqueChangedPaths, hasRepoFile, isSafeGitRevision, isUnderProjectRoot, and parseJsonStrict edge cases" (`.MOON/Workspace.YML`) | None |
| 16-MS4 | 116 | 1 | "Checks whether the evaluated candidate file list contains any of the specified root config…" | restates | The function's name and body say it | None |
| 16-MS5 | 121 | 1 | "Rejects glob syntax outside `src/glob.ts`'s `*`/`**`/`?` subset so patterns never silently under-match." | test (held) | `test/affected.monorepo.unit.test.ts:3860` "B2: rejects unsupported glob syntax, bare {workspaceRoot}, {projectRoot}/.. traversal, and nx.json extends". It names `src/glob.ts` (ticket 18's file), which does not change | None |
| 16-MS6 | 128 | 1 | "Validates a git revision argument before passing it to `nx` or `turbo` CLI queries." | test (held) | `test/affected.monorepo.unit.test.ts:152` "uniqueChangedPaths, hasRepoFile, isSafeGitRevision, isUnderProjectRoot, and parseJsonStrict edge cases"; `test/affected.monorepo.unit.test.ts:4061` "B4: parseTurboTask rejects root/escaping/absolute/empty inputs and isSafeGitRevision rejects '..' and braces" | None |
| 16-MS7 | 136 | 1 | "Parses tool JSON strictly and fails closed on empty or malformed output." | restates | The function's name and messages say it; held by `test/affected.monorepo.unit.test.ts:152` "uniqueChangedPaths, hasRepoFile, isSafeGitRevision, isUnderProjectRoot, and parseJsonStrict edge cases" | None |
| 16-MS8 | 147 | 1 | "Executes a monorepo query tool through `src/exec.ts` with explicit env and `provider-missing:<id>` mapping." | test (held) | `test/affected.monorepo.unit.test.ts:204` "runMonorepoTool handles ENOENT, exit 127, other exec errors, non-zero exits, stderr fallback, allowNonZero, and signal status" | None |
| 16-MS9 | 176 | 1 | "Validates a repo-relative path or pattern; rejects empty, root-claiming `.`, absolute, or traversal paths." | test (held) | `test/affected.monorepo.unit.test.ts:449` "evaluateMonorepoGraph fails closed on all invalid graph, ownership, and SUP-008 invariants" (lines 503–519: `C:\abs`, `.`, `..`, `/abs/root`); `test/affected.monorepo.unit.test.ts:4061` "B4: parseTurboTask rejects root/escaping/absolute/empty inputs and isSafeGitRevision rejects '..' and braces" | None |
| 16-MS10 | 188 | 1 | "Validates a repo-relative project root; rejects empty, root-claiming `.`, absolute, or traversal paths." | restates | It repeats 16-MS9 for the one caller; held by `test/affected.monorepo.unit.test.ts:449` "evaluateMonorepoGraph fails closed on all invalid graph, ownership, and SUP-008 invariants" | None |
| 16-MS11 | 193 | 1 | "Returns true when a repo-relative path lies strictly inside a validated project root." | restates | The body says it. "Strictly" is wrong: the body and `test/affected.monorepo.unit.test.ts:152` "uniqueChangedPaths, hasRepoFile, isSafeGitRevision, isUnderProjectRoot, and parseJsonStrict edge cases" (line 172) accept the root itself | None |
| 16-MS12 | 351 | 1 | "Refuses configured test/typecheck commands that resolve to moon/Nx/Turborepo binaries (SUP-008)." | test (held) | `test/affected.monorepo.unit.test.ts:181` "isForbiddenMonorepoRunnerArgv handles launchers, paths, flags, Windows extensions, and allowed commands"; `test/affected.monorepo.unit.test.ts:2342` "Finding 2: isForbiddenMonorepoRunnerArgv blocks all 16 reproduced SUP-008 bypasses while permitting non-monorepo tools"; `test/affected.monorepo.unit.test.ts:3971` "B3: SUP-008 runner refusal blocks filter/workspace/unset/chdir flags, corepack, yarn workspace, env -S, and versioned/scoped CLI packages" | None |
| 16-MS13 | 564 | 1 | "Verifies a native monorepo graph and produces conservative `ProviderOutput` or throws fail-closed." | test (held) | `test/affected.monorepo.unit.test.ts:449` "evaluateMonorepoGraph fails closed on all invalid graph, ownership, and SUP-008 invariants"; `test/affected.monorepo.unit.test.ts:305` "evaluateMonorepoGraph covers diamond+cycle closure, deletes/renames, extraInputs/runtimeAssets/nonImportInputs, config fallbacks, over-selection, and typecheck unavailable" | None |

#### `src/affected/moonProvider.ts` (2)

| Row | Line | # | First words | Class | Destination | Burn-down ticket |
|---|---|---|---|---|---|---|
| 16-MO1 | 1 (1–7) | 1 | "moon monorepo affected provider (Ticket 15, ADR 0010, spec §5.4–5.7). Recorded against `moon 2.4.3`:…" | test (held) | `test/affected.monorepo.test.ts:235` "moon 2.4.3: replays project-graph + stdin query projects --affected, v2 query affected fallback, and --staged"; `MOON_RECORDED_VERSION` names the version. The citations are deleted | None |
| 16-MO2 | 204 | 1 | "Creates the built-in `moon` monorepo provider (recorded against moon 2.4.3)." | restates | `MOON_RECORDED_VERSION` and the function's name say it | None |

#### `src/affected/mutationConsumer.ts` (3)

| Row | Line | # | First words | Class | Destination | Burn-down ticket |
|---|---|---|---|---|---|---|
| 16-MC1 | 1 (1–7) | 1 | "G6 mutation consumer on top of the shared change model (Ticket 12 AC 13,…" | test (held) | `test/affected.gateAndMutation.test.ts:955` "retains product and operational enforcement inputs, preserves base/candidate vs new populations, requires proof for function narrowing, and stays fresh"; `test/affected.unit.test.ts:920` "selectMutationFromChangeModel broadens on ALL forceFull groups & secondary triggers, treats .gitignore as broadening, and follows deleted/renamed reverse dependents". The citations are deleted | None |
| 16-MC2 | 33 | 1 | "Why the caller already measures the whole scope (G6's ratchet tightening); it broadens like…" | test (held) | `test/gate.ciParity.test.ts:3699` "B7: stageMutation policy-include edge cases, ratchet validation matrix, changed-hunks new files, and tightening failure/pass paths" (lines 4274–4302: `ratchet-tightening` broadens to mode `full`) | None |
| 16-MC3 | 298 | 1 | "Projects the shared `AffectedReceiptBlock` into G6's fresh mutation scope without recomputing git diffs." | restates | The function's name and parameters say it | None |

#### `src/affected/nxProvider.ts` (2)

| Row | Line | # | First words | Class | Destination | Burn-down ticket |
|---|---|---|---|---|---|---|
| 16-NX1 | 1 (1–7) | 1 | "Nx monorepo affected provider (Ticket 15, ADR 0010, spec §5.4–5.7). Recorded against `nx 24.1.1`:…" | test (held) | `test/affected.monorepo.test.ts:363` "nx 24.1.1: replays show projects --affected + graph --file with CI/NX_DAEMON/NX_INTERACTIVE env"; `test/affected.monorepo.unit.test.ts:1815` "nxProvider: distinct dependency vs implicitDependency enforcement, missing nodes/deps individually, string vs object namedInputs, and tempDir cleanup" (temporary directory cleanup); `NX_RECORDED_VERSION` names the version. The citations are deleted | None |
| 16-NX2 | 253 | 1 | "Creates the built-in `nx` monorepo provider (recorded against nx 24.1.1)." | restates | `NX_RECORDED_VERSION` and the function's name say it | None |

#### `src/affected/providers.ts` (2)

| Row | Line | # | First words | Class | Destination | Burn-down ticket |
|---|---|---|---|---|---|---|
| 16-PR1 | 1 (1–5) | 1 | "Built-in affected providers: the configured `glob` fallback provider and the verified compiler-project provider (`projects`),…" | restates | It lists the module's exports. Its last sentence is stale: the adapters of tickets 14–20 are in `resolveProviders` | None |
| 16-PR2 | 396 | 1 | "Resolves active providers in deterministic order from config plus any registered adapters." | test (held) | `test/affected.killers.test.ts:942` "verified projects provider handles diamond + cyclic graphs, inputs sorting, detect(), and resolveProviders ordering" (lines 1009–1027) | None |

#### `src/affected/runtimeIdentity.ts` (5)

| Row | Line | # | First words | Class | Destination | Burn-down ticket |
|---|---|---|---|---|---|---|
| 16-RI1 | 1 (1–4) | 1 | "§5.10 deno operational runtime identity, change-model hashing, distinct per-target test/typecheck identities, and selection-model reuse…" | restates | It lists the module's exports | None |
| 16-RI2 | 64 | 1 | "Collects actual host runtime & §5.10 input hashes for the evaluated snapshot." | restates | The function's name and return type say it | None |
| 16-RI3 | 100 | 1 | "Computes distinct result/cache identities for a target's `test` and `typecheck` commands." | test (held) | `test/affected.elixir.test.ts:218` "fake mix replaying recorded Elixir 1.20.5 graph selects complete affected app + in_umbrella reverse dependent and runs process-mediated tests (including --staged)" (lines 272–273); `test/affected.haskell.test.ts:194` "cabal.project real-git CLI fixture: core <- web selects both for core change, only web for web change, merges deletes/renames, and forces full on cabal.project change" (line 231) | None |
| 16-RI4 | 131 | 1 | "Computes a deterministic identity hash for the whole change-model configuration + snapshot + runtime…" | restates | The function's name and payload say it | None |
| 16-RI5 | 155 | 1 | "Verifies whether a previously computed change model can be reused under current runtime/profile/snapshot inputs." | restates | The function's name and return type say it | None |

#### `src/affected/ts.ts` (7)

| Row | Line | # | First words | Class | Destination | Burn-down ticket |
|---|---|---|---|---|---|---|
| 16-TS1 | 1 (1–8) | 1 | "Zero-runtime-dependency TypeScript/JavaScript import-graph provider (spec §5.7, §5.10, ADR 0003, ADR 0010, ADR 0016). Computes…" | test (held) | `test/affected.tsProvider.test.ts:148` "a.ts <- b.ts <- b.test.ts and c.ts <- c.test.ts selects only b.test.ts with reason a.ts -> b.ts -> b.test.ts"; `test/affected.tsProvider.test.ts:437` "changing a gate module selects its narrow unit tests and every declared broad CLI-process test, omits unrelated narrow tests, and runs under 1s"; `test/affected.tsProvider.test.ts:752` "a runtime skill Markdown change reaches its declared test even when affected.ignore attempts blanket **/*.md"; `test/affected.tsProvider.test.ts:590` "verified tsconfig project references select complete compiler projects and reverse dependents with explicit tsrs argv"; `test/affected.tsProvider.test.ts:342` "non-literal import(name) forces full mode and selects all required tests with explicit reason; literal import retains narrow selection". The citations are deleted | None |
| 16-TS2 | 63 (63–66) | 1 | "Reads one revision's import graph. Sources whose blob cannot be read are reported as…" | test (held) | `test/affected.tsProvider.unit.test.ts:2784` "a base revision that cannot be read at all is absent, so a change still narrows to its importer's test"; `test/affected.tsProvider.unit.test.ts:2810` "a partially readable base revision is unprovable rather than absent"; `test/affected.tsProvider.unit.test.ts:2826` "an unreadable candidate source file is reported and forces full selection" | None |
| 16-TS3 | 123 (123–126) | 1 | "A revision whose every source read failed is not a snapshot at all (a…" | test (held) | `test/affected.tsProvider.unit.test.ts:2784` "a base revision that cannot be read at all is absent, so a change still narrows to its importer's test"; `test/affected.tsProvider.unit.test.ts:2796` "an unprovable base revision is not absent when a deleted TS input needs it" | None |
| 16-TS4+5 | 292, 293 | 2 | "A deleted TS/JSON input is the one case that cannot be proved without the…" | test (held) | `test/affected.tsProvider.unit.test.ts:2796` "an unprovable base revision is not absent when a deleted TS input needs it"; `test/affected.tsProvider.unit.test.ts:2784` "a base revision that cannot be read at all is absent, so a change still narrows to its importer's test" | None |
| 16-TS6 | 385 (385–389) | 1 | "This provider owns typecheck scope only when no declared compiler projects exist: with `affected.typecheck.projects`…" | test (held) | `test/affected.tsProvider.unit.test.ts:2842` "a declared verified-project typecheck leaves the ts provider without typecheck scope" | None |
| 16-TS7 | 399 | 1 | "Creates the built-in zero-dependency TS/JS import-graph `AffectedProvider`." | restates | The function's name says it | None |

#### `src/affected/tsParser.ts` (2)

| Row | Line | # | First words | Class | Destination | Burn-down ticket |
|---|---|---|---|---|---|---|
| 16-TP1 | 1 (1–8) | 1 | "Zero-runtime-dependency TypeScript/JavaScript import, re-export, require, literal dynamic-import, and triple-slash reference extractor (ADR 0003, spec…" | test (held) | `test/affected.tsProvider.unit.test.ts:77` "extracts static imports, side-effects, type-only imports, re-exports, import-equals, literal dynamic imports, require, require.resolve, and triple-slash refs"; `test/affected.tsProvider.unit.test.ts:139` "detects non-literal dynamic import/require, dynamic templates, require.resolve(expr), and unterminated lexical errors"; `test/affected.tsProvider.hardening.test.ts:332` "Finding 5 & Nit 6: multi-char operators (++/--/?.), JSX closing tags, regex after } / if(...), createRequire / aliased require, and triple-slash types" (lines 354–361); `test/affected.tsProvider.hardening.test.ts:1478` "Cross-review B1, B2, NB2: import.meta.resolve, multi-tpl/default/arrow/colon lexing, bounded JSX scanning, triple-slash path norm, and ASI regex". The citations are deleted | None |
| 16-TP2 | 474 | 1 | "Extracts static specifiers, dynamic loader issues, and top-level module/ambient flags from TS/JS source text." | restates | The function's name and return type say it | None |

#### `src/affected/tsProjects.ts` (8)

| Row | Line | # | First words | Class | Destination | Burn-down ticket |
|---|---|---|---|---|---|---|
| 16-TJ1 | 1 (1–9) | 1 | "Independent TypeScript compiler-project reference verifier (`tsconfig.json` `references` + explicit `tsrs` argv). A file/test import…" | test (held) | `test/affected.tsProvider.test.ts:648` "single-root-project, missing composite option, unreferenced cross-project import, and invalid tsrs argv each fall back to full typecheck"; `test/affected.tsProvider.unit.test.ts:1101` "rejects cycles, missing refs, malformed refs, <2 projects, noEmit, typeRoots, rootDirs, path escapes, overlaps, ambient .d.ts, and bad configured commands"; `test/affected.tsProvider.hardening.test.ts:76` "Finding 1: top-level referencing project, root project with sources, unreferenced sibling tsconfig, unloaded ref target, and owned<->unowned edges"; `test/affected.tsProvider.hardening.test.ts:191` "Finding 2: directory include/exclude expansion, inherited include/exclude/files, disableSourceOfProjectReferenceRedirect, and strict tsrs argv validation". The citations are deleted | None |
| 16-TJ2 | 40 | 1 | "No compiler-project graph exists to verify, so this provider owns no typecheck scope for…" | test (held) | `test/affected.tsProvider.unit.test.ts:1267` "kills exact tsProjects verification, transitive refs, diamond cycles, sorting, and Deno/config guard mutants" (lines 1418–1419) | None |
| 16-TJ3+4 | 296, 297 | 2 | "Every config's direct references are resolved once, so a cycle or a shared target…" | workaround | `.archgate/adrs/WRK-007-affected-bounded-walks.md` (scope `src/affected/**`, C38, C39): references resolved once, lines 298–316. The cycle is held by `test/affected.tsProvider.unit.test.ts:2908` "a self-referencing tsconfig is reported as a cycle instead of dereferencing forever" | None |
| 16-TJ5+6 | 319, 320 | 2 | "Reachability is a monotone closure over at most one entry per config, so a…" | workaround | `.archgate/adrs/WRK-007-affected-bounded-walks.md` (scope `src/affected/**`, C38, C39): the fixed sweep count, lines 321–326 (commit `8fe31570`) | None |
| 16-TJ7 | 465 | 1 | "Every reverse-map source is a root config, and roots iterate in path order, so…" | test (held) | `test/affected.tsProvider.unit.test.ts:2932` "reverse dependents are walked in a stable order, so a shared dependent keeps the first chain". Commit `8fe31570` dropped the sort because no fixture could observe its mutant | None |
| 16-TJ8 | 494 | 1 | "Independently verifies tsconfig project references, compiler options, cross-project imports, and explicit tsrs argv." | restates | The function's name says it | None |

#### `src/affected/tsResolve.ts` (9)

| Row | Line | # | First words | Class | Destination | Burn-down ticket |
|---|---|---|---|---|---|---|
| 16-TR1 | 1 (1–8) | 1 | "Pure snapshot-based TS/JS/deno module resolution: TS ESM `.js`->`.ts` mapping, `tsconfig.json` `extends`/`paths`/`baseUrl`/`include`/`exclude`/`files`, `package.json` `exports`/`imports` with…" | test (held) | `test/affected.tsProvider.unit.test.ts:371` "covers dirOf, joinRepo, package exports forms, #imports, workspaces object, tsconfig paths/baseUrl/extends, and Deno aliases"; `test/affected.tsProvider.unit.test.ts:566` "records configIssues and denoIssues for malformed configs, cyclic/missing extends, and unsupported Deno features"; `test/affected.tsProvider.test.ts:858` "unsupported third-party Deno specifiers (jsr:/npm:/https:) and Deno scopes force all required targets and full typecheck". The citations are deleted | None |
| 16-TR2 | 16 (16–22) | 1 | "Node's built-in module names, as `node:module`'s `isBuiltin` reports them for bare specifiers (itself not…" | test (held) | The release policy: `test/release.compile.test.ts:633` "auditCompileImportGraph accepts REPO_ROOT and rejects every forbidden import form" (rows at lines 929–935); the spawn built-in: `test/exec.test.ts:240` "only the exec seam may resolve a product spawn host"; a bare built-in is external: `test/affected.tsProvider.unit.test.ts:371` "covers dirOf, joinRepo, package exports forms, #imports, workspaces object, tsconfig paths/baseUrl/extends, and Deno aliases" (line 456) | None |
| 16-TR3 | 81 | 1 | "Whether a bare specifier's root names a Node built-in module (`node:` specifiers are handled…" | restates | The function's name says it; `node:` is held by `test/affected.tsProvider.unit.test.ts:371` "covers dirOf, joinRepo, package exports forms, #imports, workspaces object, tsconfig paths/baseUrl/extends, and Deno aliases" (line 455) | None |
| 16-TR4 | 166 | 1 | "Anchored glob matcher: patterns without `/` match only root-level paths, while `**` spans depths." | test (held) | `test/affected.tsProvider.hardening.test.ts:1814` "Cross-review B4, B5, B7, B8, NB3: sibling JS/.d.ts/.ts pairs, structural exports/imports, anchored globs, configured -p verification, config issues, and diamond DAG speed" (lines 1945–1986) | None |
| 16-TR5 | 232 | 1 | "Resolves a normalized repo path candidate against `fileSet`, emitting all present runtime and declaration…" | test (held) | `test/affected.tsProvider.hardening.test.ts:1814` "Cross-review B4, B5, B7, B8, NB3: sibling JS/.d.ts/.ts pairs, structural exports/imports, anchored globs, configured -p verification, config issues, and diamond DAG speed" (the sibling pairs from line 1815) | None |
| 16-TR6 | 609 (609–611) | 1 | "Options for {@link buildResolutionEnv}." | restates | The type's name says it | None |
| 16-TR7 | 613 (613–617) | 1 | "Omit tsconfig parse/`extends`/cycle issues. Another provider owns typecheck scope in that mode and reports…" | test (held) | `test/changeAware.compilerProjects.test.ts:226` "a project argv naming its tsconfig's directory narrows; an unreadable tsconfig, or one that is not strict JSON, falls back to the full typecheck"; `test/changeAware.compilerProjects.test.ts:259` "an ambient compiler input outside the project root must be a declared input, or the full typecheck runs"; `test/changeAware.compilerProjects.test.ts:394` "a tsconfig a project extends by relative path is verified as the project's own: its path inputs, its outputs and its composite setting". Checked by a break: `issues: configIssues,` in place of the option at line 687 fails these three | None |
| 16-TR8 | 621 | 1 | "Builds a pure snapshot resolution environment from the tracked file inventory and revision blob…" | restates | The function's name and parameters say it | None |
| 16-TR9 | 881 | 1 | "Resolves a static TS/JS/deno specifier within a snapshot resolution environment." | restates | The function's name and return type say it | None |

#### `src/affected/tsRules.ts` (1)

| Row | Line | # | First words | Class | Destination | Burn-down ticket |
|---|---|---|---|---|---|---|
| 16-TU1 | 1 (1–5) | 1 | "Declared broad process rules, runtime assets, non-import inputs, and `affected.links` target drafting helpers for…" | restates | It lists the module's exports. The citations are deleted | None |

#### `src/affected/turboProvider.ts` (3)

| Row | Line | # | First words | Class | Destination | Burn-down ticket |
|---|---|---|---|---|---|---|
| 16-TB1 | 1 (1–7) | 1 | "Turborepo monorepo affected provider (Ticket 15, ADR 0010, spec §5.4–5.7). Recorded against `turbo 2.11.14`:…" | test (held) | `test/affected.monorepo.test.ts:434` "turbo 2.11.14: replays turbo ls --filter --output=json + dry-run task graph, and falls back when turbo ls is absent"; `TURBO_RECORDED_VERSION` names the version. The citations are deleted | None |
| 16-TB2 | 142 | 1 | "Strips JSONC comments and trailing commas outside string literals without joining adjacent tokens." | test (held) | `test/affected.monorepo.unit.test.ts:3561` "Round-2 Finding 3 + polish: turbo ls fallback fails closed on packages lacking task directory, and stripJsoncComments separates adjacent tokens with space"; `test/affected.monorepo.unit.test.ts:4146` "NB1, NB2, NB4: moon v2 config formats + meta.env trigger, turbo.jsonc trailing commas, and root tsconfig*.json workspace inputs" | None |
| 16-TB3 | 253 | 1 | "Creates the built-in `turbo` monorepo provider (recorded against turbo 2.11.14)." | restates | `TURBO_RECORDED_VERSION` and the function's name say it | None |

#### `src/affected/types.ts` (8)

| Row | Line | # | First words | Class | Destination | Burn-down ticket |
|---|---|---|---|---|---|---|
| 16-TY1 | 1 (1–4) | 1 | "Domain types for the shared change model, provider interface, and the receipt `affected` block…" | restates | The citations are deleted; **Change model** is already in `GLOSSARY.md` | None |
| 16-TY2 | 20 (20–23) | 1 | "`not-applicable` means the provider maps files and tests but does not own typecheck scope…" | test (held) | `test/affected.tsProvider.unit.test.ts:2842` "a declared verified-project typecheck leaves the ts provider without typecheck scope"; `test/affected.tsProvider.unit.test.ts:1267` "kills exact tsProjects verification, transitive refs, diamond cycles, sorting, and Deno/config guard mutants" (lines 1418–1419) | None |
| 16-TY3 | 53 | 1 | "Paths owned strictly under a project/package root (used for downstream precedence and verified compiler…" | test (held) | `test/affected.monorepo.unit.test.ts:3268` "Round-2 Finding 1: monorepo non-root claims (cli-process / extraInputs) fall through to downstream ts/projects and do not falsely verify typecheck scope" | None |
| 16-TY4 | 58 | 1 | "Set true only when a heuristic provider has proved conservative coverage per spec §5.7." | test (held) | `test/affected.killers.test.ts:1172` "bootstrap critical parsing, heuristic conservativeCoverage, provider version, ownership merge, safety ledger, and fallback sorting"; `test/affected.tsProvider.unit.test.ts:1585` "covers detect(), docs-only no-op, cyclic imports, ambient .d.ts fail-closed, links, unborn base, and rule fallback argv" (line 1732) | None |
| 16-TY5 | 60 | 1 | "Explicit reasons forcing full required-target selection when impact closure is unproved." | restates | The field's name and type say it | None |
| 16-TY6 | 85 | 1 | "One ecosystem-specific mapping from changed inputs to affected targets (spec §5.7)." | term | **Provider** in `GLOSSARY.md` already says it | None |
| 16-TY7 | 125 | 1 | "The configured full typecheck, as configured." | restates | The field's name and type say it | None |
| 16-TY8 | 193 | 1 | "The receipt `affected` block and `superman affected --json` output (spec §5.5, §5.7)." | test (held) | `test/affected.gateAndMutation.test.ts:335` "superman affected --json equals gate pre-pr --affected receipt affected block, and --staged matches gate pre-commit receipt" | None |

#### `src/affected/workingTree.ts` (14)

| Row | Line | # | First words | Class | Destination | Burn-down ticket |
|---|---|---|---|---|---|---|
| 16-WT1 | 1 (1–10) | 1 | "What the checkout a narrowed typecheck compiles in proves (spec §5.7 "Verified typecheck scope",…" | test (held) | `test/changeAware.compilerProjects.test.ts:490` "outputs an earlier build or typecheck of any declared project left in the working tree, untracked or ignored, are not proof, so the full typecheck runs"; `test/changeAware.compilerProjects.test.ts:543` "a workspace package linked into any node_modules a declared project resolves through is an edge with no reference and no TS6307, so the full typecheck runs"; `test/changeAware.compilerProjects.test.ts:604` "a local package any lockfile or package.json declares may be linked or copied at any depth of node_modules, so the full typecheck runs"; `test/changeAware.compilerProjects.test.ts:669` "a symlink where any declared project reads sources, its root or a declared input outside it, is an edge the compiler follows with no reference and no TS6307, so the full typecheck runs". The citation is deleted | None |
| 16-WT2 | 14 | 1 | "What a probe read, or why it could not read it." | restates | The type says it | None |
| 16-WT3 | 17 | 1 | "Why narrowing is refused, or undefined when the working tree holds no such edge." | restates | The type says it | None |
| 16-WT4 | 20 | 1 | "Files that declare the packages an install links or copies into node_modules: every lockfile…" | test (held) | `test/changeAware.compilerProjects.test.ts:604` "a local package any lockfile or package.json declares may be linked or copied at any depth of node_modules, so the full typecheck runs" (all six declarations) | None |
| 16-WT5 | 30 (30–33) | 1 | "Text a declaration holds when a package is local: pnpm, yarn and bun's `link:`,…" | test (held) | `test/changeAware.compilerProjects.test.ts:604` "a local package any lockfile or package.json declares may be linked or copied at any depth of node_modules, so the full typecheck runs" (the marker rows and `registryOnly`) | None |
| 16-WT6 | 36 (36–39) | 1 | "What right under a walked directory is not walked for symlinks: its node_modules, read…" | test (held) | `test/changeAware.compilerProjects.test.ts:669` "a symlink where any declared project reads sources, its root or a declared input outside it, is an edge the compiler follows with no reference and no TS6307, so the full typecheck runs" (the unwalked cases) | None |
| 16-WT7 | 42 (42–45) | 1 | "A working-tree directory's entries, or why it cannot be listed. Only a directory that…" | test (held) | `test/changeAware.compilerProjects.test.ts:490` "outputs an earlier build or typecheck of any declared project left in the working tree, untracked or ignored, are not proof, so the full typecheck runs" (`noOutputs` (ENOENT), `fileAtOutDir` (ENOTDIR), `unlistable` (ELOOP)) | None |
| 16-WT8 | 57 | 1 | "The entries of each directory in the working tree, from the repository root, or…" | restates | The function's name and return type say it | None |
| 16-WT9 | 68 (68–76) | 1 | "A symlink where a declared project reads sources (`read`, from the repository root: its…" | test (held) | `test/changeAware.compilerProjects.test.ts:669` "a symlink where any declared project reads sources, its root or a declared input outside it, is an edge the compiler follows with no reference and no TS6307, so the full typecheck runs". Its last clause, "a Set visits each once", restates the Set; the shape at lines 85–95 is listed in the workaround ADR's sites | None |
| 16-WT10 | 101 | 1 | "A directory and every directory above it, up to the repository root (".")." | restates | The body says it; held by `test/changeAware.compilerProjects.test.ts:543` "a workspace package linked into any node_modules a declared project resolves through is an edge with no reference and no TS6307, so the full typecheck runs" | None |
| 16-WT11 | 107 | 1 | "Each entry of the node_modules `dirs`, and of every scope (`@scope`) among them, or…" | test (held) | `test/changeAware.compilerProjects.test.ts:543` "a workspace package linked into any node_modules a declared project resolves through is an edge with no reference and no TS6307, so the full typecheck runs" (`@p/core`, `@loop`, `.cache/stale`) | None |
| 16-WT12 | 118 | 1 | "Where a working-tree entry resolves, as segments from the repository root, or why it…" | restates | The function's name and return type say it; ENOENT is held by `test/changeAware.compilerProjects.test.ts:543` "a workspace package linked into any node_modules a declared project resolves through is an edge with no reference and no TS6307, so the full typecheck runs" (`node_modules/gone`) | None |
| 16-WT13 | 127 (127–132) | 1 | "An import resolved through a node_modules link into the repository compiles that package's sources…" | test (held) | `test/changeAware.compilerProjects.test.ts:543` "a workspace package linked into any node_modules a declared project resolves through is an edge with no reference and no TS6307, so the full typecheck runs" | None |
| 16-WT14 | 147 (147–152) | 1 | "A local package an install links or copies into node_modules, at any depth: a…" | test (held) | `test/changeAware.compilerProjects.test.ts:604` "a local package any lockfile or package.json declares may be linked or copied at any depth of node_modules, so the full typecheck runs" | None |

### Ticket 17: `src/templates/` and the top level of `src/` (256)

#### `src/audit.ts` (16)

| Row | Line | # | First words | Class | Destination | Burn-down ticket |
|---|---|---|---|---|---|---|
| 17-AU1+2+3 | 1 (1–3) | 3 | "`superman audit [--since <date>]` (spec §5.2; §9.2 condition 7). It reads the…" | test (held) | `test/audit.test.ts:433` "superman audit --since <date> judges the window from that date", `:416` "a clean window lists each merge it judged and exits 0", `:360` "a merge by the App is flagged, even after an exact-head approval", `:385` "a PR merged without an approver's approval of its final head is flagged". "It is read-only": the test file's fake host refuses every `gh` call other than `api` reads and `run download` (lines 256, 293), so a write fails `:416`. The citations are deleted | None |
| 17-AU4 | 30 | 1 | "Per-PR incident input supplied to ticket 23's attribution ledger (spec §5.7)." | restates | The type `AuditIncidentInput` and the field `AuditResult.incidentInputs` say it; held by `test/audit.test.ts:673` "audit supplies structured per-PR incident inputs for ticket 23". The citations are deleted | None |
| 17-AU5 | 83 | 1 | "One entry of the base branch's push history, as GitHub's activity feed records it." | restates | The type `Activity`, its fields and the `activity?ref=refs/heads/${branch}` path at line 266 say it | None |
| 17-AU6 | 86 | 1 | "What one audit window judged: a line per merge, its direct pushes, violations and…" | restates | The type `Findings` and its fields say it | None |
| 17-AU7 | 95 | 1 | "A merge through a PR is `pr_merge`; these reach the base without one." | test (held) | `test/audit.test.ts:368` "a push to main that no PR merge made is flagged, whatever date its commit carries" (`push` and `force_push` flagged); `:416` "a clean window lists each merge it judged and exits 0" (its activity holds a `pr_merge` entry, line 127, and counts 0 direct pushes) | None |
| 17-AU8 | 97 | 1 | "Spec §9.3 rapid-approval timing heuristic window relative to earliest run creation." | test (held) | `test/audit.test.ts:620` "an approval submitted within N seconds of the head push is flagged as a heuristic" (5 s flagged, 31 s clean, 30 s boundary flagged), `:1286` "earliest valid run created_at decides the §9.3 rapid-approval heuristic regardless of run order or invalid timestamps". The citation is deleted | None |
| 17-AU9 | 103 | 1 | "Parse a strict ISO-8601 UTC date (`YYYY-MM-DD`) or offset timestamp into epoch milliseconds." | test (held) | `test/audit.test.ts:1312` "strict ISO-8601 validation rejects %s via CLI and direct runAudit with exit 2" (17 cases), `:1346` "strict ISO-8601 validation accepts valid date/timestamp %s" (offsets included) | None |
| 17-AU10 | 121 | 1 | "Who merged a PR, or pushed; a deleted account leaves nobody." | test (held) | `test/audit.test.ts:492` "a merge by a deleted account is flagged", `:368` "a push to main that no PR merge made is flagged, whatever date its commit carries" (`actor: null` gives "an unknown account force-pushed") | None |
| 17-AU11 | 126 | 1 | "§9.2 condition 7 and §9.3 heuristic for one merge: an approver merged it and…" | test (held) | `test/audit.test.ts:360` "a merge by the App is flagged, even after an exact-head approval", `:385` "a PR merged without an approver's approval of its final head is flagged", `:1187` "a post-merge approval does not satisfy pre-merge approval, while an approval at merged_at does", `:1215` "an approver whose latest pre-merge review requests changes flags the merge even beside another approver's later approval", `:612` "an approver who self-approved their own PR is flagged", `:620` (above). The citations are deleted | None |
| 17-AU12 | 178 | 1 | "The tested merge CI's latest required run per workflow recorded for the PR's final…" | test (held) | `test/audit.test.ts:1252` "run_number is compared within each required workflow rather than across workflows", `:587` "a receipt without a tested merge does not hide the one that has it", `:405` "a merge whose CI evidence is gone (%s) is unverifiable, not a violation" | None |
| 17-AU13 | 228 | 1 | "The tree SHA of a commit object, read from GitHub's lightweight Git Data API." | test (held) | `test/audit.test.ts:1393` "audit queries git/commits rather than diff-bearing commits/ so >1 MiB commit diffs succeed" | None |
| 17-AU14 | 243 (243–246) | 1 | "The squash relates to the tested integration by content, not by SHA: it must…" | test (held) | `test/audit.test.ts:395` "a squash whose tree is not its tested merge's tree is flagged"; `:416` "a clean window lists each merge it judged and exits 0" (squash `sha("a")` and tested merge `sha("c")` differ and share one tree) | None |
| 17-AU15 | 262 | 1 | "Every push to the base branch since the date that no PR merge made, read…" | test (held) | `test/audit.test.ts:368` "a push to main that no PR merge made is flagged, whatever date its commit carries" (the push dated before the window is not), `:601` "one direct push, at the window's first second, is judged and counted as one" | None |
| 17-AU16 | 292 | 1 | "GitHub's closed-PR list endpoint omits `merged_by`; read each merged PR directly." | test (held) | `test/audit.test.ts:416` "a clean window lists each merge it judged and exits 0": the fake forge's closed-PR list drops `merged_by` (line 136) and only `pulls/{number}` serves it (line 172), so a merger read from the list is "an unknown account" and `:416` fails (break-verified: the list entry used in place of the per-PR read fails it and 55 more). The GitHub behavior stays in that fixture until the `test/` round (C41) | None |

#### `src/canonicalJson.ts` (1)

| Row | Line | # | First words | Class | Destination | Burn-down ticket |
|---|---|---|---|---|---|---|
| 17-CJ1 | 3 (3–6) | 1 | "A stable JSON string with recursively sorted object keys. Used where two documents…" | test (held) | `test/templates.test.ts:27` "canonicalJson sorts keys and handles arrays, null and undefined" (`'{"a":1,"b":2}'`); the recursion is the shared `sorted` of `src/receipt.ts`, held by `test/receipt.test.ts:81` "every object key is sorted"; "compared for meaning" by `test/protectedFields.test.ts:314` "object-valued protected fields ignore key order via canonical JSON" and `test/gate.executionProfiles.test.ts:65` "the canonical profile hash is stable across key order and omits profileHash" | Changes bytes of `src/canonicalJson.ts` (assumption path of ticket 17's already-stale `src/commands/init.ts` disposition); keep the file's path |

#### `src/claim.ts` (5)

| Row | Line | # | First words | Class | Destination | Burn-down ticket |
|---|---|---|---|---|---|---|
| 17-CL1+2+3 | 1 (1–3) | 3 | "`superman claim <ticket> [--release\|--reclaim]` (spec §5.2). Atomically reserves one ticket in the…" | test (held) | `test/claim.test.ts:163` "two concurrent claim processes across main and linked worktree yield one winner and protect live claims from --reclaim" (one winner; the claim file under `git rev-parse --git-common-dir`'s `superman/claims`, lines 191–194). "Without editing tracked Status lines" is the glossary's **Ticket claim** ("distinct from the ticket's completion status") and the v0 spec §5.2 row for the command ("Local Git-metadata state, not a tracker-status edit"). The citation is deleted | None |
| 17-CL4 | 95 | 1 | "Cleanup of temporary lock or tombstone files is best-effort." | test (held) | `test/claim.test.ts:516` "claim surfaces non-EEXIST write/release/reclaim-lock errors with exit 2 and lock contention with exit 1" (lines 519–532: after a refused exclusive write, the temporary file's cleanup fails with ENOENT and the claim still reports "cannot write claim file: permission denied"). Break-verified: rethrowing from this catch fails only that test of `test/claim.test.ts` | Leaves `} catch {}` (no selected mutant) |
| 17-CL5 | 126 | 1 | "Another worker already placed a newer file at path." | test (missing) | No test reaches the swallowed failure of `fs.link(tombstone, path)` (line 124): rethrowing from this catch leaves all 61 tests of `test/claim.test.ts`, `test/cli.test.ts`, `test/overlay-skills.test.ts` and `test/release.conformance.test.ts` green. Covered by new test 17-CL5 (see Ticket 17, *Tests to add*) | First adds test 17-CL5 (see Ticket 17, *Tests to add*). Leaves `} catch {}` (no selected mutant) |

#### `src/claimRecord.ts` (4)

| Row | Line | # | First words | Class | Destination | Burn-down ticket |
|---|---|---|---|---|---|---|
| 17-CR1+2 | 1 (1–2) | 2 | "Claim-record and reclaim-lock JSON validation plus POSIX PID liveness checks for `superman claim`…" | restates | The exports `parseClaimRecord`, `parseReclaimLock`, `readClaimFile` and `claimLiveness` say it; held by `test/claim.test.ts:762` "parseClaimRecord and readClaimFile validate every field and tolerate missing/unreadable files" and `:718` "ticket and host helpers validate holder pid, ticket IDs, host fallbacks, and EPERM liveness". The citation is deleted | None |
| 17-CR3 | 35 | 1 | "Malformed JSON leaves `parsed` undefined and returns undefined below." | test (held) | `test/claim.test.ts:762` "parseClaimRecord and readClaimFile validate every field and tolerate missing/unreadable files" (`parseClaimRecord("{bad")` and the `"{bad"` lock are undefined). Break-verified: rethrowing from this catch fails it, `:246` "live, foreign-host, and corrupted claims fail closed on --reclaim" and `:943` "reclaim and release recover stale same-host .reclaim.lock, fail closed on foreign/corrupt locks, and serialize --release" | Leaves `} catch {}` (no selected mutant) |
| 17-CR4 | 81 | 1 | "Missing or unreadable claim files return undefined." | test (held) | `:762` (above: `readClaimFile(join(tempDir, "missing.json"))` and `readClaimFile(tempDir)` are undefined), `test/claim.test.ts:870` "claim describes holder via injected ClaimFs.readUtf8 without bypassing ClaimFs". Break-verified: rethrowing from this catch fails both | Leaves `} catch {}` (no selected mutant) |

#### `src/cli.ts` (3)

| Row | Line | # | First words | Class | Destination | Burn-down ticket |
|---|---|---|---|---|---|---|
| 17-CLI1 | 1 | 1 | "Answers the CLI's arguments with an exit code from spec §5.2 and the text…" | restates | The type `RunResult` (`code: 0 \| 1 \| 2`, `stdout`, `stderr`) and `run` say it; the citation is deleted | None |
| 17-CLI2 | 324 | 1 | "`superman audit [--since <date>]`: an ISO date, or by default the last seven days." | test (held) | `test/audit.test.ts:433` "superman audit --since <date> judges the window from that date"; `test/audit.test.ts:439` "superman audit without --since judges the last seven days"; the `test.each` at `test/audit.test.ts:558` ("superman %j prints the usage and exits 2": `2026-12-1`, `12/01/2026`, `2026-13-45` and others) and at `test/audit.test.ts:451` (a missing or non-date value) | None |
| 17-CLI3 | 338 | 1 | "`superman merge-ready <pr>`: exactly one PR number, as GitHub numbers them." | test (missing) | "Exactly one" is held by the `test.each` at `test/merge-ready.test.ts:1049` ("superman %j prints the usage and exits 2": no number, two numbers, `#42`). "As GitHub numbers them" (from 1, no leading zero: `/^[1-9]\d*$/u`) is held by no test: under the break for 17-CLI3 (`/^\d+$/u`, see Ticket 17, *Tests to add*) all 242 tests of `merge-ready`, `cli`, `merge-ready.identities`, `merge-ready.pathPolicy`, `merge-ready.mutationAudit`, `merge-ready.forgeGitHost` and `main` pass | First adds test 17-CLI3 (see Ticket 17, *Tests to add*) |

#### `src/codegraph.ts` (16)

| Row | Line | # | First words | Class | Destination | Burn-down ticket |
|---|---|---|---|---|---|---|
| 17-CG1+2+3 | 1 (1–3) | 3 | "Optional pinned CodeGraph MCP context contract (spec §5.9, ADR 0013). External…" | test (held) | The pin: `CODEGRAPH_PIN` and `test/codegraph.test.ts:20` "records exact pinned MIT license, tarball notice omission, residual limits, and zero runtime redistribution" (`@colbymchenry/codegraph`, `1.6.7`, stdio transport; "never redistributed"). No launch-time install: `test/codegraph.test.ts:78` "rejects bare invocation, installer/init/upgrade/npx launch paths, missing opt-outs, and cross-project paths" and `test/codegraph.init.test.ts:220` "supports explicit independently provisioned --codegraph-bin and refuses installers, invalid flags, malformed configs, opencode.jsonc, and symlinks". No gate authority: `test/codegraph.smoke.test.ts:272` "CodeGraph never participates in G4, G8, G12, change-scope selection, pre-commit, merge-ready, or release archives". The citations are deleted (ADR 0013 records the choice) | None |
| 17-CG4+5+6 | 62 (62–64) | 3 | "Strict minimal allowlist of safe OS/runtime variables forwarded to external `codegraph` probes…" | test (held) | The constant's name `ALLOWED_PROBE_ENV_KEYS` says "allowlist"; what is never forwarded is held by `test/codegraph.test.ts:1416` "B-1: buildCodegraphProbeEnv enforces a strict OS/runtime allowlist and strips daemon overrides, secrets, and runtime-hijack env vars" | None |
| 17-CG7 | 168 | 1 | "Validates an independently provisioned CodeGraph executable (never npx/installer/shell)." | test (held) | `test/codegraph.test.ts:78` "rejects bare invocation, installer/init/upgrade/npx launch paths, missing opt-outs, and cross-project paths" and `test/codegraph.test.ts:525` "hardens executable validation, probe env scrubbing, JSONC literals, OpenCode $schema, and Codex TOML edge cases" | None |
| 17-CG8 | 199 | 1 | "Builds the exact reviewed stdio MCP launch specification for one repository root." | restates | The function name `buildCodegraphLaunchSpec` says it; the exact argv and env are held by `test/codegraph.test.ts:58` "builds exact pinned MCP launcher with serve --mcp --no-watch --path <repo> and all four opt-outs" | None |
| 17-CG9 | 216 | 1 | "Builds a strict allowlisted child environment for CodeGraph probes and forces all four…" | test (held) | `test/codegraph.test.ts:1416` "B-1: buildCodegraphProbeEnv enforces a strict OS/runtime allowlist and strips daemon overrides, secrets, and runtime-hijack env vars" (the four opt-outs win over the base env) | None |
| 17-CG10 | 268 | 1 | "Validates a parsed CodeGraph MCP launch specification against spec §5.9." | restates | The function name `validateCodegraphLaunch` says it; what it refuses is held by `test/codegraph.test.ts:78` (17-CG7). The citation is deleted | None |
| 17-CG11 | 318 | 1 | "Malformed JSON falls through to undefined." | test (held) | The prose comment is the `catch` block's only content in `parseJsonConfig`. `test/codegraph.test.ts:400` "handles malformed and edge-case Claude, OpenCode, and Codex MCP configs deterministically" and `test/codegraph.doctor.test.ts:864` "Finding 6: doctor surfaces symlinked or malformed host MCP configs even when lock.tools.codegraph is absent". Break-verified: a rethrow in the `catch` turns five tests of `codegraph.test`, `codegraph.init` and `codegraph.doctor` red | Leaves `} catch {}` (no selected mutant) |
| 17-CG12 | 429 | 1 | "Walks characters outside single/double quoted TOML strings until `visit` returns true." | restates | The function name `walkUnquotedToml` and its body say it; its quote and escape handling is held by `test/codegraph.test.ts:241` "renders, merges alongside Codex skills sections, and validates .codex/config.toml dialect" and `test/codegraph.test.ts:853` "covers exact boundary contracts for launcher validation, JSONC/host merging, Codex TOML parsing, and gitignore normalization" | None |
| 17-CG13 | 746 | 1 | "Merges the reviewed CodeGraph MCP server into the selected host config, preserving sibling…" | test (held) | `test/codegraph.test.ts:173` "renders, merges, preserves sibling servers, and validates Claude .mcp.json dialect" (the `docs` server survives the merge, lines 203–215); `test/codegraph.test.ts:241` and `test/codegraph.test.ts:286` "renders, merges alongside OpenCode skills config, and validates opencode.json / opencode.jsonc dialect" for the other two dialects | None |
| 17-CG14 | 869 | 1 | "Validates a host MCP configuration file against the selected harness dialect and spec §5.9." | restates | The function name `inspectHostMcpConfig` and its three-way dispatch on `harness` say it; each dialect's checks are held by `test/codegraph.test.ts:173`, `:241` and `:286`. The citation is deleted | None |
| 17-CG15 | 891 | 1 | "Returns required CodeGraph root ignore entries that are absent or negated in `.gitignore`." | test (held) | `test/codegraph.test.ts:365` "merges and validates root .gitignore entries byte-stably including CRLF and negations" (a later `!/.codegraph/` makes it missing again, line 387) | None |
| 17-CG16 | 903 | 1 | "Merges missing CodeGraph root ignore entries into `.gitignore`, byte-stably preserving existing text." | test (held) | `test/codegraph.test.ts:365` "merges and validates root .gitignore entries byte-stably including CRLF and negations" (`node_modules` kept before the added entries, CRLF kept, a second merge returns the same text) | None |

#### `src/codegraphProbe.ts` (9)

| Row | Line | # | First words | Class | Destination | Burn-down ticket |
|---|---|---|---|---|---|---|
| 17-CGP1+2+3 | 1 (1–3) | 3 | "Warning-only CodeGraph diagnostics and bounded MCP stdio session probe (spec §5.2, §5.9…" | test (held) | Warning-only, no install or repair: `test/codegraph.doctor.test.ts:331` "warns without failing or installing when codegraph executable is missing (ENOENT)", `test/codegraph.doctor.test.ts:416` "warns on misconfigured MCP config (npx/cross-project/missing opt-outs/missing ignores) without ever spawning npx or repairing files", `test/codegraph.doctor.test.ts:621` "Finding 1: doctor stays warning-only (exit 0) on EACCES spawn errors, directories at config/.gitignore, unreadable configs, and relative cwd". Bounded probe: `test/codegraph.smoke.test.ts:244` "terminates a hanging MCP stdio server on timeout and cleans up the child process group". "Every subprocess goes through `src/exec.ts`" restates SUP-002 (`.archgate/adrs/SUP-002-exec-boundary.md`, scope `src/**`), whose rule refuses `node:child_process` outside `src/exec.ts`. The citations are deleted | None |
| 17-CGP4 | 23 | 1 | "7 days" | test (held) | The value `604_800_000` is 7 days in milliseconds; the boundary is held by `test/codegraph.doctor.test.ts:898` "covers exact probe, version, index depth/mtime/boundary, and doctor return-field contracts" (an index exactly `7 * 86_400_000` old gives no warning, lines 1243–1254) and `test/codegraph.doctor.test.ts:486` "covers missing lock pin, missing host config, symlinked config/.gitignore, daemon env override, age/.git/index staleness, nested .codegraph-wsl, and unclean shutdown" (9 days old warns "older than 7 days", line 515) | Trailing prose comment: line 23 becomes `const INDEX_MAX_AGE_MS = 604_800_000;`, which G6 selects |
| 17-CGP5 | 117 | 1 | "Ignore non-JSON stdout lines." | test (missing) | The prose comment is the `catch` block's only content in `parseInitializeReply`. That a stdout of only non-JSON lines is no reply is held by `test/codegraph.doctor.test.ts:442` "warns on symlinked index/config, multiple host configs, wrong lock pin, and JSON-RPC probe errors" (lines 471–483). That a non-JSON line before the reply is skipped is held by no test: with `return {};` in the `catch` (stop at the first non-JSON line), all 121 tests of `codegraph.doctor`, `codegraph.smoke`, `codegraph.test`, `codegraph.init` and `doctor` pass, and so do those of `cli`, `doctor.elixir`, `init.complete`, `init`, `main`, `receipt`, `release.conformance` and `config` | First adds test 17-CGP5 (see Ticket 17, *Tests to add*). Leaves `} catch {}` (no selected mutant) |
| 17-CGP6 | 182 (182–186) | 1 | "Starts one session-scoped stdio MCP `initialize` probe with exact spec §5.9 argv and…" | test (held) | `test/codegraph.smoke.test.ts:153` "fake executable records exact MCP argv and all four opt-outs, performs ignored index write, shuts down cleanly, and leaves edited instructions/configs untouched" (argv `serve --mcp --no-watch --path <root>`, env equals `CODEGRAPH_OPT_OUT_ENV`, events end `stdin-eof` … `shutdown-clean`); `test/codegraph.smoke.test.ts:244` "terminates a hanging MCP stdio server on timeout and cleans up the child process group". The citations are deleted | None |
| 17-CGP7 | 360 | 1 | "Unparseable optional metadata is ignored; mtime freshness still applies." | test (held) | The prose comment is the `catch` block's only content in `inspectIndexMetadata`. `test/codegraph.doctor.test.ts:486` "covers missing lock pin, missing host config, symlinked config/.gitignore, daemon env override, age/.git/index staleness, nested .codegraph-wsl, and unclean shutdown": `meta.json` is `{not-json` with a 9-day-old mtime (lines 495–498) and the doctor still warns "older than 7 days" (line 515). Break-verified: `throw new Error("meta");` in the `catch` turns it red (`return;` there is equivalent) | Leaves `} catch {}` (no selected mutant) |
| 17-CGP8 | 404 | 1 | "Missing or inaccessible paths return undefined." | test (held) | The prose comment is the `catch` block's only content in `tryLstat`. `test/codegraph.doctor.test.ts:295` "passes cleanly with exit 0 when CodeGraph pin, config, ignores, index, version, and MCP probe are healthy" and `test/codegraph.doctor.test.ts:348` "warns without failing on wrong executable version, failed MCP connection, missing/stale index, and daemon/cross-project conflicts". Break-verified: a rethrow in the `catch` turns every test of `codegraph.doctor` and all but six of `doctor` red | Leaves `} catch {}` (no selected mutant) |
| 17-CGP9 | 518 | 1 | "Runs all warning-only CodeGraph diagnostics for `superman doctor`." | restates | The function name `inspectCodegraphDoctor` and its one caller, `src/doctor.ts`, say it; "warning-only" is held as in 17-CGP1+2+3 | None |

#### `src/config.ts` (8)

| Row | Line | # | First words | Class | Destination | Burn-down ticket |
|---|---|---|---|---|---|---|
| 17-CF1+2+3 | 1 (1–3) | 3 | "Loads the strict JSON config and validates it against the shipped schema/config.v1.json. The schema…" | test (held) | `test/config.test.ts:38` "an unknown key is one line naming its JSON pointer" (`superman.config.json: /forge/kindX: unknown key`), `test/config.test.ts:49` "a wrong type is one line and names the expected value", `test/config.test.ts:100` "a missing config file is one line and exit 2", `test/config.test.ts:110` "invalid JSON is one line and exit 2": schema validation, the file named in a one-line error. "The schema is the one home of the accepted shape" is not true at `5f394bf7` and is not carried: `validateAffectedIgnore` (line 17) refuses blanket Markdown ignores outside the schema, held by `test/config.test.ts:215` "blanket Markdown ignores in affected.ignore are refused while explicit directory ignores pass" | None |
| 17-CF4 | 11 | 1 | "Returns true when an `affected.ignore` pattern is a forbidden blanket Markdown ignore." | restates | The name `isBlanketMarkdownIgnore` says it; the patterns are held by `test/config.test.ts:215` "blanket Markdown ignores in affected.ignore are refused while explicit directory ignores pass" | None |
| 17-CF5 | 133 (133–137) | 1 | "`gates.typecheck` as configured: one argv, or a list of argvs that together are the…" | restates | The types `ConfiguredTypecheck` and `TypecheckCommands` and the signature of `typecheckArgvs` say which shape is read and which is run; the two accepted shapes are held by `test/config.test.ts:174` "the typecheck gate takes one argv or a list of argvs, one per compiler project" | None |
| 17-CF6 | 140 | 1 | "The full typecheck as the commands that run it, one argv each; the schema makes…" | test (held) | The tuple type says one or more argvs; that the schema refuses an empty list is held by `test/config.test.ts:174` "the typecheck gate takes one argv or a list of argvs, one per compiler project" (`emptyList`: "/gates/typecheck: expected a non-empty argv array") | None |
| 17-CF7 | 143 (143–147) | 1 | "The validated shape the gate reads. The shipped schema owns the accepted JSON; this…" | restates | The type `SupermanConfig` and `loadConfig`'s `loadJsonFile(cwd, "superman.config.json", "config")` say it; "this slice" is ticket language | None |
| 17-CF8 | 180 | 1 | "The configured typecheck as its commands: a single argv is a list of one." | restates | The body of `typecheckArgvs` says it (`Array.isArray(typecheck[0]) ? … : [typecheck]`) | None |

#### `src/doctor.ts` (8)

| Row | Line | # | First words | Class | Destination | Burn-down ticket |
|---|---|---|---|---|---|---|
| 17-DR1+2+3+4 | 1 (1–4) | 4 | "`superman doctor` (spec §5.2, §9.3, §5.10). Every check is independent and prints one…" | test (held) | One line per check: `test/doctor.test.ts:489` "every failing condition is one line and the whole output stays within about 2 KB" (every stderr line starts `doctor: `, at least 6). Missing Trivy: `test/doctor.test.ts:435` "missing Trivy is a diagnostic with exit 0 that names the blocked full run" (stdout `doctor: trivy not found; full local pre-PR/CI is blocked without the required scan`, exit 0). No Node fallback: `test/doctor.test.ts:836` "a missing runtime is a tool error with exit 2" (`SUPERMAN_DENO_BIN is not set`). No credential printed: `test/doctor.test.ts:279` "app mode passes with a verified installation, minted token and a doctor receipt" (receipt does not contain `ghs_installation_token`, line 286) and `test/doctor.test.ts:317` "an independently supplied token is unverifiable as the agent and fails alone" (line 328). Never installs or repairs: the file's `fakeHost` throws on any argv its routes do not list (line 131), so `:279`'s exit 0 holds that the doctor runs only the listed probes. The citations are deleted | None |
| 17-DR5 | 84 | 1 | "Malformed JSON is reported as a tool error by the caller." | test (held) | The prose comment is the `catch` block's only content in `parseJsonObject`. `test/doctor.test.ts:1121` "machine-user mode treats malformed /user JSON as a tool error instead of throwing" and `test/doctor.test.ts:1133` "machine-user mode treats malformed collaborator permission JSON as a tool error". Break-verified: `throw new Error("malformed");` in the `catch` turns both red (`return {};` there is equivalent and leaves every test green, which is why the prose comment's meaning is "the caller reports it", not "the result is undefined") | Leaves `} catch {}` (no selected mutant) |
| 17-DR6+7 | 342 (342–343) | 2 | "A host-less run is the config-only doctor ticket 02 shipped; main.ts always…" | test (held) | The host-less config-only doctor: `test/config.test.ts:34` "a valid config returns 0 with no error lines" (`run(["doctor"], { cwd })` with no host gives `doctor: ok`, exit 0); break-verified: returning `no exec host` there turns it and three more `config.test.ts` tests red. "`pr open` has no such mode": `test/pr.open.test.ts:1153` "pr open without an exec host is a tool error". "main.ts always wires the host" restates `src/main.ts:16`. "ticket 02 shipped" is history and is deleted | None |
| 17-DR8 | 531 | 1 | "The lock failure above already names the missing policy input." | test (held) | `test/doctor.test.ts:481` "a missing lock is one line and does not invent a Node pin" (stderr is exactly `doctor: superman.lock.json: not found\n`) and `test/doctor.test.ts:1015` "a lock schema error with a pointer prints the pointer". Break-verified: a second `fail("runtime", …)` in the empty branch turns both red | Leaves `if (!lock) {` before `} else if` on two lines under Biome 2.6.11 (no modified line) |

#### `src/exec.ts` (12)

| Row | Line | # | First words | Class | Destination | Burn-down ticket |
|---|---|---|---|---|---|---|
| 17-EX1+2+3+4 | 1 (1–4) | 4 | "The product's only spawn seam. `Deno.Command` is the sole product spawn API…" | test (held) | The seam is SUP-002's decision (scope `src/**`, "Product subprocesses spawn via `Deno.Command` only inside `src/exec.ts`"), so `archgate review-context` lists it for this file, and `test/exec.test.ts:240` "only the exec seam may resolve a product spawn host" (no other `src/` file names `Deno`); the explicit argv, cwd and environment by `test/exec.test.ts:93` "an argv, cwd and child environment are explicit and no shell is used". "Tests pass a fake host" restates the `host` parameter of `exec`, `execText`, `runOwned` and `hostRuntimeIdentity`. The citations are deleted | None |
| 17-EX5 | 17 | 1 | "Accepted only to refuse it: the seam never uses a shell." | test (held) | `test/exec.test.ts:126` "a shell option and an empty argv are refused" (`rejects.toThrow("a shell spawn is refused")`, no call made) | None |
| 17-EX6 | 80 (80–84) | 1 | "Probes whether the Deno host was launched with blanket permissions (all seven permission…" | test (held) | `test/exec.test.ts:636` "hostRuntimeAllowAll probes all seven Deno permission classes safely" (all seven granted gives `true`, each one not granted gives `false`, lines 657–667; no `Deno`, no `permissions`, or a `querySync` that is not a function gives `undefined`, lines 640–645) | None |
| 17-EX7 | 91 | 1 | "Missing or throwing Deno.permissions leaves granted undefined." | test (held) | `test/exec.test.ts:636` "hostRuntimeAllowAll probes all seven Deno permission classes safely" (lines 640–645 and 672–679: a throwing `querySync` gives `undefined`). Break-verified: `granted = false` in the catch fails it | Leaves `} catch {}` (no selected mutant) |
| 17-EX8 | 100 (100–104) | 1 | "The actual operational runtime versions. The lookup belongs to this seam so no other…" | test (held) | `test/exec.test.ts:348` "hostRuntimeVersion reads the operational runtime version" and `test/exec.test.ts:359` "hostRuntimeVersion is undefined when the host, version or deno value is absent"; "no other product module resolves the host" by `test/exec.test.ts:240` "only the exec seam may resolve a product spawn host". "Callers compare the values with the reviewed inventory" restates the callers | None |
| 17-EX9 | 135 (135–140) | 1 | "Strips caller Git/CI/runner/forge/superman identity and control variables from child test and…" | test (held) | `test/exec.test.ts:578` "sanitizeChildToolEnv strips outer CI, runner, git, and superman identity vars while preserving pinned tool bins" (every stripped key absent; `SUPERMAN_DENO_BIN`, `SUPERMAN_NODE_BIN` kept; the four Git overrides) | None |
| 17-EX10 | 216 | 1 | "The child exited or closed stdin early; its status carries the outcome." | test (held) | `test/exec.test.ts:414` "options.input tolerates broken stdin writes and mock hosts without stdin" (a stdin whose `write` throws resolves with `status: 1` and the child's stderr, lines 415–437). Break-verified: rethrowing in the catch fails it | Leaves `} catch {` before `} finally {` on two lines under Biome 2.6.11 (no modified line) |
| 17-EX11 | 270 | 1 | "Process group may already have exited; child.kill below still runs." | test (held) | `test/exec.test.ts:414` "options.input tolerates broken stdin writes and mock hosts without stdin" (lines 547–554: a detached timeout whose group kill throws ESRCH still reports ETIMEDOUT and kills the child with SIGTERM). Break-verified: removing the try/catch around `host.kill(-child.pid, killSignal)` fails only that test among the 8 files that run `runOwned` or `exec` with a timeout. Its title does not name the case (for the `test/` round) | Leaves `} catch {}` (no selected mutant) |
| 17-EX12 | 276 | 1 | "The child already exited; its status carries the outcome." | test (missing) | No test has a child whose `kill` throws: under the break for 17-EX12 (removing try/catch around `child.kill(killSignal)`, see Ticket 17, *Tests to add*) all 1,247 tests of the 36 test files that import `src/exec.ts`, `src/runTool.ts` or `src/codegraphProbe.ts` pass | First adds test 17-EX12 (see Ticket 17, *Tests to add*). Leaves `} catch {}` (no selected mutant) |

#### `src/harness.ts` (4)

| Row | Line | # | First words | Class | Destination | Burn-down ticket |
|---|---|---|---|---|---|---|
| 17-HN1+2+3 | 1 (1–3) | 3 | "Thin harness plugin manifests, repo catalogs, on-disk release-root resolution, and per-harness project config…" | restates | The module's exports (`resolveReleaseRoot`, the manifest, catalog and project-config builders) say what it holds; the spec and ADR citations are deleted (the records cite the code) | None |
| 17-HN4 | 680 | 1 | "Returns decoded top-level first key segments of a TOML inline table, or undefined if…" | test (held) | The name `scanTomlInlineTableTopKeys` and its return type `string[] \| undefined` say most of it; decoding, the first segment of a dotted key and the unscannable case are held through its one caller (`src/codegraph.ts:626`) by `test/codegraph.test.ts:525` "hardens executable validation, probe env scrubbing, JSONC literals, OpenCode $schema, and Codex TOML edge cases" (lines 684–733: `"codegraph"` is found, `"codegraph".command` is found, eleven unscannable inline tables fail closed with `inline/dotted\|unsupported`) | None |

#### `src/identity.ts` (7)

| Row | Line | # | First words | Class | Destination | Burn-down ticket |
|---|---|---|---|---|---|---|
| 17-ID1+2+3+4 | 1 (1–4) | 4 | "One forge identity for both supported modes (spec §9.3). The mode comes from…" | test (held) | `test/identity.test.ts:109` "machine-user mode derives every interface value from identity.agent alone" (the supplied `GH_TOKEN`); `test/identity.test.ts:122` "app mode derives every interface value from identity.agent alone"; `test/identity.test.ts:136` "app mode signs an RS256 JWT and mints a one-hour installation token". "The same four values" restates the type `ForgeIdentity`. The citation is deleted | None |
| 17-ID5 | 22 | 1 | "The narrow HTTP surface App metadata needs; tests pass a fake." | restates | The type `Http` and the optional `http` of `IdentityContext` say it | None |
| 17-ID6 | 42 | 1 | "A refusal the doctor prints as its own one-line failure." | test (held) | `test/doctor.test.ts:338` "installation permissions outside the expected set fail alone" (`stderr` holds the refusal, and `toHaveLength(1)` lines); `src/doctor.ts:431` catches only `IdentityError` | None |
| 17-ID7 | 78 | 1 | "GitHub App keys are PKCS#1 or PKCS#8 PEM; `createPrivateKey` accepts both." | test (missing) | The PKCS#8 form is held by `test/identity.test.ts:136` "app mode signs an RS256 JWT and mints a one-hour installation token" (the shared key is `pkcs8`, line 54). No test uses a PKCS#1 key (`BEGIN RSA PRIVATE KEY`, the form GitHub's App key download gives): under the break for 17-ID7 (see Ticket 17, *Tests to add*) all 1,228 tests of the 47 test files that import `src/identity.ts`, `src/doctor.ts`, `src/pr.ts` or `src/cli.ts` pass | First adds test 17-ID7 (see Ticket 17, *Tests to add*) |

#### `src/json.ts` (2)

| Row | Line | # | First words | Class | Destination | Burn-down ticket |
|---|---|---|---|---|---|---|
| 17-JS1+2 | 1 (1–2) | 2 | "Small JSON-shape helpers shared by the identity, doctor and runtime readers." | restates | The three functions' names and bodies say what they narrow; the file imports nothing, so "without a schema dependency" is visible; the list of users is stale (82 files under `src/` import it at `5f394bf7`) | None |

#### `src/lefthookPaths.ts` (3)

| Row | Line | # | First words | Class | Destination | Burn-down ticket |
|---|---|---|---|---|---|---|
| 17-LP1 | 1 (1–6) | 1 | "The one list of Lefthook configuration paths. `init` refuses another hook manager, the hook…" | restates | The module and its importers say it: `src/commands/init.ts:23`, `src/hooks/preCommit.ts:20`, `src/gates/scope.ts:10` (and `src/affected/forceFull.ts:9`, a fourth user the prose comment does not name). The refusals are held by `test/init.complete.test.ts:410` "an existing hook manager is refused without writing or replacing it" and `test/hook.precommit.test.ts:342` "an unexpected local or discovered config fails closed" | None |
| 17-LP2 | 45 | 1 | "Every Lefthook path except the reviewed wrapper this repository generates." | restates | `LEFTHOOK_PATHS.filter((path) => path !== REVIEWED_LEFTHOOK)` says it | None |
| 17-LP3 | 48 | 1 | "A path whose presence means another hook manager owns the commit path." | test (held) | `test/init.complete.test.ts:410` "an existing hook manager is refused without writing or replacing it" (`init: conflicting hook manager: .husky`, nothing written); the name `HOOK_MANAGER_PATHS` says the rest | None |

#### `src/line.ts` (1)

| Row | Line | # | First words | Class | Destination | Burn-down ticket |
|---|---|---|---|---|---|---|
| 17-LN1 | 1 | 1 | "One diagnostic line, built from parts without an extra separator." | restates | The function `line` and its one statement (`parts.join("")` plus `\n`) say it | None |

#### `src/load.ts` (3)

| Row | Line | # | First words | Class | Destination | Burn-down ticket |
|---|---|---|---|---|---|---|
| 17-LD1+2+3 | 1 (1–3) | 3 | "One reader for the strict JSON policy inputs. A missing, unparsable or…" | test (held) | "One reader" restates `loadJsonFile`'s `schema: "config" \| "lock" \| "vault"` parameter. The one-line error shape, with the file name the caller prints: `test/config.test.ts:100` "a missing config file is one line and exit 2", `test/config.test.ts:110` "invalid JSON is one line and exit 2", `test/config.test.ts:121` "an unreadable config path is one line and exit 2", `test/config.test.ts:38` "an unknown key is one line naming its JSON pointer"; for the lock, `test/doctor.test.ts:481` "a missing lock is one line and does not invent a Node pin" (`doctor: superman.lock.json: not found`) and `test/doctor.test.ts:1015` "a lock schema error with a pointer prints the pointer" | None |

#### `src/lock.ts` (2)

| Row | Line | # | First words | Class | Destination | Burn-down ticket |
|---|---|---|---|---|---|---|
| 17-LK1+2 | 1 (1–2) | 2 | "The reviewed lock is the pin source for doctor's tool checks. It is a protected…" | test (held) | `test/doctor.test.ts:805` "a lock without a Trivy pin fails" (`doctor: trivy pin is missing from superman.lock.json`) and `test/doctor.test.ts:481` "a missing lock is one line and does not invent a Node pin" (`doctor: superman.lock.json: not found`); `formatLockError` says the one-line shape. "Protected policy input" is the `GLOSSARY.md` term, and `superman.config.json:58` lists `superman.lock.json` under `paths.protected` | None |

#### `src/main.ts` (3)

| Row | Line | # | First words | Class | Destination | Burn-down ticket |
|---|---|---|---|---|---|---|
| 17-MN1+2+3 | 1 (1–3) | 3 | "The Deno entry: runs the CLI on the host's arguments, writes its output and…" | workaround | The first sentence is held by `test/main.test.ts:46` "the Deno entry writes the reviewed version through its host and exits 0", `test/main.test.ts:50` "the Deno entry writes a refused argument's usage to stderr and exits 2" and `test/main.test.ts:59` "the Deno entry passes its cwd into doctor". The second is recorded in `.archgate/adrs/WRK-008-deno-entry-host-type.md` (scope `src/main.ts`, C38, C39): `tsrs` 7.1.0-rc.4 with `tsconfig.json` `"types": ["node"]` has no `Deno` global, so the entry declares the five host members it uses and casts `globalThis` to them while G2's supplemental `deno check` (`src/gates/directGates.ts`, ADR 0008) checks the same file | Keep the file's path (`WRK-008`) |

#### `src/merge-ready.ts` (34)

| Row | Line | # | First words | Class | Destination | Burn-down ticket |
|---|---|---|---|---|---|---|
| 17-MR1+2+3 | 1 (1–3) | 3 | "`superman merge-ready <pr>` (spec §5.2, §9.2). It re-checks a PR's admission…" | test (held) | `test/merge-ready.pathPolicy.test.ts:655` "fails condition 5 alone when forge file list touches a protected path while CI receipt reports G4 pass" (the forge decides, not what CI claims); `test/merge-ready.test.ts:712` "an approved head whose tested merge covers the current base prints the head-pinned squash command" (`--match-head-commit ${H}`, line 716). "It never approves or merges": the test file's fake host refuses every `gh` call other than `api` reads and `run download` (lines 550, 573), so a merge call fails `:712` and seven other tests (break-verified: a `gh pr merge` call added before the success return). The citations are deleted | None |
| 17-MR4 | 52 | 1 | "What the checks observed, for the receipt: the producing jobs and the tested integration." | restates | The type `Evidence` and its fields `checks`, `paired`, `testedBase`, `testedMerge` say it | None |
| 17-MR5 | 67 | 1 | "A job as its run's latest attempt lists it; a job a re-run carried over keeps…" | test (held) | `test/merge-ready.test.ts:1382` "a re-run passes: carried-over jobs keep their uploads, a re-run job brings its own" (the carried-over job keeps its attempt-1 times and its 10:20 upload counts, lines 1384–1399). The first clause is the query `filter=latest` at line 220 | None |
| 17-MR6 | 70 | 1 | "A CI receipt as an artifact carried it: untrusted JSON." | restates | The alias names `Carried["receipt"]`, a `Record<string, unknown>` (`src/forge.ts:94`, ticket 18's file, unchanged); its parsing is held by `test/merge-ready.test.ts:1429` "an artifact's receipt that is not JSON is a tool error that names it" and `:1875` "an artifact JSON file holding %s does not throw TypeError" | None |
| 17-MR7 | 74 | 1 | "What CI's evidence is judged against: the PR now, its head's runs and the current…" | restates | The type `Integration` and its fields `pull`, `runs`, `base` say it | None |
| 17-MR8 | 76 | 1 | "What merge-ready concluded about the PR: its reasons to refuse, and what the receipt records." | restates | The type `Admission` and its fields say it | None |
| 17-MR9 | 87 | 1 | "A gate's non-failing outcome statuses (spec §5.5), with the ci stage's slow-lane deferral (decision…" | restates | The constant `PASSING_OUTCOMES` and its four values say it; `deferred` is held by `test/merge-ready.test.ts:1546` "a CI receipt with verdict deferred (with deferred G6) paired with g6-slow partial-feedback/scoped passes". The citations are deleted | None |
| 17-MR10 | 90 | 1 | "§5.4's chore kinds are patterns, not configured templates." | restates | `CHORE` is a module constant beside `templates(config)`; the patterns are held by `test/merge-ready.test.ts:1248` "a %s branch names a PR kind" and `:1257` "a %s branch names no PR kind", and `:1274` "configured branch templates replace the defaults" shows them unchanged beside configured templates (message at line 1281). The citation is deleted | None |
| 17-MR11 | 94 | 1 | "The receipt's results: each judged §9.2 condition and the prefix its reasons carry." | test (held) | `test/merge-ready.test.ts:1019` "a refused PR's receipt fails the condition its reason names and keeps the others passing" (`§9.2 condition 6` fails with its reason, `§9.2 condition 3` passes); `:970` "a passing PR writes a merge-ready receipt with its approval, its evidence and its scope" | None |
| 17-MR12 | 109 | 1 | "Condition 1: the agent identity authored the PR from the repository it pushes to." | test (held) | `test/merge-ready.test.ts:755` "a PR authored by anyone but the agent identity fails", `:763` "an agent identity that is also an approver fails", `:771` "in App mode a head branch outside the upstream repository fails", `:2135` "in machine-user mode a PR from the bot fork passes and a PR from upstream fails condition 1" | None |
| 17-MR13 | 119 | 1 | "A deleted fork leaves the PR with no head repository." | test (held) | `test/merge-ready.test.ts:1219` "a PR from a deleted fork names no head repository" (`repo: null` gives "the head repository is a deleted repository") | None |
| 17-MR14 | 127 | 1 | "The configured spec and ticket branch templates, or §5.3's defaults." | restates | The function body (`config.branches?.spec ?? "spec/{slug}"`, `?? "ticket/{slug}-{nn}"`) says it; held by `test/merge-ready.test.ts:1266` "without configured branch templates the spec's defaults apply" and `:1274` "configured branch templates replace the defaults". The citation is deleted | None |
| 17-MR15 | 132 | 1 | "Every PR kind the head branch names under §5.3's templates and §5.4's chore patterns." | restates | The function's name, its `PrKind[]` return and its three patterns say it; more than one kind is held by `test/merge-ready.test.ts:1411` "a branch two templates both match names more than one PR kind" | None |
| 17-MR16 | 143 | 1 | "Condition 5's PR-kind check: the head branch names exactly one PR kind." | test (held) | `test/merge-ready.test.ts:897` "a head branch that names no PR kind fails", `:1411` "a branch two templates both match names more than one PR kind" | None |
| 17-MR17 | 154 | 1 | "Condition 6: the PR is open, targets the configured base branch, is not a draft…" | test (held) | `test/merge-ready.test.ts:2079` "a closed PR fails condition 6 with its state rather than mergeable-not-computed", `:910` "a PR into another base branch fails", `:1667` "a draft PR fails condition 6", `:918` "a PR whose mergeable is %s fails" (`false` and `null`) | None |
| 17-MR18 | 173 | 1 | "Condition 3: the latest approver review approves the exact head, is not self-approval…" | test (held) | `test/merge-ready.test.ts:719` "a push after the approval fails: the approved commit is no longer the head", `:1659` "a self-approval by the PR author fails condition 3", `:741` "an approver whose latest review requests changes blocks, even beside a later approval", `:731` "an approval by someone who is not an approver does not count" | None |
| 17-MR19 | 191 | 1 | "Condition 4: an Actions job's check run shares its id, and its App is the…" | test (held) | `test/merge-ready.test.ts:808` "a required job whose check run another App produced fails"; the fake forge serves check runs by job id (`check-runs/(\d+)`, line 505), so `:712` needs the shared id | None |
| 17-MR20 | 213 (213–216) | 1 | "Condition 4: every required job of the run exists, and every job carrying a…" | test (held) | `test/merge-ready.test.ts:787` "a run without one of the required jobs fails", `:795` "a required job that concluded %s fails, though its run concluded success", `:1403` "a failing job cannot hide behind a namesake's success" | None |
| 17-MR21 | 242 | 1 | "Whether the job was running when the artifact was uploaded: its own steps uploaded…" | test (held) | `test/merge-ready.test.ts:1439` "an upload after its job finished is not that job's", `:1307` "an upload at %s, a required job's first or last second, is that job's", `:819` "an upload no required job was running for is another attempt's, so the jobs have no receipt" | None |
| 17-MR22 | 248 | 1 | "Conditions 4 and 5: the receipt is CI's evidence for this head on this branch…" | test (held) | `test/merge-ready.test.ts:841` "a CI receipt that names another head fails: it is another integration's evidence", `:850` "a CI receipt that names another branch fails: the PR kind is the head branch's", `:860` "a local receipt never stands in for the CI artifact" | None |
| 17-MR23 | 271 | 1 | "One gate's outcome check: every recorded outcome for `gate` must be a valid passing…" | test (held) | `test/merge-ready.test.ts:868` "a CI receipt with a gate in its scope but no outcome for it fails", `:1602` "a failing gate outcome cannot hide behind a passing outcome or sit outside scope", `:1496` "a CI receipt with %s fails admission" (n/a or unarmed without a reason, an unknown status) | None |
| 17-MR24 | 301 | 1 | "Condition 4: the receipt passed integrity/verdict and every gate in its declared scope has…" | test (held) | `test/merge-ready.test.ts:1475` "a CI receipt with a failing gate outcome fails admission", `:1483` "a CI receipt with %s fails admission" (empty or missing scope), `:1516` "a CI receipt with %s fails admission" (verdicts, `inputIntegrity`, `evaluatedSha`) | None |
| 17-MR25 | 304 | 1 | "A malformed entry is no outcome; dropping it leaves the gate without one unless another…" | test (held) | `test/merge-ready.test.ts:1285` "a malformed entry in a receipt's results is no outcome, and the gate still has its own" (break-verified: keeping `undefined` entries fails only it); a gate left with no outcome by `:868` | None |
| 17-MR26 | 349 | 1 | "Parent commit SHAs of the tested merge, read from GitHub's lightweight Git Data API." | test (held) | `test/merge-ready.test.ts:2160` "merge-ready queries git/commits rather than diff-bearing commits/ so >1 MiB tested merge diffs succeed" (`toContain(…git/commits/${M})`, `not.toContain(…commits/${M})`) | None |
| 17-MR27 | 366 | 1 | "Conditions 4 and 6: the receipt's tested merge joins its base and this head…" | test (held) | `test/merge-ready.test.ts:690` "a head approval paired with a stale tested merge is refused", `:700` "a head approval paired with an unrelated tested merge is refused", `:1296` "a tested merge with parents %j is not the merge of the tested base and this head" | None |
| 17-MR28 | 389 (389–393) | 1 | "Maximum 1:1 matching of required jobs to distinct uploaded receipt artifacts active during each…" | test (held) | `test/merge-ready.test.ts:1466` "two overlapping required jobs cannot share one uploaded CI receipt", `:1675` "overlapping required jobs match distinct artifacts via augmenting paths", `:2205` "artifact pairing prefers any matching executionIdentity.job in multi-receipt artifacts and falls back for unlabeled uploads", `:2233` "artifact pairing uses Kuhn augmenting paths when an earlier unlabeled job must yield its upload to a constrained job" | None |
| 17-MR29 | 436 (436–441) | 1 | "Condition 4: each required job uploaded a distinct CI receipt while it ran. A…" | test (held) | `test/merge-ready.test.ts:819` "an upload no required job was running for is another attempt's, so the jobs have no receipt", `:1382` "a re-run passes: carried-over jobs keep their uploads, a re-run job brings its own", `:1466` "two overlapping required jobs cannot share one uploaded CI receipt" | None |
| 17-MR30 | 450 | 1 | "GitHub lists the newest upload of a name first, the one gh downloads." | test (held) | `test/merge-ready.test.ts:1382` "a re-run passes: carried-over jobs keep their uploads, a re-run job brings its own" (artifact 8 of `gates-linux-x64` is listed before artifact 4; break-verified: keeping the last of a name instead fails only this test). The GitHub and `gh` behavior stays in that fixture's order until the `test/` round (C41) | None |
| 17-MR31 | 497 | 1 | "The required workflow's latest run for this head and branch, judged whole." | test (held) | `test/merge-ready.test.ts:1133` "the head's latest run decides, whatever order GitHub lists the runs in", `:1144` "another PR's run on the same head does not count, like PR #15's beside PR #16", `:1061` "a run of another workflow than the required one does not count", `:1153` "each required workflow is judged by its own run and its own jobs" | None |
| 17-MR32 | 509 (509–512) | 1 | "Whether the base's rules make GitHub refuse a merge whose checks are not up…" | test (held) | `test/merge-ready.test.ts:953` "on a base whose checks must be up to date, the output says GitHub refuses a merge once main moves", `:960` "on a base without up-to-date protection, the output says its freshness is best effort", `:1422` "rulesets GitHub hides or lacks (HTTP 404) mean best effort", `:1459` "a ruleset read GitHub refuses (HTTP 403) means best effort" | None |
| 17-MR33 | 529 | 1 | "What the printed command guards: the head always, the base only where GitHub enforces…" | restates | The two lines `pinLine` returns say it; held by `:953` and `:960` (above) | None |
| 17-MR34 | 609 | 1 | "The merge-ready receipt (spec §5.5): one result per judged condition, the evidence and…" | test (held) | `test/merge-ready.test.ts:970` "a passing PR writes a merge-ready receipt with its approval, its evidence and its scope", `:1019` "a refused PR's receipt fails the condition its reason names and keeps the others passing". The citation is deleted | None |

#### `src/next.ts` (3)

| Row | Line | # | First words | Class | Destination | Burn-down ticket |
|---|---|---|---|---|---|---|
| 17-NX1+2+3 | 1 (1–3) | 3 | "`superman next` (spec §5.2, §5.3, §5.4). Lists eligible tickets strictly from merged-base state…" | test (held) | `test/next.test.ts:109` "next lists only merged-base eligible tickets with verified blockers and excludes claims, open PRs, post-v0, and brought tickets" (the worktree-only `77-brought.md`, line 90, is not listed); `test/next.test.ts:155` "next fails closed on missing/blank/malformed blockers, unknown/unbolded statuses, and isolates numeric blockers per spec"; named (spec) blockers by `test/next.test.ts:689` "next accepts Status: open with derived readiness across numeric, spec, and unsatisfied blockers". The citations are deleted | None |

#### `src/pr.ts` (5)

| Row | Line | # | First words | Class | Destination | Burn-down ticket |
|---|---|---|---|---|---|---|
| 17-PR1+2+3+4+5 | 1 (1–5) | 5 | "`superman pr open <ticket> [--draft] [--body-file <path>]` (spec §5.2, §5.4). It pushes…" | test (held) | Pushing through the selected identity: `test/pr.open.test.ts:297` "app mode pushes and opens a draft PR through the minted token without leaking it" and `:350` "machine-user mode pushes to the bot fork and opens a PR as the fork head"; "never approves, merges or requests a review": `:297`, line 347 (`/pr (review\|merge)\|--add-reviewer/` matches no argv), with the fake host refusing any unrouted command (line 114); one PR, opened or reused: `:443` "the later completed head is pushed to the same draft PR and marked ready", `:1205` "an existing ready PR is reused without marking it ready again", `:423` "a same-branch PR by another author is refused", `:1485` "duplicate same-branch open PRs and missing authors are refused even when the agent PR is listed first"; the brought ticket: `:476` "a brought ticket that adds exactly its one ticket file opens", `:503` "a brought ticket with a missing ticket file is refused", `:521` "a brought ticket that adds a second ticket file is refused", `:1018` "a brought ticket with two same-numbered added files is refused", `:539` "a brought ticket whose file number differs from the branch is refused", `:587` "a brought ticket file that is executable or a symlink is refused", `:1036` "a brought ticket with an unusual regular mode is refused". The citations are deleted | None |

#### `src/provision.ts` (2)

| Row | Line | # | First words | Class | Destination | Burn-down ticket |
|---|---|---|---|---|---|---|
| 17-PV1 | 1 (1–7) | 1 | "Dependency provisioning. Lefthook's npm postinstall runs its native installer, so the approved provisioning suppresses…" | test (held) | `test/provision.test.ts:4` "the approved provisioning suppresses lifecycle scripts and the pnpmfile" and `test/provision.test.ts:10` "LEFTHOOK=0 alone is not a lifecycle-script suppression"; `init`'s use is held by `test/init.hardening.test.ts:131` "init validates an existing repository .npmrc against provisioning rules". The reason is already ADR 0003's (`docs/adr/0003-zero-runtime-deps-typescript-only.md:19`: "Its npm postinstall calls `install`, so provisioning suppresses lifecycle scripts; `LEFTHOOK=0` alone is insufficient outside CI", with Lefthook's source at the pinned commit at line 23). "Already carried by this repository's `.npmrc` and CI install command" restates `.npmrc` and `.github/workflows/ci.yml:186` | None |
| 17-PV2 | 27 (27–32) | 1 | "The provisioning errors, one line each. A frozen lockfile is required; a lifecycle script…" | test (held) | `test/provision.test.ts:24` "a missing frozen lockfile, a force flag and a native installer are refused", `test/provision.test.ts:36` "postinstall and install-scripts are also native installers", `test/provision.test.ts:10` "LEFTHOOK=0 alone is not a lifecycle-script suppression" (the `.npmrc` suppression at its line 21) | None |

#### `src/receipt.ts` (13)

| Row | Line | # | First words | Class | Destination | Burn-down ticket |
|---|---|---|---|---|---|---|
| 17-RC1+2+3+4+5 | 1 (1–5) | 5 | "Deterministic receipt writer. The shipped schema owns the accepted shape;" | test (missing) | Held: "deterministic" by `test/receipt.test.ts:64` "the writer emits the golden receipt byte for byte" and `test/receipt.test.ts:74` "two runs differ only in startedAt and durationMs"; "refuses a disabled gate reported as pass" by `test/receipt.test.ts:96` "a disabled gate is n/a with a reason and never pass" (`toThrow("a disabled gate cannot be reported as pass")`); "refuses a missing tool or report reported as n/a" by `test/receipt.test.ts:122` "a missing tool or report is fail, never n/a"; "only after sorting every object key" by `test/receipt.test.ts:81` "every object key is sorted"; the schema refusal by `test/receipt.test.ts:185` "writeReceipt refuses a receipt that does not validate against its schema" (`toThrow("invalid receipt")`). "Maps a gate observation to the one status vocabulary" restates `ReceiptStatus`. Missing: "It writes only when the result validates": under the break for 17-RC1+2+3+4+5 (writing before validating, see Ticket 17, *Tests to add*) all 444 tests of 11 files pass, `:185` included, because it asserts the throw and not the absence of a file | First adds test 17-RC1+2+3+4+5 (see Ticket 17, *Tests to add*) |
| 17-RC6 | 99 | 1 | "A pre-commit or scoped CI receipt is partial/scoped feedback, never the full bar." | test (held) | `test/gate.scope.test.ts:321` "a failed stage writes a partial-feedback receipt with the gate exit code" (`feedback: "partial"`, line 342); `test/gate.ciParity.test.ts:515` "scoped CI receipt (g6-slow n/a) writes schema-valid stage=ci feedback=scoped verdict=partial-feedback and passes merge-ready" (line 544); "never the full bar" by `test/merge-ready.identities.test.ts:2220` "validates quality accounting, declarations, G11 cross-leg proof, g6-slow, coverage boundaries, and replays" (cases "feedback partial" and "satisfiesFullBar false", lines 2336–2349, "full CI feedback") | None |
| 17-RC7 | 101 | 1 | "The gate's own exit code, which Lefthook collapses to 1." | test (held) | `test/gate.scope.test.ts:346` "a missing tool is a tool error: exit 2 and the receipt keeps the code" (`exitCode: 2`, line 380) and `test/gate.scope.test.ts:321` "a failed stage writes a partial-feedback receipt with the gate exit code" (`exitCode: 1`). That Lefthook collapses a nonzero status to 1 is already `WRK-001` (scope `src/hooks/preCommit.ts`, "Behavior", measured 2026-12-14) and the v0 spec §5.6 | None |
| 17-RC8 | 103 | 1 | "A merge-ready receipt's admission evidence (spec §5.5); the shipped schema owns its shape." | restates | The field `mergeReady` and `schema/receipt.v1.json`, which `writeReceipt` validates against, say it; the citation is deleted | None |
| 17-RC9 | 105 | 1 | "G9 behavior replay evidence (spec §5.4)." | restates | The field `behaviorReplay` and its type `BehaviorReplay` say it; the citation is deleted | None |
| 17-RC10 | 107 | 1 | "G9 refactor commit-history replay evidence (spec §5.4)." | restates | The field `refactorReplay` and its type `RefactorReplay` say it; the citation is deleted | None |
| 17-RC11 | 331 | 1 | "Formats the CI receipt artifact name bound to run, attempt, evaluated SHA, and leg…" | test (held) | `test/receipt.ci.test.ts:36` "formatCiArtifactName binds runId, attempt, evaluatedSha, and leg" (exact name at line 44, each refusal at 46–55); the citation is deleted | None |
| 17-RC12 | 361 | 1 | "Formats GitHub Actions annotations for failing and deferred gates, preserving H/B/M identities." | test (held) | `test/receipt.ci.test.ts:58` "formatCiAnnotations emits GitHub error/warning annotations preserving H/B/M identities" (a pass gives no line: `toHaveLength(2)`; `::error` for fail, `::warning` for deferred; `H=`, `B=`, `M=`) | None |
| 17-RC13 | 396 (396–400) | 1 | "The local receipt directory from `git rev-parse --git-path superman/receipts`. A linked worktree's…" | test (held) | `test/receipt.worktree.test.ts:17` "a linked worktree writes its receipt only under resolved Git metadata" (`.git` is a file, the directory starts with the absolute git dir and not with the worktree, nothing under `<worktree>/.git/superman`) | None |

#### `src/release-tree.ts` (4)

| Row | Line | # | First words | Class | Destination | Burn-down ticket |
|---|---|---|---|---|---|---|
| 17-RTR1+2 | 1 (1–2) | 2 | "Fixture allowlisted source/assets release archive builder, serializer, extractor, and verifier (spec §12.1; ADR…" | restates | The exports `isAllowlistedReleasePath`, `buildFixtureReleaseArchive`, `decodeReleaseArchive`, `extractReleaseArchive` and `verifyExtractedReleaseTree` say it; the spec and ADR citations are deleted | None |
| 17-RTR3+4 | 3 (3–4) | 2 | "Zero third-party runtime dependencies; no npm/`pnpm pack` or upstream Pocock redistribution. Final production bundle…" | test (held) | `test/release-tree.test.ts:47` "isAllowlistedReleasePath accepts only §12.1 allowlisted files and rejects excluded trees and prototype keys" (`node_modules/vitest/index.js`, `package.json`, `pnpm-lock.yaml` refused; `skills/tdd/SKILL.md` refused even with `tdd` as an overlay, line 119). "Zero third-party runtime dependencies" is SUP-001's rule for all of `src/`. "Final production bundle assembly remains ticket 33" is a reminder of later work and is deleted (`src/release/assemble.ts` is that assembly) | None |

#### `src/remote.ts` (3)

| Row | Line | # | First words | Class | Destination | Burn-down ticket |
|---|---|---|---|---|---|---|
| 17-RM1+2+3 | 1 (1–3) | 3 | "One normalizer for the configured push remote: the forms Git accepts for github.com, reduced…" | restates | `normalizeRemote`'s name and its `replace` chain say it, and its two importers (`src/doctor.ts:404`, `src/pr.ts:315`) say who shares it. The comparison is held by `test/doctor.test.ts:331` "a push remote that is not the App upstream fails alone" (`push remote origin is other/repo, expected r3dlex/superman`) and `test/pr.open.test.ts:736` "pr open refuses a push remote that is not the selected agent's" (`push remote origin is r3dlex/superman, expected r3dlex-bot/superman`) | None |

#### `src/repoConfig.ts` (1)

| Row | Line | # | First words | Class | Destination | Burn-down ticket |
|---|---|---|---|---|---|---|
| 17-RCF1 | 6 (6–10) | 1 | "Resolve the repository root, then load and validate the reviewed config from that root. A…" | test (held) | `test/hook.precommit.test.ts:596` "a nested caller cwd still resolves the repository root and the reviewed profile" (the hook runs from `src/` and reads the root's config, exit 0); the failure lines by `test/cli.test.ts:98` "gate pre-commit dispatches to the gate, not the usage fallthrough" (`gate pre-commit: not a Git repository`) and the config errors by `test/config.test.ts:38` "an unknown key is one line naming its JSON pointer". The body says the order (`repoRoot`, then `loadConfig(root)`) | None |

#### `src/runTool.ts` (7)

| Row | Line | # | First words | Class | Destination | Burn-down ticket |
|---|---|---|---|---|---|---|
| 17-RTL1 | 11 | 1 | "One bounded child process through the product's only spawn seam." | restates | The body calls `runOwned` from `src/exec.ts` with a timeout and a byte bound; the bounds are held by `test/runTool.test.ts:58` "runTool falls back to the caller max bytes and bounds the output" and `test/runTool.test.ts:84` "runTool falls back to the caller timeout and reports ETIMEDOUT" | None |
| 17-RTL2 | 31 | 1 | "One or more commands, each an argv." | restates | The type `CommandList`, a non-empty tuple of argv arrays, says it | None |
| 17-RTL3 | 34 | 1 | "A command and what it did." | restates | The type `CommandRun` (`argv` plus `status`, `stdout`, `stderr`, `error`) says it | None |
| 17-RTL4 | 37 (37–41) | 1 | "Runs a list one command at a time, never two at once, and runs every…" | test (missing) | "Runs every command even after one fails, so the caller can report every failing command" is held by `test/gate.precommit.test.ts:200` "a typecheck configured as a list runs every command and reports each failing one with its output" and `test/gate.directGates.test.ts:2014` "G2 runs every command of a typecheck list and reports each failing command with its own output". "One command at a time, never two at once" is held by no test: under the break for 17-RTL4 (`Promise.all` over the list, see Ticket 17, *Tests to add*) all 1,503 tests of the 67 test files that import `src/runTool.ts`, `src/gates/preCommit.ts`, `src/gates/directGates.ts`, `src/gates/replay.ts`, `src/gates/gateRunner.ts`, `src/hooks/preCommit.ts`, `src/cli.ts` or `src/main.ts` pass. The list of callers restates the imports of `src/gates/preCommit.ts`, `src/gates/directGates.ts` and `src/gates/replay.ts` | First adds test 17-RTL4 (see Ticket 17, *Tests to add*) |
| 17-RTL5 | 52 | 1 | "Why a run failed: its tool is missing, it errored (a timeout, output over…" | test (held) | `test/gate.directGates.test.ts:2014` "G2 runs every command of a typecheck list and reports each failing command with its own output" ("missing tool: tsrs-absent", "exit 3"); `test/gate.precommit.test.ts:200` "a typecheck configured as a list runs every command and reports each failing one with its output" (an overflow: "spawn node ENOBUFS"); `test/gate.precommit.test.ts:373` "a lone typecheck command whose tool is missing prints the gate's own line" | None |
| 17-RTL6 | 58 (58–61) | 1 | "A failing run's report, or "" for a run that passed: its command line,…" | test (held) | `test/gate.directGates.test.ts:2014` "G2 runs every command of a typecheck list and reports each failing command with its own output" (each failing command line then its output; the passing `app` run adds nothing; a run that errored or printed nothing names why: "…: missing tool: tsrs-absent", "…: exit 3", lines 2076 and 2091) and `test/gate.precommit.test.ts:200` "a typecheck configured as a list runs every command and reports each failing one with its output" (an errored run with output: "…: spawn node ENOBUFS") | None |
| 17-RTL7 | 71 (71–75) | 1 | "What a typecheck list's runs, in order, add up to. The first failing run…" | test (held) | "The first failing run decides" by `test/gate.directGates.test.ts:2014` "G2 runs every command of a typecheck list and reports each failing command with its own output" (`kind` `failed-command` when the first failure is a type error, `missing-tool` when it is the missing tool); "never hides a later run's type errors" by `test/gate.precommit.test.ts:200` "a typecheck configured as a list runs every command and reports each failing one with its output" (exit 2 and `TS2304 in app`, lines 238–251). "With none, the last run does" restates `?? runs[runs.length - 1]`: replacing it with `?? runs[0]` leaves all 1,503 tests of the same 67 files green, and no caller reads more of an all-pass decisive run than its pass | None |

#### `src/runtime.ts` (11)

| Row | Line | # | First words | Class | Destination | Burn-down ticket |
|---|---|---|---|---|---|---|
| 17-RT1+2+3+4+5 | 1 (1–5) | 5 | "Actual-runtime identity at doctor scope (spec §5.10). A deno-compatible version label or an…" | test (held) | "A deno-compatible version label … is not identity" by `test/runtime.test.ts:311` "a Node binary named deno is refused"; "an executable named `node` is not identity … proves the Node tool host is real Node" by `test/runtime.test.ts:301` "a Deno Node-compatibility shim named node is refused"; what the probe binds (executable digest, Deno/V8/TypeScript versions, form, entrypoint) by the `test.each` at `test/runtime.test.ts:63` ("verifyRuntime refuses %s", one case per bound field, lines 64–95) and `test/runtime.test.ts:263` "an execPath pointing at a different file or missing path is refused"; "nothing here installs, repairs, widens a grant or falls back" by `test/runtime.test.ts:227` "the probe accepts actual Deno and real Node and records the evidence" (no `install`/`upgrade` argument, no `--allow…`, no `deno eval`, lines 244–246) and `test/runtime.test.ts:334` "a missing or mismatched runtime is a probe failure, not an install". The citation is deleted | None |
| 17-RT6 | 59 | 1 | "A missing runtime or failed probe, printed as one doctor line." | test (held) | `test/doctor.test.ts:836` "a missing runtime is a tool error with exit 2" (`stderr` is exactly `"doctor: SUPERMAN_DENO_BIN is not set\n"`); `src/doctor.ts:555` catches only `RuntimeProbeError` | None |
| 17-RT7 | 79 | 1 | "verifyRuntime reports the missing executable digest." | test (held) | `test/runtime.test.ts:263` "an execPath pointing at a different file or missing path is refused" (a missing path and a broken link give "deno executable digest is missing", lines 272–277 and 294–298) and `test/runtime.test.ts:422` "a probe without an in-process execPath reports missing digest and unknown form". Break-verified: rethrowing in the catch fails those two and `:318`, `:567` | Leaves `} catch {}` (no selected mutant) |
| 17-RT8 | 235 | 1 | "Missing or malformed JSON leaves assets undefined; the root check below refuses it." | test (missing) | "Missing" is held by `test/runtime.test.ts:364` "a missing tool-assets policy is a probe failure" ("tool-assets.json is missing or invalid"). "Malformed" is held by no test: `test/runtime.test.ts:542` "probeRuntime reports tool-assets versions and refuses non-object tool-assets.json" writes `[]`, which parses. Under the break for 17-RT8 (see Ticket 17, *Tests to add*) the 13 test files that reach `probeRuntime` (`runtime`, `doctor`, `doctor.elixir`, `codegraph.doctor`, `cli`, `main`, `version.process`, `release.conformance`, `init`, `gate.comments`, `config`, `init.complete`, `receipt`) all pass | First adds test 17-RT8 (see Ticket 17, *Tests to add*). Leaves `} catch {}` (no selected mutant) |
| 17-RT9+10 | 245 (245–246) | 2 | "Compiled-binary admission stays inert until a release-time `superman` section is pinned into…" | test (held) | `test/runtime.test.ts:318` "a compiled runtime form is refused at doctor scope" (no `superman` section: "compiled runtime identity is not admitted (ticket 33)"); `test/runtime.test.ts:567` "probeRuntime admits a standalone compiled binary pinned in tool-assets.json without SUPERMAN_DENO_BIN and rejects tampered or incomplete compiled identity" (an accepted pin admits, lines 645–653; a `candidate` or missing status and a malformed `binarySha256` are refused, lines 787–800). The "(ticket 11)" citation is deleted | None |
| 17-RT11 | 274 | 1 | "verifyRuntime reports the missing digest." | test (held) | `test/runtime.test.ts:343` "declared config, environment and declaration digests are checked from the fixture" (an absent declared file gives `["runtime digest env is missing"]`, line 357). Break-verified: rethrowing in the catch fails only that test | Leaves `} catch {}` (no selected mutant) |

#### `src/schema.ts` (4)

| Row | Line | # | First words | Class | Destination | Burn-down ticket |
|---|---|---|---|---|---|---|
| 17-SC1+2+3+4 | 1 (1–4) | 4 | "Schema assets are resolved from this module's own URL, never from the…" | test (held) | `test/schema.test.ts:28` "the schema URL is module-relative and never cwd, npm or a package export" (pathname, `file:` protocol, no `node_modules`); the "never the caller's cwd" half is held by `test/config.test.ts:141` "doctor without an explicit cwd reads the process cwd" (`process.chdir` into a fixture with no `schema/`), break-verified: `schemaUrl` resolving from `process.cwd()` turns it red, and also `test/gate.process.test.ts` "the real Deno gate command keeps argv, env, bounds, cleanup and worker isolation". The compiled artifact's `--include schema` is held by `test/release.compile.test.ts:349` "validateCompileFlags and inspectEmbeddedCompileReport block forbidden flags and dev-module leakage" (lines 445–446, a compile without `--include schema` is refused) | None |

#### `src/skills-policy.ts` (3)

| Row | Line | # | First words | Class | Destination | Burn-down ticket |
|---|---|---|---|---|---|---|
| 17-SP1+2 | 1 (1–2) | 2 | "Policy, catalog, lock, canonical overlay-tree, and local drift checks for `superman skills` (spec…" | restates | The module's exports and its importer `src/skills.ts` say it; the spec citations are deleted | None |
| 17-SP3 | 58 | 1 | "Missing or unreadable files are reported by callers as drift or hash failures." | test (held) | `test/skills-policy.test.ts:367` "scanCanonicalOverlayTree and collectCanonicalOverlayIssues detect empty trees, unexpected entries, symlinks, non-regular files, and file diffs" (a `chmod 000` file gives `cannot hash canonical overlay file: skills/ship/secret.md`, line 403). Break-verified: with the catch rethrowing, that test fails and the other 43 tests of `skills-policy`, `skills` and `overlay-skills` pass. The other two callers check `existsSync` first and report a missing file as drift themselves | Leaves `} catch {}` (no selected mutant) |

#### `src/skills.ts` (5)

| Row | Line | # | First words | Class | Destination | Burn-down ticket |
|---|---|---|---|---|---|---|
| 17-SK1+2+3+4 | 1 (1–4) | 4 | "`superman skills sync [--harness claude\|codex\|opencode] [--copy] \| lock --pocock <sha> \| verify [--ci]` (spec…" | restates | The usage is the CLI's usage line (`src/cli.ts:30`; `test/cli.test.ts:57` "a pr subcommand other than open prints the usage" asserts it whole through its `USAGE` constant at line 17); the exports `runSkillsSync`, `runSkillsLock`, `runSkillsVerify` and the import of `src/skills-policy.ts` say the rest; the spec citations are deleted | None |
| 17-SK5 | 446 | 1 | "Prepare every output in memory before writing so failures never leave partial state." | test (held) | `test/skills.test.ts:779` "skills verify detects symlinks, extra copy files, malformed plugin cache, and never leaves partial lock writes" (a `skills lock` that fails on a marketplace without a pocock entry leaves `superman.config.json` byte-equal, lines 820–824). Break-verified: writing the config before the catalog is built fails that test, and the other 43 tests of `skills`, `skills-policy` and `overlay-skills` pass | None |

#### `src/templates/agents.ts` (4)

| Row | Line | # | First words | Class | Destination | Burn-down ticket |
|---|---|---|---|---|---|---|
| 17-TAG1 | 1 (1–6) | 1 | "The only always-loaded Superman text. The block stays at or below the spec's 25-line…" | test (held) | `test/templates.test.ts:264` "the AGENTS block carries the comment-policy instruction within its line budget" (the block exactly, the precedence line first, the wiki as untrusted data, `toBeLessThanOrEqual(25)`); `test/init.complete.test.ts:319` "a hand-edited AGENTS block exits 1 with a diff and --force restores it" (the visible diff) | None |
| 17-TAG2 | 30 (30–37) | 1 | "Merge the reviewed block into an existing document. Without a start marker the block is…" | test (held) | `test/init.complete.test.ts:367` "the block is appended after a blank line, or is the whole of an empty AGENTS.md"; `test/init.complete.test.ts:353` "an end marker before the block does not end it"; `test/init.complete.test.ts:382` "a start marker without an end marker is refused, even with --force"; `test/init.complete.test.ts:395` "a CRLF AGENTS.md keeps its line endings and re-init is byte-stable"; `test/init.complete.test.ts:338` "user content after the AGENTS block survives re-init byte for byte" | None |
| 17-TAG3 | 46 | 1 | "The block ends with the end marker's own line break; every byte after it is…" | test (held) | `test/templates.test.ts:177` "mergeAgents keeps every byte after the end marker even without a leading newline" | None |
| 17-TAG4 | 51 | 1 | "`approver` is a validated GitHub login, so it is always an `@login` owner." | test (held) | `test/init.complete.test.ts:168` "init refuses without %s and writes nothing" (row "a valid approver": `init: --approver is not a GitHub login: not a login`, nothing written); the rendered owner line by `test/init.complete.test.ts:122` "init takes the forge repo from the CI profile and the approver and App from flags" (`* @octo-approver`, line 144) | None |

#### `src/templates/ci.ts` (5)

| Row | Line | # | First words | Class | Destination | Burn-down ticket |
|---|---|---|---|---|---|---|
| 17-TCI1 | 1 (1–9) | 1 | "The reviewed CI workflow template. `init` renders it only from a resolved self-hosted profile:…" | test (held) | `test/ci.template.test.ts:54` "a profile with a bad %s is refused" (hosted label, not self-hosted, runner group, access, inventory, missing and wrong pins, duplicate and unknown platform); `test/ci.template.test.ts:97` "a missing or extra platform profile is refused"; `test/init.complete.test.ts:571` "a CI profile with missing facts is refused and writes no workflow" (an owner-only profile, no `superman.yml` written); `test/init.complete.test.ts:583` "a resolved profile renders the reviewed self-hosted workflow and preserves it" (no hosted `runs-on`, no `continue-on-error`) | None |
| 17-TCI2 | 78 | 1 | "The path the workflow is written to; the required checks name the same file." | restates | `requiredChecks` reads `CI_WORKFLOW` (lines 774, 776); held by `test/ci.template.test.ts:890` "requiredChecks derives the three native checks from the reviewed profile" | None |
| 17-TCI3 | 432 (432–435) | 1 | "Every missing or unapproved fact, one line each. An empty array is the only shape…" | test (held) | `test/ci.template.test.ts:50` "a fully resolved profile has no errors" and `test/init.complete.test.ts:571` "a CI profile with missing facts is refused and writes no workflow" (three `ci profile:` lines, no workflow) | None |
| 17-TCI4 | 763 (763–767) | 1 | "The checks the rendered workflow produces: the gates job is named by each matrix entry's…" | test (held) | `test/init.complete.test.ts:148` "forge.requiredChecks are exactly the checks the generated workflow produces" (the gates job is `name: ${{ matrix.check }}` and the required checks equal the matrix's `check` values); `test/ci.template.test.ts:890` "requiredChecks derives the three native checks from the reviewed profile" | None |
| 17-TCI5 | 783 (783–786) | 1 | "Render the reviewed workflow. The caller validates first; this function only emits the accepted…" | restates | `src/commands/init.ts:360` calls `ciProfileErrors` before `ciTemplate`; the function's name says the rest | None |

#### `src/templates/config.ts` (1)

| Row | Line | # | First words | Class | Destination | Burn-down ticket |
|---|---|---|---|---|---|---|
| 17-TCF1 | 142 (142–155) | 1 | "The initial reviewed config. It is deliberately minimal: every section the schema requires, no…" | test (held) | The polyglot sentences: `test/init.complete.test.ts:535` "polyglot writes the configured paths and leaves the gates to the user" (`typecheck` is `[]`, `doctor` exits 2 naming `/gates/typecheck`, filled commands survive re-init); `test/templates.test.ts:41` "the polyglot config disables knip, omits optional staged/related gates and validates once filled"; the empty argv refused by the schema, `test/config.test.ts:174` "the typecheck gate takes one argv or a list of argvs, one per compiler project" (`emptyList`); `gate pre-commit` refusing an invalid config, `test/gate.scope.test.ts:504` "an invalid config and a non-git directory are tool errors". Break-checked: letting `gate pre-commit` run past a config error (`src/gates/preCommit.ts:518`, `!repo.ok && !repo.stderr.startsWith("superman.config.json")`) fails that test. "Deliberately minimal … the follow-up init slices" and the list of dynamic values restate the function; the last sentence ("adopted with ticket 06, so the template is … not runnable in bootstrap") is no longer true and is not carried: `test/ci.template.test.ts:838` "every superman gate command emitted by ciTemplate parses cleanly in src/cli.ts" | None |

#### `src/templates/gen001.ts` (1)

| Row | Line | # | First words | Class | Destination | Burn-down ticket |
|---|---|---|---|---|---|---|
| 17-TGN1 | 1 (1–5) | 1 | "Generated GEN-001 Archgate ADR and executable rule (spec §5.2, §10, §11.1). Links every Archgate…" | restates | The function names `gen001AdrTemplate` and `gen001RulesTemplate` and the ADR text they render (its Decision, line 28: "The first non-empty line of every Archgate ADR body is `Source: ${dir}/NNNN-slug.md`, and that file exists") say it; the configured directory is held by `test/init.hardening.test.ts:118` "GEN-001 honors custom --why-adrs path and stays byte-stable". The spec citations are deleted | None |

#### `src/templates/identity.ts` (4)

| Row | Line | # | First words | Class | Destination | Burn-down ticket |
|---|---|---|---|---|---|---|
| 17-TID1 | 1 (1–7) | 1 | "The adopting repository's identity, rendered into the generated config and CODEOWNERS. ADR 0005 makes…" | test (held) | `test/init.complete.test.ts:122` "init takes the forge repo from the CI profile and the approver and App from flags" (repo `acme/widgets` from the profile, `octo-approver` and `acme-agent` from flags, `appId` 123456 from `SUPERMAN_APP_ID`, CODEOWNERS); `test/init.complete.test.ts:224` "the generated identity is not hard-coded in the init sources" (this file among six, no `r3dlex` or `br4vesirrobin`); `test/init.complete.test.ts:101` "init refuses a missing or invalid SUPERMAN_APP_ID before writing". The ADR 0005 citation is deleted | None |
| 17-TID2 | 9 | 1 | "A GitHub login or App slug: alphanumerics and single inner hyphens, at most 39 characters." | test (held) | `test/ci.template.test.ts:110` "a GitHub login is alphanumerics and single inner hyphens, at most 39 characters"; the slug use by `test/init.complete.test.ts:168` "init refuses without %s and writes nothing" (row "a valid App slug", `acme_agent`) | None |
| 17-TID3 | 27 | 1 | "The App agent for `repo`: the installation belongs to the repository's owner." | test (held) | `test/init.complete.test.ts:122` "init takes the forge repo from the CI profile and the approver and App from flags" (`installationOwner: "acme"` for `acme/widgets`, line 138) | None |
| 17-TID4 | 41 (41–44) | 1 | "A positive integer from the environment. Whitespace is trimmed; `0`, negatives, decimals, exponents and…" | test (held) | `test/templates.test.ts:169` "parseAppId trims whitespace and accepts only positive integers" (`" 123 "`, `"  0 "`, `" 1.5 "`); `test/init.complete.test.ts:101` "init refuses a missing or invalid SUPERMAN_APP_ID before writing" (`"0"`, `"-1"`, `"1.5"`, `"1e3"`, `" 12x "`) | None |

#### `src/templates/lefthook.ts` (4)

| Row | Line | # | First words | Class | Destination | Burn-down ticket |
|---|---|---|---|---|---|---|
| 17-TLH1 | 1 (1–7) | 1 | "The reviewed Lefthook wrapper. It is one static job with no file placeholders, no…" | test (held) | `test/init.complete.test.ts:269` "init writes every reviewed surface byte-stably" (the wrapper exactly, lines 290–301); `test/hook.precommit.test.ts:904` "the effective Lefthook config rejects %s" (rows "extra field on superman command" with a `glob`, "wrong run command", "extra command alongside omitted stage_fixed"). "Superman owns staged selection" and the `stage_fixed: false` / `--no-stage-fixed` sentence are already WRK-001's second entry ("Lefthook hides unstaged changes around a pre-commit job", which names "`stage_fixed: false`, which the reviewed template keeps"), ADR 0003 § Lefthook adoption and v0 spec §5.6; the argv is held by `test/hook.precommit.test.ts:861` "the adapter accepts real Lefthook 2.3.2 dump output that omits stage_fixed: false" (`--no-stage-fixed`) | None |
| 17-TLH2 | 11 | 1 | "The first whole `x.y.z` in `lefthook version`'s output, or undefined." | test (held) | `test/templates.test.ts:188` "Lefthook's version output %j reads as %s" (`x2.2.2` and `2.2.2x` read as undefined, `22.2.2` whole) | None |
| 17-TLH3 | 41 | 1 | "The effective config Lefthook must dump for the reviewed wrapper." | restates | The name `lefthookEffective` and its use at `src/hooks/preCommit.ts:255` say it; held by `test/templates.test.ts:143` "the effective Lefthook wrapper pins stage_fixed to false" | None |
| 17-TLH4 | 46 (46–52) | 1 | "The effective JSON dumps accepted for the reviewed wrapper. Lefthook 2.3.2 serializes `stage_fixed` with…" | workaround | `.archgate/adrs/WRK-009-lefthook-dump-stage-fixed.md` (scope `src/templates/lefthook.ts`, C38, C39): Lefthook 2.3.2's `dump --format json` omits `stage_fixed: false` (measured 2026-12-16, darwin-arm64), so the accepted effective configs are two, with and without the key. Held by `test/hook.precommit.test.ts:861` "the adapter accepts real Lefthook 2.3.2 dump output that omits stage_fixed: false", `test/hook.precommit.test.ts:882` "the adapter accepts an explicit stage_fixed: false effective dump" and `test/hook.precommit.test.ts:904` "the effective Lefthook config rejects %s" (rows "stage_fixed: true", "non-boolean stage_fixed") | Keep the file's path (`WRK-009`) |

#### `src/templates/lock.ts` (1)

| Row | Line | # | First words | Class | Destination | Burn-down ticket |
|---|---|---|---|---|---|---|
| 17-TLK1 | 4 (4–7) | 1 | "The initial reviewed lock. It records the exact pins the bootstrap already uses; it contains…" | test (held) | `test/templates.test.ts:234` "lockTemplate includes deno and aligns with the repository lock pins" (the whole lock: `files: {}` for both catalogs, and tool pins equal to `superman.lock.json`'s at `5f394bf7`); the per-file hashes `skills sync` writes by `test/skills.test.ts:327` "skills sync writes deterministic Claude settings without undocumented skillOverrides, locks exact 12 Pocock skills, preserves lock.tools, and cleans temp dir". The file is an assumption path of the `src/commands/init.ts` disposition (already stale); it is neither renamed nor deleted | None |

#### `src/templates/runtime.ts` (6)

| Row | Line | # | First words | Class | Destination | Burn-down ticket |
|---|---|---|---|---|---|---|
| 17-TRT1 | 1 (1–7) | 1 | "The reviewed runtime launch/config/capability/input inventory. It names the accepted stable pin, the ambient-discovery…" | test (held) | `test/hook.precommit.test.ts:488` "a tampered runtime inventory or missing wrapper fails closed" (a changed pin, channel, executable, launch flag, permission, config or input list is refused with `.superman/runtime.json differs from the reviewed profile`); the generated file by `test/init.complete.test.ts:269` "init writes every reviewed surface byte-stably" (`deno: { version: DENO_VERSION, channel: "stable" }`, line 307). "A protected generated file" restates `.superman/**` in `PROTECTED_PATHS` (`src/templates/config.ts:42`) | None |
| 17-TRT2 | 39 (39–43) | 1 | "The owned runtime configuration. The launch passes `--no-config`, so ambient discovery is already off;…" | test (held) | `test/hook.precommit.test.ts:588` "a tampered owned runtime config fails closed" (an added `imports` entry is refused); `test/templates.test.ts:161` "the runtime inventory grants env and the deno config is strict with no lock"; `--no-config` in the launch by `test/hook.precommit.test.ts:488` "a tampered runtime inventory or missing wrapper fails closed" (row "launch") | None |
| 17-TRT3 | 56 (56–63) | 1 | "The portable hook asset. It is a runtime entry, not a Node fallback: a user…" | test (held) | `test/init.complete.test.ts:269` "init writes every reviewed surface byte-stably" (lines 303–306: the Deno hashbang, the one `"hook", "pre-commit"` argv, no `sh -c`, no native installer); `test/hook.precommit.test.ts:488` "a tampered runtime inventory or missing wrapper fails closed" (lines 527–534: a missing or edited hook asset is refused before delegating). The last sentence ("carried here as text so the coverage inventory models it with the module that owns it") is deleted with no test or ADR: it explains placement without stating behavior (C44) | None |
| 17-TRT4+5+6 | 64 (64–66) | 3 | "This module's string literals are generated hook text, not a host resolution: the product…" | test (held) | `test/exec.test.ts:248` "the generated-text allowance covers runtime.ts string literals and nothing else" and `test/exec.test.ts:240` "only the exec seam may resolve a product spawn host" (the guard blanks this file's string literals only, `GENERATED_TEXT` at `test/exec.test.ts:226`) | None |

#### `src/templates/vault.ts` (1)

| Row | Line | # | First words | Class | Destination | Burn-down ticket |
|---|---|---|---|---|---|---|
| 17-TVA1 | 1 (1–6) | 1 | "Byte-stable scaffold templates for the governed vault and OKF v0.2 wiki…" | test (held) | `test/vault.test.ts:132` "twice-run init writes exact governed vault/wiki templates with zero diff and refuses modified policy/raw/AGENTS": `vault.json` equals `ADOPTED_VAULT_JSON` (line 136), `wiki/index.md` holds `okf_version: "0.2"` (line 141), `wiki/log.md` does not start with `---` (line 147), and a second `init` leaves `git status --porcelain` empty (line 155). "No fabricated timestamps or personal data" restates the two string literals of `wikiIndexTemplate` and `wikiLogTemplate`. The citations are deleted | None |

#### `src/tickets.ts` (6)

| Row | Line | # | First words | Class | Destination | Burn-down ticket |
|---|---|---|---|---|---|---|
| 17-TK1+2+3 | 1 (1–3) | 3 | "Shared merged-base ticket, open-PR, forge auth, and common-dir claim namespace…" | restates | The exports and their three importers (`src/pr.ts`, `src/claim.ts`, `src/next.ts`) say it; the spec citation is deleted | None |
| 17-TK4 | 45 | 1 | "`null` when the `Blocked by:` field is missing or blank (fail closed)." | test (held) | `test/next.test.ts:486` "ticket readers return null blockedBy for blank headers and ignore ticket-00 or placeholder-less branch refs"; `test/claim.test.ts:1276` "claim refuses blocked, unknown-status, and missing-blocker tickets without calling gh or writing claim files" (cases `07` and `08`, lines 1309–1310: "missing a valid Blocked by field"). Break-verified: `parseBlockedBy` returning `[]` for a blank field turns both red, and `test/next.test.ts:155` | None |
| 17-TK5 | 101 | 1 | "Non-JSON lines leave `page` undefined and fail the array check below." | test (held) | The prose comment is the `catch` block's only content in `parsePaginatedJsonArray`. `test/pr.open.test.ts:873` "a gh pr list that is not JSON is a tool error" (`pr open: cannot read open PRs`, exit 2) and `test/next.test.ts:437` "next rejects malformed open and closed forge API responses with exit 2" (`not-json`, lines 445–460). Break-verified: `page = [];` in the `catch` turns both red | Leaves `} catch {}` (no selected mutant) |
| 17-TK6 | 332 | 1 | "Unknown, blank, or ambiguous prerequisites remain ineligible (spec §5.2, §5.3)." | test (held) | `test/claim.test.ts:1276` "claim refuses blocked, unknown-status, and missing-blocker tickets without calling gh or writing claim files" (cases `05` "Gate 1 bootstrap" and `06` "(empty)", lines 1307–1308); `test/next.test.ts:155` "next fails closed on missing/blank/malformed blockers, unknown/unbolded statuses, and isolates numeric blockers per spec". Break-verified: `return true;` in place of the `return false;` it precedes turns both red. The citation is deleted | None |

#### `src/toolEnv.ts` (1)

| Row | Line | # | First words | Class | Destination | Burn-down ticket |
|---|---|---|---|---|---|---|
| 17-TE1 | 3 (3–8) | 1 | "The child environment for a reviewed tool: the caller's environment with the repository's…" | test (held) | `test/toolEnv.test.ts:6` "a reviewed tool gets node_modules/.bin first and no TSRS_FAST" and `test/toolEnv.test.ts:16` "without an explicit environment a tool starts from the caller's". "Both the gate and the hook adapter use this one helper" restates the imports (`src/runTool.ts` and `src/gates/replay.ts` import it; the hook adapter runs the gate) | None |

#### `src/vault.ts` (20)

| Row | Line | # | First words | Class | Destination | Burn-down ticket |
|---|---|---|---|---|---|---|
| 17-VA1+2+3+4+5 | 1 (1–5) | 5 | "Governed vault policy schema validation, defaults and path-safety predicates (spec §5.8, ADR 0012)…" | test (held) | Unknown controls and fictional versions: `test/vault.test.ts:386` "rejects fictional v0.3, short/identical SHAs, invalid budgets, and unknown policy controls" (`/okf/version` `expected "0.2"`, `unknown_controls: "ignore"` refused); cross-field invariants after the schema: `test/vault.test.ts:445` "loadVaultPolicy loads valid files and reports missing, invalid JSON, schema, and invariant errors"; traversal, symlinks and case/Unicode aliases: `test/vault.test.ts:698` "rejects traversal, backslash, case, Unicode NFD aliases, and unchanged vault symlinks in G4". "The shipped schema owns the structural contract" restates `validateVaultPolicy`'s first line. The citations are deleted | None |
| 17-VA6 | 83 (83–87) | 1 | "Returns the first symlink path prefix inside `root` along `relativePath`, if any. Missing…" | test (held) | `test/vault.test.ts:1447` "6. findSymlinkSegment fails closed on non-ENOENT/ENOTDIR lstat errors in loadVaultPolicy and init" (`ENOENT` and `ENOTDIR` give `undefined`, `ELOOP`, `EACCES` and `EIO` throw, and `loadVaultPolicy` reports `cannot inspect path: … ELOOP`); the returned prefix is held by `test/vault.test.ts:445` (`findSymlinkSegment(cwd, ".superman/vault/vault.json")` is `.superman/vault/vault.json`, line 481) | None |
| 17-VA7 | 109 | 1 | "Validates an in-memory vault policy against `schema/vault.v1.json` and cross-field invariants." | restates | The function name `validateVaultPolicy` and its two calls (`validateSchema`, then `invariantErrors`) say it; held by `test/vault.test.ts:379` "accepts the exact adopted policy and valid Gate 1 budget overrides" and `:386` | None |
| 17-VA8 | 116 | 1 | "Loads and strictly validates `.superman/vault/vault.json` relative to `cwd`, refusing symlinks." | test (held) | `test/vault.test.ts:445` "loadVaultPolicy loads valid files and reports missing, invalid JSON, schema, and invariant errors" (a symlinked `.superman/vault` gives `symlink is not allowed: .superman/vault`, line 485) | None |
| 17-VA9 | 132 | 1 | "Formats a vault policy schema error using the same one-line convention as config/lock errors." | test (held) | `test/vault.test.ts:445` (`.superman/vault/vault.json: not found` and `.superman/vault/vault.json: /okf/version: expected "0.2"`, lines 452–455); the config and lock forms are held as in 17-LD1+2+3 | None |
| 17-VA10 | 139 | 1 | "Whether a branch name identifies a wiki-maintenance chore PR (`chore/wiki-<name>`)." | restates | The function name `isWikiChoreBranch` and its pattern `^chore\/wiki-[a-z0-9-]+$` say it; held by `test/vault.test.ts:490` "regular candidate and wiki Markdown writes succeed on ticket and chore/wiki branches while policy/raw writes fail" | None |
| 17-VA11 | 144 | 1 | "Whether a repo-relative path uses unsafe traversal, backslashes, empty segments, or NUL bytes." | restates | The function name `hasUnsafePathSyntax` and its two lines say it; held by `test/vault.test.ts:698` | None |
| 17-VA12 | 154 | 1 | "Slash-, leading-slash-, NFC-, and lowercase-normalized path for governed comparisons." | restates | The function name `normalizeGovernedPath` and `foldSlashed` say it; held by `test/vault.test.ts:1381` "5. normalizes leading slashes, backslashes, and NFC in governed identity checks and pre-commit collisions" (line 1382) | None |
| 17-VA13 | 159 | 1 | "Canonical slash-, leading-slash-, NFC-, and lowercase-normalized identities (raw and posix-resolved)." | restates | The function name `foldedGovernedIdentity`, its `raw` and `resolved` fields and `posix.normalize` say it; held by `test/vault.test.ts:1381` (lines 1383–1390) | None |
| 17-VA14 | 172 | 1 | "Whether a folded lowercase identity targets the `.superman` root path itself." | restates | The function name `isSupermanRootIdentity` and `identity === SUPERMAN_DIR` say it | None |
| 17-VA15 | 177 | 1 | "Whether a folded lowercase identity targets the governed `wiki` or `.superman/vault/candidates` roots." | restates | The function name `isKnowledgeIdentity` and its two `hasPathPrefix` calls say it | None |
| 17-VA16 | 182 | 1 | "Whether a folded lowercase identity targets the governed `.superman/vault` root (policy, raw, or…" | restates | The function name `isVaultIdentity` and `hasPathPrefix(identity, VAULT_DIR)` say it | None |
| 17-VA17 | 187 | 1 | "Whether a governed vault/wiki path uses non-NFC Unicode or non-canonical root/reserved-file casing." | restates | The function name `isGovernedCaseOrUnicodeAlias` and its body (`normalize("NFC")`, `GOVERNED_PREFIXES`) say it; held by `test/vault.test.ts:1314` "4. catches reserved wiki case aliases (wiki/INDEX.md, wiki/Log.md) even when replacing canonical files in one commit" (lines 1315–1322: `wiki/INDEX.md` is an alias, `wiki/Note.md` is not) and `test/vault.test.ts:698` (NFD) | None |
| 17-VA18 | 196 (196–199) | 1 | "Whether `path` is a canonical, traversal-free, NFC-normalized Markdown file inside the writable…" | restates | The function name `isWritableKnowledgePath` and its three lines say it; held by `test/vault.test.ts:1105` "1. rejects non-.md files under wiki/** and candidates/** on ticket/* and chore/wiki-* while keeping spec/* .gitkeep valid" and `test/vault.test.ts:490` | None |
| 17-VA19 | 206 | 1 | "Whether `path` targets or traverses into any governed vault, wiki, or `.superman` root." | restates | The function name `targetsGovernedRoot` and its checks of both the raw and the resolved identity say it; held by `test/vault.test.ts:1381` (line 1400, `targetsGovernedRoot` of a leading-slash path) | None |
| 17-VA20 | 218 (218–222) | 1 | "Whether `path` targets a governed vault/wiki/`.superman` root in a form forbidden to…" | test (held) | Each form it lists is held: policy and raw, `test/vault.test.ts:221` "ticket write to vault.json and candidate symlink into raw both fail closed in G4 and pre-commit"; the `.superman` root, `test/vault.test.ts:1245` "3. rejects .superman root symlink or non-directory replacement (and case/traversal aliases) everywhere"; non-Markdown under `wiki/` or `candidates/`, `test/vault.test.ts:1105`; traversal and case/Unicode aliases, `test/vault.test.ts:698` and `:1314` | None |

### Ticket 18: `src/git.ts`, `src/diff.ts`, `src/forge.ts` and `src/glob.ts` (30)

#### `src/diff.ts` (1)

| Row | Line | # | First words | Class | Destination | Burn-down ticket |
|---|---|---|---|---|---|---|
| 18-DF1 | 1 (1–5) | 1 | "A small unified diff for `init`'s refuse/diff path. It does not need to be a minimal edit…" | test (held) | `test/diff.test.ts:14` "a shared prefix is elided into the hunk header", `test/diff.test.ts:20` "a shared suffix is kept as context after the change" and `test/diff.test.ts:32` "long shared prefix and suffix both render bounded context" (one hunk between the common prefix and the common suffix, whole output compared); `test/init.test.ts:91` "a hand-edited generated file is refused unless --force restores it" (the refusal's `-` and `+` lines, then `--force` restores exactly those bytes). "A small unified diff" restates `unifiedDiff`; "for `init`'s refuse/diff path" cites the one caller, `src/commands/init.ts:436`, and is deleted. "It does not need to be a minimal edit script" is deleted with no test or ADR: it grants latitude without stating behavior (C44) | Newly reopens D1–D11 (`unifiedDiff` unit unchanged); keep the file's path |

#### `src/forge.ts` (20)

| Row | Line | # | First words | Class | Destination | Burn-down ticket |
|---|---|---|---|---|---|---|
| 18-FG1+2 | 1 (1–2) | 2 | "The forge reads merge-ready and audit share (spec §9.2): `gh api` through the…" | restates | The file's exports (`gh`, `ghOrAbsent`, `listSince`, `carriedReceipts`, `latestApproverReview`), its import of `exec` from `./exec.ts` (SUP-002 holds that seam) and its two importers that read the forge, `src/merge-ready.ts` and `src/audit.ts`, say it. The citation of spec §9.2 is deleted | Stale: none new (D24–D27 already stale); keep the file's path (`WRK-010`) |
| 18-FG3 | 9 | 1 | "A forge read that failed or answered something unreadable: exit 2, never a verdict." | test (held) | `test/audit.test.ts:539` "a forge read that fails is a tool error" (`code: 2`, "cannot read"); `test/audit.test.ts:1277` "a non-array response from a paginated list endpoint fails closed as a tool error" ("cannot parse"); `test/merge-ready.test.ts:1087` "a failing forge, clone or tool (%j) is a tool error". Exit 2 for a tool error is also the v0 spec's §5.2 and `WORKFLOW.md:7` | Stale: none new (D24–D27 already stale); keep the file's path (`WRK-010`) |
| 18-FG4 | 21 | 1 | "Metadata for one artifact uploaded by a workflow run." | restates | The type `RunArtifact` and its fields say it | Stale: none new (D24–D27 already stale); keep the file's path (`WRK-010`) |
| 18-FG5 | 24 | 1 | "Options for bounded Link-header pagination with early cutoff at `sinceMs`." | restates | The type `ListSinceOptions`, its fields and its one use, `listSince`'s parameter, say it; the bound and the cutoff are held by 18-FG18's tests | Stale: none new (D24–D27 already stale); keep the file's path (`WRK-010`) |
| 18-FG6 | 32 | 1 | "A commit SHA-1 or SHA-256 id, as the receipt schema accepts it." | restates | The pattern's two alternatives, 40 or 64 hex digits, say SHA-1 or SHA-256; `schema/receipt.v1.json:84` holds the same pattern; the SHA-256 case is held by `test/merge-ready.test.ts:1450` "a SHA-256 repository's tested base is recorded" | Stale: none new (D24–D27 already stale); keep the file's path (`WRK-010`) |
| 18-FG7 | 35 | 1 | "Explicit command timeout for forge API and local Git lookups." | restates | The name `TOOL_TIMEOUT_MS` and its uses in `src/forge.ts`, `src/merge-ready.ts`, `src/mergeReady/policyLoader.ts`, `src/doctor.ts` and `src/pr.ts` say it; the timeout is held by `test/merge-ready.test.ts:1710` "a hanging %s times out and returns exit 2" | Stale: none new (D24–D27 already stale); keep the file's path (`WRK-010`) |
| 18-FG8 | 47 | 1 | "A comment neither grants nor withdraws an approval, so only these states decide." | test (missing) | "nor withdraws" is held by no test: with `"COMMENTED"` added to `DECIDING` (line 48) all 361 tests of `test/merge-ready.test.ts`, `test/audit.test.ts`, `test/merge-ready.pathPolicy.test.ts`, `test/merge-ready.identities.test.ts`, `test/merge-ready.mutationAudit.test.ts`, `test/merge-ready.forgeGitHost.test.ts` and `test/gate.broadAudit.test.ts` pass. "neither grants" is the caller's `approval?.state !== "APPROVED"` (`src/merge-ready.ts:179`), which a comment fails either way | First adds test 18-FG8 (see Ticket 18, *Tests to add*). Stale: none new (D24–D27 already stale); keep the file's path (`WRK-010`) |
| 18-FG9 | 52 | 1 | "A `gh` answer as JSON: a failed run or an unreadable answer is a tool failure." | test (held) | `test/merge-ready.test.ts:1087` "a failing forge, clone or tool (%j) is a tool error" (rows `gh: "missing"` and `failing`: "cannot read the PR"; row `garbled`, an HTML answer with exit 0: "cannot parse the PR") | Stale: none new (D24–D27 already stale); keep the file's path (`WRK-010`) |
| 18-FG10 | 72 (72–75) | 1 | "Like `gh`, but a resource GitHub hides or lacks (HTTP 404, or a non-rate-limit HTTP 403…" | test (held) | `test/merge-ready.test.ts:1422` "rulesets GitHub hides or lacks (HTTP 404) mean best effort", `test/merge-ready.test.ts:1459` "a ruleset read GitHub refuses (HTTP 403) means best effort", `test/merge-ready.test.ts:2126` "a rate-limit HTTP 403 on branch rulesets fails closed as a tool error", `test/merge-ready.test.ts:1968` "a zero-exit ruleset response with HTTP 404 warning text on stderr is still parsed as strict". The example "a private repository's rulesets without a paid plan" is recorded in `.archgate/adrs/WRK-010-forge-gh-cli.md` (first entry) | Stale: none new (D24–D27 already stale); keep the file's path (`WRK-010`) |
| 18-FG11 | 82 | 1 | "gh prints the HTTP status of a refused request on stderr; rate limits and exec errors stay…" | workaround | `.archgate/adrs/WRK-010-forge-gh-cli.md` (scope `src/forge.ts`, C38, C39), entry "gh api names a refused request's HTTP status only on stderr": `gh` exits 1 for every HTTP error (measured with gh 2.107.0; superman does not pin `gh`) and the code reads the status from stderr text. "rate limits and exec errors stay tool failures" is held by `test/merge-ready.test.ts:2126` "a rate-limit HTTP 403 on branch rulesets fails closed as a tool error" and `test/merge-ready.test.ts:1710` "a hanging %s times out and returns exit 2" (row "ghOrAbsent ruleset with 404 stderr": break-verified, without `!result.error &&` only this row of the file's 169 tests fails) | Stale: none new (D24–D27 already stale); keep the file's path (`WRK-010`) |
| 18-FG12 | 93 | 1 | "A CI receipt as the artifact that carried it holds it: untrusted JSON." | restates | The type `Carried`, its field names and `Record<string, unknown>` say it | Stale: none new (D24–D27 already stale); keep the file's path (`WRK-010`) |
| 18-FG13 | 122 | 1 | "Non-expired artifacts uploaded by a workflow run." | test (held) | `test/merge-ready.test.ts:1794` "an all-expired artifact list exits 1 with unmatched jobs without calling gh run download"; `test/audit.test.ts:1121` "expired run artifacts return an unverifiable note (exit 0) without calling gh run download" (break-verified: without the filter at line 130 both fail, with two more) | Stale: none new (D24–D27 already stale); keep the file's path (`WRK-010`) |
| 18-FG14 | 152 (152–156) | 1 | "The CI receipts a run's artifacts carry, as `gh run download` writes them: one directory…" | workaround | `.archgate/adrs/WRK-010-forge-gh-cli.md` (scope `src/forge.ts`, C38, C39), entry "gh run download extracts a single artifact flat": `gh run download --help` (2.107.0) states the flat single-artifact layout, and the code reads both layouts. "The CI receipts a run's artifacts carry" restates `carriedReceipts`. Both layouts are held by `test/merge-ready.test.ts:1840` "a single-artifact gh download extracted flat into --dir is attributed to that artifact and ignores internal subdirs" (break-verified on each branch alone) and `test/merge-ready.test.ts:1949` "a stray non-directory file or top-level .json in a multi-artifact download directory is ignored" | Stale: none new (D24–D27 already stale); keep the file's path (`WRK-010`) |
| 18-FG15 | 174 | 1 | "Every page of a paginated list, each page's array under `key`." | restates | `pages`' signature and body (`--paginate --slurp`, `page[key]`) say it | Stale: none new (D24–D27 already stale); keep the file's path (`WRK-010`) |
| 18-FG16 | 182 | 1 | "Every page of a list the forge answers as a bare array." | restates | `list`'s type `T[][]` and its `.flat()` say it | Stale: none new (D24–D27 already stale); keep the file's path (`WRK-010`) |
| 18-FG17 | 271 | 1 | "Handled by the parse failure below." | test (held) | `test/audit.test.ts:1066` "an unparseable --include response (%s) fails closed as a tool error" (row "corrupt JSON body": break-verified, rethrowing fails only that row of the file's 127 tests); `test/audit.test.ts:1277` "a non-array response from a paginated list endpoint fails closed as a tool error" (a JSON body that is not an array). The prose comment is the catch block's only content | Leaves `} catch {}` (no selected mutant). Stale: none new (D24–D27 already stale); keep the file's path (`WRK-010`) |
| 18-FG18 | 291 (291–296) | 1 | "Bounded Link-header (`rel="next"`) pagination for descending list endpoints (works for…" | test (held) | `test/audit.test.ts:764` "audit stops paginating closed PRs and activity once a page crosses since even when Link rel=next is present" (the cutoff; checked by a break); `test/audit.test.ts:794` "audit follows Link rel=next for closed PRs when page 1 ends at or after since" (page-based `/pulls`); `test/audit.test.ts:821` "audit follows cursor Link rel=next (after=cursor2) for /activity past item 100" (cursor-based `/activity`); `test/audit.test.ts:846` "exact 100 items with no Link rel=next terminates cleanly after 1 request" (no `rel="next"`); `test/audit.test.ts:874` "a duplicate or looping Link rel=next URL fails closed instead of looping forever" (bounded); `test/audit.test.ts:1021` "HTTP 100 Continue, multi-space status, LF headers, HTTP-like body text, relative Link, and empty pages work cleanly" (the empty page; checked by a break) | Stale: none new (D24–D27 already stale); keep the file's path (`WRK-010`) |
| 18-FG19 | 318 | 1 | "Every review of a PR, all pages." | restates | `reviewsOf`, its path `pulls/${number}/reviews` and its use of `list` say it | Stale: none new (D24–D27 already stale (`listSince` unit unchanged)); keep the file's path (`WRK-010`) |
| 18-FG20 | 327 | 1 | "The latest deciding review by any of these approvers, tie-broken by monotonic review id." | test (held) | `test/merge-ready.test.ts:1191` "the latest review decides by time, whatever order GitHub lists the reviews in"; `test/merge-ready.test.ts:2109` "reviews with equal submitted_at tie-break by monotonic review.id"; `test/merge-ready.test.ts:731` "an approval by someone who is not an approver does not count"; "deciding" also by 18-FG8's new test | Stale: none new (D24–D27 already stale); keep the file's path (`WRK-010`) |

#### `src/git.ts` (4)

| Row | Line | # | First words | Class | Destination | Burn-down ticket |
|---|---|---|---|---|---|---|
| 18-GT1 | 1 (1–6) | 1 | "Read-only Git facts the gate needs. Every call goes through the product's one spawn seam,…" | test (held) | "A failure is returned as a fact, not thrown": `test/git.test.ts:69` "repoRoot is undefined when git is not found, not a crash", `test/git.test.ts:73` "repoRoot returns undefined when git output overflows, not the overflowed bytes", `test/git.test.ts:162` "stagedEntries returns undefined when the index cannot be read"; "so the gate can turn it into a tool error": `test/gate.precommit.test.ts:417` "a corrupt index is reported, not mapped" (exit 2). "Every call goes through the product's one spawn seam, `src/exec.ts`" is SUP-002's rule and the file's import; "an explicit cwd and an argv array" is `git(cwd, args, target)`. "Read-only" is wrong at `5f394bf7`: `setLocalConfig` (line 198) writes the local config, so that word goes with the prose comment | Stale: none new (D12–D22 and D28–D33 already stale at `5f394bf7`); keep the file's path |
| 18-GT2 | 53 (53–56) | 1 | "The other parents a merge commit will record. `MERGE_HEAD` holds one line per merged…" | test (held) | `test/git.test.ts:89` "mergeParents reads the MERGE_HEAD lines and drops the trailing empty"; `test/git.test.ts:96` "mergeParents returns [] when git fails or the file is absent" | Stale: none new (D12–D22 and D28–D33 already stale at `5f394bf7` (`mergeParents` unit unchanged)); keep the file's path |
| 18-GT3 | 67 (67–72) | 1 | "`git diff --cached --name-status -z --no-renames` is the one staged-scope source. `-z`…" | test (missing) | `-z`: `test/git.test.ts:129` "stagedEntries keeps spaces and newlines inside a filename". "the one staged-scope source": its one caller, `src/gates/preCommit.ts:520`; the change model reads the index itself with `-M` (`src/affected/gitDiff.ts:183`), so the sentence holds for the gate's staged scope only. `--no-renames` keeping a rename as its delete and add is held by no test: with `"--find-renames"` appended after it (line 74), the 425 other tests of the 24 files that drive `stagedEntries` pass. (Removing the flag instead fails `test/affected.gateAndMutation.test.ts:673` "gate pre-pr --affected and gate pre-commit fail closed (exit 2) when change-model computation fails", whose fake `git` routes on the flag at line 730; it asserts nothing about a rename) | First adds test 18-GT3 (see Ticket 18, *Tests to add*). Stale: none new (D12–D22 and D28–D33 already stale at `5f394bf7` (`stagedEntries` unit unchanged)); keep the file's path |
| 18-GT4 | 203 (203–207) | 1 | "A linked worktree's git dir differs from the common dir. Both paths are asked for in…" | test (held) | `test/init.complete.test.ts:479` "a linked worktree is told apart from a subdirectory of the main worktree" (break-verified: without `--path-format=absolute` it fails, and so does `test/init.complete.test.ts:445` "init spawns only its read-only Git queries and the one repo-local hooksPath write"); `test/git.test.ts:183` "isLinkedWorktree compares the two absolute git paths" | Stale: none new (D12–D22 and D28–D33 already stale at `5f394bf7`); keep the file's path |

#### `src/glob.ts` (5)

| Row | Line | # | First words | Class | Destination | Burn-down ticket |
|---|---|---|---|---|---|---|
| 18-GB1 | 5 (5–11) | 1 | "The path-glob subset the config's `paths.protected` and `paths.tests` declarations use. A…" | test (missing) | Held: `test/glob.test.ts:6` "a basename pattern matches a file at any depth" and `test/glob.test.ts:56` "the basename, not the whole path, is matched for slash-free patterns" (no `/`); `test/glob.test.ts:16` "a slash pattern anchors to the repository-relative path" (with `/`); `test/glob.test.ts:21` "double star spans segments" and `test/glob.test.ts:61` "double star and single star match filenames containing newlines" (`**`, newlines); `test/glob.test.ts:41` "a star stays inside one segment and does not cross a slash" (`*`); `test/glob.test.ts:35` "a question mark matches exactly one character" (`?`); `test/glob.test.ts:68` "Unicode NFC and case-insensitive matching catch protected-path aliases" (the path's NFC). The pattern's NFC is held by no test: with line 13's `pattern.normalize("NFC")` replaced by `pattern`, all 115 tests of `test/glob.test.ts`, `test/gate.pathPolicy.test.ts`, `test/protectedFields.test.ts`, `test/affected.killers.test.ts`, `test/vault.test.ts` and `test/release.assemble.test.ts` pass (the test files that hold decomposed text). "the config's `paths.protected` and `paths.tests` declarations" cites two of `matchesAny`'s many callers and is deleted | First adds test 18-GB1 (see Ticket 18, *Tests to add*). Newly reopens D23; keep the file's path |
| 18-GB2 | 52 (52–55) | 1 | "A configured branch template such as `ticket/{slug}-{nn}` becomes the pattern it…" | test (held) | `test/glob.test.ts:77` "the ticket template accepts a slug and a number"; `test/glob.test.ts:83` "the spec template accepts a slug"; `test/glob.test.ts:93` "template regex characters are escaped" (only the placeholders are special) | Newly reopens D23; keep the file's path |
| 18-GB3+4+5 | 73 (73–75) | 3 | "branchTemplate() turns each {slug} and {nn} into a capture group in…" | test (missing) | Left-to-right groups and each placeholder exactly once: `test/glob.test.ts:100` "compileTicketBranch compiles forward and reversed templates and rejects missing or duplicate placeholders" (the reversed template, and the seven refused ones). "escapes all other parentheses" is held by no test: with line 57 unescaping `\(` and `\)` after `escapeRegex`, all tests of `test/glob.test.ts`, `test/merge-ready.test.ts`, `test/gate.traceability.test.ts`, `test/gate.pathPolicy.test.ts`, `test/gate.scope.test.ts`, `test/scope.test.ts`, `test/pr.open.test.ts`, `test/gate.precommit.test.ts`, `test/claim.test.ts`, `test/next.test.ts`, `test/changeAware.gateScopes.test.ts` and `test/changeAware.scopePlan.test.ts` pass | First adds test 18-GB3+4+5 (see Ticket 18, *Tests to add*). Newly reopens D23 (`compileTicketBranch` binds no disposition); keep the file's path |

### Ticket 19: mutation and quality files of `src/gates/` (107)

#### `src/gates/broadAudit.ts` (6)

| Row | Line | # | First words | Class | Destination | Burn-down ticket |
|---|---|---|---|---|---|---|
| 19-BA1 | 1 (1–4) | 1 | "Explicit-clock broad-audit applicability and freshness state machine (§5.4) plus §13 mutation ROI outcome/cost records…" | restates | The describes `test/gate.broadAudit.test.ts:57` describe "evaluateBroadAuditApplicability (§5.4 weekly/release/daily-skip/model-change)", `test/gate.broadAudit.test.ts:363` describe "addWorkingDays (Mon–Fri UTC arithmetic)", `test/gate.broadAudit.test.ts:384` describe "evaluateBroadAuditClock (§5.4 explicit-clock freshness, triage, critical blocking & recovery)" and `test/gate.broadAudit.test.ts:1078` describe "createMutationCostRecord & summarizeMutationRoi (§13)" name each part; the cohort separation is held by `test/gate.broadAudit.test.ts:1132` "strictly separates preparation records from product-pilot metrics and excludes n/a PRs". The citations §5.4 and §13 are deleted | None |
| 19-BA2 | 268 | 1 | "Advances a UTC timestamp by the given number of working days (Mon–Fri, skipping Sat/Sun)." | test (held) | `test/gate.broadAudit.test.ts:364` "advances across weekdays and skips Saturday and Sunday" | None |
| 19-BA3 | 372 | 1 | "Evaluates §5.4 broad-audit applicability for daily, weekly, first-audit, release, and model-change triggers." | test (held) | `test/gate.broadAudit.test.ts:58` "skips ordinary daily nightly runs within 7 calendar days before and after first audit"; `test/gate.broadAudit.test.ts:96` "triggers first-audit initialization at exact 7 calendar days or explicit firstAudit trigger"; `test/gate.broadAudit.test.ts:144` "triggers weekly audit at exact 7d and compares currentMainSha against lastAccepted.sha"; `test/gate.broadAudit.test.ts:168` "binds release acceptance to exact releaseRevision and currentQualityInputsHash"; `test/gate.broadAudit.test.ts:269` "requires fresh broad proof when measurementModelChanged is true". The citation §5.4 is deleted | None |
| 19-BA4 | 579 | 1 | "Evaluates §5.4 explicit-clock freshness, 7d/14d deadlines, triage, critical blocking, and recovery." | test (held) | `test/gate.broadAudit.test.ts:387` "enforces 7-day weekly/first-audit overdue and 14-day source-merge stop boundaries"; `test/gate.broadAudit.test.ts:577` "restores freshness on fresh accepted broad audit after overdue/failed stretch unless critical finding remains"; `test/gate.broadAudit.test.ts:803` "enforces André-owned finding ownership and 2-working-day triage deadlines"; `test/gate.broadAudit.test.ts:970` "handles scoped, unbounded, resolved, and unconfirmed critical findings". The citation §5.4 is deleted | None |
| 19-BA5 | 676 | 1 | "Creates and validates one §13 mutation outcome/cost record, preserving failed and slow attempts." | test (held) | `test/gate.broadAudit.test.ts:1079` "validates phase sums, non-negative numbers, and preserves failed and slow attempts". The citation §13 is deleted | None |
| 19-BA6 | 858 | 1 | "Summarizes §13 mutation ROI records, isolating preparation probes from product-pilot metrics." | test (held) | `test/gate.broadAudit.test.ts:1132` "strictly separates preparation records from product-pilot metrics and excludes n/a PRs". The citation §13 is deleted | None |

#### `src/gates/coverage.ts` (5)

| Row | Line | # | First words | Class | Destination | Burn-down ticket |
|---|---|---|---|---|---|---|
| 19-CV1 | 1 (1–4) | 1 | "Unified four-metric coverage inventory, unloaded-file denominator, fresh-profile, and deno SWC inline source-map parity validator…" | restates | `test/gate.coverage.test.ts:43` describe "Unified four-metric coverage inventory, unloaded denominators, and Deno source-map parity" says it | None |
| 19-CV2 | 203 | 1 | "Strictly parses and validates either structured `{ inventories }` or repo `.superman/ci/coverage.json` policies." | test (held) | `test/gate.coverage.test.ts:568` "parseCoverageInventoryPolicy accepts real repo .superman/ci/coverage.json, structured inventories, and flat inventories while rejecting malformed policies" | None |
| 19-CV3 | 257 | 1 | "Validates tracked source modeling across all coverage inventories and forbids suppressions." | test (held) | `test/gate.coverage.test.ts:44` "accepts modeled source inventories and rejects unmodeled files or inline coverage suppressions"; `test/gate.coverage.test.ts:144` "enforces source extension matching, suppression patterns, and sourceMappingURL directive variants" | None |
| 19-CV4 | 368 | 1 | "Evaluates coverage reports across all declared inventories, enforcing >=90% floors and fresh uncached full/nightly." | test (held) | `test/gate.coverage.test.ts:215` "enforces independent >=90% four-metric floors with exact integer counts and unloaded-file denominators"; `test/gate.coverage.test.ts:306` "enforces 1-to-1 inventory coverage, full+nightly zero reuse, safe integer reusedFiles, and pct/count consistency"; `test/gate.coverage.test.ts:797` "rejects nightly cached reuse, aliased/symlinked output dir, skipped counts, and cross-inventory duplicates" | None |
| 19-CV5 | 432 | 1 | "Verifies deno SWC emit inline V3 source-map byte binding and zero dropped AST counts." | test (held) | `test/gate.coverage.test.ts:906` "validates Deno emitted inline source-map byte binding and rejects dropped statements/functions/branches" | None |

#### `src/gates/jscpd.ts` (5)

| Row | Line | # | First words | Class | Destination | Burn-down ticket |
|---|---|---|---|---|---|---|
| 19-JS1 | 1 (1–8) | 1 | "G5 full-corpus jscpd duplication ratchet evaluator (spec §5.4). Scans the complete approved corpus inside…" | test (held) | `test/gate.jscpd.test.ts:109` "rejects partial/undersized corpus, clipped percentage, and clone escaping corpus"; `test/gate.jscpd.test.ts:182` "rejects changed-file clone against unchanged file and total-percentage regression, while honoring non-zero baseline"; `test/gate.jscpd.test.ts:95` "detects source-level jscpd ignore ranges in line and block comments". The citation §5.4 is deleted | None |
| 19-JS2 | 101 | 1 | "Validates `.jscpd.json` clone floors and forbids threshold or ignore overrides." | test (held) | `test/gate.jscpd.test.ts:77` "validates .jscpd.json clone floors and refuses threshold or ignore fields" | None |
| 19-JS3 | 121 | 1 | "Matches jscpd 5.4.3's slash-comment scan for forbidden source-level jscpd ignore directives." | workaround | `.archgate/adrs/WRK-011-jscpd-ignore-markers.md` (scope `src/gates/jscpd.ts`, C38, C39): `detectSourceIgnoreRange` scans slash comments for jscpd ignore markers. What the code does is held by `test/gate.jscpd.test.ts:95` "detects source-level jscpd ignore ranges in line and block comments" (line 97: a marker in a string literal returns false). The prose comment's claim that the scan matches jscpd 5.4.3 is false (measured 2026-12-16: jscpd also honors markers in string literals, template literals and after `#`); `WRK-011` records the measured behavior and `spec/superman-v0-harvest-findings` adds a v0 ticket for the gap (C43) | Keep the file's path (`WRK-011`) |
| 19-JS4 | 320 | 1 | "Validates a parsed `jscpd-report.json` against the full approved corpus." | restates | The function's name and its refusal reasons say it | None |
| 19-JS5 | 598 | 1 | "Runs full-corpus jscpd inside `snapshot` and enforces baseline/proposed duplication limits." | restates | The function's name and its refusal reasons say it | None |

#### `src/gates/mutation.ts` (31)

| Row | Line | # | First words | Class | Destination | Burn-down ticket |
|---|---|---|---|---|---|---|
| 19-MU1 | 13 | 1 | "Mutation execution lanes with §5.4 hard deadlines and job caps." | restates | The type `MutationLaneKind` and its members say it; the citation §5.4 is deleted | None |
| 19-MU2 | 16 | 1 | "§5.4 hard deadlines and job caps per mutation lane (ms)." | restates | The constant's name and values say it; the values are held by `test/gate.mutation.test.ts:491` "enforces §5.4 deadlines/caps across all phases and records target misses as performance debt". The citation §5.4 is deleted | None |
| 19-MU3 | 32 | 1 | "Tracked mutation phases for budget accounting." | restates | The type's name and members say it | None |
| 19-MU4 | 36 | 1 | "Performance debt emitted when normal lane exceeds target but stays inside hard deadline." | test (held) | `test/gate.mutation.test.ts:491` "enforces §5.4 deadlines/caps across all phases and records target misses as performance debt" (`performanceDebt` with `exceededByMs` 60_000; over 300 s fails) | None |
| 19-MU5 | 43 | 1 | "Budget check outcome." | restates | The type's name says it | None |
| 19-MU6 | 56 | 1 | "Mutable budget tracker enforcing §5.4 aggregate deadlines and job caps." | restates | The type's name and members say it; the citation §5.4 is deleted | None |
| 19-MU7 | 65 | 1 | "Creates a budget tracker enforcing §5.4 aggregate deadlines and job caps across all phases." | test (held) | `test/gate.mutation.test.ts:491` "enforces §5.4 deadlines/caps across all phases and records target misses as performance debt"; `test/gate.mutation.test.ts:1275` "enforces budget tracker default clock, phase sums, remainingMs, and exact deadline/cap/target boundaries". The citation §5.4 is deleted | None |
| 19-MU8 | 138 | 1 | "Evaluated H/B/M triple." | restates | The type `EvaluatedHbm` and its fields `headSha`, `baseSha`, `mergeSha` say it; **H/B/M** is in `GLOSSARY.md` | None |
| 19-MU9 | 141 | 1 | "Recorded prior failure preserved across slow-lane retries." | test (held) | `test/gate.mutation.test.ts:531` "requires justified slow-lane entry preserving H/B/M identity and prior failures" | None |
| 19-MU10 | 144 | 1 | "Valid slow-lane entry justifications." | restates | The type's name and members say it | None |
| 19-MU11 | 150 | 1 | "Validates justified slow-lane entry preserving H/B/M identity and prior failures." | test (held) | `test/gate.mutation.test.ts:531` "requires justified slow-lane entry preserving H/B/M identity and prior failures" | None |
| 19-MU12 | 191 | 1 | "One critical campaign group declaration." | restates | The type's name and fields say it | None |
| 19-MU13 | 194 | 1 | "One named fail-open fault requiring an intended behavioral kill." | test (held) | `test/gate.mutation.test.ts:239` "never allows a temporal or equivalent disposition to resolve a named fail-open fault control"; `test/gate.mutation.test.ts:1990` "verifies campaign anchor resolution, span boundaries, overlapping fault ownership, intendedKill, and disposition matching" | None |
| 19-MU14 | 197 | 1 | "One resolved decision span in a campaign file." | restates | The type's name and fields say it | None |
| 19-MU15 | 249 | 1 | "Validates critical-campaign.json declarations." | restates | The function's name and its refusal reasons say it | None |
| 19-MU16 | 273 | 1 | "One reviewed mutation disposition bound to exact source assumptions." | test (held) | `test/gate.mutation.test.ts:155` "preserves raw statuses and Killed/totalMutants denominator when reviewed equivalence or confirmed temporal dispositions resolve a mutant" (reopened at lines 191–211); `test/gate.mutation.test.ts:1460` "validates reviewed disposition schemas, anchored regexes, multi-assumption reopening, and equivalent NoCoverage" | None |
| 19-MU17 | 343 | 1 | "Validates reviewed mutation dispositions and marks any with moved assumption bytes as reopened." | test (held) | `test/gate.mutation.test.ts:155` "preserves raw statuses and Killed/totalMutants denominator when reviewed equivalence or confirmed temporal dispositions resolve a mutant" (reopened at lines 191–211); `test/gate.mutation.test.ts:1460` "validates reviewed disposition schemas, anchored regexes, multi-assumption reopening, and equivalent NoCoverage" | None |
| 19-MU18 | 362 | 1 | "Raw Stryker mutant status union." | restates | The type's name and members say it | None |
| 19-MU19 | 366 | 1 | "Normalized mutant record preserving raw Stryker status and optional disposition/control metadata." | test (held) | `test/gate.mutation.test.ts:155` "preserves raw statuses and Killed/totalMutants denominator when reviewed equivalence or confirmed temporal dispositions resolve a mutant" | None |
| 19-MU20 | 387 | 1 | "One validated Stryker mutation measurement." | restates | The type's name and fields say it | None |
| 19-MU21 | 399 | 1 | "Discovery/activation/attribution control flags required before NoCoverage is accepted." | test (held) | `test/gate.mutation.test.ts:306` "refuses NoCoverage until discovery, activation, and attribution controls have passed" | None |
| 19-MU22 | 589 | 1 | "Options for validating a Stryker JSON report." | restates | The type's name and fields say it | None |
| 19-MU23 | 872 | 1 | "Validates a Stryker JSON report, test attribution, controls prerequisites, and campaign spans." | restates | The function's name and its refusal reasons say it; held by `test/gate.mutation.test.ts:306` "refuses NoCoverage until discovery, activation, and attribution controls have passed", `test/gate.mutation.test.ts:343` "refuses CompileError/RuntimeError/Pending and verifies named fail-open fault attribution", `test/gate.mutation.test.ts:1568` "validates every Stryker report header, testFiles, file entry, location bound, evidence, excluded Ignored, controls, score, and survivors rule", `test/gate.mutation.test.ts:1990` "verifies campaign anchor resolution, span boundaries, overlapping fault ownership, intendedKill, and disposition matching" | None |
| 19-MU24 | 927 | 1 | "Confirms Timeout mutants via at most 2 isolated replays inside the remaining lane budget." | test (held) | `test/gate.mutation.test.ts:419` "confirms deterministic timeouts with at most 2 isolated replays inside remaining budget and fails unexplained timeouts" (`calls` 1; `badCalls` 2) | None |
| 19-MU25 | 962 | 1 | "Identifies candidate survivors not already present in the approved base by mutant identity." | test (held) | `test/gate.mutation.test.ts:263` "detects introduced survivors by identity even when counts stay equal" | None |
| 19-MU26 | 1000 | 1 | "Options for evaluating same-scope mutation comparison and new-file all-killed checks." | restates | The type's name and fields say it; the new-file check is held by `test/gate.mutation.test.ts:2789` "enforces requireAllKilled for new files: blocks non-critical Survived/NoCoverage/unresolved Timeout while permitting reviewed dispositions" | None |
| 19-MU27 | 1033 | 1 | "Evaluates same-scope base vs candidate mutation results without enforcing a whole-repo floor on legacy…" | test (held) | `test/gate.mutation.test.ts:96` "fails a genuine same-scope mutation regression and passes a noncritical legacy file improving 20% -> 30% despite 80% whole-repo baseline". The option `wholeRepoIllustrativeBaseline` it names (`src/gates/mutation.ts:1004`) is read by no code and only set in `test/gate.mutation.test.ts:118` and `:126` (left untouched by this refactor) | None |
| 19-MU28 | 1076 | 1 | "Declared critical test case executed fresh outside affected selection and caches." | test (held) | `test/gate.mutation.test.ts:561` "executes all 8 applicable ordinary critical cases fresh with --no-cache despite empty selection or planted cache" | None |
| 19-MU29 | 1097 | 1 | "Builds the fresh execution argv for a declared critical acceptance case." | restates | The function's name and body say it | None |
| 19-MU30 | 1148 | 1 | "Executes all applicable ordinary critical cases fresh (--no-cache / isolated) regardless of empty selection." | test (held) | `test/gate.mutation.test.ts:561` "executes all 8 applicable ordinary critical cases fresh with --no-cache despite empty selection or planted cache" | None |
| 19-MU31 | 1196 | 1 | "Returns true when bounded fault controls must rerun due to implementation, test, or runner-input…" | test (held) | `test/gate.mutation.test.ts:561` "executes all 8 applicable ordinary critical cases fresh with --no-cache despite empty selection or planted cache" (lines 589–592: README false; `src`, `test` and `stryker.config.json` true) | None |

#### `src/gates/mutationScope.ts` (12)

| Row | Line | # | First words | Class | Destination | Burn-down ticket |
|---|---|---|---|---|---|---|
| 19-MS1 | 4 | 1 | "A significant token of a TypeScript source: a word, a literal or a punctuator." | restates | The type's name and members say it | Keep the file's path (`WRK-004`) |
| 19-MS2 | 7 | 1 | "A unit a mutant's identity or enclosing selection binds to." | restates | The type's name and fields say it | None |
| 19-MS3 | 10 | 1 | "What a mutant's identity is computed from: source text, units, and line-start offsets." | restates | The type's name and fields say it | None |
| 19-MS4 | 13 | 1 | "One mutant location span (1-based line and column)." | test (held) | "1-based line and column": `test/gate.mutationScope.test.ts:678` "enforces exact mutantIdentity boundaries and outermost function sorting in both discovery orders" (`exactId`: the span from column 1 to 27 of a 26-character function is the function). Under the break that drops both `- 1` from `mutant.location.start.column - 1` and `…end.column - 1`, 6 tests fail, among them this one | None |
| 19-MS5 | 19 | 1 | "One enclosing function unit selected for narrower mutation." | restates | The type's name and fields say it | None |
| 19-MS6 | 353 | 1 | "Delimits functions and top-level statements, or returns undefined if syntax cannot be delimited." | test (held) | `test/gate.mutationScope.test.ts:87` "falls back to file unit when syntax prevents unit delimiting"; `test/gate.mutationScope.test.ts:410` "covers scanner literals, templates, regexes, comments, methods, return types, arrows, statements, and edge cases" (the unbalanced inputs at lines 455–464) | None |
| 19-MS7 | 372 | 1 | "Precomputes line-start offsets and delimited source units for a file." | restates | The function's name and body say it | None |
| 19-MS8 | 383 | 1 | "Computes a source-bound mutant identity tied to its outermost enclosing function, statement, or file." | test (held) | `test/gate.mutationScope.test.ts:34` "binds mutants inside functions to the outermost enclosing function and stays stable across edits outside the unit"; `test/gate.mutationScope.test.ts:678` "enforces exact mutantIdentity boundaries and outermost function sorting in both discovery orders" | None |
| 19-MS9 | 406 | 1 | "Parses added candidate line numbers from a `git diff --unified=0` output." | restates | The function's name says it; held by `test/gate.mutationScope.test.ts:102` "parses added line numbers from unified=0 diffs without counting deletions" | None |
| 19-MS10 | 472 | 1 | "Arguments for building an explicit Stryker CLI invocation." | restates | The type's name and fields say it | None |
| 19-MS11 | 493 | 1 | "Builds explicit Stryker arguments enforcing `--inPlace --force --mutate` and refusing unverified `--since`." | test (held) | `test/gate.mutationScope.test.ts:274` "always passes --inPlace --force --mutate <explicitScope>, ignoring any config mutate key, and rejects --since without verified pin" | None |
| 19-MS12 | 534 | 1 | "Validates tracked `stryker.config.json`, forbidding incremental reuse and global break floors." | test (held) | `test/gate.mutationScope.test.ts:320` "rejects incremental: true or non-null thresholds.break in stryker.config.json while ignoring dead mutate key" | None |

#### `src/gates/qualityPolicy.ts` (6)

| Row | Line | # | First words | Class | Destination | Burn-down ticket |
|---|---|---|---|---|---|---|
| 19-QP1 | 1 (1–4) | 1 | "GC01 no-vacuous-green gate/rule status policy, GC02 per-leg G11 delegation, and stage inventory/result completeness accounting…" | restates | The describes `test/gate.qualityPolicy.test.ts:13` describe "GC01 gate and rule status declarations (no vacuous green)", `test/gate.qualityPolicy.test.ts:189` describe "GC02 G11 per-leg delegation for ci and nightly alike" and `test/gate.qualityPolicy.test.ts:309` describe "Stage policy parity and complete result accounting" name each part. GC01 and GC02 stay in the function names and reasons that carry them | None |
| 19-QP2 | 78 | 1 | "Evaluates a single gate outcome against GC01 declared status policy." | restates | The function's name and body say it | None |
| 19-QP3 | 131 | 1 | "Validates rule-level unarmed statuses against GC01 declarations." | restates | The function's name says it; held by `test/gate.qualityPolicy.test.ts:122` "validates rule-level unarmed declarations and rejects undeclared or blank-reason rules" | None |
| 19-QP4 | 153 | 1 | "Resolves GC02 per-leg G11 delegation for ci and nightly; local pre-pr never delegates." | test (held) | `test/gate.qualityPolicy.test.ts:202` "runs locally on pre-pr regardless of platform and never delegates" | None |
| 19-QP5 | 212 | 1 | "Validates stage policy declarations and enforces identical pre-pr and ci inventories." | test (held) | `test/gate.qualityPolicy.test.ts:323` "rejects divergent pre-pr and ci inventories, missing required full gates, and partial full-scope stages" | None |
| 19-QP6 | 233 | 1 | "Enforces 1-to-1 gate accounting between expected stage gates and recorded outcomes." | test (held) | `test/gate.qualityPolicy.test.ts:374` "rejects missing, duplicate, or extra gates in result accounting" | None |

#### `src/gates/qualityRecord.ts` (9)

| Row | Line | # | First words | Class | Destination | Burn-down ticket |
|---|---|---|---|---|---|---|
| 19-QR1 | 1 (1–5) | 1 | "Product quality-record reader, source-bound profile read-back, same-scope mutation evaluator, broad-floor guard, and baseline transition…" | restates | The exported functions' names say each part. The citations (spec, M05, Ticket 02) are deleted | None |
| 19-QR2 | 243 | 1 | "Computes lowercase hex SHA-256 of raw bytes or UTF-8 text." | restates | The function's name and body say it | None |
| 19-QR3 | 248 | 1 | "Computes the canonical sorted file-hash digest binding a profile's file map." | restates | The function's name and body say it; held by `test/gate.qualityRecord.test.ts:106` "round-trips versioned profiles and canonical source digests" | None |
| 19-QR4 | 480 | 1 | "Reads and strictly validates a versioned or legacy scalar quality record JSON string." | restates | The function's name says it; held by `test/gate.qualityRecord.test.ts:106` "round-trips versioned profiles and canonical source digests", `test/gate.qualityRecord.test.ts:133` "round-trips legacy scalar records and returns uninitialized for absent or legacy profiles", `test/gate.qualityRecord.test.ts:149` "rejects malformed JSON, non-objects, unsupported versions, and extra top-level fields" | None |
| 19-QR5 | 494 | 1 | "Looks up one profile; absent or legacy records return uninitialized, never 0 or an…" | test (held) | `test/gate.qualityRecord.test.ts:133` "round-trips legacy scalar records and returns uninitialized for absent or legacy profiles" (`lookupQualityProfile` of `undefined`, of a record with only `bounded`, and of a legacy record all return `{ status: "uninitialized" }`) | None |
| 19-QR6 | 654 | 1 | "Validates source-bound read-back of a profile record identically for proposed and approved-base roles." | test (held) | `test/gate.qualityRecord.test.ts:291` "validates bounded, product, and broad identically on proposed and approved-base" | None |
| 19-QR7 | 795 | 1 | "Evaluates same-scope mutation non-regression, critical blockers, dispositions, and temporal/fail-open contracts." | test (held) | `test/gate.qualityRecord.test.ts:661` "passes improving noncritical legacy file (20% -> 30%), ties, and fails regressions"; `test/gate.qualityRecord.test.ts:686` "blocks unresolved mandatory critical Survived/NoCoverage despite aggregate improvement"; `test/gate.qualityRecord.test.ts:707` "resolves critical equivalence and confirmed temporal faults while preserving raw counts and score"; `test/gate.qualityRecord.test.ts:742` "forbids resolving named fail-open controls with equivalence or temporal dispositions"; `test/gate.qualityRecord.test.ts:790` "rejects bad temporal evidence, missing/wrong-kind temporal disposition, and unexplained timeouts" | None |
| 19-QR8 | 845 | 1 | "Enforces an accepted broad floor (even when stored number is unchanged) or initializes the…" | test (held) | `test/gate.qualityRecord.test.ts:974` "enforces accepted broad floor even when unchanged and rejects regressions, scope/engine drift, or bad base"; `test/gate.qualityRecord.test.ts:956` "first accepted broad run initializes without inventing a prior floor and rejects narrowed PR" | None |
| 19-QR9 | 1172 | 1 | "Compares approved-base and proposed quality records with dual read-back and PR-kind policy enforcement." | test (held) | `test/gate.qualityRecord.test.ts:1168` "refuses chore PRs, regressions, non-tightening edits, immutable/disposition/decision changes, and profile add/remove"; `test/gate.qualityRecord.test.ts:1397` "enforces decision citations and dual read-back for spec init, refresh, removal, and deletion" | None |

#### `src/gates/stageMutation.ts` (18)

| Row | Line | # | First words | Class | Destination | Burn-down ticket |
|---|---|---|---|---|---|---|
| 19-SM1 | 1 (1–8) | 1 | "Full G6 mutation execution pipeline wired into `stageQuality.ts`: fresh critical cases, nightly broad-audit applicability/clock,…" | restates | The module's exports and `executeStageG6`'s body name each step; `stageQuality.ts` imports `executeStageG6` | None |
| 19-SM2 | 142 (142–145) | 1 | "The shared change model's force-full record. It only broadens the risk-affected lane; that lane's…" | test (held) | `test/gate.stageMutation.test.ts:1940` "AC 3 (ticket 13): a change-model force-full trigger broadens the risk-affected lane to every existing file" (force-full mutates every existing file); `test/gate.stageMutation.test.ts:2002` "AC 4 (ticket 13): G6 records the scope of the lane that ran, never a blanket plan label" (`forced` records mode `full`); `test/affected.gateAndMutation.test.ts:860` "B4: loadGitTreesAndDiff does NOT reuse affectedModel.changedFiles when evaluatedSha = M !== H and diffs baseSha..evaluatedSha instead" (G6's changed files are the diff of the evaluated revision, not H's model). The citation "B4" is deleted | None |
| 19-SM3 | 186 | 1 | "Decoupled pre-routing dry-run count timeout for the fast/normal lane (Decision 67, matches stryker dryRunTimeoutMinutes:…" | test (held) | `test/gate.ciParity.test.ts:1386` "G6 decouples fast-lane critical/dryRun time under DRY_RUN_COUNT_MS (660s), caps slow-lane dryRun at Math.min(660s, remaining), records slowLane.dryRunMs, and honors 75m slow-refresh / 60m broad caps"; `test/gate.stageMutation.test.ts:1574` "G6 passes remaining lane budget, fails closed BEFORE spawn when exhausted, and emits wallMs and §13 phases" (`delays` contains 660_000); "matches stryker dryRunTimeoutMinutes: 10" by `.superman/ci/mutation-budget.test.ts:30` "the measurement declares its timeout budget instead of inheriting one" (lines 40–43: `dryRunTimeoutMinutes * 60_000 < 660_000`, run by `node --test`). The citation "Decision 67" is deleted | None |
| 19-SM4 | 189 | 1 | "In-budget whole-scope baseline refresh or ratchet tightening cap in the fast pull-request lane (Decisions…" | test (held) | `test/gate.ciParity.test.ts:1732` "G6 runs whole-scope proposed baseline refreshes (with 75m slow cap) and ratchetTightening even with zero src/ edits" (`deadlineMs: 1_500_000`); `test/gate.ciParity.test.ts:5295` "Review B5–B6 and stageMutation policy/ratchet/budget/phase mutant hotspots". The citations are deleted | None |
| 19-SM5 | 191 | 1 | "Over-budget whole-scope baseline refresh or ratchet tightening cap in g6-slow (135m Stryker inside 150m…" | test (held) | `test/gate.ciParity.test.ts:8223` "Fix 2: raises slow-refresh headroom to 135m/150m, keeps the broad lane at its 60m corpus cap, and excludes executeFreshCriticalCases from Stryker deadlines" (137 m fails with "8100000 ms"; 151 m fails with "9000000 ms") | None |
| 19-SM6 | 194 | 1 | "Whole-scope cap for nightly / off-PR broad mutation runs (135m Stryker inside 150m job…" | test (held) | `test/gate.ciParity.test.ts:8223` "Fix 2: raises slow-refresh headroom to 135m/150m, keeps the broad lane at its 60m corpus cap, and excludes executeFreshCriticalCases from Stryker deadlines" (the broad lane: 65 m fails with "3600000 ms"). The "(135m Stryker inside 150m job cap)" clause is deleted with no test or ADR: it is stale since `068b63ef`, where `WHOLE_SCOPE_MS` is `60 * 60_000` (C44) | None |
| 19-SM7 | 331 | 1 | "Computes the canonical `superman.bootstrap-quality/3` qualityInputsHash matching `.superman/deno-bootstrap/quality.ts`." | test (held) | `test/gate.qualityInputsIdentity.test.ts:160` "executeStageG6 matches superman.ratchet.json when both base and evaluated revisions hold raised throughput knobs" (the hash of the checkout equals the committed `superman.ratchet.json`'s, the record the Deno twin's G6 also checks); `test/gate.qualityInputsIdentity.test.ts:169` "executeStageG6 refuses a non-throughput mutation budget change with qualityInputsHash mismatch" | None |
| 19-SM8 | 489 | 1 | "Validates base/candidate `superman.ratchet.json` presence, schema, `qualityInputsHash`, refresh authority, and monotonicity for G5 and G6." | test (held) | `test/gate.ciParity.test.ts:2075` "B1: canonical qualityInputsHash matches main superman.ratchet.json byte-for-byte and refuses drift, malformed, deleted, symlink, or unmodeled inputs in G5 & G6" (line 2528: no "decision" is refused with "cite the decision"; the only test that fails when that check is removed); `test/gate.ciParity.test.ts:3699` "B7: stageMutation policy-include edge cases, ratchet validation matrix, changed-hunks new files, and tightening failure/pass paths" (lines 3941–3966 and 4067); `test/gate.qualityInputsIdentity.test.ts:169` "executeStageG6 refuses a non-throughput mutation budget change with qualityInputsHash mismatch" | None |
| 19-SM9 | 636 (636–639) | 1 | "Per-worker TMPDIR isolation for concurrent Stryker runs (Decision 67). Mirrors `.superman/deno-bootstrap/quality.ts` `strykerWorkerTmpEnv`." | workaround | `.archgate/adrs/WRK-012-stryker-worker-tmpdir.md` (scope `src/gates/stageMutation.ts`, C38, C39): `createStrykerWorkerTmpEnv` isolates each Stryker 10.1.1 worker's `TMPDIR`/`TEMP`/`TMP`. The behavior is held by `test/gate.ciParity.test.ts:7993` "Fix 1: injects strykerWorkerTmpEnv preload + stryker-workers root into Stryker dryRun/measure/replay, isolates worker TMPDIR safely, and cleans up in finally". The citation "Decision 67" is deleted (recorded at `.scratch/superman-v0/spec.md:401`) | Keep the file's path (`WRK-012`) |
| 19-SM10 | 685 | 1 | "Reads an optional JSON object from disk, returning a prefixed failure on malformed or…" | restates | The function's name, its `prefix` parameter and its two reasons say it | None |
| 19-SM11 | 1396 | 1 | "Malformed JSON leaves parsed undefined." | test (held) | `test/gate.stageMutation.test.ts:896` "G6 slow lane handles in-budget n/a, dry-run exceedance auto-justification, H/B/M env validation, and prior failures" (`"{bad"` gives the policy refusal "G6: malformed SUPERMAN_PRIOR_FAILURES"); `test/gate.ciParity.test.ts:1386` "G6 decouples fast-lane critical/dryRun time under DRY_RUN_COUNT_MS (660s), caps slow-lane dryRun at Math.min(660s, remaining), records slowLane.dryRunMs, and honors 75m slow-refresh / 60m broad caps". Both fail when the catch sets `parsed = []` | Leaves `} catch {}` (no selected mutant) |
| 19-SM12 | 1432 (1432–1435) | 1 | "Ticket 12's change-model consumer selects the risk-affected lane's scope (spec §5.4, §5.7). G6's diff…" | restates | `status: "M" as const` and the consumer's `path` reads say it; the diff is `--name-only --no-renames` at `src/gates/stageQuality.ts:529`. The citations are deleted | None |
| 19-SM13+18 | 1757, 2667 | 2 | "The scope of the lane that ran, set where the lane is chosen; every…" | test (held) | `test/gate.stageMutation.test.ts:2002` "AC 4 (ticket 13): G6 records the scope of the lane that ran, never a blanket plan label" (every lane's `evidence.scope`). Prose comment at line 2667 (formerly #18 at 2562; moved above 19-SM17 in PR #145) is the inline prose comment inside the `try`, on its own line. The citation "ticket 13 AC 4" goes with 19-SM14 | None |
| 19-SM14 | 1761 | 1 | "The mode and reason of a mutation lane, recorded with its files as G6's…" | restates | The type `LaneScope` and its `Pick` say it; the citation "ticket 13 AC 4" is deleted | None |
| 19-SM15 | 1784 | 1 | "GLOSSARY "Broad audit": G6's part of the whole approved operational inventory is its declared…" | restates | `BROAD_AUDIT`'s reason string ("the broad audit measures the whole approved operational mutation inventory G6 declares") and **Broad audit** in `GLOSSARY.md` say it. The 2026-11-28 decision is recorded in `.scratch/superman-v0/spec.md:386` | None |
| 19-SM16 | 1822 | 1 | "Records the chosen lane's governing scope (the latest selection wins) and, once, the startup…" | test (held) | `test/gate.ciParity.test.ts:3699` "B7: stageMutation policy-include edge cases, ratchet validation matrix, changed-hunks new files, and tightening failure/pass paths" (latest selection wins, line 4131); `test/gate.stageMutation.test.ts:2332` "ticket 59: preserves dryRun phases, fallback reason, and numeric zeros on normal-lane and pre-spawn dryRun failures" (startup recorded once) | None |
| 19-SM17 | 2684 | 1 | "Runs the full G6 mutation gate pipeline (fresh criticals, scope, dry-run, fault controls, real…" | restates | The function's name and body say it | None |

#### `src/gates/stageQuality.ts` (15)

| Row | Line | # | First words | Class | Destination | Burn-down ticket |
|---|---|---|---|---|---|---|
| 19-SQ1 | 1 (1–8) | 1 | "Full-stage quality gate orchestration for `superman gate pre-pr\|ci\|nightly` (G1-G12, strict GC01 declarations & stage…" | restates | The module's exports name each part. It says "G1-G12"; G13 runs at `5f394bf7` | None |
| 19-SQ2+3 | 140, 717 | 2 | "The configured full typecheck (`gates.typecheck`) as its commands; without one, the default typecheck runs." | test (held) | `test/gate.stageQuality.test.ts:3480` "enforces declared unarmed/delegated outcomes, buildDirectCtx filters, G3 full tree, and G2 coverage summary modes" (line 3556: G2 passes with no typecheck option only because the host answers `pnpm exec tsrs --noEmit`). Under the break `tsrs` to `tsc` in `DEFAULT_TYPECHECK`, 4 tests of the file fail (lines 1657, 2358, 3480, 3695). The citation SUP-006 is deleted | None |
| 19-SQ4 | 720 | 1 | "The full typecheck: the configured commands, or the default." | restates | The function's name and body say it | None |
| 19-SQ5 | 1376 | 1 | "A planned gate's handler receives its scope from the plan before it runs (undefined…" | restates | The type `PlannedHandler<S>` and its `scope: S \| undefined` say it | None |
| 19-SQ6 | 1382 (1382–1385) | 1 | "Handlers by gate, each handed its planned scope before it runs. The plan types…" | restates | The constant's type `{ [G in keyof GateScopePlan]: PlannedHandler<GateScopePlan[G]> }` says it | None |
| 19-SQ7 | 1445 | 1 | "An eligible planned scope with a cached pass is not run again; the result's…" | test (held) | `test/changeAware.passReuse.test.ts:45` "a gate whose planned scope is eligible reuses a planted pass instead of running, and its result and output say the pass was cached" (no `pnpm exec knip` runs; stdout "G3: pass (cached pass, local)"; the result's `cached` is the planted pass) | None |
| 19-SQ8 | 1466 | 1 | "G6 is unplanned: its handler records the scope of the mutation lane that ran." | test (held) | `test/changeAware.scopePlan.test.ts:229` "AC 7: under a force-full trigger every planned scope is full, and G6 has no plan entry because its lane records its own"; `test/gate.stageMutation.test.ts:2002` "AC 4 (ticket 13): G6 records the scope of the lane that ran, never a blanket plan label" | None |
| 19-SQ9+10 | 1514, 1515 | 2 | "The workflow's token is read-only (`permissions: contents: read`), and no step" | test (missing) | The constant `optional.access` is asserted by `test/gate.stageQuality.test.ts:945` "a CI receipt stamps the reviewed execution-profile identity when job and runner match a declared profile" (`identity.access` `toEqual` the three values), but the workflow facts it rests on are not: with `"  contents: read"` changed to `"  contents: write"` in `src/templates/ci.ts`, all 206 tests of `ci.template`, `codegraph.init`, `init.complete`, `init.mutation` and `vault` pass | First adds test 19-SQ9+10 (see Ticket 19, *Tests to add*) |
| 19-SQ11 | 1533 | 1 | "Builds the base CI execution identity and stamps the reviewed profile identity on top…" | restates | The body's two calls say it; "fail closed when absent" is held by `test/gate.executionProfiles.test.ts:246` "a runner outside the approved set leaves the profile identity unstamped", `test/gate.executionProfiles.test.ts:255` "a job outside the profile's jobs leaves the profile identity unstamped", `test/gate.executionProfiles.test.ts:261` "a local run without a CI run id leaves the profile identity unstamped" | None |
| 19-SQ12 | 1595 | 1 | "Malformed JSON stays undefined." | test (held) | `test/gate.ciParity.test.ts:8986` "Ticket 38 producer alignment: authentic runtimeIdentity disk/permission/nodeHost probes, executionIdentity os/arch/runnerEnvironment, and canonical tool-name inventory" (lines 9106–9115: `"{bad json"` leaves `launchFlags` undefined). It fails when the catch throws | Leaves `} catch {}` (no selected mutant) |
| 19-SQ13 | 1633 | 1 | "Authentically probes the external Node tool host (`--version` and runtime global check) when running…" | test (held) | `test/gate.ciParity.test.ts:8986` "Ticket 38 producer alignment: authentic runtimeIdentity disk/permission/nodeHost probes, executionIdentity os/arch/runnerEnvironment, and canonical tool-name inventory" (part 3, lines 9122–9158: no host, no Deno, custom `SUPERMAN_NODE_BIN`, failing probes, shim) | None |
| 19-SQ14 | 1673 | 1 | "Missing, non-file, or malformed package.json leaves parsed undefined." | test (held) | `test/gate.ciParity.test.ts:8986` "Ticket 38 producer alignment: authentic runtimeIdentity disk/permission/nodeHost probes, executionIdentity os/arch/runnerEnvironment, and canonical tool-name inventory" (part 4, lines 9248–9301: a directory and `"{malformed"` as `package.json` are left out of `tools`, `toStrictEqual`). It and three other ciParity tests fail when the catch throws | Leaves `} catch {}` (no selected mutant) |
| 19-SQ15 | 2149 | 1 | "Executes full-stage or single quality gate evaluation for `pre-pr`, `ci`, and `nightly`." | restates | The function's name and the type `QualityStage` say it | None |

### Ticket 20: remaining `src/gates/` files and `src/commands/` (116)

#### `src/commands/init.ts` (12)

| Row | Line | # | First words | Class | Destination | Burn-down ticket |
|---|---|---|---|---|---|---|
| 20-IN1 | 80 | 1 | "A polyglot config's gate argv belongs to the user; init never owns it." | test (held) | `test/init.complete.test.ts:535` "polyglot writes the configured paths and leaves the gates to the user" (the rerun after the user sets `gates.typecheck` exits 0 and keeps it); `test/init.mutation.test.ts:152` "--force preserves a polyglot repo's user-owned gates" (`--force` keeps the user's `typecheck` and `lint`) | None |
| 20-IN2 | 82 | 1 | "The hook compares this file's bytes, so init does too, not its JSON meaning." | test (held) | `test/init.complete.test.ts:253` "init compares the owned runtime config byte for byte, as the hook does" (a reordered `.superman/deno.json` is a conflict, and `--force` restores its bytes) | None |
| 20-IN3 | 86 | 1 | "The reviewed wrapper's one static job and no file/argument placeholders." | test (held) | `test/init.complete.test.ts:269` "init writes every reviewed surface byte-stably" (`lefthook.yml` byte for byte: one `superman` command running `superman gate pre-commit` with no placeholder; the hook matches no `{staged_files}` or `{all_files}`). The prose comment has sat over `HOOKS_PATH` since `0a255cd3` (PR #9) and does not describe it; the constant's name says what it holds | None |
| 20-IN4 | 89 | 1 | "The flags that take one non-empty path or name." | test (held) | `test/init.complete.test.ts:204` "%s prints the usage and writes nothing" (rows "a flag without its value" and "an empty value") | None |
| 20-IN5 | 283 (283–287) | 1 | "The adopting repository's own inputs, one refusal at a time. The repository comes from…" | test (held) | `test/init.complete.test.ts:168` "init refuses without %s and writes nothing" (each missing or invalid input alone, its one message exactly, nothing written); `test/init.complete.test.ts:122` "init takes the forge repo from the CI profile and the approver and App from flags" (the forge repo from the profile, approver and App from flags); `test/init.complete.test.ts:148` "forge.requiredChecks are exactly the checks the generated workflow produces" (required checks are the workflow's checks); `test/init.complete.test.ts:224` "the generated identity is not hard-coded in the init sources" (no built-in identity in the init sources) | None |
| 20-IN6 | 366 (366–370) | 1 | "`--git-path hooks` is the directory Git runs hooks from: the shared common dir in…" | test (held) | `test/init.complete.test.ts:506` "a native pre-commit hook is refused from a subdirectory and a linked worktree" (a native `pre-commit` in the common dir, run from a linked worktree, is refused naming `hooks/pre-commit`); `test/init.complete.test.ts:269` "init writes every reviewed surface byte-stably" (re-init with `core.hooksPath` at `.superman/hooks` and its `pre-commit` present exits 0). Checked by a break: with line 376's own-path check removed, 26 tests in 6 of the `init.complete`, `init.hardening`, `init.mutation`, `init`, `init.comments`, `codegraph.init`, `codegraph`, `cli`, `exec` and `vault` files fail. A foreign `core.hooksPath` is refused by `hooksPathConflict`: `test/init.complete.test.ts:421` "a foreign repo-local hooksPath is refused and never reset", `test/init.complete.test.ts:433` "a global hooksPath is refused without changing global Git config", `test/init.complete.test.ts:525` "a worktree-scoped core.hooksPath is refused, not silently overridden" | None |
| 20-IN7 | 428 | 1 | "One line per existing generated file that differs, followed by unified diffs." | restates | The return expression at line 438 joins the lines, then the diffs. Each line and diff is asserted by `test/init.complete.test.ts:253` "init compares the owned runtime config byte for byte, as the hook does" and `test/init.complete.test.ts:319` "a hand-edited AGENTS block exits 1 with a diff and --force restores it" | None |
| 20-IN8 | 441 | 1 | "Write each file whose bytes change; the hook asset is made executable." | test (held) | `test/init.complete.test.ts:614` "the generated Deno hook runs under real Deno and delegates to the resolved launcher" (runs the written hook directly, which needs its mode); `test/init.mutation.test.ts:270` "--force leaves an identical pre-existing hook file at its own mode" (an identical hook is not rewritten, so it keeps its own mode). Checked by a break: with the `chmodSync` call at line 452 never taken, only `:614` fails among `init.complete`, `init.mutation`, `init` and `init.hardening` | None |
| 20-IN9 | 460 (460–464) | 1 | "Write the reviewed files, then set only the safe repo-local hooksPath. `--force` rewrites generated…" | test (missing) | "Write the reviewed files, then set only the safe repo-local hooksPath" is held by `test/init.complete.test.ts:445` "init spawns only its read-only Git queries and the one repo-local hooksPath write" (the exact spawn allowlist) and `test/init.complete.test.ts:269` "init writes every reviewed surface byte-stably"; "`--force` … is never translated into a native Lefthook install, reset, stage or stash" is held by no test: under the break for 20-IN9 (see Ticket 20, *Tests to add*) all 149 tests of the `init.complete`, `init.hardening`, `init.mutation`, `init`, `init.comments`, `codegraph.init`, `codegraph`, `cli`, `exec` and `vault` files pass | First adds test 20-IN9 (see Ticket 20, *Tests to add*) |
| 20-IN10+11 | 485, 486 | 2 | "Validate the repository's actual `.npmrc` against provisioning rules when" | test (held) | `test/init.hardening.test.ts:131` "init validates an existing repository .npmrc against provisioning rules" (an unsafe existing `.npmrc` exits 2 and writes nothing; `--force` replaces it with the reviewed template) | None |
| 20-IN12 | 557 | 1 | "Files written with the hook left off is not "ok": the commit path is…" | test (held) | `test/init.complete.test.ts:463` "a linked worktree leaves the shared core.hooksPath unchanged and says hooks are off" (the files are written, and init exits 1 saying the hook is not enabled); `test/init.mutation.test.ts:373` "a failing hooksPath write is refused" (a failed hooksPath write exits 1) | None |

#### `src/gates/ciAccounting.ts` (5)

| Row | Line | # | First words | Class | Destination | Burn-down ticket |
|---|---|---|---|---|---|---|
| 20-CA1 | 1 (1–7) | 1 | "§8.1 / §8.2 / M07 CI execution accounting: - Existing self-hosted routing validation (cumulative…" | test (held) | Routing: `test/gate.ciAccounting.test.ts:89` "routing dispatches when route cumulatively matches an available reviewed self-hosted profile", `test/gate.ciAccounting.test.ts:172` "routing refuses unknown routes, label subsets, extra labels, and mismatched runnerGroup or platform", `test/gate.ciAccounting.test.ts:210` "routing refuses ordered fallback, continue-on-error, new VM delivery, and trust-profile tampering", `test/gate.ciAccounting.test.ts:279` "routing refuses authorized route change with hosted substitution, missing authority, or gate-failure reclassification"; matrix: `test/gate.ciAccounting.test.ts:413` "matrix accounting passes when all required native legs succeed with exact identities and H/B/M (including 64-char SHA)", `test/gate.ciAccounting.test.ts:521` "matrix accounting refuses success-only aggregator checks and duplicate non-aggregator legs", `test/gate.ciAccounting.test.ts:570` "matrix accounting refuses spliced runId/attempt, preserves prior failed attempts, and validates carryover"; broad mutation: `test/gate.ciAccounting.test.ts:766` "broad mutation delegation passes with canonical linux-x64 run and verified non-x64 boundary proof", `test/gate.ciAccounting.test.ts:810` "broad mutation delegation refuses missing, duplicate, mismatched, or incomplete non-x64 legs"; tool artifact: `test/gate.ciAccounting.test.ts:868` "job-local tool artifact passes for exact lock pin, valid sha256 digests, temp dir, and lifecycle suppression", `test/gate.ciAccounting.test.ts:883` "job-local tool artifact refuses missing pin, wrong version, blank metadata, and invalid sha256 digests", `test/gate.ciAccounting.test.ts:960` "job-local tool artifact refuses unsafe runnerTempDir and runner.temp expression escapes", `test/gate.ciAccounting.test.ts:993` "job-local tool artifact refuses missing lifecycle suppression flags, negating flags, --force, and unsafe or shell binaries". The citations "§8.1 / §8.2 / M07" are deleted | None |
| 20-CA2 | 368 | 1 | "Validates §8.1/§8.2 existing self-hosted routing and authorized route changes." | test (held) | `test/gate.ciAccounting.test.ts:89` "routing dispatches when route cumulatively matches an available reviewed self-hosted profile"; authorized route changes: `test/gate.ciAccounting.test.ts:253` "routing dispatches to another reviewed available self-hosted profile under authorized protected change", `test/gate.ciAccounting.test.ts:279` "routing refuses authorized route change with hosted substitution, missing authority, or gate-failure reclassification", `test/gate.ciAccounting.test.ts:305` "routing refuses authorized route change altering trust profile, platform, or environmentKind, and queues if target unavailable". The citations are deleted | None |
| 20-CA3 | 558 | 1 | "Verifies §8.2 required-check matrix completeness, H/B/M bindings, and prior attempt preservation." | test (held) | `test/gate.ciAccounting.test.ts:480` "matrix accounting refuses missing required legs"; `test/gate.ciAccounting.test.ts:500` "matrix accounting refuses wrong workflow, job, app, platform, os, arch, and H/B/M"; `test/gate.ciAccounting.test.ts:570` "matrix accounting refuses spliced runId/attempt, preserves prior failed attempts, and validates carryover". The citation is deleted | None |
| 20-CA4 | 667 | 1 | "Verifies broad-mutation canonical Linux-x64 execution and non-x64 delegation/boundary proof." | test (held) | `test/gate.ciAccounting.test.ts:766` "broad mutation delegation passes with canonical linux-x64 run and verified non-x64 boundary proof"; `test/gate.ciAccounting.test.ts:810` "broad mutation delegation refuses missing, duplicate, mismatched, or incomplete non-x64 legs" | None |
| 20-CA5 | 772 | 1 | "Validates a locked job-local tool artifact against pin, sha256, job temp path, and lifecycle…" | test (held) | `test/gate.ciAccounting.test.ts:868` "job-local tool artifact passes for exact lock pin, valid sha256 digests, temp dir, and lifecycle suppression"; `test/gate.ciAccounting.test.ts:883` "job-local tool artifact refuses missing pin, wrong version, blank metadata, and invalid sha256 digests"; `test/gate.ciAccounting.test.ts:960` "job-local tool artifact refuses unsafe runnerTempDir and runner.temp expression escapes"; `test/gate.ciAccounting.test.ts:993` "job-local tool artifact refuses missing lifecycle suppression flags, negating flags, --force, and unsafe or shell binaries" | None |

#### `src/gates/directGates.ts` (11)

| Row | Line | # | First words | Class | Destination | Burn-down ticket |
|---|---|---|---|---|---|---|
| 20-DG1 | 1 (1–7) | 1 | "Direct quality gates for `superman gate pre-pr\|ci\|nightly` (spec §5.4, §5.10): G1 Archgate (plus SUP-007…" | restates | It lists the module's exports (`runG1Archgate`, `runG2TypecheckAndTests`, `runG3Knip`, `runG7Skills`, `runG10Biome`, `runG11Trivy`, `runG12Wiki`), whose rows below carry the behaviors. The citations (spec §5.4, §5.10, ticket 28) are deleted | None |
| 20-DG2 | 54 | 1 | "G2's typecheck commands, as the stage resolved them from the config or planned them;…" | test (held) | `test/affected.killers.test.ts:2946` "B3: runG2TypecheckAndTests refuses an absent or empty typecheck list, falls back on empty testArgvs, and catches failures on secondary commands" (a context with no typecheck commands is refused with `G2: no typecheck command to run` and runs nothing) | None |
| 20-DG3 | 257 | 1 | "G1: Strict Archgate check + SUP-007 `.trivyignore` refusal over `scanRoot`." | test (held) | `test/gate.directGates.test.ts:304` "G1 and G11 recursively catch nested and case-variant Trivy ignore/config files while skipping .git and node_modules"; `test/gate.directGates.test.ts:352` "G1 parses and validates Archgate JSON stdout, enforces exact version pin, and checks unarmed rules via GC01"; `--strict` by `test/changeAware.gateScopes.test.ts:335` "AC 4/5: G1 keeps the full Archgate check under --affected, and a report that evaluated zero rules blocks instead of passing" (`check --strict --output json`) | None |
| 20-DG4 | 448 | 1 | "G10: Biome correctness check with explicit error policy and cohort-separated 15/50/4 advisories." | test (held) | `test/gate.directGates.test.ts:212` "G10 fails on Biome correctness error with tool version and keeps 15/50/4 structural findings cohort-separated" | None |
| 20-DG5 | 593 | 1 | "G11: Trivy vulnerability/secret/misconfig scan over `scanRoot` with GC02 per-leg delegation." | test (held) | `test/gate.directGates.test.ts:143` "G11 fails on HIGH-severity vulnerable lockfile entry with tool version, refuses missing Trivy, and refuses .trivyignore"; `test/gate.directGates.test.ts:197` "G11 delegates on declared non-linux-x64 ci and nightly legs, naming the delegating leg, and refuses undeclared delegation" (GC02 per-leg delegation). The scanners are the argv's own `--scanners vuln,secret,misconfig` (lines 619–620) | None |
| 20-DG6 | 653 | 1 | "Malformed tool-assets.json leaves parsed undefined." | test (held) | `test/gate.directGates.test.ts:2263` "G2 fails closed on unreadable Vitest JSON, rejects failed/todo/skipped tests, and resolves deno pin from tool-assets.json" (the `{bad` case, lines 2429–2452: no deno call and a pass). Checked by two breaks of the catch block: `throw new Error("tool-assets");` and `parsed = { deno: { version: "2.9.8" } };` each fail that test alone | Leaves `} catch {}` (no selected mutant) |
| 20-DG7 | 696 (696–702) | 1 | "G2's typecheck: every command runs in turn. The commands are the stage's to resolve;…" | test (held) | `test/gate.directGates.test.ts:2014` "G2 runs every command of a typecheck list and reports each failing command with its own output" (every command runs; the first failing one decides the kind; a list's reason is every failing report in order); `test/gate.directGates.test.ts:1770` "G2 enforces --fast=false variants, SUPERMAN_DENO_BIN precedence, deno version regex, isolated failures, reporter dedup, Vitest fields, and exact n/a reason" (a lone command: `G2: typecheck failed\ntype err` at line 1898 and `G2: missing typecheck tool pnpm` at line 1906); `test/affected.killers.test.ts:2946` "B3: runG2TypecheckAndTests refuses an absent or empty typecheck list, falls back on empty testArgvs, and catches failures on secondary commands" (no default: `G2: no typecheck command to run`) | None |
| 20-DG8 | 944 | 1 | "G2: Exact-pinned `tsrs --noEmit`, supplemental `deno check`, and Vitest suite (never pass on zero…" | test (held) | `test/gate.directGates.test.ts:682` "G2 enforces tsrs without TSRS_FAST, supplemental deno check, Vitest, and refuses zero-test pass"; `test/gate.directGates.test.ts:1770` "G2 enforces --fast=false variants, SUPERMAN_DENO_BIN precedence, deno version regex, isolated failures, reporter dedup, Vitest fields, and exact n/a reason". "Exact-pinned" is not G2's check: G2 records `ctx.tools.tsrs` as its `toolVersion` (line 1007) and runs no version probe; the tsrs pin is `superman doctor`'s (`src/doctor.ts:72`) | None |
| 20-DG9 | 1074 | 1 | "G3: Knip dependency/export model verification with fail-closed JSON report parsing." | test (held) | `test/gate.directGates.test.ts:629` "G3 inspects top-level report.files, rejects non-object issues and invalid entry elements, and enforces exact pin + scanRoot"; `test/gate.directGates.test.ts:739` "G3 Knip, G7 Skills, and G12 Wiki enforce fail-closed reporting and GC01 declarations" | None |
| 20-DG10 | 1121 | 1 | "G7: Pinned skills verification (active lock/catalog) or GC01-declared `n/a`." | test (held) | `test/gate.directGates.test.ts:739` "G3 Knip, G7 Skills, and G12 Wiki enforce fail-closed reporting and GC01 declarations"; `test/gate.directGates.test.ts:1223` "G3 and G7 cover config errors, knip issues, exit errors, undeclared G7 n/a, and active G7 verify" (undeclared G7 n/a and an active verify); `test/gate.directGates.test.ts:2106` "G3, G7, and G12 enforce config reasons, entry/issue rules, slicing, G7 ci:true & trimmed stderr, and exact GC01 reasons" (`ci: true`) | None |
| 20-DG11 | 1140 | 1 | "G12: Governed wiki/vault status (declared `unarmed` until ticket 28 activates it; undeclared fails)." | test (held) | `test/gate.directGates.test.ts:739` "G3 Knip, G7 Skills, and G12 Wiki enforce fail-closed reporting and GC01 declarations"; `test/gate.directGates.test.ts:2106` "G3, G7, and G12 enforce config reasons, entry/issue rules, slicing, G7 ci:true & trimmed stderr, and exact GC01 reasons" (exact GC01 reasons). The ticket-28 citation is deleted; the code's own reason string keeps it | None |

#### `src/gates/effectiveConfig.ts` (13)

| Row | Line | # | First words | Class | Destination | Burn-down ticket |
|---|---|---|---|---|---|---|
| 20-EC1 | 1 (1–10) | 1 | "Effective config-closure discovery for G4. A protected config such as `tsconfig.json`, `biome.jsonc`, `lefthook.yml`, `vitest.config.ts`,…" | test (held) | `test/gate.hardening.test.ts:147` "G4 refuses staged edits to files pulled in by effective config closures" (on `ticket/demo-01`, staged edits to `config/ts-base.json` and other closure files are refused, an unstaged one too); `test/gate.hardening.test.ts:235` "G4 catches deletions of effective-config targets and allows src/ when base tsconfig has include" (deleting a closure target or its transitive leaf is refused); `test/effectiveConfig.test.ts:59` "resolves extends, references, importMap, stryker configFile and transitive chains" (`extends`, `references`, `importMap`, Stryker's `configFile`, runtime inputs); `test/effectiveConfig.test.ts:259` "handles JS comment/quote edge cases, import/export syntax variants, and anchored ESM fallbacks" (static module imports); `test/effectiveConfig.test.ts:477` "merges closures from MERGE_HEAD parents and ignores unreadable parent trees" (`MERGE_HEAD` parents); `test/effectiveConfig.test.ts:505` "handles missing index or unborn HEAD and caches shared blob OIDs across trees" (the staged index and `HEAD`) | None |
| 20-EC2 | 44 | 1 | "Whether a git ls-tree mode represents a regular file (100644 or 100755)." | restates | The function's name and `REGULAR_FILE_MODE` (line 41) say it; held by `test/effectiveConfig.test.ts:656` "isRegularFileMode accepts 100644 and 100755 only" | None |
| 20-EC3 | 51 | 1 | "Built-in protected path globs reused from `src/templates/config.ts`." | restates | The function's name and the import of `protectedList` from `../templates/config.ts` (line 17) say it | None |
| 20-EC4 | 56 (56–59) | 1 | "Full-path anchored glob matching matching `pr-policy.ts`: patterns without `/` match only at the repository…" | test (held) | `test/effectiveConfig.test.ts:639` "anchors slashless patterns to repo root while matching slash patterns full-path" (`sub/biome.json` does not match `biome.json`; slash patterns match full paths). The `pr-policy.ts` citation is deleted | None |
| 20-EC5 | 69 | 1 | "Normalizes an optional `GitTarget` (raw host or `{ host, env }`) into `GitOptions`." | restates | The function's name and its signature (`GitTarget` to `GitOptions`) say it; held by `test/effectiveConfig.test.ts:937` "unpackTarget normalizes undefined, bare ExecHost, and GitOptions" | None |
| 20-EC6 | 75 | 1 | "Lists every tree entry (mode, oid, path) in a Git revision via `ls-tree -r…" | restates | The function's name, its return type `TreeObjectEntry[]` and its `ls-tree` argv say it; held by `test/effectiveConfig.test.ts:944` "lsTreeEntries rejects malformed records and preserves paths with spaces" | None |
| 20-EC7 | 125 | 1 | "Comment- and trailing-comma-safe JSONC parser that throws descriptive errors." | test (held) | `test/effectiveConfig.test.ts:25` "parses line comments, block comments, escaped strings and trailing commas" (comments, escapes and trailing commas, through `parseJsonc`); `test/effectiveConfig.test.ts:771` "fails closed on symlinks, knowledge-root policy files, bad refs, hook includes, and unreviewed packages" (rows at lines 799–800: "Unterminated policy comment" and "Expected a policy object" reach the G4 error) | None |
| 20-EC8 | 162 | 1 | "Comment- and trailing-comma-safe JSONC parser without dependencies." | test (held) | `test/effectiveConfig.test.ts:25` "parses line comments, block comments, escaped strings and trailing commas"; `test/effectiveConfig.test.ts:43` "returns undefined on unterminated comments, invalid JSON or non-object roots". "Without dependencies" restates the file's imports | None |
| 20-EC9 | 420 (420–425) | 1 | "Pure closure resolver over a file inventory and async content reader. Returns only files…" | test (held) | `test/effectiveConfig.test.ts:59` "resolves extends, references, importMap, stryker configFile and transitive chains" (the sorted list holds the referenced files and none of the roots `tsconfig.json`, `biome.jsonc`, `deno.json`, `stryker.config.json`, `.superman/runtime.json`); `test/effectiveConfig.test.ts:186` "reports unparsable protected JSON/JSONC configs as fail-closed errors" (unparsable configs are errors) | None |
| 20-EC10 | 464 (464–469) | 1 | "Inspect both the staged index (`:0`) and base trees (`HEAD` plus any `MERGE_HEAD` parents)…" | test (held) | `test/gate.hardening.test.ts:235` "G4 catches deletions of effective-config targets and allows src/ when base tsconfig has include" (a staged deletion of a closure target is refused); `test/effectiveConfig.test.ts:477` "merges closures from MERGE_HEAD parents and ignores unreadable parent trees" (a closure only a `MERGE_HEAD` parent holds); `test/effectiveConfig.test.ts:505` "handles missing index or unborn HEAD and caches shared blob OIDs across trees" (case 3: two unique OIDs across `:0` and `HEAD` spawn `git show` twice) | None |
| 20-EC11 | 513 (513–518) | 1 | "Hardened JS/TS executable policy config scanner matching `pr-policy.ts`. Static string-literal includes stay supported; comments,…" | test (held) | `test/effectiveConfig.test.ts:567` "extracts static import, export-from, dynamic string import, and require literals"; `test/effectiveConfig.test.ts:596` "fails closed on comments, slash expressions, and template literals"; `test/effectiveConfig.test.ts:603` "fails closed on dynamic imports, require expressions, and filesystem reads"; `test/effectiveConfig.test.ts:613` "fails closed on loader capabilities, reflection, computed access, and escaped identifiers". The `pr-policy.ts` citation is deleted | None |
| 20-EC12 | 742 | 1 | "Parses a strict JSON object, returning `null` on invalid JSON or non-object roots." | test (held) | `test/effectiveConfig.test.ts:965` "covers stryker/deno/archgate/runtime/hook/vitest-helper edge cases, config merge, sorting, and cache" (rows "syntactically invalid superman.config.json" (line 1458) and "non-object superman.config.json" (line 1481) fail closed with "Cannot establish configured protected paths") | None |
| 20-EC13 | 823 (823–830) | 1 | "Revision-pair effective policy closure matching…" | test (held) | `test/effectiveConfig.test.ts:703` "discovers transitive configs, Deno runtime/config/lock/import-map inputs, bootstrap policyInputs, and reviewed vitest helpers" (config roots, Deno runtime/config/lock/import-map inputs, bootstrap `policyInputs`); `test/effectiveConfig.test.ts:771` "fails closed on symlinks, knowledge-root policy files, bad refs, hook includes, and unreviewed packages" (symlinks, knowledge roots, bad refs, hook includes, unreviewed packages); `test/effectiveConfig.test.ts:965` "covers stryker/deno/archgate/runtime/hook/vitest-helper edge cases, config merge, sorting, and cache" (`paths.protected` from `superman.config.json`, config merge). The `pr-policy.ts` line-range citation is deleted | None |

#### `src/gates/executionProfiles.ts` (10)

| Row | Line | # | First words | Class | Destination | Burn-down ticket |
|---|---|---|---|---|---|---|
| 20-EP1 | 7 (7–13) | 1 | "Protected execution profiles (`.superman/ci/execution-profiles.json`), read by the live gate to stamp each CI receipt's…" | test (held) | Stamping: `test/gate.executionProfiles.test.ts:214` "a matching CI runner stamps the reviewed profile identity"; merge-ready's check of the stamped receipt: `test/merge-ready.identities.test.ts:533` "blocks missing, unknown, unapproved, or mismatched self-hosted profiles and missing policy files" (an unknown profile id and a profileHash that disagrees exit 1), and the read at the base revision is ticket 15's row L1 (`src/mergeReady/policyLoader.ts`); "never authored by a ticket PR": `test/gate.pathPolicy.test.ts:576` "refuses protected paths, effective config closure, policy-owned package.json, protected fields, ratchet regression, and non-Status ticket edits" (`.superman/vault/vault.json` refused under the built-in `.superman/**`). The citation "§8" and "André or an authorized administrator" are deleted: the v0 spec's *Execution profiles* bullet (`.scratch/superman-v0/spec.md:606`) records both | None |
| 20-EP2 | 23 | 1 | "The access boundary every reviewed profile and CI receipt declares (merge-ready refuses any other)." | test (held) | The type `AccessDeclaration` carries the three literal values; `test/gate.executionProfiles.test.ts:104` "refuses malformed envelopes and entries" (access cases at lines 139–151); `test/merge-ready.identities.test.ts:599` "validates existing-image immutable digests, access boundaries, GC05 candidate asset refusal, and historical/aggregator refusals" (`tokenPermission = "write"` exits 1 at lines 634–639) | None |
| 20-EP3 | 50 | 1 | "Canonical serialization: sorted keys, `profileHash` omitted. Shared with the file's hashes." | test (held) | `test/gate.executionProfiles.test.ts:65` "the canonical profile hash is stable across key order and omits profileHash" (a reordered profile hashes to the fixture's hash); "shared with the file's hashes": `test/gate.executionProfiles.test.ts:172` "parseExecutionProfiles accepts a version-1 file and binds each stored hash to its content" (a stored hash that differs is refused, line 183) | None |
| 20-EP4 | 80 (80–83) | 1 | "Parses one profile entry without verifying its `profileHash`. Exported so tests can observe each…" | restates | `parseExecutionProfiles` calls it and then compares the hash (lines 187–190); the test file imports it | None |
| 20-EP5 | 178 (178–181) | 1 | "Returns the valid profiles of a version-1 file whose stored hash binds its declared…" | test (held) | `test/gate.executionProfiles.test.ts:172` "parseExecutionProfiles accepts a version-1 file and binds each stored hash to its content" | None |
| 20-EP6 | 196 | 1 | "Loads the protected profiles file from the checkout; an absent or invalid file yields…" | test (held) | `test/gate.executionProfiles.test.ts:188` "loadExecutionProfiles reads the checkout file and tolerates absence" (absent file and "not json" both give []); "fail closed at merge": `test/merge-ready.identities.test.ts:533` "blocks missing, unknown, unapproved, or mismatched self-hosted profiles and missing policy files" ("unknown or unapproved profile", the branch an unstamped receipt takes at `src/mergeReady/executionIdentities.ts:383`–`:385`) | None |
| 20-EP7 | 208 | 1 | "The profile whose declared jobs include `job` and whose approved runners include `runnerName`, with…" | test (held) | `test/gate.executionProfiles.test.ts:281` "matchExecutionProfile selects by job and runner"; `test/gate.executionProfiles.test.ts:294` "a runner routed by a later profile stamps that profile's declared runner id" | None |
| 20-EP8 | 222 (222–227) | 1 | "Stamps the reviewed execution-profile identity onto a CI receipt's `executionIdentity` (profile fields, the approved…" | test (held) | `test/gate.executionProfiles.test.ts:214` "a matching CI runner stamps the reviewed profile identity"; `test/gate.executionProfiles.test.ts:246` "a runner outside the approved set leaves the profile identity unstamped"; `test/gate.executionProfiles.test.ts:255` "a job outside the profile's jobs leaves the profile identity unstamped"; `test/gate.executionProfiles.test.ts:261` "a local run without a CI run id leaves the profile identity unstamped" | None |
| 20-EP9+10 | 252, 253 | 2 | "Stamp whichever environment identity the profile declares; a parsed profile carries" | test (held) | `test/gate.executionProfiles.test.ts:214` "a matching CI runner stamps the reviewed profile identity" (`"imageDigest" in identity` is false); `test/gate.executionProfiles.test.ts:271` "an existing-image match stamps digest and provenance instead of a native inventory" (`"nativeInventory" in identity` is false); "exactly one kind": `test/gate.executionProfiles.test.ts:98` "accepts a valid native and a valid existing-image profile" (each fixture parses to itself) | None |

#### `src/gates/gateRunner.ts` (7)

| Row | Line | # | First words | Class | Destination | Burn-down ticket |
|---|---|---|---|---|---|---|
| 20-GR1 | 1 (1–5) | 1 | "Quality gate stage runner for `superman gate pre-pr\|ci\|nightly` (Ticket 05 & Ticket 06): G1-G12…" | test (held) | `test/gate.runner.test.ts:177` "runs the full pre-pr quality portfolio when --gate is omitted and fails closed on missing tools/configs or unknown gates" (the full pre-pr portfolio); `test/gate.runner.test.ts:229` "G4 passes on valid ticket, spec, chore/skills, chore/wiki, and main branches and fails 1-line on unknown branch" and `test/gate.runner.test.ts:2198` "resolves GITHUB_HEAD_REF, emits deno runtime in tools, marks scoped G4/G8/G9 receipts, checks real non-md inline line citations (P2-2), and forwards config.identity.approvers" (`stage: "scoped"`) (scoped); `test/gate.runner.test.ts:437` "CI stage validates H/B/M pull_request event and tested merge parent pair" and `test/gate.runner.test.ts:1182` "CI H/B/M validation covers every trigger, event parse error, field mismatch, SHA-256, and merge-parent failure" (H/B/M); `test/gate.stageQuality.test.ts:648` "refuses missing local Trivy, zero tests in G2, candidate tool-assets on linux-x64 AND darwin-arm64/macos-arm64 (GC05), undeclared n/a (GC01), stage divergence, and dirty input integrity" (GC05, GC01 and input integrity), `test/gate.stageQuality.test.ts:851` "GC02: declares G11 delegation per leg on ci and nightly alike, naming delegating leg and failing undeclared delegation" (GC02); `test/gate.ciParity.test.ts:515` "scoped CI receipt (g6-slow n/a) writes schema-valid stage=ci feedback=scoped verdict=partial-feedback and passes merge-ready" (schema-valid scoped CI receipt). The citations (Ticket 05 & Ticket 06) are deleted; "G1-G12" is stale, since the stage also plans and runs G13 (`test/changeAware.scopePlan.test.ts:106` "AC 4: every gate gets its own complete governing scope; the selected test list narrows G2's tests and nothing else") | None |
| 20-GR2 | 60 | 1 | "Not exposed by the CLI: ticket 21 supplies the stored passes." | restates | `src/cli.ts:259` builds `GateRunnerOptions` without `cachedPasses`, so only an in-process caller passes it. PR #90 (ticket 21, merged at `847278be`) added `gateCache` beside it (line 62) and still leaves `cachedPasses` unexposed by the CLI; the ticket-21 citation is deleted | None |
| 20-GR3 | 63 | 1 | "Not exposed by the CLI: the trusted safety state; the change model defaults it…" | restates | `src/cli.ts:259` passes no `safetyLedger`; at `847278be` (after PR #90 merged), `resolveGateSafetyLedger` (lines 780–804, called at 875–882) reads a ledger from `SUPERMAN_SAFETY_LEDGER` or `.superman-ci/safety-ledger.json` whenever the gate cache is active or a ledger is present (held by `test/gateCache.stagePolicy.test.ts:125` "classifies an expired SUPERMAN_SAFETY_LEDGER override as untrustworthy when cache is disabled"), and falls back to `DEFAULT_SAFETY_LEDGER` (`state: "on"`, `src/affected/model.ts:47`) when neither is. The prose comment's second clause is partially stale at `5f394bf7` and is deleted | None |
| 20-GR4 | 426 | 1 | "Missing or malformed bootstrap.json yields no policyInputs." | test (held) | `test/gate.runner.test.ts:1383` "covers tree read failures, traceability/policy/citation branches, inventory snapshot loading, branch kinds, and G9 policyInputs + unimplemented refactor" (the `{invalid` scenario, lines 1688–1706: a malformed bootstrap.json neither crashes G9 nor adds a policy input); missing: `test/gate.runner.test.ts:294` "G9 executes behavior replay, records behaviorReplay + H/B/M in receipt, and fails on passing-on-base". Checked by two breaks of the catch block: `throw new Error("bootstrap");` fails 5 tests of the file, `:1383` and `:294` among them; `parsed = { policyInputs: ["src/policy.ts"] };` fails 3, `:1383` among them | Leaves `} catch {}` (no selected mutant) |
| 20-GR5 | 676 | 1 | "A scoped run of one of these gates evaluates its policy alone, outside the…" | test (held) | `test/gate.runner.test.ts:2198` "resolves GITHUB_HEAD_REF, emits deno runtime in tools, marks scoped G4/G8/G9 receipts, checks real non-md inline line citations (P2-2), and forwards config.identity.approvers" (a scoped G4 run writes `stage: "scoped"`, `scope: ["G4"]`); `test/gate.runner.test.ts:229` "G4 passes on valid ticket, spec, chore/skills, chore/wiki, and main branches and fails 1-line on unknown branch", `test/gate.runner.test.ts:264` "G8 verifies approved-base ticket Status-only edits, brought tickets, and spec/chore n/a", `test/gate.runner.test.ts:294` "G9 executes behavior replay, records behaviorReplay + H/B/M in receipt, and fails on passing-on-base" (each policy gate alone) | None |
| 20-GR6 | 681 | 1 | "Under --affected, a scoped G4/G8/G9 run records the gate's planned fresh-policy scope on each…" | test (held) | `test/gate.runner.test.ts:322` "ticket 13 AC 9: under --affected, G9 replays the changed behaviour test fresh and in full although the affected selection is empty" (the scoped G9 result carries `evidence.scope` equal to the fresh-policy scope under --affected) | None |
| 20-GR7 | 831 | 1 | "Runs `superman gate pre-pr\|ci\|nightly` and writes a schema-valid `superman.receipt/1`." | restates | The function's name and `GateStage` say it; the schema-valid receipt is held by `test/gate.ciParity.test.ts:515` "scoped CI receipt (g6-slow n/a) writes schema-valid stage=ci feedback=scoped verdict=partial-feedback and passes merge-ready" | None |

#### `src/gates/gateScopes.ts` (16)

| Row | Line | # | First words | Class | Destination | Burn-down ticket |
|---|---|---|---|---|---|---|
| 20-GS1 | 1 (1–7) | 1 | "Per-gate governing scopes derived from the shared change model (spec §5.7 "Gate selection and…" | test (held) | `test/changeAware.scopePlan.test.ts:106` "AC 4: every gate gets its own complete governing scope; the selected test list narrows G2's tests and nothing else" (every gate's own scope; the selected test list narrows G2's tests and nothing else); `test/changeAware.gateScopes.test.ts:450` "AC 6: under --affected, G5 measures the whole approved corpus, including a changed-file clone of an unchanged file no selected test covers" (G5 keeps the whole corpus under --affected); `test/changeAware.scopePlan.test.ts:229` "AC 7: under a force-full trigger every planned scope is full, and G6 has no plan entry because its lane records its own" (`not.toContain("G6")`). "The stage plans every scope before any gate runs" restates `planGateScopes` and its one call before the handlers. The citations (spec §5.7, ADR 0010) are deleted | None |
| 20-GS2 | 26 | 1 | "A scope its gate never narrows: the handler runs its whole configured check." | restates | The type `FullScope = GateScope & { mode: "full" }` says it | None |
| 20-GS3 | 29 | 1 | "G2's parts: only its ordinary tests and its typecheck may narrow." | restates | The field types of `G2Scopes` say it: `tests` and `typecheck` are `GateScope`, every other part is `FullScope` | None |
| 20-GS4 | 36 | 1 | "G2 as a whole is never reused: its critical cases execute fresh. Per-target reuse…" | test (held) | `test/changeAware.gateScopes.test.ts:182` "AC 1: with two independent targets only the changed target's tests run, G2 as a whole is never reused, and the receipt lists the skipped target nowhere" (`cache: "never"` on G2); `test/changeAware.gateScopes.test.ts:266` "AC 9: critical cases run fresh beside an empty ordinary selection; with neither, the configured suite runs and the record says so" (critical scope `cache: "never"` beside an eligible ordinary selection); `test/changeAware.scopePlan.test.ts:106` "AC 4: every gate gets its own complete governing scope; the selected test list narrows G2's tests and nothing else" (G2 `cache: "never"`, critical `cache: "never"` on a trusted ledger). The field's literal type `cache: "never"` also says it. The ticket-21 citation is deleted (ticket 21, PR #90, merged at `847278be` and implemented per-target G2 reuse in `src/gates/directGates.ts:751–1010` and `src/gates/g2Units.ts`) | None |
| 20-GS5 | 40 | 1 | "A reused pass as spec §5.5 records it on the result: its cache key,…" | restates | The type `CachedPass = NonNullable<ReceiptResult["cached"]>` says it: the receipt type and `schema/receipt.v1.json` name the key, tier and producing commit. The spec citation is deleted | None |
| 20-GS6 | 43 (43–46) | 1 | "The seam through which a gate run looks up a cached pass for a…" | test (held) | `test/changeAware.passReuse.test.ts:61` "with passes planted for every gate and scope, only the eligible gates reuse them: critical cases, Archgate, policy, replay, security, mutation and wiki checks execute fresh beside an empty ordinary selection" (only G3, G5 and G10, whose scopes are eligible, reuse a planted pass); `test/changeAware.passReuse.test.ts:109` "a safety ledger that is not on ignores every planted pass and runs the uncached full checks". The type name `CachedPassLookup` says it is the lookup seam; "production runs pass none" restates `src/cli.ts:259`, which builds `GateRunnerOptions` without `cachedPasses`. The ticket-21 citation is deleted | None |
| 20-GS7 | 64 | 1 | "One owner-governed critical case and the argv that runs it fresh." | restates | The type `CriticalCaseRun` and its fields say it; "owner-governed" and "fresh" are the scope's own reason, asserted by `test/changeAware.scopePlan.test.ts:106` "AC 4: every gate gets its own complete governing scope; the selected test list narrows G2's tests and nothing else" | None |
| 20-GS8 | 69 | 1 | "The configured full typecheck: every command runs when G2's typecheck is not narrowed." | test (held) | `test/changeAware.gateScopes.test.ts:408` "AC 7: a full typecheck configured as a list of commands runs every command, with or without --affected, and records them all" (both commands of a two-command full typecheck run, with or without --affected, and the scope records both) | None |
| 20-GS9 | 79 (79–82) | 1 | "The governed knowledge roots of spec §5.8: a wiki link may reach any wiki…" | test (held) | `test/changeAware.scopePlan.test.ts:197` "AC 10: G12's scope lists every changed or deleted knowledge input a wiki link can reach, even one affected.ignore matches, and never reuses a pass" (files list wiki pages, an image, an asset and the vault's candidate and raw source). The spec citation is deleted | None |
| 20-GS10 | 85 | 1 | "Argvs in first-seen order, each once." | restates | The name `uniqueArgvs` and its `Map` body say it | None |
| 20-GS11 | 92 | 1 | "G2's commands from its planned scopes: the typecheck's (none when unplanned), then tests and…" | restates | The function's name, return type and body say it; G2's refusal when no typecheck is planned is held by `test/affected.killers.test.ts:2946` "B3: runG2TypecheckAndTests refuses an absent or empty typecheck list, falls back on empty testArgvs, and catches failures on secondary commands" (`G2: no typecheck command to run`) | None |
| 20-GS12 | 109 | 1 | "The gates that check fresh policy, integrity, trace or replay evidence." | restates | The type `FreshPolicyGate` and its members say it, beside the constant `FRESH_POLICY` | None |
| 20-GS13 | 112 | 1 | "A gate that checks fresh policy, integrity, trace or replay evidence: test selection never…" | restates | The function returns `mode: "full"` with `FRESH_POLICY` ("fresh policy, integrity, trace and replay checks are not narrowed by test selection") as its reason; `test/changeAware.scopePlan.test.ts:106` "AC 4: every gate gets its own complete governing scope; the selected test list narrows G2's tests and nothing else" (G4, G7, G8 and G9 equal that scope) | None |
| 20-GS14 | 189 | 1 | "Changed or deleted knowledge inputs: never blanket-ignored, whatever `affected.ignore` says." | test (held) | `test/changeAware.scopePlan.test.ts:197` "AC 10: G12's scope lists every changed or deleted knowledge input a wiki link can reach, even one affected.ignore matches, and never reuses a pass" (affected.ignore matches docs/**, wiki/** and .superman/vault/**, and the deleted wiki/assets/old.svg is listed) | None |
| 20-GS15 | 222 | 1 | "Derives every planned gate's governing scope from the change model before any gate runs." | restates | The function's name and signature say it | None |
| 20-GS16 | 272 | 1 | "Records the scope that governed a gate run (G2's per part) in its result's…" | test (held) | `test/gate.stageMutation.test.ts:2459` "ticket 59: preserves quality phases, timings, and capped failureTail on nightly corpus and risk-affected failures" (`result.evidence.strykerTail` kept beside the scope) and `test/gate.stageMutation.test.ts:2285` "ticket 59: handles real ETIMEDOUT with partial stdout, preserving strykerTail, failureTail, quality, and restoring originals"; G2's per-part scope by `test/changeAware.passReuse.test.ts:61` "with passes planted for every gate and scope, only the eligible gates reuse them: critical cases, Archgate, policy, replay, security, mutation and wiki checks execute fresh beside an empty ordinary selection" (G2's evidence scope holds `tests` and `critical`). Checked by a break: `evidence: { scope }` in place of `evidence: { ...asObject(result.evidence), scope }` fails 4 tests of `test/gate.stageMutation.test.ts`, while `changeAware.gateScopes`, `changeAware.passReuse`, `gate.runner`, `gate.stageQuality`, `gate.directGates` and five more pass. The held tests drive `src/gates/stageMutation.ts` (ticket 19's file), which nothing changes | None |

#### `src/gates/inventories.ts` (2)

| Row | Line | # | First words | Class | Destination | Burn-down ticket |
|---|---|---|---|---|---|---|
| 20-IV1 | 1 (1–7) | 1 | "Protected quality inventory and policy declaration validator (ticket 05, carried from ticket 02). Validates…" | test (held) | The five `describe` blocks of `test/gate.inventories.test.ts`: `test/gate.inventories.test.ts:237` "fails when bootstrap.json is missing, malformed, non-object, or wrong version", `test/gate.inventories.test.ts:563` "fails on missing, malformed, wrong version, invalid root, or empty groups", `test/gate.inventories.test.ts:766` "fails on missing, wrong version, empty/non-array dispositions, and duplicates", `test/gate.inventories.test.ts:875` "validates assumptions array, sha256 format, existence, and fails on stale assumption hashes", `test/gate.inventories.test.ts:943` "fails on missing file, wrong version/target, or invalid minimum floors", `test/gate.inventories.test.ts:1046` "fails on missing biome.json, disabled linter, or weakened correctness rules". The ticket citations are deleted | None |
| 20-IV2 | 63 | 1 | "Missing root, missing file, or unreadable path fails closed as undefined." | test (missing) | "Missing root" is held by `test/gate.inventories.test.ts:209` "fails closed when root does not exist" (break-verified: rethrowing fails only this test); "missing file" in an existing root is held by no test: under the break for 20-IV2 (see Ticket 20, *Tests to add*) all 18 tests of `test/gate.inventories.test.ts` pass, and so do those of `test/gate.ciParity.test.ts` (excluding B1 in a single-commit copy). The default reader is the only one that reaches this catch, and only tests use it: `src/gates/gateRunner.ts:396` and `:413` pass their own `readFile` | First adds test 20-IV2 (see Ticket 20, *Tests to add*). Leaves `} catch {}` (no selected mutant) |

#### `src/gates/pathPolicy.ts` (4)

| Row | Line | # | First words | Class | Destination | Burn-down ticket |
|---|---|---|---|---|---|---|
| 20-PP1 | 1 (1–11) | 1 | "G4 path policy evaluator and branch classifier (spec §5.3–5.4, full parity with `.superman/deno-bootstrap/pr-policy.ts`). Classifies…" | test (held) | Branch classes: `test/gate.pathPolicy.test.ts:220` "classifies main, spec, spec lanes, legacy double-hyphen lanes, ticket, chore/skills, and chore/wiki" (`spec/superman-v0-deno-cutover` lands on the longest base slug `superman-v0`), `test/gate.pathPolicy.test.ts:285` "returns a single deterministic 1-line refusal for unrecognized branch forms and malformed templates"; `test/gate.pathPolicy.test.ts:576` "refuses protected paths, effective config closure, policy-owned package.json, protected fields, ratchet regression, and non-Status ticket edits" (closure, protected fields, ratchet regression); `test/gate.pathPolicy.test.ts:461` "chore/wiki-* allows only regular Markdown under wiki and candidates, refusing vault.json, raw, non-md, symlinks, and code" (regular-file knowledge); `test/gate.pathPolicy.test.ts:686` "enforces base-declared Kind: knowledge strictly (wiki/candidates/Status-only; refuses code, tests, ratchet, package.json, self-reclassification)"; `test/gate.pathPolicy.test.ts:733` "rejects NFC collisions, case/NFD protected aliases, knowledge & protected symlinks, malformed configs, and git failures" (NFC collisions and case/Unicode aliases). The citation and "full parity with `.superman/deno-bootstrap/pr-policy.ts`" are deleted with no test or ADR: the parity claim is false at `5f394bf7`, because this file checks comment baselines (`checkCommentBaselineFile`, lines 388, 427 and 464) and the twin does not (C44; `spec/superman-v0-harvest-findings` initially planned a third v0 ticket to verify the gap under C43 and dropped it once verified that the twin is unused, C14-frozen and retiring) | None |
| 20-PP2 | 163 | 1 | "Classifies a branch name into its G4 PR kind or a single-line refusal." | restates | The function's name and its return type `BranchClassification` say it; the one-line refusal is held by `test/gate.pathPolicy.test.ts:285` "returns a single deterministic 1-line refusal for unrecognized branch forms and malformed templates" | None |
| 20-PP3 | 466 | 1 | "Protected package fields are validated separately; unrelated metadata stays editable." | test (held) | `test/gate.pathPolicy.test.ts:491` "allows code, tests, regular knowledge, neutral package.json, Status-only own ticket, brought ticket, unprotected symlinks, and ratchet tightening" (neutral package.json passes); `test/gate.pathPolicy.test.ts:576` "refuses protected paths, effective config closure, policy-owned package.json, protected fields, ratchet regression, and non-Status ticket edits" (policy-owned package.json and the protected field fail). Checked: with the branch pushing the protected-path finding, both fail | Leaves empty `else if` block on two lines under Biome 2.6.11 (no modified line); do not invert the condition |
| 20-PP4 | 500 | 1 | "Evaluates full G4 path policy for `baseSha...candidateSha` on `branch`." | restates | The function's name and the three-dot diff at line 507 say it | None |

#### `src/gates/preCommit.ts` (7)

| Row | Line | # | First words | Class | Destination | Burn-down ticket |
|---|---|---|---|---|---|---|
| 20-PC1 | 1 (1–10) | 1 | "`superman gate pre-commit`: fast, partial feedback on the staged index. The stage reads the…" | test (held) | `test/gate.scope.test.ts:117` "partial staging checks the staged path and leaves index, worktree and stash unchanged" (index, worktree and stash unchanged); `test/gate.scope.test.ts:138` "unstaged and untracked files are not in the gate's scope"; `test/gate.scope.test.ts:216` "G9 says what it checked: the working tree, and a failure is not reported green" (G9's reason names the working tree); `test/gate.scope.test.ts:321` "a failed stage writes a partial-feedback receipt with the gate exit code" (`feedback: "partial"`). "Reads the staged path list once" and `archgate --staged` restate the code | None |
| 20-PC2 | 133 | 1 | "Run every test argv in turn; the first failure, or else the last pass,…" | test (missing) | "Every test argv in turn" restates `runInTurn`; "the first failure … is the outcome" is held by no test: under the break for 20-PC2 (see Ticket 20, *Tests to add*) all 24 test files that run the pre-commit gate pass. `test/gate.precommit.test.ts:177` "the first failing test command is the gate outcome" asserts only exit 1 | First adds test 20-PC2 (see Ticket 20, *Tests to add*) |
| 20-PC3 | 170 (170–175) | 1 | "G2's typecheck from one run per configured command, in order. The first failing run…" | test (held) | `test/gate.precommit.test.ts:200` "a typecheck configured as a list runs every command and reports each failing one with its output" (every command runs; both failing outputs reported; an erroring first run is a tool error and hides no later type error; a passing list passes); `test/gate.precommit.test.ts:352` "a tool error that is not a missing tool keeps its own reason" and `test/gate.precommit.test.ts:373` "a lone typecheck command whose tool is missing prints the gate's own line" (a lone command reads as any tool's); the order of a list's report through the shared `listOutcome` by `test/gate.directGates.test.ts:2014` "G2 runs every command of a typecheck list and reports each failing command with its own output" | None |
| 20-PC4 | 182 (182–185) | 1 | "The tests read the checkout, not an index-only sandbox, so G9 names the working…" | test (held) | `test/gate.scope.test.ts:216` "G9 says what it checked: the working tree, and a failure is not reported green" (pass reason "selected tests are green on the working tree, not an index-only sandbox"; fail reason "selected tests failed on the working tree: exit 1") | None |
| 20-PC5 | 257 (257–261) | 1 | "The fail-closed receipt for a refusal that stops before any tool runs. The gate…" | test (held) | `test/gate.scope.test.ts:321` "a failed stage writes a partial-feedback receipt with the gate exit code" (receipt `exitCode: 1`); `test/gate.scope.test.ts:261` "a pre-commit touching a protected path on a ticket branch fails one line naming it" (one stderr line); `test/gate.precommit.test.ts:441` "a refusal whose receipt cannot be written is a tool error" (exit 2 when the refusal's receipt cannot be written); skipped checks by `test/gate.precommit.staged.test.ts:478` "records G4/G8 n/a on main and spec branches, and reports G8 traceability and G4 file/non-file refusals before tools" (`not run after a G8 traceability failure`) | None |
| 20-PC6 | 386 (386–389) | 1 | "Builds a temporary commit of the staged index outside the repository (with HEAD +…" | test (held) | `test/gate.precommit.staged.test.ts:354` "handles error branches (git metadata, write-tree, commit-tree) and cleans up temp store" (temporary object store outside the repository, removed); `test/gate.precommit.staged.test.ts:398` "falls back cleanly when unborn, origin/main missing, or git errors, and passes CRLF paths + merge parents + default env/branches" (commit-tree `-p` parents; fallback without origin/main); `test/gate.precommit.staged.test.ts:478` "records G4/G8 n/a on main and spec branches, and reports G8 traceability and G4 file/non-file refusals before tools" (G4 and G8 refusals) | None |
| 20-PC7 | 505 (505–510) | 1 | "The stage. A protected path or field fails before any tool runs; every other…" | test (missing) | "A protected path or field fails before any tool runs" restates the name `refuseBeforeTools` and its skip reasons ("not run after a protected-path failure") and is held by `test/gate.scope.test.ts:261` "a pre-commit touching a protected path on a ticket branch fails one line naming it"; exit 2 for a missing tool and 1 for a failed check are held by `test/gate.scope.test.ts:346` "a missing tool is a tool error: exit 2 and the receipt keeps the code" and `test/gate.scope.test.ts:321` "a failed stage writes a partial-feedback receipt with the gate exit code"; "every other failure still runs the remaining independent checks" is held by no test: under the break for 20-PC7 (see Ticket 20, *Tests to add*) all 24 test files that run the pre-commit gate pass | First adds test 20-PC7 (see Ticket 20, *Tests to add*) |

#### `src/gates/protectedFields.ts` (7)

| Row | Line | # | First words | Class | Destination | Burn-down ticket |
|---|---|---|---|---|---|---|
| 20-PF1 | 1 (1–6) | 1 | "Protected JSON-pointer fields. Supports both staged-index comparison (`:0` against `HEAD` + `MERGE_HEAD` parents for…" | restates | It lists the module's exports, whose rows below carry the behaviors | None |
| 20-PF2 | 24 | 1 | "Built-in `package.json` protected pointers reused from `src/templates/config.ts`." | restates | The function's name and the import of `PROTECTED_PACKAGE_POINTERS` from `../templates/config.ts` (line 11) say it; held by `test/protectedFields.test.ts:435` "exposes built-in package.json pointers reused from config template" | None |
| 20-PF3 | 29 | 1 | "Strict RFC 6901 JSON Pointer syntax validation (`""` or `/...` with only `~0`/`~1` escapes)." | test (held) | `test/protectedFields.test.ts:424` "validates RFC 6901 JSON pointer grammar strictly" | None |
| 20-PF4 | 109 (109–114) | 1 | "The protected-field changes in the staged index. A file the base does not hold…" | test (held) | `test/protectedFields.test.ts:103` "a newly added file judges every pointer as appearing"; `test/protectedFields.test.ts:111` "a deleted file judges every pointer as disappearing"; `test/protectedFields.test.ts:190` "an unparsable blob fails closed even when base has no protected pointers" (invalid JSON in `HEAD` and in the index); `test/protectedFields.test.ts:293` "non-object root JSON blobs (null, array, primitive) fail closed" | None |
| 20-PF5+6 | 129, 130 | 2 | "A merge can leave the index equal to HEAD while another parent differs;" | test (held) | `test/protectedFields.test.ts:140` "a merge parent is judged even when the index matches HEAD"; `test/protectedFields.test.ts:243` "an unstaged protected file is judged during a merge" | None |
| 20-PF7 | 193 (193–199) | 1 | "Revision-pair protected-field evaluation for G4 PR checks (`baseSha` vs `candidateSha`). Always includes built-in `package.json`…" | test (missing) | Built-in pointers and editable metadata are held by `test/protectedFields.test.ts:464` "enforces built-in package.json pointers while leaving unrelated metadata editable"; RFC 6901 by `test/protectedFields.test.ts:511` "handles RFC 6901 escapes (~0, ~1, ~01), root empty pointer, and empty-key pointer"; symlinks, invalid JSON, unsafe paths and case aliases by `test/protectedFields.test.ts:533` "fails closed on invalid RFC 6901 pointers, unsafe file paths, symlinks, invalid JSON, and case aliases". "Submodules" is held by no test: under the break for 20-PF7 (see Ticket 20, *Tests to add*) every test of the 17 files that drive `protectedFields.ts` passes | First adds test 20-PF7 (see Ticket 20, *Tests to add*) |

#### `src/gates/ratchetPolicy.ts` (2)

| Row | Line | # | First words | Class | Destination | Burn-down ticket |
|---|---|---|---|---|---|---|
| 20-RT1 | 1 (1–11) | 1 | "Ratchet diff validator for G4 (`superman.ratchet.json`, spec §5.3). Supports both the legacy scalar baseline…" | test (held) | Both shapes: `test/gate.ratchetPolicy.test.ts:104` "allows unchanged or strictly tightened metrics", `test/gate.ratchetPolicy.test.ts:198` "allows unchanged or atomically tightened comparable profiles"; tighten only: `test/gate.ratchetPolicy.test.ts:138` "refuses regressions, added/removed keys, metadata changes, and invalid metric values", `test/gate.ratchetPolicy.test.ts:274` "refuses version, top-level, profile add/delete, metric add/delete, scope/engine/semantics/disposition changes"; atomic refresh: `test/gate.ratchetPolicy.test.ts:351` "refuses broad/corpus tightening from narrowed PR provenance or incomplete atomic refresh"; creating or deleting the file: `test/gate.ratchetPolicy.test.ts:65` "refuses creating, deleting, invalid/non-object JSON, and schema switching". The citation is deleted | None |
| 20-RT2 | 461 | 1 | "Validates a proposed `superman.ratchet.json` change under G4 and spec §5.3." | restates | The function's name says it; the citations are deleted | None |

#### `src/gates/replay.ts` (4)

| Row | Line | # | First words | Class | Destination | Burn-down ticket |
|---|---|---|---|---|---|---|
| 20-RP1 | 1 (1–7) | 1 | "G9 red–green behavior replay and refactor commit-history replay. All subprocess execution goes through `src/exec.ts`…" | test (held) | `test/gate.replay.test.ts:166` "green behavior commit whose test fails with AssertionError on base and passes on candidate succeeds"; `test/gate.replay.test.ts:1457` "refactor replay verifies every commit uncached and fails closed on the first red intermediate commit"; "all subprocess execution goes through `src/exec.ts`" is SUP-002's rule (`.archgate/adrs/SUP-002-exec-boundary.rules.ts`); sanitized env and cleanup: `test/gate.replay.test.ts:2063` "mutation killers: runner prefixes, paths, git env, HOME/cleanup, plain-OID pass, sorting, and timeouts", `test/gate.replay.test.ts:3329` "nodeHost real-git fixture isolates owned snapshots, overlays only testInputs (including deletions), and cleans up" (the temporary directory is gone, line 3433) | None |
| 20-RP2 | 368 | 1 | "Invalid JSON returns undefined." | test (held) | `test/gate.replay.test.ts:1100` "report and completion hardening rejects tool errors, corrupt reports, hooks, unhandled errors, stderr, skipped tests, mismatches, and identity drift" ("{broken" completion at lines 1184–1192, "not-json" report at 1255–1274). Checked: with the catch throwing, this test fails | Leaves `} catch {}` (no selected mutant) |
| 20-RP3+4 | 444, 445 | 2 | "Each configured command compiles its own project; a list's commands together are the full…" | test (missing) | "Each configured command compiles its own project; a list's commands together are the full typecheck" is held by `test/gate.replay.test.ts:963` "a typecheck configured as a list compiles base and candidate with every command: one project's missing symbol is confirmed; a failing candidate project, a crash or stderr blocks" (every command for base and candidate); "one at a time" inside a list is `runInTurn` (`src/runTool.ts`, ticket 17 row 17-RTL4); "base first, so a list never runs two compilers at once" is held by no test: with the base and candidate compiles under `Promise.all`, or with the candidate first, all 19 tests of `test/gate.replay.test.ts` pass, and so do those of `test/gate.ciParity.test.ts` | First adds test 20-RP3+4 (see Ticket 20, *Tests to add*) |

#### `src/gates/scope.ts` (5)

| Row | Line | # | First words | Class | Destination | Burn-down ticket |
|---|---|---|---|---|---|---|
| 20-SC1 | 1 (1–6) | 1 | "The staged scope, computed once from the index. Selection reads the staged list and…" | test (held) | `test/gate.scope.test.ts:138` "unstaged and untracked files are not in the gate's scope"; `test/gate.scope.test.ts:117` "partial staging checks the staged path and leaves index, worktree and stash unchanged" (the stash list is unchanged); `test/scope.test.ts:41` "splits changed and deleted entries"; `test/scope.test.ts:145` "a deletion falls back to the complete test command" (a deletion broadens to the complete test command) | None |
| 20-SC2 | 25 (25–29) | 1 | "Paths protected even when a target config forgets them: the effective config, the lock,…" | test (missing) | Held by no test: under the break for 20-SC2 (see Ticket 20, *Tests to add*) every test of the 29 files that drive `computeScope` or the pre-commit stage passes | First adds test 20-SC2 (see Ticket 20, *Tests to add*) |
| 20-SC3 | 88 (88–95) | 1 | "The argv list the test gate runs. An explicit test file uses `gates.test`; a…" | test (held) | `test/scope.test.ts:134` "an empty test command is recorded as n/a (empty list)"; `test/scope.test.ts:139` "a source change with an empty test command skips tests even when testRelated is set"; `test/scope.test.ts:145` "a deletion falls back to the complete test command"; `test/scope.test.ts:151` "test files use the explicit test command and sources use testRelated"; `test/scope.test.ts:164` "when testRelated is absent, staged sources fall back to gates.test" | None |
| 20-SC4 | 108 | 1 | "The changed paths a lint runner checks; a deletion has no content to lint." | test (held) | `test/scope.test.ts:177` "lintPaths lists changed paths, duplicationPaths lists source files" (the deleted `src/b.ts` is not linted) | None |
| 20-SC5 | 113 | 1 | "The duplication runner reads source files only; a deletion has no bytes." | test (held) | `test/scope.test.ts:177` "lintPaths lists changed paths, duplicationPaths lists source files" (only the changed source `src/a.ts`) | None |

#### `src/gates/toolAssets.ts` (3)

| Row | Line | # | First words | Class | Destination | Burn-down ticket |
|---|---|---|---|---|---|---|
| 20-TA1 | 1 (1–7) | 1 | "GC05 `tool-assets.json` validator and leg-admission gate (spec §5.4, §5.10). Every entry carries a `candidate`…" | test (held) | `test/gate.toolAssets.test.ts:96` "rejects missing or invalid status, missing approval record, bad digest, and non-GitHub URL" (missing status and approval record refused); `test/gate.toolAssets.test.ts:66` "refuses a candidate entry on a required leg but permits it on a declared candidate leg"; `test/gate.toolAssets.test.ts:88` "refuses tool-level candidate status on a required leg even if platform entry says accepted". The citations "GC05" and "spec §5.4, §5.10" are deleted | None |
| 20-TA2 | 137 | 1 | "Validates every entry in `tool-assets.json` for GC05 status, approval, URL, and digests." | test (held) | `test/gate.toolAssets.test.ts:96` "rejects missing or invalid status, missing approval record, bad digest, and non-GitHub URL". The citation is deleted | None |
| 20-TA3 | 150 | 1 | "Enforces GC05 leg admission: required legs refuse `candidate` tool assets." | test (held) | `test/gate.toolAssets.test.ts:66` "refuses a candidate entry on a required leg but permits it on a declared candidate leg"; `test/gate.toolAssets.test.ts:88` "refuses tool-level candidate status on a required leg even if platform entry says accepted". The citation is deleted | None |

#### `src/gates/traceability.ts` (8)

| Row | Line | # | First words | Class | Destination | Burn-down ticket |
|---|---|---|---|---|---|---|
| 20-TR1 | 1 (1–5) | 1 | "G8 ticket traceability, brought-ticket resolution, and GC09 tracker validation (derived readiness, requirement ownership, and…" | restates | It lists the module's exports (`resolveTicketTraceability`, `checkDerivedReadiness`, `checkRequirementOwnership`, `checkMarkdownCitations`), whose rows below carry the behaviors; the citations are deleted | None |
| 20-TR2 | 177 (177–181) | 1 | "Direct Markdown ticket files under `<trackerRoot>/<slug>/issues/`. G8 and G9 share this exact counter so…" | test (held) | `test/gate.traceability.test.ts:77` "counts only direct numbered Markdown files under trackerRoot/slug/issues" (nested, non-Markdown and other-slug files are not counted); "G8 and G9 share" is the code: G9 receives G8's `TicketResolution` (`src/gates/gateRunner.ts:573`, `:673`) | None |
| 20-TR3 | 194 (194–197) | 1 | "Verifies that a unified diff touches at least one content line and that every…" | test (held) | `test/gate.traceability.test.ts:117` "accepts diffs where every changed content line is a bold or plain Status line"; `test/gate.traceability.test.ts:135` "rejects empty diffs, headers only, body edits, bad Status formatting, and rule lines" | None |
| 20-TR4 | 207 (207–210) | 1 | "Parses a ticket's `Kind:` declaration strictly: fails closed when missing, repeated, empty, or outside…" | test (held) | `test/gate.traceability.test.ts:171` "fails closed with specific reasons when Kind is missing, repeated, empty, or invalid" | None |
| 20-TR5 | 383 (383–385) | 1 | "Full G8 ticket traceability resolver for approved-base and brought tickets." | restates | The function's name says it; the two ticket sources are held by `test/gate.traceability.test.ts:257` "resolves normal approved-base ticket with exact spelling, rejects spelling mismatch, reads Kind from baseSha, and uses three-dot diff" and `test/gate.traceability.test.ts:575` "resolves valid brought tickets (same and different merge-base) and rejects brought-ticket violations" | None |
| 20-TR6 | 515 (515–519) | 1 | "GC09 derived-readiness check (spec §5.2/§5.3): verifies each ticket's declared `Status:` agrees with its `Blocked…" | test (held) | `test/gate.traceability.test.ts:988` "passes when declared statuses agree with computed readiness across all grammar forms and optional ticketMap"; `test/gate.traceability.test.ts:1024` "fails when declared Status disagrees with computed readiness"; `test/gate.traceability.test.ts:1111` "fails when ticketMap is missing a ticket, has an extra ticket, mismatches blockers, or has invalid grammar". The citations are deleted | None |
| 20-TR7 | 601 (601–605) | 1 | "GC09 requirement-ownership check (spec §5.3): verifies disposition and requirement tables reference valid ticket IDs…" | test (held) | `test/gate.traceability.test.ts:1216` "passes valid disposition and requirement tables while ignoring unrelated tables and fenced code blocks"; `test/gate.traceability.test.ts:1305` "flags unowned, TBD, none, empty/short cells, unknown ticket IDs, unknown range IDs, and inverted ranges". The citation is deleted | None |
| 20-TR8 | 752 (752–756) | 1 | "GC09 citation-integrity check (C4): validates relative Markdown links, GitHub-style heading anchors, and inline `path:line`…" | test (held) | `test/gate.traceability.test.ts:1386` "passes valid relative links, GitHub heading anchors, duplicate headings, directory links, external URLs, and valid path:line citations"; `test/gate.traceability.test.ts:1442` "flags broken links, escaped paths, missing dirs, invalid/fenced anchors, missing files, out-of-range lines, and C4 blank/table-separator lines". The citation "C4" is deleted | None |

## Destinations this PR writes

- **`.archgate/adrs/WRK-007-affected-bounded-walks.md`** (rows `16-CP15`, `16-MS1`, `16-TJ3+4`, `16-TJ5+6`; C38, C39): scoped to `src/affected/**`, covering Stryker 10.1.1's loop mutants across the three comment-marked files and noting the 13 comment-free bounded-walk files under the same folder scope. Survives v0 ticket 71's moves inside `src/affected/`.
- **`.archgate/adrs/WRK-008-deno-entry-host-type.md`** (row `17-MN1+2+3`; C38, C39): scoped to `src/main.ts`, recording `tsrs` 7.1.0-rc.4 with `"types": ["node"]` (`@types/node` 26.6.12) and the structural `Deno` host declaration beside supplemental `deno check` (Deno 2.9.9).
- **`.archgate/adrs/WRK-009-lefthook-dump-stage-fixed.md`** (row `17-TLH4`; C38, C39): scoped to `src/templates/lefthook.ts`, recording that Lefthook 2.3.2's `dump --format json` omits `stage_fixed: false`.
- **`.archgate/adrs/WRK-010-forge-gh-cli.md`** (rows `18-FG11`, `18-FG14`, and `18-FG10`'s example; C38, C39): scoped to `src/forge.ts`, recording `gh`'s stderr HTTP status reporting and flat single-artifact download layout (measured with gh 2.107.0 on 2026-12-16; explicitly stating superman does not pin `gh`).
- **`.archgate/adrs/WRK-011-jscpd-ignore-markers.md`** (row `19-JS3`; C38, C39): scoped to `src/gates/jscpd.ts`, recording jscpd 5.4.3's measured source-level ignore-marker behavior (including string literals, template literals and `#` lines, 31.8 % to 0 % of 22 lines) without repeating the prose comment's false claim that the guard matches jscpd.
- **`.archgate/adrs/WRK-012-stryker-worker-tmpdir.md`** (row `19-SM9`; C38, C39): scoped to `src/gates/stageMutation.ts`, recording Stryker 10.1.1's shared-TMPDIR worker inheritance and Decision 67's per-worker preload isolation.
- **`.scratch/comment-policy/decisions.md`**: records Round 11 (C38 to C44) verbatim from André's 2026-12-16 dialogs.
- **`.scratch/comment-policy/spec.md`**: repairs the *Workaround ADR* bullet to allow checked unpinned PATH tools citing C38 (`SUP-011-no-prose-comments.rules.ts` checks no version string and does not change), records C38 to C44 in *Status*, reconciles *Round 1 (C30)* and *Tickets* (noting that a follow-up `spec/comment-policy-*` PR flips tickets 16 to 20 to `ready-for-agent` once their blockers merge and that this PR harvested `src/release-tree.ts`), and adds `spec/superman-v0-harvest-findings` as a blocker of ticket 16.
- **`.scratch/comment-policy/issues/16-*.md` to `20-*.md`**: corrects each ticket's G6 criterion (identifying the exact modified `} catch {}` lines, `src/codegraphProbe.ts:23`, and added test lines) and disposition `jq` command (testing both `.file` and `.assumptions[]?.path`), adds `spec/superman-v0-harvest-findings` to ticket 16's `Blocked by:` (now already merged at `8c708b26`), notes PR #90's 11 already-reopened `src/git.ts` dispositions in ticket 18, and keeps all five at `Status: blocked` while ticket 15 (PR #134) remains open.
- **No `GLOSSARY.md` term and no why ADR:** every domain term the 654 prose comments name (**Provider**, **Change model**, **Ticket claim**, **Wiki maintenance PR**, **Vault**, **Vault policy**, **Protected policy input**, **Receipt**, **H/B/M**, **Broad audit**, **CI execution profile**, **Ratchet**, **Brought ticket**, **Red–green replay**, **Protected path**, **Hook wrapper**) is already in `GLOSSARY.md`, and every decision candidate either already has a spec/ADR home (ADR 0003, ADR 0004, ADR 0005, ADR 0008, ADR 0016, SUP-002, v0 spec §5.4/§5.7/§8) or fails the hard-to-reverse condition.

## Follow-ups

- **One spec-kind re-scope PR before v0 ticket 69 (C39):** re-scopes `WRK-004` (`src/gates/mutationScope.ts`), `WRK-010` (`src/forge.ts`), `WRK-011` (`src/gates/jscpd.ts`) and `WRK-012` (`src/gates/stageMutation.ts`) before v0 tickets 69 to 72 move or split those files. (`WRK-007` survives v0 ticket 71 under `src/affected/**`, and `WRK-008` and `WRK-009` stay at pinned paths.)
- **Separate v0 spec-kind PR `spec/superman-v0-harvest-findings` (C42, C43; merged as PR #140 at `8c708b26`):** wrote the three narrowed-typecheck rules into v0 spec §5.7 (satisfying ticket 16's `spec/superman-v0-harvest-findings` blocker ahead of this PR), and created two v0 tickets for (1) jscpd ignore markers honored outside slash comments and (2) `test/affected.tsProvider.test.ts:501` failing in the `.git`-less gate snapshot and exceeding its 1000 ms CPU budget locally (the third candidate under C43 — verifying whether the Deno twin's missing comment-baseline check is intended — was dropped once verified that `.superman/deno-bootstrap/pr-policy.ts` runs in no CI leg or gate stage, is C14-frozen and is retired with the Deno twin). This record names no v0 ticket number.
- **`test/` harvest round (C41):** moves the `tsrs` 0.20.1 and GitHub API / `gh` versioned facts and measured examples held in test-file prose comments (`test/changeAware.compilerProjects.test.ts`, `test/merge-ready.test.ts`, `test/audit.test.ts`) into workaround ADRs scoped to those test files so pin bumps still find them.
- **`spec/comment-policy-burn-src-dispositions` (C34):** refreshes all stale mutation dispositions once tickets 17, 18 and 20 merge (open question whether it waits for v0 ticket 71).
- **Open-PR check before ticket 19:** check open PRs and claims touching `src/gates/stageMutation.ts` before ticket 19 starts removing its 18 prose comments.
