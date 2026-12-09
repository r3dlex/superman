/**
 * §5.10 deno operational runtime identity, change-model hashing, distinct
 * per-target test/typecheck identities, and selection-model reuse validation.
 */
import { createHash } from "node:crypto";
import { canonicalJson } from "../canonicalJson.ts";
import { type ExecHost, hostRuntimeIdentity, hostRuntimeVersion } from "../exec.ts";
import { matchesAny } from "../glob.ts";
import { compareText } from "./forceFull.ts";
import type {
  AffectedReceiptBlock,
  AffectedRuntimeIdentity,
  SelectionReuseCheck,
  TargetCommands,
  TargetIdentities,
} from "./types.ts";

const RUNTIME_INPUT_CATEGORIES: readonly { category: string; patterns: readonly string[] }[] = [
  { category: "runtimeVersion", patterns: [".deno-version", ".superman/ci/tool-assets.json", "superman.lock.json"] },
  { category: "launchProfile", patterns: [".superman/runtime.json", ".superman/launch*.json", ".superman/hooks/**"] },
  { category: "config", patterns: ["**/deno.json", "**/deno.jsonc", ".superman/deno.json", ".superman/deno.jsonc"] },
  { category: "lock", patterns: ["**/deno.lock", "pnpm-lock.yaml", "package-lock.json", "yarn.lock"] },
  { category: "importMap", patterns: ["**/import_map*.json", "**/import-map*.json"] },
  { category: "declaration", patterns: ["**/deno*.d.ts", "**/lib.deno*.d.ts", ".superman/**/*.d.ts"] },
  { category: "capabilityPolicy", patterns: [".superman/permissions*.json", ".superman/capabilities*.json"] },
  { category: "envPolicy", patterns: [".superman/env*.json"] },
  {
    category: "compileInput",
    patterns: [".superman/compile*.json", ".superman/build*.json", "**/build-manifest*.json"],
  },
  { category: "denort", patterns: [".superman/denort*.json", "**/denort*"] },
  { category: "buildAsset", patterns: [".superman/release*.json", "**/release-assets*.json", "skills/**"] },
];

export type RuntimeIdentityOverrides = {
  engine?: "deno" | "node";
  version?: string;
  channel?: string;
  form?: "source" | "compiled";
  executableHash?: string;
  nodeToolHostVersion?: string;
  extraInputHashes?: Record<string, string>;
};

export function sha256Prefixed(value: string): string {
  return `sha256-${createHash("sha256").update(value).digest("hex")}`;
}

async function hashCategoryInputs(
  sortedFiles: readonly string[],
  patterns: readonly string[],
  readContent: (path: string) => Promise<string | undefined>,
): Promise<string | undefined> {
  const matched = sortedFiles.filter((file) => matchesAny(patterns, file, { caseInsensitive: true }));
  if (matched.length === 0) return undefined;
  const entries: [string, string][] = [];
  for (const file of matched) {
    const content = await readContent(file);
    entries.push([file, content === undefined ? "missing" : sha256Prefixed(content)]);
  }
  return sha256Prefixed(canonicalJson(entries));
}

/** Collects actual host runtime & §5.10 input hashes for the evaluated snapshot. */
export async function resolveRuntimeIdentity(options: {
  evaluatedFiles: readonly string[];
  readContent: (path: string) => Promise<string | undefined>;
  host?: ExecHost;
  overrides?: RuntimeIdentityOverrides;
}): Promise<AffectedRuntimeIdentity> {
  const denoVersion = hostRuntimeVersion();
  const runtimeHost = hostRuntimeIdentity(options.host);
  const overrides = options.overrides;
  const sortedFiles = [...options.evaluatedFiles].sort(compareText);
  const inputHashes: Record<string, string> = { ...(overrides?.extraInputHashes ?? {}) };
  for (const { category, patterns } of RUNTIME_INPUT_CATEGORIES) {
    const digest = await hashCategoryInputs(sortedFiles, patterns, options.readContent);
    if (digest) inputHashes[category] = digest;
  }
  const orderedInputHashes = Object.fromEntries(
    Object.keys(inputHashes)
      .sort(compareText)
      .map((key) => [key, inputHashes[key] as string]),
  );
  const engine = overrides?.engine ?? (denoVersion ? "deno" : "node");
  const defaultForm = runtimeHost.standalone === true ? "compiled" : "source";
  const nodeToolHostVersion =
    overrides?.nodeToolHostVersion ?? (!denoVersion && engine === "node" ? process.versions.node : undefined);
  return {
    engine,
    version: overrides?.version ?? denoVersion ?? process.versions.node,
    channel: overrides?.channel ?? "stable",
    form: overrides?.form ?? defaultForm,
    ...(overrides?.executableHash ? { executableHash: overrides.executableHash } : {}),
    ...(nodeToolHostVersion ? { nodeToolHostVersion } : {}),
    inputHashes: orderedInputHashes,
  };
}

/** Computes distinct result/cache identities for a target's `test` and `typecheck` commands. */
export function computeTargetIdentities(params: {
  targetId: string;
  provider: string;
  commands: TargetCommands;
  files: readonly string[];
  runtimeAssets: readonly string[];
  nonImportInputs: readonly string[];
  runtimeIdentity: AffectedRuntimeIdentity;
}): TargetIdentities {
  const basePayload = {
    schema: "superman.target-identity/1",
    target: params.targetId,
    provider: params.provider,
    files: [...params.files].sort(compareText),
    runtimeAssets: [...params.runtimeAssets].sort(compareText),
    nonImportInputs: [...params.nonImportInputs].sort(compareText),
    runtimeIdentity: params.runtimeIdentity,
  };
  const identities: TargetIdentities = {};
  if (params.commands.test?.length) {
    identities.test = sha256Prefixed(canonicalJson({ ...basePayload, gate: "G2:test", argv: params.commands.test }));
  }
  if (params.commands.typecheck?.length) {
    identities.typecheck = sha256Prefixed(
      canonicalJson({ ...basePayload, gate: "G2:typecheck", argv: params.commands.typecheck }),
    );
  }
  return identities;
}

/** Computes a deterministic identity hash for the whole change-model configuration + snapshot + runtime profile. */
export function computeModelHash(params: {
  base: string;
  head: string;
  evaluatedSha?: string;
  snapshotHash: string;
  runtimeIdentity: AffectedRuntimeIdentity;
  affectedConfig: unknown;
  providerIds: readonly string[];
}): string {
  return sha256Prefixed(
    canonicalJson({
      schema: "superman.change-model/1",
      base: params.base,
      head: params.head,
      evaluatedSha: params.evaluatedSha ?? params.head,
      snapshotHash: params.snapshotHash,
      runtimeIdentity: params.runtimeIdentity,
      affectedConfig: params.affectedConfig ?? null,
      providerIds: [...params.providerIds].sort(compareText),
    }),
  );
}

/** Verifies whether a previously computed change model can be reused under current runtime/profile/snapshot inputs. */
export function canReuseSelectionModel(
  previous: AffectedReceiptBlock,
  current: Pick<
    AffectedReceiptBlock,
    "base" | "head" | "evaluatedSha" | "snapshotHash" | "runtimeIdentity" | "modelHash" | "safetyLedger"
  >,
): SelectionReuseCheck {
  const reasons: string[] = [];
  if (canonicalJson(previous.runtimeIdentity) !== canonicalJson(current.runtimeIdentity)) {
    reasons.push("runtime or deno profile identity changed");
  }
  if (previous.base !== current.base || previous.head !== current.head) {
    reasons.push("base or head revision changed");
  }
  if ((previous.evaluatedSha ?? previous.head) !== (current.evaluatedSha ?? current.head)) {
    reasons.push("evaluated snapshot revision changed");
  }
  if (previous.snapshotHash !== current.snapshotHash) {
    reasons.push("checked input snapshot hash changed");
  }
  if (previous.modelHash !== current.modelHash && reasons.length === 0) {
    reasons.push("change model configuration or provider set changed");
  }
  if (current.safetyLedger.state !== "on") {
    reasons.push(`safety ledger state is ${current.safetyLedger.state}`);
  }
  return { reusable: reasons.length === 0, reasons };
}
