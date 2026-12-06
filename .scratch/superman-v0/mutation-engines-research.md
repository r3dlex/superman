# Mutation engines for G6: cargo-mutants and muex from primary sources

**Observed / sources accessed: 2026-12-01** (amended 2026-12-06 from the same pinned cargo-mutants 27.1.0 and muex 0.13.1 sources to clarify `--in-diff` + `--list --json` empty stdout in §2.4/§5 and muex's `--verbose` count lines and `report_unscored/2` behaviour in §3.2, §3.4–§3.5 and §5).

**Skill: research; research only; no policy change.**

This note gathers the facts behind André's request to enable cargo-mutants (Rust) and muex (Elixir) as G6 mutation engines, before the spec is amended. Every behavioural fact was read in the released source of the version an adopter would install today: cargo-mutants **27.1.0** and muex **0.13.1**. Each was downloaded from its registry, checked against the registry's checksum, and matched to its git tag (§1). Citations are inline. `cm27.1.0:<path>:<lines>` and `muex0.13.1:<path>:<lines>` name a file and line range in exactly those releases. `…@<tag>` names a repository file at a tag, and registry, GitHub and documentation facts link the URL that was read. Where the official docs disagree with the released source, the source is reported as the behaviour and the disagreement is listed (§2.13, §3.14). Nothing was built, installed or executed: no `cargo` and no `mix` ran. Every runtime consequence is therefore a reading of the code, and whatever only a run could settle is marked **unverified**, with what was tried (§6). No policy, spec, ticket or code file was changed, and [mutation-engines-decisions.md](mutation-engines-decisions.md) was not touched.

## 0. Decision-relevant facts

1. **cargo-mutants has no git-ref scoping.** PR scoping is `--in-diff FILE`, which takes a unified diff that the caller produces. It keeps every mutant whose *span* overlaps an inserted line or a line next to a deletion. A function-body replacement spans the whole body, so it is selected by any edit inside that body. A new file is selected in full (§2.5).
2. **muex `--since <ref>` exists and works at line level.** It runs `git diff --unified=0 --relative <ref>...HEAD` itself, so it sees committed changes only. It keeps the mutations whose single reported line is an added or modified line, and a new file is kept in full. There is no diff-file input (§3.6).
3. **Both engines exit 0 when nothing was tested.** cargo-mutants does so for zero mutants after filters, for an unknown `-p`, for an empty, garbage or non-overlapping `--in-diff`, for `--list` and for `--check`. It also writes no `outcomes.json` on zero mutants, and an `--in-diff` early exit leaves any previous `mutants.out` untouched (§2.4).
4. **muex's two entry points disagree on empty runs.** With nothing to test, `mix muex` *fails* whenever `--fail-at` is above 0, because the empty score is 0.0. The escript `muex` *passes* (§3.5).
5. **cargo-mutants exit 3 hides exit 2.** Timeouts take precedence over missed mutants. Exit 1 covers usage errors *and* every runtime error that `main` returns (§2.4).
6. **muex's default population is heuristic-reduced, and the reductions are not reported.** A file filter (min score 20, plus any path containing `/reporter` or `/formatter`), a lossy optimizer at `balanced`, and a line-0 drop all run by default. Only `--no-filter`, `--no-optimize` and `--keep-metadata-mutations` turn them off (§3.9).
7. **Inline waivers.** cargo-mutants honours `#[mutants::skip]` and `#[cfg_attr(<any>, mutants::skip)]` at file, `mod`, `impl`, `trait`, function and expression scope, and it never evaluates the `cfg_attr` predicate. Its `.cargo/mutants.toml` can exclude code and change test commands, and CLI lists are *added* to the config's lists. muex 0.13.1 has no inline skip and no config file (§2.6, §2.7, §3.9).
8. **Only muex has a no-coverage outcome.** muex reports `no_coverage` (with `--coverage-guided`, or when the chosen tests ran 0 tests) and `equivalent` (TCE or AST rules). cargo-mutants has neither: an unreached mutant is `MissedMutant`, and a build failure is `Unviable` (§2.3, §3.4).
9. **muex runs no baseline for plain projects.** It runs one only for umbrellas, meaning any project root with an `apps/` dir. In a plain project, a selected test that already fails makes mutants read as killed (§3.8).
10. **Spec claims about muex.** `--since`, `--preset phoenix`, `--fail-at`, MIT and "last release 2026" are all confirmed (0.13.1, 2026-11-09). "~2.8k downloads/week" is not: hex reports 2,355 for the week to 2026-12-01. muzak's 1.1.1 of 2022-12-08 and its CC-BY-NC-ND-4.0 licence are confirmed (§3.2, §4).

## 1. Sources and pins

| Source | What was read | Pin / check |
| --- | --- | --- |
| crates.io API | versions, dates, licence, `rust_version`, checksums | [crates.io API][cm-api] |
| cargo-mutants 27.1.0 crate | `src/`, `book/src/`, `NEWS.md`, `examples/`, `tests/main.rs` | [download][cm-crate]; sha256 `07072e7bcdeb425d5e5fdbfd9f15a2c749e23cb2edf5ef40aee5876760ae1cf9` = API checksum. `.cargo_vcs_info.json` sha1 `8ab1dc786a1f61a4e370416cc6c68b81a704e917` = the commit that annotated tag `v27.1.0` (object `f2820cd`) points to |
| cargo-mutants GitHub | release assets, `.github/workflows/{tests,release}.yml@v27.1.0`, commits, repo metadata | [repository][cm-repo]; [releases API][cm-releases] |
| mutants.rs book | pages resolve (HTTP 200); text read from `book/src/*.md` in the 27.1.0 crate | [mutants.rs][cm-book]. The site renders `main` and can drift from 27.1.0 |
| `mutants` crate 0.0.4 | `src/lib.rs` (the `skip` attribute) | [crates.io API][mutants-api] |
| hex.pm API | releases, licence, downloads, owners, requirements, retirements | [package][hex-muex]; [0.13.1 release][hex-muex-0131] |
| muex 0.13.1 tarball | every file in `contents.tar.gz` plus `metadata.config` | [tarball][muex-tar]; sha256 `5b6ad41226cf51c667f4dc3350aff0ad391941ed793377c93d7826fe465ba93b` = API checksum. All 55 files' git blob hashes equal the tree of tag `v0.13.1` = commit `1d04088dfa7859b11bf95a9e6bc42f43d1806bf6` |
| muex GitHub | `CHANGELOG.md`, `.github/workflows/*.yml`, releases, commits, issue and PR counts, `test/` listing at the tag | [repository][muex-repo]; [releases API][muex-releases] |
| older muex tarballs | `config.ex` and `git_diff.ex` of 0.8.0, 0.11.0, 0.12.0, 0.13.0; full `lib/` diff 0.13.0 → 0.13.1 | `https://repo.hex.pm/tarballs/muex-<v>.tar` |
| hex.pm API (muzak) | latest release, licence | [package][hex-muzak] |
| Rust std 1.88.0 | `impl Termination for Result` | [process.rs:2575-2585][std-term] |
| Mix docs v1.20.5 | `Mix.raise/2` exit status | [Mix.raise/2][mix-raise] |

Each citation resolves to a GitHub permalink:

- `cm27.1.0:src/x.rs:a-b` is `https://github.com/sourcefrog/cargo-mutants/blob/8ab1dc786a1f61a4e370416cc6c68b81a704e917/src/x.rs#La-Lb`.
- `muex0.13.1:lib/x.ex:a-b` is `https://github.com/Oeditus/muex/blob/1d04088dfa7859b11bf95a9e6bc42f43d1806bf6/lib/x.ex#La-Lb`.

## 2. cargo-mutants 27.1.0

### 2.1 Release, licence, platforms, installation (Q1)

| Question | Finding | Source |
| --- | --- | --- |
| Latest release | **27.1.0, 2026-06-02T15:18Z**. Before it: 27.0.0 (2026-03-07), 26.2.0 (2026-02-01), 26.1.0–26.1.2 (2026-01-15), 26.0.0 (2025-12-08). 71 versions since 2021-10-25. `main` has unreleased commits after the tag, the latest on 2026-10-19 (for example "Fix name filters for struct-field deletion mutants (#634)") | [crates.io API][cm-api]; [commits][cm-commits] |
| Licence | MIT | [crates.io API][cm-api]; `cm27.1.0:Cargo.toml.orig:6` |
| Minimum Rust to build | `rust-version = "1.88"`, raised from 1.78 in 26.1.0. Once installed, it can test code under older toolchains (`cargo +1.48 mutants`) | `cm27.1.0:Cargo.toml.orig:12`; `cm27.1.0:NEWS.md:37-45`; `cm27.1.0:book/src/installation.md:11-21` |
| Install methods | `cargo install --locked cargo-mutants`, `cargo binstall`, or GitHub release binaries. The CI chapter recommends `taiki-e/install-action`, which fetches the GitHub release binary | `cm27.1.0:book/src/installation.md:3-9`; `cm27.1.0:book/src/ci.md:15-17` |
| Prebuilt binaries | `v27.1.0` ships exactly three assets: `x86_64-apple-darwin.tar.gz`, `x86_64-pc-windows-msvc.zip` and `x86_64-unknown-linux-gnu.tar.gz`, with no checksum files. Releases have had no arm64 asset since `v25.0.1-pre2`; the last `aarch64-apple-darwin` asset was in `v24.11.1` (2024-11-23). None of the 20 most recent releases has an `aarch64` Linux asset | [releases API][cm-releases]; `release.yml@v27.1.0:38-45` |
| Tested platforms | The CI `test` job runs `macOS-latest`, `ubuntu-latest` and `windows-latest`, each × `stable`, `nightly` and `1.88`, plus an `x86_64-unknown-linux-musl` cross-build. There is no linux-arm64 job | `tests.yml@v27.1.0:80-111, 136-154` |
| OS-specific code | On Unix the child runs in its own process group and is killed with `killpg(SIGTERM)`. On Windows, `Child::kill()` reaches the direct child only | `cm27.1.0:src/process/unix.rs:14-38`; `cm27.1.0:src/process/windows.rs:9-15` |

### 2.2 Mutation genres; generation is syntactic (Q2)

The `Genre` enum has six genres (`cm27.1.0:src/mutant.rs:22-35`):

| Genre | What 27.1.0 generates | Source |
| --- | --- | --- |
| `FnValue` | Replaces a whole function body with values guessed from the declared return type. Each type maps as follows:<ul><li>`()`: `()`</li><li>integers: `0` and `1` (+`-1` when signed)</li><li>floats: `0.0`, `1.0` and `-1.0`</li><li>`bool`: `true` and `false`</li><li>`String`: `String::new()` and `"xyzzy".into()`</li><li>`&str`: `""` and `"xyzzy"`</li><li>`NonZero*` and `NonZero<T>`: `1.try_into().unwrap()`, plus `-1` when signed or unknown</li><li>`Result<T>`: `Ok(…)` for each `T` value, plus `Err(e)` for each configured error value</li><li>`Option<T>`: `None` and `Some(…)`</li></ul>`Vec`, the `Box`/`Arc`/`Rc` containers, collections, maps, `Cow`, arrays, tuples, `impl Iterator`, and leaked `&T`, `&mut T` and slices each have their own patterns. Any other type gets `Default::default()`. A replacement whose text equals the original body is skipped | `cm27.1.0:src/fnvalue.rs:20-140`; `cm27.1.0:src/visit.rs:342-375`; `cm27.1.0:book/src/mutants.md:20-71` |
| `BinaryOperator` | <ul><li>`==` ↔ `!=`</li><li>`&&` ↔ `\|\|`</li><li>`<` → `==`, `>`, `<=`</li><li>`>` → `==`, `<`, `>=`</li><li>`<=` → `>`; `>=` → `<`</li><li>`+` → `-`, `*`</li><li>`-` and `*` → `+`, `/`</li><li>`/` → `%`, `*`; `%` → `/`, `+`</li><li>`<<` ↔ `>>`</li><li>`&`, `\|`, `^` → the other two</li><li>compound assignments map the same way, except `&=` → `\|=`, `\|=` → `&=`, and `^=` → `\|=`, `&=`</li></ul> | `cm27.1.0:src/visit.rs:572-623` |
| `UnaryOperator` | Deletes `!` and unary `-` | `cm27.1.0:src/visit.rs:625-643` |
| `MatchArm` | Deletes each arm that is neither the wildcard nor guarded, only in a `match` that has a `_` arm | `cm27.1.0:src/visit.rs:645-680` |
| `MatchArmGuard` | Replaces each arm guard with `true`, and separately with `false` | `cm27.1.0:src/visit.rs:682-698` |
| `StructField` | Deletes each named field of a struct literal that has a `..base` | `cm27.1.0:src/visit.rs:703-753` |

There is **no type check before running**. Files are parsed with `syn`, and mutants come from syntax and declared return types. Each mutant is then built with `cargo test --no-run`, and a failed check or build makes it **unviable** (`cm27.1.0:src/visit.rs:134-155`; `src/cargo.rs:106-122`; `src/outcome.rs:275-278`; `book/src/limitations.md:35`).

Mutations are applied textually, so formatting and line numbers are kept, and each carries the marker `/* ~ changed by cargo-mutants ~ */` (`cm27.1.0:src/mutant.rs:140-146`; `src/main.rs:87-88`; `book/src/how-it-works.md:37-41`). With `--check`, each mutant gets only `cargo check --tests` and no test runs (`cm27.1.0:src/options.rs:443-450`; `src/cargo.rs:123-126`). Macro calls, macro expansions and `macro_rules!` bodies are not mutated (`cm27.1.0:book/src/macros.md:3-5`). Conditional compilation is not understood (`cm27.1.0:book/src/limitations.md:39-41`).

Files mutated: the `mod` tree reachable from targets of kind `bin`, `lib`, `rlib`, `dylib`, `cdylib`, `staticlib` and `proc-macro`. Tests, benches, examples and build scripts are not mutated (`cm27.1.0:src/package.rs:84-130`; `src/visit.rs:85-128`).

### 2.3 Outcomes and `mutants.out` (Q3)

A mutant's summary is decided in this order (`cm27.1.0:src/outcome.rs:262-292, 328-338`):

| Order | Condition | `summary` in `outcomes.json` | List file | Counter |
| --- | --- | --- | --- | --- |
| 1 | a check or build phase exited non-zero | `"Unviable"` | `unviable.txt` | `unviable` |
| 2 | any phase hit its timeout | `"Timeout"` | `timeout.txt` | `timeout` |
| 3 | the test phase exited non-zero | `"CaughtMutant"` | `caught.txt` | `caught` |
| 4 | the test phase exited zero | `"MissedMutant"` | `missed.txt` | `missed` |
| 5 | the last phase succeeded but was not a test phase (only with `--check`) | `"Success"` | none | `success` |
| 6 | anything else: a phase killed by a signal, or `Other` | `"Failure"` | none | none: it counts only in `total_mutants` and is logged as "Unclassified failure" (`outcome.rs:91-104`; `src/output.rs:214-220`) |

The baseline's summary is `"Timeout"`, `"Success"` or `"Failure"` (`cm27.1.0:src/outcome.rs:266-274`). "Caught" means **any** non-zero exit of the test command. Under nextest, codes other than `NO_TESTS_RUN`, `TEST_RUN_FAILED` and `BUILD_FAILED` add only a warning (`cm27.1.0:src/cargo.rs:25-30, 69-76`).

The shape of `outcomes.json` comes from the serde definitions in `cm27.1.0:src/outcome.rs:57-72, 173-187, 314-326`, `src/scenario.rs:9-16`, `src/mutant.rs:335-351`, `src/span.rs:13-45` and `src/process.rs:142-156`. The crate's own assertions in `cm27.1.0:tests/main.rs:2795-2862` confirm it:

```text
{ outcomes: [ScenarioOutcome], total_mutants, missed, caught, timeout, unviable, success,
  start_time, end_time|null, cargo_mutants_version }
ScenarioOutcome = { scenario: "Baseline" | {"Mutant": Mutant}, summary, log_path, diff_path|null,
                    phase_results: [{ phase: "Check"|"Build"|"Test", duration: <seconds f64>,
                                      process_status: "Success" | {"Failure": n} | "Timeout"
                                                      | {"Signalled": n} | "Other",
                                      argv: [...] }] }
Mutant = { name, package, file, function: {function_name, return_type, span}|null,
           span: {start: {line, column}, end: {line, column}}, replacement, genre }
```

The other files in `mutants.out`:

- **`mutants.json`** is written before testing. It holds the same `Mutant` objects plus a `diff` string, and is also what `--list --json` prints (`cm27.1.0:src/mutant.rs:322-332`; `src/list.rs:66-73`; `src/output.rs:235-241`; `src/lab.rs:44`).
- **Each `.txt` list** gets one mutant name, with line and column, per line, appended as results arrive (`cm27.1.0:src/output.rs:144-158, 209-224`).
- **`outcomes.json`** is rewritten after every scenario and once at the end (`cm27.1.0:src/output.rs:197-206, 244-250`).
- **Rotation.** Each run renames an existing `mutants.out` to `mutants.out.old`, deleting any older copy, under an fs2 lock on `lock.json` (`cm27.1.0:src/output.rs:105-169`).
- **Logs and diffs** are `log/<file>_line_<L>_col_<C>[_NNN].log` and `diff/<same>.diff` (`cm27.1.0:src/mutant.rs:309-320`; `src/output.rs:171-189, 300-311`).

The formats are **not documented as stable**. The book says "The contents of the directory and the format of these files is subject to change in future versions" (`cm27.1.0:book/src/mutants-out.md:34`). New JSON information may be added, "Removal of existing files or fields will be avoided where possible", and mutant-name presentation may change (`book/src/stability.md:11-24`). Recent additions show the movement: `start_time`, `end_time` and `cargo_mutants_version` (26.0.0), the mutant `name` (26.1.0), and diffs in JSON (26.2.0) (`cm27.1.0:NEWS.md:25, 39, 63, 67`).

### 2.4 Exit codes (Q4)

| Code | Name | When (27.1.0) | Source |
| --- | --- | --- | --- |
| 0 | `Success` | no baseline failure, no timeout and no missed mutant, which includes runs that tested nothing (see below) | `cm27.1.0:src/exit_code.rs:17-36`; `src/outcome.rs:109-125` |
| 1 | `Usage` | clap usage errors (clap's 2 is remapped to 1). Also **every error returned from `main`** (config parse error, `cargo metadata` failure, I/O, interrupt), because `Termination` for `Err` prints `Error: …` and returns `ExitCode::FAILURE` | `cm27.1.0:src/main.rs:495-508`; [std 1.88.0][std-term]; `cm27.1.0:tests/main.rs:3423-3439` |
| 2 | `FoundProblems` | at least one missed mutant and no timeout | `cm27.1.0:src/outcome.rs:118-122` |
| 3 | `Timeout` | at least one timed-out mutant. **This takes precedence over missed**, so a 3 can hide a 2 | `cm27.1.0:src/outcome.rs:118-121` |
| 4 | `BaselineFailed` | a non-mutant scenario failed or timed out; no mutant is tested | `cm27.1.0:src/outcome.rs:112-117`; `src/lab.rs:69-85`; `cm27.1.0:tests/main.rs:693-707` |
| 5 | `FilterDiffMismatch` | the new side of the `--in-diff` diff differs from the tree | `cm27.1.0:src/in_diff.rs:47-57, 159-195` |
| 6 | `FilterDiffInvalid` | the `--in-diff` file is unreadable or unparseable | `cm27.1.0:src/in_diff.rs:53-55`; `cm27.1.0:tests/main.rs:3812` |
| 70 | `Software` | only for a clap error whose exit code is neither 0 nor 2 | `cm27.1.0:src/main.rs:501-505` |

When the filters select zero mutants, the exit code is **0** in each of these paths:

- **After filters** (file globs, regexes, `-p`, shard), the lab warns "No mutants found under the active filters" and returns an empty outcome. No baseline runs and **no `outcomes.json` is written**; the crate's own test notes "There is no outcomes.json? Arguably a bug." (`cm27.1.0:src/lab.rs:44-49`; `cm27.1.0:tests/main.rs:2548-2559`; `cm27.1.0:NEWS.md:289-299`).
- **An unknown `--package` name** is only warned about and dropped, so it also ends in zero mutants (`cm27.1.0:src/workspace.rs:115-129`).
- **Under `--in-diff`**, these cases all exit 0 with an INFO line, before `mutants.out` is created or rotated and before `--list --json` runs (`src/main.rs:612-614`), leaving stdout empty (for a non-overlapping diff, `NoMutants` logs `"No mutants to filter"`): an empty diff, a non-diff file, a diff that touches no `.rs` file, and a diff that overlaps no mutant (`cm27.1.0:src/in_diff.rs:42-58, 98-100, 141-151`; `src/main.rs:596-608`; `cm27.1.0:tests/main.rs:2077-2090`).
- **`--list` and `--list-files`** exit 0 (`cm27.1.0:src/main.rs:591-594, 612-614`).

### 2.5 Scoping and mutant names (Q5)

**`--in-diff FILE`** (short `-D`; `cm27.1.0:src/main.rs:363-365`; all lines below are in `cm27.1.0:src/in_diff.rs` unless named):

| Aspect | Behaviour | Source |
| --- | --- | --- |
| Input | A path opened with `File::open`. `-` and stdin get no special handling. Bytes are decoded lossily, so non-UTF-8 in non-Rust files is tolerated | `73-90` |
| Format | A unified diff parsed by `flickzeug::patch_from_str`, with preface text tolerated. Zero patches gives "Diff file is empty" and exit 0. A rename-only git diff has no hunks, so no mutants and exit 0. "Binary files differ" is tolerated | `93-100, 310-330, 356-403` |
| Side | The new side only. A leading `b` path component is stripped, `/dev/null` (a deleted file) is skipped, and only `.rs` files count | `104-115, 197-201`; `book/src/in-diff.md:7` |
| Lines | "Affected" means the inserted lines plus, around each deletion, the new-file line before it and the next line that survives. Context lines are excluded | `203-264` |
| Match | A mutant is kept if any line of its span, `start.line..=end.line`, is affected. A `FnValue` span covers the whole function body, so any affected line in a body selects all of that function's body replacements. An operator mutant spans only the operator | `116-140`; `src/visit.rs:342-345, 620, 756-762` |
| New files | Every line is an insertion, so every mutant of the file is selected, provided the file is reachable through `mod` | `203-264` (derived) |
| Renamed files | The new path is used; a pure rename contributes nothing | `107, 356-389` |
| Working tree | Mutants come from the files on disk. For every diffed file that has mutants, the diff's new-side lines must equal the file, or the run exits 5 | `153-195` |
| Path base | The diff path is compared with the mutant's path relative to the cargo workspace root | `118`; `src/source.rs:123-125`; `src/package.rs:90-96` |
| No mutable code touched | `NoMutants` or `NoSourceFiles`, and exit 0 | `42-58, 141-151` |
| Order with other filters | Applied after discovery filters (`--package`, `--file`, `--re`, config) and before `--shard` | `src/main.rs:576-611`; `book/src/in-diff.md:16` |
| Test-only diffs | "a diff that only deletes or changes test code won't cause any mutants to run" | `book/src/in-diff.md:22` |

There is **no git-ref scoping**: no `--since`-like flag exists among the 27.1.0 arguments (`cm27.1.0:src/main.rs:137-493`). The documented PR workflow builds the diff with `git diff origin/${{ github.base_ref }}.. | tee git.diff`, then runs `cargo mutants --no-shuffle -vV --in-diff git.diff` (`cm27.1.0:examples/workflows/in-diff.yml:29-40`).

The other filters (all in `cm27.1.0:src/main.rs`):

- **`--file/-f GLOB` and `--exclude/-e GLOB`** (`358-361`, `349-352`). Files are examined, then excluded. A glob containing `/` matches the whole tree-relative path. Excluded files are still parsed, and their `mod`s are followed (`src/visit.rs:112-123`; `book/src/skip_files.md:15-31`).
- **`--re/-F` and `--exclude-re/-E`** (`338-347`, `354-356`) are regexes matched against the full name, line and column included (`src/options.rs:478-483`).
- **`--package/-p`** (`371-373`) and **`--workspace`** (`392-394`). Without either, cargo-mutants mutates the package that contains the start directory, or a virtual workspace's default members (`src/workspace.rs:131-170`).
- **`--list`** (`280-282`), **`--list-files`** (`284-286`) and **`--json`**, which the help says is "only for --list" (`447-449`) but `--list-files` uses too (`src/list.rs:44-64`).
- **`--iterate`** (`367-369`) skips names listed in the previous run's `caught.txt`, `unviable.txt` and `previously_caught.txt` (`src/output.rs:268-287`).

Since 27.0.0, CLI list values are **added to** the config file's lists. Only `--no-config` or `--config FILE` avoids the config's values (`cm27.1.0:NEWS.md:15-21`; `src/options.rs:350-357`).

A mutant's name is `<tree-relative path>:<line>:<col>: <description>` (`cm27.1.0:src/mutant.rs:158-269, 433-483`). Examples of the description part:

- `src/bin/factorial.rs:8:5: replace factorial -> u32 with 0` (a full name)
- `replace > with == in controlled_loop`
- `delete match arm …`
- `replace match guard … with true …`
- `delete field … from struct … expression …`

The same string serves as the JSON `name`, the regex-filter subject, the `.txt` line and the `--iterate` key (`src/mutant.rs:117-138`; `src/options.rs:478-483`; `src/output.rs:221`; `src/visit.rs:45-53`).

These names are not stable enough to bind a reviewed decision to one mutant:

- **Edits move them.** The line and column change with any edit above the mutant. The book says "if you insert or move text in a source file, some mutants may be re-tested" (`cm27.1.0:book/src/iterate.md:23`).
- **Versions change them.** Name presentation may change between versions (`book/src/stability.md:21`).
- **Uniqueness is not enforced.** The code does not guarantee unique names; log names are de-duplicated with a `_NNN` suffix (`src/output.rs:171-189`).

### 2.6 Config file (Q6)

The config is read from `<workspace root>/.cargo/mutants.toml`, or from `--config FILE`. **`--no-config`** ignores it, and the two flags conflict (`cm27.1.0:src/main.rs:151-163, 552-558`; `src/config.rs:104-115`). An unknown key is rejected with "unknown field `wobble`" and a non-zero exit (`src/config.rs:28-30`; `cm27.1.0:tests/main.rs:3423-3439`). `cargo mutants --emit-schema=config` prints the JSON schema (`src/main.rs:626-634`).

The keys are defined in `cm27.1.0:src/config.rs:35-94`, and the merge rules in `src/options.rs:282-404`:

| Key | Effect | Changes the population? | Changes test commands? |
| --- | --- | --- | --- |
| `examine_globs`, `exclude_globs` | file include and exclude globs, merged with `-f` and `-e` | **yes** | |
| `examine_re`, `exclude_re` | name regexes, merged with `-F` and `-E` | **yes** | |
| `skip_calls` | do not mutate inside calls to these names; merged with `--skip-calls` | **yes** | |
| `skip_calls_defaults` | default `true`, which also skips `with_capacity` | **yes** | |
| `error_values` | adds `Err(<expr>)` `FnValue` mutants | **yes (adds)** | |
| `additional_cargo_args` | appended to every cargo call | | **yes** |
| `additional_cargo_test_args` | appended to `cargo test` only | | **yes** |
| `test_tool` | `cargo` or `nextest` | | **yes** |
| `test_package`, `test_workspace` | which packages' tests run for each mutant | | **yes** |
| `profile` | cargo profile | | **yes** |
| `features`, `all_features`, `no_default_features` | feature selection | (build outcome) | **yes** |
| `cap_lints` | adds `--cap-lints=warn` through `CARGO_ENCODED_RUSTFLAGS` | (viability) | **yes** |
| `timeout_multiplier`, `build_timeout_multiplier`, `minimum_test_timeout` | timeout arithmetic | (timeout outcomes) | |
| `copy_vcs`, `copy_target`, `gitignore` | what is copied into scratch dirs | | |
| `output` | where `mutants.out` goes | | |
| `sharding` | `slice` or `round-robin` | | |

### 2.7 Inline and automatic skips (Q7)

- **`mutants::skip` attributes.** `#[mutants::skip]`, and `mutants::skip` nested inside `cfg_attr` (for example `#[cfg_attr(test, mutants::skip)]`), are honoured wherever they appear:
  - files (`#![…]`)
  - `mod`, `impl` and `trait` blocks
  - functions
  - expressions that carry attributes: calls, method calls, binary, unary, `match` and struct literals

  The **`cfg_attr` predicate is not evaluated** (`cm27.1.0:src/visit.rs:392-432, 435-569, 572-577, 625-630, 645-653, 703-709, 918-943`; `book/src/attrs.md:9-17, 53-65`). Detection matches the path text `mutants::skip`. The attribute needs an ordinary dependency (not a dev-dependency) on the `mutants` crate (`book/src/attrs.md:5-7`). That crate's `skip` is a no-op `#[proc_macro_attribute]` whose doc says it "can currently only be applied to functions" ([mutants 0.0.4][mutants-api], `src/lib.rs`).
- **Skipped automatically:**
  - items under `#[cfg(test)]` (a top-level `test` in `cfg(...)`)
  - any attribute whose path ends in `test`, such as `#[test]` or `#[tokio::test]`
  - `unsafe fn`
  - methods and trait default methods named `new`
  - whole `impl Default for …` blocks
  - empty function bodies
  - the arguments of calls matching `skip_calls` (default `with_capacity`)

  Sources: `cm27.1.0:src/visit.rs:392-422, 454-516, 850-901`; `src/options.rs:312-325`.
- **No comment-based skip.** The walker inspects attributes only (`cm27.1.0:src/visit.rs:859-943`).

### 2.8 Timeouts and process handling (Q8)

| Item | Behaviour | Source |
| --- | --- | --- |
| Default test timeout | `max(minimum, ceil(baseline test seconds × multiplier))`, with the multiplier defaulting to 5.0 and the minimum to 20 s. The minimum comes from `--minimum-test-timeout`, the `CARGO_MUTANTS_MINIMUM_TEST_TIMEOUT` env var or the config key | `cm27.1.0:src/timeouts.rs:56-70`; `src/options.rs:287-291`; `src/main.rs:288-294` |
| `--timeout/-t SECS` | An explicit test timeout, which conflicts with `--timeout-multiplier`. It also bounds the baseline test, which otherwise has no limit. Its help says "all cargo commands", but it does not apply to the build or check phases | `src/main.rs:313-319`; `src/timeouts.rs:20-26, 56-58`; `src/lab.rs:282-285` |
| `--timeout-multiplier` | Overrides the config's `timeout_multiplier` | `src/main.rs:317-319`; `src/options.rs:386` |
| Baseline skipped | The test timeout falls back to 300 s with a warning; `--check` uses 0 | `src/timeouts.rs:49-78` |
| Build timeout | None by default since 24.7.1. Set one with `--build-timeout SECS`, or with `--build-timeout-multiplier` times the baseline build time | `src/timeouts.rs:80-96`; `src/main.rs:232-238`; `NEWS.md:185-187` |
| Recording | The phase's `process_status` becomes `"Timeout"`, the summary becomes `"Timeout"`, the name goes to `timeout.txt`, and the run exits 3 | `src/process.rs:105-121`; `src/outcome.rs:236-240, 278-279`; `src/output.rs:217` |
| Killing | On Unix, the child runs in its own process group (`process_group(0)`) and gets `killpg(SIGTERM)`, then a blocking `wait()`. 27.1.0 never escalates to SIGKILL. On Windows, `Child::kill()` reaches the direct child only | `src/process/unix.rs:14-38`; `src/process.rs:123-139`; `src/process/windows.rs:9-12` |

### 2.9 Baseline (Q9)

`--baseline` is `run` (the default) or `skip`, and has no config key (`cm27.1.0:src/main.rs:110-118, 228-230`; `book/src/baseline.md:5`). The baseline builds and tests the unmutated scratch copy for every package that has selected mutants. If it fails or times out, the run logs "cargo {phase} failed in an unmutated tree, so no mutants were tested", writes `outcomes.json` holding only the baseline, and exits 4 (`cm27.1.0:src/lab.rs:69-85, 179-191`; `src/outcome.rs:112-117`). With `skip`, nothing checks that the tests pass. The book warns: "cargo-mutants will probably report that all or most mutations were caught" (`book/src/baseline.md:7-9`).

### 2.10 Parallelism, isolation, sharding, test selection, order (Q10)

| Item | Behaviour | Source |
| --- | --- | --- |
| Scratch copies | By default the workspace is copied to a temp dir, with reflinks where the filesystem allows. VCS dirs, the top-level `target/` and `mutants.out*` are left out. Each job gets one copy, reused across its mutants | `cm27.1.0:src/copy_tree.rs:28, 72-112`; `src/lab.rs:90-113`; `book/src/build-dirs.md` |
| `--in-place` | Mutates the source tree itself. Conflicts with `--jobs` and with the copy options | `src/main.rs:183-190`; `book/src/in-place.md` |
| `--jobs/-j N` | Default 1, from `CARGO_MUTANTS_JOBS` if set, with a warning above 8. The number of threads is min(jobs, mutants). A GNU jobserver, on by default with one task per CPU, caps compiler processes across jobs | `src/main.rs:261-278`; `src/lab.rs:52-60, 94`; `src/options.rs:388-394` |
| `--shard k/n` | Zero-based, with k < n. `--sharding slice` gives contiguous chunks and is the default since 26.0.0; `round-robin` assigns mutant `i` to shard `i % n`. Sharding is applied after `--in-diff`, and shards do not coordinate | `src/shard.rs:19-80`; `src/main.rs:609-611`; `NEWS.md:55`; `book/src/shards.md` |
| Tests per mutant | By default only the mutated package's tests run (`--package=<name>@<ver>`). `--test-workspace=true` runs `--workspace`, and `--test-package` runs the named packages. The baseline runs the mutated packages | `src/options.rs:293-310`; `src/lab.rs:179-191, 245-251`; `src/cargo.rs:139-150` |
| `--test-tool nextest` | Runs `cargo nextest run`, with `--no-run` for the build. nextest does not run doctests | `src/cargo.rs:99-121`; `book/src/nextest.md:35-37` |
| Order | Discovery order is deterministic: packages sorted by name, target roots sorted, `mod` followed breadth-first, AST order within files. Since 26.0.0 that is also the run order. `--shuffle` randomizes after sharding, with no seed option | `src/package.rs:36-44, 112-114`; `src/visit.rs:94-120`; `src/main.rs:296-311`; `src/options.rs:379`; `src/lab.rs:41-43`; `NEWS.md:49` |

### 2.11 Features and toolchain (Q11)

The arguments reach cargo as follows:

- **Feature flags.** `--features` (repeatable, passed through unparsed), `--no-default-features` and `--all-features` reach every check, build and test call.
- **Cargo arguments.** `--cargo-arg/-C` reaches every call. `--cargo-test-arg`, and anything after `--`, reach the test phase only.
- **Config lists** are appended after the CLI values.

Sources: `cm27.1.0:src/main.rs:240-255, 321-335`; `src/cargo.rs:151-163`; `src/options.rs:328-336`; `book/src/cargo-args.md:28, 77`.

cargo-mutants always passes `--verbose` and sets `INSTA_UPDATE=no` and `INSTA_FORCE_PASS=0` (`src/cargo.rs:47-53, 138`). It ignores rust flags in `.cargo/config.toml` (`book/src/limitations.md:37`).

For the toolchain, it re-invokes the cargo named in `$CARGO`, which cargo sets when it runs a subcommand, "so that we get the matching toolchain" (`src/cargo.rs:85-91`; `NEWS.md:768`). It never reads `rust-toolchain.toml` itself, and the file is copied into scratch dirs with the rest of the tree. Whether rustup re-resolves it inside the copy is **unverified** (§6).

### 2.12 No-coverage outcome (Q12)

There is none: no coverage measurement and no "no coverage" status. Every mutant runs the full tests of its selected packages, and a mutant no test reaches reports `MissedMutant` (`cm27.1.0:src/outcome.rs:328-338`; `src/lab.rs:245-252`; `book/src/vs-coverage.md:24-27`).

### 2.13 Book text that disagrees with the 27.1.0 source

| Book statement | 27.1.0 source |
| --- | --- |
| "By default, the order in which mutants are tested is randomized" (`book/src/stability.md:7`) | Source order is the default; `--shuffle` opts in (`src/main.rs:296-311`; `src/options.rs:379`; `NEWS.md:49`) |
| `<` → `==`, `>` and `>` → `==`, `<` (`book/src/mutants.md:84-85`) | `<=` and `>=` are also generated (`src/visit.rs:589-590`; the test at `src/mutant.rs:476-482`) |
| CLI `-f`/`-e` replace the config's globs (`book/src/skip_files.md:55`) | Combined since 27.0.0 (`src/options.rs:354-357`; `NEWS.md:15-21`) |
| No attribute can skip a whole module (`book/src/skip_files.md:33`) | File and `mod` skips are honoured (`src/visit.rs:425-432, 529-535`; `book/src/attrs.md:53-65`) |
| Logs live in `logs/` (`book/src/mutants-out.md:26`) | They live in `log/` (`src/output.rs:139-140, 301`) |
| `--test-workspace` and `--test-package` also apply to the baseline (`book/src/workspaces.md:43-45`) | The baseline runs the mutated packages (`src/lab.rs:179-191`) |
| The multiplier timeouts cannot be used with `--in-place` (`book/src/timeouts.md:50-52`) | Unit tests apply both multipliers under `--in-place` (`src/timeouts.rs:119-155`) |
| `--timeout`: "Maximum run time for all cargo commands" (`src/main.rs:313`) | Test phase only (`src/lab.rs:282-285`; `src/timeouts.rs:80-96`) |
| Exit 70 means "Some internal error occurred" (`book/src/exit-codes.md:20`) | Runtime errors exit 1 through `Termination`; 70 comes only from unexpected clap codes (`src/main.rs:501-505`) |

## 3. muex 0.13.1

### 3.1 Package facts (Q1)

| Question | Finding | Source |
| --- | --- | --- |
| Latest | **0.13.1, 2026-11-09T07:21Z**, published by `mudasobwa` | [hex API release][hex-muex-0131] |
| Release history | 30 releases, all in 2026. Dates are UTC.<ul><li>Jan: 0.1.0 and 0.2.0 (01-18); 0.3.0 and 0.3.1 (01-19); 0.3.2 (01-20); 0.3.3 (01-29)</li><li>Mar: 0.4.0, 0.5.0 and 0.5.1 (03-19)</li><li>Apr: 0.6.0 (04-04), **retired** with "Unintentially published broken impl, use 0.6.1+ instead" (reason `security`); then 0.5.2, 0.5.4, 0.5.5 and 0.6.1 (04-05)</li><li>Jun: 0.6.2 (06-26); 0.7.0 and 0.8.0 (06-27); 0.8.1 (06-28)</li><li>Aug: 0.8.2 (08-19); 0.8.3 (08-24); 0.9.0 (08-26); 0.9.1 (08-27)</li><li>Sep: 0.10.0 (09-12); 0.11.0 and 0.11.1 (09-13); 0.11.2 (09-14)</li><li>Oct: 0.11.3 (10-05); 0.12.0 (10-21)</li><li>Nov: 0.13.0 (11-03); 0.13.1 (11-09)</li></ul> | [hex API package][hex-muex] |
| Licence | MIT. The `LICENSE` file reads "Copyright (c) 2026 Oeditus" | [hex API][hex-muex]; `muex0.13.1:LICENSE:1-3`; `muex0.13.1:mix.exs:121` |
| Downloads on 2026-12-01 | 35,955 in all, 24,651 recent, **2,355 in the past week**, 480 in the past day; 3,211 for 0.13.1 alone | [hex API][hex-muex]; [release][hex-muex-0131] |
| Owners and maintainers | The hex owner is `mudasobwa` (am@oeditus.com). `mix.exs` lists maintainers `["Aleksei Matiushkin"]`. The hex API's `meta.maintainers` is empty | [hex API][hex-muex]; `muex0.13.1:mix.exs:122` |
| Source repository | https://github.com/Oeditus/muex (the hex `links.GitHub`). Docs are at https://hexdocs.pm/muex, which redirects to muex.hexdocs.pm | [hex API][hex-muex] |
| Elixir and OTP | `elixir: "~> 1.14"` in `mix.exs` and in the release metadata. No OTP requirement is declared. CI tests only Elixir 1.18 and 1.20 against OTP 27 and 29 | `muex0.13.1:mix.exs:12`; [release][hex-muex-0131]; `ci.yml@v0.13.1:10-32` |
| Runtime dependencies | `jason ~> 1.4` (non-optional) is the only one. `ex_doc`, `excoveralls`, `credo` and `dialyxir` are dev or test only | [release][hex-muex-0131]; `muex0.13.1:mix.exs:75-86` |
| Distribution | <ul><li>the hex package, which provides `mix muex` once added as a dependency</li><li>`mix archive.install hex muex`</li><li>per-release GitHub assets: the escript `muex`, the archive `muex-<v>.ez`, and `muex.sha256` and `muex-archive.sha256`</li></ul> | `muex0.13.1:README.md:29-81`; [releases API][muex-releases]; `release.yml@v0.13.1:45-64` |

### 3.2 Entry points, every flag, and the spec's claims (Q2)

muex has three entry points:

- **`mix muex`**, the Mix task (`muex0.13.1:lib/mix/tasks/muex.ex:66-101`).
- **The escript `muex`** (`lib/muex/cli.ex:14-99`). It also takes `-h`/`--help` and `-v`/`--version`, but only as the first argument (`cli.ex:18-33`).

  These two share `Muex.Config.from_args/1`.
- **`mix muex.install`** exists only when Igniter is loaded. It appends `/cover/`, `/muex-report.json` and `/muex-report.html` to `.gitignore` (`lib/mix/tasks/muex.install.ex:1-32`).

Every switch is parsed with `OptionParser.parse(args, strict: …)` (`muex0.13.1:lib/muex/config.ex:161-201`; defaults at `config.ex:131-159, 205-255`):

| Flag | Type | Default | Effect |
| --- | --- | --- | --- |
| `--files`, `--path` | string, comma list | `lib`, or `apps/<app>/lib` with `--app` | source dirs, files or globs |
| `--test-paths` | string, comma list | `test`, or `apps/<app>/test` with `--app` | a dir expands to `dir/**/*_test.exs`; a glob is used as is; a file is taken literally |
| `--app` | string | none | umbrella app shortcut |
| `--project-root` | string | the nearest `mix.exs` above the first `--files` path, lifted to an umbrella root | |
| `--language` | string | `elixir` (or `erlang`) | language adapter |
| `--mutators` | string, comma list | every mutator that supports the language | an unknown name is an error |
| `--mutator-paths` | string, comma list | none | compiles `**/*.ex` from these dirs at run time and adds any module implementing `Muex.Mutator` |
| `--concurrency` | integer | `System.schedulers_online()` | number of parallel workers |
| `--timeout` | integer, ms | 10000 | bound on each mutant's `mix test` |
| `--deadline-minutes` | float > 0 | none | stop starting mutants; the report is partial |
| `--fail-at` | integer | 80 | threshold applied to the low score |
| `--format` | `terminal`, `json` or `html` | `terminal` | report format |
| `--output` | path | none | report file; needs `json` or `html` |
| `--min-score` | integer | 20 | file-filter threshold |
| `--max-mutations` | integer | 0 (unlimited) | truncates the mutation list |
| `--no-filter` | boolean | false | turns off the file filter |
| `--verbose` | boolean | false | prints pre-run counts (`Found M equivalent mutant(s)` and, when testable mutants remain, `Testing N mutation(s)`) before sandbox creation (§3.4) |
| `--optimize`, `--no-optimize` | boolean | optimizer **on** | lossy optimizer |
| `--optimize-level` | `conservative`, `balanced` or `aggressive` | `balanced` | optimizer preset |
| `--min-complexity`, `--max-per-function` | integer | from the level (2 and 20 at `balanced`) | optimizer overrides |
| `--tce`, `--no-tce` | boolean | **on** | Trivial Compiler Equivalence |
| `--since` | string (git ref) | none | line scoping (§3.6) |
| `--coverage-guided` | boolean | false | per-line test selection |
| `--keep-metadata-mutations` | boolean | false | keeps `line: 0` mutations |
| `--preset` | `none`, `phoenix`, `ecto` or `ash` | `none` | DSL pruning (§3.8) |
| `--mirror` | string, comma list | `config :muex, mirror:`, else none | extra top-level dirs linked into sandboxes; `lib`, `test`, `deps`, `_build`, `apps`, `config` and `.git` are refused |

Invalid options produce `{:error, "Invalid options: …"}`, and positional arguments are ignored (`config.ex:193-201`). The Mix task's own option list omits `--project-root` and `--mutator-paths` (`lib/mix/tasks/muex.ex:9-37`).

The spec's claims are at `spec.md` §15 Q8 (line 1584) and in the §11 row (line 1181):

| Claim | Verdict | Evidence |
| --- | --- | --- |
| "has `--since <ref>` for PR scoping" | **Confirmed**, and present since at least 0.8.0 | `muex0.13.1:lib/muex/config.ex:183`; `lib/muex/git_diff.ex:38-49`; `config.ex` of 0.8.0, 0.11.0 and 0.12.0 |
| "`--preset phoenix`" | **Confirmed** | `config.ex:189, 536-562, 589-610` |
| "`--fail-at`" | **Confirmed**: an integer, default 80, compared with the pessimistic score | `config.ex:172, 233`; `lib/mix/tasks/muex.ex:88-98` |
| "MIT" | **Confirmed** | [hex API][hex-muex]; `muex0.13.1:LICENSE:1` |
| "last release 2026" | **Confirmed**: 0.13.1 on 2026-11-09 | [hex API][hex-muex] |
| "~2.8k downloads/week" | **Not confirmed**: 2,355 for the week to 2026-12-01. The API keeps no history, so the 2026-10-29 figure cannot be checked | [hex API][hex-muex] |
| "`--since` works per umbrella app" (the spec's VERIFY item) | **Source reading only.** The diff runs at the umbrella root and is intersected with the `--app` file set (§3.6, §3.7). Not executed | `muex0.13.1:lib/muex.ex:150-170`; `config.ex:612-636` |

### 3.3 Mutators (Q3)

muex ships 18 mutators, listed below from each file's `description/0` and `supported_languages/0` in `muex0.13.1:lib/muex/mutator/*.ex`. A mutator's `--mutators` name is the last segment of its module name, underscored (`config.ex:452-457`).

| Name | Mutation | Languages |
| --- | --- | --- |
| `arithmetic` | `+ - * /` | Elixir, Erlang |
| `boolean` | `and`, `or`, `&&`, `\|\|`, `not`, `true`/`false` | Elixir, Erlang |
| `comparison` | `== != > < >= <=` | Elixir, Erlang |
| `conditional` | `if`, `unless`, `case` | Elixir, Erlang |
| `extended_math` | `div`, `rem`, bitwise operators | Elixir, Erlang |
| `function_call` | removes calls, swaps arguments | Elixir, Erlang |
| `invert_negatives` | `-x` → `x` | Elixir, Erlang |
| `literal` | numbers, strings, lists, atoms | Elixir, Erlang |
| `negate_conditionals` | relational operator → its complement | Elixir, Erlang |
| `return_value` | return values → type-appropriate zero values | Elixir, Erlang |
| `statement_deletion` | deletes a statement from a block | Elixir, Erlang |
| `case_clause`, `cond_clause`, `with_clause` | deletes a clause | Elixir |
| `enum_semantics` | Enum function → its opposite | Elixir |
| `guard` | `when` guard → `true` | Elixir |
| `map_semantics` | `Map.put`/`Keyword.put` → `put_new` | Elixir |
| `pipe` | drops a pipe stage | Elixir |

Mutations come from a pre-order walk of the AST that `Code.string_to_quoted` returns. The walk always prunes, for every mutator:

- alias segments
- `use`, `import`, `alias` and `require`
- doc and typespec attributes: `@doc @moduledoc @typedoc @type @typep @opaque @spec @callback @macrocallback @behaviour @impl @derive @enforce_keys`
- keyword keys
- capture arities

Sources: `muex0.13.1:lib/muex/mutator.ex:151-246, 405-419`.

Each mutation is `%{ast, mutator, description, location: %{file, line}}`, plus the internal fields `original_ast`, `original_line`, `ast_path` and `function_complexity` (`mutator.ex:72-82, 256-273`). The mutated file is the whole AST printed again with `Macro.to_string/1` (`lib/muex/compiler.ex:70-74, 145-153`; `lib/muex/language/elixir.ex:21-26`).

### 3.4 Outcomes and reports (Q4)

The statuses are `:killed | :survived | :invalid | :timeout | :equivalent | :no_coverage` (`muex0.13.1:lib/muex/runner.ex:8`; `lib/muex/reporter.ex:130`). Lines below are in `lib/muex/worker_pool.ex` unless named:

| Status | Assigned when | Source |
| --- | --- | --- |
| `killed` | `mix test` printed a recognisable ExUnit summary with at least one failure, or exited non-zero with 0 failures counted. `error` holds the first failure block | `927-928, 950-963`; `test_runner/port.ex:244-248` |
| `survived` | the summary shows 0 failures and at least one test ran | `921` |
| `no_coverage` | under `--coverage-guided`, the line is executable but no test covers it. Also, with or without coverage guidance, when the chosen tests ran 0 tests because all were excluded, skipped or invalid | `704-707, 822-843, 914-919` |
| `timeout` | the `mix test` port exceeded `--timeout` | `930`; `port.ex:119-135` |
| `invalid` | <ul><li>the mutated source could not be produced or written</li><li>a compile error, or a run with no ExUnit summary, that does not recur once the mutant is removed</li><li>no test files were selected</li><li>a worker crash</li></ul> | `418-469, 728-730, 787-807, 858-882, 896-912, 935` |
| `equivalent` | before the run, when `Muex.Equivalence` (AST identity rules or the mutator's flag) judges the mutant equivalent; or under TCE, when the mutant compiles to the same BEAM once line info is stripped | `muex.ex:213-231`; `713-716`; `tce.ex:20-45`; `equivalence.ex:29-34, 50-56` |

Some outcomes stop or refuse the whole run, and then nothing is scored:

- **Broken run:** a compile error or missing summary that also occurs once the mutant is removed.
- **Refused before any mutant runs:** an empty test selection, which happens in any project.
- **Refused in umbrellas only:** a red or zero-test baseline, a sandbox that fails to compile, or files outside `apps/<app>/`.

Sources: `worker_pool.ex:253-290, 295-314, 316-376, 745-784`; `sandbox.ex:105-133, 283-308`. With `--deadline-minutes`, mutants not yet started are dropped and the report is marked partial (`worker_pool.ex:477-489, 679-686`).

Reports (`muex0.13.1:lib/muex.ex:387-429`):

- **Terminal:** counts, the score as `low%` or `low%..high%`, and each survivor with its file:line, patch and test files (`reporter.ex:41-101, 205-228`).
- **JSON:** `--format json` prints to stdout, or `--output FILE` writes a file and prints one summary line (`muex.ex:389-395, 420-429`; `reporter/json.ex:58-115`). Its shape:

```text
{ summary: { total, killed, survived, invalid, timeout, equivalent, no_coverage,
             mutation_score_low, mutation_score_high
             [, partial: true, mutations_run, mutations_total] },
  mutations: [ { status, mutator, description, location: {file, line},
                 patch: {before, after} | null, duration_ms, error, test_files } ] }
```

- **HTML:** `muex-report.html`, or the `--output` path (`muex.ex:397-410`).

The score has two bounds, each rounded to 2 decimals:

- `low = killed / (killed + survived + timeout)`
- `high = (killed + timeout) / (killed + survived + timeout)`

Invalid, equivalent and no_coverage mutants are left out, and a zero denominator gives 0.0 (`muex.ex:362-383`; `reporter.ex:137-152`; `reporter/json.ex:67-74`).

`total` counts every result, equivalent and no_coverage included (`reporter/json.ex:59, 76-86`). It does not count mutants removed by the file filter, the optimizer, the line-0 drop or `--max-mutations`, because those never become results (§3.9).

The JSON gives no mutant an identifier beyond its file, line, mutator and description. Two identical mutations on one line differ only in the internal `ast_path`, which the report omits (`mutator.ex:256-266`; `reporter/json.ex:99-115`). Entries appear in completion order (`worker_pool.ex:643-655, 686`).

No stability policy for the format was found in the README, USAGE or CHANGELOG. The 0.13.x line added `equivalent` and `no_coverage` and changed what `total` counts (CHANGELOG.md@v0.13.1, Unreleased, "Equivalent Mutants").

Under `--verbose`, muex prints its pre-run counts after mutation generation and `Muex.Equivalence` splitting (`muex0.13.1:lib/muex.ex:142-146`) and before any sandbox, baseline or mutant starts (`lib/muex/worker_pool.ex:262`): first `Found M equivalent mutant(s)` (`lib/muex.ex:219`), then `Testing N mutation(s)` (`lib/muex.ex:275`), which is omitted whenever `N = 0`. Report emission differs across the zero-testable-mutation paths:

- **No-files early exit** (`lib/muex.ex:86-88`): the sole path that skips `Muex.Equivalence`; prints neither `Found` nor `Testing`, removes `--output`'s probe file (`lib/muex.ex:103-115`), and writes no report.
- **Zero mutations `{[], []}`** (`lib/muex.ex:145`, including when `--since` drops every file or line at `lib/muex.ex:117-138, 165-170`, or when kept files yield no mutations): `Muex.Equivalence` still prints `Found 0 equivalent mutant(s)` (`lib/muex.ex:219`) under `--verbose`, omits `Testing N mutation(s)`, removes `--output`'s probe file (`lib/muex.ex:103-115`), and writes no report.
- **Only equivalents `{[], [_ | _]}`** (`lib/muex.ex:144`): `Muex.Equivalence` prints `Found M equivalent mutant(s)` (`lib/muex.ex:219`) under `--verbose`, omits `Testing N mutation(s)` (`lib/muex.ex:275`), starts no sandboxes, baselines or tests (`worker_pool.ex:262`), and invokes `report_unscored/2` (`lib/muex.ex:321-326`), which **writes the configured report** (including JSON to `--output`) holding the `M` `equivalent` entries.

In all three zero-testable-mutation paths (including `{[], [_ | _]}` after `report_unscored/2` has written its report), `mix muex` prints its empty-selection message (`lib/mix/tasks/muex.ex:76-77`).

### 3.5 Exit codes and `--fail-at` (Q5)

| Situation | `mix muex` | escript `muex` | Source |
| --- | --- | --- | --- |
| Invalid option or config error | 1 (`Mix.raise`, default exit status 1) | 1 | `muex0.13.1:lib/mix/tasks/muex.ex:67-69`; `lib/muex/cli.ex:42-45`; [Mix.raise/2][mix-raise] |
| Run error: git diff failed, `--output` unwritable, sandbox refusal, broken run, red baseline | 1 | 1 | `lib/muex.ex:83, 154-163, 338`; `lib/mix/tasks/muex.ex:72-74`; `cli.ex:90-92` |
| Zero mutations: no files (`lib/muex.ex:86-88`) or `{[], []}` when nothing is mutable under `--since` (`lib/muex.ex:117-138, 165-170`), everything is filtered, or kept files yield no mutations (`lib/muex.ex:145`); writes no report (`lib/muex.ex:103-115`) | **1 whenever `--fail-at` > 0** ("Mutation score 0.0% is below threshold …"; prints empty-selection message at `lib/mix/tasks/muex.ex:76-77`; CHANGELOG records exit 1 as a 0.9.0 change, issue #22) | **0** ("No mutations to test; nothing to score.") | `lib/muex.ex:86-88, 103-115, 117-138, 145, 165-170`; `lib/mix/tasks/muex.ex:76-87`; `cli.ex:67-71`; CHANGELOG.md@v0.13.1, 0.9.0 |
| Only equivalents (`{[], [_ | _]}` at `lib/muex.ex:144`): `report_unscored/2` (`lib/muex.ex:321-326`) writes the JSON/configured report of `M` `equivalent` entries without starting sandboxes, baselines or tests | **1 whenever `--fail-at` > 0** (`mix muex` still prints the same empty-selection message at `lib/mix/tasks/muex.ex:76-77` and applies `--fail-at` to score 0.0) | **0** ("No mutations to test; nothing to score.") | `lib/muex.ex:144, 219, 321-326`; `lib/mix/tasks/muex.ex:76-87`; `cli.ex:67-71`; `worker_pool.ex:262` |
| `score_low < fail_at` | 1 | 1 | `lib/mix/tasks/muex.ex:88-98`; `cli.ex:73-86` |
| Any other run | 0 | 0 | same |

`--fail-at` compares the pessimistic bound, which counts timeouts as survived, with an integer threshold. If no result is scorable, because every one is invalid, equivalent or no_coverage, the score is 0.0. A partial deadline run is judged on the mutants that ran, so it can pass; USAGE advises "check `partial` in the JSON report when a passing exit status must mean a complete run" (`lib/mix/tasks/muex.ex:88-98`; `lib/muex.ex:369-380`; `muex0.13.1:USAGE.md:349-359`).

### 3.6 `--since` (Q6)

| Aspect | Behaviour | Source |
| --- | --- | --- |
| Command | `git diff --no-ext-diff --unified=0 --no-color --relative <ref>...HEAD`, run in the project root through `System.cmd` | `muex0.13.1:lib/muex/git_diff.ex:38-49` |
| Range | Three dots: the changes on `HEAD` since its merge base with `<ref>`. Only **committed** changes count. The working tree is not diffed, but sources are read from disk | `git_diff.ex:28-36`; `lib/muex/loader.ex:90-98` |
| Granularity | Line level. The new-side hunk ranges (`+start,count`) become line sets, and a mutation is kept only if its single reported `location.line` is in its file's set. Files outside the diff are dropped before generation | `git_diff.ex:10-26, 59-69, 81-97`; `lib/muex.ex:117-138, 165-170` |
| Deletions | Pure-deletion hunks (`count` 0) and deleted files (`+++ /dev/null`) contribute nothing | `git_diff.ex:74-97` |
| New files | Every line is in the set, so every mutation of a new file is kept | `git_diff.ex:81-97` (derived) |
| Renames | The path comes from the `+++` line. Rename detection is left to git's own config, which muex does not set | `git_diff.ex:41, 77-79` |
| Prefix | Only a literal `b/` is stripped. No `--src-prefix`, `--dst-prefix` or `--no-prefix` is passed | `git_diff.ex:41, 101-104` |
| Paths | Diff paths are relative to the project root (`--relative`) and expanded against it. Loaded file paths are expanded against the current directory | `git_diff.ex:62-68, 71-72`; `lib/muex.ex:167-170` |
| Errors | A non-zero git exit, or `git` missing, gives `{:error, "git diff against <ref> failed: …"}` and exit 1 | `git_diff.ex:43-48`; `lib/muex.ex:154-163` |
| Input | There is no diff-file option; the ref is the only input | `config.ex:161-190` |
| Umbrella | The project root is the umbrella root, so the diff covers every app. With `--app`, only `apps/<app>/lib` files are loaded, so only that app's changed lines survive | `config.ex:336-366, 612-636`; `lib/muex.ex:165-170` |
| History | `--relative` was added in 0.11.0, to fix "`--since` in a Subdirectory"; 0.8.0 lacked it. `--no-ext-diff` was added in 0.12.0 | `git_diff.ex` of 0.8.0, 0.11.0 and 0.12.0; CHANGELOG.md@v0.13.1 |

### 3.7 Umbrella projects (Q7)

- **One app at a time.** `--app <app>` sets the files to `apps/<app>/lib` and the test paths to `apps/<app>/test`, unless those flags are given. The project root resolves to the umbrella root (`muex0.13.1:lib/muex/config.ex:40-42, 336-366, 612-636`).
- **From the root, without `--app`.** The default `--files lib` names the root's own `lib`, so any set of apps must be listed through `--files` and `--test-paths`, as comma lists or globs (`config.ex:336-366`; `lib/muex/loader.ex:56-76`). A directory glob such as `apps/*/lib` matches nothing, because globbed paths are kept only if they end in `.ex` or `.exs` (`loader.ex:56-60, 78-81`).
- **What counts as an umbrella.** Any project root that has an `apps/` directory (`lib/muex/sandbox.ex:191-192`). For an umbrella, muex:
  - clones `apps/` and `_build/<env>` copy-on-write into each sandbox, and links every other top-level entry and the project's siblings, except `.git`
  - compiles each sandbox once before any mutant runs
  - refuses mutants outside `apps/<app>/`
  - runs a baseline of the selected tests

  Sources: `sandbox.ex:12-23, 77-133, 162-170, 212-308`; `worker_pool.ex:316-376`.

### 3.8 Execution model (Q8)

| Aspect | Behaviour | Source |
| --- | --- | --- |
| Per mutant | No hot-swapping inside the muex VM. muex writes the mutated source into a sandbox copy, padded with trailing newlines so Mix sees a new size, and deletes the module's stale `.beam`. It then runs `mix test --max-failures 1 --no-deps-check --no-archives-check <test files>` as a separate OS process with `MIX_ENV=test`, and restores the sandbox file afterwards | `muex0.13.1:lib/muex/sandbox.ex:310-432`; `lib/muex/test_runner/port.ex:1-11, 75-114`; `worker_pool.ex:861-882` |
| Sandboxes | Each lives at `System.tmp_dir!()/muex_sandboxes_<pid>_<ms>_<n>/worker_<i>`, and there are at most min(concurrency, distinct mutated files). For a plain project, muex links these into the sandbox: `mix.exs`, `mix.lock`, `.formatter.exs`, `.credo.exs`, `config/`, `priv/`, `deps/`, the test paths, each `lib/` file, and `_build/<env>/lib/*`. It deep-copies the mutated app's build on first use | `sandbox.ex:43-75, 194-210, 455-473, 615-644, 840-862`; `worker_pool.ex:258-266` |
| Concurrency | `--concurrency` workers. A per-file lock serializes the mutants of one file, and the next mutant comes from the unlocked file with the most pending mutants | `worker_pool.ex:1-16, 546-621` |
| Test selection | By default, the test files whose AST names the mutated file's module (through an alias, an import, a remote call, or a `describe`/`test` string); when there are none, **all** test files. Under `--coverage-guided`, muex first builds a `:cover` index per test file by running `mix test <file> --cover --export-coverage <name>` in the project root, which writes `cover/<name>.coverdata` there | `lib/muex/dependency_analyzer.ex:29-43, 75-83, 114-148`; `worker_pool.ex:818-854`; `lib/muex/coverage.ex:85-128` |
| Baseline | Umbrellas only: the selected test files run once unmutated, and a red or zero-test result refuses the run. A plain project gets **no** baseline; the code comment reads "A plain project's sandbox still shares the real build" | `worker_pool.ex:316-338` |
| Isolation | The child's environment is muex's own, with `MIX_ENV=test` set and nothing else changed (no `MIX_TEST_PARTITION`). `config/`, `deps/` and `priv/` are shared links | `port.ex:92-98`; `sandbox.ex:455-473` |
| `--preset phoenix` | Prunes, with their whole subtree, local calls named `attr slot embed_templates sigil_H scope pipeline pipe_through plug live live_session forward resources get post put patch delete options head on_mount`. When `--mutators` is not given, it also limits the mutators to `arithmetic boolean comparison conditional return_value statement_deletion` | `config.ex:536-562, 589-610`; `mutator.ex:413-417` |

### 3.9 Configuration and population-reducing mechanisms (Q9)

muex has no config file and reads no `mix.exs` keys. Configuration is CLI flags plus two application-env keys: `config :muex, languages: %{…}`, read at compile time, and `config :muex, mirror: [...]` (`muex0.13.1:lib/muex/config.ex:393-397, 511-513`).

The README and the `Muex.Config` moduledoc also document `config :muex, mutators: %{…}`, but no 0.13.1 code reads that key; the only `compile_env` and `get_env` calls are for `:languages` and `:mirror` (`README.md:269-287`; `config.ex:22-26`).

These mechanisms cut the population:

| Mechanism | Default | Reported? | Source |
| --- | --- | --- | --- |
| File filter. It skips:<ul><li>Mix tasks (`/mix/tasks/` paths or `Mix.*` modules)</li><li>Application and Supervisor modules</li><li>modules with three or more `@callback`s</li><li>protocols and their implementations</li><li>any path containing `/reporter`, `/formatter` or `/deps/`</li><li>files scoring below `--min-score` (20) on a heuristic</li></ul> | **on**; `--no-filter` turns it off | no | `lib/muex/file_analyzer.ex:23-96, 195-226`; `lib/muex.ex:172-189` |
| Optimizer at `balanced`: equivalence heuristics, `min_complexity` 2, clustering at 0.8, at most 20 per function, boundary mutations first | **on**; `--no-optimize` turns it off | no | `lib/muex/mutant_optimizer.ex:58-72, 140-162`; `config.ex:266-309`; `lib/muex.ex:233-249` |
| Drop mutations reported at `line: 0` | **on**; `--keep-metadata-mutations` turns it off | no | `lib/muex.ex:191-211` |
| `--max-mutations` | 0 (off) | no | `lib/muex.ex:251-256` |
| TCE | **on**; `--no-tce` turns it off | yes, as `equivalent` | `worker_pool.ex:713-716`; `config.ex:376-382` |
| `Muex.Equivalence` | always on | yes, as `equivalent` | `lib/muex.ex:213-231` |
| Uncovered lines under `--coverage-guided` | off | yes, as `no_coverage` | `worker_pool.ex:822-843` |
| Built-in pruning: aliases, directives, doc and spec attributes, keyword keys, capture arities | always on | no | `mutator.ex:151-205, 405-419` |
| `--preset` skip calls and focus mutators | `none` | no | `config.ex:536-610` |
| Test files (`_test.exs?$`) are not loaded, and files that fail to parse are skipped silently | always | no | `loader.ex:40-54`; `language/elixir.ex:40-44` |

There are **no inline skips**: neither the walker nor the loader consults any module attribute, comment or annotation in 0.13.1 (`mutator.ex:225-246, 405-419`; `loader.ex:40-107`).

### 3.10 Timeouts (Q10)

There is one knob, `--timeout <ms>` (default 10,000). It bounds each whole `mix test` port run: VM start, the incremental compile of the mutated module, and the selected tests. When it expires, muex kills the process tree (`pgrep -P` recursively, then `kill -9`) and records `:timeout` (`muex0.13.1:lib/muex/config.ex:139, 231`; `lib/muex/test_runner/port.ex:119-177`; `worker_pool.ex:930`).

The umbrella baseline uses the same bound. Umbrella sandboxes are compiled before the clock starts, but plain-project sandboxes are not warmed (`worker_pool.ex:342-345`; `sandbox.ex:96-100, 273-308`). Timeouts stay in the score's denominator: the low bound counts them as survived, the high bound as killed (`lib/muex.ex:367-380`).

### 3.11 Platform dependencies (Q11)

muex shells out to, or relies on:

- `git`, for `--since`
- `mix` on `PATH`, for each test run, the umbrella warm-up and coverage collection
- `pgrep` and `kill`, for timeouts; failures are rescued silently
- `cp -Rcp` on macOS, `cp -R --reflink=auto` on other Unix systems, and `File.cp_r!` elsewhere
- symlinks, through `File.ln_s!`
- `System.tmp_dir!()`

Sources: `git_diff.ex:43`; `port.ex:87, 143-177`; `sandbox.ex:249-271, 283-292, 864-888`; `coverage.ex:113`. CI runs on `ubuntu-latest` only (`ci.yml`, `escript.yml` and `release.yml` at v0.13.1). Behaviour on macOS and Windows is **unverified**.

### 3.12 Determinism (Q12)

The population is a deterministic function of the sources and flags. Generation is a pre-order AST walk, mutators are sorted by module name, and the optimizer has no random step. The only randomness is the deadline shuffle, seeded with the fixed `:rand.seed_s(:exsss, 0)` (`muex0.13.1:lib/muex/mutator.ex:232-246`; `config.ex:409-417`; `worker_pool.ex:502-526`; a grep of `lib/` for `:rand` and shuffle).

Execution and result order are not deterministic: workers pick files dynamically, and results are recorded in completion order (`worker_pool.ex:602-621, 643-655`). There is no seed flag and no ordering flag (`config.ex:161-190`). Whether `Path.wildcard` returns files in the same order on every filesystem was not checked.

### 3.13 Maturity signals (Q13)

| Signal | Value on 2026-12-01 | Source |
| --- | --- | --- |
| Releases | 30 in 10.5 months (2026-01-18 to 2026-11-09), one retired | [hex API][hex-muex] |
| Repository | created 2026-01-10; 35 stars, 13 forks; not archived | [GitHub API][muex-repo-api] |
| Issues and PRs | issues: 0 open, 14 closed; PRs: 0 open, 27 closed | GitHub search API |
| Last commit | 2026-11-09 "version bump", which is tag `v0.13.1` | [commits][muex-commits] |
| Tests | 48 files under `test/` at the tag. CI runs `mix test`, credo, dialyzer and coverage, on Ubuntu only | tree of `1d04088`; `ci.yml@v0.13.1` |
| Volatility | The 0.13.x line fixed several verdict bugs:<ul><li>mutants scored killed without being compiled</li><li>tests that never ran scored survived</li><li>in umbrellas, failures after the first app scored survived</li><li>worker crashes scored as timeouts</li><li>equivalent mutants dropped silently</li><li>broken runs scored invalid</li><li>a complexity filter that dropped every plain operator swap at `balanced`</li></ul> | CHANGELOG.md@v0.13.1 |
| Owners | one hex owner | [hex API][hex-muex] |

### 3.14 muex docs that disagree with the 0.13.1 source

| Doc statement | 0.13.1 source |
| --- | --- |
| "Hot module swapping for efficient testing" (`README.md:27, 321`) | Each mutant runs `mix test` in a separate VM inside a sandbox (`port.ex:1-11`; `sandbox.ex:376-394`) |
| "Both commands accept the same options and produce identical results" (`README.md:97`) | On a zero-mutation run, `mix muex` fails above `--fail-at 0` and the escript exits 0 (`lib/mix/tasks/muex.ex:76-87`; `cli.ex:67-71`) |
| The timeout's "Default: 5000ms" (`USAGE.md:327`) | 10,000 ms (`config.ex:139, 231`) |
| The JSON example has no `equivalent` or `no_coverage` (`USAGE.md:834-855`) | Both are emitted (`reporter/json.ex:76-86`) |
| `config :muex, mutators:` registers mutators (`README.md:280-284`) | Nothing reads it (§3.9) |
| Presets omit "the noisier `literal` and `function_call` mutators" (`config.ex:94-98`) | Presets keep six mutators and omit twelve (`config.ex:590`) |
| "6 mutation strategies" (`README.md:16-22`) | 18 (`README.md:291`; `lib/muex/mutator/`) |
| The file filter excludes "Files without test coverage" (`file_analyzer.ex:9`) | `analyze_file/1` makes no coverage check (`file_analyzer.ex:24-55`) |

## 4. Context: muzak

- Its last release is **1.1.1, published 2022-12-08T07:36Z**. Confirmed ([hex API][hex-muzak]).
- Its licence is **CC-BY-NC-ND-4.0**. Confirmed ([hex API][hex-muzak]).

## 5. Implications for superman G6

This section states facts only, not recommendations. The section references point to the citations above.

| Item | cargo-mutants 27.1.0 | muex 0.13.1 |
| --- | --- | --- |
| **(a) Changed-lines PR lane** (added lines of changed existing files; new files deferred) | <ul><li>Takes a diff *file* (`--in-diff`) and has no ref option, so the caller produces the diff.</li><li>Selection is span overlap with inserted lines *and* lines next to deletions, and a `FnValue` span covers its whole function body. The selection is therefore a superset of "added lines".</li><li>New files are selected in full, and no option excludes them.</li><li>Paths must be relative to the cargo workspace root, with a `b/` prefix or none. Paths that do not match select nothing and the run exits 0.</li><li>The new side must equal the tree, or the run exits 5.</li><li>`mutants.json` and `--list --json` list the selected mutants with spans before any test runs.</li></ul>(§2.4, §2.5) | <ul><li>`--since <ref>` computes `git diff --unified=0 --relative <ref>...HEAD` itself, from committed changes only, and accepts no diff file.</li><li>A mutation is kept when its single reported line is an added or modified line. Pure deletions select nothing.</li><li>New files are kept in full, and no option excludes them.</li><li>Diff paths are expanded against the project root and loaded paths against the current directory.</li><li>The default file filter and optimizer run on the PR set too.</li></ul>(§3.6, §3.9) |
| **(b) Whole-scope corpus run** | <ul><li>The default run covers the start directory's package, or `--workspace` / `-p`, limited to library and binary target trees.</li><li>Auto-skips, attributes and config filters always apply; `--no-config` drops the config.</li><li>Baseline gating is on by default.</li><li>`--shard k/n` splits a run across machines.</li></ul>(§2.2, §2.6, §2.7, §2.9, §2.10) | <ul><li>The default is `--files lib` (or `--app`).</li><li>The unreduced population needs `--no-filter --no-optimize --keep-metadata-mutations`.</li><li>Umbrella apps run one per invocation (`--app`), or are listed explicitly in `--files` and `--test-paths`.</li><li>There is no sharding flag; `--deadline-minutes` yields partial samples.</li></ul>(§3.7, §3.9) |
| **(c) Raw counts and a Killed/total score** | <ul><li>The top level of `outcomes.json` has `total_mutants`, `caught`, `missed`, `timeout`, `unviable` and `success`, so caught/total_mutants is computable.</li><li>`total_mutants` also counts unviable, timed-out and unclassified `Failure` mutants.</li><li>Each outcome carries `summary`, `phase_results` and the mutant.</li></ul>(§2.3) | <ul><li>The JSON `summary` has `total`, `killed`, `survived`, `invalid`, `timeout`, `equivalent`, `no_coverage` and `mutation_score_low/high`, so killed/total is computable.</li><li>muex's own score is killed/(killed+survived+timeout).</li><li>`total` counts equivalent and no_coverage mutants, but not those removed by the filter, optimizer, line-0 drop or `--max-mutations`.</li></ul>(§3.4, §3.9) |
| **(d) Outcomes needing special handling** | <ul><li>`Unviable`: the check or build failed.</li><li>`Timeout`.</li><li>`Success`: built but not tested, only under `--check`.</li><li>`Failure`: unclassified, in `total_mutants` only.</li><li>A failed or timed-out baseline: exit 4 and no mutant tested.</li><li>Caught means any non-zero test exit.</li></ul>(§2.3, §2.4) | <ul><li>`invalid`: compile, apply or summary failure, no test files, or a crash.</li><li>`timeout`.</li><li>`equivalent`: AST rules or TCE; never run.</li><li>`no_coverage`: an uncovered line, or 0 tests ran.</li><li>Run-level refusal or broken run: nothing scored.</li><li>`partial` deadline runs.</li></ul>(§3.4) |
| **(e) Exclusions a "no inline waiver" policy must refuse or protect** | <ul><li>Inline: `#[mutants::skip]` and `cfg_attr(<any>, mutants::skip)` at file, `mod`, `impl`, `trait`, fn and expression scope, with the predicate never evaluated.</li><li>Automatic: `#[cfg(test)]`, `*test` attributes, `unsafe fn`, methods named `new`, `impl Default` blocks, empty bodies.</li><li>Population keys in `.cargo/mutants.toml`: `exclude_globs`, `examine_globs`, `exclude_re`, `examine_re`, `skip_calls` and `skip_calls_defaults` (which default-skips `with_capacity` arguments).</li><li>Test-command keys there: `additional_cargo_args`, `additional_cargo_test_args`, `test_tool`, `test_package`, `test_workspace`, `profile`, the features keys and `cap_lints`.</li><li>CLI lists add to config lists, and only `--no-config` or `--config` bypasses the config.</li><li>`--iterate` skips names from the previous `mutants.out`.</li></ul>(§2.5–§2.7) | <ul><li>No inline mechanism and no config file in 0.13.1.</li><li>Reductions on by default: the file filter (path and heuristic), the optimizer, the line-0 drop; plus TCE, which reports as `equivalent`.</li><li>Opt-in reductions: `--preset` skip lists, `--mutators`, `--max-mutations`, `--files` and `--test-paths`.</li><li>`--mutator-paths` compiles external mutator code.</li><li>App env: `config :muex, languages:` and `mirror:`.</li></ul>(§3.9) |
| **(f) Machine-readable reports** | <ul><li>`mutants.out/`: `outcomes.json` (rewritten as results arrive), `mutants.json` (written before testing), the four `.txt` lists, `diff/`, `log/`, `lock.json` and `debug.log`.</li><li>`--list --json` and `--list-files --json` (note: `--in-diff` early exits before `--list --json`, leaving stdout empty with an INFO line).</li><li>GitHub `::warning` annotations for missed mutants.</li><li>The formats are documented as subject to change.</li></ul>(§2.3, §2.4, §2.5) | <ul><li>JSON on stdout, or `--output FILE`; HTML; terminal.</li><li>No report on zero-mutation runs (no files or `{[], []}`); only-equivalents runs (`{[], [_ | _]}`) write the report via `report_unscored/2` without starting sandboxes or tests.</li><li>Under `--verbose`, prints `Found M equivalent mutant(s)` and (when `N > 0`) `Testing N mutation(s)` before sandbox creation.</li><li>No unique mutant id.</li><li>Entries in completion order.</li><li>The shape changed within 0.13.x.</li></ul>(§3.4) |
| **(g) Exit codes not to trust alone** | Exit 0 also covers:<ul><li>zero mutants after filters, an unknown `-p` or an empty shard</li><li>an empty, garbage, non-`.rs`, non-overlapping or path-mismatched `--in-diff` (which also exits 0 with empty stdout and an INFO line such as `NoMutants`: `"No mutants to filter"` under `--list --json`)</li><li>`--list`</li><li>`--check`</li></ul>Exit 3 masks 2, and exit 1 also covers runtime errors. Zero-mutant runs write no `outcomes.json`, and `--in-diff` early exits leave an old `mutants.out` in place.<br>(§2.4, §2.5) | <ul><li>`mix muex` exits 1 for every failure (config, git, sandbox, broken run, threshold) and 0 otherwise.</li><li>Zero testable mutations (no files, `{[], []}`, or only equivalents `{[], [_ | _]}`): `mix muex` prints its empty-selection message (even after `report_unscored/2` writes an equivalents report) and fails when `--fail-at` > 0, while the escript exits 0.</li><li>A zero denominator scores 0.0.</li><li>The threshold uses the pessimistic bound.</li><li>Partial runs can exit 0.</li><li>Plain projects get no baseline, so tests that already fail read as kills.</li></ul>(§3.5, §3.8) |

## 6. Unverified

| Item | What was tried | Status |
| --- | --- | --- |
| cargo-mutants on linux-arm64 and macOS arm64 | Release assets (x86_64 only), CI matrices (no linux-arm64 job), NEWS | **Unverified**. Only `cargo install` from source applies; nothing was built here |
| Whether rustup re-resolves `rust-toolchain.toml` in cargo-mutants' scratch copy | Read `cargo.rs` (`$CARGO`) and grepped `src/` and the book for "toolchain" | **Unverified**. Depends on rustup and cargo environment handling, not on cargo-mutants code |
| Whether the Windows `Child::kill()` leaves grandchild processes | Read `process/windows.rs` | **Unverified** (code reaches the direct child only) |
| Whether rustc accepts `mutants::skip` on non-fn items and expressions on stable Rust | Read the `mutants` crate doc ("only … functions") and the book's scope list | **Unverified**. cargo-mutants' detection is syntactic either way |
| Whether `--in-diff /dev/stdin` works | Read `in_diff.rs` (plain `File::open`, no `-` handling) | **Unverified** |
| The "~2.8k downloads/week" figure on 2026-10-29 | hex API (current counters only) | **Unverifiable** from the API; the current week is 2,355 |
| muex `--since` per umbrella app at runtime | Source reading of the diff, `--relative` and `--app` | **Unverified** by execution |
| muex runs launched from a directory other than the project root (path expansion in `--since`) | Source reading (§3.6) | **Unverified** by execution |
| muex with shared databases (Ecto SQL sandbox) under `--concurrency` > 1 | Read the port env (`MIX_ENV` only) and sandbox links; grepped README and USAGE for Ecto, database and partition (presets only) | **Unverified**. No muex handling found |
| muex on macOS and Windows | CI workflows (Ubuntu only); read the `cp`, `pgrep` and `kill` code paths | **Unverified** |
| muex `config :muex, mutators:` | Grepped `lib/` for `compile_env` and `get_env` | No reader found in 0.13.1 (documented only) |
| `Path.wildcard` order stability in muex | not checked | **Unverified** |

[cm-api]: https://crates.io/api/v1/crates/cargo-mutants
[cm-crate]: https://crates.io/api/v1/crates/cargo-mutants/27.1.0/download
[cm-repo]: https://github.com/sourcefrog/cargo-mutants/tree/8ab1dc786a1f61a4e370416cc6c68b81a704e917
[cm-releases]: https://api.github.com/repos/sourcefrog/cargo-mutants/releases
[cm-commits]: https://github.com/sourcefrog/cargo-mutants/commits/main
[cm-book]: https://mutants.rs/
[mutants-api]: https://crates.io/api/v1/crates/mutants
[hex-muex]: https://hex.pm/api/packages/muex
[hex-muex-0131]: https://hex.pm/api/packages/muex/releases/0.13.1
[muex-tar]: https://repo.hex.pm/tarballs/muex-0.13.1.tar
[muex-repo]: https://github.com/Oeditus/muex/tree/1d04088dfa7859b11bf95a9e6bc42f43d1806bf6
[muex-repo-api]: https://api.github.com/repos/Oeditus/muex
[muex-releases]: https://api.github.com/repos/Oeditus/muex/releases
[muex-commits]: https://github.com/Oeditus/muex/commits/main
[hex-muzak]: https://hex.pm/api/packages/muzak
[std-term]: https://github.com/rust-lang/rust/blob/1.88.0/library/std/src/process.rs#L2575-L2585
[mix-raise]: https://hexdocs.pm/mix/Mix.html#raise/2
