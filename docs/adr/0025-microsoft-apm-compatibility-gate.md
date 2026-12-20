---
Status: accepted
---

# Microsoft APM compatibility uses a metadata-only manifest and lock, not a second tree

André asked Superman to support Microsoft APM as a project layout with a committed lock and required gate. APM's package-type rules preserve the Portable Agent Plugin classification of a repository that has a root `plugin.json` only when `apm.yml` is metadata-only and no `.apm/` directory or dependency block exists; adding those makes APM's own layout win. APM's `apm.lock.yaml` also describes a consumer's resolved dependencies and deployed file hashes, while this repository's canonical **Lock** hashes the overlay and tool pins. Superman therefore keeps the root `plugin.json` and `skills/` tree canonical, commits a metadata-only `apm.yml` (name, version synced from the canonical release version, description, author, license) and the APM-produced `apm.lock.yaml`, commits no `.apm/` tree and no deployed harness copies, and adds required Gate G14. G14 runs frozen install, audit, compile-drift and pack/manifest checks with a pinned APM CLI and a fixture consumer-install probe covering Claude Code, Codex, OpenCode and GitHub Copilot CLI; it must produce non-vacuous evidence rather than passing on an empty dependency graph.

## Considered Options

- An APM-first `.apm/` package layout with generated root skills and committed `.claude/skills`/`.agents/skills` deployments: rejected because it duplicates or generates the canonical skill tree, conflicts with the one-tree decisions in ADRs 0006/0016, and flips APM's package classification away from Portable Agent Plugin.
- Treating `apm.yml` and `apm.lock.yaml` as the version or release source of truth: rejected because the APM lock is consumer-side and the repository has one canonical release version and Lock.
- Treating APM as optional metadata with no required gate: rejected because André wants the lock and gate enforced in this repository.

## Consequences

- Changing the manifest into an APM-layout package (adding dependencies or `.apm/`) would change how APM consumers install Superman and is a reviewed Gate 1 policy change, not an incidental edit.
- The pinned APM version, any protected-policy adoption of the metadata-only manifest/lock, the required metadata-only Archgate rule and gate activation are protected-path work with the named follow-up spec PR `spec/superman-v0-apm-g14` after ticket 82 adds `apm.yml` and `apm.lock.yaml`; a missing, wrong-version or stale tool/lock fails the gate instead of reporting `n/a`.
- APM's consumer lock gives APM consumers their own drift and pin checks; it does not replace Superman's **Lock**, release provenance, or tag authority.
