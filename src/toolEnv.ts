import {
  accessSync,
  constants,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
  symlinkSync,
} from "node:fs";
import { delimiter, join, resolve } from "node:path";

/**
 * The child environment for a reviewed tool: the caller's environment with
 * the repository's `node_modules/.bin` first on PATH and `TSRS_FAST`
 * removed. Both the gate and the hook adapter use this one helper so a tool
 * sees the same environment whichever entrypoint ran it.
 */
export function toolEnvironment(
  root: string,
  extra: Record<string, string | undefined> | undefined,
): Record<string, string | undefined> {
  const source = extra ?? process.env;
  const path = source.PATH ?? "";
  const local = join(root, "node_modules", ".bin");
  return {
    ...source,
    PATH: path ? `${local}:${path}` : local,
    TSRS_FAST: undefined,
    PNPM_CONFIG_VERIFY_DEPS_BEFORE_RUN: "false",
    PNPM_CONFIG_IGNORE_SCRIPTS: "true",
    PNPM_CONFIG_IGNORE_PNPMFILE: "true",
    PNPM_CONFIG_MANAGE_PACKAGE_MANAGER_VERSIONS: "false",
  };
}

const ARCHGATE_NPM_SHIM_TAIL = "/shims/npm/archgate.cjs";
const ARCHGATE_NPM_SHIM_CONTENT = "shims/npm/archgate.cjs";
const MAX_SHIM_BYTES = 16_384;

function normalizePathSlashes(value: string): string {
  return value.replaceAll("\\", "/").toLowerCase();
}

function isExistingFile(candidate: string): boolean {
  try {
    return statSync(candidate).isFile();
  } catch {}
  return false;
}

function isExecutableFile(candidate: string): boolean {
  if (!isExistingFile(candidate)) return false;
  try {
    accessSync(candidate, constants.X_OK);
    return true;
  } catch {}
  return false;
}

export function resolveCommandPath(command: string, pathValue: string | undefined, cwd: string): string | undefined {
  if (command.includes("/") || command.includes("\\")) {
    const candidate = resolve(cwd, command);
    return isExistingFile(candidate) ? candidate : undefined;
  }
  let fallback: string | undefined;
  for (const dir of (pathValue ?? "").split(delimiter)) {
    if (!dir) continue;
    const candidate = join(dir, command);
    if (isExecutableFile(candidate)) return candidate;
    if (fallback === undefined && isExistingFile(candidate)) fallback = candidate;
  }
  return fallback;
}

export function findArchgateNpmShim(program: string, pathValue: string | undefined, cwd: string): string | undefined {
  const candidate = resolveCommandPath(program, pathValue, cwd);
  if (!candidate) return undefined;
  const resolved = resolve(candidate);
  try {
    const target = realpathSync(resolved);
    if (normalizePathSlashes(target).endsWith(ARCHGATE_NPM_SHIM_TAIL)) return target;
    if (statSync(target).size > MAX_SHIM_BYTES) return undefined;
    return normalizePathSlashes(readFileSync(target, "utf8")).includes(ARCHGATE_NPM_SHIM_CONTENT) ? target : undefined;
  } catch {}
  return undefined;
}

export function archgateNpmShimMessage(shimPath: string): string {
  return `archgate resolves to npm shim ${shimPath}; set ARCHGATE_BIN to the native binary (for example ~/.archgate/bin/archgate)`;
}

function tryRealpath(filePath: string): string | undefined {
  try {
    return realpathSync(filePath);
  } catch {}
  return undefined;
}

function linkRealpathEntry(sourceDir: string, targetDir: string, name: string): void {
  const target = tryRealpath(join(sourceDir, name));
  if (target) symlinkSync(target, join(targetDir, name));
}

export function linkSnapshotNodeModules(sourceRoot: string, snapshotPath: string): void {
  const resolvedSource = tryRealpath(join(sourceRoot, "node_modules"));
  if (!resolvedSource || !statSync(resolvedSource).isDirectory() || !existsSync(snapshotPath)) return;
  const targetNodeModules = join(snapshotPath, "node_modules");
  if (existsSync(targetNodeModules)) return;
  mkdirSync(targetNodeModules);
  for (const entry of readdirSync(resolvedSource)) {
    if (!entry.startsWith(".") || entry === ".pnpm") {
      linkRealpathEntry(resolvedSource, targetNodeModules, entry);
    }
  }
  const sourceBin = join(resolvedSource, ".bin");
  if (statSync(sourceBin, { throwIfNoEntry: false })?.isDirectory()) {
    const targetBin = join(targetNodeModules, ".bin");
    mkdirSync(targetBin);
    for (const command of readdirSync(sourceBin)) {
      linkRealpathEntry(sourceBin, targetBin, command);
    }
  }
}
