# 171: Keep the doctor environment fixture out of Stryker's static coverage

**What to build:** Move the `runDoctor` call in `test/doctor.toolEnvironment.test.ts` out of `beforeAll` and into `beforeEach`, keeping one-time fixture file creation in `beforeAll` and a fresh responder host and call record per test. Every existing assertion stays unchanged.

**Why this ticket exists:** PR #279 Step C's whole-scope G6 shard 7 refused the new `src/exec.ts` `approval-and-credential-boundaries` named fault (`ConditionalExpression` in `sanitizeChildToolEnv`) as `G6: static fault cannot be measured again in src/exec.ts`. `test/doctor.toolEnvironment.test.ts` ran `runDoctor` in `beforeAll`; `loadConfig -> declaredNameError` calls `sanitizeChildToolEnv` outside any test, so Stryker recorded static coverage for that mutant. When another test killed the mutant first, the gate refused a static named fault it could not re-measure. Running `runDoctor` inside each test removes the static hit so G6 can replay the fault's own critical test normally.

**Blocked by:** None

**Status:** resolved

**Kind:** refactor

**Protected-path follow-up:** None.

- [x] `test/doctor.toolEnvironment.test.ts` keeps fixture creation in `beforeAll` and runs `runDoctor` in `beforeEach` with a fresh responder host; existing assertions unchanged.
- [x] `vitest run test/doctor.toolEnvironment.test.ts` passes on the branch.
- [x] No test assertion changes, no `src/**` or protected-path edits, no prose comments added.
