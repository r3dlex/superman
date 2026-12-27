---
id: SUP-010
title: Workflows install pnpm and checksum-locked tools in isolated runner temp directories
domain: superman
rules: true
files: [".github/workflows/*.yml", ".github/workflows/*.yaml"]
---

Source: docs/adr/0019-per-runner-pnpm-install.md

## Context

`pnpm/action-setup` installs pnpm into its `dest` input, which defaults to `~/setup-pnpm`, and spawns `npm`, whose cache defaults to `~/.npm`. Self-hosted runners that run as one host user share that home: on 2026-11-29 one runner's job reinstalled `~/setup-pnpm` while another runner's job was spawning the pnpm inside it, failing the nightly with `ENOENT`, and on 2026-12-08 both shared `_work/_temp` collisions (`ENOTEMPTY`) and root-owned or contended `~/.npm/_cacache` (`EACCES` on `r3dlex-linux-arm64-1`) failed `pnpm/action-setup` with self-installer exit 243. Likewise, checksum-locked tool-provisioning steps (`superman-deno`, `superman-denort`, `superman-archgate`, `superman-trivy`) writing to static subdirectories under `RUNNER_TEMP` collide on hosts sharing one `_work` root whenever concurrent jobs — including `bootstrap` and `g6-slow` within the same workflow run — download, verify, extract, or execute those binaries at the same time.

## Decision

1. Every `pnpm/action-setup` step in `.github/workflows/` sets BOTH `with.dest` and `env.npm_config_cache` to a non-empty, non-`.` / non-`..` subdirectory under `${{ runner.temp }}` ending in `-${{ github.run_id }}-${{ github.run_attempt }}` (including the job slug in `ci.yml`, e.g. `setup-pnpm-bootstrap-${{ github.run_id }}-${{ github.run_attempt }}` and `npm-cache-bootstrap-${{ github.run_id }}-${{ github.run_attempt }}`).
2. Every checksum-locked tool-provisioning `run` step in `.github/workflows/` — identified after stripping JS `/* ... */` / `//` comments and shell `#` comments whenever (a) `run` or an effective `step.env` / referenced `job.env` / referenced `workflow.env` value matches `superman-(deno|denort|archgate|trivy)`, or (b) `run` references `.superman/ci/tool-assets.json` or `superman-${var}` (where `var` is a JS/shell identifier `[A-Za-z_][A-Za-z0-9_]*`, excluding GitHub Actions `${{ ... }}` expressions) alongside a provisioning/temp indicator (`RUNNER_TEMP`, `runner.temp`, `GITHUB_PATH`, `GITHUB_ENV`, `fetch(`, `mkdir`/`mkdirSync`, `writeFileSync`, `extract-zip`, or `tar`) — isolates its install directory into a job-, run- and attempt-unique subdirectory under `RUNNER_TEMP`:
   - either via `join` / `resolve` with `process.env.RUNNER_TEMP` (or bracket notation `process.env['RUNNER_TEMP']` / `process.env["RUNNER_TEMP"]`) and a template literal ending in `-<job>-${process.env.GITHUB_RUN_ID}-${process.env.GITHUB_RUN_ATTEMPT}`, paired with fail-closed `if (!process.env.<VAR>) throw`/`process.exit` guards for `RUNNER_TEMP`, `GITHUB_RUN_ID`, and `GITHUB_RUN_ATTEMPT` (never joined by `&&`),
   - or via a referenced `step.env` / `job.env` / `workflow.env` path under `${{ runner.temp }}` ending in `-<job>-${{ github.run_id }}-${{ github.run_attempt }}` without duplicate case-insensitive keys.

## Do's and Don'ts

- Do set `with.dest` to `${{ runner.temp }}/setup-pnpm-<job>-${{ github.run_id }}-${{ github.run_attempt }}` and `env.npm_config_cache` to `${{ runner.temp }}/npm-cache-<job>-${{ github.run_id }}-${{ github.run_attempt }}` on every `pnpm/action-setup` step.
- Do isolate checksum-locked tool installs in `ci.yml` with the job slug, `GITHUB_RUN_ID`, and `GITHUB_RUN_ATTEMPT` under `process.env.RUNNER_TEMP` (e.g. `` join(process.env.RUNNER_TEMP, `superman-deno-bootstrap-${process.env.GITHUB_RUN_ID}-${process.env.GITHUB_RUN_ATTEMPT}`) ``, `` join(process.env.RUNNER_TEMP, `superman-${tool}-bootstrap-${process.env.GITHUB_RUN_ID}-${process.env.GITHUB_RUN_ATTEMPT}`) ``, and `-g6-slow-` in `g6-slow`), failing closed if `RUNNER_TEMP`, `GITHUB_RUN_ID`, or `GITHUB_RUN_ATTEMPT` is missing.
- Don't leave `with.dest` or `env.npm_config_cache` out: defaults (`~/setup-pnpm` and `~/.npm`) are shared across runners of the host user and exposed to root-owned `~/.npm` `EACCES`.
- Don't write checksum-locked tools to static `RUNNER_TEMP` directories (`superman-deno`, `superman-denort`, `superman-archgate`, `superman-trivy`, `superman-${tool}`), omit or copy-paste the wrong job slug across jobs, omit fail-closed guards on `RUNNER_TEMP` / `GITHUB_RUN_ID` / `GITHUB_RUN_ATTEMPT`, write inline runner-temp paths in `run` (`$RUNNER_TEMP/...`, `"$RUNNER_TEMP"/...`, `${RUNNER_TEMP:-...}/...`, `${process.env.RUNNER_TEMP}/...`, `${{ runner.temp }}/...`, `process.env.RUNNER_TEMP + ...`), define duplicate case-insensitive tool-dir env keys, or install outside `RUNNER_TEMP`.
- Don't use bare `${{ runner.temp }}`, a static directory like `${{ runner.temp }}/setup-pnpm`, a partial/reversed/duplicate run suffix, backslashes, trailing slashes, `.` or `..` segments, multiline expressions, duplicate case-insensitive keys (`dest`/`DEST`, `npm_config_cache`/`NPM_CONFIG_CACHE`), or arbitrary expressions.

## Consequences

### Positive

- A job's pnpm install, npm self-installer cache, and checksum-locked `deno` / `denort` / `archgate` / `trivy` installs cannot collide with another job on the same host (including shared `_work` roots and intra-run `bootstrap` vs `g6-slow`) or fail on root-owned `~/.npm`, and Node tool-install scripts fail closed instead of interpolating missing env vars.

### Negative

- Every job downloads and extracts pnpm and checksum-locked tools into fresh per-job, per-run, per-attempt temporary directories.

### Risks

- The rules inspect `pnpm/action-setup` and checksum-locked tool-provisioning steps in this repository's workflows only. A local composite action, a reusable workflow that wraps them, or an unrelated installer that defaults to a shared directory is outside their scope.

## Compliance and Enforcement

- Rule `per-runner-pnpm-install` reads each scoped workflow as YAML and reports every `pnpm/action-setup` step (its owner and name matched in any case) whose `with.dest` or `env.npm_config_cache` (each matched case-insensitively, refusing duplicate case-insensitive keys) is missing, is not a string, or is not a non-empty, non-`.` / non-`..` subdirectory under `${{ runner.temp }}` ending in `-${{ github.run_id }}-${{ github.run_attempt }}` with only horizontal whitespace inside expressions (refusing static paths, bare `${{ runner.temp }}`, partial/reversed/duplicate or arbitrary expressions, traversal segments, backslashes, trailing slashes, and multiline expressions).
- Rule `per-runner-tool-install` reads each scoped workflow as YAML, strips JS `/* ... */` / unquoted `//` comments and shell `#` comments from `step.run` while preserving quoted strings, collects effective `step.env` plus referenced `job.env` and `workflow.env` entries (with exact-key inner overrides and case-insensitive collision tracking), and inspects every step matching `superman-(deno|denort|archgate|trivy)` in `run` or effective env values, OR matching `.superman/ci/tool-assets.json` / `superman-${ident}` alongside a provisioning/temp indicator (`RUNNER_TEMP`, `runner.temp`, `GITHUB_PATH`, `GITHUB_ENV`, `fetch(`, `mkdir`/`mkdirSync`, `writeFileSync`, `extract-zip`, `tar`). It rejects:
  1. `join` / `resolve` calls on `process.env.RUNNER_TEMP` (dot or bracket notation) whose target argument is not a traversal-free template literal ending in `-<job>-${process.env.GITHUB_RUN_ID}-${process.env.GITHUB_RUN_ATTEMPT}`;
  2. Node `join` / `resolve` tool installs lacking fail-closed `if (!process.env.<VAR>) throw`/`process.exit` guards (without `&&`) for `RUNNER_TEMP`, `GITHUB_RUN_ID`, and `GITHUB_RUN_ATTEMPT`;
  3. inline runner-temp paths in `run` (`$RUNNER_TEMP/...`, `"$RUNNER_TEMP"/...`, `${RUNNER_TEMP}/...`, `"${RUNNER_TEMP}"/...`, `${RUNNER_TEMP:-...}/...`, `${process.env.RUNNER_TEMP}/...`, `${{ runner.temp }}/...`, and `process.env.RUNNER_TEMP + ...`);
  4. `step.env` / `job.env` / `workflow.env` tool-dir values matching `superman-(deno|denort|archgate|trivy)` or `${{ runner.temp }}` that are not job-, run- and attempt-unique subdirectories ending in `-<job>-${{ github.run_id }}-${{ github.run_attempt }}`, or duplicate case-insensitive keys across or within env scopes;
  5. matched tool-provisioning steps that record neither an isolated `join`/`resolve` call nor a referenced isolated env path (including `${VAR:?...}`) for the enclosing YAML job ID.
- Both rules are active on `.github/workflows/ci.yml` (`deno-candidate.yml` was retired).

## Amendment 2026-12-26 — Step C retires the twin; the job-scoped `superman-deno-bootstrap` slug is unchanged

`spec/superman-v0-deno-bootstrap-retire-activate` (Step C) deletes the `.superman/deno-bootstrap/` twin, and this record keeps its `superman-deno-bootstrap` install-slug example unchanged: the slug is job-scoped (`superman-<tool>-<job>-<run_id>-<attempt>`, tool `deno`, job `bootstrap`) and names the `bootstrap` job's Deno install directory under `RUNNER_TEMP` in `ci.yml`, not the retired twin. Step C repoints the coverage step to `src/main.ts gate coverage` and renames no install directory. See the same-date amendment of docs/adr/0019-per-runner-pnpm-install.md.

## References

- docs/adr/0019-per-runner-pnpm-install.md
- docs/adr/0015-preferred-self-hosted-ci-with-hosted-exceptions.md
- .scratch/superman-v0/gate1-preparation.md, "Post-merge decisions — 2026-11-29", decisions 31 and 33
