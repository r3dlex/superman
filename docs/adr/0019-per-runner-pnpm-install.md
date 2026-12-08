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

## Amendment 2026-12-08 — run-unique `dest` and `npm_config_cache` after the exit-243 failures

On 2026-12-08 `pnpm/action-setup` failed repeatedly on `bootstrap (ubuntu-24.04-arm)` with `##[error]Something went wrong, self-installer exits with code 243` (including the nightly and four of the six `ci` runs on `spec/superman-v0-wiki-skills` / PR #31). Two distinct shared-state failure modes produced exit 243 inside `pnpm/action-setup`'s npm-based self-installer:

1. **`ENOTEMPTY` on shared `_work/_temp` (`dest` collision).** On hosts where several runner instances (or concurrent jobs, including `bootstrap` and `g6-slow` within the same run) share a single `_work` root, `${{ runner.temp }}` itself collides between concurrent jobs. `pnpm/action-setup`'s installer removes `dest` and runs `npm` inside it; a concurrent job writing the same directory makes npm's cleanup fail with `npm warn cleanup Failed to remove some directories … [Error: ENOTEMPTY: directory not empty, rmdir '…/setup-pnpm/node_modules/pnpm']`, and the action exits 243.
2. **`EACCES` and shared-home contention on `~/.npm/_cacache` (`npm_config_cache` default).** Because `pnpm/action-setup` runs `npm` without overriding npm's cache directory, every runner on the host writes to `~/.npm`. On `r3dlex-linux-arm64-1`, root-owned files under `~/.npm/_cacache` caused `EACCES` (exit 243), and concurrent jobs running as the same host user contend on `~/.npm` even when `dest` is isolated.

`standalone: true` does not avoid either failure: with `packageManager: pnpm@12.16.1` the pinned action's native bootstrap path ignores the input and runs the same npm self-installer (action source at the pinned SHA).

Decision: every `pnpm/action-setup` step in `.github/workflows/` sets BOTH `with.dest` and `env.npm_config_cache` to a job-, run- and attempt-unique subdirectory under `${{ runner.temp }}` ending in `-${{ github.run_id }}-${{ github.run_attempt }}` — in `ci.yml`, `${{ runner.temp }}/setup-pnpm-bootstrap-${{ github.run_id }}-${{ github.run_attempt }}` and `${{ runner.temp }}/npm-cache-bootstrap-${{ github.run_id }}-${{ github.run_attempt }}` in `bootstrap`, and `${{ runner.temp }}/setup-pnpm-g6-slow-${{ github.run_id }}-${{ github.run_attempt }}` and `${{ runner.temp }}/npm-cache-g6-slow-${{ github.run_id }}-${{ github.run_attempt }}` in `g6-slow`. SUP-010 enforces both `with.dest` and `env.npm_config_cache` (matching keys case-insensitively and rejecting duplicates), requiring each to be a non-empty, non-`.` / non-`..` subdirectory under `${{ runner.temp }}` ending in `-${{ github.run_id }}-${{ github.run_attempt }}` with only horizontal whitespace inside expressions and refusing static paths, bare `${{ runner.temp }}`, partial/reversed/duplicate or arbitrary expressions, traversal segments, backslashes, trailing slashes, and multiline expressions.

### Consequences

- Concurrent jobs on hosts that share one `_work` root — including `bootstrap` and `g6-slow` within the same workflow run — no longer collide on `dest`.
- Isolating `env.npm_config_cache` per job, run and attempt under `${{ runner.temp }}` keeps `pnpm/action-setup` off `~/.npm`, eliminating both root-owned `~/.npm/_cacache` `EACCES` failures (`r3dlex-linux-arm64-1`) and shared-user cache contention.
- The host-side root fixes — one `_work` directory per runner instance and cleaning root-owned `~/.npm` state — remain runner-fleet maintenance in `r3dlex/github-runners-for-repo`, outside this repository.
- Neither the install directory nor the npm self-installer cache is reused across runs; the runner's `_temp` cleanup reclaims both around each job.
