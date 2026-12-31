# 180: Allow `gates.mutation.enabled: true` with N/A-only `engines` entries

**What to build:** Update `validateMutationConfig` in `src/gates/mutationEngine.ts` so `gates.mutation.enabled: true` with a non-empty `gates.mutation.engines` list containing only N/A engine entries (`{ language, status: "n/a", reason }`) is accepted by config validation (`loadConfig`, `gate pre-commit`, `doctor`, `init`, and `executeMutationEngineSeam`), while continuing to reject `gates.mutation.enabled: true` with an empty `engines: []` array and `gates.mutation.enabled: false` with any active engine declaration. Keep every fail-closed G6 runtime guard intact (undeclared detected language refusal, empty `engines` refusal, `superman.ratchet.json` refusal when no active engine is declared, and GC01 declared-`n/a` enforcement in `stageQuality`).

**Why this ticket exists:** Operator decision (André, 2026-12-31 04:39 CET): repos that adopt Superman with `gates.mutation.enabled: true` and N/A-only `engines` entries (such as `opencode-agy-rust-agent` / `agy #40`, `ai-tool-workspace`, and `AiTool`) must be able to commit and keep `gates.mutation.enabled: true` when no mutation engine is active yet. PR #314 (`470b5c9`, ticket 153) added `validateMutationConfig` with `if (mutation.enabled && activeCount === 0)`, which broke `loadConfig` (exit `2`: `superman.config.json: /gates/mutation/engines: gates.mutation.enabled is true; requires at least one active engine declaration`) across those adopting repos even though `schema/config.v1.json` already permits non-empty N/A-only `engines` under `enabled: true` (`minItems: 1`, `items.oneOf: [mutationActiveEngine, mutationNaEngine]`).

**Blocked by:** None

**Status:** resolved

**Kind:** behavior

**Protected-path follow-up:** `spec/superman-v0-mutation-enabled-na-engines` — align the prose enablement truth-table sentence in `.scratch/superman-v0/spec.md` §5.3 ("Mutation enablement semantics") so it matches `schema/config.v1.json` and this operator decision (`enabled: true` with non-empty N/A-only `engines` is valid; `enabled: true` with empty `engines: []` remains invalid).

- [x] `test/gate.precommit.test.ts`: `preCommit` exits `0` on a repository whose `superman.config.json` sets `gates.mutation` to `{ enabled: true, engines: [{ language: "ts", status: "n/a", reason: "..." }] }` (and still exits `2` on `{ enabled: true, engines: [] }`).
- [x] `test/config.test.ts`: `loadConfig` / `doctor` and `schema/config.v1.json` both accept `{ enabled: true, engines: [naTs] }`, still reject `{ enabled: true, engines: [] }`, `{ enabled: false, engines: [activeTs] }`, and `{ enabled: false, engines: [activeTs, naPython] }`, and keep duplicate-language errors clean.
- [x] `test/doctor.mutationEngines.test.ts`: `runDoctor` exits `0` with `{ enabled: true, engines: [naTs] }` without requiring Stryker or reporting `declared unmeasured`.
- [x] `test/init.mutation.test.ts`: re-init preserves `{ enabled: true, engines: [naEntry] }` byte-stably in both `ts` and `polyglot` configs (without generating `mutation-delegations.json`) and still refuses `{ enabled: false, engines: [activeTs] }`, `{ enabled: false, engines: [] }`, and `{ enabled: true, engines: [] }`.
- [x] `test/gate.mutationEngineRunner.test.ts`: `executeMutationEngineSeam` with `mutationEnabled: true` and N/A-only `mutationEngines` returns `{ gate: "G6", status: "n/a", engines: [] }` when every detected language is declared `n/a`, and still fails closed on undeclared detected languages, empty `engines`, or a present `superman.ratchet.json`.
- [x] No protected paths modified, zero prose comments added, `superman gate pre-commit`, `G4`, `G8`, and `G9` red-green behavior replay pass.
