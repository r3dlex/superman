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
import { sanitizeChildToolEnv } from "./exec.ts";

export type Environment = Record<string, string | undefined>;

export const SYSTEM_NAMES = [
  "PATH",
  "HOME",
  "TMPDIR",
  "TEMP",
  "TMP",
  "USER",
  "LOGNAME",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "TERM",
  "TZ",
  "SYSTEMROOT",
  "COMSPEC",
  "PATHEXT",
  "WINDIR",
  "USERPROFILE",
  "XDG_CACHE_HOME",
  "XDG_CONFIG_HOME",
  "XDG_RUNTIME_DIR",
] as const;

const TOOL_NAMES = {
  everyTool: [
    ...SYSTEM_NAMES,
    "CI",
    "FORCE_COLOR",
    "NO_COLOR",
    "NODE_ENV",
    "SUPERMAN_DENO_BIN",
    "SUPERMAN_NODE_BIN",
    "DENO_BIN",
    "ARCHGATE_BIN",
    "TRIVY_BIN",
    "PROTO_HOME",
    "PNPM_HOME",
    "VOLTA_HOME",
    "NVM_DIR",
    "ASDF_DIR",
    "ASDF_DATA_DIR",
    "MISE_DATA_DIR",
    "CARGO_HOME",
    "RUSTUP_HOME",
    "RUSTUP_TOOLCHAIN",
    "MIX_HOME",
    "HEX_HOME",
    "DOTNET_ROOT",
    "NUGET_PACKAGES",
    "STACK_ROOT",
    "CABAL_DIR",
    "VIRTUAL_ENV",
  ],
  stagedIndex: ["GIT_INDEX_FILE", "GIT_DIR"],
  trivy: [
    "TRIVY_CACHE_DIR",
    "HTTP_PROXY",
    "http_proxy",
    "HTTPS_PROXY",
    "https_proxy",
    "ALL_PROXY",
    "all_proxy",
    "NO_PROXY",
    "no_proxy",
    "SSL_CERT_FILE",
    "SSL_CERT_DIR",
  ],
} as const;

export type ToolNeeds = {
  also?: "stagedIndex" | "trivy";
  declared?: readonly string[];
  set?: Environment;
  sanitized?: boolean;
};

function everyToolValues(root: string, callerPath: string | undefined): Environment {
  const local = join(root, "node_modules", ".bin");
  return {
    PATH: callerPath ? `${local}:${callerPath}` : local,
    TSRS_FAST: undefined,
    PNPM_CONFIG_VERIFY_DEPS_BEFORE_RUN: "false",
    PNPM_CONFIG_IGNORE_SCRIPTS: "true",
    PNPM_CONFIG_IGNORE_PNPMFILE: "true",
    PNPM_CONFIG_MANAGE_PACKAGE_MANAGER_VERSIONS: "false",
  };
}

export function pickSet(caller: Environment, names: readonly string[]): Environment {
  return Object.fromEntries(
    names
      .filter((name) => Object.hasOwn(caller, name) && caller[name] !== undefined)
      .map((name) => [name, caller[name]]),
  );
}

export function toolEnvironment(root: string, caller: Environment | undefined, needs: ToolNeeds = {}): Environment {
  const source = caller ?? process.env;
  const declared = (needs.declared ?? []).filter((name) => !declaredNameError(name));
  const names = [...TOOL_NAMES.everyTool, ...(needs.also ? TOOL_NAMES[needs.also] : []), ...declared];
  return {
    ...pickSet(needs.sanitized ? sanitizeChildToolEnv(source) : source, names),
    ...(needs.sanitized ? sanitizeChildToolEnv({}) : {}),
    ...needs.set,
    ...everyToolValues(root, source.PATH),
  };
}

export function wholeCallerEnvironment(root: string, caller: Environment | undefined): Environment {
  const source = caller ?? process.env;
  return { ...source, ...everyToolValues(root, source.PATH) };
}

export function declaredNameError(name: string): string | undefined {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/u.test(name)) return "is not a valid variable name";
  const upper = name.toUpperCase();
  if (Object.hasOwn(everyToolValues("", undefined), upper)) return "is set by superman for every tool";
  if (sanitizeChildToolEnv({ [upper]: name })[upper] !== name) return "belongs to a group no tool receives";
  return undefined;
}

export type LeftOut = { leftOut?: number };

export function countLeftOut(caller: Environment | undefined, given: Environment): number {
  const callerNames = Object.entries(caller ?? process.env).filter(([, value]) => value !== undefined);
  return callerNames.filter(([name]) => !Object.hasOwn(given, name)).length;
}

export function withLeftOut(reason: string, { leftOut }: LeftOut): string {
  if (!leftOut) return reason;
  return `${reason.trimEnd()}\n${leftOut} variable(s) of the caller were not passed on; declare a needed name in gates.env of superman.config.json`;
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
