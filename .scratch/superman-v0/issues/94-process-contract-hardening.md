# 94: Harden tracker status vocabulary and PR body enforcement

**What to build:** Make `Status:` use the documented four-value vocabulary (`blocked`, `ready-for-agent`, `resolved`, `post-v0`) only — reject legacy `open` in `next`, `claim` and GC09 derived-readiness checks — and enforce the concise PR body template on both paths that propose a PR: `superman pr open --body-file` refuses a body missing any of `## Summary`, `## Agent's choices for review`, `## Evidence`, `## Merge Danger`, `## Rule conflict` or with an empty required section, and CI G8 fails closed when the GitHub `pull_request` event body omits one. Heading-shaped lines inside fenced code blocks or HTML comments do not satisfy a section, and subheadings inside a section do not end it early.

**Blocked by:** None

**Status:** resolved

**Kind:** behavior

**Protected-path follow-up:** None.

- [x] `next`, `claim` and GC09 reject `Status: open` while still accepting `blocked`, `ready-for-agent`, `resolved` and `post-v0`; no test or ticket fixture depends on `open`.
- [x] `superman pr open <ticket> --body-file <path>` refuses a body missing a required section or whose section is empty before any push or `gh` call, naming every missing section; a complete template body opens normally.
- [x] CI G8 reads the `pull_request` event body and fails closed with the missing section names when any required section is absent or empty; complete sections pass, and fenced headings do not count.
- [x] Local `gate pre-pr` without a pull-request event remains body-independent; a malformed event payload or missing event path fails closed when G8 body checking runs.

## Comments

### Spec §9.3 condition 6 dialog record (AM6–AM21)

- **PR:** #173 (`ticket/superman-v0-94`)
- **Head commit at dialog:** `d8516fabca8c8b12307994e62fdfd3591a8ce908`
- **Agent session role:** the agent session is the only witness of this dialog; `@br4vesirrobin` was notified on PR #173 and can object.

#### Question shown (verbatim)

PR #173 (`ticket/superman-v0-94`, head `d8516fabca8c8b12307994e62fdfd3591a8ce908`, base `6b4f425f`) — spec §9.3 condition 6 sign-off. Do you approve brought Ticket 94 (`.scratch/superman-v0/issues/94-process-contract-hardening.md`, `Kind: behavior`) and accept the full `## Agent's choices for review` list below?

- **One shared validator in `src/prBody.ts`:** `pr open` and G8 use the same level-two required-heading parser; up to three leading spaces, level-one/two heading boundaries including bare `#`/`##`, trailing whitespace and closing hashes only after whitespace, fence character/length closing rules, and fence-aware line-wise HTML comments (an unclosed comment extends to EOF, including malformed `<!-->`/`<!--->` openers); case-insensitive exact section titles and whitespace-only content missing.
- **Default `pr open` without `--body-file` keeps legacy raw-ticket body behavior locally:** enforcement happens in CI G8 for every PR kind using the real pull_request event body; the workflow already requires `--body-file` for composed PR descriptions. Making omission itself a local refusal would change the documented CLI contract, so the legacy path remains a follow-up.
- **G8 fail-closed event handling:** non-pull_request events bypass body validation for local/nightly contexts; missing/unreadable event path or malformed JSON returns a structured G8 failure/receipt; a valid event with missing/null `pull_request` or a missing/non-string body becomes `""` so G8 names all missing sections. Existing CI identity fixtures were given a complete template body; the unscoped CI fixture verifies the complete body reaches scoped G8 as spec-kind `n/a`, while a missing event path returns a structured G8 receipt; malformed and nonexistent event files are unit-tested.
- **Tracker refusal is vocabulary-only, no auto-rewrite:** tickets with `open` become invalid in `next`/`claim`/GC09 rather than being silently treated as eligible; the claim refusal table explicitly covers `Status: open`; no tracked ticket uses `open` on main.
- **Review-response hardening (`20a5d5df`):** tightened required headings to level-two ATX only, made HTML comment handling line-wise and fence-aware (no global regex strip, unclosed comments extend to EOF), allowed CommonMark 1–3-space headings/fences while rejecting four-space fence openers, added structured G8 receipt failures for unreadable/malformed event data, added the explicit `claim` `open` regression case and completed the CI parity fixture body.
- **Mutation-closure hardening (`078f8552`, agent choice):** simplified `src/prBody.ts` heading/fence/comment parsing without regex or mutable index loops so local targeted Stryker on `test/prBody.test.ts` reports 191 mutants, 0 survived, 0 timeout (100% mutation score); tests cover level-one/two boundaries, bare `##`/`#`, 1–3-space fences, tab/closing-hash whitespace, malformed comment openers (`<!-->`, `<!--->`), multiline/unclosed/commented-fence comments, plain fence lines, fenced-only content, G8 stdout, and missing/malformed event files.

#### Options offered (verbatim)

1. `Approve Ticket 94 and accept all choices (Recommended)` — Approve brought Ticket 94 and accept all 6 choices verbatim; I will record this dialog in PR #173's ticket decision record and bot comment mentioning @br4vesirrobin, then re-review/approve/merge when all §9.3 conditions hold.
2. `Reject or request changes` — Keep PR #173 unmerged; tell me what to change or ask me again after revisions.

#### André's selection (verbatim)

- **Selected:** `Approve Ticket 94 and accept all choices (Recommended)`
- **Note:** None.

#### Agent's choices for review (verbatim from PR description)

- **One shared validator in `src/prBody.ts`:** `pr open` and G8 use the same level-two required-heading parser; up to three leading spaces, level-one/two heading boundaries including bare `#`/`##`, trailing whitespace and closing hashes only after whitespace, fence character/length closing rules, and fence-aware line-wise HTML comments (an unclosed comment extends to EOF, including malformed `<!-->`/`<!--->` openers); case-insensitive exact section titles and whitespace-only content missing.
- **Default `pr open` without `--body-file` keeps legacy raw-ticket body behavior locally:** enforcement happens in CI G8 for every PR kind using the real pull_request event body; the workflow already requires `--body-file` for composed PR descriptions. Making omission itself a local refusal would change the documented CLI contract, so the legacy path remains a follow-up.
- **G8 fail-closed event handling:** non-pull_request events bypass body validation for local/nightly contexts; missing/unreadable event path or malformed JSON returns a structured G8 failure/receipt; a valid event with missing/null `pull_request` or a missing/non-string body becomes `""` so G8 names all missing sections. Existing CI identity fixtures were given a complete template body; the unscoped CI fixture verifies the complete body reaches scoped G8 as spec-kind `n/a`, while a missing event path returns a structured G8 receipt; malformed and nonexistent event files are unit-tested.
- **Tracker refusal is vocabulary-only, no auto-rewrite:** tickets with `open` become invalid in `next`/`claim`/GC09 rather than being silently treated as eligible; the claim refusal table explicitly covers `Status: open`; no tracked ticket uses `open` on main.
- **Review-response hardening (`20a5d5df`):** tightened required headings to level-two ATX only, made HTML comment handling line-wise and fence-aware (no global regex strip, unclosed comments extend to EOF), allowed CommonMark 1–3-space headings/fences while rejecting four-space fence openers, added structured G8 receipt failures for unreadable/malformed event data, added the explicit `claim` `open` regression case and completed the CI parity fixture body.
- **Mutation-closure hardening (`078f8552`, agent choice):** simplified `src/prBody.ts` heading/fence/comment parsing without regex or mutable index loops so local targeted Stryker on `test/prBody.test.ts` reports 191 mutants, 0 survived, 0 timeout (100% mutation score); tests cover level-one/two boundaries, bare `##`/`#`, 1–3-space fences, tab/closing-hash whitespace, malformed comment openers (`<!-->`, `<!--->`), multiline/unclosed/commented-fence comments, plain fence lines, fenced-only content, G8 stdout, and missing/malformed event files.

