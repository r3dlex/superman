# 14: Recording mode is its own command

**What to build:** A maintainer writes the baseline file with `superman comments record`, and `superman gate` no longer writes it, so that a gate command only judges. The command writes the baseline file and nothing else. It records what ticket 05's flag `--record-comments` recorded and refuses what it refused, and the flag is gone from `superman gate` (spec *Recording mode*; C25, C28; story 49). It measures the files the commit `HEAD` tracks, with the bytes that commit holds, as `superman gate pre-pr --record-comments` measured them from its owned snapshot of that commit, and writes the baseline file into the checkout (at `eef1ea1e`: `src/gates/gateRunner.ts:779-782`, `src/gates/stageQuality.ts:1858`, `src/gates/commentGate.ts:566` and `:582`). It exits 0 when it writes the file, 1 when it refuses and 2 on a usage error, as `superman skills lock` does (`src/skills.ts:472`, `src/skills.ts:154` with `:89`, `src/cli.ts:141`). It takes no flag, because G13's measurement reads no flag of the gate stage other than `--record-comments` itself (`src/gates/stageQuality.ts:1191-1201`).

**Blocked by:** 05, spec/superman-v0-comments-record

**Status:** blocked

**Kind:** behavior

**Protected-path follow-up:** None.

- [ ] On a fixture repository with prose comments and no recorded baselines, `superman comments record` writes the measured count of each tracked in-scope file that holds a prose comment, and `superman gate pre-pr` then passes G13.
- [ ] It keeps the scope patterns, the directive list and any existing decision field unchanged, without inventing a decision citation.
- [ ] It drops the entry of a file that is no longer tracked and of a file whose count is zero.
- [ ] Run twice without a change in between, it writes the same bytes.
- [ ] It changes no file other than the baseline file and writes no receipt.
- [ ] It writes nothing, exits 1 and names the refused file on stderr when a file is refused, or the failing source or policy input otherwise, when a comment source fails, when a file cannot be reconciled, when the baseline path is not a regular file, or wherever else G13's measurement fails.
- [ ] It exits 0 when it writes the baseline file, and exits 2 with the usage line when it is given any argument.
- [ ] Every behavior that ticket 05's tests checked through `--record-comments` is checked through `superman comments record`: an assertion that read a gate receipt becomes an assertion on the exit code, stderr and the written file, and the test that scoped the stage with `--gate` goes with the flag.
- [ ] `superman gate pre-commit`, `pre-pr`, `ci` and `nightly` refuse `--record-comments` as they refuse any unknown flag, and the usage line names `comments record` and no longer names the flag.
- [ ] After `superman gate pre-commit`, `pre-pr`, `ci` and `nightly` on the fixture, the baseline file's bytes are unchanged.

Start with one file that holds two prose comments and no baseline, recorded by the command.
