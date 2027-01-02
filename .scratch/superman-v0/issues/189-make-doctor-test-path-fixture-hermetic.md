# 189: Make the doctor unit-test PATH fixture hermetic against host /bin binaries

**What to build:** Point `environment()` and `machineEnvironment()` in `test/doctor.test.ts` at a per-fixture empty directory (`data.emptyPath`) instead of `"/bin"`, keeping every existing test assertion and `src/doctor.ts` production behavior unchanged.

**Why this ticket exists:** CI run `53312046758` job `165101195767` (`bootstrap (ubuntu-24.04)` on usr-merged native runner `r3dlex-linux-x64-6`, where `/usr/bin/pnpm` is visible at `/bin/pnpm`) failed `"a pinned tool whose --version exits nonzero is a tool error"` in `test/doctor.test.ts` with `expected 'doctor: pnpm --version failed (pnpm: exit 1)'` vs `received 'doctor: pnpm --version failed (/bin/pnpm: exit 1)'`. `formatPinVersionFailure` in `src/doctor.ts` intentionally resolves failed pinned-tool commands against `env.PATH` (covered with explicit synthetic `PATH` directories later in `test/doctor.test.ts`), while the fake-host unit fixture assumed default `env.PATH` contained no pinned tools. Using an empty directory inside the temporary fixture root removes host `/bin` leakage across all runners without changing production behavior or dropping any assertion.

**Blocked by:** None

**Status:** resolved

**Kind:** refactor

**Protected-path follow-up:** None.

- [x] `fixture()` in `test/doctor.test.ts` creates an empty `empty-path` directory under the temporary fixture root, and `environment()` and `machineEnvironment()` default `PATH` to `data.emptyPath` instead of `"/bin"`.
- [x] `vitest run test/doctor.test.ts` passes all 98 tests hermetically without depending on host `/bin` contents.
- [x] No test assertion changes, no `src/**` or protected-path edits, no prose comments added.
