# 01: G13 counts YAML and JSON prose comments

**What to build:** A repository whose protected config declares G13 gets a new gate in `superman gate`. G13 reads every tracked YAML, JSON and JSONC file inside the scope with superman's own scanner and fails when one holds a prose comment. It judges staged files at pre-commit and the whole repository at pre-pr, ci and nightly, and every receipt carries G13's own outcome. The baseline file supplies the scope patterns here; the directive list and the recorded counts arrive with tickets 02 and 03, so every file's baseline is zero. A repository that does not declare G13 does not run it and never reports it as a pass (spec *Policy, shared by both mechanisms* and *Gate G13 and the Biome plugin*; stories 4, 7, 13, 15 and 42).

**Blocked by:** spec/comment-policy-archgate-rule, spec/superman-v0-comment-gate

**Status:** resolved

**Kind:** behavior

**Protected-path follow-up:** `spec/comment-policy-g13-arm` declares G13 for this repository after tickets 01 to 06. Until then this repository does not run it.

- [ ] On a fixture repository that declares G13, `superman gate pre-pr` fails when a tracked YAML file holds a `#` comment, and when a tracked JSON or JSONC file holds a line or block comment. The finding names the file, the line of each prose comment and where its meaning goes instead.
- [ ] A `#` inside a quoted scalar or a block scalar and a `//` inside a JSON string are no comments, and the same repository passes with them.
- [ ] YAML or JSON that the scanner cannot reconcile fails G13 and names the file.
- [ ] A file that the baseline file's patterns place outside the scope is not read. A missing or malformed baseline file fails G13.
- [ ] `superman gate pre-commit` judges only the staged files, by their staged content.
- [ ] The receipt of every stage that runs G13 carries its outcome as its own gate line. A repository that does not declare G13 reports no pass for it.
- [ ] The closed gate-id sets hold G13, and every existing fixture of G1 to G12 passes unchanged.

Start with the YAML comment fixture through `superman gate pre-pr`, read from the receipt.
