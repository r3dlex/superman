import { RELEASE_VERSION } from "../version.ts";

export const NPM_LAUNCHER_PACKAGE_NAME = "superman-ai";
export const NPM_LAUNCHER_BIN_NAME = "superman";
export const NPM_LAUNCHER_BIN_REL_PATH = "bin/superman.mjs";
export const NPM_MIN_NODE_MAJOR = 26;

export const NPM_PLATFORM_SPECS = {
  "darwin-arm64": { packageName: "superman-ai-darwin-arm64", os: "darwin", cpu: "arm64" },
  "linux-x64": { packageName: "superman-ai-linux-x64", os: "linux", cpu: "x64", libc: "glibc" },
  "linux-arm64": { packageName: "superman-ai-linux-arm64", os: "linux", cpu: "arm64", libc: "glibc" },
} as const;

const DEFAULT_REQUIRED_ASSET_PATHS = [
  ".claude-plugin/plugin.json",
  ".codex-plugin/plugin.json",
  ".superman/deno.json",
  ".superman/runtime.json",
  "LICENSE",
  "README.md",
  "schema/config.v1.json",
  "schema/hook.v1.json",
  "schema/lock.v1.json",
  "schema/receipt.v1.json",
] as const;

const LAUNCHER_HEADER = `#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { constants as osConstants } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";`;

const LAUNCHER_RUNTIME_BODY = `const PLATFORM_PACKAGES = {
  "darwin-arm64": "superman-ai-darwin-arm64",
  "linux-arm64": "superman-ai-linux-arm64",
  "linux-x64": "superman-ai-linux-x64"
};

const fail = (message) => {
  process.stderr.write("superman-ai: " + message + "\\n");
  process.exit(2);
};

const hasDisallowedScripts = (pkg) =>
  pkg.scripts !== undefined &&
  (pkg.scripts === null ||
    typeof pkg.scripts !== "object" ||
    Array.isArray(pkg.scripts) ||
    Object.keys(pkg.scripts).length > 0);

const readRegularJson = (filePath, label) => {
  let stat;
  try {
    stat = lstatSync(filePath);
  } catch {
    fail("missing " + label + ": " + filePath);
  }
  if (stat.isSymbolicLink() || !stat.isFile()) {
    fail(label + " must be a regular file: " + filePath);
  }
  try {
    return JSON.parse(readFileSync(filePath, "utf8"));
  } catch {
    fail("invalid JSON in " + label + ": " + filePath);
  }
};

const verifyPackageEntry = (rootDir, relPath, requireExecutable) => {
  const segments = relPath.split("/");
  let current = rootDir;
  for (let i = 0; i < segments.length - 1; i += 1) {
    current = join(current, segments[i]);
    let dirStat;
    try {
      dirStat = lstatSync(current);
    } catch {
      fail("missing canonical asset directory in platform package: " + relPath);
    }
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
      fail("invalid canonical asset directory in platform package: " + relPath);
    }
  }
  const fullPath = join(rootDir, ...segments);
  let fileStat;
  try {
    fileStat = lstatSync(fullPath);
  } catch {
    fail("missing canonical asset in platform package: " + relPath);
  }
  if (fileStat.isSymbolicLink() || !fileStat.isFile()) {
    fail("canonical asset must be a regular file: " + relPath);
  }
  if (requireExecutable && ((fileStat.mode & 0o111) === 0 || fileStat.size === 0)) {
    fail("platform binary is empty or not executable: " + relPath);
  }
  return fullPath;
};

const nodeVersionText = String(process.versions?.node ?? "");
const nodeMajor = Number.parseInt(nodeVersionText.split(".")[0] ?? "", 10);
if (!Number.isInteger(nodeMajor) || nodeMajor < MIN_NODE_MAJOR) {
  fail("incompatible Node runtime (" + (nodeVersionText || "unknown") + "); requires Node >=" + String(MIN_NODE_MAJOR));
}

const selfPath = fileURLToPath(import.meta.url);
const invokedArg = process.argv[1];
let directEntry = false;
if (typeof invokedArg === "string" && invokedArg.length > 0) {
  try {
    directEntry = realpathSync(invokedArg) === realpathSync(selfPath);
  } catch {
    directEntry = false;
  }
}
if (!directEntry) {
  fail("incompatible Node/npm invocation: invoke the superman CLI binary entry directly");
}

const omitTokens = String(process.env.npm_config_omit ?? "").split(/[\\s,]+/u);
if (process.env.npm_config_optional === "false" || omitTokens.includes("optional")) {
  fail("incompatible npm invocation: optionalDependencies are required (do not use --omit=optional or --no-optional)");
}

const launcherRoot = resolve(dirname(realpathSync(selfPath)), "..");
const launcherManifestPath = join(launcherRoot, "package.json");
const launcherPkg = readRegularJson(launcherManifestPath, "launcher package.json");
if (launcherPkg?.name !== "superman-ai" || launcherPkg?.version !== EXPECTED_VERSION) {
  fail("launcher package.json mismatch (expected superman-ai@" + EXPECTED_VERSION + ")");
}
if (hasDisallowedScripts(launcherPkg)) {
  fail("launcher package superman-ai must not declare install or lifecycle scripts");
}

const platformKey = process.platform + "-" + process.arch;
const targetPkgName = Object.hasOwn(PLATFORM_PACKAGES, platformKey) ? PLATFORM_PACKAGES[platformKey] : undefined;
if (!targetPkgName) {
  fail("unsupported platform " + platformKey + "; supported platforms are darwin-arm64, linux-x64, linux-arm64");
}

const optionalDeps = launcherPkg.optionalDependencies;
if (!optionalDeps || typeof optionalDeps !== "object" || optionalDeps[targetPkgName] !== EXPECTED_VERSION) {
  fail("launcher optionalDependencies mismatch for " + targetPkgName + "@" + EXPECTED_VERSION);
}

let resolvedPlatformManifest;
try {
  resolvedPlatformManifest = createRequire(launcherManifestPath).resolve(targetPkgName + "/package.json");
} catch {
  fail("missing platform package " + targetPkgName + "@" + EXPECTED_VERSION + " for " + platformKey + "; no runtime download or fallback install is performed");
}

const platformManifestJson = readRegularJson(resolvedPlatformManifest, targetPkgName + " package.json");
const platformRoot = dirname(realpathSync(resolvedPlatformManifest));
if (platformManifestJson?.name !== targetPkgName || platformManifestJson?.version !== EXPECTED_VERSION) {
  fail(
    "platform package lockstep mismatch: expected " +
      targetPkgName +
      "@" +
      EXPECTED_VERSION +
      ", found " +
      String(platformManifestJson?.name ?? "unknown") +
      "@" +
      String(platformManifestJson?.version ?? "unknown")
  );
}
if (
  !Array.isArray(platformManifestJson.os) ||
  platformManifestJson.os.length !== 1 ||
  platformManifestJson.os[0] !== process.platform ||
  !Array.isArray(platformManifestJson.cpu) ||
  platformManifestJson.cpu.length !== 1 ||
  platformManifestJson.cpu[0] !== process.arch ||
  (process.platform === "linux" &&
    (!Array.isArray(platformManifestJson.libc) ||
      platformManifestJson.libc.length !== 1 ||
      platformManifestJson.libc[0] !== "glibc"))
) {
  fail("platform package target mismatch for " + targetPkgName + " on " + platformKey);
}
if (hasDisallowedScripts(platformManifestJson)) {
  fail("platform package " + targetPkgName + " must not declare install or lifecycle scripts");
}

const binaryPath = verifyPackageEntry(platformRoot, BINARY_REL_PATH, true);
for (const assetRel of REQUIRED_ASSETS) {
  verifyPackageEntry(platformRoot, assetRel, false);
}

const outcome = spawnSync(binaryPath, process.argv.slice(2), { stdio: "inherit", shell: false, windowsHide: true });
if (outcome.error) {
  fail("failed to execute compiled binary: " + outcome.error.message);
}
if (typeof outcome.status === "number") {
  process.exit(outcome.status);
}
const signalCode = outcome.signal ? osConstants.signals[outcome.signal] : undefined;
process.exit(typeof signalCode === "number" ? 128 + signalCode : 1);
`;

export type NpmLauncherTemplateInput = {
  version?: string;
  binaryRelPath?: string;
  requiredAssetPaths?: readonly string[];
  minNodeMajor?: number;
};

function isValidLauncherVersion(version: string): boolean {
  const match = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-(.+))?$/u.exec(version);
  if (!match) return false;
  if (match[4] === undefined) return true;
  for (const part of match[4].split(".")) {
    if (!/^[0-9A-Za-z-]+$/u.test(part)) return false;
    if (/^\d+$/u.test(part) && part.length > 1 && part.startsWith("0")) return false;
  }
  return true;
}

function assertSafeLauncherPath(relPath: string, label: string): string {
  if (relPath.includes("\\") || /\p{Cc}/u.test(relPath) || relPath === "package.json") {
    throw new Error(["invalid launcher path (", label, '): "', relPath, '"'].join(""));
  }
  const segments = relPath.split("/");
  if (segments.some((segment) => !segment || segment === "." || segment === "..")) {
    throw new Error(["invalid launcher path (", label, '): "', relPath, '"'].join(""));
  }
  return relPath;
}

function normalizeRequiredAssets(paths: readonly string[], binaryRelPath: string): string[] {
  if (paths.length === 0) throw new Error("requiredAssetPaths must be non-empty");
  const unique = new Set<string>();
  for (const raw of paths) {
    const checked = assertSafeLauncherPath(raw, "requiredAssetPaths");
    if (checked === binaryRelPath) {
      throw new Error(['invalid launcher path (requiredAssetPaths collides with binary): "', checked, '"'].join(""));
    }
    unique.add(checked);
  }
  return [...unique].sort();
}

export function renderNpmLauncher(input: NpmLauncherTemplateInput = {}): string {
  const version = input.version ?? RELEASE_VERSION;
  if (!isValidLauncherVersion(version)) {
    throw new Error(['invalid launcher version: "', version, '"'].join(""));
  }
  const binaryRelPath = assertSafeLauncherPath(input.binaryRelPath ?? NPM_LAUNCHER_BIN_NAME, "binaryRelPath");
  const requiredAssets = normalizeRequiredAssets(
    input.requiredAssetPaths ?? DEFAULT_REQUIRED_ASSET_PATHS,
    binaryRelPath,
  );
  const minNodeMajor = input.minNodeMajor ?? NPM_MIN_NODE_MAJOR;
  if (!Number.isSafeInteger(minNodeMajor) || minNodeMajor < 1) {
    throw new Error(["invalid minNodeMajor: ", String(minNodeMajor)].join(""));
  }
  const constantsBlock = [
    ["const EXPECTED_VERSION = ", JSON.stringify(version), ";"].join(""),
    ["const MIN_NODE_MAJOR = ", String(minNodeMajor), ";"].join(""),
    ["const BINARY_REL_PATH = ", JSON.stringify(binaryRelPath), ";"].join(""),
    ["const REQUIRED_ASSETS = ", JSON.stringify(requiredAssets), ";"].join(""),
  ].join("\n");
  return [LAUNCHER_HEADER, constantsBlock, LAUNCHER_RUNTIME_BODY].join("\n\n");
}
