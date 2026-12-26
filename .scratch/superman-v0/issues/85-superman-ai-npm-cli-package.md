# 85: `superman-ai` npm CLI package assembly

**Milestone:** M10d

**What to build:** Build the npm/npx distribution artifact set for the compiled CLI from the exact verified Deno release outputs, without redefining the product as a Node launcher or fetching binaries at install/run time. `superman-ai` becomes the thin public launcher package (`bin: superman`) and platform-specific optional packages (`superman-ai-darwin-arm64`, `superman-ai-linux-x64`, `superman-ai-linux-arm64`) carry the compiled `superman` binaries and canonical assets, all versioned from the canonical release version. The assembly is tested with local `npm pack`/install fixtures (no registry access, no install scripts, no runtime downloads) and produces package contents/provenance metadata that the release publisher can publish through npm OIDC trusted publishing; this ticket grants no publication authority.

**Blocked by:** 80, 81, spec/superman-v0-npm-launcher-sup002

**Status:** resolved

**Kind:** behavior

**Before this ticket:** `spec/superman-v0-npm-launcher-sup002` adds the narrow Decision-56-style AST-reconciled `node:child_process` string-literal allowance on `src/templates/npmLauncher.ts` only in `.archgate/adrs/SUP-002-exec-boundary.rules.ts` (ADR 0027) and authorizes this ticket to add the matching string-literal-only `templates/npmLauncher.ts` mirror allowance in `test/exec.test.ts` (`spawnHostFindings`) while keeping executable/non-relative module imports, dynamic `import(...)`, `import.meta`, loader/runtime globals, comments, interpolations, `Deno.(Command|run|spawn)`, `shell: true`, shell executables, blanket permissions, and every other `src/` file (including `src/templates/runtime.ts`) strictly forbidden.

**Protected-path follow-up:** `spec/superman-v0-npm-package-adopt` — after implementation/fixtures, adopt the reviewed publishable `package.json` launcher identity/publish fields (omitted `private`, `author`, `publishConfig`, `bin`, `exports`, `files` and `engines.node`, keeping `optionalDependencies` and `peerDependencies` omitted on root `package.json` while binding the three lockstep `superman-ai-*` platform `optionalDependencies` in `.superman/release/manifest.json` `npmPackages.launcher.optionalDependencies` for the assembled `superman-ai` tarball manifest), release allowlist/protected-field entries and npm artifact rules (`SUP-017`) for the reviewed npm channel. Publication workflow/OIDC/trusted-publisher authority and activation stay with amended ticket 11's `spec/superman-v0-release` follow-up.

- [ ] The npm launcher package exposes one `superman` bin entry that resolves the matching platform optional package from the released/declared optional dependency and executes the compiled binary with its canonical assets; unsupported platform, missing/mismatched platform package and incompatible Node/npm invocation fail with a clear nonzero error and no runtime download or fallback install.
- [ ] The three platform packages contain only their verified compiled binary and allowlisted canonical assets, use the canonical release version in lockstep, declare no install/lifecycle scripts, and are assembled deterministically from the release artifacts rather than copied from development sources or embedding tests/dev dependencies/secrets.
- [ ] Local fixture tests perform `npm pack` and local package installation/execution of launcher plus platform tarballs (no registry/network) and prove `--version`/basic CLI parity with the release binary, version lockstep rejection, invalid platform/package selection failure, absence of scripts/downloads and deterministic content manifests; unit/process tests use the existing release/package assembly seam.
- [ ] Package assembly records source/binary/asset/version identities and refuses stale or mismatched release inputs; no publish token, trusted-publisher credential, registry write or GitHub release upload is added by this ticket.
- [ ] Applicable quality gates, behavior replay, Archgate checks and zero-prose-comment rules pass without changing protected policy; the named follow-up owns publishable manifest/protected-field adoption.
