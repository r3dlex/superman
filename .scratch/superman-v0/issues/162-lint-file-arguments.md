# 162: Run a staged lint command that accepts no file arguments unchanged

**What to build:** `gate pre-commit` appends the staged paths after `--` to the lint command (`gates.lintStaged`, else `gates.lint`) unconditionally (src/gates/preCommit.ts). A linter that accepts no file arguments, such as `cargo clippy --workspace --all-targets -- -D warnings`, then fails on any staged file (cargo: `error: multiple input filenames provided`, exit 1), which blocks every local commit in an adopting repository. Add an optional `gates.lintFileArguments` config key (`append` default, `none`): with `none` the gate runs the configured argv unchanged — the command still runs and still lints, it just receives no path arguments — and with the key absent the current append behavior is unchanged. The staged-index environment (`GIT_INDEX_FILE`/`GIT_DIR`, ticket 115) is unaffected, and an empty staged set still skips G10 and passes.

**Blocked by:** None

**Status:** resolved

**Kind:** behavior

**Protected-path follow-up:** None.

- [ ] A `preCommit` test with `gates.lintFileArguments: "none"` and a `cargo clippy --workspace --all-targets -- -D warnings` lint command — as `lintStaged`, and as the `lint` fallback with no `lintStaged` — goes red on the base (the command receives the appended `-- <staged paths>`) and green on the head, where the command runs with exactly its configured argv and G10 passes.
- [ ] A counterpart test pins the default: with no `lintFileArguments` key a file-accepting lint command still receives the staged paths after `--` (red against a deliberately broken append line, green on the real code, both runs recorded in the PR description; the broken line is never committed).
- [ ] A counterpart test pins the empty staged set: G10 stays skipped (`no staged paths`) and the gate passes, with and without `lintFileArguments: "none"` (red against a deliberately broken skip condition, green on the real code, both runs recorded in the PR description; the broken line is never committed).
- [ ] The config schema accepts `lintFileArguments` `append` and `none` and refuses other values, and `src/config.ts` carries the type.
