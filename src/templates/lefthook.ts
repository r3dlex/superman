const LEFTHOOK_VERSION = "2.3.2";
const REVIEWED_LEFTHOOK_VERSIONS = [LEFTHOOK_VERSION, "2.3.3"];
const LEFTHOOK_JOB = "superman gate pre-commit";

export function lefthookVersion(output: string): string | undefined {
  return /\b(\d+\.\d+\.\d+)\b/u.exec(output)?.[1];
}

export function lefthookTemplate(version = LEFTHOOK_VERSION): string {
  return [
    `min_version: ${version}`,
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

export function reviewedLefthookVersion(wrapper: string): string | undefined {
  return REVIEWED_LEFTHOOK_VERSIONS.find((version) => wrapper === lefthookTemplate(version));
}

function effectiveWrapper(version: string, superman: Record<string, unknown>): Record<string, unknown> {
  return {
    assert_lefthook_installed: true,
    min_version: version,
    no_auto_install: true,
    "pre-commit": {
      commands: { superman },
    },
  };
}

export function lefthookEffective(version = LEFTHOOK_VERSION): Record<string, unknown> {
  return effectiveWrapper(version, { run: LEFTHOOK_JOB, stage_fixed: false });
}

export function lefthookEffectiveVariants(version: string): readonly Record<string, unknown>[] {
  return [effectiveWrapper(version, { run: LEFTHOOK_JOB }), lefthookEffective(version)];
}
