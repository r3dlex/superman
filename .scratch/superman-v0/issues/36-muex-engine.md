# 36: muex engine for Elixir

**Milestone:** M7d **(2026-12-01)**

**What to build:** Elixir G6 through muex, behind ticket 35's seam (spec §5.4 *Mutation engines*: muex's half of rows 2, 4–8 and 11). Before measuring, superman starts muex with the measured run's arguments plus `--verbose` and stops it once muex has printed its counts, before any sandbox, baseline or mutant; for a run whose N is above 0, N + M is the count compared with muex's mutant budget, and a run whose N is 0 contributes no budget count. Line selection runs muex once per owning app with `--since <base>`, `--files` limited to the selected existing files and that app's `--test-paths`; file selection passes whole files, at both revisions when the lane compares base and candidate; whole-scope runs pass the declared apps. muex always runs with `--no-filter --no-optimize --keep-metadata-mutations` and `--fail-at 0`, into a fresh report path the run owns, after a green unmutated control. Its outcomes map onto G6's classes: `equivalent` stays undetected until a reviewed disposition resolves it, and only an `invalid` that muex attributes to the mutant's own compile error is a compiler-rejected mutant. Acceptance that needs a live lx run belongs to the lx-A/B/C spec PR; the in-repo fixtures are this ticket's acceptance.

**Blocked by:** 35, 16

**Status:** blocked

**Kind:** behavior

**Protected-path follow-up:** `spec/superman-v0-engine-ci` provisions the pinned Elixir/OTP toolchain on the Linux-arm64 leg and adds muex's real-tool process test.

- [ ] Fixtures replay JSON reports recorded once by hand from real muex at its pin (0.13.1 unless a newer pin is reviewed), with that version recorded. Each of `killed`, `survived`, `timeout`, `equivalent`, compile-error `invalid`, every other `invalid` and `no_coverage` lands in the class spec §5.4 names (written test-first).
- [ ] In a two-app umbrella fixture, a change to one existing file of app `web` plus a new file runs muex for `web` only, with `--since <base>`, the changed file as `--files` and `web`'s test directory as `--test-paths`; the new file is never passed to muex's line selection. A recorded multi-line mutation shows which edits the single-reported-line rule selects.
- [ ] A lane that compares base and candidate runs muex at both revisions over the same whole files, without `--since`. A whole-scope run covers every declared app through `--app` or explicit `--files` and `--test-paths` lists, and never passes a directory glob that matches no file.
- [ ] Every run carries `--no-filter --no-optimize --keep-metadata-mutations` and `--fail-at 0`, after any declared option. muex's allowlist holds operator, concurrency and timeout flags (`--mutators`, `--preset`, `--concurrency`, `--timeout`); a declared `--optimize`, `--files`, `--since`, `--deadline-minutes`, `--max-mutations` or `--coverage-guided` fails G6 before muex starts, and a declared `--preset` or `--mutators` appears in the receipt as a declared omission.
- [ ] Before measuring, superman runs muex with the measured run's arguments plus `--verbose`, reads `Found M equivalent mutant(s)` and `Testing N mutation(s)` from recorded output, and stops muex there, so the recording's sandbox, baseline and mutant output never appears. Output with no `Testing` line counts N as 0, and output without the `Found` line fails the count. A count of zero is an empty selection with no measured run. When N > 0, the measured run's report must hold exactly N + M results, so a missing, stale or `partial` report, or one with any other count, fails G6. muex's exit code alone never passes G6.
- [ ] A count whose N is 0 starts no measured run, whatever M is (decision E20). From recorded output with `Found 3 equivalent mutant(s)` and no `Testing` line, the 3 equivalents still block on changed lines until a reviewed disposition resolves them. A recorded fixture proves where their identities (spec §5.4 *Mutation engines* row 8) come from before muex activates; without that source the selection fails as missing evidence. Such a selection never goes to `g6-slow (muex)`.
- [ ] muex's entry declares `normalLane` (`budget`, `p95TargetSeconds`, `hardSeconds`). When at least one of its runs has N above 0, a muex count, summed over its runs with N above 0, over that budget fails only muex's sub-result as `slow-lane-required`, which `g6-slow (muex)` measures on the Linux-arm64 leg (spec §5.4 *Mutation engines* row 11). A run whose N is 0 contributes no budget count; its equivalents block by disposition.
- [ ] In a plain (non-umbrella) mix fixture with a test that already fails, superman's own unmutated control refuses the run, so no mutant reads as killed. An umbrella relies on muex's baseline, and a red baseline invalidates the measurement.
- [ ] The installed version is read from `mix.lock`; a mismatch with the lock fails G6, and `init` renders no separate muex download.
- [ ] The adapter supplies row 8's identity from the report: the file, the line, the mutator and the description.

Start with the recorded report of a two-app umbrella and its outcome mapping, then the line selection.
