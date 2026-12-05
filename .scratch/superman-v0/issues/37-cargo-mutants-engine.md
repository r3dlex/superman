# 37: cargo-mutants engine for Rust

**Milestone:** M7d **(2026-12-01)**

**What to build:** Rust G6 through cargo-mutants, behind ticket 35's seam (spec §5.4 *Mutation engines*: cargo-mutants' half of rows 2, 4–8 and 11). Line selection writes superman's own diff of the selected existing files, with paths relative to the cargo workspace root, and passes it with `--in-diff`; file selection passes whole files with `--file`, at both revisions when the lane compares base and candidate; whole-scope runs pass the declared packages. cargo-mutants always runs with `--no-config`, into a fresh output path the run owns, after its own green baseline, and superman lists the expected population first with `--list --json`. G6 refuses any in-scope `mutants::skip`. Outcomes map onto G6's classes, with `Unviable` as a compiler-rejected mutant. The adopter's CI builds cargo-mutants with `cargo install --locked` at its exact pin. Acceptance that needs a live lx run belongs to the lx-A/B/C spec PR; the in-repo fixtures are this ticket's acceptance.

**Blocked by:** 35, 17

**Status:** blocked

**Kind:** behavior

**Protected-path follow-up:** `spec/superman-v0-engine-ci` provisions the pinned Rust toolchain and cargo-mutants on the Linux-arm64 leg and adds cargo-mutants' real-tool process test.

- [ ] Fixtures replay `outcomes.json` and `mutants.json` recorded once by hand from real cargo-mutants at its pin (27.1.0 unless a newer pin is reviewed), with that version recorded. `CaughtMutant`, `MissedMutant`, `Timeout`, `Unviable`, `Failure`, `Success` as a mutant outcome, a failed or timed-out baseline and a successful baseline each land in the class spec §5.4 names (written test-first); a successful baseline is the green control, not a mutant outcome.
- [ ] A fixture with one changed existing file and one new file writes a diff that names only the changed file, with workspace-relative paths, and passes it with `--in-diff`. A recorded edit inside a function body shows its whole-body replacements selected.
- [ ] A lane that compares base and candidate runs cargo-mutants at both revisions over the same whole files with `--file`, without `--in-diff`.
- [ ] The population `--list --json` reports for the same arguments equals the mutants in `outcomes.json`. A missing outcome, a stale `mutants.out` left by an early exit, or no `outcomes.json` for a non-empty listed population fails G6.
- [ ] Pull-request mutant budget (spec §5.4 *Mutation engines* row 11): cargo-mutants declares `normalLane` (`budget`, `p95TargetSeconds`, `hardSeconds`) for the pull-request lane (non-PR lanes and the first full measurement do not read it). Before measuring, the pull-request lane sums `--list --json` counts across both `--in-diff` (changed existing files) and `--file` (new files) runs; when that sum exceeds `budget`, only cargo-mutants' sub-result fails as `slow-lane-required` and routes to `g6-slow (cargo-mutants)` on Linux-arm64.
- [ ] Exit 0 with zero listed mutants is an empty selection, never a pass of measured work. Exit 3 is read together with the report's `missed` count, so a timeout cannot hide a missed mutant; exits 1, 4, 5 and 6 are tool or measurement failures.
- [ ] Any `mutants::skip` text in an in-scope Rust file fails G6 with its location, attribute and `cfg_attr` forms alike, at every scope cargo-mutants honours. The scan is text-level and fail-closed, so a mention in a comment or string is refused too.
- [ ] Every run carries `--no-config`, after any declared option, so a `.cargo/mutants.toml` with exclusions or test arguments changes neither the population nor the test command. cargo-mutants' allowlist holds feature, job and timeout flags (for example `--features`, `--no-default-features`, `--jobs`, `--timeout-multiplier`, `--minimum-test-timeout`); a declared `--in-diff`, `-D`, `--file`, `-f`, `--exclude`, `-e`, `--re`, `-F`, `--exclude-re`, `-E`, `--package`, `-p`, `--skip-calls`, `--shard`, `--test-workspace`, `--test-package`, `--cargo-test-arg`, `--iterate`, `--baseline=skip` or `--check` fails G6 before cargo-mutants starts, so each mutant's tests stay the mutated package's, which the baseline runs.
- [ ] cargo-mutants' built-in exclusions at its pin (`#[cfg(test)]` items, test attributes, `unsafe fn`, methods named `new`, `impl Default` blocks, empty bodies and `with_capacity` arguments) appear in the receipt as declared omissions.
- [ ] The installed version, as `cargo mutants --version` reports it, matches the lock, and a mismatch fails G6. `superman init --repo-kind polyglot` renders a job-local `cargo install --locked --version <pin>` step in every job that runs cargo-mutants, including its `g6-slow (cargo-mutants)` job.
- [ ] The adapter supplies row 8's identity from the report: the file, the span, the genre and the replacement.

Start with the recorded `outcomes.json` of a three-mutant crate (one caught, one missed, one compiler-rejected), then the line selection's diff.
