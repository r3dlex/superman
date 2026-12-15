# 14: Recording mode is its own command

**What to build:** A maintainer writes the baseline file with `superman comments record`, and `superman gate` no longer writes it, so that a gate command only judges. The command writes the baseline file and nothing else. It records what ticket 05's flag `--record-comments` recorded, and the flag is gone from `superman gate` (spec *Recording mode*; C25, C28; story 49). It measures the files the commit `HEAD` tracks, with the bytes that commit holds, as `superman gate pre-pr --record-comments` measured them from its owned snapshot of that commit, and writes the baseline file into the checkout. It reads the baseline file's scope patterns, directive list and decision field from `HEAD` as well, so a maintainer commits an edit to them before recording. It takes no flag, because G13's measurement reads no flag of the gate stage other than `--record-comments` itself.

Its exit codes follow the agent's reading of §5.2 of the v0 spec (spec *Choices for review*), as those of `superman skills lock` do: Exits 0 when it writes the baseline file. Exits 1 when it refuses to record: a tracked file it cannot reconcile, a baseline file that is missing from `HEAD` or malformed there (a tool-directive entry in a suppression form included), or a baseline path in the checkout that is not a regular file; its stderr names the file. Exits 2 when it cannot measure: a comment source that fails, a configuration that does not declare G13 or gives a held language no valid comment source, a baseline path setting that is not repository-relative, a `superman.config.json` it cannot load, a `HEAD` that Git cannot resolve or list (a directory outside a repository included), a snapshot of `HEAD` it cannot materialize, or a tracked file whose bytes it cannot read from `HEAD`; its stderr names what failed: the comment source, `superman.config.json` or one of its settings, `HEAD`, the snapshot or the file. When it both refuses and cannot measure, it exits 2. Exits 2 with the usage line on a usage error, any argument included. Exits 2 with "tool failure" on stderr when a step throws an error that nothing catches, writing the baseline file included. Unless it exits 0 or its write throws, it writes nothing.

**Blocked by:** 05, spec/superman-v0-comments-record

**Status:** ready-for-agent

**Kind:** behavior

**Protected-path follow-up:** None.

- [ ] On a fixture repository with prose comments and no recorded baselines, `superman comments record` exits 0 and writes the measured count of each tracked in-scope file that holds a prose comment, and, once the written file is committed, `superman gate pre-pr` passes G13.
- [ ] It keeps the scope patterns, the directive list and any existing decision field of the baseline file `HEAD` holds unchanged, without inventing a decision citation.
- [ ] It drops the entry of a file that is no longer tracked and of a file whose count is zero.
- [ ] Run twice without a change in between, it writes the same bytes.
- [ ] It changes no file other than the baseline file and writes no receipt.
- [ ] In a fixture that carries this repository's `biome.json`, the baseline file it writes passes `biome ci` unchanged (spec *Choices for review*). The test of `serializeCommentBaseline` in `test/commentBaselines.unit.test.ts` that expects the `exclude` list spread over lines changes with it.
- [ ] Its exit codes are tested through the command, at least in these cases: a file it cannot reconcile and a baseline path that is not a regular file exit 1, and stderr names the file; a comment source that fails and a configuration that does not declare G13 exit 2, and stderr names the source or `superman.config.json`; a file it cannot reconcile together with a comment source that fails exits 2; an argument exits 2 with the usage line. None of them changes the baseline file.
- [ ] Every behavior that ticket 05's tests checked through `--record-comments` is checked through `superman comments record`: an assertion that read a gate receipt becomes an assertion on the exit code, stderr and the written file, and the test that the flag scopes the stage to G13 without `--gate` is deleted with the flag.
- [ ] `superman gate pre-pr`, `ci` and `nightly` refuse `--record-comments` as they refuse any unknown flag, and the usage line names `comments record` and no longer names the flag.
- [ ] After `superman gate pre-commit`, `pre-pr`, `ci` and `nightly` on the fixture, the baseline file's bytes are unchanged.

Start with one file that holds two prose comments and no baseline, recorded by the command.
