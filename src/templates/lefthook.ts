/**
 * The reviewed Lefthook wrapper. It is one static job with no file
 * placeholders, no interpolated arguments and no fix/staging step; Superman
 * owns staged selection. `stage_fixed: false` is kept for review, while the
 * adapter's `--no-stage-fixed` flag is what disables this pin's default
 * partial-staging stash/restore.
 */
export const LEFTHOOK_VERSION = "2.2.2";
const LEFTHOOK_JOB = "superman gate pre-commit";

/** The first whole `x.y.z` in `lefthook version`'s output, or undefined. */
export function lefthookVersion(output: string): string | undefined {
  return /\b(\d+\.\d+\.\d+)\b/u.exec(output)?.[1];
}

export function lefthookTemplate(): string {
  return [
    `min_version: ${LEFTHOOK_VERSION}`,
    "no_auto_install: true",
    "assert_lefthook_installed: true",
    "pre-commit:",
    "  commands:",
    "    superman:",
    `      run: ${LEFTHOOK_JOB}`,
    "      stage_fixed: false",
    "",
  ].join("\n");
}

function effectiveWrapper(superman: Record<string, unknown>): Record<string, unknown> {
  return {
    assert_lefthook_installed: true,
    min_version: LEFTHOOK_VERSION,
    no_auto_install: true,
    "pre-commit": {
      commands: { superman },
    },
  };
}

/** The effective config Lefthook must dump for the reviewed wrapper. */
export function lefthookEffective(): Record<string, unknown> {
  return effectiveWrapper({ run: LEFTHOOK_JOB, stage_fixed: false });
}

/**
 * The effective JSON dumps accepted for the reviewed wrapper.
 * Lefthook 2.2.2 serializes `stage_fixed` with Go `omitempty`, omitting
 * `stage_fixed: false` from `lefthook dump --format json`, while explicit
 * `stage_fixed: false` is semantically identical. Any other value (including
 * `stage_fixed: true`) or any other deviation is rejected.
 */
export function lefthookEffectiveVariants(): readonly Record<string, unknown>[] {
  return [effectiveWrapper({ run: LEFTHOOK_JOB }), lefthookEffective()];
}
