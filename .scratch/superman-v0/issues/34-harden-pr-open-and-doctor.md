# 34: Harden pr open and doctor after the ticket 01–03 review

**Milestone:** M1 follow-up (gate1-preparation decision 51)

**What to build:** Close the verified findings of the ticket 01–03 review in `superman pr open` and `superman doctor`, so a ticket PR is pushed as the agent identity `doctor` proved, and `doctor` reports only what it can actually observe. Every finding below was read on `origin/main` at `314c343` (2026-12-01); line numbers are that revision's.

**Blocked by:** spec/superman-v0--g6-pr-lane-narrow, spec/superman-v0-harden-policy

**Status:** ready-for-agent

**Kind:** behavior

**Prerequisite spec PR (decision 60):** `spec/superman-v0-harden-policy` widens Archgate SUP-002 to scan `src/` (with decision 56's narrow string-literal allowance for `src/templates/runtime.ts` only, while enforcing executable code, `${...}` template expressions, and comments strictly) and records bullet 4's `deno.digests` deferral to Row A1 (`spec/superman-v0-deno-cutover`) in `spec.md` §17; `ticket/superman-v0-34` lands the remaining product fixes and removes `src/runtime.ts`'s probe evasion.

- [ ] **Push identity.** `src/pr.ts:310` runs `git push` with `GH_TOKEN` in its environment only, so Git authenticates through the ambient credential helper (often the approver's keychain), not the minted bot token. The push authenticates with the bot token, e.g. `git -c credential.helper= -c 'credential.helper=!gh auth git-credential' push …` or an askpass bound to the token, and `doctor` refuses any other effective credential helper for the push remote. The test asserts the credential configuration the `git push` invocation carries, not only `GH_TOKEN` in its environment.
- [ ] **Exec boundary for `src/`.** Archgate SUP-002's Deno rule (`.archgate/adrs/SUP-002-exec-boundary.rules.ts`, `DENO_SOURCE` at line 22, applied at line ~81) now covers `src/` via `spec/superman-v0-harden-policy` (decision 60); `src/runtime.ts:69` still assembles the runtime name as `"D" + "eno"` to step around the product guard in `test/exec.test.ts`. Remove the probe evasion (the in-process probe moves behind the exec seam or reads runtime identity cleanly under the guard).
- [ ] **Runtime probe.** `src/runtime.ts:222` runs a child `deno eval` of `IDENTITY_PROBE`; under real Deno that child's `Deno.mainModule` is `$deno$eval.mts`, so the entrypoint check always fails and can never see how superman itself is running. `doctor` reads `Deno.mainModule` / `Deno.execPath()` in-process; the tests drop the fake value no real `deno eval` can return.
- [x] **Runtime digests (deferred to Row A1, decision 60).** `src/runtime.ts:145` reports config/capability/env/declaration digests `unarmed` because `.superman/ci/tool-assets.json` declares no `deno.digests`; `spec/superman-v0-harden-policy` records the explicit deferral to Row A1 (`spec/superman-v0-deno-cutover`) in `spec.md` §17.
- [ ] **Unguarded JSON.** `src/doctor.ts:170` and `:191` `JSON.parse` `gh` output outside any guard; malformed output throws instead of failing the check as a tool error (exit 2).
- [ ] **Timeouts.** `doctor`'s and `pr open`'s `exec` calls (`src/doctor.ts:63,126,143,167,186,208,254,255`; `src/pr.ts`'s `gh` and `git push`) pass no `timeoutMs`, though `src/exec.ts` supports one; a hung `gh` or `git` hangs the command.
- [ ] **Claim detection.** `src/pr.ts:63` `branchNumber` reads a trailing `-<n>` from any open PR's branch, so a non-ticket branch such as `spec/demo-2` claims ticket 02; and the open-PR list stops at `--limit 100` (`src/pr.ts:287`), so a claim beyond the first page is missed. Only `ticket/<slug>-<nn>` branches claim, and the list is read whole.
- [ ] **Head owner.** `src/pr.ts:209` and `:306` accept a PR whose `headRepositoryOwner` is missing; a missing owner is refused like a different one.
- [ ] **App-mode approvers.** `src/identity.ts:228` checks the App's `botLogin` against its slug but never against `identity.approvers`; machine-user mode does (`src/doctor.ts:172`, `src/pr.ts:268`). App mode refuses a `botLogin` that is an approver.

Start with the push-identity test at the `pr open` seam: it is the one finding that can put a PR under the wrong author.
