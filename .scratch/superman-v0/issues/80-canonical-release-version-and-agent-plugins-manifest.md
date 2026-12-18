# 80: Canonical release version and root Agent Plugins manifest

**Milestone:** M10d

**What to build:** Give Superman one repo-wide Semantic Versioning release version, authoritative in a root Agent Plugins 1.1.0 manifest and seeded at `0.1.0`, and make every version-bearing surface derive or validate from it. The root manifest identifies the package and its fixed `skills/` tree for Agent Plugins clients without changing the canonical tree; adopting root Agent Plugins 1.1.0 makes it Codex's primary manifest ahead of `.codex-plugin/plugin.json`, changing Codex precedence and requiring ticket 84's re-verification of install, discovery and version. `superman --version`, the checked-in Claude and Codex manifests, `package.json`, the Lock's overlay version, release assembly and release conformance all report or enforce that same version instead of the current `0.0.0`/`0.1.0` split; release assembly refuses a caller-supplied version that disagrees with the canonical manifest.

**Blocked by:** None

**Status:** ready-for-agent

**Kind:** behavior

**Protected-path follow-up:** `spec/superman-v0-release-version-rule` (shared with ticket 81) — after tickets 80 and 81 merge, adopt the root manifest in the release allowlist and protected-policy inventory; add the SUP-014 Archgate version-lockstep rule with red-before/green-after fixtures for the checked-in manifests and the existing `package.json` version field (ADR 0023), with alignment to ticket 85's publishable package metadata fields following ticket 85's `spec/superman-v0-npm-package-adopt` follow-up; adopt the ticket-PR and `chore/skills-*` atomic version-field protected-policy documentation and protected inventory entries that ticket 81 makes effective in product behavior; and align the release-assembly fixtures that need protected paths. Nothing here changes protected policy or the release workflow.

- [ ] Root `plugin.json` validates against the Agent Plugins 1.1.0 schema, carries the canonical `version: "0.1.0"`, package identity/metadata (`name`, description, author, repository, homepage, license `MIT`, keywords) and no non-schema top-level fields; the root `skills/` tree remains the single canonical flat skill tree.
- [ ] One exported release-version authority reads the root manifest and synchronizes/validates every derived version-bearing input: checked-in Claude and Codex manifests, package metadata, Lock overlay version, the CLI build-time `--version` constant and every rendered release manifest/conformance expectation; no source hardcodes `superman 0.0.0` as an independent expectation.
- [ ] The CLI process surface under real Deno prints `superman 0.1.0\n` for `--version`; unit tests cover parsing, synchronization, mismatch refusal and missing/malformed canonical manifest; release assembly tests prove mismatched caller input fails and release fixtures include and validate the root manifest.
- [ ] A repo-maintainer sync/validation entry point rewrites all currently present derived fields atomically and refuses missing, malformed, divergent or dirty-worktree state; it adds no new product CLI subcommand and does not read a caller repository's `package.json` at runtime.
- [ ] All applicable quality gates, behavior replay, Archgate checks and zero-prose-comment rules pass without editing protected policy inputs; the named protected follow-up is the only path for release-allowlist/protected/rule adoption.
