# 07: Biome plugin marks comments in the editor

**What to build:** superman ships a Biome plugin that marks every comment in a TypeScript or JavaScript file, in the editor and in `biome check`, at a severity that leaves G10 passing. A maintainer adds it to the repository's Biome config. It complements G13 and is no part of its verdict: G13 neither runs Biome nor reads the plugin's output, and the plugin knows neither the baselines nor the directive list, so it marks tool directives too (spec *The Biome plugin*, *What the plugin does not show* and *The plugin's seam*; stories 40 and 41). `research.md`, section 11, holds what was tested.

**Blocked by:** spec/tool-pins-2026-12

**Status:** ready-for-agent

**Kind:** behavior

**Protected-path follow-up:** A spec-kind PR adds the plugin to this repository's Biome config (`biome.json`) and records it in `.superman/release/manifest.json` (under protected `.superman/release/**`).

- [ ] On a fixture repository with the plugin enabled, the real pinned Biome marks a line comment, a block comment and a documentation comment, in a TypeScript file, a JSX file and a declaration file, each at its position. It marks nothing in a file without comments.
- [ ] `//` inside a string, a template literal and a regular-expression literal is not marked.
- [ ] `biome check` exits 0 on a file the plugin marks, and `superman gate pre-commit` passes G10 on it.
- [ ] The plugin's message names where a comment's meaning goes instead.
- [ ] The plugin source lives at its release-tree path in the repository so the protected-path follow-up can register it in `.superman/release/manifest.json` and `biome.json`.
- [ ] The fixtures fail when the pinned Biome cannot load the plugin or reports none of the fixture's comments, so that a Biome pin bump re-proves the plugin.
- [ ] **VERIFY** in an editor that each comment is marked as it is typed, and record what was seen in the PR.

Start with one line comment, read from the real pinned Biome's diagnostics.
