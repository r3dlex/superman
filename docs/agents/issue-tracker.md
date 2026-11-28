# Issue tracker: Local Markdown

Issues and specs for this repo live as markdown files in `.scratch/`.

## Conventions

- One feature per directory: `.scratch/<feature-slug>/`
- The spec is `.scratch/<feature-slug>/spec.md`
- Implementation issues are one file per ticket at `.scratch/<feature-slug>/issues/<NN>-<slug>.md`, numbered from `01`, never a single combined tickets file
- Each ticket carries `**Blocked by:**`, `**Status:**` and `**Kind:**` lines near the top. `Kind` is `behavior`, `refactor` or `knowledge`. `Status` agrees with the readiness its `Blocked by:` line computes (spec §5.3); the triage role strings it takes are in `triage-labels.md`
- Comments and conversation history append to the bottom of the file under a `## Comments` heading

## Tracker files change through PRs

A `spec/<slug>` PR may change any file under `.scratch/<slug>/`. A `ticket/<slug>-<nn>` PR changes only its own ticket's `Status:` line, or, when the base has no ticket `<nn>`, adds exactly its own ticket file with `Kind: behavior` or `Kind: refactor` (spec §5.4). [WORKFLOW.md](../../WORKFLOW.md) holds the flow for each.

## When a skill says "publish to the issue tracker"

Create a new file under `.scratch/<feature-slug>/` (creating the directory if needed), in the PR kind above that may add it.

## When a skill says "fetch the relevant ticket"

Read the file at the referenced path. The user will normally pass the path or the issue number directly.

## Wayfinding operations

Used by `/wayfinder`. The **map** is a file with one **child** file per ticket.

- **Map**: `.scratch/<effort>/map.md` (the Notes / Decisions-so-far / Fog body).
- **Child ticket**: `.scratch/<effort>/issues/NN-<slug>.md`, numbered from `01`, with the question in the body. A `Type:` line records the ticket type (`research`/`prototype`/`grilling`/`task`); a `Status:` line records `resolved`.
- **Blocking**: a `Blocked by: NN, NN` line near the top. A ticket is unblocked when every file it lists is `resolved`.
- **Frontier**: scan `.scratch/<effort>/issues/` for files that are open, unblocked, and unclaimed; first by number wins.
- **Claim**: `superman claim <ticket>` reserves a ticket across the clone's worktrees (spec §5.2); the `Status:` line records completion only.
- **Resolve**: append the answer under an `## Answer` heading, set `Status: resolved`, then append a context pointer (gist + link) to the map's Decisions-so-far in `map.md`.
