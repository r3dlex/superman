// Q23 forbidden-flag enforcement and Q24 pre-entry env -i startup
// neutralization builders shared by source launches and compile invocations.
import { sortedRecord } from "../skills-policy.ts";
import {
  failPolicy,
  requireBool,
  requireObj,
  requireStringArray,
  requireStringRecord,
  requireText,
  sameStringArray,
} from "./common.ts";
import type { ReleaseStartupNeutralization } from "./manifest-types.ts";

const BLANKET_LONG = ["--allow", "all"].join("-");
const BLANKET_SHORT = ["-", "A"].join("");
const REQUIRED_FIXED_ENV_KEYS = ["DENO_NO_UPDATE_CHECK", "DENO_NO_PACKAGE_JSON", "DENO_NO_PROMPT"] as const;

export const MANDATORY_Q23_FORBIDDEN_FLAGS: readonly string[] = [
  BLANKET_LONG,
  BLANKET_SHORT,
  "--allow-ffi",
  "--allow-sys",
  "--allow-import",
  "--env-file",
  "--config",
  "-c",
  "-S",
  "--import-map",
  "--lock",
  "--unstable",
  "--unstable-worker-options",
];

const MANDATORY_Q24_FORBIDDEN_ENV: readonly string[] = [
  "DENO_V8_FLAGS",
  "DENO_PERMISSION_BROKER_PATH",
  "DENO_CERT",
  "DENO_TLS_CA_STORE",
  "DENO_FUTURE",
  "DENO_JOBS",
  "DENO_AUTH_TOKENS",
  "DENO_NPM_REGISTRY",
  "DENO_REGISTRY_URL",
  "NODE_OPTIONS",
  "NODE_PATH",
  "LD_PRELOAD",
  "LD_LIBRARY_PATH",
  "DYLD_INSERT_LIBRARIES",
  "DYLD_LIBRARY_PATH",
  "DENO_INTERNAL_CHILD_ENTRYPOINT",
  "NODE_CHANNEL_FD",
];

function matchesForbiddenFlag(flag: string, forbidden: string): boolean {
  // Match the flag, its `--flag=value` form, and family variants such as
  // `--unstable-kv` for a forbidden `--unstable`.
  return flag === forbidden || flag.startsWith(`${forbidden}=`) || flag.startsWith(`${forbidden}-`);
}

export function assertRuntimeEnvSafe(runtimeEnv: Record<string, unknown>): void {
  const allowlist = requireStringArray(runtimeEnv.allowlist, "runtime-env.allowlist");
  for (const name of allowlist) {
    if (MANDATORY_Q24_FORBIDDEN_ENV.includes(name)) {
      failPolicy(`runtime-env.json allowlist must not permit forbidden env var: ${name}`);
    }
  }
}

export function assertNoForbiddenFlags(flags: readonly string[], forbiddenFlags: readonly string[]): void {
  const denied = new Set([...MANDATORY_Q23_FORBIDDEN_FLAGS, ...forbiddenFlags]);
  for (const flag of flags) {
    if (flag === "--allow-net" || (flag.startsWith("--allow-net=") && flag !== "--allow-net=api.github.com")) {
      failPolicy(`unapproved network capability rejected by release policy: ${flag}`);
    }
    for (const bad of denied) {
      if (matchesForbiddenFlag(flag, bad)) failPolicy(`forbidden flag rejected by release policy: ${flag}`);
    }
  }
}

export function parseStartupNeutralization(
  raw: unknown,
  allowlistKey: "callerEnvAllowlist" | "compileEnvAllowlist",
  label: string,
): ReleaseStartupNeutralization {
  const obj = requireObj(raw, label);
  if (obj.mechanism !== "env-i-allowlist") failPolicy(`${label}.mechanism must be env-i-allowlist`);
  const launcher = requireText(obj.launcher, `${label}.launcher`);
  if (launcher !== "/usr/bin/env") failPolicy(`${label}.launcher must be /usr/bin/env`);
  const launcherArgs = requireStringArray(obj.launcherArgs, `${label}.launcherArgs`);
  if (!sameStringArray(launcherArgs, ["-i"])) failPolicy(`${label}.launcherArgs must be ["-i"]`);
  requireBool(obj.neutralizedBeforeDenoEntry, true, `${label}.neutralizedBeforeDenoEntry`);
  const allowlist = requireStringArray(obj[allowlistKey], `${label}.${allowlistKey}`);
  const fixedEnv = requireStringRecord(obj.fixedEnv, `${label}.fixedEnv`);
  for (const key of REQUIRED_FIXED_ENV_KEYS) {
    if (fixedEnv[key] !== "1") failPolicy(`${label}.fixedEnv.${key} must be "1"`);
  }
  const forbiddenInheritedEnv = requireStringArray(obj.forbiddenInheritedEnv, `${label}.forbiddenInheritedEnv`);
  const forbiddenSet = new Set(forbiddenInheritedEnv);
  for (const requiredForbidden of MANDATORY_Q24_FORBIDDEN_ENV) {
    if (!forbiddenSet.has(requiredForbidden)) {
      failPolicy(`${label}.forbiddenInheritedEnv is missing mandatory startup control: ${requiredForbidden}`);
    }
  }
  for (const allowed of allowlist) {
    if (forbiddenSet.has(allowed)) failPolicy(`${label}: ${allowed} cannot be both allowlisted and forbidden`);
  }
  return {
    mechanism: "env-i-allowlist",
    launcher,
    launcherArgs,
    allowlist,
    fixedEnv,
    forbiddenInheritedEnv,
    neutralizedBeforeDenoEntry: true,
  };
}

export function buildNeutralizedEnv(
  neutralization: ReleaseStartupNeutralization,
  callerEnv: Record<string, string | undefined>,
  extraAllowed: Record<string, string | undefined> = {},
): Record<string, string> {
  const allowed = new Set(neutralization.allowlist);
  const forbidden = new Set([...MANDATORY_Q24_FORBIDDEN_ENV, ...neutralization.forbiddenInheritedEnv]);
  const result: Record<string, string> = {};
  for (const key of neutralization.allowlist) {
    if (forbidden.has(key)) continue;
    const value = Object.hasOwn(callerEnv, key) ? callerEnv[key] : undefined;
    if (typeof value === "string") result[key] = value;
  }
  for (const [key, value] of Object.entries(extraAllowed)) {
    if (value === undefined) continue;
    if (forbidden.has(key) || !allowed.has(key)) {
      failPolicy(`environment variable is not permitted by startup neutralization: ${key}`);
    }
    result[key] = value;
  }
  for (const [key, value] of Object.entries(neutralization.fixedEnv)) result[key] = value;
  return sortedRecord(result);
}

export function buildEnvILaunchArgv(
  neutralization: ReleaseStartupNeutralization,
  env: Record<string, string>,
  commandArgv: readonly string[],
): string[] {
  if (!commandArgv.length) failPolicy("launch command argv must not be empty");
  const assignments: string[] = [];
  for (const key of Object.keys(env).sort()) {
    const value = env[key] as string;
    if (!key || key.includes("=") || key.includes("\0") || value.includes("\0")) {
      failPolicy(`invalid environment assignment for startup neutralization: ${key}`);
    }
    assignments.push(`${key}=${value}`);
  }
  return [neutralization.launcher, ...neutralization.launcherArgs, ...assignments, ...commandArgv];
}
