# 120: Superman ends its tools when it is stopped

**What to build:** Today the tools of a gate run on when superman is stopped, by Ctrl-C or by the end of a CI job. Superman starts them in process groups of their own, handles no signal, and is the only one that would have ended them at their deadline. After this ticket superman ends every tool it started when it gets SIGINT, SIGTERM or SIGHUP, cleans up as after a failed run, and exits with 130, 143 or 129 (spec §5.2 and §5.10, *A stopped superman stops its tools*).

**Blocked by:** none

**Status:** ready-for-agent

**Kind:** behavior

**Protected-path follow-up:** `spec/superman-v0-cancelled-job-survivors-activate` puts `exec` in front of `env -i` in the steps of `.github/workflows/ci.yml` that start superman, makes `.superman/ci/ci-workflow.test.ts` demand it, and tries it on a real runner (below).

Citations name `main` at `fd9f5480`, because in this ticket's own PR G8 checks a citation without a commit against the changed tree. Those of the amendment of 2026-12-23 name `78182946`, the commit of ticket 24 (PR #227). Every tool is started by `run` in `fd9f5480:src/exec.ts:198-303`.

1. **Superman listens.** Before it runs a command, `src/main.ts` asks `src/exec.ts` to listen for SIGINT, SIGTERM and SIGHUP. A listener switches off the default, which ends the process at once, so superman has to exit by itself (points 4 and 5).
2. **The first signal ends the tools.** `run` keeps a list of the calls that are still open. On the first signal superman sends SIGTERM to the process group of each child that `runOwned` started, and to each other child itself. After 3 seconds it sends SIGKILL the same way for every call that has not returned. A further signal, whichever of the three it is, does that at once.
   - SIGTERM comes first because superman does not know every group: pnpm 12.29.0 starts Stryker in a group of its own, passes SIGTERM on to it, and waits for its end. Stryker then puts back the files it changed.
   - A call can stay open after the process that superman started has ended, because pnpm's second process and the tool run on and hold the output. The group still gets the SIGKILL.
3. **A signal fails every open and every later call.** A call that was open when the signal came returns `status` null, the error code `ECANCELED` and a message that names the signal, whatever the child's own exit code is: a tool may end with 0 on SIGTERM without having done its work. After the signal `run` starts nothing and returns the same. One second after the SIGKILL `run` also returns it for a call that something still holds open, such as a process that a tool has put into a session of its own.
   - `init` reads a failed answer of Git as "no other hook manager" (`fd9f5480:src/commands/init.ts:357-382`) and would then write its files where it has to refuse. So it asks for the signal directly before its first write (`:531`) and writes nothing after one.
   - G4 reads a failed answer of Git as "the file is not there" (`fd9f5480:src/gates/pathPolicy.ts:295`, `fd9f5480:src/gates/protectedFields.ts:207-216`) and can then find nothing to refuse. G8 and G9 begin with the same checks. When one of the three runs alone with `--gate`, no later call has to fail. So `src/gates/gateRunner.ts` asks for the signal directly before it builds the receipt (`fd9f5480:src/gates/gateRunner.ts:1078`). After a signal the receipt's verdict is `fail`, whatever the gates found, and stdout does not say that the gate passed.
   - The other commands that write, push or claim need no check. `claim`, `pr open`, `skills sync`, `skills lock`, `comments record`, `merge-ready` and `gate slow-merge` refuse at the failed call, before their first write. `wiki check` and `gate pre-commit` ask Git once more directly before the receipt, and so write none. A signal during the last probe of `doctor` lists codegraph as unarmed in its receipt; the rest of that receipt is true. This was read, not tried.
4. **The clean-up runs, then superman exits.** The first signal does not end superman itself. The open calls return, the gates end as failed, G6 puts back Stryker's files as after a timeout, and superman's temporary folders go. Then `src/main.ts` writes `superman: stopped by <signal>` to stderr, as its last line, and exits with 130, 143 or 129, whatever the command's own result is. If two different signals come, the first one decides.
5. **Superman waits for itself one second at most.** One second after the last open call has returned, or after the signal if none was open, superman writes that line and exits, whatever it still waits for. `next`, `claim`, `pr open` and `doctor` can wait for GitHub without a time limit (`fd9f5480:src/identity.ts:57-60`), and nothing else would end them. The limit cannot cut off the clean-up, which uses synchronous file operations only. It is a limit and not an exit at once, because at the signal a gate may be between two tools, with files still to put back.
6. **Generated workflows hand the step to superman.** The shell of a workflow step does not pass a signal on, and the runner signals only that shell. So `src/templates/ci.ts` writes `run: exec superman …` in every step that starts superman. With `exec` superman takes the place of the shell.
   - **(2026-12-23)** At `78182946` there are nine such steps: `superman doctor` (`78182946:src/templates/ci.ts:741`), six gates (`:776`, `:818`, `:929`, `:1151`, `:1153`, `:1173`), `superman cache publish` (`:1086`) and `superman wiki check --full` (`:1117`). Ticket 24 added three of them: `gate ci --affected` (`:1151`), `cache publish` and `wiki check`.
   - **(2026-12-23)** `cache publish` starts no tool, so by point 5 superman ends one second after the signal. Each cache entry and the safety ledger is an upload of its own. If one is missing then, a later run checks more, not less: it has no cache hit there, or runs in full without the cache (spec §8.5). This was read, not tried.
   - **(2026-12-23)** The generated rule GEN-002, which came with ticket 24 too, judges a gate command behind `exec` like the same command without it. The two patterns with which it finds a gate command (`78182946:src/templates/gen002.ts:63-65`) expect superman at the start of the command. With `exec` in the steps and these patterns unchanged, a repository that `init` has just set up fails its own G1: the rule does not find the scheduled `superman gate nightly`.
     - **This makes a check refuse less** (spec §9.3, condition 6). *Old value:* GEN-002 refuses a workflow that uses `--affected` and whose only scheduled `superman gate nightly` starts with `exec`. Where another step calls a gate without `exec`, it also refuses a gate command behind `exec` whose arguments name a tool that the rule lists, for example `--mutation-engine stryker`. *New value:* both pass if they pass without `exec`. In the other direction the rule refuses more: behind `exec` it also finds `--affected` on the nightly gate, a disabled nightly gate, and a test runner beside the gates.
     - The rule finds commands and does not follow their order, so a workflow can pass although its nightly gate never runs. That is so today, for example with `exit 0` before the gate, and with *New value* it also holds for a nightly gate behind `exec`. One form is useless only because of `exec`: a single step that starts something else with `exec` first, for example another gate, and the nightly gate after it. The first `exec` ends the shell. That is acceptable: the rule already accepts this step when the nightly gate has no `exec`, and `init` writes each gate into a step of its own. Whoever wants to close this does so in `nightly-full-run` in `src/templates/gen002.ts`, for all these forms together and in a ticket of its own.

So superman is gone 5 seconds after the first signal at the latest, plus the time of the clean-up. A runner of GitHub Actions sends SIGINT, 7.5 seconds later SIGTERM and 2.5 seconds later SIGKILL ([`ProcessInvoker.cs`, v2.338.2](https://github.com/actions/runner/blob/v2.338.2/src/Runner.Sdk/ProcessInvoker.cs)).

**What a stopped gate reports:** the last line on stderr always names the signal. A gate's own reason names it only where the gate quotes the tool's error: G6 does, G2 and G5 do not. `gate pre-commit` writes no receipt and prints only `gate pre-commit: cannot resolve the receipt directory` before the last line, because it asks Git for that folder at its end (`fd9f5480:src/gates/preCommit.ts:237`), and point 3 refuses the call. §5.2 has the exception for it. `gate pre-pr` and `gate ci` know the folder before their tools start, so they do write a receipt, and by point 3 its verdict is `fail`. Its `exitCode` stays 1, because the schema allows only 0, 1 and 2 (`fd9f5480:schema/receipt.v1.json:51`).

**Why this ticket exists:** in this repository a new push cancels the job of the push before it (`fd9f5480:.github/workflows/ci.yml:15`), and a job that reaches its time limit is cancelled the same way. Stryker with eight workers then competes with the next job on the same machine, until superman's own deadline ends it. In the nightly run of 2026-12-22 that took almost eight minutes; the runner's log lists superman, pnpm, Stryker and its workers as still alive at the end of the job. The runner ends such leftovers only when their environment holds its variable `RUNNER_TRACKING_ID`, and `env -i` removes it on purpose. After Ctrl-C superman is gone at once, so the tools run until they are done, without a deadline, and a stopped `gate pre-pr` leaves its temporary copy of the tree behind, 66 MB here.

**What was tried (2026-12-22):** on macOS with Deno 2.9.9, pnpm 12.29.0 and Stryker 10.1.1. Each row is the real gate with `--gate G6` in a scratch clone of `main` with a small change in `src/glob.ts`, stopped while Stryker worked. "Cancel" means the runner's three signals, sent to the step's shell alone. The prototype has all six points; the two runs of `gate ci` with it left out point 6, because three tests that name today's lines (below) then fail and end Stryker's first run.

| Run | Code | What is left |
|---|---|---|
| `gate pre-pr`, Ctrl-C | today | pnpm, Stryker and its workers run on; superman is gone; its temporary copy stays |
| `gate ci`, cancel, step as today | today | superman, pnpm, Stryker and its workers run on; 481 files in the checkout stay changed or new |
| `gate pre-pr`, cancel, step with `exec` | today | pnpm, Stryker and its workers run on; superman is gone |
| `gate pre-pr`, Ctrl-C | prototype | nothing after about a second; the temporary copy is gone; exit 130; the receipt says `fail` and names SIGINT |
| `gate ci`, cancel, step with `exec` | prototype | nothing after about a second; no file stays changed; exit 130; the receipt says the same |
| the same, with a second SIGINT after 0.1 s | prototype | the same |

The third row is worse than today: superman is gone, and with it the deadline. That is why this ticket comes first and the workflow second.

The same prototype with small stand-in tools, one signal to superman alone:

| Case | Superman ends after |
|---|---|
| `gate pre-commit`; the tool ends with 0 on SIGTERM; SIGINT, SIGTERM or SIGHUP | 0.1 s, with 130, 143 or 129 |
| the tool ignores SIGTERM, started directly or by `pnpm exec` | about 3 s |
| the tool ignores SIGTERM; a second signal after 0.5 s | at once |
| the tool leaves a process in a session of its own that holds the output | 4 s; after 1.3 s with a second signal at 0.3 s |
| `next` waits for a GitHub that never answers | 1.0 s |

In every case the tool and its child were gone, except the process in a session of its own. `init` in a repository with another hook manager, stopped while Git answers, wrote 18 files with this prototype, and none with a check before its first write. `gate pre-pr --gate G4` on a ticket branch that changes a protected field, stopped at 40 moments of its run, wrote a receipt that says `pass` 10 times with this prototype, `--gate G8` 6 times. `--gate G9` did it on a spec branch whose ratchet is not JSON, stopped while Git reads that file. With a check before the receipt none of these runs did. A stopped `hook pre-commit` with a stand-in for Lefthook left nothing behind and exited with 130, 143 or 129. The whole suite ran with the prototype: 7,307 tests passed, and the three that failed are the ones named in the criterion on the generated workflow. Not tried: the compiled form, Linux and a real runner.

**Tried or weighed, and not chosen:**

- Let the runner clean up: keep `RUNNER_TRACKING_ID` in the environment of every tool. It would also cover a superman that crashes. But it helps only on GitHub's runner, not after Ctrl-C, it adds a variable to every tool's list in ticket 115, and nothing puts Stryker's files back.
- Start the tools in superman's own process group. Ctrl-C would then reach them, the runner's signal still would not, and superman could no longer end one tool with all its children.

**Not covered:**

- Superman itself ended by SIGKILL or a crash. The tools then run on as today, and the next gate in the same checkout still cleans up after Stryker (ticket 97).
- Ctrl-C during `git commit` is such a case. Lefthook 2.3.3 ends its commands with SIGKILL when it is interrupted ([`exec_unix.go`](https://github.com/evilmartians/lefthook/blob/v2.3.3/internal/run/controller/exec/exec_unix.go)), so the superman it started gets no other signal, and its tools run on. The same happens when `superman hook pre-commit` passes a signal on to Lefthook.
- A process that a tool puts into a session of its own and that outlives the tool. Superman does not know it.

**Scope boundary:** `src/exec.ts`, `src/main.ts`, `src/templates/ci.ts`, one check each in `src/commands/init.ts` and `src/gates/gateRunner.ts`, one function in `src/gates/muexEngine.ts`, one check in `src/release/conformance-checks.ts` with its name in `src/release/conformance.ts`, the two patterns for a gate command in `src/templates/gen002.ts` (2026-12-23, point 6), and tests. The timeouts, `runOwned`'s own kill, `sanitizeChildToolEnv` and the generated hook (`fd9f5480:src/templates/runtime.ts:44-56`) do not change.

- `mapExecError` (`fd9f5480:src/gates/muexEngine.ts:1131-1142`) repeats the error codes of `run`. Without the new one the type check fails, and its last line would call a stop an overflow.
- The two places in `src/exec.ts` that ticket 72 anchors a critical case to stay as they are, and each stays the only one of its text: the condition in `sanitizeChildToolEnv`, and the block with `host.kill(-pid, "SIGKILL")` in `runOwned`.
- `.superman/deno-bootstrap/exec.ts` stays unchanged; it retires with ticket 72's follow-up.

**The follow-up, `spec/superman-v0-cancelled-job-survivors-activate`:** every step of `ci.yml` that starts `src/main.ts` begins with `exec env -i`, and the test accepts no other form; today its pattern refuses `exec` (`fd9f5480:.superman/ci/ci-workflow.test.ts:540`). A step that still starts the collector in `.superman/deno-bootstrap/` stays without `exec`, because that collector has no handler. The PR shows one trial on a real runner: a run cancelled while G6 works. The runner's own log has to show that the step ended on SIGINT, and no tool of superman among the processes it finds at the end of the job.

**Order:** any time. Tickets 72 and 115 and `spec/superman-v0-corpus-sharding-activate` do not wait for it. Whoever merges second rebases; new jobs in `ci.yml` come under the follow-up.

**Where the tests enter:** at the real `src/main.ts` under Deno, started as a child process, in `test/gate.process.test.ts`, with that suite's fixture repository and a stand-in tool that starts a child of its own; the cases of `next`, `init` and G4 stand there too. The order of signals, the three times and the refusal are tested at `src/exec.ts` with a stand-in for the host, in `test/exec.test.ts`. The exit code is also tested in `test/main.test.ts`, whose helper `runEntry` (`fd9f5480:test/main.test.ts:11`) replaces `Deno`; the helper's stand-in gets `addSignalListener`. The prototype skipped a host without it; the real code does not. §5.2 asks for a fixture for each launch form: the hook's is in `test/hook.precommit.test.ts`, and the compiled form's is a check of the release conformance suite, which runs the same checks on the source route and on a binary. The two criteria on GEN-002 (2026-12-23) are tested where ticket 24 tests the generated rules already: in `test/init.affectedWiring.test.ts`, in a repository that `init` has set up, and in `test/templates.gen002.test.ts`, with the rule itself.

- [ ] Red-first test: `src/main.ts gate pre-commit` runs in the fixture repository, its tool and the tool's child are up, and superman alone gets SIGINT. Superman exits with 130, and neither of the two is alive afterwards. On base both live on. The test ends whatever is left before its first assertion.
- [ ] The same with SIGTERM and 143, and with SIGHUP and 129. With SIGINT first and SIGTERM second the code is 130.
- [ ] The same once for `src/main.ts hook pre-commit`, with a stand-in for Lefthook.
- [ ] A tool that puts a file back on SIGTERM has done so when superman exits. A tool that ignores SIGTERM is gone after 3 seconds, started directly and through `pnpm exec`, and at once after a second signal.
- [ ] A tool ends and leaves a process in a session of its own that holds its output. Superman still exits with the signal's code, one second after its SIGKILL.
- [ ] `src/main.ts next` waits for a GitHub that never answers. One SIGINT ends superman with 130 after about a second.
- [ ] `src/main.ts init` in a repository whose `core.hooksPath` names another hook manager gets SIGINT while Git answers that question. It exits with 130 and leaves the repository as it was, with and without `--force`.
- [ ] `src/main.ts gate pre-pr --gate G4` on a ticket branch that changes a protected field gets SIGINT while Git reads the changed file. It exits with 130, its receipt's verdict is `fail`, and stdout does not say that G4 passed.
- [ ] Red-first test through a shell: a script run by `bash -e`, whose last line starts with `exec env -i` and starts superman, gets SIGINT at the shell's process number, and the first criterion holds.
- [ ] With the stand-in for the host: SIGTERM goes to the group of an owned child and to the process of any other, SIGKILL follows only for calls that have not returned, also when the child itself has ended, and a child whose call has returned gets no signal.
- [ ] After a signal `run` starts no process and returns `status` null and `ECANCELED` with the signal's name. A call that was open at the signal returns the same, also when its child ends with 0. The gate fails in both cases. A receipt that `gate pre-pr` or `gate ci` writes after such a call has the verdict `fail`, and G6's reason names the signal.
- [ ] G6, stopped while a stand-in for Stryker has changed files in place, leaves them as they were, and no temporary folder that superman made for the run is left. That also holds when a second signal follows at once.
- [ ] The generated workflow has `exec superman` in every step that starts superman, nine at `78182946`, and no step starts superman without it. The tests of GEN-002 in `test/templates.gen002.test.ts` that name the nightly step get its new line and keep every assertion. Three other tests name today's lines: one at `fd9f5480:test/ci.template.test.ts:791`, `:804` and `:820`, one at `fd9f5480:test/ci.template.test.ts:873`, and one at `fd9f5480:test/init.cargoMutants.test.ts:178` and `:183`. They get the new lines and keep every other assertion, and the second still parses every gate command it finds.
- [ ] Red-first test: a repository that `init` has just set up, with the first ADR that GEN-001 asks for, passes every rule that `init` wrote there. With `exec` in the steps and the patterns of GEN-002 unchanged it fails.
- [ ] Red-first test: GEN-002 judges a workflow whose gate commands start with `exec` like the same workflow without it. A complete one passes. One with `superman gate ci --affected` is refused when it has no schedule, no `superman gate nightly`, or one that is only printed, disabled or run with `--affected`. A test runner beside the gates is refused too.
- [ ] After a signal `src/main.ts` exits with the signal's code even when the command itself returns 0, and its last line on stderr names the signal.
- [ ] The release conformance suite gets the check `stop-signal-cleanup`, required for both routes, beside `timeout-signal-cleanup` (`fd9f5480:src/release/conformance-checks.ts:464-497`): the stand-in `gh` of a `doctor` run sends SIGTERM to its parent, superman exits with 143, and the stand-in is gone. `test/release.conformance.process.test.ts` runs it on the source route.
- [ ] Without a signal nothing changes: the existing tests of `test/exec.test.ts`, `test/gate.process.test.ts` and `test/main.test.ts` keep every assertion.
- [ ] The text of both anchors named above occurs exactly once in `src/exec.ts`.
- [ ] Zero new prose comments are introduced (G13 passes cleanly) and no protected path is modified.
- [ ] `superman gate pre-commit` passes cleanly.
