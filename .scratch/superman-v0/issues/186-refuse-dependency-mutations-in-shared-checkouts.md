# 186: Refuse dependency-mutating commands in a shared main checkout

**What to build:** Agents run install, build and other dependency-mutating commands only inside their own per-task worktree, never in a shared main checkout. Lockfiles stay frozen for every package manager a migration touches, so a command cannot silently add, remove or rewrite dependencies: pnpm `--frozen-lockfile` (or `--offline`), cargo `--locked` (or `--frozen`), uv `--locked` (or `--frozen`), and pip only from hashed requirements (`--require-hashes`), which refuses anything not pinned. A pre-command guard or an agent rule refuses dependency-mutating commands (install, build, update, add, remove) when the working directory is a shared main checkout instead of a dedicated worktree, and names the worktree to use instead.

**Why this ticket exists:** On 2027-01-01, while fixing PR #307 (ticket 152) on the M3 Max, an agent ran `pnpm install` in the shared main checkout `~/Ws/superman` instead of its own worktree. The install removed most of the installed dependencies. They were restored by copying from another worktree with the same lockfile. No tracked files changed, so no gate detected anything. **Verified facts** (reported by André, 2027-01-01 16:15 Berlin): the command, the checkout, the dependency removal, the restore-by-copying, and the unchanged tracked files. **Inferred root cause** (also stated in that report): a dependency-mutating command ran in a shared checkout instead of the agent's own per-task worktree, nothing refused it, and the lockfile was not frozen. A tree restored by copying can also silently diverge from its lockfile, so the next install in that checkout is not trustworthy evidence.

**Scope boundary:** This ticket records the incident and the proposal only. It does not choose between a CLI pre-command guard and an agent-rule-only guard; that choice is André's. Any implementation that touches WORKFLOW.md, AGENTS.md, skills or CLI source follows the normal spec/ticket path policy in its own PR. No gate is weakened by this ticket.

**Blocked by:** spec/superman-v0-shared-checkout-guard-decision (André's ruling on the guard shape: CLI pre-command guard versus agent rule)

**Status:** blocked

**Kind:** knowledge

**Protected-path follow-up:** None in this PR. An implementation PR that touches root documents or CLI source needs its own spec-kind or ticket-kind PR under the path policy.

- [ ] The incident record names the verified facts separately from the inferred root cause: PR #307 (ticket 152) work on the M3 Max, the accidental `pnpm install` in the shared main checkout `~/Ws/superman`, the removal of most installed dependencies, the restore by copying from another worktree with the same lockfile, and that no tracked files changed.
- [ ] The proposal names all three guards: dependency-mutating commands run only in the agent's own per-task worktree; lockfiles stay frozen per package manager (pnpm `--frozen-lockfile`, cargo `--locked`/`--frozen`, uv `--locked`/`--frozen`, pip `--require-hashes` with hashed requirements); and a pre-command guard or agent rule refuses dependency-mutating commands in a shared main checkout.
- [ ] The proposal covers the package managers the r3dlex migrations touch (pnpm, cargo, uv, pip) with each one's frozen or locked mode, so the guard is not pnpm-specific.
- [ ] `superman next` and `superman claim` do not offer this ticket for implementation while the guard-shape decision is open: the Status stays `blocked` until André records the decision and a follow-up spec PR flips it.
- [ ] The rea-crabify retrospective PR for the 2027-01-01 agent conversions records the same incident in its retrospectives and template guidance, and links this ticket.
