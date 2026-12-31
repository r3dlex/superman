# Issue tracker: Local Markdown

Tickets and specs for this repo live as markdown files in `.scratch/`.

## Conventions

- One feature per directory: `.scratch/<feature-slug>/`
- The spec is `.scratch/<feature-slug>/spec.md`
- Tickets are one file each at `.scratch/<feature-slug>/issues/<NN>-<slug>.md`, numbered from `01`, never a single combined tickets file
- Each ticket carries `**Blocked by:**`, `**Status:**` and `**Kind:**` lines near the top. `Kind` is `behavior`, `refactor`, `knowledge` or `regression-test`, and `Status` is `blocked`, `ready-for-agent`, `resolved` or `post-v0` (no other value): it agrees with the readiness its `Blocked by:` line computes, where a blocker counts once it has merged, and `resolved` takes effect when its PR merges (spec §5.3)
- A ticket is claimed with `superman claim <ticket>` (spec §5.2), never by a `Status:` edit
- Comments and conversation history append to the bottom of the file under a `## Comments` heading

## Tracker files change through PRs

A `spec/<slug>` PR may change any file under `.scratch/<slug>/`. A `ticket/<slug>-<nn>` PR changes only its own ticket's `Status:` line, or, when the base holds no ticket `<nn>`, adds its own brought ticket with `Kind: behavior` or `Kind: refactor` (spec §5.4). A `Kind: regression-test` ticket is Gate-1-declared and test-only; its ticket PR follows the boundary and mutation-evidence rule in spec §5.4. [WORKFLOW.md](../../WORKFLOW.md) holds the flow for each.

## When a skill says "publish to the issue tracker"

Create a new file under `.scratch/<feature-slug>/` (creating the directory if needed), in the PR kind above that may add it.

## When a skill says "fetch the relevant ticket"

Read the file at the referenced path. The user will normally pass the path or the ticket number directly.

## Wayfinding operations

Used by `/wayfinder`. The **map** is a file with one **child** file per question. Questions live in `questions/`, never in `issues/`, so they stay out of the ticket paths G8 reads even after the effort gains a spec.

- **Map**: `.scratch/<effort>/map.md` (the Notes / Decisions-so-far / Fog body).
- **Child question**: `.scratch/<effort>/questions/NN-<slug>.md`, numbered from `01`, with the question in the body. A `Type:` line records the question type (`research`/`prototype`/`grilling`/`task`); a `Status:` line records `claimed`/`resolved`.
- **Blocking**: a `Blocked by: NN, NN` line near the top. A question is unblocked when every file it lists is `resolved`.
- **Frontier**: scan `.scratch/<effort>/questions/` for files that are open, unblocked, and unclaimed; first by number wins.
- **Claim a question**: set its `Status: claimed` and save before any work. This marks a question, not a ticket: tickets are claimed as the conventions above say.
- **Resolve**: append the answer under an `## Answer` heading, set `Status: resolved`, then append a context pointer (gist + link) to the map's Decisions-so-far in `map.md`.
