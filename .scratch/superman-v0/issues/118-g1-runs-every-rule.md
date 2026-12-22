# 118: G1 runs every Archgate rule outside `pre-commit`

**What to build:** Today G1 can pass on a pull request without running a rule that the merged tree breaks. Archgate skips an ADR when no changed file matches its `files` globs, and G1 lets Archgate find the changed files itself. After this ticket `gate ci`, `gate nightly` and `gate pre-pr` run every rule of every Archgate ADR, and G1 fails when the rules of an ADR did not run (spec §5.4, *Every rule runs*). `gate pre-commit` keeps `archgate check --staged`.

**Blocked by:** none

**Status:** ready-for-agent

**Kind:** behavior

**Protected-path follow-up:** None.

Citations name `main` at `58648649`, because in this ticket's own PR G8 checks a citation without a commit against the changed tree. The code is `runG1Archgate` and `evaluateArchgateReport` in `58648649:src/gates/directGates.ts:201-289`.

1. **Nothing counts as changed.** G1 starts `archgate check --base HEAD --strict --verbose --output json`. `gate ci` and `gate nightly` refuse a tree that differs from `HEAD`, so Archgate finds no changed file, and then it runs every rule. `--verbose` puts the rules that passed into the report; point 3 needs them.
2. **An owned snapshot stays without a repository.** `gate pre-pr` gives G1 a folder that has no Git directory, and there Archgate runs every rule. Its Git can still find another repository: above the folder, when the temporary folder lies inside a checkout, or through a Git variable of the caller. So G1 sets `GIT_CEILING_DIRECTORIES` to the parent of the folder it reads, and passes on no variable of the caller that starts with `GIT_`. It leaves the user's Git configuration files in use: when a checkout belongs to another owner and only `safe.directory` in those files allows it, Archgate without them also reads the files Git ignores. `sanitizeChildToolEnv` replaces these files and therefore does not fit here. Configuration that the caller gives only through variables, such as `GIT_CONFIG_COUNT`, no longer reaches Archgate. In such a checkout Archgate then also reads the ignored files, and G1 can fail for them.
3. **G1 fails when an ADR did not run.** It takes every ADR in `.archgate/adrs/*.md` of the folder it reads, except those that declare `rules: false`, and looks for its id as `adrId` in the report's `results`. If one is missing, the result is `fail` with the kind `incomplete-report` and the reason `G1: archgate did not run the rules of <ids>`. Quotes around the id, a comment after either value and `True` or `False` do not matter, because Archgate reads them the same way. If G1 finds no id, it names the file instead and fails. An ADR that declares `rules: true` while its rules file holds no rule fails too, because it checks nothing. The checks that exist today come first and keep their reasons.
4. **The receipt says how many rules ran:** `evidence.rulesRun`, the report's `total`, beside `evidence.unarmed` when there is one. The receipt schema already allows it.

The scope reason in `58648649:src/gates/gateScopes.ts:205` ends with "the full check runs". That is not true in `gate ci` today and will be true with this ticket, so the text stays.

**Why this ticket exists:** a rule that runs sees every file in its globs, so a pull request that breaks a rule in a file it changes is caught today. Two kinds of pull request get through `gate ci`:

- **Case 1:** it adds or tightens a rule and changes no file in the rule's globs, while the code on `main` breaks the rule. `spec/superman-v0-module-boundaries` will be such a PR: it adds `SUP-013` over `src/**/*.ts` and may not change `src/`.
- **Case 2:** it changes only a why ADR in `docs/adr/` that an Archgate ADR names as its source. `GEN-001` reads that record, but its globs cover `.archgate/adrs/*.md` only.

After that, the next pull request that changes a file in the globs fails for something it did not do. With this ticket the PR that brings the violation fails itself. On 2026-12-22 all 24 rules passed on each of the 40 newest commits of `main`, so `main` breaks no rule today.

**What was tried (2026-12-22):** the real `gate ci --gate G1`, with a pull-request event and a merge commit, and `gate pre-pr --gate G1`, in a scratch clone of `58648649` with Archgate 0.63.0. Case 1 adds a 25th rule. Every row but the last holds a violation, so exit 0 is wrong there.

| Run | Today | Points 1 to 4 |
|---|---|---|
| `gate ci`, case 1 | exit 0, 4 rules | exit 1, 25 rules |
| `gate ci`, case 2 | exit 0, 2 rules | exit 1, 24 rules |
| `gate ci`, case 1, with an untracked file that exists only while Archgate runs | exit 0, 4 rules | exit 1, 2 rules, refused by point 3 |
| `gate pre-pr`, case 1, `TMPDIR` in an ignored folder of the checkout | exit 0, 4 rules | exit 1, 25 rules |
| `gate pre-pr`, case 1, the caller sets `GIT_DIR` to the checkout | exit 0, 7 rules | exit 1, 25 rules |
| `gate pre-pr`, case 1 | exit 1, 25 rules | exit 1, 25 rules |
| `gate ci`, a PR that changes only the README | exit 0, 2 rules | exit 0, 24 rules, `rulesRun: 24` |

No point covers for another. With `--base HEAD` alone, the `pre-pr` run in the ignored folder ran all 25 rules, saw no file and passed; point 3 cannot notice that, and `GIT_CEILING_DIRECTORIES` prevents it. With points 1 and 2 alone, the third row still passed, with 2 rules.

**Tried and not chosen:**

- A base that does not exist: Archgate then runs every rule, but only because it swallows Git's error.
- Every tracked file as an argument, as the evaluator before superman did it: with 0.63.0 Archgate narrows this form too (4 rules in case 1).
- `"baseBranch": "HEAD"` in `.archgate/config.json`: works here, but not in another repository that uses superman.

**Tests on the trial:** with points 1 to 4 applied, 210 of 212 tests in 12 test files around the gates pass, and so does the type check. The two that fail expect today's command line: `58648649:test/changeAware.gateScopes.test.ts:347` and `58648649:test/changeAware.passReuse.test.ts:100`. No test had to change for point 3, because the stand-ins for Archgate run in fixtures without an ADR. The forms of `id` and `rules` in point 3 were tried with the real Archgate, except a missing id.

**Scope boundary:** `src/gates/directGates.ts` and tests. The rules, `.archgate/config.json`, `src/gates/gateScopes.ts`, `src/exec.ts`, `src/toolEnv.ts` and `gate pre-commit` do not change. No protected path changes. One sentence in `58648649:.scratch/comment-policy/spec.md:150` goes out of date with this ticket: that G1 passes no `--base`, so that the configured base branch decides whether a run narrows. The next PR for that spec corrects it.

**Order:** before ticket 70, which splits `src/gates/directGates.ts` and has to keep G1's results as they are, and before `spec/superman-v0-module-boundaries`. Ticket 72 does not touch `src/gates/directGates.ts`; it changes other lines of `test/changeAware.gateScopes.test.ts`. Ticket 111 changes one import in `src/gates/directGates.ts`; whichever merges second rebases. [Ticket 115](115-tool-environment-from-a-list.md) builds the environment of the same call from a list. Whichever of the two merges second adapts: superman still sets `GIT_CEILING_DIRECTORIES`, and the caller's `GIT_` variables still stay out.

**Until this ticket merges:** `gate pre-pr --gate G1` runs every rule when `TMPDIR` lies outside every checkout and the caller sets no Git variable. A PR that changes `.archgate/` or `docs/adr/` should show that run in its description.

**Where the tests enter:** at `runG1Archgate`, the exported function that holds the fault, on a small fixture repository with the real pinned Archgate. Two more tests run the whole stage through `runStageGate`, as `test/gate.runner.test.ts` does, because a stage chooses the folder that G1 reads. All of them stand in a new `test/gate.archgateRules.process.test.ts`. The tests with a stand-in for Archgate join `test/gate.directGates.test.ts`.

- [ ] Red-first tests at `runG1Archgate` in a checkout whose `origin/main` is the parent of `HEAD`. Each is red on base because G1 passes:
  - case 1: the commit adds an ADR with a rule that a file of the parent commit breaks;
  - case 2: the commit changes only a file that a rule reads and that the ADR's globs do not cover.
- [ ] Red-first tests at `runG1Archgate` in a copy of that tree without a Git directory: once the copy lies in an ignored folder of the checkout, and once the caller's `GIT_DIR` names the checkout. Both fail with the rule's violation, not with point 3's reason.
- [ ] Red-first tests through `runStageGate` with a violation of case 1: stage `ci` with a pull-request event and a merge commit, and stage `pre-pr` with `TMPDIR` in an ignored folder of the checkout.
- [ ] A pull request that breaks no rule still passes with the real Archgate, and `evidence.rulesRun` is the number of rules in the fixture.
- [ ] With a stand-in for Archgate, a passing report that lacks one ADR gives point 3's kind and reason and names that ADR alone. An ADR with `rules: false` is not asked for. The other forms in point 3, and an ADR without an id, each have a case.
- [ ] A recording stand-in shows that Archgate gets no `GIT_` variable of the caller, that `GIT_CEILING_DIRECTORIES` is the parent of the folder G1 reads, and that superman sets no other `GIT_` variable.
- [ ] `evidence.rulesRun` and `evidence.unarmed` stand side by side when a rule is declared unarmed.
- [ ] The two tests that expect today's command line get the new one and keep every other assertion. No other existing test changes.
- [ ] `gate pre-commit` still starts `archgate check --staged` as before, and its tests pass unchanged.
- [ ] After the push, `evidence.rulesRun` in the receipt of each CI leg equals the number of rules in the checkout, and the PR's description says so.
- [ ] Zero new prose comments are introduced (G13 passes cleanly) and no protected path is modified.
- [ ] `superman gate pre-commit` passes cleanly.
