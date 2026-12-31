# `.scratch/superman-v0/` Document Index

One-page index of every tracked document under `.scratch/superman-v0/` (GC10, [decision 66](gate1-preparation.md)). Where a historical or superseded record disagrees with `spec.md`, `spec.md` (and `GLOSSARY.md` / `docs/adr/` / `.archgate/adrs/`) wins.

Status meanings:
- **`live`** — actively maintained governing spec, tracker, checklist, decision log, or pre-implementation engine reference.
- **`historical`** — retained append-only research, preparation record, or probe evidence for completed Gate 1 milestones; do not treat as active authority.
- **`superseded`** — replaced by `spec.md`, the tickets, or a later recorded decision; retained for audit provenance only.

## Live

| Path | Role |
|---|---|
| [`INDEX.md`](INDEX.md) | This one-page status index of every tracked document under `.scratch/superman-v0/` |
| [`spec.md`](spec.md) | Authoritative superman v0 specification (§1–§17 in reading order, VERIFY index, amendment history) |
| [`issues/`](issues/) | Tracked ticket files (`01+`; `25`–`26` are `post-v0`); one file per ticket, merged-base `Status:` and `Blocked by:` |
| [`gate1-checklist.md`](gate1-checklist.md) | Live status of Gate 1 and post-freeze follow-up rows (A1–A3) |
| [`gate1-preparation.md`](gate1-preparation.md) | Active append-only decision and execution record |
| [`mutation-engines-decisions.md`](mutation-engines-decisions.md) | Decisions E1–E20 for `muex` and `cargo-mutants` (backing unbuilt tickets 35–37) |
| [`mutation-engines-research.md`](mutation-engines-research.md) | Primary-source research on pinned `muex` 0.13.1 and `cargo-mutants` 27.1.0 (backing tickets 35–37) |
| [`mutation-fast-lane-decisions.md`](mutation-fast-lane-decisions.md) | Decisions D15–D28 for the mutation fast-lane, nightly corpus sharding, PR `g6-slow` whole-scope refresh sharding, and refresh-floor and narrower-identity amendments (backing tickets 51–57, 98–99, 102, 104, 105, 108, 109) |
| [`agent-merge-decisions.md`](agent-merge-decisions.md) | Decisions AM1–AM4 for the agent-merge amendment, AM5–AM21 (2026-12-16) on André's act on a PR's list of the agent's own choices, AM22–AM24 (2026-12-22) on a standing acceptance of such lists, and AM25 (2026-12-22) on a check before every agent merge (spec §9.2, §9.3 and §13, ADRs 0001 and 0004; ticket 122) |
| [`architecture-restructuring.md`](architecture-restructuring.md) | Architecture-restructuring amendment (spec.md §5.1, §5.4, §12.1, §14; tickets 69–72, 111, 112, 113, 116 and 126–132, milestone M7e) and `.superman/deno-bootstrap/` retirement sequence |
| [`architecture-order-decisions.md`](architecture-order-decisions.md) | Decisions AO1–AO7 (2026-12-21 and 2026-12-22) and proposed AO8 (2026-12-23, `spec/superman-v0-g6-moved-code`) on the order 72 -> Step C -> 70 -> 71, the split of ticket 71 into eight, ticket 69 alongside 72, the clone-floor guard, what Step C waits for, and tests of behavior the code already has |
| [`harvest-findings-decisions.md`](harvest-findings-decisions.md) | Decisions HF1–HF4 (2026-12-16) for the second-harvest findings: §5.7 narrowed-typecheck rules, tickets 77–78, and dropping the Deno-twin ticket |
| [`packaging-decisions.md`](packaging-decisions.md) | Decisions for the packaging and versioning amendment: grilling answers, Scenario A bump mechanics, and the S1–S4 seams and ticket breakdown approval (spec §5.4 G14/G15, §12, §12.2–§12.5; tickets 80–85, amended ticket 11) |
| [`local-gate-decisions.md`](local-gate-decisions.md) | Decisions LG1 and LG2 (2026-12-22) on the full local `superman gate pre-pr`: earlier agent merges without it, and which PRs need it (spec §9.3, condition 4, and §13) |
| [`deno-only-gate-decisions.md`](deno-only-gate-decisions.md) | Deno-only repository gate decisions D1–D9 and tickets 176–179, 181–182; amended D4 requires a fail-closed Deno fallback audit with absence-only n/a, D5/D7/D8/D9 recorded without tickets |
| [`runtime-repairs-amendment-decisions.md`](runtime-repairs-amendment-decisions.md) | Decisions for the 2026-12-27 runtime-repairs clarification: ticket 151 taxonomy, callers, timeout and ticket 70 ordering, and ticket 152 synthetic HR evidence and multi-importer parser reuse |
| [`regression-test-kind-decisions.md`](regression-test-kind-decisions.md) | André's 2026-12-31 ruling on r3dlex/ai-tool-workspace ticket 07, its non-bugfix confirmation and mutation evidence, and the narrow `regression-test` kind's path, G9 and downstream pinning choices (backing ticket 184) |

## Superseded

| Path | Role / Superseded by |
|---|---|
| [`gap-decisions.md`](gap-decisions.md) | 2026-11-10 gap-analysis decisions; active items folded into `spec.md` and tickets, and §7.1 (renumbering + history rewrite) reversed by [decision 66](gate1-preparation.md) |

## Historical

### Completed Gate 1 design interviews & reconciliations

| Path | Role |
|---|---|
| [`code-quality-amendment.md`](code-quality-amendment.md) | 2026-11-01 quality-first CI interview record (Q1–Q35); reconciled into `spec.md` and ADR 0017 |
| [`code-quality-planning.md`](code-quality-planning.md) | 2026-11-01 combined Deno / Q35 / SUP-005 reconciliation record |
| [`deno-amendment.md`](deno-amendment.md) | 2026-11-01 Deno operational-runtime interview record (Q1–Q24); reconciled into `spec.md` §5.10 and ADR 0016 |
| [`gate1-grilling-record.md`](gate1-grilling-record.md) | 2026-11-04 three-round Gate 1 preparation grilling record |

### Completed Gate 1 research & evidence notes

| Path | Role |
|---|---|
| [`code-quality-gates-research.md`](code-quality-gates-research.md) | 2026-11-01 code-quality gates primary-source research |
| [`deno-artifact-candidate.md`](deno-artifact-candidate.md) | Deno release artifact candidate preparation record (pin accepted in Gate 1 / Row A1) |
| [`deno-capability-research.md`](deno-capability-research.md) | 2026-11-01 Deno compiled-binary capability research |
| [`deno-launch-evidence.md`](deno-launch-evidence.md) | Local Deno bootstrap source-launch preparation evidence |
| [`deno-runtime-research.md`](deno-runtime-research.md) | 2026-11-01 Deno runtime primary-source research |
| [`deno-suppression-research.md`](deno-suppression-research.md) | 2026-11-01 Deno coverage suppression research for SUP-005 |
| [`duplication-corpus.md`](duplication-corpus.md) | Preparation step 7 duplication corpus declaration and first-baseline rules |
| [`gate1-loop-diagnosis.md`](gate1-loop-diagnosis.md) | Diagnosis of three pre-freeze preparation loop attempts |
| [`gate1-pr-body.md`](gate1-pr-body.md) | Published PR #1 (`spec/superman-v0`) body snapshot (2026-11-07) |
| [`gate1-publication-manifest.md`](gate1-publication-manifest.md) | Frozen PR #1 source manifest and SHA-256 table (2026-11-07) |
| [`gate1-row12-operator-request.md`](gate1-row12-operator-request.md) | 2026-11-04 operator request for runner capacity, forge settings, and publication |
| [`matt-skills-research.md`](matt-skills-research.md) | 2026-11-01 Matt Pocock skills catalog & pin research |
| [`mutation-testing-roi-research.md`](mutation-testing-roi-research.md) | 2026-11-08 mutation-testing ROI research backing ADR 0017 / §5.4 |
| [`runner-research.md`](runner-research.md) | 2026-10-31 self-hosted CI runner research backing ADR 0015 / §8 |

### Historical Gate 1 probe scripts & candidate workflow (15 files)

Retained as pre-cutover Gate 1 measurement artifacts (none are active runtime or CI entrypoints; note that `archgate-linux-arm64-candidate.yml`, `critical-campaign.host.test.ts`, and the four coverage-inventory helpers `deno-checker.manifest.ts`, `deno-coverage-independent.ts`, `deno-coverage-measurement.ts`, and `gate1-loop-check.mjs` remain referenced by active bootstrap tests/manifests and must not be deleted casually):
- **Workflow & loop check (2):** `archgate-linux-arm64-candidate.yml`, `gate1-loop-check.mjs`
- **Critical campaign & duplication probes (2):** `critical-campaign.host.test.ts`, `duplication.probe.test.ts`
- **Deno preparation probes & manifests (11):** `deno-checker.manifest.ts`, `deno-checker.probe.test.ts`, `deno-compile.probe.test.ts`, `deno-coverage-independent.probe.test.ts`, `deno-coverage-independent.ts`, `deno-coverage-measurement.ts`, `deno-coverage.probe.test.ts`, `deno-launch.probe.test.ts`, `deno-mutation.probe.test.ts`, `deno-operational-mutation.probe.test.ts`, `deno-startup.probe.test.ts`
