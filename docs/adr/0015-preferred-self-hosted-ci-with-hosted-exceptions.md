---
Status: accepted
---

# Quality-first CI uses existing self-hosted environments only

André's final [quality interview U2/Q32/Q35](../../.scratch/superman-v0/code-quality-amendment.md) on 2026-11-01 supersedes this ADR's 2026-10-31 nonexclusive self-hosted preference, hosted exceptions and disposable-worker delivery prerequisite. Strengthen repository-owned quality CI using **only existing self-hosted environments/currently available images**, rather than turn the amendment into a VM/controller platform. Spec §8 owns routing/inventory/access policy, §5.5/§5.7 evidence/reuse and §17 activation. The filename is retained for stable references, not as the active policy's title.

## Trade-offs

- **Lean existing CI:** selected. One full local/remote quality policy with native macOS arm64/Linux x64/Linux arm64 evidence is the deliverable. Missing platforms/tools remain blocking, not reasons for an exemption.
- **Hosted pilot/fallback:** superseded, including bootstrap/outage/untrusted-PR/release exceptions. Bare hosted labels and a failed self-hosted gate cannot select another provider to get green. Labels/groups constrain matching; an unmatched route queues rather than failing over.
- **New disposable VM/image/controller infrastructure:** deferred outside this delivery, with no promised follow-up. Existing persistent environments need an honest access/credential/risk inventory, not a false isolation claim or a new lifecycle-attestation project. Deno permissions and fresh temporary paths do not sandbox project tools.
- **Preinstalled tools only:** declined. Approved exact-pinned artifacts/frozen dependencies may be verified/provisioned in owned job directories on existing environments, with lifecycle/pnpmfile suppression and actual identities recorded. This does not approve a runtime pin, global host change, image rebuild or installation during document synthesis.

## Consequences and scope

Bind actual route/native platform/runner software and currently available image identity/provenance, or a dated native-host/environment/tool inventory when no image exists. Do not invent an image digest or infer architecture from job titles. Relevant unknown execution inputs disable reuse and invoke uncached full checks; missing required platform/tool/access evidence still blocks that job. A fresh full run cannot supply missing approval. This preserves complete coverage, cache trust and uncached nightly requirements without requiring a new worker platform.

**2026-11-08 mutation refinement (ADR 0017):** spec §5.4 adds normal/justified slow PR classes and weekly/release broad mutation on an approved existing Linux-x64 environment, with native boundary fault controls and evidence-bound delegation. The same required check identities account for their assigned work; a slow route changes its declared execution budget, not its quality verdict. Other nightly obligations keep their own cadence. Missing canonical/native capacity still blocks; this planning change supplies no new runner, routing authority or platform-equivalence claim.

Retain read-only PR tokens, no persisted checkout credentials and no approver/App/private keys or privileged writer/uploader/bot/model credentials in project jobs. Privileged roles use separately restricted operator-approved **existing self-hosted** profiles; actual credential/access separation must be established before each role activates. A job/Environment name alone proves no separation. If an existing route cannot meet the relevant boundary, block that role rather than provision a VM or claim hostile-code containment. Data-only cache/safety writers and release uploaders execute no project installs/builds/tests/hooks; reviewed wiki maintenance retains only its bounded bot/model role. ADRs 0001/0017 retain the PR-owned-checker/human-review and same-user local-agent limits.

This governs Superman, not organization settings or another repository. Required `bootstrap (…)` contexts and their App binding stay unchanged; actual source selectors and historical public observations live in spec §8.4. André (`br4vesirrobin`) is accountable for quality policy/profiles/calibration/recovery and may explicitly delegate bounded operations; that assigns no credential-use authority. The pre-Gate-1 readiness blockers (Archgate linux-arm64 self-build, Deno runtime cutover, native execution profiles in `.superman/ci/execution-profiles.json`, and protected CI cutover to `superman gate ci`/`nightly`) have since been discharged and landed on `main`; missing capacity or unmatched profiles still fail closed rather than falling back to hosted runners.

## Primary-source limits

Previously read official [routing](https://docs.github.com/en/actions/reference/runners/self-hosted-runners), [labels/groups](https://docs.github.com/en/actions/how-tos/manage-runners/self-hosted-runners/use-in-a-workflow) and [self-hosted security guidance](https://docs.github.com/en/actions/reference/security/secure-use#hardening-for-self-hosted-runners) explain queue and persistent-host risks. They do not certify this fleet, approve an image or establish current access. Research remains evidence about sources, not a native execution result or new provisioning authority.

## Workflow operational policy and pinned GitHub Actions (2026-12-20)

When `.github/workflows/ci.yml` burned down its prose comments under ADR 0021 (`.scratch/comment-policy/harvest/protected-workflows.md`), the workflow's durable operational rationale and its pinned GitHub Action release tags moved here so `.github/workflows/ci.yml` stays executable without prose comments and without altering `.superman/ci/tool-assets.json` or `qualityInputsHash`.

### Pinned GitHub Actions in `.github/workflows/ci.yml`

Every `uses:` step in `.github/workflows/ci.yml` pins a full 40-character commit SHA with no inline tag comment (comment-policy spec, *Version tags in workflows*). A pin bump updates both the SHA in `.github/workflows/ci.yml` and the release tag in this table in the same spec-kind PR:

| Action | Release tag | Pinned commit SHA | Workflow jobs |
|---|---|---|---|
| `actions/checkout` | `v7.0.1` | `3d3c42e5aac5ba805825da76410c181273ba90b1` | `bootstrap`, `g6-slow` |
| `actions/setup-node` | `v7.2.0` | `8fccf151e3ba8038c300f83b40c8fd1e94f9c5ce` | `bootstrap`, `g6-slow` |
| `pnpm/action-setup` | `v6.1.1` | `73e46992e05b19abd31f2f3c20e0e7370d762115` | `bootstrap`, `g6-slow` |
| `actions/upload-artifact` | `v7.0.2` | `cf430e030ddbb5b0abf93d22962f4752f3646cd9` | `bootstrap`, `g6-slow` |

### Triggers, concurrency, and nightly main-only guard

- **Manual nightly dispatch:** run `gh workflow run ci.yml --ref main` (`workflow_dispatch`). Both scheduled and dispatched nightly runs fail closed before checkout if `github.ref` is not `refs/heads/main` (`The nightly runs on main only`), and the evaluator independently refuses any nightly whose `HEAD_REF` is not `main` (including a tag named `main`, which arrives as `refs/tags/main`; see `.archgate/adrs/WRK-016-ci-workflow-workarounds.md`).
- **Concurrency groups:** a pull request's newer run cancels its older one (`ci-pr-<number>`, `cancel-in-progress: true`). Scheduled and dispatched nightly runs share one group (`ci-nightly-<ref>`, `cancel-in-progress: false`): a running nightly is never cancelled, a newer one waits, and GitHub keeps only the newest waiting run per group. Because `.github/workflows/ci.yml` declares only `pull_request`, `schedule`, and `workflow_dispatch`, no `push` event can join the nightly group.

### Required check titles, job ceilings, and slow mutation lane

- **Required check titles:** `bootstrap` keeps the hosted image names (`bootstrap (macos-15)`, `bootstrap (ubuntu-24.04)`, `bootstrap (ubuntu-24.04-arm)`) in its job title because the `main` branch ruleset and `.superman/ci/bootstrap.json` (`requiredChecks`) require those exact names, while `runs-on` routes through self-hosted label sets (a bare hosted label always selects a GitHub-hosted runner).
- **`bootstrap` job ceilings:** the uncached full-corpus nightly (scheduled or dispatched) carries a 60-minute cap (D19; measured at ~50 minutes on a 10-core machine, hours on hosted runners). The incremental PR leg routes over-budget selections and baseline refreshes to `g6-slow` and keeps a 75-minute PR ceiling (decision 62) for whole-scope PR work or contended runners; the cap is a ceiling rather than a gate budget, and an ordinary PR finishes in about 10 minutes.
- **`g6-slow` lane and ceiling:** `g6-slow` is the slow lane of pull-request G6 (André, 2026-12-01; extended to over-budget baseline refreshes in decision 62) and is a required check on Linux x64 (`.superman/ci/bootstrap.json` `requiredChecks`). `bootstrap`'s fast lane counts its changed-line selection or baseline refresh before measuring and fails as `slow-lane-required` when over `bootstrap.json` `quality.mutation.budget`. `g6-slow` runs the same scope on the same head under the slow cap, measuring it when routed and reporting `n/a` with its reason otherwise. Ticket 50 (PR #64, `447e077`) raised the `g6-slow` over-budget refresh deadline (`SLOW_REFRESH_STRYKER_MS`) to 135 minutes under a 150-minute gate backstop; PR #61 (`40cb6c9b`) cut protected CI to `superman gate ci` with 140-minute ceilings and PR #66 (`a9333abf`) raised `.github/workflows/ci.yml`'s `timeout-minutes` to 150 (decision 68) to cover setup, the 8 critical cases, and isolated replays; ticket 101 (PR #184, `367d1a16`) has since raised `SLOW_REFRESH_STRYKER_MS` to 270 minutes (`16_200_000` ms) and `SLOW_REFRESH_JOB_CAP_MS` to 300 minutes (`18_000_000` ms) in `src/gates/stageMutation.ts` and `spec/superman-v0-g6-refresh-cap-300` (PR #185) set `.github/workflows/ci.yml`'s `timeout-minutes: 300`. Changed-line slow runs have 60 minutes for Stryker (`LANE_LIMITS.slow.aggregateDeadlineMs` in `src/gates/mutation.ts`, spec §5.4) and 50 minutes for any other engine (`SLOW_LANE_CAP_MS` in `src/gates/mutationEngineRunner.ts`). A slow timeout stays blocked, and a slow pass never rewrites the fast receipt.

### Uploaded coverage artifacts

- `bootstrap` uploads `.superman-ci/` while excluding `!.superman-ci/**/v8/`: the evidence is the receipt, the merged report, and the summary, whereas per-process raw V8 coverage dumps are hundreds of megabytes that no receipt names and no reviewer reads.
