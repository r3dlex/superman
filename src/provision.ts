/**
 * Dependency provisioning. Lefthook's npm postinstall runs its native
 * installer, so the approved provisioning suppresses lifecycle scripts and
 * the pnpmfile; `LEFTHOOK=0` alone is not a safe installer outside CI. The
 * same rule is already carried by this repository's `.npmrc` and CI install
 * command; `init` renders it for an adopting repository.
 */
const PROVISION_ARGV = ["pnpm", "install", "--frozen-lockfile", "--ignore-scripts", "--ignore-pnpmfile"] as const;

export function npmrcTemplate(): string {
  return ["ignore-scripts=true", "ignore-pnpmfile=true", "save-exact=true", ""].join("\n");
}

export function provisionArgv(): string[] {
  return [...PROVISION_ARGV];
}

function suppressedByNpmrc(npmrc: string | undefined): boolean {
  return /^ignore-scripts\s*=\s*true\s*$/mu.test(npmrc ?? "");
}

/**
 * The provisioning errors, one line each. A frozen lockfile is required; a
 * lifecycle script must be suppressed by the argv or the reviewed `.npmrc`;
 * `LEFTHOOK=0` is never accepted as the suppression; `--force` and a native
 * installer are refused.
 */
export function provisioningErrors(
  argv: readonly string[],
  npmrc: string | undefined,
  env: Record<string, string | undefined>,
): string[] {
  const errors: string[] = [];
  if (!argv.includes("--frozen-lockfile")) errors.push("provision: --frozen-lockfile is required");
  if (!argv.includes("--ignore-scripts") && !suppressedByNpmrc(npmrc)) {
    errors.push("provision: lifecycle scripts must be suppressed by --ignore-scripts or .npmrc");
  }
  if (env.LEFTHOOK !== undefined && !argv.includes("--ignore-scripts") && !suppressedByNpmrc(npmrc)) {
    errors.push("provision: LEFTHOOK is not a lifecycle-script suppression");
  }
  if (argv.includes("--force")) errors.push("provision: --force is not allowed");
  if (argv.some((entry) => entry === "lefthook" || entry === "postinstall" || entry === "install-scripts")) {
    errors.push("provision: a native Lefthook installer is not allowed");
  }
  return errors;
}
