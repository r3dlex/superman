# 23: G13 refuses a tracked symlink inside its scope

**What to build:** A tracked symlink can no longer carry prose comments past G13. G13 fails, naming the symlink's path, for every tracked symlink at a path it would scan as a regular file, at every stage that runs G13, staged runs included (spec *Scope*, *This repository under G13*; story 1). At `0afa701c` G13 reads regular files only, modes `100644` and `100755`: a full run passes over any other tracked mode, and a staged run skips it (`src/gates/commentGate.ts`). So a tracked `src/x.ts` that links to a file holding prose comments passes G13 at pre-pr and at pre-commit. The Archgate count rule that arming retires read the file at every scoped path with no mode check (`.archgate/adrs/SUP-011-no-prose-comments.rules.ts`). G4 refuses a symlink only on protected and knowledge paths (`src/gates/pathPolicy.ts`), so a ticket PR may add one under `src/` or `test/`. `main` tracks no symlink at `0afa701c`. The ticket waits for `spec/comment-policy-g13-arm` because the limit exists in this repository only once arming retires the count rule, which reads through a link.

**Blocked by:** spec/comment-policy-g13-arm

**Status:** ready-for-agent

**Kind:** behavior

**Protected-path follow-up:** None.

- [ ] On a fixture repository that declares G13 and tracks a symlink `src/linked.ts`, `superman gate pre-pr` fails G13, and the finding names `src/linked.ts` as a tracked symlink.
- [ ] With such a symlink staged, `superman gate pre-commit` fails G13 and names its path.
- [ ] `superman gate ci` and `superman gate nightly` fail G13 for the same symlink through the same full evaluation as pre-pr.
- [ ] The finding does not depend on the link's target: a link to a file without prose comments, a link to a path outside the repository and a dangling link all fail alike, and G13 reads no file through a link.
- [ ] G13's result is unchanged by a tracked symlink in each of these cases:
  - the baseline file's exclude patterns place its path outside the scope;
  - no comment source claims its extension;
  - protected config declares its language `n/a`.
- [ ] Regular tracked files are scanned and counted as before, and every existing G13 test passes unchanged.

Start with the first criterion: one fixture symlink `src/linked.ts` to a regular file that holds one prose comment, through `superman gate pre-pr --gate G13`.
