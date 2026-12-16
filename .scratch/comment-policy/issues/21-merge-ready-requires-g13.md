# 21: `superman merge-ready` refuses a PR whose CI receipt holds no G13 result

**Open question:** Do not claim this ticket while the question André was asked about it on 2026-12-14, whether it stays a ticket or `spec/comment-policy-g13-required` carries the whole change, stands (`decisions.md`, Round 9 and *Open*): once `spec/comment-policy-g13-required` has merged, every criterion below already holds on the base, so G9's behavior replay would find no red. The spec-kind PR that carries his answer, `spec/comment-policy-g13-required`, rewrites or removes this ticket (spec *This repository under G13*).

**What to build:** Once G13 is armed in this repository, `superman merge-ready` refuses a PR whose CI receipt holds no G13 result, as it refuses one that lacks a result of G1 to G11, so that the required CI check is no longer the only thing that enforces G13 at merge (spec *This repository under G13*; C33; story 42). At `0afa701c` merge-ready requires a result for every gate that the `ci` stage list of `.superman/ci/bootstrap.json` names, and it leaves G12 and G13 out of that accounting when the list does not name them (`src/mergeReady/qualityAccounting.ts`). No stage list names G13, the full stages listing G1 to G11, and G13 joins a stage only because the stage runner appends it where protected config declares it (`src/gates/stageQuality.ts`). The Deno twin refuses a stage list that names any gate outside G1 to G11, and a full stage that names other than exactly those eleven (`.superman/deno-bootstrap/direct-gates.ts`). `.superman/ci/bootstrap.json` and the twin are protected paths, so the spec-kind PR this ticket waits for, `spec/comment-policy-g13-required`, lets the twin accept G13 and names G13 in the `pre-pr`, `ci` and `nightly` stage lists.

**Blocked by:** spec/comment-policy-g13-arm, spec/comment-policy-g13-required

**Status:** blocked

**Kind:** behavior

**Protected-path follow-up:** None.

- [ ] On a fixture repository whose protected config declares G13 and whose `ci` stage list names it, `superman merge-ready` refuses a PR whose CI receipt holds results for G1 to G11 and none for G13, and its refusal names G13.
- [ ] On the same fixture, a CI receipt that holds a passing G13 result beside G1 to G11 passes merge-ready's quality accounting, and one that holds two G13 results is refused as a duplicate.
- [ ] Read with this repository's own `.superman/ci/bootstrap.json`, merge-ready's quality accounting refuses a CI receipt without a G13 result.
- [ ] `superman gate pre-pr`, `ci` and `nightly` record exactly one G13 result where the stage list names G13 and protected config declares it.

Start with the first criterion, a receipt with G1 to G11 and no G13 against a fixture `ci` stage list that names G13.
