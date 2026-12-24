---
id: WRK-012
title: G6 gives each Stryker worker its own temporary directory because Stryker's workers inherit one
domain: workaround
rules: false
files: ["src/gates/**"]
---

Source: docs/adr/0021-no-prose-comments.md

## Decision

The worker temporary-directory preload builder, `createStrykerWorkerTmpEnv`, writes a preload that points `TMPDIR`, `TEMP` and `TMP` of each Stryker worker at a directory of its own, and G6 passes it to its Stryker runs, so that concurrent workers do not see each other's temporary files. The builder stands in `src/gates/stageMutation.ts`, or in `src/gates/mutation/engines/stryker.ts` once v0 ticket 70 has moved it. The scope of this record is `src/gates/**`, the narrowest folder that holds both paths, because SUP-011 accepts only a file or a folder that exists and a ticket PR may not change this record. After the move a spec-kind PR names the new file (`.scratch/comment-policy/spec.md`, *Per area*). Decision 67 records the reason (`.scratch/superman-v0/spec.md` §5.4, *Covering-file order and worker isolation*; `.scratch/superman-v0/gate1-preparation.md`, item 67): on `g6-slow` a test that listed `os.tmpdir()` for leaked `superman-snap-*` directories saw a sibling worker's snapshot, failed, and so killed a mutant no test kills, and the score moved between 98.6357 % and 98.6403 % from run to run. The Deno twin `.superman/deno-bootstrap/quality.ts` has the same isolation helper. This explains the code where it is and gives no license to isolate anything else per worker. The entry below names the tool, its version, the behavior, what G6 does with it, what the code does and what would let the workaround go.

## Stryker's workers share the parent's temporary directory

- **Tool and version:** Stryker, `@stryker-mutator/core` and `@stryker-mutator/vitest-runner` 10.1.1 (`package.json`), run with the concurrency `.superman/ci/bootstrap.json` declares (`quality.mutation.concurrency`, 8 at `5f394bf7`).
- **Behavior:** Stryker forks each worker with `env: { STRYKER_MUTATOR_WORKER: workerId, ...process.env }` (`@stryker-mutator/core/dist/src/child-proxy/child-process-proxy.js`, line 32, in 10.1.1), so every worker inherits the parent's `TMPDIR`, `TEMP` and `TMP`, and `os.tmpdir()` names the same directory in all of them. A test that lists that directory sees the files of tests that other workers run at the same time.
- **What G6 does with it:** a test that fails because of another worker's file kills a mutant that survives on its own, so the measured score is higher than the code's and differs between runs. G6 compares the score with the approved one, so such a run can pass or fail by chance.
- **What the code does:** the preload, loaded through `NODE_OPTIONS=--import=<file URL>`, acts in a process where `STRYKER_MUTATOR_WORKER` is set, is a plain name, and differs from `SUPERMAN_STRYKER_WORKER_ISOLATED`: it creates `<temporary>/stryker-workers/worker-<id>`, sets the three variables to it and records the worker id in `SUPERMAN_STRYKER_WORKER_ISOLATED`, so a child process that a test starts with its own `TMPDIR` keeps it (`test/gate.ciParity.test.ts`, "executeStageG6 injects the worker TMPDIR preload into Stryker dry-run, measure, and replay, isolates valid worker IDs, preserves nested explicit TMPDIR, rejects traversal worker IDs, and removes the temp root after the run" and "executeStageG6 cleans up the per-run worker TMPDIR root in finally when Stryker fails"). At `5f394bf7` `src/gates/stageMutation.ts` carries no mutation disposition.
- **What would let it go:** a Stryker release that gives each worker its own temporary directory, or a suite in which no test reads what other tests leave in `os.tmpdir()`. At `5f394bf7` no test file under `test/` calls `readdirSync(tmpdir())`; the snapshot check of decision 67 now lists a directory it creates (`test/gate.stageQuality.test.ts:2243`, `superman-snap-isolated-`). Whether any other test still reads shared temporary state was not measured.
