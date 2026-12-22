# 72: Migrate the coverage collector and the 8 critical cases onto live `src/`, and make G6 judge named faults correctly

**Milestone:** M7e (architecture restructuring & bootstrap retirement)

**What to build:** Remove every live dependency of `src/` and `test/` on `.superman/deno-bootstrap/`, the Deno copy of the gates (*the twin* below), so that Step C (`spec/superman-v0-deno-bootstrap-retire-activate`) can delete that directory without a change under `src/` or `test/`, which a `spec/*` PR may not make (`79a91790:src/gates/pathPolicy.ts:406-411`). Paths of the twin that nothing depends on afterwards stay in `src/` for now (*Not in this ticket*). This ticket runs first in the order **72 -> Step C -> 70 -> 71** (André, 2026-12-21; [architecture-order-decisions.md](../architecture-order-decisions.md) AO1). It therefore names only paths that exist on `main` before ticket 70, plus the files it creates itself. It delivers:

1. the coverage collector as a product command, `gate coverage`;
2. an optional `deno` coverage inventory;
3. the 8 critical cases under `test/critical/`, with anchors in text that later tickets leave in place;
4. a live guard that refuses any change of the clone floors (AO3, AO4), in this ticket because AO3 puts it here;
5. three G6 corrections, without which the new anchors block later PRs or never count as killed;
6. live-repository tests that pass both before and after Step C;
7. three of the twin's checks as product tests, because they need `src/` and tests under `.superman/ci/` import nothing from it.

Citations are to `main` at `79a91790` and name that commit, because in this ticket's own PR G8 checks a citation without a commit against the changed tree (`79a91790:src/gates/gateRunner.ts:427`, `:628`). Later merges shift the lines. For the campaign the anchored text counts, not its line number.

**Blocked by:** spec/superman-v0-architecture-resume

**Status:** ready-for-agent

**Kind:** behavior

**Time of the G6 run (2026-12-22):** G6 measures the new collector whole and stops after 60 minutes. The file it replaces, `.superman/deno-bootstrap/coverage.ts`, has 1,032 mutants that G6 would run, about 12 to 45 minutes at the rates in [architecture-restructuring.md](../architecture-restructuring.md) §5.3. That is an estimate. The other lines this ticket changes and the extra runs for named faults come on top. If the run does not fit, the ticket stops and reports it, so that a spec PR can split the ticket.

**Tests of behavior the code already has (2026-12-22):** this ticket may add them if its text asks for them, as for the critical cases and the checks taken over from the twin, or if its new behavior needs a counterpart that shows what stays as it is ([architecture-order-decisions.md](../architecture-order-decisions.md) AO7). Each such test goes red once against a deliberately broken line of that code and green on the real code, the PR's description records both runs, and the broken line is never committed. For a critical case, the Stryker run of its declared fault, which the proof below asks for, counts as the red run.

**Protected-path follow-up:** `spec/superman-v0-deno-bootstrap-retire-activate` (Step C, [architecture-restructuring.md](../architecture-restructuring.md) §6.2). It declares the campaign below in `.superman/ci/critical-campaign.json` and `.superman/ci/bootstrap.json`, switches CI and `package.json` to `gate coverage`, deletes the twin, and records one full mutation baseline. It blocks tickets 70 and 71. It also amends ADRs 0003 and 0014: they allow the imports of c8 and Vitest only in the protected collector, and this ticket puts them into `src/gates/coverage/hosts.ts`, as program text for a Node child process. **After Step C a ticket PR can therefore edit the program that decides about coverage, as with every other gate under `src/gates/`.** From this ticket's merge until Step C the code contradicts both ADRs, and the PR body says so under "Rule conflict". Step C also writes two workaround ADRs for code of this ticket: Stryker 10.1.1 with `--testFiles` and static mutants, and the last line of `node --version`.

## The campaign this ticket prepares

The campaign files are protected, so this PR cannot declare the campaign. It writes the tests and proves the faults; Step C copies this declaration. `root` and `module` are joined (`79a91790:src/gates/mutation.ts:227`), and `case` paths are relative to the repository. A fault's `case` is the title of its critical test. If a title changes during the work, the PR body carries the final declaration.

```json
{
  "version": 1,
  "root": "src",
  "groups": [
    {
      "id": "policy-selection-and-result-completeness",
      "case": "test/critical/policy-selection-and-result-completeness.critical.test.ts",
      "spans": [
        {
          "module": "gates/gateRunner.ts",
          "anchor": "options.gate || options.mutationShard ? \"partial\" : \"full\"",
          "faults": [
            {
              "replaced": "options.gate || options.mutationShard",
              "mutatorName": "ConditionalExpression",
              "replacement": "false",
              "case": "a run of a single gate reports partial feedback"
            }
          ]
        },
        {
          "module": "gates/stageQuality.ts",
          "anchor": "!meta.scoped && !meta.sharded && verdict === \"pass\"",
          "faults": [
            {
              "replaced": "!meta.scoped && !meta.sharded && verdict === \"pass\"",
              "mutatorName": "ConditionalExpression",
              "replacement": "true",
              "case": "a stage that does not pass never satisfies the full bar"
            }
          ]
        }
      ]
    },
    {
      "id": "hbm-artifact-identity-and-receipt-safety",
      "case": "test/critical/hbm-artifact-identity-and-receipt-safety.critical.test.ts",
      "spans": [
        {
          "module": "gates/gateRunner.ts",
          "anchor": "parents.length !== 2 || parents[0] !== baseSha || parents[1] !== headSha",
          "faults": [
            {
              "replaced": "parents.length !== 2 || parents[0] !== baseSha || parents[1] !== headSha",
              "mutatorName": "ConditionalExpression",
              "replacement": "false",
              "case": "a tested merge whose parents are not the recorded base and head is refused"
            }
          ]
        }
      ]
    },
    {
      "id": "policy-preflight-and-tool-routing",
      "case": "test/critical/policy-preflight-and-tool-routing.critical.test.ts",
      "spans": [
        {
          "module": "gates/stageQuality.ts",
          "anchor": "if (!loadedPolicy.ok) {",
          "faults": [
            {
              "replaced": "!loadedPolicy.ok",
              "mutatorName": "ConditionalExpression",
              "replacement": "false",
              "case": "an invalid bootstrap policy refuses the stage before any gate runs"
            }
          ]
        },
        {
          "module": "gates/stageQuality.ts",
          "anchor": "if (!toolAssetsCheck.ok) {",
          "faults": [
            {
              "replaced": "!toolAssetsCheck.ok",
              "mutatorName": "ConditionalExpression",
              "replacement": "false",
              "case": "an unverified tool asset refuses the stage before any gate runs"
            }
          ]
        }
      ]
    },
    {
      "id": "coverage-inventory-and-floor-safety",
      "case": "test/critical/coverage-inventory-and-floor-safety.critical.test.ts",
      "spans": [
        {
          "module": "gates/coverage/collector.ts",
          "anchor": "counts.covered * 100 < policy.minimum[metric] * counts.total",
          "faults": [
            {
              "replaced": "counts.covered * 100 < policy.minimum[metric] * counts.total",
              "mutatorName": "ConditionalExpression",
              "replacement": "false",
              "case": "an inventory below its floor fails the collection"
            }
          ]
        },
        {
          "module": "gates/coverage/collector.ts",
          "anchor": "if (SOURCE_EXT.test(file)) throw new Error(",
          "faults": [
            {
              "replaced": "SOURCE_EXT.test(file)",
              "mutatorName": "ConditionalExpression",
              "replacement": "false",
              "case": "a source file outside every inventory is refused by name"
            }
          ]
        }
      ]
    },
    {
      "id": "duplication-and-mutation-evidence",
      "case": "test/critical/duplication-and-mutation-evidence.critical.test.ts",
      "spans": [
        {
          "module": "gates/stageQuality.ts",
          "anchor": "declared.minTokens !== approved.minTokens || declared.minLines !== approved.minLines",
          "faults": [
            {
              "replaced": "declared.minTokens !== approved.minTokens || declared.minLines !== approved.minLines",
              "mutatorName": "ConditionalExpression",
              "replacement": "false",
              "case": "a clone floor that differs from the base commit is refused"
            }
          ]
        }
      ]
    },
    {
      "id": "protected-path-and-traceability-policy",
      "case": "test/critical/protected-path-and-traceability-policy.critical.test.ts",
      "spans": [
        {
          "module": "gates/gateRunner.ts",
          "anchor": "if (policy.status === \"fail\") {",
          "faults": [
            {
              "replaced": "policy.status === \"fail\"",
              "mutatorName": "ConditionalExpression",
              "replacement": "false",
              "case": "a ticket PR that changes a protected path is refused"
            }
          ]
        }
      ]
    },
    {
      "id": "approval-and-credential-boundaries",
      "case": "test/critical/approval-and-credential-boundaries.critical.test.ts",
      "spans": [
        {
          "module": "exec.ts",
          "anchor": "!PRESERVED_CHILD_ENV_KEYS.has(key) &&\n      (STRIPPED_CHILD_ENV_PREFIX.test(key) || STRIPPED_CHILD_ENV_KEYS.has(key))",
          "faults": [
            {
              "replaced": "!PRESERVED_CHILD_ENV_KEYS.has(key) &&\n      (STRIPPED_CHILD_ENV_PREFIX.test(key) || STRIPPED_CHILD_ENV_KEYS.has(key))",
              "mutatorName": "ConditionalExpression",
              "replacement": "false",
              "case": "no caller credential reaches the tests a gate runs"
            }
          ]
        }
      ]
    },
    {
      "id": "path-and-process-safety",
      "case": "test/critical/path-and-process-safety.critical.test.ts",
      "spans": [
        {
          "module": "exec.ts",
          "anchor": "{\n      host.kill(-pid, \"SIGKILL\");\n    }",
          "faults": [
            {
              "replaced": "{\n      host.kill(-pid, \"SIGKILL\");\n    }",
              "mutatorName": "BlockStatement",
              "replacement": "{}",
              "case": "an owned child's process group is killed with it"
            }
          ]
        }
      ]
    }
  ]
}
```

Step C adds two fields to each group: `name`, the title of the group's first critical test, and `platform`, taken from the live campaign. In `.superman/ci/bootstrap.json` it sets `quality.mutation.critical` to these eight entries:

```json
[
  { "id": "policy-selection-and-result-completeness", "module": "src/gates/gateRunner.ts", "case": "test/critical/policy-selection-and-result-completeness.critical.test.ts", "runner": "vitest" },
  { "id": "hbm-artifact-identity-and-receipt-safety", "module": "src/gates/gateRunner.ts", "case": "test/critical/hbm-artifact-identity-and-receipt-safety.critical.test.ts", "runner": "vitest" },
  { "id": "policy-preflight-and-tool-routing", "module": "src/gates/stageQuality.ts", "case": "test/critical/policy-preflight-and-tool-routing.critical.test.ts", "runner": "vitest" },
  { "id": "coverage-inventory-and-floor-safety", "module": "src/gates/coverage/collector.ts", "case": "test/critical/coverage-inventory-and-floor-safety.critical.test.ts", "runner": "vitest" },
  { "id": "duplication-and-mutation-evidence", "module": "src/gates/stageQuality.ts", "case": "test/critical/duplication-and-mutation-evidence.critical.test.ts", "runner": "vitest" },
  { "id": "protected-path-and-traceability-policy", "module": "src/gates/gateRunner.ts", "case": "test/critical/protected-path-and-traceability-policy.critical.test.ts", "runner": "vitest" },
  { "id": "approval-and-credential-boundaries", "module": "src/exec.ts", "case": "test/critical/approval-and-credential-boundaries.critical.test.ts", "runner": "vitest" },
  { "id": "path-and-process-safety", "module": "src/exec.ts", "case": "test/critical/path-and-process-safety.critical.test.ts", "runner": "vitest" }
]
```

An entry holds one module, and a second entry with the same `id` is refused (`79a91790:src/gates/inventories.ts:234-254`). G6 uses `module` to choose what to mutate when a critical test changes (`79a91790:src/affected/mutationConsumer.ts:218-219`). The group `policy-selection-and-result-completeness` has anchors in two modules. Its entry names `src/gates/gateRunner.ts`, the module of its first span; two other groups name `src/gates/stageQuality.ts`.

On `main` the anchored text stands at `79a91790:src/gates/gateRunner.ts:246`, `:373` and `:618`, at `79a91790:src/gates/stageQuality.ts:1872`, `:1931` and `:1944`, and at `79a91790:src/exec.ts:122-123` and `:334-336`. This ticket creates the anchors in `collector.ts` and the one for the clone floors.

**Anchor rule.** Every anchor sits in text that every later ticket leaves unchanged, unique and in its file. Tickets 111, 112, 69, 70, 71, 104 and 113 carry this rule. The eight anchors that exist on `main` still occur exactly once each at `d1cca515`, where ticket 102 has merged. `src/exec.ts` is pinned, and `gateRunner.ts` and `stageQuality.ts` stay in place ([architecture-restructuring.md](../architecture-restructuring.md) §2, §4). Do not anchor in:

- `loadBootstrapPolicy` or another bootstrap reader (ticket 71 replaces all of them);
- `buildExecutionIdentity` (ticket 70 may move it to `src/gates/runtimeIdentity.ts`);
- `src/gates/{coverage,directGates,inventories,jscpd,mutation,qualityPolicy,stageMutation}.ts` (tickets 70 and 71 move or split them).

## Acceptance

- [ ] **Collector.** `src/gates/coverage/collector.ts` replaces `.superman/deno-bootstrap/coverage.ts` (1,271 lines), reached as `src/main.ts gate coverage --mode full|incremental|nightly`. `USAGE` (`79a91790:src/cli.ts:30-31`) stays byte-identical, as it does for `hook pre-commit`. The collector:
  - writes a `superman.coverage/1` receipt into a directory with the prefix `coverage-deno-`, which `79a91790:src/gates/stageQuality.ts:799` reads, and applies the 90% floor and 100% target to each declared inventory by itself;
  - exits 0 when every inventory reaches its floors; 1 on a shortfall, on a refused scope, such as a source file outside every inventory, and when a test that it runs fails; and 2 on a usage error, a malformed or refused policy, a wrong or missing tool, a Git failure, a child process that crashes or times out, and a report that the policy evaluator refuses. A test process that ends by itself with status 1 counts as a failed test. Every other child process that does not end with status 0 counts as a crash. The receipt comes only after a measurement, so on a shortfall but on no other failure. [spec §5.2](../spec.md) has the same codes and names the exception for the receipt;
  - refuses a declared inventory that matches no file, as a refused scope. The twin passes over an empty `node` inventory and reports an empty `product` as `n/a`;
  - treats `policy.deno` as optional. When it is absent, the collector skips the scope and collector checks (`79a91790:.superman/deno-bootstrap/coverage.ts:673-689`) and the Deno measurement. When it is present, the checks stay as strict as today, with one difference: `deno.collector` may name the twin's path, `.superman/deno-bootstrap/coverage.ts`, or the new collector's own, `src/gates/coverage/collector.ts`, and nothing else. The live policy names the twin until Step C (`79a91790:.superman/ci/coverage.json:30`), and `gate coverage` must be able to run on this repository before that, as proof;
  - drops the twin's flag `--only` and its policy keys `rules`, `ruleTests`, `nodeTests` and `candidate` (`79a91790:.superman/deno-bootstrap/coverage.ts:38`, `:727-735`). `.superman/ci/coverage.json` has none of the four keys, and only the twin's own tests use the flag. The collector refuses a policy that declares one of the four, so that no declared inventory stays unmeasured;
  - accepts exactly two reviewed `policy.exclude` sets: today's 13 entries (`79a91790:.superman/deno-bootstrap/coverage.ts:80-94`), and the 6 that remain after Step C (`**/*.d.ts`, `**/*.test.ts`, `test/**`, `.superman/ci/raw-fixture.ts`, `vitest.config.ts`, `vitest.config.stryker.ts`). It refuses every other set;
  - keeps the reviewed-hook digest check (`79a91790:.superman/deno-bootstrap/coverage.ts:99-100`);
  - uses the checks of the policy evaluator `src/gates/coverage.ts` instead of copying them, except the two anchored conditions, which the collector checks itself and before the evaluator; that file only gets the exports for it;
  - runs the tests that `.superman/ci/coverage.json` lists under `tests` (`.superman/ci/*.test.ts`) in every mode, and fails when one of them fails, as the twin does (`79a91790:.superman/deno-bootstrap/coverage.ts:1080-1096`). They run nowhere else in CI, and Step C depends on this. A test with one failing listed test proves it;
  - starts every subprocess and reads every host fact through `src/exec.ts`, with no `Deno` token in its source, so that `79a91790:test/exec.test.ts:234-248` stays green;
  - holds each of its two anchored conditions exactly once.
- [ ] **Collector tests.** The 14 tests of `.superman/deno-bootstrap/tests/coverage-collector.test.ts` and the one of `hook-asset-coverage.test.ts` are ported under `test/`, with the diagnostics helpers of `run-diagnostic.test.ts` that they use. The assertions on `--only` and on the four dropped keys are not ported. The PR body names every assertion that is not ported, with its test and the reason. The test of the live policy (`79a91790:.superman/deno-bootstrap/tests/coverage-collector.test.ts:1472`) requires an active `deno` inventory; its port must hold before and after Step C. The port keeps the two checks that no other test makes: the policy has no `candidate` inventory, and `.superman/ci/node-hosted-candidate-measurement-host.ts` stays deleted. A process test runs the real `gate coverage` command on a fixture and compares its receipt with committed expected values.
- [ ] **Comparison with the twin, once.** No test under `test/` starts or imports the twin, because Step C deletes it and may not change `test/`. The PR body carries the comparison as evidence instead:
  - Both collectors run on the same commit of the same fixture, in the same mode and on the same machine. The fixture's `deno.collector` names the twin, which accepts only its own path (`79a91790:.superman/deno-bootstrap/coverage.ts:688-689`) and computes it relative to the current directory (`:667`). The fixture therefore holds the twin at its usual path, with the three files it imports: `exec.ts`, `fixture-env.ts` and `replay.ts`.
  - These receipt fields are equal: `schema`, `mergeAuthority`, `requestedMode`, `execution`, `cachedFiles`, `fallbackReason`, `evaluatedSha`, `platform`, `minimum`, `target`, `testConcurrency`, `inputsHash`, `sources`, `inventories`, `candidateMeasurement`, `denoMeasurement`, `total`, `carriedObligations` and `verdict`, and in `tools` `node`, `c8`, `vitest`, `coverageV8` and `conversion`. `collector.file`, `collector.sha256` and `tools.deno` may differ.
  - One run of `gate coverage` on this repository, with the policy that `main` holds then, passes.
- [ ] **Optional `deno` inventory.** `validateCoverage()` (`79a91790:src/gates/inventories.ts:578-600`) calls `validateDenoCoverage` only when the policy has a `deno` key. An explicit `null` and a malformed object stay refused (`79a91790:test/gate.inventories.test.ts:1007-1011`). `79a91790:src/gates/coverage.ts:162` already works this way.
- [ ] **Default process sources.** `.superman/deno-bootstrap/` leaves `DEFAULT_BOOTSTRAP_PROCESS_PREFIXES` (`79a91790:src/affected/tsRules.ts:28-33`). The test that pins the four defaults (`79a91790:test/affected.tsProvider.unit.test.ts:2653`) then expects three and lists the twin's file among the paths that do not select the rule. An unclaimed path still forces the full selection (`79a91790:src/affected/model.ts:382`), so no change goes untested.
- [ ] **Live-repository tests.** These four pass on today's tree and on a tree after Step C, and keep their other assertions:
  - `79a91790:test/effectiveConfig.test.ts:1505` reads the path of the runtime declaration from `toolchain.runtimeManifests` in `.superman/release/manifest.json` at `HEAD`;
  - `79a91790:test/release.manifest.test.ts:40-56`, `:376`, `:384`, `:387`, `:437`, `:440`, `:729` and `:732` read the four runtime manifest paths from the same field;
  - `79a91790:test/gate.coverage.test.ts:568-581` always expects `node` and `product`, and expects `deno` exactly when the live policy declares it. A fixture keeps the `deno` inventory covered;
  - `79a91790:test/changeAware.gateScopes.test.ts:311-333` takes the expected Vitest configuration from each declared `case` path.
- [ ] **Three checks move from the twin to `test/`.** Tests under `.superman/ci/` import nothing from `src/`, so these three cannot go there, and ticket 71 must be able to edit their imports. All three are in `test/` before Step C deletes the twin, pass on today's tree and on a tree after Step C, and keep their assertions:
  - the committed plugin manifests and the Codex marketplace equal the rendered output (`79a91790:.superman/deno-bootstrap/tests/harness-catalogs.test.ts:212`);
  - `probeRuntime` arms with no failure and nothing unarmed on the committed runtime manifests (`79a91790:.superman/deno-bootstrap/tests/launch.test.ts:605`). It takes their paths from `deno.digests` in `.superman/ci/tool-assets.json`, because Step C moves them;
  - the committed `.superman/hooks/pre-commit` equals `hookTemplate()` (`79a91790:.superman/deno-bootstrap/tests/hook-asset-coverage.test.ts:133-138`). The rest of that test moves with the collector.
  They need no Deno child process where Vitest can import the modules directly.
- [ ] **Critical cases.** `test/critical/` holds one `*.critical.test.ts` per group above. Each calls `src/` in process, with `nodeHost()` or `responderHost()` from `test/support/execHost.ts`, because a Stryker mutant is active only inside the Vitest worker and a spawned `src/main.ts` kills nothing. `validateCiHbm` is not exported; reach it through `runStageGate`. Each named test stands at the top level of its file, so that the test name in Stryker's report equals its title. No case uses `skip` or `todo`, and each has a passing healthy control. A case that starts a process ends it before the first assertion.
- [ ] **Clone-floor guard (AO3, AO4).** G5 refuses any change of `quality.duplication.minTokens` or `minLines` in `.superman/ci/bootstrap.json` against the base commit, in either direction, with kind `policy-refusal`. This holds for every kind of PR, so after this ticket a spec PR cannot change a floor either, until André adds a rule for approved changes (AO4) and a ticket PR builds it into the guard. The guard runs at the start of `runStageG5` (`79a91790:src/gates/stageQuality.ts:1133`), before the return for an empty corpus. Both sides use one parser with the defaults 50 and 5 (`:453-454`).
  - A base commit without `.superman/ci/bootstrap.json` has approved nothing, and G5 continues. A base file that is listed but unreadable, malformed or not an object is refused.
  - A repository whose base and candidate declare the same other floors keeps working (`79a91790:test/gate.stageQuality.test.ts:3005-3029`).
  - Critical case 5 puts 50 and 5 in the base and other values in the candidate.
- [ ] **G6, changed lines without a mutant.** In the changed-line lane G6 no longer refuses an anchored file whose changed lines hold no mutant, as long as no changed line touches an anchored span. Today `validateOmittedReportFile` (`79a91790:src/gates/mutation.ts:784-794`) refuses every such file, so no later ticket could change an import in one. G6 resolves every anchor of an anchored file that the PR adds lines to, also when the report omits the file, and refuses a missing or ambiguous one. A file whose change only deletes lines stays outside the changed-line selection (ticket 54, `79a91790:src/gates/stageMutation.ts:2436`); the live-campaign test in `test/gate.inventories.test.ts` refuses a lost anchor there. G6 still refuses an anchored file with no mutant when the whole file was measured, and when a changed line lies in an anchored span. The two tests of the refusal stay unchanged: `79a91790:test/gate.mutation.test.ts:2923` measures the whole file, and in `79a91790:test/gate.ciParity.test.ts:8935` the changed line is the anchored line.
- [ ] **G6, each named fault judged by its own test.** Stryker's Vitest runner stops at the first failing test, so `killedBy` names one test, and a fault that another test kills first counts as unresolved (`79a91790:src/gates/mutation.ts:531-555`, `:956-962`; `79a91790:src/gates/stageMutation.ts:2374-2401`). A named fault that another test killed first, or that timed out, is measured again with only its own test's file (`testFiles`, the mechanism of ticket 106) and with Stryker's bail disabled, a new option of `buildStrykerArgs` in `src/gates/mutationScope.ts`, so that a sibling test in that file cannot hide the kill. That run decides, even when the primary run detected the fault. One case comes before it: when a timeout of the primary run, of this or any other mutant, stays unexplained after its replays, G6 fails with `incomplete-report` and judges no named fault. Only `Killed` with the declared test in `killedBy` passes. Every other outcome fails G6: a survivor, no coverage, a timeout, an error, a report without the mutant, or a kill by other tests alone. This holds in every lane, including the shards (`79a91790:src/gates/stageMutation.ts:3038`) and the lane that ticket 102 has added since for the shards of a whole-scope `g6-slow` run, for a refresh and for a ratchet tightening (`runSlowPrShardLane`; the tightening also uses `changedLineBlockingMutants`). A fault that survived every test, or that no test covers, is refused without a second run, because its own test has already run without a kill or never reached it. A named fault that Stryker marks as static and that its own test did not already kill is refused by name with `policy-refusal` (`static fault cannot be measured again`), because Stryker 10.1.1 switches a static mutant on only after the import when it runs with `--testFiles`, and would report a survivor even where the test kills it. The extra runs count against the lane's deadline, each has the cap of a timeout replay, and the primary report is restored afterwards.
- [ ] **G6, every declared fault exists.** A file counts as measured whole when its selector is the whole file: in a whole-scope run, in a shard, and for a new file in the changed-line lane. For such an anchored file G6 refuses with `policy-refusal` a declared fault that matches no generated mutant, and names group, file and fault. Today such a fault passes unnoticed, because `findMatchedFault` (`79a91790:src/gates/mutation.ts:517`) only looks from the mutant to the fault. When two declarations name the same fault on the same text, the second is refused too, because only the first is ever judged. G6 does not make this check for a file it measures only on changed lines, nor in a replay of a timeout or of a named fault, because neither generates every mutant.
- [ ] **Proof for the new declaration.** The PR body shows, for each fault in the declaration above, one Stryker run over the anchored lines with only the fault's own test file. The report contains the mutant with exactly the declared `mutatorName`, `replacement` and replaced text, killed by the declared test. It also shows that every anchor occurs exactly once in its file.
- [ ] Every new or changed file holds no new prose comment (ADR 0021). The G9 replay is red on the base and green on the candidate. G2, G3 and G6 pass, with every mutant on changed lines and in new files killed.

## Not in this ticket

- **Already done:** stage lists accept `G12` and `G13` (`79a91790:src/gates/qualityPolicy.ts:61`, `79a91790:src/gates/inventories.ts:26`), and the live-ratchet test B1 in `test/gate.ciParity.test.ts` accepts a baseline refresh (ticket 76).
- **Leaves this ticket:** `superman.bootstrap-quality/4`. A change of the hash recipe belongs to its own spec PR and ticket, and this ticket does not wait for one. It makes no change to `normalizedPolicyText`, `computeCanonicalQualityInputsHash` or `runWholeScopeRatchetVerification` (`79a91790:src/gates/stageMutation.ts:324`, `:335`, `:2599`).
- **Dropped:** the twin's second anchor of `approval-and-credential-boundaries`, `mergeAuthority: "none"`. G6 generates no `StringLiteral` mutant (`79a91790:stryker.config.json:7`), so it could not judge a fault there.
- **Not needed:** a change in `src/` for the four runtime manifests. Step C moves them to `.superman/runtime-{config,capabilities,env,declaration}.json`, which `79a91790:src/gates/effectiveConfig.ts:95` already recognizes, and `79a91790:src/release/manifest.ts:489-496` reads their paths from the release manifest.
- **Left in place:** the twin's paths in `79a91790:src/gates/mutation.ts:27-28` and `79a91790:src/gates/stageMutation.ts:346-347`, and the default path at `79a91790:src/gates/stageQuality.ts:1590`. They serve the live campaign until Step C. Afterwards the hash of `79a91790` records `superman-cli` for the two missing files (`79a91790:src/gates/stageMutation.ts:389-390`), so their deletion moves `qualityInputsHash`. Step C's one baseline refresh covers that. [Ticket 113](113-stop-reading-the-deno-twins-paths.md) removes the paths after Step C. `79a91790:src/gates/effectiveConfig.ts:95` also keeps accepting the old location of the runtime manifests. That file carries 44 dispositions, a test pins the form (`79a91790:test/effectiveConfig.test.ts:729-753`), and no ticket removes it.
- **Stays open, and no ticket exists for it yet:** the staged G5 check takes its token floor from `gates.jscpd.minTokens` in `superman.config.json` (`79a91790:src/gates/preCommit.ts:586-595`) and compares it with nothing.
- **Follow-up, no ticket exists for it yet:** the checks in the conversion program that need no development tool (source map, ranges, observed files, product report) move from the program text in `src/gates/coverage/hosts.ts` into a typed module. As text they get no mutant, no type check and no clone check. The calls into c8, Vitest and `ast-v8-to-istanbul` stay text.

Start with the clone-floor guard and the three G6 corrections, then the optional inventory and the live-repository tests, then the collector, and write the critical cases last.
