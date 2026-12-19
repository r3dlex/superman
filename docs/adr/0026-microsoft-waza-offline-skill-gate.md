---
Status: accepted
---

# Waza is a deterministic offline skill-quality gate; live evals stay protected and non-blocking

André made Microsoft Waza a required gate for this repository. Waza's `waza check` validates Microsoft skill submission readiness (frontmatter, token budget and evaluation-suite presence) and `waza tokens check` enforces configured token budgets; both run without model calls. Live `waza run` evaluations use model-provider or Copilot SDK credentials and paid calls, cannot prove the actual Claude Code, Codex, OpenCode or Copilot CLI harness runtime, and Waza's own CI guidance keeps live execution out of PR jobs behind a protected environment with secrets. Superman therefore adds required Gate G15 for the offline `waza check` and `waza tokens check` commands with a pinned standalone Waza CLI, `.waza.yaml` budgets and per-skill evaluation fixtures, updating overlay skills and their Lock hashes where needed. Live `waza run` remains a manual or scheduled workflow behind a protected environment with no credentials in PR jobs and no merge-blocking authority; mock results are never reported as agent evidence.

## Considered Options

- Running live `waza run` as a merge-blocking PR gate on `SKILL.md` changes: rejected because it requires model credentials and paid calls in PR-triggered CI, introduces nondeterministic model judgment into deterministic gates, and still would not boot the supported harness runtimes.
- Waza as an informal developer suggestion or nightly-only check: rejected because André wants the offline static checks as required gates.
- Adopting Waza's live evals as a replacement for the harness manifest/discovery verification: rejected because Waza does not execute the Claude Code, Codex, OpenCode or Copilot CLI binaries.

## Consequences

- Overlay skills, evaluation fixtures and Lock hashes change through the reviewed Waza follow-up; `waza check` readiness and token limits become enforced acceptance criteria alongside the existing overlay line budgets.
- The pinned Waza tool, stage/bootstrap wiring and protected live workflow activate through a named protected-path follow-up; a missing or mismatched tool fails G15 instead of reporting `n/a`.
- Model-backed evaluation remains an optional manual/scheduled evidence source with explicit cost, environment protection and credential separation.
