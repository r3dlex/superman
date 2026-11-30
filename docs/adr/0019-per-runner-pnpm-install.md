---
Status: accepted
---

# Workflows install pnpm under the runner's own temporary directory

The 2026-11-29 nightly failed on `bootstrap (ubuntu-24.04)` with `spawnSync /home/andre/setup-pnpm/node_modules/.bin/bin/pnpm ENOENT`. The host's self-hosted x64 runners run as one user, so they share `pnpm/action-setup`'s default install directory, `~/setup-pnpm`: PR #3's `ci` leg on `r3dlex-linux-x64-3` reinstalled it while the nightly's G6 replays on `r3dlex-linux-x64-2` spawned the pnpm inside it ([diagnosis](../../.scratch/superman-v0/gate1-preparation.md#post-merge-decisions--2026-11-29)). André decided on 2026-11-29 (decision 31) that no workflow installs pnpm where runners share it: every `pnpm/action-setup` step sets `dest:` under `${{ runner.temp }}`, the directory each runner owns and empties at the start and end of every job.

## Considered Options

- **A home-relative directory of the workflow's own.** Rejected. `deno-candidate.yml`'s `~/setup-pnpm-candidate` kept it apart from `ci.yml`'s install, but every runner of the host user still shares it, so two legs of one workflow on two runners collide the same way.

## Consequences

- Rule SUP-010 reports every `pnpm/action-setup` step in `.github/workflows/` whose `dest` is missing or not under `${{ runner.temp }}`. `ci.yml` installs into `${{ runner.temp }}/setup-pnpm`, and `deno-candidate.yml` into `${{ runner.temp }}/setup-pnpm-candidate` (decision 33).
- Every job downloads pnpm again, because its runner empties the temporary directory around each job.
- The rule reads `pnpm/action-setup` steps in this repository's workflows only. Another installer that defaults to a shared directory, a local composite action and a reusable workflow are outside it. The checksum-locked tool installs already write under `RUNNER_TEMP`.
- The candidate template `.superman/deno-bootstrap/ci.template.yml` lives outside `.github/workflows/` on purpose, so GitHub Actions never discovers it, and the live rule does not scan it; the transition suite's `pnpmInstallFindings` stand-in polices the template's install instead. Republishing the template after a workflow edit is the chore that keeps the two in step.
