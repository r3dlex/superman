# Deno-only repository gate decisions — to-spec input

**Date:** 2026-12-26. **Source:** the r3dlex/ai-tool-workspace adoption (umbrella spec decision 9, ADR 0006, ticket 06) and its executed full-stage receipt at umbrella head 80c691d (simulated merge a305f2a). Walked with André on 2026-12-26; his round-1 answers are recorded inline. Fact base re-verified at superman 079f322.
**Status:** decisions, not implementation. Against the recorded 41be322 decisions snapshot, D1 is carried by ticket 176, D2 by ticket 177, D4 by ticket 178 and the G9 Deno replay need by ticket 179; D3 is carried by follow-up ticket 181, D6 by ticket 182, and D9 by ticket 185 (with Superman's own `.github/workflows/ci.yml` fork guard adopted in `spec/superman-v0-d9-ci-doctor-no-app-key`). D5, D7 and D8 remain recorded decisions without tickets here; the original draft numbers 143-150 are not free on current main and are not used here.

## Evidence

Executed full-stage receipt at umbrella head 80c691d: G1, G2, G4, G10 and G13 pass; G6, G8 and G9 are declared n/a; G12 is unarmed; G3, G5, G7 and G11 fail structurally on a Deno-only repository:

- G3 runs "pnpm exec knip" unconditionally in the full stages (src/gates/stageQuality.ts:1352-1354 runStageG3 calls runG3Knip; src/gates/directGates.ts:1109-1111 validateKnipConfig fails closed without knip.json). "gates.knip.enabled" is read only by the pre-commit stage (src/gates/preCommit.ts:581, :643).
- G5 reads its corpus from .superman/ci/bootstrap.json "quality.duplication.corpus", a single glob string defaulting to hardcoded "src/**/*.ts" (src/gates/stageQuality.ts:391-440 loadBootstrapPolicy, :432-433; same default src/gates/stageMutation.ts:917). superman.config.json cannot declare it (src/config.ts:166 has only jscpd.enabled/minTokens) and .jscpd.json does not own it: validateJscpdConfig checks floors, threshold and ignore/ignorePattern only (src/gates/jscpd.ts:93-110), while the scan receives explicit corpus paths (:547-564). An empty corpus returns n/a only through enforceDeclaredOutcome, so it must be declared or the gate fails (stageQuality.ts:1157-1160).
- G7 arms on superman.lock.json existing (src/gates/directGates.ts runG7Skills) and then runs "skills verify --ci", which fails when superman.config.json carries no skills key (src/skills.ts runSkillsVerify, requireSkillsConfig). The umbrella lock is a stub with empty files.
- G11 refuses without pnpm-lock.yaml before consulting any delegation (src/gates/directGates.ts:672-675 runG11Trivy).

The reviewed n/a mechanism today: .superman/ci/bootstrap.json top-level "declarations" (gate → stage → entry; also .superman/ci/mutation-delegations.json), type GateStatusDeclaration { gate, stage, leg, status: n/a|unarmed, reason, engine?, delegatedTo? } (src/gates/qualityPolicy.ts:9-17); a non-empty reason is required and an undeclared n/a fails (evaluateGateStatus, qualityPolicy.ts:93-153). superman.config.json has no declarations field. G13 (prose comments) and G14 (APM) are armed by config switches and sit outside REQUIRED_FULL_GATES/FULL_STAGE_GATES, which hold G1-G11 only (qualityPolicy.ts:60; inventories.ts:30).

init today writes (src/commands/init.ts generatedFiles():300-361): superman.config.json, superman.lock.json, the why-ADR, .archgate/adrs/GEN-001 and GEN-002 pairs, .superman/comment-baselines.json, lefthook.yml, .superman/runtime.json, .superman/deno.json, .superman/hooks/pre-commit, vault files, wiki/index.md, wiki/log.md, AGENTS.md, CODEOWNERS, .npmrc, .github/workflows/superman.yml and conditionally .superman/ci/mutation-delegations.json. It writes neither .superman/ci/tool-assets.json nor schema/config.v1.json (the schema ships in the npm launcher package, src/templates/npmLauncher.ts:21).

Tool pins: versions in src/templates/lock.ts:6-17 (deno 2.9.9, archgate 0.63.0, tsrs 7.1.0-rc.4, biome 2.6.11, trivy 0.77.0, lefthook 2.3.3, node 26, pnpm 12.29.0); knip/jscpd pins live per-repo in bootstrap.json "tools". The Trivy linux-arm64 asset exists nowhere: .superman/ci/tool-assets.json:21-33 lists only linux-x64 and darwin-arm64 for trivy (archgate and deno have linux-arm64 entries); spec.md:591 carries only a prose note.

Already fixed upstream at 079f322 and therefore out of scope: the CI template runs "exec superman doctor" (PR #251); init writes mutation-delegations.json.

## Decisions (proposed for Gate 1)

### D1 — G3 honors gates.knip.enabled in every stage that runs G3

"gates.knip.enabled": false in superman.config.json produces a declared n/a in every full stage that runs G3 (pre-pr, ci, and nightly where the stage list includes it) without requiring knip.json, pnpm or knip, declared per gate, stage and leg with a reason in bootstrap.json, reviewed at Gate 1 like every n/a. A repository with knip enabled stays fail-closed: a missing tool, a missing config or a nonzero run still fails. The existing pre-commit disabled-in-config n/a (preCommit.ts:581, :643) stays unchanged; this extends it to the full stages and contradicts nothing.

### D2 — G5 corpus is protected config

A protected "gates.jscpd.corpus" glob list in superman.config.json declares the duplication corpus (today: a single glob string in bootstrap.json "quality.duplication.corpus"); a Deno-only repository declares "scripts/**/*.ts" and "tests/**/*.ts". An empty corpus stays a declared n/a, never a silent pass, and the clone-floor check applies to the declared corpus. André answered round 1: protected config, yes; empty-corpus n/a still requires review.

### D3 — G7 arms on skills-config presence; no new switch

No "disable skills" switch. G7 arms when the skills config is present, not on lock-file existence alone; init writes the skills config and the lock atomically, so a stub lock without a config cannot exist. A repository that adopts no skills declares G7 n/a through the existing reviewed declaration path (bootstrap.json declarations), never a silent pass. The umbrella completes its real Pocock + overlay catalog through its own ticket 02 (pin mattpocock/skills at 688f28b1fffc493a91d0d92f4a41ec1a8a853194; pocock list = the twelve skills its WORKFLOW.md names; overlay = ship), which makes G7 verify an actual catalog.

### D4 — G11 fallback dependency audit for repositories with no supported lockfile

Trivy secret and misconfiguration scans remain mandatory. For a repository with no lockfile Trivy supports (Deno-only today), the vulnerable-dependency dimension runs the pinned Deno 2.9.9 built-in fallback audit `deno audit --level=high --lock deno.lock`. The [official deno audit docs](https://docs.deno.com/runtime/reference/cli/audit/) state that it reads the project's lock file, that `--lock` defaults to `./deno.lock`, and that `--level=high` shows high and critical advisories; the [Deno 2.9.9 audit implementation](https://github.com/denoland/deno/blob/v2.9.9/cli/tools/pm/audit.rs) resolves only the npm resolution snapshot and posts it to the npm registry bulk advisory endpoint. Because `deno audit` checks neither lockfile presence nor frozen state, superman's preflight requires a regular non-empty lockfile, manifest freshness and a non-vacuous npm dependency set, and `--frozen-lockfile` is not accepted as that evidence; lockfile dependencies outside the covered npm set (JSR, deno.land, remote URL/import-map or other unsupported entries) and zero audited packages fail G11 closed until a reviewed additional auditor exists. High and critical findings block; missing or wrong-version Deno, missing or out-of-date lock or manifest evidence, registry or network errors, nonzero exit or missing evidence fail closed; ignore flags are not passed. A reviewed vulnerable-dependency `n/a` is allowed only when no dependency manifest or lock of any kind exists, declared per gate, stage and leg with a reason. This resolves the earlier contradiction of ADR 0009 (Biome and Trivy are blocking gates) by keeping vulnerable dependencies audited and blocking; any additional ecosystem fallback scanner or broader SBOM support is its own spec. André answered round 1: split scope, yes; on 31 December 2026 André amended D4 to require this fallback audit instead of a vulnerable-dependency `n/a` while dependency evidence exists.

### D5 — init generates a candidate tool-assets.json

init writes .superman/ci/tool-assets.json from its reviewed pin catalog (src/templates/lock.ts) with every entry at status candidate; accepted status and digest approval require human review in a spec PR, never auto-acceptance. Matches the existing candidate/accepted semantics (src/gates/toolAssets.ts; gap-decision A5). André answered round 1: candidate generation, yes; acceptance stays human.

### D6 — init output carries no prose comments

The generated hook body and CODEOWNERS carry no prose comments (ADR 0021; today src/templates/runtime.ts HOOK_BODY and src/templates/agents.ts codeownersTemplate carry them); meaning moves to names, tests and docs. The protected committed `.superman/hooks/pre-commit` asset is regenerated by the named follow-up `spec/superman-v0-init-comment-free-hook`; ticket 182's PR touches no protected path. André answered round 1: yes.

### D7 — official Trivy linux-arm64 asset

Add the official trivy_0.77.0_Linux-ARM64.tar.gz asset (sha256 fd74c0251b136a68532f1cdbe38c3a52c2da1b4f11b0b81f643babfbc36ca595, size 47708446) to the reviewed pins so the linux-arm64 leg runs G11 natively instead of delegating. Release age satisfies ADR 0022 (0.77.0 is far older than 24 hours).

### D8 — init gains --repo-kind deno

Extend "superman init --repo-kind ts|polyglot" (src/commands/init.ts:58) with a deno kind that renders the reviewed Deno gate shape — deno typecheck/lint/test commands, knip disabled, the jscpd corpus declared, mutation engines declared n/a with a reason — and user-owned gates like polyglot (:208-215 mergeAdoptedJson; src/templates/config.ts:75-89). The umbrella hand-adapted config becomes the template, so adopting Deno repositories stop hand-editing protected config.

### D9 — CI doctor requires no GitHub App private key and fork PRs never run on self-hosted runners

Resolved by operator decision (2027-01-01): spec §8.5 and §9.3 win over the umbrella ADR 0004 conflict. CI PR jobs need no secrets; the GitHub App private key (`SUPERMAN_APP_KEY_PATH`) lives exclusively in agents' environments. In GitHub Actions CI (`GITHUB_ACTIONS=true`), `superman doctor` does not require `SUPERMAN_APP_KEY_PATH`, `gh auth status`, or push credentials — recording those agent-only checks as `n/a` for CI while still enforcing all CI-applicable doctor checks (config, `TSRS_FAST`, `ARCHGATE_TELEMETRY`, lock, pins, mutation engines, Trivy, runtime, affected/cache safety) — and fails closed if `SUPERMAN_APP_KEY_PATH` is present in CI. In addition, fork PRs must never run on self-hosted runners: every `pull_request`-eligible self-hosted job in both Superman's own `.github/workflows/ci.yml` (updated in `spec/superman-v0-d9-ci-doctor-no-app-key`) and generated `.github/workflows/superman.yml` (`src/templates/ci.ts`, ticket 185) guards execution with `github.event.pull_request.head.repo.full_name == github.repository`.

## Rebased ticket breakdown (recorded 41be322 decisions snapshot)

The original draft reserved numbers 143-150, which are occupied or stale on current main. This spec PR carries the independent Deno-only gate work under fresh numbers; follow-up ticket 181 carries D3 and ticket 182 carries D6, while D5, D7, D8 and D9 remain recorded decisions without tickets here:

- 176 — G3 honors gates.knip.enabled in every stage that runs G3, as a declared n/a (D1, Kind: behavior).
- 177 — G5 corpus from protected gates.jscpd.corpus config (D2, Kind: behavior).
- 178 — G11 fallback dependency audit for repositories without a Trivy-supported lockfile (amended D4, Kind: behavior).
- 179 — G9 approved-base behavior replay for a Deno test runner (Deno replay need from the r3dlex/ai-tool-workspace adoption ticket 07, Kind: behavior).
- 181 — G7 arms on skills-config presence; init writes config and lock atomically (D3, Kind: behavior).
- 182 — init output without prose comments (D6, Kind: behavior; protected hook asset follow-up `spec/superman-v0-init-comment-free-hook`).
- 185 — CI doctor requires no GitHub App private key and CI templates guard fork PRs off self-hosted runners (D9, Kind: behavior).

### G9 — approved-base behavior replay for a Deno test runner (recorded need)

The umbrella adoption's behavior ticket PR (r3dlex/ai-tool-workspace ticket 07, PR #146) reaches G9 with `gates.test` configured as `["deno", "test", "--allow-read", "--allow-write", "--allow-run=deno", "tests"]`. Today `src/gates/replay.ts` accepts only a Vitest command (`isVitestCommand`) and records `kind: "unimplemented"` with `G9: approved-base replay is not implemented for runner deno test ...`, which fails closed but leaves every behavior ticket PR on a Deno-only repository blocked. Supporting a Deno test runner must preserve G9's red-on-base/green-on-candidate classification: the added/changed tests fail as assertion behavior or a missing symbol/module on the approved base, pass on the candidate, and any syntax, fixture, tool, config or incomplete-report failure still fails closed. It must also keep refactor replay committing every commit green and must not weaken reporter/completion evidence; ticket 179 owns the implementation and its fixtures.

## Proposed test seams (André confirms)

Per spec §16: for each Deno-only gate ticket (176–179 and 181), the red test runs the public CLI ("superman gate <stage>") in a tiny temporary Deno-only git repository with fake pnpm, knip, trivy and Deno audit stand-ins first on PATH, asserting exit code and receipt JSON. G11 refusal-order and G7 arming get an exported-function unit test red first (runG11Trivy, runG7Skills). Ticket 182's red test asserts the generated hook body and CODEOWNERS templates directly without a Deno-only CLI fixture. Real-tool process tests use the pinned tools where a ticket requires them. No network in tests.

## Spec amendments this input implies (to-spec input)

- §5.3 config: gates.knip.enabled full-stage semantics; gates.jscpd.corpus; skills presence arming G7.
- §5.4 gate table rows G3, G5, G7, G11.
- §5.2 init command cell: --repo-kind deno; candidate tool-assets.json generation.
- §5.1 components table Trivy row and §8 CI templates: the Trivy linux-arm64 asset.
- §16 test seams: the Deno-only repository fixture seam.
- Amendment history entry; glossary term for the deno repo kind (domain-modeling follow-up, not in this draft).

## Open questions

- Hosted-runner overflow design (André: fail closed now, overflow designed in Superman later).
- D9 identity-design conflict resolution (separate discussion).
