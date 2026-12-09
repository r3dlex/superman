// Governed vault policy schema validation, defaults and path-safety predicates
// (spec §5.8, ADR 0012). The shipped schema/vault.v1.json owns the structural
// contract; this module adds cross-field invariants and strict path checks so
// unknown controls, fictional versions, traversal, symlinks and case/Unicode
// aliases all fail closed.
import { lstatSync } from "node:fs";
import { join, posix } from "node:path";
import { loadJsonFile } from "./load.ts";
import { readSchema, type SchemaError, validateSchema } from "./schema.ts";

const SUPERMAN_DIR = ".superman";
const VAULT_DIR = `${SUPERMAN_DIR}/vault`;
export const VAULT_POLICY_PATH = `${VAULT_DIR}/vault.json`;
export const VAULT_RAW_DIR = `${VAULT_DIR}/raw`;
export const VAULT_CANDIDATES_DIR = `${VAULT_DIR}/candidates`;
export const WIKI_INDEX_PATH = "wiki/index.md";
export const WIKI_LOG_PATH = "wiki/log.md";
export const GOVERNED_FILE_MODE = "100644";

const GOVERNED_PREFIXES = [
  VAULT_CANDIDATES_DIR,
  VAULT_POLICY_PATH,
  VAULT_RAW_DIR,
  VAULT_DIR,
  WIKI_INDEX_PATH,
  WIKI_LOG_PATH,
  SUPERMAN_DIR,
  "wiki",
] as const;

export const OKF_VERSION = "0.2" as const;
export const OKF_CONCEPTS_SPEC_COMMIT = "25461dbcdd5b2f3fc9aef99c19fb7d8a94ef6149";
export const OKF_TIMESTAMP_AMENDMENT_COMMIT = "ad30107c31c06aec8a7d5636e0d1058118604e6f";

export const DEFAULT_VAULT_BUDGETS = {
  concept_or_candidate: 16_384,
  index: 32_768,
  active_log: 131_072,
  raw_source: 4_194_304,
  raw_total: 67_108_864,
} as const;

export type VaultPolicy = {
  profile: 1;
  okf: {
    version: "0.2";
    concepts_spec: string;
    timestamp_amendment: string;
  };
  write_policy: {
    policy: "gate-1-only";
    raw: "explicit-gate-1-import";
    candidates: "ticket-or-wiki-pr";
    wiki: "ticket-or-wiki-pr";
  };
  budgets_bytes: {
    concept_or_candidate: number;
    index: number;
    active_log: number;
    raw_source: number;
    raw_total: number;
  };
  unknown_controls: "reject";
};

function invariantErrors(policy: VaultPolicy): SchemaError[] {
  const errors: SchemaError[] = [];
  if (policy.okf.concepts_spec === policy.okf.timestamp_amendment) {
    errors.push({
      pointer: "/okf/timestamp_amendment",
      message: "must be distinct from concepts_spec",
    });
  }
  if (policy.budgets_bytes.raw_total < policy.budgets_bytes.raw_source) {
    errors.push({
      pointer: "/budgets_bytes/raw_total",
      message: "must be at least raw_source",
    });
  }
  return errors;
}

/**
 * Returns the first symlink path prefix inside `root` along `relativePath`, if any.
 * Missing segments (`ENOENT`, `ENOTDIR`) stop the probe; any other `lstat` error
 * (such as `EACCES`, `EIO`, or `ELOOP`) is rethrown so callers fail closed.
 */
export function findSymlinkSegment(
  root: string,
  relativePath: string,
  lstat: (path: string) => { isSymbolicLink(): boolean } = lstatSync,
): string | undefined {
  let current = "";
  for (const part of relativePath.split("/")) {
    current = current ? `${current}/${part}` : part;
    let stat: { isSymbolicLink(): boolean };
    try {
      stat = lstat(join(root, current));
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT" || code === "ENOTDIR") return undefined;
      throw error;
    }
    if (stat.isSymbolicLink()) return current;
  }
  return undefined;
}

/** Validates an in-memory vault policy against `schema/vault.v1.json` and cross-field invariants. */
export function validateVaultPolicy(value: unknown): SchemaError[] {
  const errors = validateSchema(value, readSchema("vault"));
  if (errors.length) return errors;
  return invariantErrors(value as VaultPolicy);
}

/** Loads and strictly validates `.superman/vault/vault.json` relative to `cwd`, refusing symlinks. */
export function loadVaultPolicy(cwd: string): { policy?: VaultPolicy; errors: SchemaError[] } {
  let link: string | undefined;
  try {
    link = findSymlinkSegment(cwd, VAULT_POLICY_PATH);
  } catch (error) {
    return { errors: [{ pointer: "", message: `cannot inspect path: ${(error as Error).message}` }] };
  }
  if (link) return { errors: [{ pointer: "", message: `symlink is not allowed: ${link}` }] };
  const { value, errors } = loadJsonFile<VaultPolicy>(cwd, VAULT_POLICY_PATH, "vault");
  if (errors.length) return { errors };
  const extra = invariantErrors(value as VaultPolicy);
  if (extra.length) return { errors: extra };
  return { policy: value, errors: [] };
}

/** Formats a vault policy schema error using the same one-line convention as config/lock errors. */
export function formatVaultError(error: SchemaError): string {
  return error.pointer
    ? `${VAULT_POLICY_PATH}: ${error.pointer}: ${error.message}`
    : `${VAULT_POLICY_PATH}: ${error.message}`;
}

/** Whether a branch name identifies a wiki-maintenance chore PR (`chore/wiki-<name>`). */
export function isWikiChoreBranch(branch: string): boolean {
  return /^chore\/wiki-[a-z0-9-]+$/u.test(branch);
}

/** Whether a repo-relative path uses unsafe traversal, backslashes, empty segments, or NUL bytes. */
export function hasUnsafePathSyntax(path: string): boolean {
  if (path.includes("\\") || path.includes("\0")) return true;
  return path.split("/").some((segment) => segment === "" || segment === "." || segment === "..");
}

function foldSlashed(slashed: string): string {
  return slashed.replace(/^\/+/u, "").normalize("NFC").toLowerCase();
}

/** Slash-, leading-slash-, NFC-, and lowercase-normalized path for governed comparisons. */
export function normalizeGovernedPath(path: string): string {
  return foldSlashed(path.replaceAll("\\", "/"));
}

/** Canonical slash-, leading-slash-, NFC-, and lowercase-normalized identities (raw and posix-resolved). */
export function foldedGovernedIdentity(path: string): { raw: string; resolved: string } {
  const slashed = path.replaceAll("\\", "/");
  return {
    raw: foldSlashed(slashed),
    resolved: foldSlashed(posix.normalize(slashed)),
  };
}

function hasPathPrefix(path: string, prefix: string): boolean {
  return path === prefix || path.startsWith(`${prefix}/`);
}

/** Whether a folded lowercase identity targets the `.superman` root path itself. */
export function isSupermanRootIdentity(identity: string): boolean {
  return identity === SUPERMAN_DIR;
}

/** Whether a folded lowercase identity targets the governed `wiki` or `.superman/vault/candidates` roots. */
export function isKnowledgeIdentity(identity: string): boolean {
  return hasPathPrefix(identity, "wiki") || hasPathPrefix(identity, VAULT_CANDIDATES_DIR);
}

/** Whether a folded lowercase identity targets the governed `.superman/vault` root (policy, raw, or candidates). */
export function isVaultIdentity(identity: string): boolean {
  return hasPathPrefix(identity, VAULT_DIR);
}

/** Whether a governed vault/wiki path uses non-NFC Unicode or non-canonical root/reserved-file casing. */
export function isGovernedCaseOrUnicodeAlias(path: string, raw: string): boolean {
  if (path !== path.normalize("NFC")) return true;
  for (const prefix of GOVERNED_PREFIXES) {
    if (hasPathPrefix(raw, prefix)) return !hasPathPrefix(path, prefix);
  }
  return false;
}

/**
 * Whether `path` is a canonical, traversal-free, NFC-normalized Markdown file
 * inside the writable knowledge roots (`wiki/**.md` or `.superman/vault/candidates/**.md`).
 */
export function isWritableKnowledgePath(path: string): boolean {
  if (hasUnsafePathSyntax(path) || !path.endsWith(".md")) return false;
  if (isGovernedCaseOrUnicodeAlias(path, normalizeGovernedPath(path))) return false;
  return path.startsWith("wiki/") || path.startsWith(`${VAULT_CANDIDATES_DIR}/`);
}

/** Whether `path` targets or traverses into any governed vault, wiki, or `.superman` root. */
export function targetsGovernedRoot(path: string): boolean {
  const { raw, resolved } = foldedGovernedIdentity(path);
  return (
    isKnowledgeIdentity(raw) ||
    isVaultIdentity(raw) ||
    isKnowledgeIdentity(resolved) ||
    isVaultIdentity(resolved) ||
    isSupermanRootIdentity(resolved)
  );
}

/**
 * Whether `path` targets a governed vault/wiki/`.superman` root in a form forbidden to
 * ordinary ticket/maintenance writes (policy, raw, `.superman` root, non-Markdown
 * wiki/candidates, traversal escapes, or case/Unicode root/reserved-file aliases).
 */
export function isDisallowedGovernedWrite(path: string): boolean {
  return targetsGovernedRoot(path) && !isWritableKnowledgePath(path);
}
