export const LEFTHOOK_VERSION = "2.3.2";
const LEFTHOOK_JOB = "superman gate pre-commit";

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

export function lefthookEffective(): Record<string, unknown> {
  return effectiveWrapper({ run: LEFTHOOK_JOB, stage_fixed: false });
}

export function lefthookEffectiveVariants(): readonly Record<string, unknown>[] {
  return [effectiveWrapper({ run: LEFTHOOK_JOB }), lefthookEffective()];
}
