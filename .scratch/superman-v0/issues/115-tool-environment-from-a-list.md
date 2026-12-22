# 115: A tool that a gate starts gets only the variables it needs

**What to build:** Today a tool that a gate starts gets the environment of whoever runs the gate, less a few groups of names. After this ticket a gate builds the environment of each tool from a list (spec §5.3, *Tool environment*).

1. **One function.** `toolEnvironment` in `src/toolEnv.ts` returns the listed names that the caller has set, plus the values superman sets itself, and nothing else. The values superman sets come in as an argument of their own, not mixed into the caller's environment. Every tool that a gate starts gets its environment from this function, through `runTool` or directly. The version probes of `superman doctor` for these tools use it too, so `doctor` sees a tool the way a gate does.
2. **The lists.** They stand in one table in `src/toolEnv.ts`:

   | For | Names |
   |---|---|
   | Every tool | The names `src/codegraph.ts` already hands to its probe; they move here, and the probe keeps exactly these. `CI`, `FORCE_COLOR`, `NO_COLOR` and `NODE_ENV`, which the cache key binds already (`src/cache/key.ts`). The paths of the tools superman calls: `SUPERMAN_DENO_BIN`, `SUPERMAN_NODE_BIN`, `DENO_BIN`, `ARCHGATE_BIN`, `TRIVY_BIN`. The homes of version managers and toolchains |
   | Trivy, which downloads its database | In addition `TRIVY_CACHE_DIR`, the proxy names `HTTP_PROXY`, `HTTPS_PROXY`, `ALL_PROXY` and `NO_PROXY` in both spellings, and `SSL_CERT_FILE` and `SSL_CERT_DIR` |
   | Whatever runs the repository's own commands or code | In addition the names in `gates.env` |

   A home of a version manager or toolchain is on the list only if its value is a path or a version selector and the tool's documentation names it. Candidates, for the languages superman supports: `PROTO_HOME`, `PNPM_HOME`, `VOLTA_HOME`, `NVM_DIR`, `ASDF_DIR`, `ASDF_DATA_DIR`, `MISE_DATA_DIR`, `CARGO_HOME`, `RUSTUP_HOME`, `RUSTUP_TOOLCHAIN`, `MIX_HOME`, `HEX_HOME`, `DOTNET_ROOT`, `NUGET_PACKAGES`, `STACK_ROOT`, `CABAL_DIR`, `VIRTUAL_ENV`.
3. **A repository declares more names in `gates.env`** of `superman.config.json`: a list of names, never values. They reach whatever runs the repository's own commands or code: the commands in `gates.typecheck`, `lint`, `lintStaged`, `test` and `testRelated`, the per-target commands (§5.3), the comment sources of G13, knip, the mutation engines, the change providers (§5.7), and G9's replay. G9 already runs in a closed environment; without the declared names a test could pass in G2 and fail in G9. They do not reach Archgate, jscpd, Trivy or the version probes.
   - A name that is not a valid variable name, a duplicate, a name superman sets itself, and a name from a group that `sanitizeChildToolEnv` removes are refused with exit code 2: `superman.config.json: /gates/env/<index>: <name> <reason>`.
   - Each declared name enters the cache key of the gates that receive it; `filterAllowlistedEnv` already takes extra names.
   - The file is protected, so only a spec-kind PR can add a name.
   - There is no transition mode: superman has no release yet (ticket 11), and this repository needs no name.
4. **The failure says where to look.** When one of these commands fails and names were left out, the gate's reason ends with one line: `<n> variable(s) of the caller were not passed on; declare a needed name in gates.env of superman.config.json`. It gives the number, never a name or a value.

**What keeps its environment:** commands that talk to the forge, which need the identity of §9.3; Lefthook, because it starts superman again, and that superman builds the environments of its tools; and the `git` that superman runs itself, which needs the variables of a running commit hook. The closed environments of G9, the CodeGraph probe and the release checks stay as they are, except that G9 gets the declared names. CI starts superman from a list of its own, which this ticket does not touch.

**Why this ticket exists:** Tools should get only the variables they need. §5.10 already asks to constrain child environments. It also removes a difference between a local run and CI: in CI superman starts from a closed list, so a tool that relies on a variable of one machine fails there only after the push.

**What was tried (2026-12-22):** with a closed list in `toolEnvironment` alone, 623 of 627 tests in 24 test files pass. The other four are named in the criteria below. G1, the type check, G3, G5, G10 and G13 of a real `gate pre-commit` pass on macOS, and `pnpm exec vitest` runs. A `node` from proto's shim starts with `PATH` and `HOME`; with another `HOME` it also needs `PROTO_HOME`. The other candidates were not tried, nor were Trivy, the mutation engines and the change providers.

**Scope boundary:** `src/toolEnv.ts`, `src/runTool.ts`, the calls that start a tool under `src/gates/` and `src/affected/`, the version probes in `src/doctor.ts`, the name list in `src/codegraph.ts`, `schema/config.v1.json`, `src/config.ts`, and their tests. `src/exec.ts` does not change: a critical case of ticket 72 is anchored in `sanitizeChildToolEnv`, which stays in use for the children that go through it today. Every text that ticket 72 lists as an anchor stays unchanged, unique and in its file. No protected path changes, and this repository needs no name in `gates.env`; if the work shows otherwise, stop and report it.

**Order:** ticket 72 comes first: it adds `gate coverage`, which starts tools as well, and edits the same gate files. Landing before ticket 70 is preferred, because the calls then still stand in a few files, and ticket 70 moves settled code. It is not a condition: after ticket 70 the same calls stand in more files, and after ticket 71 the function stands in `src/platform/toolEnv.ts`.

**Possible split:** if the work does not fit one session, the mutation engines and the change providers may move to a ticket of their own. This ticket then still builds the function, the lists and `gates.env`, and covers every tool that goes through `runTool`, `gate coverage`, the version probes and G9. A spec-kind PR makes the split before this ticket merges, and until the second ticket merges, the structural test names the files left over.

**Blocked by:** 72

**Status:** blocked

**Kind:** behavior

**Protected-path follow-up:** None.

- [ ] Red-first test through a real process in `test/gate.process.test.ts`: a `gate pre-commit` whose caller sets a variable that nobody declared starts the type check, the linter and the test command without it. Red on base, because the variable arrives.
- [ ] Red-first tests with a recording host prove the same for each tool of G1, G2, G3, G5, G6 (dry run, measurement, critical case and the three engines), G10, G11 and G13, for `gate coverage`, for the Node and pnpm version probes, and for the change providers that start a tool.
- [ ] A structural test lists the files under `src/gates/` and `src/affected/` that start a child process without `runTool`, each with its reason, and fails on a new one.
- [ ] Every name in the table reaches the tools it is listed for when the caller sets it, and is absent when the caller does not. Trivy's extra names reach no other tool.
- [ ] A name in `gates.env` reaches everything point 3 names, also in G9's replay, and does not reach Archgate, jscpd, Trivy or a version probe.
- [ ] Each invalid entry in `gates.env` is refused with its exit code, pointer and reason. A config without `gates.env` stays valid.
- [ ] A changed value of a declared name misses the cache of a gate that receives it. An undeclared name never changes a key.
- [ ] The line about names that were not passed on appears when a command of the repository fails, and not when it passes or when nothing was left out. A test proves that it contains no name and no value.
- [ ] Three tests hand made-up names to a tool and expect them there: two in `test/gate.precommit.env.test.ts` and "Blocker #1 & Bug #2" in `test/gate.ciParity.test.ts`. They declare these names in their fixture and keep every assertion. So do the two fake tools in `test/affected.monorepo.test.ts` that a variable steers. "Decision 67: G9 replay runnerEnv" in `test/gate.ciParity.test.ts` passes unchanged.
- [ ] `superman gate pre-pr` passes on a developer machine started from an ordinary shell, and the PR's Evidence names the version manager in use.
- [ ] Zero new prose comments are introduced (G13 passes cleanly) and no protected path is modified.
- [ ] `superman gate pre-commit` passes cleanly.
