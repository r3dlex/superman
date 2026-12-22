# 116: `merge-ready` accepts a coverage inventory that a spec PR retires

**Milestone:** M7e (architecture restructuring)

**What to build:** Let `superman merge-ready` accept that a spec PR removes a coverage inventory together with every file it covers. Today it reads the inventories from `.superman/ci/coverage.json` at the base commit and demands each of them in every bootstrap receipt (`58648649:src/mergeReady/coverageReplay.ts:146-151`). Step C (`spec/superman-v0-deno-bootstrap-retire-activate`) deletes the Deno copy of the gates in `.superman/deno-bootstrap/` (*the twin*) and its `deno` inventory, so `merge-ready` would refuse it on every run. The base is read on purpose: a PR must not drop an inventory to hide lower coverage. The rule therefore accepts a missing inventory only when nothing is left to measure (spec §9.2, condition 4).

An inventory that the base declares may be missing from the receipts only if all of these hold:

1. The PR is spec-kind.
2. The head contains the current base: the merge base of the two is the base commit.
3. `.superman/ci/coverage.json` at the head is valid and no longer declares the inventory. It is read from the forge, not from the receipt.
4. No entry of the head's Git tree, symbolic links included, matches the base's patterns for that inventory. Only paths are compared. The base's `exclude` list does not count here, so an excluded file such as a test also keeps the inventory alive. The listing is complete, not truncated.
5. The head's `exclude` list has no entry that the base's list lacks, however many it drops. Otherwise the PR could move a file to a new path and exclude it there.

If one fails, `merge-ready` keeps today's reason, `coverage omitted declared inventory <name>`, and adds one line that names the inventory and the failed condition.

**Blocked by:** None

**Status:** ready-for-agent

**Kind:** behavior

**Protected-path follow-up:** None.

**Why its own ticket:** Step C is a spec PR and may not change `src/`. Ticket 72 changes the gates, not `merge-ready`, and is already large.

**Order:** it must merge before Step C, which waits for it, because `merge-ready` runs from an unmodified checkout of `main`. It shares no source file with tickets 72, 108 and 109 and can run before, after or beside them. Ticket 111 changes imports in the same files; the PR that merges second rebases.

- [ ] **Red step.** One test at the seam of `runMergeReady` is red on `main` and green with this change: a spec PR deletes every file of the `deno` inventory, its declaration and the `exclude` entries that Step C drops, the receipts name only `node` and `product`, and `merge-ready` exits 0 with no reason. On `main` it exits 1 with `coverage omitted declared inventory deno`.
- [ ] **Each condition has its own refusal test**, which differs from the accepted case in that one point and expects exit 1 and the new line:
  - the branch is a `ticket/*` branch, and in a second case a `chore/*` branch;
  - the base has a commit that the head does not contain;
  - the head's `coverage.json` still declares the inventory, is absent, or is invalid;
  - one covered file is left, one covered `*.test.ts` file is left, or one symbolic link is left at a covered path;
  - the tree listing is truncated;
  - the head's `exclude` drops the same entries and has one new one.
- [ ] **One retired inventory excuses only itself.** If the receipts also lack `product`, `merge-ready` still refuses `product`. An inventory under a new name is still `undeclared`.
- [ ] **One decision for the PR.** It is made once and holds for all legs, not per receipt. A leg that still reports the inventory is judged by the base's floors, as today. Two tests let one leg report `deno` while the others do not: `merge-ready` exits 0, and exits 1 if that leg is below a floor.
- [ ] **The floors still come from the base** for every inventory that is left.
- [ ] **No extra forge call in the normal case.** If no declared inventory is missing, `merge-ready` makes the same calls as before. A failed call for the merge base, the policy or the tree is a tool failure, as for the other protected policies, never an acceptance.
- [ ] The assertions at `58648649:test/merge-ready.identities.test.ts:3219-3369` stay unchanged. If the fixture needs a route for the new calls, only the fixture gains it.
- [ ] No protected path changes, and no file gains a prose comment.

**Scope:** a new module under `src/mergeReady/` that makes the decision, `src/merge-ready.ts`, `src/mergeReady/{coverageReplay,executionIdentities,policyLoader,qualityAccounting}.ts`, and `test/merge-ready.identities.test.ts` or a new test file beside it. The parser is `parseCoverageInventoryPolicy` and the matcher `matchesAny`; no second one is written.

**Not in this ticket:**

- **Which files an inventory holds.** `merge-ready` compares names and floors, not files. A spec PR can therefore take code out of the measurement in at least four ways, and this ticket closes none of them:
  - It keeps the declaration, excludes the whole folder and reports the inventory with no files. `merge-ready` accepts that today, and `58648649:test/merge-ready.identities.test.ts:3238` pins that an inventory may be reported with no files.
  - It works in two PRs: the first moves a file and excludes it at its new path, the second retires the inventory with no new `exclude` entry.
  - It moves a file to a path that the base already excludes, such as `*.test.ts`.
  - It leaves code where the patterns do not see it: in a file with another extension, such as `exec.TS`, or in a submodule or a linked folder. G4 refuses links and submodules on protected paths, but not elsewhere.

  Today's collector refuses the first two, because it accepts one fixed `exclude` list, but it lies under `.superman/`, so the same spec PR may change it. After Step C the collector of ticket 72 refuses them ([architecture-restructuring.md](../architecture-restructuring.md) §9.1, choices 13 and 26), and it lies under `src/`, which a spec PR may not change. That holds only as long as CI runs this collector: a spec PR may still change `.github/workflows/ci.yml`. The last two stay open, at least in part.
- **Adding an inventory**, which `merge-ready` also refuses (`reported undeclared inventory`). Undoing Step C would run into it. No planned PR adds one.
- **The pinned digests of the runtime manifests** (`58648649:src/mergeReady/runtimeIdentity.ts:351-354`). Step C leaves these four files where they are, so their digests do not change ([architecture-restructuring.md](../architecture-restructuring.md) §9.1, choice 3).

Start with the red test, then add the conditions one by one, each with its refusal test first.
