---
id: SUP-010
title: Workflows install pnpm under the runner's own temporary directory
domain: superman
rules: true
files: [".github/workflows/*.yml", ".github/workflows/*.yaml"]
---

Source: docs/adr/0019-per-runner-pnpm-install.md

## Context

`pnpm/action-setup` installs pnpm into its `dest` input, which defaults to `~/setup-pnpm`, and spawns `npm`, whose cache defaults to `~/.npm`. Self-hosted runners that run as one host user share that home: on 2026-11-29 one runner's job reinstalled `~/setup-pnpm` while another runner's job was spawning the pnpm inside it, failing the nightly with `ENOENT`, and on 2026-12-08 both shared `_work/_temp` collisions (`ENOTEMPTY`) and root-owned or contended `~/.npm/_cacache` (`EACCES` on `r3dlex-linux-arm64-1`) failed `pnpm/action-setup` with self-installer exit 243. A home-relative or static temporary directory collides the same way across concurrent jobs and intra-run jobs (`bootstrap` vs `g6-slow`).

## Decision

Every `pnpm/action-setup` step in `.github/workflows/` sets BOTH `with.dest` and `env.npm_config_cache` to a non-empty, non-`.` / non-`..` subdirectory under `${{ runner.temp }}` ending in `-${{ github.run_id }}-${{ github.run_attempt }}` (including the job slug in `ci.yml`, e.g. `setup-pnpm-bootstrap-${{ github.run_id }}-${{ github.run_attempt }}` and `npm-cache-bootstrap-${{ github.run_id }}-${{ github.run_attempt }}`). That keeps concurrent jobs on hosts sharing one `_work` root, intra-run jobs, and runners sharing a host home off each other's install and npm cache.

## Do's and Don'ts

- Do set `with.dest` to `${{ runner.temp }}/setup-pnpm-<job>-${{ github.run_id }}-${{ github.run_attempt }}` and `env.npm_config_cache` to `${{ runner.temp }}/npm-cache-<job>-${{ github.run_id }}-${{ github.run_attempt }}` on every `pnpm/action-setup` step.
- Don't leave `with.dest` or `env.npm_config_cache` out: defaults (`~/setup-pnpm` and `~/.npm`) are shared across runners of the host user and exposed to root-owned `~/.npm` `EACCES`.
- Don't use bare `${{ runner.temp }}`, a static directory like `${{ runner.temp }}/setup-pnpm`, a partial/reversed/duplicate run suffix, backslashes, trailing slashes, `.` or `..` segments, multiline expressions, duplicate case-insensitive keys (`dest`/`DEST`, `npm_config_cache`/`NPM_CONFIG_CACHE`), or any expression other than `runner.temp`, `github.run_id`, and `github.run_attempt`.

## Consequences

### Positive

- A job's pnpm install and npm self-installer cache cannot collide with another job on the same host (including shared `_work` roots and intra-run `bootstrap` vs `g6-slow`) or fail on root-owned `~/.npm`.

### Negative

- Every job downloads pnpm into a fresh install directory and fresh npm cache.

### Risks

- The rule reads `pnpm/action-setup` steps in this repository's workflows only. A local composite action or a reusable workflow that wraps it is not inspected, and neither is another installer that defaults to a shared directory.

## Compliance and Enforcement

Rule `per-runner-pnpm-install` reads each scoped workflow as YAML and reports every `pnpm/action-setup` step (its owner and name matched in any case) whose `with.dest` or `env.npm_config_cache` (each matched case-insensitively, refusing duplicate case-insensitive keys) is missing, is not a string, or is not a non-empty, non-`.` / non-`..` subdirectory under `${{ runner.temp }}` ending in `-${{ github.run_id }}-${{ github.run_attempt }}` with only horizontal whitespace inside expressions (refusing static paths, bare `${{ runner.temp }}`, partial/reversed/duplicate or arbitrary expressions, traversal segments, backslashes, trailing slashes, and multiline expressions). It is active on `.github/workflows/ci.yml`, which is the active workflow installing pnpm (`deno-candidate.yml` was retired).

## References

- docs/adr/0019-per-runner-pnpm-install.md
- docs/adr/0015-preferred-self-hosted-ci-with-hosted-exceptions.md
- .scratch/superman-v0/gate1-preparation.md, "Post-merge decisions — 2026-11-29", decisions 31 and 33
