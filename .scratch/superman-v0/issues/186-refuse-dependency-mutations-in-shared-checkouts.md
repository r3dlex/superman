# 186: Refuse dependency-mutating commands in a shared main checkout

**What to build:** Agents run install, build and other dependency-mutating commands only inside their own per-task worktree, never in a shared main checkout. Lockfiles stay frozen for every package manager a migration touches, so a command cannot silently add, remove or rewrite dependencies: pnpm `--frozen-lockfile` (`--offline` only together with it — `--offline` alone merely disables network access and does not keep the lockfile unchanged), cargo `--locked` (or `--frozen`), uv `--locked` (or `--frozen`), and pip only from hashed requirements (`--require-hashes`), which refuses anything not pinned. The recommended shape for the third guard is a pre-command guard in the CLI that refuses dependency-mutating commands (install, build, update, add, remove) when the working directory is a shared main checkout instead of a dedicated worktree, naming the worktree to use instead, supplemented by an agent rule in WORKFLOW.md and AGENTS.md stating the same rule for commands the CLI cannot intercept.

**Why this ticket exists:** On 2027-01-01, while fixing PR #307 (ticket 152) on the M3 Max, an agent ran `pnpm install` in the shared main checkout `~/Ws/superman` instead of its own worktree. The install removed most of the installed dependencies. They were restored by copying from another worktree with the same lockfile. No tracked files changed. **Verified facts** (reported by André, 2027-01-01 16:15 Berlin): the command, the checkout, the dependency removal, the restore-by-copying, and the unchanged tracked files. **Inferred root cause** (also stated in that report): a dependency-mutating command ran in a shared checkout instead of the agent's own per-task worktree, nothing refused it, and the lockfile was not frozen. A tree restored by copying can also silently diverge from its lockfile, so the next install in that checkout is not trustworthy evidence.

**Scope boundary:** This ticket covers the three guards André proposed on 2027-01-01: worktree-only dependency-mutating commands, frozen lockfiles per package manager, and a pre-command guard or agent rule refusing them in a shared main checkout — recommended here as a CLI pre-command guard supplemented by an agent rule. Implementation follows the normal workflow: CLI source and tests ride a ticket-kind PR; root documents (WORKFLOW.md, AGENTS.md) ride a spec-kind PR under the path policy. No gate is weakened by this ticket.

**Blocked by:** None

**Status:** ready-for-agent

**Kind:** behavior

**Protected-path follow-up:** The agent-rule half touches root documents (WORKFLOW.md, AGENTS.md) and rides a spec-kind PR; the CLI guard half rides a normal ticket-kind PR.

- [ ] The incident record names the verified facts separately from the inferred root cause: PR #307 (ticket 152) work on the M3 Max, the accidental `pnpm install` in the shared main checkout `~/Ws/superman`, the removal of most installed dependencies, the restore by copying from another worktree with the same lockfile, and that no tracked files changed.
- [ ] Red-first guard tests: a dependency-mutating command invoked with the working directory inside a shared main checkout is refused, naming the dedicated worktree to use instead; the same command inside a dedicated per-task worktree is allowed; the refusal names the command class (install, build, update, add, remove).
- [ ] The frozen-lockfile guidance covers pnpm (`--frozen-lockfile`; `--offline` only together with it), cargo (`--locked`/`--frozen`), uv (`--locked`/`--frozen`) and pip (`--require-hashes` with hashed requirements), so the guard is not pnpm-specific.
- [ ] The agent rule is documented in WORKFLOW.md and AGENTS.md through a spec-kind PR under the normal path policy, stating the worktree-only rule and the frozen modes as operating rules.
- [ ] The rea-crabify retrospective PR for the 2027-01-01 agent conversions records the same incident in its retrospectives and template guidance, and links this ticket.
