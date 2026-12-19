const PROVISION_ARGV = ["pnpm", "install", "--frozen-lockfile", "--ignore-scripts", "--ignore-pnpmfile"] as const;

export function npmrcTemplate(): string {
  return ["ignore-scripts=true", "ignore-pnpmfile=true", "save-exact=true", ""].join("\n");
}

export function provisionArgv(): string[] {
  return [...PROVISION_ARGV];
}

function suppressedByNpmrc(npmrc: string | undefined): boolean {
  let suppressed = false;
  for (const raw of (npmrc ?? "").split(/\r?\n/u)) {
    const match = /^\s*ignore-scripts\s*=\s*(.*?)\s*$/u.exec(raw);
    if (match) suppressed = match[1] === "true";
  }
  return suppressed;
}

export function provisioningErrors(
  argv: readonly string[],
  npmrc: string | undefined,
  env: Record<string, string | undefined>,
): string[] {
  const errors: string[] = [];
  if (!argv.includes("--frozen-lockfile")) errors.push("provision: --frozen-lockfile is required");
  if (!argv.includes("--ignore-scripts") && !suppressedByNpmrc(npmrc)) {
    errors.push("provision: lifecycle scripts must be suppressed by --ignore-scripts or .npmrc");
    if (env.LEFTHOOK !== undefined) errors.push("provision: LEFTHOOK is not a lifecycle-script suppression");
  }
  if (argv.includes("--force")) errors.push("provision: --force is not allowed");
  if (argv.some((entry) => entry === "lefthook" || entry === "postinstall" || entry === "install-scripts")) {
    errors.push("provision: a native Lefthook installer is not allowed");
  }
  return errors;
}
