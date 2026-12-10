// Actual-runtime identity at doctor scope (spec §5.10). A deno-compatible
// version label or an executable named `node` is not identity: the probe binds
// the selected executable content, the deno/V8/bundled-TypeScript versions,
// the source form and entrypoint, and proves the Node tool host is real Node.
// Nothing here installs, repairs, widens a grant or falls back to Node.
import { createHash } from "node:crypto";
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { type ExecHost, exec, hostRuntimeIdentity, hostRuntimeVersion, NODE_DENO_GLOBAL_PROBE } from "./exec.ts";
import { asObject, text } from "./json.ts";

type RuntimeDigest = { name: string; path: string; sha256: string };

export type RuntimePolicy = {
  denoVersion: string;
  denoBinarySha256: string;
  compiledBinarySha256?: string;
  nodeMajor: string;
  entrypoint?: string;
  sourceExtensions?: string[];
  digests?: RuntimeDigest[];
};

export type RuntimeObservation = {
  denoVersion?: string;
  v8?: string;
  typescript?: string;
  executableSha256?: string;
  form?: "source" | "compiled" | "unknown";
  standalone?: boolean;
  mainModule?: string;
  execPath?: string;
  denoBin?: string;
  nodeVersion?: string;
  nodeDenoGlobal?: string;
  digests?: Record<string, string>;
};

export type RuntimeCheck = {
  failures: string[];
  unarmed: { check: string; reason: string }[];
};

export type RuntimeProbeOptions = {
  cwd: string;
  env: Record<string, string | undefined>;
  host?: ExecHost;
  platform?: string;
  nodeMajor: string;
};

export type RuntimeProbe = {
  policy: RuntimePolicy;
  observed: RuntimeObservation;
  check: RuntimeCheck;
  assetVersions: Record<string, string>;
};

/** A missing runtime or failed probe, printed as one doctor line. */
export class RuntimeProbeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RuntimeProbeError";
  }
}

const SOURCE_EXTENSIONS = [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"];
const PROBE_TIMEOUT_MS = 30_000;

function sha256File(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

function setExecutableDigest(observed: RuntimeObservation, execPath: string | undefined): void {
  try {
    const resolved = realpathSync(execPath as string);
    if (statSync(resolved).isFile()) observed.executableSha256 = sha256File(resolved);
  } catch {
    // verifyRuntime reports the missing executable digest.
  }
}

function sameRealPath(left: string, right: string): boolean {
  let resolvedLeft: string | undefined;
  let resolvedRight: string | undefined;
  try {
    resolvedLeft = realpathSync(left);
    resolvedRight = realpathSync(right);
  } catch {
    return false;
  }
  return resolvedLeft === resolvedRight;
}

function major(version: string | undefined): string | undefined {
  return version?.replace(/^v/u, "").split(".")[0];
}

function mainPath(mainModule: string): string {
  if (!mainModule.startsWith("file://")) return mainModule;
  try {
    return decodeURIComponent(new URL(mainModule).pathname);
  } catch {
    return mainModule;
  }
}

function isSourceEntrypoint(mainModule: string, execPath: string | undefined, extensions: string[]): boolean {
  if (execPath && (mainModule === execPath || mainModule === `file://${execPath}`)) return false;
  const path = mainPath(mainModule);
  return extensions.some((extension) => path.endsWith(extension));
}

function formOf(
  mainModule: string | undefined,
  execPath: string | undefined,
  standalone: boolean | undefined,
): RuntimeObservation["form"] {
  if (standalone === true) return "compiled";
  if (!mainModule || !execPath) return "unknown";
  if (mainModule === execPath || mainModule === `file://${execPath}`) return "compiled";
  if (mainModule.startsWith("file://") || mainModule.startsWith("/")) return "source";
  return "unknown";
}

export function verifyRuntime(policy: RuntimePolicy, observed: RuntimeObservation): RuntimeCheck {
  const failures: string[] = [];
  const unarmed: RuntimeCheck["unarmed"] = [];

  const admittedCompiled =
    observed.form === "compiled" && observed.standalone === true && Boolean(policy.compiledBinarySha256);
  const expectedExeSha256 = admittedCompiled ? (policy.compiledBinarySha256 as string) : policy.denoBinarySha256;
  if (!observed.denoVersion) failures.push("deno version evidence is missing");
  else if (observed.denoVersion !== policy.denoVersion) {
    failures.push(`deno version is ${observed.denoVersion}, expected ${policy.denoVersion}`);
  }
  if (!observed.executableSha256) failures.push("deno executable digest is missing");
  else if (observed.executableSha256 !== expectedExeSha256) {
    failures.push(`deno executable digest is ${observed.executableSha256}, expected ${expectedExeSha256}`);
  }
  if (
    !admittedCompiled &&
    observed.execPath &&
    observed.denoBin &&
    !sameRealPath(observed.execPath, observed.denoBin)
  ) {
    failures.push(`deno executable ${observed.execPath} does not match SUPERMAN_DENO_BIN ${observed.denoBin}`);
  }
  if (!admittedCompiled && !observed.v8) failures.push("deno V8 version evidence is missing");
  if (!admittedCompiled && !observed.typescript) failures.push("deno bundled TypeScript version evidence is missing");

  if (!observed.form || observed.form === "unknown") failures.push("runtime form is unknown");
  else if (observed.form === "compiled") {
    if (!admittedCompiled) failures.push("compiled runtime identity is not admitted (ticket 33)");
  } else if (!observed.mainModule) failures.push("source runtime entrypoint is missing");
  else if (
    observed.execPath &&
    (observed.mainModule === observed.execPath || observed.mainModule === `file://${observed.execPath}`)
  ) {
    failures.push("source runtime entrypoint is the executable");
  } else if (
    !isSourceEntrypoint(observed.mainModule, observed.execPath, policy.sourceExtensions ?? SOURCE_EXTENSIONS)
  ) {
    failures.push("source runtime entrypoint is not a source file");
  } else if (policy.entrypoint) {
    const path = mainPath(observed.mainModule);
    if (path !== policy.entrypoint && !path.endsWith(`/${policy.entrypoint}`)) {
      failures.push(`source runtime entrypoint is ${observed.mainModule}, expected ${policy.entrypoint}`);
    }
  }

  if (!observed.nodeVersion) failures.push("Node tool host version evidence is missing");
  else if (major(observed.nodeVersion) !== policy.nodeMajor) {
    failures.push(`Node tool host is ${observed.nodeVersion}, expected major ${policy.nodeMajor}`);
  }
  if (observed.nodeDenoGlobal === undefined) failures.push("Node tool host identity probe is missing");
  else if (observed.nodeDenoGlobal !== "undefined") {
    failures.push("Node tool host exposes deno; it is a deno shim, not real Node");
  }

  if (!policy.digests?.length) {
    unarmed.push({ check: "runtime-digests", reason: "config/capability/env/declaration digests are not declared" });
  } else {
    for (const digest of policy.digests) {
      const value = observed.digests?.[digest.name];
      if (!value) failures.push(`runtime digest ${digest.name} is missing`);
      else if (value !== digest.sha256) failures.push(`runtime digest ${digest.name} differs`);
    }
  }
  return { failures, unarmed };
}

function platformKey(): string {
  return `${process.platform}-${process.arch}`;
}

function parseDenoVersion(stdout: string): Pick<RuntimeObservation, "denoVersion" | "v8" | "typescript"> {
  return {
    denoVersion: /^deno\s+(\S+)/mu.exec(stdout)?.[1],
    v8: /^v8\s+(\S+)/mu.exec(stdout)?.[1],
    typescript: /^typescript\s+(\S+)/mu.exec(stdout)?.[1],
  };
}

function declaredDigests(value: unknown): RuntimeDigest[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const digests: RuntimeDigest[] = [];
  for (const entry of value) {
    const digest = asObject(entry);
    const name = text(digest?.name);
    const path = text(digest?.path);
    const sha256 = text(digest?.sha256);
    if (name && path && sha256) digests.push({ name, path, sha256 });
  }
  return digests.length ? digests : undefined;
}

function toolAssetVersions(assets: Record<string, unknown>): Record<string, string> {
  const versions: Record<string, string> = {};
  for (const [name, entry] of Object.entries(assets)) {
    const version = text(asObject(entry)?.version);
    if (version) versions[name] = version;
  }
  return versions;
}

function readPolicy(
  cwd: string,
  options: RuntimeProbeOptions,
): { policy: RuntimePolicy; assetVersions: Record<string, string> } {
  let assets: unknown;
  try {
    assets = JSON.parse(readFileSync(resolve(cwd, ".superman/ci/tool-assets.json"), "utf8"));
  } catch {
    // Missing or malformed JSON leaves assets undefined; the root check below refuses it.
  }
  const root = asObject(assets);
  if (!root) throw new RuntimeProbeError("tool-assets.json is missing or invalid");
  const platformName = options.platform ?? platformKey();
  const deno = asObject(root.deno);
  const platform = asObject(deno?.[platformName]);
  const denoVersion = text(deno?.version);
  const denoBinarySha256 = text(platform?.binarySha256);
  if (!denoVersion || !denoBinarySha256) throw new RuntimeProbeError("deno pin is missing from tool-assets.json");
  // Compiled-binary admission stays inert until a release-time `superman`
  // section is pinned into tool-assets.json (ticket 11); missing pins fail closed.
  const supermanRoot = asObject(root.superman);
  const supermanEntry =
    supermanRoot && text(supermanRoot.status) === "accepted" ? asObject(supermanRoot[platformName]) : undefined;
  const rawCompiledSha = text(supermanEntry?.binarySha256);
  const compiledBinarySha256 = rawCompiledSha && /^[0-9a-f]{64}$/u.test(rawCompiledSha) ? rawCompiledSha : undefined;
  const digests = declaredDigests(deno?.digests);
  const entrypoint = text(deno?.entrypoint) ?? "src/main.ts";
  return {
    policy: {
      denoVersion,
      denoBinarySha256,
      ...(compiledBinarySha256 ? { compiledBinarySha256 } : {}),
      nodeMajor: options.nodeMajor,
      entrypoint,
      ...(digests ? { digests } : {}),
    },
    assetVersions: toolAssetVersions(root),
  };
}

function collectDeclaredDigests(policy: RuntimePolicy, cwd: string, observed: RuntimeObservation): void {
  if (!policy.digests) return;
  observed.digests = {};
  for (const digest of policy.digests) {
    try {
      observed.digests[digest.name] = sha256File(resolve(cwd, digest.path));
    } catch {
      // verifyRuntime reports the missing digest.
    }
  }
}

async function probeDeno(
  policy: RuntimePolicy,
  options: RuntimeProbeOptions,
  observed: RuntimeObservation,
): Promise<void> {
  const denoBin = options.env.SUPERMAN_DENO_BIN;
  let identity: ReturnType<typeof hostRuntimeIdentity>;
  try {
    identity = hostRuntimeIdentity(options.host);
  } catch {
    throw new RuntimeProbeError(denoBin ? "deno runtime identity probe failed" : "SUPERMAN_DENO_BIN is not set");
  }
  if (identity.standalone === true && policy.compiledBinarySha256) {
    observed.mainModule = identity.mainModule;
    observed.execPath = identity.execPath;
    observed.standalone = true;
    observed.form = "compiled";
    observed.denoVersion = identity.denoVersion ?? hostRuntimeVersion();
    setExecutableDigest(observed, identity.execPath);
    collectDeclaredDigests(policy, options.cwd, observed);
    return;
  }
  if (!denoBin) throw new RuntimeProbeError("SUPERMAN_DENO_BIN is not set");
  if (!existsSync(denoBin)) throw new RuntimeProbeError(`deno runtime is missing at ${denoBin}`);
  observed.denoBin = denoBin;
  const version = await exec(
    [denoBin, "--version"],
    { cwd: options.cwd, env: options.env, timeoutMs: PROBE_TIMEOUT_MS },
    options.host,
  );
  if (version.error?.code === "ENOENT") throw new RuntimeProbeError(`deno runtime is missing at ${denoBin}`);
  if (version.error || version.status !== 0) throw new RuntimeProbeError("deno --version failed");
  Object.assign(observed, parseDenoVersion(version.stdout));
  observed.mainModule = identity.mainModule;
  observed.execPath = identity.execPath;
  observed.standalone = identity.standalone;
  observed.form = formOf(observed.mainModule, observed.execPath, observed.standalone);
  setExecutableDigest(observed, observed.execPath);
  collectDeclaredDigests(policy, options.cwd, observed);
}

async function probeNode(options: RuntimeProbeOptions, observed: RuntimeObservation): Promise<void> {
  const nodeBin = options.env.SUPERMAN_NODE_BIN ?? "node";
  const version = await exec(
    [nodeBin, "--version"],
    { cwd: options.cwd, env: options.env, timeoutMs: PROBE_TIMEOUT_MS },
    options.host,
  );
  if (version.error?.code === "ENOENT") throw new RuntimeProbeError("Node tool host is missing");
  if (version.error || version.status !== 0) throw new RuntimeProbeError("Node --version failed");
  observed.nodeVersion = version.stdout.trim().split(/\r?\n/u)[0];
  const identity = await exec(
    [nodeBin, "-p", NODE_DENO_GLOBAL_PROBE],
    { cwd: options.cwd, env: options.env, timeoutMs: PROBE_TIMEOUT_MS },
    options.host,
  );
  if (identity.error || identity.status !== 0) throw new RuntimeProbeError("Node tool host identity probe failed");
  observed.nodeDenoGlobal = identity.stdout.trim();
}

export async function probeRuntime(options: RuntimeProbeOptions): Promise<RuntimeProbe> {
  const { policy, assetVersions } = readPolicy(options.cwd, options);
  const observed: RuntimeObservation = {};
  await probeDeno(policy, options, observed);
  await probeNode(options, observed);
  return { policy, observed, check: verifyRuntime(policy, observed), assetVersions };
}
