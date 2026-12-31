# superman

superman separates approval, automated checks and their evidence for agent-authored changes. These terms distinguish planning authority, implementation work and performance optimizations.

## Language

### People and identities

**Approver**:
A designated account authorized to review, approve the exact proposed head and merge agent-authored PRs. Human by default; the review identity (below) is one, by operator decision.
_Avoid_: owner, human-in-the-loop account

**Review identity**:
An approver account, distinct from the agent identity, whose credentials agents hold.
_Avoid_: bot account (ambiguous with the agent identity), reviewer bot

**Agent identity**:
The non-approver identity under which agents author commits and open PRs. It may be an App bot or a fork-based machine-user.
_Avoid_: bot account (ambiguous between the two modes), r3dlex-bot (the old plan)

### Deployments

**Deployment repository**:
The single repository a superman deployment governs, named by `forge.repo` in its `superman.config.json`. A deployment works in any GitHub repository; no repository allowlist or fixed upstream repository names its targets.
_Avoid_: target repo, managed repo, allowed repo

**Installation coverage**:
The repositories a GitHub App installation can access, selected by the account owner on GitHub. Superman requires coverage of the deployment repository and does not enumerate the installation's repositories in configuration or spec.
_Avoid_: repo allowlist, declared repositories, repos list

### Work units

**Spec**:
The design document for one piece of work, reviewed and merged at Gate 1 before its implementation tickets proceed.
_Avoid_: PRD, plan, design doc

**Ticket**:
One thin vertical slice of a spec, built and merged as exactly one implementation PR.
_Avoid_: issue, task, story

**Brought ticket**:
A ticket that the ticket PR implementing it adds, when the base holds no ticket of its number: a bugfix or a small change request. Its PR declares its Kind, behavior or refactor.
_Avoid_: ticket its PR brings, self-filed ticket

**Ticket claim**:
An exclusive reservation of a ticket for one active worker, distinct from the ticket's completion status.
_Avoid_: claimed status (alone does not coordinate workers)

**Kind**:
The ticket's declared change type, `behavior`, `refactor`, content-only `knowledge` or test-only `regression-test`, fixed at Gate 1, except that a brought ticket's PR declares its Kind, behavior or refactor only; any later change is spec-kind. Knowledge work cannot change code or policy and has no code-behavior replay. Regression-test work locks in behavior the approved base already has and has G9 `n/a (regression-test ticket)` with mutation evidence in its PR description.
_Avoid_: type, category

**Regression-test ticket**:
A ticket whose tested behavior already exists on the approved base and whose PR changes only test or test-support files, its own Status line and `wiki/log.md` for its required current-PR entry. Its Kind is `regression-test`; its G9 is `n/a (regression-test ticket)`, and its PR's Evidence section records a deliberately broken line or uncommitted mutant that makes the new or tightened test fail and the restored run that passes, with the broken change never committed.
_Avoid_: bugfix ticket, test-only behavior ticket

**Spec-kind PR**:
A PR for planning, policy, adoption or distribution artifacts, reviewed at Gate 1 and distinct from product implementation.
_Avoid_: docs PR, config PR

**Ticket PR**:
A PR implementing one ticket, leaving protected policy inputs unchanged except for permitted ratchet tightening.
_Avoid_: feature PR, implementation PR

**Protected-path follow-up**:
A spec-kind PR that activates protected settings or adoption artifacts after their ticket implementation has merged.
_Avoid_: companion hack, side PR

**Burn-down ticket**:
A refactor ticket that removes the prose comments of one area, once that area's harvest PR has given each one's meaning a home, and leaves behavior unchanged.
_Avoid_: cleanup ticket, comment-removal ticket

**Harvest PR**:
The spec-kind PR that, before an area's burn-down tickets start, adds the glossary terms, why ADRs and workaround ADRs that the area's prose comments call for, and the area's harvest record.
_Avoid_: preparation PR, prep PR

**Harvest record**:
The list a harvest PR writes of every prose comment in its area, each named by file and line at one measured commit, with where its meaning goes or that it only restated the code.
_Avoid_: comment inventory, harvest list

### Gates and evidence

**Gate 1**:
An approver's review and merge of a spec-kind PR.
_Avoid_: spec approval meeting, sign-off

**Gate 2**:
An approver's review, approval on the exact head, and merge of a ticket PR after its applicable admission evidence passes.
_Avoid_: final review, release gate

**Agent-merge conditions**:
The conditions, numbered in the spec, that must all hold on a PR before an agent merges it as the review identity. Rules on which identity may take which act are not among them.
_Avoid_: auto-merge conditions, merge rules

**Authoring context**:
The model conversation that wrote a change, together with any fork of it. A context that reviews the change is given the diff, the decisions and standards it is judged by, the earlier findings and the answer to each; it is not given the argument for the change, or the authoring conversation.
_Avoid_: author (the PR's author is the agent identity), same session (a session can start fresh subagents that did not author the change)

**Standing acceptance**:
An instruction in which André accepts, in advance and until a named end, the agent's own choices on a named group of PRs.
_Avoid_: waiver (no gate, review or check is waived), blanket approval, dialog answer

**Choice record**:
The agent identity's comment on a PR that records André's act on the agent's own choices: the answer in a dialog, or a standing acceptance.
_Avoid_: decision record (it lives in the repository), acceptance (a record can also hold a refusal)

**Gate (G1–G15)**:
One deterministic acceptance check within the delivery workflow, with a pass, fail or not-applicable outcome.
_Avoid_: hook, policy, check (when the gate is meant)

**Drift job**:
A scheduled, non-blocking comparison of primary and reference checker diagnostics.
_Avoid_: shadow gate (it never blocks a merge)

**Protected policy input**:
A file or field whose contents define a gate or its governing policy. Changes require Gate 1 review, except explicitly permitted ratchet tightening.
_Avoid_: configuration file (a policy input may be a field)

**Hook wrapper**:
The delivery layer invoking the authoritative gate pipeline, not selecting checks or defining a second pipeline.
_Avoid_: gate scheduler, gate authority

**Protected path**:
A path protected as a whole, rather than only selected fields. A ticket PR may change it only through explicitly permitted ratchet tightening.
_Avoid_: locked file, frozen file

**Tool environment**:
The variables a gate hands to a tool it starts: superman's list for that tool, the values superman sets itself, and, for the repository's own commands and code, the names declared in `gates.env`.
_Avoid_: caller's environment (everything set where the gate was started), environment (without tool)

**Ratchet**:
A quality baseline that ticket work may only tighten: mutation scores may rise or hold, and duplication percentages and prose-comment counts may fall or hold. Mutation regressions are judged over equivalent source scopes of one mutation engine. A spec-kind baseline refresh passes when the measured mutation score is at or above the recorded one and the recorded one is not below the approved one; a lowering or a first baseline may record at most 0.10 points less than it measured (decision D27).
_Avoid_: threshold (a ratchet moves); budget for the ratchet itself (`quality.mutation.budget` is the fast lane's mutant budget, which routes a selection, not a floor)

**Re-key**:
A spec-kind change that rewrites the recorded `qualityInputsHash` under a newer recipe while every measured input and both metrics stay the same, so it needs no whole-scope run (decision D28).
_Avoid_: baseline refresh (that follows a changed measurement input and measures the whole scope)

**Corpus lane**:
The whole declared product `src/` mutation measurement: the nightly run, a spec-kind baseline refresh, and D26 PR `g6-slow` whole-scope refreshes and whole-scope ratchet tightenings. It is not the weekly broad audit.
_Avoid_: broad audit (that is the whole operational inventory)

**Broad audit**:
The weekly and release-bound whole approved operational mutation inventory, including product, bootstrap/verifier and governing rule code. It is not the product corpus lane.
_Avoid_: corpus lane (that is the nightly/PR whole-scope product mutation scope)

**Mutation engine**:
The language-specific tool that generates and runs the mutants of one declared language scope for G6.
_Avoid_: mutator (one mutation operator), mutation runner, test runner

**Active engine declaration**:
A `gates.mutation.engines` entry that measures: the variant with no `status` field, the one `isEngineDeclaration` recognizes, with the active-engine fields `schema/config.v1.json` defines, for example `language`, `tool`, `scope` and `options`. It is the only entry variant that runs a mutation measurement.
_Avoid_: engine declaration (unqualified), measuring entry

**N/A engine entry**:
A `gates.mutation.engines` entry that declares one language unmeasured, with exactly the shape `schema/config.v1.json` requires: `language`, `status: "n/a"` and a non-empty `reason`. It runs no tool and produces no score.
_Avoid_: n/a declaration (that is a reviewed stage and leg gate declaration in `bootstrap.json`), disabled engine

**Declared unmeasured**:
The reviewed adoption state for a repository that cannot measure yet, normatively defined by spec §5.3 (ticket 153); see §5.3 for the required config, declarations, record behavior and transitions. It is not an exemption from the full-stage gate set.
_Avoid_: unmeasured baseline, placeholder score, exemption

**Static mutant**:
A mutant in code that runs outside a test, usually while its module loads. Stryker marks it `static`.
_Avoid_: import-time mutant, uncovered mutant (a test may run the same code as well)

**Compiler-rejected mutant**:
A generated mutant that the compiler refuses to build, so no test can run against it.
_Avoid_: unviable, invalid mutant

**Spanning node**:
A source node whose range extends past a selected changed line, so Stryker cannot select it (it mutates only nodes lying wholly inside a selected range). The pull-request lane does not measure it; the corpus lane and the broad audit do (decision D15).
_Avoid_: missed mutant (it is measured on another lane), skipped mutant

**Mutant budget**:
The most mutants one mutation engine's pull-request selection may hold in the fast lane; a larger selection that starts a measured run is routed to the slow lane when the stage has one and otherwise fails, while an only-equivalents pull-request selection blocks until dispositioned instead.
_Avoid_: ratchet (a ratchet only tightens), threshold, a mutant's budget (one mutant's time limit is its timeout)

**Corpus shard**:
One deterministic, disjoint file subset of the declared product `src/` mutation scope assigned to a single corpus shard job under `lpt-blob-bytes/1` — either a nightly corpus shard (decision D25: shard index `i` runs on leg `LEG_ORDER[i mod 3]` in wave `floor(i / 3)` with `LEG_ORDER = ["darwin-arm64","linux-x64","linux-arm64"]` across 4 waves of 3 (`K=12`, retuned from `K=6` by ticket 143), emitting a partial receipt with `satisfiesFullBar: false`) or a pull-request `g6-slow` whole-scope refresh or tightening shard (decision D26: configurable shard count `K`, default `K=12` homogeneous `linux-x64`, deployed `K=8` with `strategy.max-parallel: 2`, and optional `--shard-leg <leg|csv>` and `--shard-weights <csv>` configured via `.github/workflows/ci.yml` flags, emitting `feedback: "scoped"`, `satisfiesFullBar: false`, and `verdict: "partial-feedback"` on pass or `verdict: "fail"` on deadline/error) — running Stryker on its owned files and the eight fresh critical cases natively and never judged against `superman.ratchet.json` alone; every shard `0..K-1` must pass fail-closed verification in `superman gate nightly-merge` (D25) or `superman gate slow-merge` (D26) to form the nightly corpus or single required `g6-slow` verdict.
_Avoid_: sample, partial baseline, split run (implies non-exhaustive coverage)

**Partition digest**:
The SHA-256 hash of the canonical JSON description of a corpus shard partition (`algorithm: "lpt-blob-bytes/1"`, `evaluatedSha`, `scope` as the sorted path array `S`, and ordered `shards` with ascending `id` `0..K-1`, assigned canonical `leg` from D25's fixed `LEG_ORDER` or D26's configured `.github/workflows/ci.yml` leg assignment, and lexicographically sorted `files`), recomputed independently from `evaluatedSha`'s Git tree during `superman gate nightly-merge` (D25) or `superman gate slow-merge` and `superman merge-ready` (D26, where D26 also binds exact `shardWeights` equality across `quality.shard`, `slow-merge`, and `quality.shardMerge`) so mismatched, reweighted, or substituted shard assignments fail closed.
_Avoid_: shard hash (ambiguous with one shard's file list), qualityInputsHash (that binds policy inputs, not the per-commit shard partition)

**Receipt**:
The evidence record of one gate run, including its inputs, outcomes and evaluated revisions. A PR integration receipt distinguishes the PR head, tested base and tested merge result.
_Avoid_: report, log, attestation

**Hook receipt**:
The record of one pre-commit hook run, a refused one included when the hook could record it: superman's outcome beside the hook wrapper's, when the wrapper ran. It explains the hook's result; the receipt of the gate run, when one ran, is the evidence.
_Avoid_: gate receipt (the receipt of the gate run whose outcome it carries), hook log

**Binding scope**:
The part of a checkout that must hold the bytes a run evaluated for the run's evidence to count: the inputs its gates read, the staged index, or the whole tree.
_Avoid_: dirty check, clean tree (the scope differs by stage and leg)

**Input integrity**:
The condition that every file inside a run's binding scope held the evaluated bytes from the run's start to its end. A run without it fails, whatever its gates report.
_Avoid_: clean checkout, dirty-tree check

**Owned snapshot**:
A run's own temporary copy of the files one revision or the staged index holds, kept outside the caller's checkout and removed when the run ends. A gate that reads it judges those recorded files, never the caller's working copy.
_Avoid_: checkout, worktree, clone

**Candidate artifact identity**:
A named upstream release asset proposed for later review, not an accepted pin.
_Avoid_: pin, bottle, latest

**H/B/M**:
The three revisions a pull-request integration binds: the **head** H that is proposed, the **base** B it is tested against, and the **merge** M that integrates them. A receipt that names them distinguishes the head from the integration that was actually tested; querying H alone and assuming it is M is not proof.
_Avoid_: the PR, the commit, headSha

**Red–green replay**:
A comparison in which a behavior test fails against the approved-base implementation and passes against the proposed implementation. It demonstrates regression sensitivity, not the order in which changes were authored.
_Avoid_: proof of TDD order, red-commit requirement

**Waiver**:
An authorized exemption that permits a merge without satisfying its applicable gate policy. Superman provides no such exemption; policy changes receive Gate 1 review.
_Avoid_: override, gate exception, bypass

**Prose comment**:
Whatever a language's own tokenizer calls a comment, documentation comments included, unless it is a tool directive.
_Avoid_: comment (it also covers a tool directive), doc comment, docstring, note

**Tool directive**:
A comment that a pinned tool reads and acts on and that protected policy lists, valid only at the position its tool reads it. An inline suppression is a waiver, never a tool directive.
_Avoid_: pragma, magic comment, annotation

**Comment source**:
The language-specific tool that reads the comments of one declared language scope for the prose-comment gate.
_Avoid_: comment provider (a provider selects affected targets), comment parser

### Governed knowledge

**Vault**:
The governed collection of source material and memory proposals from which the wiki is maintained.
_Avoid_: wiki (the published knowledge view), scratch directory

**Vault policy**:
The reviewed format, write-permission and resource-budget rules governing the vault and wiki.
_Avoid_: agent preference, wiki instruction

**Raw source**:
A reviewed source artifact retained unchanged for agent readers. Adding or replacing one is a source import, not memory editing.
_Avoid_: draft memory, editable evidence

**Source import**:
A Gate 1-reviewed addition or replacement of raw source material, distinct from ordinary agent ingestion.
_Avoid_: ingestion (which derives knowledge without changing raw sources)

**Candidate memory**:
A proposed knowledge addition awaiting promotion or explicit resolution.
_Avoid_: accepted memory, published fact

**Promotion**:
Incorporation of a candidate into the wiki within its associated PR. The wiki becomes the canonical copy and the promoted candidate is removed.
_Avoid_: automatic acceptance, second publication PR

**Wiki**:
The agent-maintained knowledge collection whose changes are reviewed with the work they describe.
_Avoid_: vault, governing policy, gate authority

**OKF bundle**:
A portable collection of typed knowledge entries, optionally accompanied by navigation and change history.
_Avoid_: arbitrary Markdown folder, approval record

**Freshness warning**:
A notice that a page's declared freshness window has elapsed, requiring source rechecking before its claims are relied on.
_Avoid_: automatic truth assessment, automatic merge block

**Wiki maintenance PR**:
A knowledge-only change proposal subject to an approver's review and the same wiki-validity checks as other changes.
_Avoid_: automatic cleanup merge, policy repair

**Context graph**:
A source-navigation aid for agents, distinct from the authoritative change model and acceptance evidence.
_Avoid_: gate graph, source of truth

### CI execution

**CI execution profile**:
The reviewed execution conditions for a class of CI work, including its platform, runner route, environment identity and trust boundary.
_Avoid_: runner label (only a selector), CI default (without scope)

**Approved CI image**:
An execution environment whose exact immutable identity and provenance have been reviewed for a CI execution profile. Approval does not transfer to another image sharing its name.
_Avoid_: trusted tag, approved runner label

**Hosted-runner exception**:
A historical allowance to use GitHub-hosted runners for specified CI work. The 2026-11-01 quality amendment superseded it for required evidence. Section 8.6 permits only separate `overflow-advisory` work, which is not an exception to required checks.
_Avoid_: waiver, gate bypass, hosted substitute, required fallback

**Runner fallback**:
An explicitly authorized switch from an unavailable preferred required-self-hosted profile to another reviewed profile in the same class, through protected change. It is not automatic failover, cross-provider routing, overflow, or a remedy for a failed gate.
_Avoid_: label fallback, automatic retry, provider precedence, overflow

**Full-range inventory**:
The complete reviewed set of entries for every approved lane of the org architecture. Full-range describes coverage of every approved lane. Each entry records that lane's evidence class, exact group and labels, platform, access, and honest image or native inventory. Distinct fleets and label pools keep distinct entries. Runner ID and name are provenance only.
_Avoid_: runner pin, single-runner profile, assumed label pool

**Evidence class**:
`required-self-hosted` or `overflow-advisory`. Evidence matching neither protected manifest is `unknown` and is excluded from every evidence pool with a named reason. Classification occurs before required pairing and outcome, coverage, mutation, ratchet, cache, version, or branch-protection accounting. Overflow never satisfies required evidence.
_Avoid_: execution default, substitute evidence

**Overflow profile manifest**:
The protected, versioned `.superman/ci/overflow-profiles.json` schema and discovery for overflow-advisory lanes. It is separate from `.superman/ci/execution-profiles.json`, required cache keys, and `qualityInputsHash`. Matching uses reviewed group, exact labels, provider, image or native inventory, access, queue bound and cancellation policy, and job binding. Runner ID and name are provenance only.
_Avoid_: shared runner pin, required-profile extension, ephemeral name allowlist

**Overflow lane**:
An explicitly selected route in the `overflow-advisory` class. It runs only additional argv as defined in spec §8.6 and named by its protected profile, and produces separate, non-authoritative evidence. It has no cross-provider precedence, automatic router, or failover. One activation PR enables one lane.
_Avoid_: fallback, spare runner, burst pool, required substitute

**Route substitution**:
Retargeting a job, receipt, or artifact from one evidence class to another. `authorizedRouteChange` may not cross classes. Required route changes stay required-self-hosted, and overflow selection stays in the overflow workflow.
_Avoid_: authorized failover, provider router, required-lane retargeting

**Overflow attestation**:
Versioned `superman.overflow-attestation/1` evidence for one overflow run, with the complete identity in spec §8.6 and forge-bound artifact verification in `merge-ready`. It is the sole output of `gate overflow --profile <id> --attestation <path>` and is not a §5.5 gate receipt. It carries separate `satisfiesRequiredEvidence: false` and `satisfiesFullBar: false` fields. It never satisfies required-check, coverage, mutation, ratchet, cache, version, or branch-protection accounting.
_Avoid_: substitute evidence, replacement pass, waiver, full-bar receipt

### Change-aware CI

**Change model**:
The shared account of changed inputs, selected affected targets and selection reasons for one run.
_Avoid_: diff (only the first half), change set per gate

**Affected target**:
A test file, compiler project, package or application selected because it owns changed inputs or depends on them. It carries the applicable gate commands and selection reasons.
_Avoid_: impacted project, related test (the TS provider's narrower case)

**Provider**:
An ecosystem-specific mapping from changed inputs to affected targets, with declared precision and confidence.
_Avoid_: plugin, adapter, detector

**Force-full trigger**:
A changed path, or a condition such as a shallow clone, a provider error or an unclaimed file, that makes a run select every target.
_Avoid_: global change (only one kind of trigger), escape hatch

**Full run**:
A gate run that selects every applicable target; eligible checks may still reuse valid cached passes.
_Avoid_: fresh execution, all checks rerun

**Uncached full run**:
A full run that executes every applicable check without reusing gate results. It is the reference run for detecting selection misses and stale cached passes.
_Avoid_: cache-restored full run

**Safety ledger**:
The current trusted record of whether affected selection and cached-pass reuse are permitted for a repository and its providers or gates.
_Avoid_: miss ledger (too narrow), cache index

**Selection miss**:
An affected run's omission of a target needed to detect a regression introduced by that change.
_Avoid_: miss (ambiguous with a cache lookup miss), false negative (too general), flake

**Selection-miss rate**:
The fraction of affected-mode PRs with at least one confirmed selection miss, counted once per PR. A provider's rate includes only PRs that used that provider.
_Avoid_: missed targets per PR, cache miss rate

**Stale cached pass**:
A reused passing result that masks a repeatable failure under the consuming run's conditions. An ordinary cache lookup miss is not a correctness incident.
_Avoid_: selection miss, cache miss

**Cache key**:
The identity of a gate/target execution and its complete inputs. Matching keys alone do not establish current permission to reuse a pass.
_Avoid_: cache id, fingerprint

### Latency evidence

**Wall time (`wallMs`)**:
The actual elapsed value `max(wall, phaseSum)` for an attempt, not capped by a lane deadline and used for cost accounting, p95 and P99.
_Avoid_: budget-capped wall time

**High-load sample**:
An attempt whose one-minute load average divided by logical CPU count is at least 1 when the attempt starts. A slow lane is budget routing, not a machine-load measurement.
_Avoid_: slow lane, busy machine (without the normalized measurement)

**P99**:
The nearest-rank 99th percentile of `wallMs`, including failed and timed-out attempts and excluding PR `n/a` results. It is evidence, not a target or waiver by itself.
_Avoid_: automatic performance guarantee

### Versioning and distribution

**Release version**:
The single Semantic Version shared by the CLI, every package manifest, the Lock's overlay projection, package metadata and the `vX.Y.Z` release tag; its sole source is the Agent Plugins manifest at the repository root.
_Avoid_: package version (one derived copy), build version, image tag

**Version-bump class**:
The `major`, `minor`, `patch` or `none` classification declared in a PR body that fixes the exact Release version step that PR applies; `none` leaves the version unchanged and triggers no release.
_Avoid_: semver label, bump type, changeset

**Automated release**:
The reviewed workflow that, after a PR whose Version-bump class is not `none` merges, verifies the merged revision, creates the `vX.Y.Z` tag and publishes the GitHub Release and npm packages.
_Avoid_: auto-publish, bot bump, CI release

### Decisions and skills

**Why ADR**:
A decision record preserving the trade-offs and rationale, whether or not mechanical enforcement is possible.
_Avoid_: design note

**Archgate ADR**:
The companion to a why ADR in Archgate's format, linking the why ADR's decision to mechanically checkable rules or, as a workaround ADR, to the files it explains.
_Avoid_: rule doc, policy file

**Workaround ADR**:
An Archgate ADR with a scope of one file or folder and no rule of its own, explaining the code there that compensates for tools superman does not control.
_Avoid_: hack note, quirk list, TODO

**Overlay**:
superman's own `ship`, `adr-rule`, `wiki-ingest`, `wiki-lint` and optional `plan-critic` skills, used on top of Pocock's skills and never replacing them.
_Avoid_: superman skills pack, extension

**Catalog**:
The reviewed selection of upstream and overlay skills offered for installation, including their pinned origins.
_Avoid_: registry, store

**Lock**:
The reviewed record of selected skill revisions, content identities and tool pins.
_Avoid_: manifest, pins file

**Harness**:
An agent runtime that loads skills and plugins: Claude Code, OpenAI Codex, OpenCode or GitHub Copilot CLI.
_Avoid_: IDE, client, host
