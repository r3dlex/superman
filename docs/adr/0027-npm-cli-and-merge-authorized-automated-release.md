---
Status: accepted
---

# Reopen npm/npx for the compiled CLI and authorize release from a merged version bump

André chose automated distribution and an npm/npx channel for Superman, reversing the v0 prohibition on npm distribution and the human-only tag authority recorded in ADRs 0006/0016 and spec §12.2. The existing `superman-ai@0.0.0` placeholder is reused without unpublishing: `superman-ai` becomes a thin npm launcher package (`bin: superman`) with platform-specific optional packages for `darwin-arm64`, `linux-x64` and `linux-arm64`, each assembled from the exact verified Deno-compiled release artifacts and carrying the same canonical release version. No install scripts or runtime downloads are introduced, Node is present only because npm/npx hosts the package (not a standalone CLI fallback), and npm publishing uses GitHub Actions OIDC trusted publishing with provenance and no long-lived token. Merging a PR whose approved `Version-Bump:` class is not `none` authorizes a reviewed release workflow to validate the merged revision and PR evidence, run the unprivileged gates/scans/native conformance, create the `vX.Y.Z` tag at that revision, and publish the GitHub Release and npm packages through separately restricted privileged jobs; `none` merges skip release, and failures before publish create neither tag nor release. First pipeline activation and, because the push-triggered workflow is not installed before activation, the one-time human-authorized first release publication at the canonical Release version on `main` at activation (`v0.1.0` if no version bump landed before activation, otherwise that canonical version) remain a reviewed human-gated follow-up after one-time npm/tag-ruleset/runner setup and all release prerequisites; after activation, releases follow the merged-PR trigger. External portal listings remain human submissions.

## Considered Options

- Keeping tags André-only and having him push a tag for every release: rejected because André asked for automated distribution and the merged, approved version-bump PR is the reviewed release authorization.
- A post-merge bot commit writing version bumps to `main`: rejected because `main` has no bypass and an unreviewed commit is not acceptable; the version is already reviewed in the PR.
- A runtime-downloading npm launcher or one fat package containing every platform binary: rejected because runtime downloads break the offline/verified-artifact model and the launcher/platform split keeps each install to one native artifact with no install scripts.
- Automating Anthropic/OpenAI/Copilot directory submissions: rejected because those portals use human accounts, review and external terms, not repository release artifacts.

## Consequences

- ADRs 0006/0016 and spec §12/§12.2's no-npm and human-only tag clauses are superseded for v0; the one-tree, exact-artifact, unprivileged-builder and separate-publisher security requirements remain.
- Public `package.json` fields, release workflow files, npm trusted-publisher ownership evidence, tag-ruleset delegation and first-release activation belong to reviewed protected follow-ups; PRs and unreviewed product code never receive publish or tag authority.
- GitHub release archives and npm packages are built from the same verified release revision and canonical version; npm publication failure never fabricates a GitHub release or skipped gate.
