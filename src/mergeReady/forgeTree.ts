import { asObject, nonEmptyText } from "../core/json.ts";
import { exec } from "../exec.ts";
import { type ForgeContext, gh, TOOL_TIMEOUT_MS, ToolFailure } from "../forge.ts";
import { isRegularFileMode } from "../gates/effectiveConfig.ts";
import { isSafeRelativePath } from "../gates/mutationEngine.ts";
import { matchesAny } from "../glob.ts";
import { decodeGitHubContent, encodeRepoPath } from "./policyLoader.ts";
import type { ShardTreeBlob, ShardTreeEvidence } from "./types.ts";

const DISPOSITIONS_PATH = ".superman/ci/mutation-dispositions.json";
const DEFAULT_SCOPE = ["src/**/*.ts", "!**/*.test.ts"] as const;

type ScopePatterns = { includes: string[]; excludes: string[] };

function isTreeMode(mode: string): boolean {
  return /^[0-7]{6}$/u.test(mode);
}

function isNonNegativeSafeInteger(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) >= 0;
}

function hasControlChar(value: string): boolean {
  for (const ch of value) {
    const code = ch.charCodeAt(0);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

function parseScopePatterns(bootstrap: Record<string, unknown> | undefined): ScopePatterns | string {
  if (!bootstrap) return "protected .superman/ci/bootstrap.json is unavailable for evaluated tree scope";
  const quality = asObject(bootstrap.quality);
  const mutation = quality ? asObject(quality.mutation) : undefined;
  const rawScope = mutation?.scope;
  if (rawScope !== undefined && (!Array.isArray(rawScope) || rawScope.length === 0)) {
    return "bootstrap.json quality.mutation.scope must be a non-empty string array";
  }
  const patterns: string[] = [];
  if (rawScope === undefined) {
    patterns.push(...DEFAULT_SCOPE);
  } else {
    for (const item of rawScope) {
      const pattern = nonEmptyText(item);
      if (!pattern) return "bootstrap.json quality.mutation.scope contains an invalid pattern";
      patterns.push(pattern);
    }
  }
  const includes: string[] = [];
  const excludes: string[] = [];
  for (const pattern of patterns) {
    if (pattern.startsWith("!")) {
      const stripped = pattern.slice(1);
      if (!stripped) return "bootstrap.json quality.mutation.scope contains an empty exclusion";
      excludes.push(stripped);
    } else {
      includes.push(pattern);
    }
  }
  if (includes.length === 0) return "bootstrap.json quality.mutation.scope has no inclusion pattern";
  return { includes, excludes };
}

function scopeMatches(scope: ScopePatterns, path: string): boolean {
  return matchesAny(scope.includes, path) && !matchesAny(scope.excludes, path);
}

function validateTree(
  raw: unknown,
  scope: ScopePatterns,
): { ok: true; blobs: ShardTreeBlob[] } | { ok: false; reasons: string[] } {
  const reasons: string[] = [];
  const root = asObject(raw);
  if (!root) return { ok: false, reasons: ["evaluatedSha Git tree response must be an object"] };
  if (root.truncated === true) reasons.push("evaluatedSha Git tree is truncated");
  else if (root.truncated !== undefined && typeof root.truncated !== "boolean") {
    reasons.push("evaluatedSha Git tree truncated flag must be a boolean");
  }
  if (!Array.isArray(root.tree)) {
    return { ok: false, reasons: [...reasons, "evaluatedSha Git tree response must contain a tree array"] };
  }
  const seen = new Set<string>();
  const blobs: ShardTreeBlob[] = [];
  for (const rawEntry of root.tree) {
    const entry = asObject(rawEntry);
    if (!entry) {
      reasons.push("evaluatedSha Git tree contains a non-object entry");
      continue;
    }
    const path = entry.path;
    if (!isSafeRelativePath(path) || hasControlChar(path)) {
      reasons.push(`evaluatedSha Git tree contains an unsafe path ${String(path)}`);
      continue;
    }
    if (seen.has(path)) {
      reasons.push(`evaluatedSha Git tree contains duplicate path ${path}`);
      continue;
    }
    seen.add(path);
    const mode = entry.mode;
    const type = entry.type;
    if (typeof mode !== "string" || !isTreeMode(mode)) {
      reasons.push(`evaluatedSha Git tree entry ${path} has a malformed mode`);
      continue;
    }
    if (type !== "blob" && type !== "tree" && type !== "commit") {
      reasons.push(`evaluatedSha Git tree entry ${path} has a malformed type`);
      continue;
    }
    if (entry.sha !== undefined && (typeof entry.sha !== "string" || entry.sha.length === 0)) {
      reasons.push(`evaluatedSha Git tree entry ${path} has a malformed sha`);
      continue;
    }
    const size = entry.size;
    if (size !== undefined && !isNonNegativeSafeInteger(size)) {
      reasons.push(`evaluatedSha Git tree entry ${path} has an invalid size`);
      continue;
    }
    if (!scopeMatches(scope, path)) continue;
    if (mode === "120000") {
      reasons.push(`evaluatedSha Git tree scope entry ${path} is a symlink`);
      continue;
    }
    if (mode === "160000" || type === "commit") {
      reasons.push(`evaluatedSha Git tree scope entry ${path} is a submodule`);
      continue;
    }
    if (type !== "blob" || !isRegularFileMode(mode)) {
      reasons.push(`evaluatedSha Git tree scope entry ${path} is not a regular file`);
      continue;
    }
    if (size === undefined) {
      reasons.push(`evaluatedSha Git tree scope entry ${path} is missing a valid blob size`);
      continue;
    }
    blobs.push({ path, size });
  }
  if (reasons.length > 0) return { ok: false, reasons };
  const byPath = new Map(blobs.map((blob) => [blob.path, blob] as const));
  const orderedPaths = [...byPath.keys()].sort();
  return { ok: true, blobs: orderedPaths.map((path) => byPath.get(path) as ShardTreeBlob) };
}

function parseDispositions(
  text: string,
  label: string,
): { ok: true; temporalFiles: string[] } | { ok: false; reason: string } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { ok: false, reason: `${label} is not valid JSON` };
  }
  const root = asObject(parsed);
  if (root?.version !== 1 || !Array.isArray(root.dispositions)) {
    return { ok: false, reason: `${label} is malformed` };
  }
  const temporal = new Set<string>();
  for (const rawEntry of root.dispositions) {
    const entry = asObject(rawEntry);
    const file = nonEmptyText(entry?.file);
    const kind = entry?.kind;
    if (!isSafeRelativePath(file)) {
      return { ok: false, reason: `${label} contains a malformed disposition` };
    }
    if (kind !== "equivalent" && kind !== "temporal") {
      return { ok: false, reason: `${label} contains a malformed disposition` };
    }
    if (kind === "temporal") temporal.add(file);
  }
  return { ok: true, temporalFiles: [...temporal].sort() };
}

async function readTemporalDispositions(
  context: ForgeContext,
  evaluatedSha: string,
): Promise<{ ok: true; temporalFiles: string[] } | { ok: false; reason: string }> {
  const what = `${DISPOSITIONS_PATH} at ${evaluatedSha}`;
  const result = await exec(
    ["gh", "api", `repos/${context.repo}/contents/${encodeRepoPath(DISPOSITIONS_PATH)}?ref=${evaluatedSha}`],
    { cwd: context.cwd, env: context.env, timeoutMs: TOOL_TIMEOUT_MS },
    context.host,
  );
  if (result.error) return { ok: false, reason: `cannot read ${what}` };
  if (result.status !== 0) {
    if (/HTTP 404/u.test(result.stderr)) return { ok: true, temporalFiles: [] };
    return { ok: false, reason: `cannot read ${what}` };
  }
  let raw: unknown;
  try {
    raw = JSON.parse(result.stdout);
  } catch {
    return { ok: false, reason: `cannot parse ${what}` };
  }
  const decoded = decodeGitHubContent(raw, what);
  if (!decoded.ok) return { ok: false, reason: decoded.reason };
  return parseDispositions(decoded.text, what);
}

export async function loadShardTreeEvidence(
  context: ForgeContext,
  evaluatedSha: string,
  bootstrap: Record<string, unknown> | undefined,
): Promise<ShardTreeEvidence> {
  const scope = parseScopePatterns(bootstrap);
  if (typeof scope === "string") return { status: "invalid", reasons: [scope] };
  let raw: unknown;
  try {
    raw = await gh<unknown>(
      context,
      ["api", `repos/${context.repo}/git/trees/${evaluatedSha}?recursive=1`],
      `evaluated ${evaluatedSha}'s Git tree`,
    );
  } catch (error) {
    if (error instanceof ToolFailure) {
      return { status: "invalid", reasons: [`cannot read evaluated ${evaluatedSha}'s Git tree`] };
    }
    throw error;
  }
  const tree = validateTree(raw, scope);
  if (!tree.ok) return { status: "invalid", reasons: tree.reasons };
  const dispositions = await readTemporalDispositions(context, evaluatedSha);
  if (!dispositions.ok) return { status: "invalid", reasons: [dispositions.reason] };
  return { status: "loaded", blobs: tree.blobs, temporalFiles: dispositions.temporalFiles };
}
