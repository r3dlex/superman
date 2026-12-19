# 93: Enrich G9 behavior replay non-assertion diagnostics and share per-entry snapshot node_modules isolation

**What to build:** Address two operational defects in `src/gates/replay.ts` and shared snapshot setup in `src/toolEnv.ts`:

1. **Actionable G9 `runBehaviorReplay` non-assertion and setup/import failure diagnostics:**
   - Preserve the stable prefixes `"G9: <name> failure is not a completed behavior assertion"` and `"G9: <name> setup/import failure or unknown test file"` alongside all existing fail-closed semantics (`ok: false`, `blocked` outcome, unchanged admission criteria).
   - Add deterministic single-line sanitization (`stripControlChars` and `sanitizeDiagnosticLine` in `src/gates/replay.ts`) that splits on `\r` and `\n`, strips control characters (`< 0x20` and `0x7f`) while converting `\t` to a single space, collapses repeated spaces, trims, and caps detail length at 160 characters (`157` characters plus `"..."` when truncated).
   - Enrich assertion-level failures (`formatNonAssertionFailure`) with the failing relative test path (`relPath`), bounded single-line detail (surfacing the first offending non-`AssertionError:` failure message, `non-string failure message`, or formatted `status=<status>` when `failureMessages` is empty or status is unexpected), and a concise actionable hint distinguishing runtime errors, `AssertionError`-mixed messages, multiple non-assertion failures, non-string entries, empty `failureMessages`, and unexpected test statuses.
   - Enrich file-level failures (`formatFileSetupFailure`) with `relPath`, bounded single-line detail from `file.message` (or formatted `status=<status>, no assertionResults` / `unexpected test file`), and an unambiguous hint distinguishing file-level import/transform/setup errors, empty `assertionResults`, and unexpected files outside the changed tests.
2. **Shared per-entry `linkSnapshotNodeModules` parity in `src/gates/replay.ts`:**
   - Extract `linkSnapshotNodeModules(sourceRoot, snapshotPath)` into `src/toolEnv.ts` (with private `tryRealpath` and `linkRealpathEntry` helpers) so both `src/gates/stageQuality.ts` and `src/gates/replay.ts` create a real `<snapshot>/node_modules` directory populated with per-entry realpath symlinks (non-dot entries and `.pnpm`, plus a real `<snapshot>/node_modules/.bin` directory containing per-command realpath symlinks, skipping dotfiles and dangling symlinks, and returning safely when source `node_modules` or `snapshotPath` is absent, non-directory, or `<snapshot>/node_modules` already exists).
   - Remove the whole-directory `linkNodeModules` symlink in `src/gates/replay.ts` and the duplicate private helper in `src/gates/stageQuality.ts`.

**Why this ticket exists:** Previously `src/gates/replay.ts` collapsed distinct G9 base and candidate non-assertion failures (`SyntaxError`, non-missing-symbol `TypeError`, `ReferenceError` on candidate-only helpers, `AssertionError`-mixed messages, empty `failureMessages`, non-string entries, and file-level Vitest transform/import errors) into opaque strings without the failing test path, error detail, or hint. Separately, while ticket 86 switched `src/gates/stageQuality.ts` to per-entry `node_modules` isolation, `src/gates/replay.ts` still created a whole-directory symlink to `<repo>/node_modules`, allowing Vite/Vitest cache writes (`.vite`, `.vitest-cache`) during G9 owned-snapshot replays to leak into the caller checkout's `node_modules`.

**Scope boundary:** Product code in `src/gates/replay.ts`, `src/toolEnv.ts`, and `src/gates/stageQuality.ts`, tests in `test/gate.replay.test.ts` and `test/toolEnv.test.ts`, and this brought ticket file. Zero protected paths are modified and zero prose comments are added or removed (preserving G13 baselines across all touched files).

**Blocked by:** None

**Status:** resolved

**Kind:** behavior

**Protected-path follow-up:** None.

- [x] `runBehaviorReplay` preserves the exact `"G9: <name> failure is not a completed behavior assertion"` and `"G9: <name> setup/import failure or unknown test file"` prefixes and all fail-closed rules while including `relPath`, bounded sanitized single-line error detail (`<= 160` characters), and an actionable hint.
- [x] `linkSnapshotNodeModules` is shared from `src/toolEnv.ts` and used by both `src/gates/stageQuality.ts` and `src/gates/replay.ts`, replacing whole-directory `node_modules` symlinking with zero code duplication.
- [x] Regression tests in `test/gate.replay.test.ts` and `test/toolEnv.test.ts` prove both diagnostic enrichment across every failure category and real-git `runBehaviorReplay` / `runRefactorReplay` per-entry `node_modules` isolation (`.vite` writes inside snapshots never leak into `<repo>/node_modules`).
- [x] New tests fail on approved base `741ccd82` and pass on head, targeted Stryker achieves 100.00% mutation kills on every changed line, and `tsrs`, `biome ci`, `knip`, `jscpd`, `archgate check --strict`, G4, G8, and G13 pass cleanly.
