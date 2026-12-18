---
Status: accepted
---

# One release version, canonical in the root Agent Plugins manifest, bumped inside each PR

Superman ships one product through several package forms: the CLI, Claude Code and Codex plugins, the portable Agent Plugins package, GitHub Copilot CLI, APM metadata, the overlay Lock and npm/npx CLI packages. André chose one repo-wide Semantic Versioning release version shared by every form, starting at `0.1.0`, rather than independent per-package versions, and made the root Agent Plugins 1.1.0 `plugin.json` its sole source. A PR declares `Version-Bump: major|minor|patch|none` and a rationale in its body; the authoring agent changes the canonical version and every derived field in the same PR to exactly the next step from the PR's base (`none` changes nothing), the gate checks the delta and lockstep fields, and `merge-ready` binds the declaration into its receipt so the approver validates the class on the exact head. Merge triggers automatic release; no separate bump PR or post-merge bot version commit exists. Strict SemVer applies without a pre-1.0 special case: incompatible public-contract changes bump major from `0.1.0` to `1.0.0`, backward-compatible capabilities bump minor, compatible fixes or shipped metadata bump patch, and internal-only changes that do not ship are `none`.

Adopting root Agent Plugins 1.1.0 `plugin.json` makes it Codex's primary manifest ahead of `.codex-plugin/plugin.json`; Codex install, discovery, precedence and version are therefore re-verified on the release fixture instead of assumed. The same canonical manifest and `skills/` tree, plus the `.github/plugin/marketplace.json` repo catalog, make GitHub Copilot CLI the fourth supported Harness; other Copilot surfaces remain unclaimed until separately verified.

## Considered Options

- Independent CLI, plugin, APM and npm versions: rejected because consumers and one release provenance would have to reconcile several versions for one tree and tag.
- A dedicated release/bump PR or a post-merge bot commit to `main`: rejected because one adds manual release choreography and the other writes an unreviewed commit to a protected `main`.
- Declaring only the bump class in the PR and computing the version after merge: rejected for the same unreviewed-main reason and because repo-root manifests would lag the released tag.
- Keeping the historical no-root-manifest Codex route, or adding Copilot CLI without a repo catalog: rejected because Codex root-manifest precedence and Copilot CLI installation need one portable package root backed by live re-verification.
- Claiming every Copilot surface at once: rejected because only GitHub Copilot CLI has a verified plugin route; VS Code Copilot, Copilot app and cloud coding agent remain unclaimed.

## Consequences

- A CLI-only or skill-only change bumps the shared version too; one tag and provenance chain cover all package forms.
- Every consumer-visible PR modifies version fields, so fresh-base updates recompute the step and require re-approval on the new head; the policy must permit those fields as one atomic set in ticket PRs and `chore/skills-*` PRs (`spec §12.3`) without weakening other protected inputs.
- `package.json`, the Lock overlay version, APM metadata, npm platform packages and release archives are derived copies; release assembly and conformance reject a caller-supplied version that disagrees with the canonical manifest.
- Seed `0.1.0` is released only after the reviewed release activation; if no version bump lands before activation, the first tag is `v0.1.0`, otherwise the canonical version on `main` at activation is first.
