# Runtime-repairs amendment decisions

**Date:** 2026-12-27

**Authority:** André's answers in the active-session structured dialog. These are workflow decisions for the spec amendment, not protected-edit phrases and not merge approval.

## Ticket 151 taxonomy

**Question:** Ticket 151: which snapshot failure taxonomy should the amendment preserve?

**Options shown:**

1. Preserve current behavior - TMPDIR/mkdtemp failure returns undefined and becomes incomplete-report; destination mkdir/open/write/close failures retain throw-and-cleanup.
2. Make temp creation throw - Change the existing TMPDIR/mkdtemp behavior and migrate its pinned tests through the spec amendment.
3. Defer ticket 151 - Leave the ticket unchanged and do not start its implementation.

**Selection:** Preserve current behavior.

## Ticket 151 callers and ordering

**Question:** Ticket 151: how should both snapshot callers and ticket 70 ordering be handled?

**Options shown:**

1. Both callers, 151 first - Apply byte streaming, independent caps, the 32 MiB per-blob cap and census to both callers. Pre-pr retains the cause; G6 keeps its existing outer report shape and cleanup. Ticket 70 later moves the new seam.
2. Both with G6 cause - Apply the same repair to both callers and also add retained cause detail to the G6 outer diagnostic.
3. Pre-pr only - Limit this ticket to pre-pr and create a separate G6 repair ticket.
4. Wait for ticket 70 - Do not implement until the architecture extraction lands, then amend the implementation scope to the new module.

**Selection:** Both callers, 151 first.

## Tickets 151 and 156 timeout

**Question:** Tickets 151 and 156: who owns the timeout for the new byte-streaming snapshot reads?

**Options shown:**

1. Explicit timeout in 151 - Give only the new snapshot byte reads an explicit 300000 ms timeout in ticket 151; leave existing exec callers and ticket 156 scope unchanged, and record the interaction.
2. Expand ticket 156 - Amend ticket 156 to own the shared timeout behavior for the new byte path, with merge order and tests coordinated before ticket 151.
3. No timeout change - Add no timeout to the new path and record the remaining unbounded-wait risk.

**Selection:** Explicit timeout in 151.

## Ticket 152 HR evidence

**Question:** Ticket 152: how should the HR-shaped acceptance fixture be reconciled with the actual HR layout?

**Options shown:**

1. Synthetic dormant fixtures - Require fixture-only positive and negative matrices. Use the verified HR imports and root-only layout as negative/compatibility evidence. Defer HR positive activation to a later HR layout spec and protected Node/Deno parity PR.
2. HR cutover first - Block ticket 152 until André approves a new HR pnpm workspace layout and supplies its exact manifests, pins, workspace YAML and lock importers.
3. Defer ticket 152 - Leave the ticket unchanged and do not start implementation.

**Selection:** Synthetic dormant fixtures.

## Ticket 152 parser

**Question:** Ticket 152: which pnpm importer parser scope should the amendment approve?

**Options shown:**

1. Reuse existing parser - Expand the reviewed scope to export and reuse the parser from lockfileProjection.ts, with focused regression tests and no change to its existing projection behavior.
2. Minimal local parser - Keep the current file scope and add a minimal reviewed parser in effectiveConfig.ts, explicitly accepting the duplication risk.
3. Defer ticket 152 - Do not choose a parser design or start implementation yet.

**Selection:** Reuse existing parser.

## Ticket 153 runtime scope

**Question:** Ticket 153: did the earlier do-not-redo instruction prohibit only PR #280, or runtime implementation too?

**Options shown:**

1. Runtime is allowed - Interpret the instruction as do not repeat merged spec PR #280; ticket 153 runtime implementation may proceed through the normal claim, TDD and PR flow.
2. Runtime is prohibited - Do not implement ticket 153 runtime behavior; leave the merged specification dormant.
3. Defer ticket 153 - Keep ticket 153 untouched until a later explicit scope decision.

**Selection:** Runtime is allowed.

## External HR evidence

This section records external adoption evidence, not a Superman repository measurement and not a merged HR layout approval.

- `r3dlex/hr-skillset-evaluator-app` main checkout HEAD `0ac2d6d1cc1721ce6efb609b89e1c828c322bed0`: `frontend/vitest.config.ts` lines 1-3 are exactly `import { defineConfig } from 'vitest/config'`, `import vue from '@vitejs/plugin-vue'`, and `import { resolve } from 'path'`. The file SHA-256 is `8e1385af97a1553af8ed1f84ddcf7337eff4d0cd555699593eb4590e7ab7e218`.
- Ticket 151 blob evidence was independently checked read-only with `git ls-tree -r -l HEAD` and `git show HEAD:<path>` on HR main HEAD `0ac2d6d1cc1721ce6efb609b89e1c828c322bed0`: 388 tracked files, exactly one blob over 1 MiB, `docs/RIB PPT Template 2025_Full Master.potx`, 20,096,903 bytes, OID `10cfb2be22a98fcb9acfffd1b12adda05e088e39`, SHA-256 `c873a05839e247f05de998de932e6bf12548ccf7026fbbd2e9705d4d5d1501e6`. The preserved holder HEAD `3c5a631cfb9ad48a818d6a088aeea022f4b89059` has 398 tracked files and the same single maximum blob, OID, size, and hash. This verifies the census and bytes, not an ENOBUFS reproduction. The ENOBUFS observation remains an external report in the holder's staged, uncommitted `.scratch/superman-adoption-2/issues/07-unblock-pre-pr-snapshot-large-binary.md` lines 15-19; no new pre-pr reproduction is claimed here.
- The same HR HEAD has `frontend/package.json` SHA-256 `09c5d460753f7fbaf5db01de091fa8913d476619751bd4435d82377d5f571136`, package name `skillforge-frontend`, `@vitejs/plugin-vue` range `^5.0.4`, and `vitest` range `^1.3.1`. Separate `frontend/package-lock.json` and `docs/package-lock.json` exist, with SHA-256 `b2476dc79a7a2805415f408174258fe5468c940fcdec483667cbe615531f5ddc` and `4eae22d05a59998ef44d1573469d3a500b13b32cb7942791f6037b92b312a122`. No root `pnpm-workspace.yaml` exists.
- Preserved HR adoption holder HEAD `3c5a631cfb9ad48a818d6a088aeea022f4b89059` has exactly 51 staged paths. Its staged, uncommitted `.scratch/superman-adoption-2/spec.md` lines 121-127 and 269-279 records root-only pnpm, separate frontend/docs npm locks, and the prohibition on re-adding `pnpm-workspace.yaml` or frontend/docs importers in this phase. This is preserved uncommitted evidence, not a merged HR revision. No HR file or index was changed for this amendment.

## Evidence boundary

The dialog supplied no free-text note. The full option descriptions were presented in the active-session tool call. This record does not assert protected-edit approval, HR authorization, runner administration, or merge authority.
