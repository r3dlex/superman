import { readFileSync } from "node:fs";
import { join } from "node:path";
import { type ExecHost, exec } from "../exec.ts";
import { asObject, nonEmptyText } from "../json.ts";
import type {
  AllowedOptionSpec,
  EngineVersionResult,
  G6OutcomeClass,
  MutationEngineLeg,
  MutationLanguage,
} from "./mutationEngine.ts";

export const STRYKER_ENGINE_NAME = "stryker";
export const STRYKER_DEFAULT_VERSION = "10.1.1";
export const STRYKER_CHANGED_LINE_RULE = "changed-line (D15)";
export const STRYKER_WHOLE_SCOPE_RULE = "whole-scope";

const STRYKER_OUTCOME_TABLE: Readonly<Record<string, G6OutcomeClass>> = {
  Killed: "killed",
  Survived: "survived",
  NoCoverage: "survived",
  Timeout: "timeout",
  CompileError: "invalid",
  RuntimeError: "invalid",
  Ignored: "invalid",
  Pending: "invalid",
};

const STRYKER_OPTIONS_ALLOWLIST: readonly AllowedOptionSpec[] = [
  { flag: "--concurrency", kind: "value", aliases: ["-c"] },
  { flag: "--timeoutMS", kind: "value" },
  { flag: "--timeoutFactor", kind: "value" },
];

export const STRYKER_ENGINE_DESCRIPTOR: {
  readonly name: string;
  readonly languages: readonly MutationLanguage[];
  readonly canonicalLeg: MutationEngineLeg;
  readonly selectionRule: string;
  readonly optionsAllowlist: readonly AllowedOptionSpec[];
  readonly outcomeTable: Readonly<Record<string, G6OutcomeClass>>;
} = {
  name: STRYKER_ENGINE_NAME,
  languages: ["ts"],
  canonicalLeg: "all",
  selectionRule: STRYKER_CHANGED_LINE_RULE,
  optionsAllowlist: STRYKER_OPTIONS_ALLOWLIST,
  outcomeTable: STRYKER_OUTCOME_TABLE,
};

const VERSION_PROBE_TIMEOUT_MS = 30_000;

function readJsonObject(path: string): Record<string, unknown> | undefined {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, "utf8"));
  } catch {}
  return asObject(raw);
}

function extractSemver(output: string): string | undefined {
  return /(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)/u.exec(output)?.[1];
}

export function readStrykerPackagePin(dir: string): string | undefined {
  const pkg = readJsonObject(join(dir, "package.json"));
  if (!pkg) return undefined;
  for (const section of ["devDependencies", "dependencies", "optionalDependencies", "peerDependencies"] as const) {
    const deps = asObject(pkg[section]);
    const pinned = nonEmptyText(deps?.["@stryker-mutator/core"]);
    if (pinned) return pinned;
  }
  return undefined;
}

export function readStrykerPin(ctx: {
  root: string;
  scanRoot: string;
  lockTools: Readonly<Record<string, string>>;
  policyTools: Readonly<Record<string, string>>;
}): string | undefined {
  return (
    readStrykerPackagePin(ctx.scanRoot) ??
    readStrykerPackagePin(ctx.root) ??
    nonEmptyText(ctx.lockTools.stryker) ??
    nonEmptyText(ctx.policyTools.stryker)
  );
}

export async function readStrykerInstalledVersion(ctx: {
  cwd: string;
  env: Record<string, string | undefined>;
  host?: ExecHost;
}): Promise<EngineVersionResult> {
  const installedPkg = readJsonObject(join(ctx.cwd, "node_modules", "@stryker-mutator", "core", "package.json"));
  const fromNodeModules = nonEmptyText(installedPkg?.version);
  if (fromNodeModules) return { ok: true, version: fromNodeModules };
  const probed = await exec(
    ["stryker", "--version"],
    { cwd: ctx.cwd, env: ctx.env, timeoutMs: VERSION_PROBE_TIMEOUT_MS },
    ctx.host,
  );
  if (probed.error?.code === "ENOENT") {
    return { ok: false, kind: "missing-tool", reason: "stryker is not installed" };
  }
  if (probed.status !== 0) {
    return { ok: false, kind: "failed-command", reason: "stryker --version failed" };
  }
  const version = extractSemver(probed.stdout);
  if (!version) return { ok: false, kind: "policy-refusal", reason: "stryker version is missing" };
  return { ok: true, version };
}
