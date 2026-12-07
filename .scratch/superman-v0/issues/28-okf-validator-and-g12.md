# 28: General OKF validator and blocking G12

**Milestone:** M7c, IN v0 **(M1 amendment 4)**

**What to build:** Dependency-free built-in `superman wiki check` and G12 under spec §5.8, through the CLI process/receipt seam (§16). Implement general YAML and broader Markdown parsing, not the rejected restricted subset. Validate the pinned OKF shapes/timestamp amendment and explicit Superman link/index/log/budget profile; preserve unknown OKF keys/types. Reuse ticket 13's model for impact, not CodeGraph or a second test-selection graph.

**Blocked by:** 27, 13, spec/superman-v0-vault

**Status:** blocked

**Kind:** behavior

**Protected-path follow-up:** `spec/superman-v0-wiki-gate` (adopted): the reviewed G12 activation contract is recorded in spec §5.4 and §5.8. Activation happens inside ticket 28's PR (carrying its own forge-verified PR-number-keyed log entry) only after whole-contract general YAML/Markdown/timestamp conformance and adversarial fixtures pass through the actual Deno CLI (no partial parser promoted); once activated, G12 blocks fresh on all PR kinds with required checks. Until ticket 28 activates G12, the gate reports `n/a (not installed)` in local runs and is declared `unarmed` per stage and leg in CI — never a claimed passing gate and never an undeclared absence. Protected-path CI/policy/required-check arming remains an explicit activation blocker to sequence with André without relaxing G4.

- [ ] General YAML fixtures cover quoted/flow/block/nested syntax, multiline scalars, comments, tags as safe data and aliases/anchors. Unknown keys/types pass; duplicate/ambiguous keys, cyclic/explosive aliases and executable tags cannot silently parse/execute. No dependency, parser vendoring, regex-only or subset compliance claim.
- [ ] Markdown fixtures cover inline/reference/image links, escapes, nested labels, heading/duplicate/Unicode fragments and code spans/fences/indented examples; wikilinks use exact root IDs, optional extension/alias/fragment and no basename search.
- [ ] ISO timestamp fixtures include explicit Z/offset/fraction and real-date validation for every optional timestamp family, single/list verified forms and usage overrides. Date-only timestamps fail, optional omission passes, log headings stay dates. Expired stale_after warns against an injected clock; it never silently renews.
- [ ] Broken internal targets/fragments, path escapes/collisions/symlinks, incomplete index, malformed reserved files and byte overflows fail with bounded location/fix output. External URL availability is not a network gate. Indexed log archives remain valid concepts within page budgets.
- [ ] Every PR kind requires a newly prepared entry for its forge-verified PR number; old entries/fake future merge metadata do not satisfy it. Pre-commit needs no number; release/main contexts do not invent a new PR. No-promotion outcomes are legitimate.
- [ ] Every run inventories/indexes/checks budgets; changed content plus inbound/fragment dependents is validated using base/head for renames/deletions. Unknown history/impact/policy forces full; code-only changes still check the current PR log. Nightly is uncached full, and no gate-result cache supplies G12.
- [ ] Receipt records pins/profile/policy, clock, PR identity, actual scan/closure/fallback/warnings/failures. Full and affected fixtures produce equivalent failure outcomes; CLI exits 0/1/2 as declared.
- [ ] General parser/profile/adversarial conformance executes through the actual Deno CLI under its reviewed launch/config/capability profile, with runtime/source/asset identities in evidence. Node-only imports are narrower evidence and cannot stand in for Deno execution. No JSR `@std`, vendored parser or replacement quality tool is introduced.

Start with a valid nontrivial YAML alias/Markdown-reference page and an unchanged page whose target heading was renamed; the latter must fail even in affected mode.
