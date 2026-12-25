# 115: A tool that a gate starts gets only the variables it needs

**What to build:** Today a tool that a gate starts gets the environment of whoever runs the gate, less a few groups of names. After this ticket a gate builds the environment of each tool from a list (spec §5.3, *Tool environment*).

**Blocked by:** 72

**Status:** resolved

**Kind:** behavior

**Protected-path follow-up:** None.

1. **One function.** `toolEnvironment` in `src/toolEnv.ts` returns the listed names that the caller has set, plus the values superman sets itself, and nothing else. The values superman sets come in as an argument of their own, not mixed into the caller's environment. Every tool that a gate starts gets its environment from this function, through `runTool` or directly. So do the comment sources that `superman comments record` starts, and the version probes of `superman doctor` for these tools, so that `record` and `doctor` see a tool the way a gate does.
2. **The lists.** They stand in one table in `src/toolEnv.ts`:

   | For | Names |
   |---|---|
   | Every tool | The names `src/codegraph.ts` already hands to its probe; they move here, and the probe keeps exactly these. `CI`, `FORCE_COLOR`, `NO_COLOR` and `NODE_ENV`, which the cache key binds already (`src/cache/key.ts`). The paths of the tools superman calls: `SUPERMAN_DENO_BIN`, `SUPERMAN_NODE_BIN`, `DENO_BIN`, `ARCHGATE_BIN`, `TRIVY_BIN`. The homes of version managers and toolchains |
   | Archgate and the lint command in `gate pre-commit` (`gates.lintStaged`, else `gates.lint`) | In addition `GIT_INDEX_FILE` and `GIT_DIR`. Both tools read the staged files from the index of the running commit. `git commit -a` and `git commit <path>` put that index into a file that only `GIT_INDEX_FILE` names, and a Git directory given with `git --git-dir` is named only by `GIT_DIR`. The other names in `GIT_HOOK_REPO_ENV` (`src/gates/preCommit.ts`) are not passed on, unless a test shows that one of the two tools needs another |
   | Trivy, which downloads its database | In addition `TRIVY_CACHE_DIR`, the proxy names `HTTP_PROXY`, `HTTPS_PROXY`, `ALL_PROXY` and `NO_PROXY` in both spellings, and `SSL_CERT_FILE` and `SSL_CERT_DIR` |
   | Whatever runs the repository's own commands or code | In addition the names in `gates.env` |

   A home of a version manager or toolchain is on the list only if its value is a path or a version selector and the tool's documentation names it. Candidates, for the languages superman supports: `PROTO_HOME`, `PNPM_HOME`, `VOLTA_HOME`, `NVM_DIR`, `ASDF_DIR`, `ASDF_DATA_DIR`, `MISE_DATA_DIR`, `CARGO_HOME`, `RUSTUP_HOME`, `RUSTUP_TOOLCHAIN`, `MIX_HOME`, `HEX_HOME`, `DOTNET_ROOT`, `NUGET_PACKAGES`, `STACK_ROOT`, `CABAL_DIR`, `VIRTUAL_ENV`.
3. **A repository declares more names in `gates.env`** of `superman.config.json`: a list of names, never values. They reach whatever runs the repository's own commands or code: the commands in `gates.typecheck`, `lint`, `lintStaged`, `test` and `testRelated`, the per-target commands (§5.3), `gate coverage`, G6's critical cases, the mutation engines, the comment sources of G13 and of `superman comments record`, knip, the change providers (§5.7), and G9's replay. G9 already runs in a closed environment; without the declared names a test could pass in G2 and fail in G9. They do not reach Archgate, jscpd, Trivy, G2's `deno check`, G10's own `biome ci` or the version probes.
   - A name that is not a valid variable name, a duplicate, a name superman sets for every tool, and a name from a group that `sanitizeChildToolEnv` removes are refused with exit code 2: `superman.config.json: /gates/env/<index>: <name> <reason>`.
   - Where superman sets a value itself, its value stands. `NODE_OPTIONS`, which it sets only for Stryker, and `MIX_ENV`, which it sets only for muex, may therefore be declared and reach the other commands.
   - Each declared name enters the cache key of the gates that receive it. `filterAllowlistedEnv` already takes extra names, but `src/cache/stageInputs.ts` hands it one list for the whole stage.
   - The file is protected, so only a spec-kind PR can add a name.
   - There is no transition mode: superman has no release yet (ticket 11), and this repository needs no name.
4. **The failure says where to look.** When one of these commands fails and names were left out, the gate's reason ends with one line: `<n> variable(s) of the caller were not passed on; declare a needed name in gates.env of superman.config.json`. It gives the number, never a name or a value.

**What keeps its environment:** commands that talk to the forge, because they need the identity of §9.3; the `git` that superman runs itself, because it needs the variables of a running commit hook; and Lefthook, because it starts superman again, and that superman builds the environments of its tools. `src/hooks/preCommit.ts` starts Lefthook through `runTool`, so `runTool` needs a way to say so. The closed environments of G9, the CodeGraph probe and the release checks stay as they are, except that G9 gets the declared names. CI starts superman from a list of its own, which this ticket does not touch.

**Ticket 72's critical case in `src/exec.ts`:** one critical case is anchored in the condition inside `sanitizeChildToolEnv`. Its declared fault replaces that condition with `false`, and its declared test looks at what the test command of a gate receives. Behind the list, that test passes with the fault in place, and G6 refuses a named fault that survives. So this ticket changes the case file, `test/critical/approval-and-credential-boundaries.critical.test.ts`. The declared test keeps its title and its assertion, and also calls `sanitizeChildToolEnv` directly. The control declares its made-up name in `gates.env` of its fixture. A ticket PR may edit that file: it is not protected, and `qualityInputsHash` binds the campaign's declaration, not the test files it names, so no baseline refresh follows. Critical cases are André's to govern (§5.4); accepting this ticket covers this one change and no other. `src/exec.ts` itself does not change, and `sanitizeChildToolEnv` stays in use for the children that go through it today.

**Why this ticket exists:** Tools should get only the variables they need. §5.10 already asks to constrain child environments. It also removes a difference between a local run and CI: in CI superman starts from a closed list, so a tool that relies on a variable of one machine fails there only after the push.

**What was tried (2026-12-22):**

- **The test suite**, in a scratch clone of `d1cca515` with a closed list in `toolEnvironment` alone: 623 of 627 tests in 24 test files pass. The first 12 files had passed unchanged before; the other 12 had no such control run. These four tests fail:
  1. `test/gate.precommit.env.test.ts`, "preCommit strips Git hook repo-override env vars when running test commands": it hands a made-up name to a tool.
  2. The same file, "preCommit strips inherited process.env GIT_* overrides when options.env is omitted": the same reason.
  3. `test/gate.ciParity.test.ts`, "Blocker #1 & Bug #2: sanitizes CI/Git env vars for child Vitest/Stryker/critical cases and runs pre-pr G2 in repo root": it stopped at `DENO_BIN`, which the trial's list lacked and the table has. After that it expects made-up names too.
  4. The same file, "Decision 67: G9 replay runnerEnv forwards trimmed non-empty ARCHGATE_BIN and SUPERMAN_DENO_BIN and omits blank values": the trial's list lacked `ARCHGATE_BIN`, which the table has.
- **A real `gate pre-commit`** on that clone, on macOS: G1, the type check, G3, G4, G5, G8, G10 and G13 pass. The test runs of G2 and G9 ran into their time limit and show nothing. The files were staged with `git add`, so this run says nothing about the index of `git commit -a`.
- **Version managers:** a `node` from proto's shim starts with `PATH` and `HOME`; with another `HOME` it also needs `PROTO_HOME`. The other candidates were not tried, nor were Trivy, the mutation engines and the change providers.
- **The index of the running commit:** tried with Archgate 0.63.0 and Biome 2.6.11 in scratch repositories, with a violation in the commit.
  - `git commit -a` and `git commit <path>`, in an ordinary checkout and in a linked worktree, with another, clean file staged before: with `GIT_INDEX_FILE` and none of the other names in `GIT_HOOK_REPO_ENV`, both tools exit 1. Without it both exit 0. After `git add` both exit 1 either way.
  - A checkout without `.git`, committed with `git --git-dir <dir> --work-tree <dir> commit`: with `GIT_INDEX_FILE` alone, Biome exits 0 and misses the violation; with `GIT_DIR` as well, it exits 1. Archgate exits 1 either way. No other part of superman was tried in such a checkout.
- **Ticket 72's case:** tried on `4a7fa85a` with the test that ticket 72 had ready but not merged, the same closed list, and the fault put in by hand. The declared test passes with and without the fault. With the direct call added, it fails with the fault and passes without it. The control fails either way, because nobody has declared its name. The Spec review of this ticket then ran Stryker 10.1.1 on the two anchored lines, with the same version of the test: the declared fault is `Survived` without the direct call, and `Killed` by the declared test with it.

**Scope boundary:** `src/toolEnv.ts`, `src/runTool.ts`, the calls that start a tool under `src/gates/` and `src/affected/`, `src/hooks/preCommit.ts` for Lefthook, `src/comments.ts`, the version probes in `src/doctor.ts`, the name list in `src/codegraph.ts`, `src/cache/stageInputs.ts` and `src/cache/types.ts`, `schema/config.v1.json`, `src/config.ts`, their tests, and `test/critical/approval-and-credential-boundaries.critical.test.ts`. `src/exec.ts` does not change. Every text that ticket 72 lists as an anchor stays unchanged, unique and in its file, and every declared test keeps its title. No protected path changes, and this repository needs no name in `gates.env`; if the work shows otherwise, stop and report it.

**Order:** ticket 72 comes first: it adds `gate coverage`, which starts tools as well, and the critical case above, and it edits the same gate files. Landing before ticket 70 is preferred, because the calls then still stand in a few files, and ticket 70 moves settled code. It is not a condition: after ticket 70 the same calls stand in more files, and after ticket 126 the function stands in `src/platform/toolEnv.ts`. Tickets 108 and 109 also edit `src/gates/stageMutation.ts`, at other places; no order follows from that.

**Possible split:** if the work does not fit one session, the mutation engines and the change providers may move to a ticket of their own. This ticket then still builds the function, the lists and `gates.env`, and covers every tool that goes through `runTool`, `gate coverage`, the version probes and G9. A spec-kind PR makes the split before this ticket merges, and until the second ticket merges, the structural test names the files left over.

- [ ] Red-first test through a real process in `test/gate.process.test.ts`: a `gate pre-commit` whose caller sets a variable that nobody declared starts the type check, the linter and the test command without it. Red on base, because the variable arrives.
- [ ] Red-first tests with a recording host prove the same for each tool of G1, G2, G3, G5, G6 (dry run, measurement, critical case and the three engines), G10, G11 and G13, for `gate coverage`, for the comment sources of `superman comments record`, for the Node and pnpm version probes, and for the change providers that start a tool.
- [ ] A structural test lists the files under `src/gates/` and `src/affected/` that start a child process without `runTool`, each with its reason, and fails on a new one.
- [ ] Every name in the table reaches the tools it is listed for when the caller sets it, and is absent when the caller does not. The names in the second row reach only the two tools there. Trivy's extra names reach only Trivy, unless `gates.env` declares them.
- [ ] `GIT_INDEX_FILE` names a second index that holds a violation, and the ordinary index holds only another, clean file: Archgate and the lint command of `gate pre-commit` both fail. Without the second row of the table both pass; the PR's Evidence shows that run. In a checkout without `.git`, committed with `git --git-dir`, the lint command fails as well, and passes without `GIT_DIR`.
- [ ] Lefthook, started by `superman hook pre-commit`, still receives a variable that nobody declared.
- [ ] A name in `gates.env` reaches everything point 3 names, also in G9's replay, and reaches none of the tools point 3 excludes. A declared `NODE_OPTIONS` reaches the test command, and Stryker still gets superman's value; the same holds for `MIX_ENV` and muex.
- [ ] Each invalid entry in `gates.env` is refused with its exit code, pointer and reason. A config without `gates.env` stays valid.
- [ ] A changed value of a declared name misses the cache of a gate that receives it, and of no other gate. A name that is neither declared nor on the cache key's own list (`DEFAULT_ENV_ALLOWLIST`) never changes a key.
- [ ] The line about names that were not passed on appears when a command of the repository fails, and not when it passes or when nothing was left out. A test proves that it contains no name and no value.
- [ ] Tests 1 to 3 of the four above hand made-up names to a tool and expect them there. They declare these names in their fixture and keep every assertion. So do the two fake tools in `test/affected.monorepo.test.ts` that a variable steers, and the control of ticket 72's case. Test 4 passes unchanged.
- [ ] One Stryker run over the anchored lines of `src/exec.ts`, with only ticket 72's case file, reports the declared fault as `Killed` by the declared test.
- [ ] `superman gate pre-pr` passes on a developer machine started from an ordinary shell, and the PR's Evidence names the version manager in use.
- [ ] Zero new prose comments are introduced (G13 passes cleanly) and no protected path is modified.
- [ ] `superman gate pre-commit` passes cleanly.
