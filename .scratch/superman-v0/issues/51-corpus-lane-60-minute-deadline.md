# 51: Corpus-lane 60-minute fail-closed deadline (decision D19)

**What to build:** Fix the nightly corpus lane's deadline at 60 minutes fail-closed. Change the whole-scope deadline constants to 3 600 000 (60 min): `WHOLE_SCOPE_MS` in the live evaluator `src/gates/stageMutation.ts` (currently 8 100 000, 135 min) and in the legacy Deno twin `.superman/deno-bootstrap/quality.ts` (currently 6 000 000, 100 min), with the twins' parity tests agreeing. Change `.github/workflows/ci.yml`'s `timeout-minutes` for `schedule`/`workflow_dispatch` from 150 to 60 (the 75-minute PR legs and the `g6-slow` 150-minute job are untouched). The nightly stays the uncached whole-declared-product-scope run (corpus lane); reaching the 60-minute deadline is incomplete/failed evidence under the existing fail-closed policy — never a truncated population (spec §5.4). The ci.yml comment block about full-corpus mutation cost gets updated to state the 60-minute contract; the measurement note that a full corpus runs about fifty minutes on a ten-core machine stays as the feasibility citation.

**Blocked by:** none

**Status:** ready-for-agent

**Kind:** behavior

**Protected-path follow-up:** None.

- [ ] Red-first test: the whole-scope deadline arithmetic fails a corpus-lane run whose measurement exceeds 60 minutes and passes one that fits, under the existing clock-fixture seams (fails on `origin/main` at the 135-minute live constant).
- [ ] `WHOLE_SCOPE_MS` reads 3 600 000 in both `src/gates/stageMutation.ts` and `.superman/deno-bootstrap/quality.ts`, and the Deno/Node twin parity tests agree; the constant's comments name the 60-minute corpus-lane contract (D19).
- [ ] The live `WHOLE_SCOPE_JOB_CAP_MS` (9 000 000) stays as the gate's backstop above the 60-minute deadline, mirroring `g6-slow`'s 150-minute cap over its 135-minute lane; only ci.yml's schedule/dispatch cap drops to 60.
- [ ] ci.yml line 53 reads `&& 60 || 75` for `schedule`/`workflow_dispatch`; the nightly job's comment block matches, and a workflow text check pins the changed string.
- [ ] `g6-slow`'s 150-minute job cap and decision 68's 135-minute refresh lane are unchanged and still pinned by existing tests.
- [ ] A recorded note cites the feasibility evidence (full corpus ≈ 50 min on the ten-core self-hosted box; hosted runners take hours) so the 60-minute contract is honest for the runners the nightly actually uses.

## Comments
