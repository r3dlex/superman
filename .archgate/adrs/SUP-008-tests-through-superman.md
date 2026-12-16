---
id: SUP-008
title: CI runs tests and change-scoped gates only through superman, and keeps the nightly full run
domain: superman
rules: true
files: [".github/workflows/*.yml", ".github/workflows/*.yaml"]
---

Source: docs/adr/0010-affected-analysis-and-change-aware-ci.md

## Context

With affected analysis (ADR 0010), `superman gate` decides which targets a PR tests, records that choice in the receipt, and counts misses against the nightly full run. A workflow step that calls a test runner, Stryker, jscpd, Biome, knip or `archgate check` directly would run outside that record: its scope is not in the receipt, it can't be audited, and it could quietly replace a gate. Dropping or narrowing the nightly full run would remove the oracle that misses are measured against.

## Decision

Once any workflow's executable `run:` block calls `superman gate` (including `src/main.ts gate`), workflows run tests and the change-scoped gates only through `superman gate`. Whenever a workflow uses `--affected`, a scheduled workflow must run `superman gate nightly` (or a GitHub Actions expression selecting `'nightly'`, such as `src/main.ts gate ${{ ... && 'nightly' || 'ci' }}`) without `--affected`, and that workflow may not switch jobs or steps off with `if: false`.

## Do's and Don'ts

- Do call `superman gate ci [--affected]`, `superman gate nightly` and `superman gate pre-pr`, and put tool commands in `superman.config.json` gate argv.
- Do keep typecheck steps (`tsc`/`tsrs --noEmit`) governed by SUP-006 rather than this rule.
- Don't call `vitest`, `jest`, `stryker`, `jscpd`, `knip`, `biome check|ci|lint|format`, `archgate check`, `mix test`, `mix muex`, `cargo test`, `cargo nextest`, `dotnet test`, `pytest`, `cabal test`, `stack test`, `go test`, `npm|pnpm|yarn|bun test`, `nx affected|run-many`, `moon run|ci` or `turbo run` in a workflow step.
- Don't call `deno test`, `deno lint`, `deno fmt`, `deno coverage` or `deno task` in a workflow step. `deno test` is the counterpart of the banned `vitest`/`jest` runners; `deno lint` and `deno fmt` are the `biome lint|format` counterparts; `deno coverage` is a coverage gate invocation, and this repository's gates include coverage (G5/G6); and `deno task` is listed because a task is the indirection SUP-008 exists to catch. The Deno typecheck (`deno check`) is not listed: this rule keeps the typecheck out of its scope, as it does for `tsc`/`tsrs`, and leaves it to SUP-006. A benchmark run (`deno bench`) is not listed either: it is neither a test nor a gate.
- Don't pass `--affected` to `superman gate nightly`, and don't disable the nightly job.

## Consequences

### Positive

- Every test that CI runs is in a receipt with its affected-target reason, so `audit` can measure misses.
- A ticket can't weaken a gate by adding a raw step, because workflows are protected and this rule is checked at Gate 1.

### Negative

- Repos that adopt superman must move existing raw test steps into gate config in their adoption PR.

### Risks

- The check is text-based. A runner hidden behind a wrapper script name is not caught; SUP-003 (no `*.sh`/`*.py`) and the "no `package.json` scripts in workflows" rule (§17) narrow that gap.

## Compliance and Enforcement

- `tests-only-through-superman`: once any workflow's executable `run:` lines invoke `superman gate` or `src/main.ts gate`, no executable `run:` line invokes a listed tool directly. Non-executable metadata lines such as step `name:` values do not trigger adoption or count as gate invocations.
- `nightly-full-run`: recognizes both direct `superman gate nightly` / `src/main.ts gate nightly` and GitHub Actions stage-selection expressions selecting `'nightly'` (such as `src/main.ts gate ${{ ... && 'nightly' || 'ci' }}`) on executable `run:` lines. When an executable `run:` line uses `--affected`, some workflow must declare a YAML `schedule:` trigger and run the nightly gate; the nightly gate line never carries `--affected`; and any workflow that runs the nightly gate has no `if: false` job or step.

The listed tools include the Deno runtime: `deno test`, `deno lint`, `deno fmt`, `deno coverage` and `deno task`. `deno test` is the counterpart of the banned `vitest`/`jest` runners; `deno lint` and `deno fmt` are the `biome lint|format` counterparts; `deno coverage` is a coverage gate invocation, and this repository's gates include coverage (G5/G6); and `deno task` is listed because a task is the indirection SUP-008 exists to catch, so the workflow step is rejected rather than only its resolved command. The Deno typecheck is not listed, exactly as `tsc`/`tsrs` are not: the typecheck stays with SUP-006. A benchmark run is not listed either: it is neither a test nor a gate.

Active on `.github/workflows/ci.yml`, which invokes `src/main.ts gate` for both pull-request CI and scheduled/dispatched nightly runs.

## References

- docs/adr/0010-affected-analysis-and-change-aware-ci.md
- docs/adr/0011-remote-gate-cache-security.md
- spec §5.4, §8, §17, Amendment 3
