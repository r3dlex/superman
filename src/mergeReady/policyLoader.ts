// Protected base-branch policy loader for `merge-ready` (spec §5.4, §5.5, §5.10, §8).
// Reads governing policy JSON strictly from the forge at `baseSha` so neither
// candidate PR edits nor local working-tree files can ever relax or spoof policy.
import { exec } from "../exec.ts";
import { type ForgeContext, TOOL_TIMEOUT_MS, ToolFailure } from "../forge.ts";
import { asObject } from "../json.ts";

export type PolicyLoadResult =
  | { status: "ok"; source: "forge"; data: Record<string, unknown> }
  | { status: "absent" }
  | { status: "invalid"; source: "forge"; reason: string };

export type ProtectedPolicyBundle = {
  bootstrap: PolicyLoadResult;
  toolAssets: PolicyLoadResult;
  executionProfiles: PolicyLoadResult;
  coverage: PolicyLoadResult;
  broadAuditState: PolicyLoadResult;
};

/** Encodes each path segment for GitHub's `contents/{path}` endpoint. */
export function encodeRepoPath(path: string): string {
  return path
    .split("/")
    .map((segment) => encodeURIComponent(segment))
    .join("/");
}

/** Strictly decodes a GitHub `contents` regular-file base64 payload. */
export function decodeGitHubContent(
  raw: unknown,
  label: string,
): { ok: true; text: string } | { ok: false; reason: string } {
  const entry = asObject(raw);
  if (entry?.type !== "file" || entry.encoding !== "base64" || typeof entry.content !== "string") {
    return { ok: false, reason: `${label} is not a base64 regular file` };
  }
  const compact = entry.content.replace(/\s/gu, "");
  if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/u.test(compact)) {
    return { ok: false, reason: `${label} has invalid base64 content` };
  }
  return { ok: true, text: Buffer.from(compact, "base64").toString("utf8") };
}

function parseJsonObject(rawText: string, path: string): PolicyLoadResult {
  try {
    const parsed = asObject(JSON.parse(rawText));
    if (!parsed) return { status: "invalid", source: "forge", reason: `${path} must be a JSON object` };
    return { status: "ok", source: "forge", data: parsed };
  } catch {
    return { status: "invalid", source: "forge", reason: `${path} is not valid JSON` };
  }
}

/** Reads a protected JSON policy file strictly from `baseSha` on the forge; HTTP 404 is absent, all other errors fail closed. */
async function readProtectedPolicyJson(
  context: ForgeContext,
  baseSha: string,
  path: string,
): Promise<PolicyLoadResult> {
  const what = `${path} at ${baseSha}`;
  const result = await exec(
    ["gh", "api", `repos/${context.repo}/contents/${encodeRepoPath(path)}?ref=${baseSha}`],
    { cwd: context.cwd, env: context.env, timeoutMs: TOOL_TIMEOUT_MS },
    context.host,
  );
  if (result.error) throw new ToolFailure(`cannot read ${what}`);
  if (result.status !== 0) {
    if (/HTTP 404/u.test(result.stderr)) return { status: "absent" };
    throw new ToolFailure(`cannot read ${what}`);
  }
  let raw: unknown;
  try {
    raw = JSON.parse(result.stdout);
  } catch {
    throw new ToolFailure(`cannot parse ${what}`);
  }
  const decoded = decodeGitHubContent(raw, path);
  if (!decoded.ok) return { status: "invalid", source: "forge", reason: decoded.reason };
  return parseJsonObject(decoded.text, path);
}

/** Loads all governing protected policy files strictly anchored to `baseSha` (never candidate `headSha` or local `cwd`). */
export async function loadProtectedPolicyBundle(
  context: ForgeContext,
  baseSha: string,
): Promise<ProtectedPolicyBundle> {
  const [bootstrap, toolAssets, executionProfiles, coverage, broadAuditState] = await Promise.all([
    readProtectedPolicyJson(context, baseSha, ".superman/ci/bootstrap.json"),
    readProtectedPolicyJson(context, baseSha, ".superman/ci/tool-assets.json"),
    readProtectedPolicyJson(context, baseSha, ".superman/ci/execution-profiles.json"),
    readProtectedPolicyJson(context, baseSha, ".superman/ci/coverage.json"),
    readProtectedPolicyJson(context, baseSha, ".superman/ci/broad-audit-state.json"),
  ]);
  return { bootstrap, toolAssets, executionProfiles, coverage, broadAuditState };
}
