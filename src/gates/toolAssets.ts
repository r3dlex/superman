/**
 * GC05 `tool-assets.json` validator and leg-admission gate (spec §5.4, §5.10).
 *
 * Every entry carries a `candidate` or `accepted` status and the reviewed
 * approval record that authorized it. Required legs refuse `candidate` assets;
 * only an explicitly declared non-required candidate leg may execute one.
 */
import { asObject, nonEmptyText } from "../json.ts";

type ToolAssetStatus = "candidate" | "accepted";

export type ToolPlatformAsset = {
  url: string;
  sha256: string;
  binarySha256?: string;
  status?: ToolAssetStatus;
  approval?: string;
};

type ToolEntry = {
  version: string;
  status?: ToolAssetStatus;
  approval?: string;
  sourceCommit?: string;
  digests?: unknown[];
  [platform: string]: unknown;
};

export type ToolAssetsDocument = Record<string, ToolEntry>;

export type ToolAssetsValidation = { ok: boolean; errors: string[] };

export type ToolAssetAdmission =
  | {
      ok: true;
      version: string;
      status: ToolAssetStatus;
      approval: string;
      asset: ToolPlatformAsset;
    }
  | { ok: false; reason: string };

const SHA256_HEX = /^[a-f0-9]{64}$/u;
const GITHUB_ASSET_PATH = /^\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/./u;
const METADATA_KEYS = new Set(["version", "status", "approval", "sourceCommit", "digests", "entrypoint"]);

function isStatus(value: unknown): value is ToolAssetStatus {
  return value === "candidate" || value === "accepted";
}

function hasControlChar(value: string): boolean {
  for (const ch of value) {
    const code = ch.charCodeAt(0);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

function isValidGitHubAssetUrl(raw: unknown): boolean {
  const url = nonEmptyText(raw);
  if (!url || hasControlChar(url) || url.includes("\\")) return false;
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  return (
    parsed.protocol === "https:" &&
    parsed.hostname === "github.com" &&
    parsed.port === "" &&
    parsed.username === "" &&
    parsed.password === "" &&
    GITHUB_ASSET_PATH.test(parsed.pathname)
  );
}

function validatePlatformEntry(
  label: string,
  entry: Record<string, unknown>,
  inherited: { status: unknown; approval: unknown },
  errors: string[],
): void {
  if (!isValidGitHubAssetUrl(entry.url)) {
    errors.push(`${label}: url must be a valid https://github.com/ asset URL`);
  }
  const sha = nonEmptyText(entry.sha256);
  if (!sha || !SHA256_HEX.test(sha)) {
    errors.push(`${label}: sha256 must be a 64-character lowercase hex digest`);
  }
  if (entry.binarySha256 !== undefined) {
    const bin = nonEmptyText(entry.binarySha256);
    if (!bin || !SHA256_HEX.test(bin)) {
      errors.push(`${label}: binarySha256 must be a 64-character lowercase hex digest`);
    }
  }
  const rawStatus = entry.status !== undefined ? entry.status : inherited.status;
  if (rawStatus === undefined) {
    errors.push(`${label}: status is required (candidate or accepted)`);
  } else if (!isStatus(rawStatus)) {
    errors.push(`${label}: status must be candidate or accepted`);
  }
  const rawApproval = entry.approval !== undefined ? entry.approval : inherited.approval;
  if (!nonEmptyText(rawApproval)) {
    errors.push(`${label}: approval record is required`);
  }
}

function validateToolEntry(name: string, raw: unknown, errors: string[]): void {
  const entry = asObject(raw);
  if (!entry) {
    errors.push(`tool-assets.json: ${name} must be a JSON object`);
    return;
  }
  if (!nonEmptyText(entry.version)) {
    errors.push(`tool-assets.json: ${name}.version must be a non-empty string`);
  }
  if (entry.status !== undefined && !isStatus(entry.status)) {
    errors.push(`tool-assets.json: ${name}.status must be candidate or accepted`);
  }
  const platforms = Object.entries(entry).filter(([key]) => !METADATA_KEYS.has(key));
  if (!platforms.length) {
    errors.push(`tool-assets.json: ${name} declares no platform assets`);
    return;
  }
  const inherited = { status: entry.status, approval: entry.approval };
  for (const [platform, rawPlatform] of platforms) {
    const asset = asObject(rawPlatform);
    if (!asset) {
      errors.push(`tool-assets.json: ${name}.${platform} must be a JSON object`);
      continue;
    }
    validatePlatformEntry(`tool-assets.json: ${name}.${platform}`, asset, inherited, errors);
  }
}

/** Validates every entry in `tool-assets.json` for GC05 status, approval, URL, and digests. */
export function validateToolAssets(doc: unknown): ToolAssetsValidation {
  const root = asObject(doc);
  if (!root || Object.keys(root).length === 0) {
    return { ok: false, errors: ["tool-assets.json: must be a non-empty JSON object"] };
  }
  const errors: string[] = [];
  for (const [name, entry] of Object.entries(root)) {
    validateToolEntry(name, entry, errors);
  }
  return { ok: errors.length === 0, errors };
}

/** Enforces GC05 leg admission: required legs refuse `candidate` tool assets. */
export function assertToolAssetAllowed(
  doc: unknown,
  tool: string,
  platform: string,
  options: { legKind: "required" | "candidate" },
): ToolAssetAdmission {
  const checked = validateToolAssets(doc);
  if (!checked.ok) return { ok: false, reason: checked.errors.join("; ") };
  const root = doc as Record<string, unknown>;
  if (!Object.hasOwn(root, tool)) return { ok: false, reason: `tool-assets.json: missing tool ${tool}` };
  const entry = root[tool] as Record<string, unknown>;
  if (METADATA_KEYS.has(platform) || !Object.hasOwn(entry, platform)) {
    return { ok: false, reason: `tool-assets.json: missing asset ${tool}.${platform}` };
  }
  const rawAsset = entry[platform] as Record<string, unknown>;
  const status: ToolAssetStatus =
    entry.status === "candidate" ? "candidate" : ((rawAsset.status ?? entry.status) as ToolAssetStatus);
  const approval = (rawAsset.approval ?? entry.approval) as string;
  if (options.legKind === "required" && status === "candidate") {
    return {
      ok: false,
      reason: `tool-assets.json: ${tool}.${platform} has candidate status and is refused on a required leg`,
    };
  }
  return {
    ok: true,
    version: entry.version as string,
    status,
    approval,
    asset: rawAsset as unknown as ToolPlatformAsset,
  };
}
