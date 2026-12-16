---
id: SUP-012
title: Never weaken pnpm minimumReleaseAge with minimumReleaseAgeExclude
domain: superman
rules: true
files: ["package.json", "pnpm-workspace.yaml", "pnpm-workspace.yml", ".npmrc", "**/.npmrc"]
---

Source: docs/adr/0022-tool-pin-upgrades-respect-minimum-release-age.md

## Context

pnpm enforces `minimumReleaseAge` (24 hours) over the lockfile so newly published package releases age before frozen installs admit them. Adding `minimumReleaseAgeExclude` (or `minimum-release-age-exclude`) weakens that supply-chain policy for every install instead of selecting an aged release or waiting out the 24-hour window (ADR 0022).

## Decision

No repository manifest or pnpm configuration (`package.json`, `pnpm-workspace.yaml`, `pnpm-workspace.yml`, or `.npmrc`) may declare `minimumReleaseAgeExclude` or `minimum-release-age-exclude`.

## Do's and Don'ts

- Do pick the newest release older than 24 hours, or hold the upgrade PR until the 24-hour window passes.
- Don't add `minimumReleaseAgeExclude` or `minimum-release-age-exclude` in `package.json`, `pnpm-workspace.yaml`, `pnpm-workspace.yml`, or `.npmrc`.

## Consequences

### Positive

- Supply-chain release-age enforcement cannot be bypassed quietly through package or pnpm configuration.

### Negative

- An urgent upgrade to a brand-new release must wait for the 24-hour release-age window.

### Risks

- Release-age timestamps themselves live on the external registry, so the 24-hour selection/hold rule remains enforced by pnpm during install and Gate 1 review rather than offline by this rule.

## Compliance and Enforcement

Rule `no-release-age-exclude` inspects `package.json` (JSON keys), `pnpm-workspace.yaml`/`pnpm-workspace.yml` (non-comment YAML keys), and `.npmrc` files (non-comment settings) and fails on any `minimumReleaseAgeExclude` or `minimum-release-age-exclude` entry.

## References

- docs/adr/0022-tool-pin-upgrades-respect-minimum-release-age.md
- docs/adr/0004-no-waivers.md
