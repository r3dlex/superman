# 175: Remove load-sensitive self-hosted runner timeouts

**What to build:** Make self-hosted CI and test timing robust under shared-host load without weakening any check, by combining measured work reduction with a per-physical-host heavy-job concurrency limit. Record measured runtimes (with run IDs, host load, normalized load and job concurrency) for the load-sensitive paths, including the Stryker dry-run 60-second timeout, the `test/wiki.process.test.ts` `hookTimeout` 120-second timeout on PR #310's ARM bootstrap, the roughly 20-minute coverage collection, and the roughly two-hour `g6-slow` shards. Reduce work per test where safe so existing timeouts keep measured headroom: replace full-repository scans/spawns in load-sensitive tests with bounded fixtures or shared read-only data where assertions stay intact, and split or shrink the heaviest suites where needed without skipping tests or dropping assertions. Propose and land a per-physical-host heavy-job concurrency limit (for example, ensuring concurrent Stryker shards, bootstrap legs and other heavy jobs cannot together overload one machine) with its measured margin, using the protected-path follow-up for workflow/runner configuration.

**Blocked by:** None

**Status:** ready-for-agent

**Kind:** refactor

**Protected-path follow-up:** `spec/superman-v0-self-hosted-load-controls`: encode the measured per-physical-host heavy-job concurrency limit in `.github/workflows/ci.yml`/runner configuration, record the measured runtimes and margin policy, and update any affected protected policy or decision record. This ticket PR may change `test/**` and this ticket file only; zero protected-path edits here.

**Why this ticket exists:** Self-hosted runners share physical hosts and run multiple heavy jobs concurrently, so wall-clock waits in tests and CI jobs fail from machine load rather than product defects: observed cases include the 60-second Stryker dry-run limit, the 120-second `test/wiki.process.test.ts` hook timeout on the #310 ARM bootstrap, roughly 20-minute coverage runs and two-hour `g6-slow` shards. Raising every timeout globally would hide regressions, while leaving the load-coupled work unchanged makes scheduled and PR runs repeat the same infrastructure failures and reruns.

- [ ] Measured evidence records wall-clock runtime, host load, normalized load and overlapping heavy-job count for the named load-sensitive paths across representative low-load and high-load runs, with margins derived from those measurements rather than blanket timeout increases.
- [ ] A per-physical-host heavy-job concurrency limit is specified with its measured basis and landed through the protected follow-up; overlapping heavy jobs on one host stay within that limit and no required check is dropped, replaced with a hosted fallback, or granted a waiver.
- [ ] Load-sensitive test work is reduced where safe with all assertions preserved, no test skipped, no coverage narrowed, and no new or widened timeout unless a measurement proves the need.
- [ ] Repeated loaded verification passes the affected suites and gate checks without the prior timeout failures; zero prose comments and zero protected-path edits in the ticket PR.
