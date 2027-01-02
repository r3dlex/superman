# Wiki Update Log

Record newest-first `YYYY-MM-DD` headings with one PR-number-keyed entry per PR before review.

## 2027-01-02

- PR #333: ticket 178 - support `Cargo.lock` in G11 Trivy, fail closed on unbacked manifests, unsupported locks, mixed unauditable locks, and unrecognized files before declared absence-only G11 `n/a`, scope ancestor lock coverage strictly to same-ecosystem declared workspaces, run pinned Deno `deno audit --level=high --lock deno.lock` with full preflight (including resolved npm package mappings, version satisfaction, and stale extra specifier rejection) on both Deno-only and mixed Trivy-plus-Deno repositories, and bump the release version (`0.1.2` -> `0.2.0`, minor); no wiki content promoted
- PR #341: spec(superman-v0) - describe init's config/lock pair as atomic for readers, not one physical write (pending markers before either final file changes, init recovering a consistent pair, and every working-tree reader of the config/lock pair, including `loadConfig`, `loadLock`, `collectCoverage`, `runStageG6Wrapper`, `readExistingLock`, and the G14/G15 gate scans, refusing interrupted pairs before checking whether the final files exist, with tests covering absent final files with pending markers) in ticket 181, spec §5.3/§5.4 and the 181 ticket-map row, with a dated amendment stating the standing requirement; no wiki content promoted

## 2027-01-01

- PR #340: spec(superman-v0) - make the Deno/Node coverage test-process timeout configurable via `COVERAGE_TEST_TIMEOUT_MS` with the unchanged 20-minute default, report `ETIMEDOUT` distinctly with exit 2, declare the setting in `gates.env`, and wire CI so the ubuntu-24.04 linux-x64 leg passes 2400000 (40 minutes) through `env -i` via a set-only guard while the macOS and linux-arm64 legs stay on the default, with the runtime-env.json allowlist entry and tool-assets digest (mutation dispositions left untouched so they reopen for G6), an unchanged 60/75-minute bootstrap ceiling, and a ci-workflow.test.ts budget contract, for issue #339; protected current twin, with PR #279 author carry-forward on rebase
- PR #338: ticket 185 - skip GitHub App private key, gh auth status, and push-remote/credential checks as n/a in runDoctor under GITHUB_ACTIONS=true while failing closed if SUPERMAN_APP_KEY_PATH is present (spec §8.5/§9.3), and add same-repository fork-PR guards on generated gates and g6-slow-<slug> self-hosted jobs (D9); no wiki content promoted
- PR #336: spec(superman-v0) - record the 2027-01-01 shared-main-checkout `pnpm install` incident (during PR #307 / ticket 152 work) and propose ticket 186: dependency-mutating commands only in the agent's own per-task worktree, frozen lockfiles per package manager (pnpm, cargo, uv, pip), and a pre-command guard or agent rule refusing them in a shared main checkout; adds tracker ticket 186 plus the .scratch/superman-v0/spec.md section 14 ticket-map row for it (Blocked by: None, matching the ticket), Kind behavior / Status ready-for-agent, recommending a CLI pre-command guard supplemented by an agent rule, with canonical absolute git-dir vs git-common-dir detection; no wiki content promoted
- PR #335: spec(superman-v0) - resolve D9 (CI doctor requires no GitHub App private key per §8.5/§9.3; guard fork PRs off self-hosted runners in .github/workflows/ci.yml and generated templates) and bring ticket 185; no wiki content promoted
- PR #334: ticket 181 - arm G7 on skills-config presence (allowing top-level product skills/ folders without skills config), stage and recover init's config/lock pair via `.tmp`/`.bak` markers with reader-visible refusal (companion spec amendment PR #341) across `loadConfig`, `loadLock`, `collectCoverage`, `runStageG6Wrapper`, `readExistingLock`, `runG14Apm`, and `runG15Waza` even when the final file is absent, and check `requestedStop` before recovery in `init` while distinguishing recovery writes from a clean stop (patch 0.1.2); no wiki content promoted
- PR #332: 176 - G3 honors `gates.knip.enabled: false` in full stages as a declared `n/a` (patch 0.1.1); no wiki content promoted

## 2026-12-31

- PR #328: ticket 184 - add narrow `Kind: regression-test` support for approved-base test-only ticket PRs with strict paths.tests/paths.testSupport, Status-line and wiki/log.md boundary, G9 `n/a (regression-test ticket)` without replay, dynamic G6/G9 merge-ready declarations, and unchanged behavior/refactor/knowledge G9 rules; no wiki content promoted
- PR #331: spec(superman-v0) - allow the single G12-required PR #307 wiki log entry in ticket 152; tracker scope only; no wiki content promoted
- PR #327: ticket 180 - allow `gates.mutation.enabled=true` with non-empty N/A-only `gates.mutation.engines` in `validateMutationConfig` (`src/gates/mutationEngine.ts`), keeping empty-array and runtime fail-closed guards intact; decouple Stryker's internal initial test run from the normal-lane candidate 300-second mutation deadline under `DRY_RUN_COUNT_MS`; adds regression tests; no wiki content promoted
- PR #330: spec(superman-v0) - record normal-lane candidate Stryker internal initial-test-run decoupling under DRY_RUN_COUNT_MS, wallMs/dryRun receipt semantics, and WRK-033 event-timing workaround ADR; documentation-only spec follow-up; no wiki content promoted
- PR #329: spec(superman-v0) - align §5.3 mutation enablement semantics with schema/config.v1.json and the operator decision allowing enabled: true with non-empty N/A-only engines; prose-only spec follow-up; no wiki content promoted
- PR #326: ticket 175 - reduce load-sensitive test work in `test/wiki.process.test.ts` (move 18 real Deno invocations out of `beforeAll`), `test/affected.rust.test.ts` (87 static `affectedFor` call sites on `responderHost`), and `test/wiki.check.test.ts` / `test/support/wikiFixture.ts` (template cloning); zero `src/` edits, zero new/widened timeouts, and zero dropped assertions; no wiki content promoted
- PR #325: spec(superman-v0) - carry Deno-only gate decisions as tickets 176-179 and 181-182; documentation, decision record and tracker only; no wiki content promoted
- PR #324: spec(superman-v0) - add the narrow regression-test ticket kind (ticket 184) with a test-only path boundary including `wiki/log.md`, G9 `n/a (regression-test ticket)` with PR-description mutation evidence, and unchanged G9 behavior/refactor/knowledge rules; no wiki content promoted

## 2026-12-30

- PR #323: spec(identity) - add r3dlex/rib-bug-tracking to identity.agent.app.repos (transitional operator decision 2026-12-30); fail-closed check and ADR 0028 unchanged; no wiki content promoted

## 2026-12-29

- PR #319: ticket 172 - use Stryker in-place original repository sources in release compile tests - materializes original `src/**` and `schema/**` regular files under Stryker with `liveRepoFileReader` so the three real-repository checks scan pre-instrumentation bytes; assertions, timeouts and gates unchanged; no wiki content promoted
- PR #321: spec(superman-v0) - add tickets 174 (fix G9 refactor replay on merge commits from main) and 175 (remove load-sensitive self-hosted runner timeouts); tracker and spec table only; no wiki content promoted
- PR #307: ticket 152 - review nested Vitest workspace policy evidence behind exact policyInputs profile; dormant by default, no wiki content promoted
- PR #318: cap PR g6-slow-shard at max-parallel 2 so one refresh cannot occupy every observed live r3dlex-org Linux x64 runner; mutation budgets unchanged; GCP overflow remains inactive; no wiki content promoted
- PR #320: spec(superman-v0) - raise the g6-slow-shard deployed job cap to 195 minutes - ci.yml g6-slow-shard timeout-minutes 135 -> 195 and ci-workflow pin; paired with ticket 173 raising SLOW_SHARD_STRYKER_MS 120 -> 180 minutes and SLOW_SHARD_JOB_CAP_MS 135 -> 195 minutes, preserving max-parallel 2 and the 15-minute flush margin; docs sync follows in a spec-kind PR; no wiki content promoted
- PR #316: cap PR g6-slow-shard at max-parallel 2 so one refresh cannot occupy every observed live r3dlex-org Linux x64 runner; mutation budgets unchanged; GCP overflow remains inactive; no wiki content promoted
- PR #317: spec(superman-v0) - authorize G11 delegations from mutation-delegations.json - permits G11 per-leg delegation declarations in `.superman/ci/mutation-delegations.json` under a top-level `delegations` key (array or map) alongside `bootstrap.json`, merges both sources with cycle checks over the merged list, and brings ticket 166; no wiki content promoted
- PR #311: spec(superman-v0) - reclassify ticket 155 from behavior to refactor to resolve G9 testSupport conflict; no wiki content promoted
- PR #312: ticket 142 - status flip to resolved after implementing PR #275 merged; no wiki content promoted
- PR #313: ticket 143 - status flip to resolved after implementing PR #281 merged; no wiki content promoted
- PR #309: ticket 154 - report nearest-rank P99 and high-load tail latency in mutation ROI summaries and stage-mutation receipts; no wiki content promoted
- PR #314: ticket 153 - implement fail-closed declared-unmeasured mutation and duplication adoption path per spec §5.3; no wiki content promoted
- PR #308: ticket 156 - bound product Git commands with a 300-second default timeout and per-call timeoutMs override; no wiki content promoted
- PR #310: ticket 155 - align integration-test and helper timeouts with tool budgets and add deterministic delayed-child proofs; no wiki content promoted
- PR #315: ticket 171 - keep the doctor environment fixture out of Stryker static coverage - moves runDoctor in test/doctor.toolEnvironment.test.ts from beforeAll into beforeEach so sanitizeChildToolEnv no longer records static coverage that blocked the Step C named-fault replay; test assertions unchanged; no wiki content promoted

## 2026-12-28

- PR #295: track the opencode-agy-rust-agent rename in identity.agent.app.repos (ticket 163) - identity config data correction and brought ticket 163 only; no wiki content promoted
- PR #293: record persist-mode findings for a later Gate 1 amendment - adds the minimum `.scratch/persist/spec.md` and ticket 01; no wiki content promoted
- PR #291: wire the nightly G12 execution step (ticket 160) - adds the Nightly G12 scoped step mirroring G13 between the G11 and G13 steps, adds G12 to NIGHTLY_BOOTSTRAP_GATES and the :1473 allowlist regex, and removes the 2026-12-27 deferral amendment from spec.md
- PR #296: portable deployments - replace the installation-coverage contract and specify repo-neutral `superman init` - supersedes the #288 installation-coverage declaration with target-membership coverage, adds ADR 0028and glossary terms, amends ADR 0005, documents any-repository init and adds behavior tickets 164 and 165
- PR #299: ticket 167 - raise Stryker dry-run count budget and PR slow-shard internal deadline - DRY_RUN_COUNT_MS 660_000 -> 960_000, SLOW_SHARD_STRYKER_MS 2_700_000 -> 3_300_000, SLOW_SHARD_JOB_CAP_MS 3_600_000 unchanged; protected follow-up spec/superman-v0-mutation-budget-retune
- PR #300: ticket 167/169/170 protected follow-up - raise Stryker dryRunTimeoutMinutes 10 -> 20, mutation-budget DRY_RUN_COUNT_MS pin 660_000 -> 1_260_000 (minimum 20), align legacy twin/parity pins to 1_260_000, refresh ratchet hash/cite Round 10, align spec/WORKFLOW/ADR to 21-minute dry-run and 120-minute PR slow-shard internal deadline inside the 135-minute job cap
- PR #301: raise the g6-slow-shard job cap to 90 minutes - ci.yml g6-slow-shard timeout-minutes 60 -> 90 and ci-workflow contract pin; first half of the retune before the accompanying ticket PR raises internal deadline/job-cap constants
- PR #302: ticket 169 - raise Stryker dry-run count budget and PR slow-shard budgets again - DRY_RUN_COUNT_MS 960_000 -> 1_260_000, SLOW_SHARD_STRYKER_MS 3_300_000 -> 4_500_000, SLOW_SHARD_JOB_CAP_MS 3_600_000 -> 5_400_000, slow-merge cap validation parameterized; protected follow-up spec/superman-v0-mutation-budget-retune
- PR #303: raise the g6-slow-shard job cap to 135 minutes - ci.yml g6-slow-shard timeout-minutes 90 -> 135 and ci-workflow contract pin; paired with ticket PR raising internal/job-cap constants to 120/135 and PR #300 docs sync
- PR #304: ticket 170 - raise PR slow-shard internal deadline and modeled job cap to 120/135 minutes - SLOW_SHARD_STRYKER_MS 4_500_000 -> 7_200_000, SLOW_SHARD_JOB_CAP_MS 5_400_000 -> 8_100_000 matching PR #303 ci.yml 135 with 15-minute flush margin; protected follow-up spec/superman-v0-mutation-budget-retune

## 2026-12-27

- PR #290: defer the nightly G12 claim and bring ticket 160 - appends a dated deferral amendment to spec.md superseding the nightly G12 execution clauses and brings the wiring follow-up ticket
- PR #289: clarify runtime repair tickets before implementation


## 2026-12-26

- PR #276: activate the G12 wiki gate (protected activation) - arms gates.wiki.enabled, retires the nine unarmed G12 declarations, and lands the governed vault/wiki scaffold
- PR #287: ticket 159 - let the version process test spawn the pinned Deno under Stryker inPlace (conditional scoped `--allow-env=__STRYKER_ACTIVE_MUTANT__` so the Step C whole-src G6 dry run passes)
- PR #288: declare the App installation's full repository coverage in identity.agent.app.repos (operator decision 2026-12-27) - identity config declaration and spec decision record only; no wiki content promoted
- PR #262: pin gate tool versions for runner fleet parity (tool-pins-2026-12 rounds 1-3) - CI Node 26.15.1 in every setup-node step, Archgate 0.63.1 and reviewed library pins, pnpm 12.31.0 deferred to round 4, re-measured jscpdPct floor and v4 qualityInputsHash; no wiki content promoted - 2027-01-02 amendment: integrated main 190605f2 (merge head 498e1204); G5 re-measured jscpdPct 0.02522017210245443 (217 sources, 5 clones) and qualityInputsHash d25641af953b4e1972949c3d3fb6e82f2067c79e90d1f3d2dca540bd6c2cd822 on the merged tree; the 2026-12-26 preparation heading is retained (date-provenance explanation in the PR record, review finding F11)
