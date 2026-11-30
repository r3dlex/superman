---
id: SUP-010
title: Workflows install pnpm under the runner's own temporary directory
domain: superman
rules: true
files: [".github/workflows/*.yml", ".github/workflows/*.yaml"]
---

Source: docs/adr/0019-per-runner-pnpm-install.md

## Context

`pnpm/action-setup` installs pnpm into its `dest` input, which defaults to `~/setup-pnpm`. Self-hosted runners that run as one host user share that home. On 2026-11-29 one runner's job reinstalled `~/setup-pnpm` while another runner's job was spawning the pnpm inside it, and the nightly failed with `ENOENT`. A home-relative directory of the workflow's own is shared the same way.

## Decision

Every `pnpm/action-setup` step in `.github/workflows/` sets `dest:` to `${{ runner.temp }}` or a directory under it. The runner owns that directory and empties it at the start and end of every job.

## Do's and Don'ts

- Do set `dest: ${{ runner.temp }}/setup-pnpm` under the step's `with:`, or another directory under `${{ runner.temp }}`.
- Don't leave `dest` out: the default `~/setup-pnpm` is shared.
- Don't install under `~` or under a fixed host path, and don't follow `${{ runner.temp }}` with a `..` segment or another expression that can lead out of it.

## Consequences

### Positive

- A job's pnpm cannot be replaced by another job that runs on the same host at the same time.

### Negative

- Every job downloads pnpm again.

### Risks

- The rule reads `pnpm/action-setup` steps in this repository's workflows only. A local composite action or a reusable workflow that wraps it is not inspected, and neither is another installer that defaults to a shared directory.

## Compliance and Enforcement

Rule `per-runner-pnpm-install` reads each scoped workflow as YAML and reports every `pnpm/action-setup` step, its owner and name matched in any case, whose `with.dest` is missing, is not a string, does not start at `${{ runner.temp }}`, or follows it with a `..` segment or a further expression. It is active from its introduction: `ci.yml` and `deno-candidate.yml` both install pnpm.

## References

- docs/adr/0019-per-runner-pnpm-install.md
- docs/adr/0015-preferred-self-hosted-ci-with-hosted-exceptions.md
- .scratch/superman-v0/gate1-preparation.md, "Post-merge decisions — 2026-11-29", decisions 31 and 33
