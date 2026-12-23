import { createHash } from "node:crypto";
import { lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { expandChangedPaths } from "../affected/forceFull.ts";
import { collectBranchDiff, collectStagedDiff, type DiffCollection } from "../affected/gitDiff.ts";
import type { AffectedReceiptBlock } from "../affected/types.ts";
import type { SupermanConfig } from "../config.ts";
import { findSymlinkSegment } from "../core/fsSafe.ts";
import { type ExecHost, exec } from "../exec.ts";
import { wikiForceFullTrigger } from "../gates/gateScopes.ts";
import type { GitOptions } from "../git.ts";
import { line } from "../line.ts";
import type { ReceiptResultInput } from "../receipt.ts";
import {
  formatVaultError,
  GOVERNED_FILE_MODE,
  hasUnsafePathSyntax,
  isGovernedCaseOrUnicodeAlias,
  normalizeGovernedPath,
  targetsGovernedRoot,
  VAULT_CANDIDATES_DIR,
  VAULT_POLICY_PATH,
  VAULT_RAW_DIR,
  type VaultPolicy,
  validateVaultPolicy,
  WIKI_INDEX_PATH,
  WIKI_LOG_PATH,
} from "../vault.ts";
import { matchesHeadingFragment, resolveWikiLinkTarget } from "./links.ts";
import {
  type ArchiveBodyInput,
  extractArchivedPrEntries,
  isLogArchivePage,
  parseActiveLog,
  resolveWikiPrIdentity,
  validatePrLogTransition,
} from "./log.ts";
import { parseMarkdown } from "./markdown.ts";
import { classifyWikiMarkdown, validateOkfFrontmatter, type WikiPageKind } from "./okf.ts";
import type {
  MarkdownParseResult,
  WikiClosureDependent,
  WikiFailure,
  WikiPolicySummary,
  WikiPrIdentity,
  WikiReceiptData,
  WikiWarning,
  YamlValue,
} from "./types.ts";
import { extractFrontmatter, parseYaml } from "./yaml.ts";

const MAX_GIT_BYTES = 16_777_216;
const MAX_REPORTED_FAILURES = 50;

type GovernedEntry = {
  path: string;
  mode: string;
  oid: string;
  sizeBytes: number;
};

type ParsedPage =
  | {
      file: string;
      kind: WikiPageKind;
      yamlError: { line: number; column: number; message: string };
      markdown: MarkdownParseResult;
      body: string;
      bodyStartLine: number;
      rawText: string;
    }
  | {
      file: string;
      kind: WikiPageKind;
      yamlError?: undefined;
      hasFrontmatter: boolean;
      frontmatter?: YamlValue;
      markdown: MarkdownParseResult;
      body: string;
      bodyStartLine: number;
      rawText: string;
    };

export type WikiCheckEvaluation = {
  code: 0 | 1 | 2;
  result: ReceiptResultInput;
  wiki: WikiReceiptData;
  stdout: string;
  stderr: string;
  baseSha?: string;
  headSha?: string;
  testedMergeSha?: string;
  evaluatedSha?: string;
  branch?: string;
};

export type WikiStageOptions = {
  root: string;
  scanRoot?: string;
  config: SupermanConfig;
  stage: "pre-commit" | "pre-pr" | "ci" | "nightly" | "wiki-check";
  staged: boolean;
  full: boolean;
  baseRef?: string;
  baseSha?: string;
  headSha?: string;
  testedMergeSha?: string;
  evaluatedSha?: string;
  branch?: string;
  claimedPr?: number;
  affectedModel?: AffectedReceiptBlock;
  host?: ExecHost;
  env?: Record<string, string | undefined>;
  now?: () => Date;
};

function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function sha256Prefixed(raw: string | Uint8Array): string {
  return `sha256-${createHash("sha256").update(raw).digest("hex")}`;
}

type GitTextResult = { ok: true; stdout: string } | { ok: false; stderr: string };

async function gitText(cwd: string, args: readonly string[], target: GitOptions): Promise<GitTextResult> {
  const res = await exec(["git", ...args], { cwd, env: target.env, maxBytes: MAX_GIT_BYTES }, target.host);
  if (res.status !== 0) {
    return { ok: false, stderr: res.error?.message || res.stderr.trim() || `git exit ${String(res.status)}` };
  }
  return { ok: true, stdout: res.stdout };
}

function isRegularFileMode(mode: string): boolean {
  return mode === "100644" || mode === "100755";
}

function parseStrictByteSize(raw: string | undefined): number | undefined {
  const trimmed = raw?.trim() ?? "";
  if (!/^\d+$/u.test(trimmed)) return undefined;
  return Number.parseInt(trimmed, 10);
}

async function listCommitGovernedEntries(
  root: string,
  revision: string,
  target: GitOptions,
): Promise<{ ok: true; entries: GovernedEntry[] } | { ok: false; error: string }> {
  const longOut = await gitText(root, ["ls-tree", "-r", "-l", "-z", revision], target);
  if (!longOut.ok) {
    return { ok: false, error: `cannot list tree entries for ${revision}: ${longOut.stderr}` };
  }
  const entries: GovernedEntry[] = [];
  for (const record of longOut.stdout.split("\0")) {
    const [meta, path] = record.split("\t");
    if (!meta || !path || !targetsGovernedRoot(path)) continue;
    const [mode, , oid, sizeRaw] = meta.split(/ +/u);
    if (!mode || !oid) continue;
    let sizeBytes = 0;
    if (isRegularFileMode(mode)) {
      const parsed = parseStrictByteSize(sizeRaw);
      if (parsed === undefined) {
        return { ok: false, error: `cannot determine blob size for ${path} (${oid})` };
      }
      sizeBytes = parsed;
    }
    entries.push({ path, mode, oid, sizeBytes });
  }
  return { ok: true, entries: entries.sort((a, b) => compareText(a.path, b.path)) };
}

async function listStagedGovernedEntries(
  root: string,
  target: GitOptions,
): Promise<{ ok: true; entries: GovernedEntry[] } | { ok: false; error: string }> {
  const staged = await gitText(root, ["ls-files", "-s", "-z"], target);
  if (!staged.ok) return { ok: false, error: `cannot list staged index entries: ${staged.stderr}` };
  const rawEntries: Array<{ mode: string; oid: string; path: string }> = [];
  for (const record of staged.stdout.split("\0")) {
    const [meta, path] = record.split("\t");
    if (!meta || !path || !targetsGovernedRoot(path)) continue;
    const [mode, oid, stage] = meta.split(" ");
    if (!mode || !oid || !stage) continue;
    if (stage !== "0") {
      return { ok: false, error: `unmerged Git index entry (stage ${stage}) for ${path}; resolve conflicts first` };
    }
    rawEntries.push({ mode, oid, path });
  }
  const entries: GovernedEntry[] = [];
  for (const item of rawEntries) {
    let sizeBytes = 0;
    if (isRegularFileMode(item.mode)) {
      const sizeOut = await gitText(root, ["cat-file", "-s", item.oid], target);
      const parsed = sizeOut.ok ? parseStrictByteSize(sizeOut.stdout) : undefined;
      if (parsed === undefined) {
        return { ok: false, error: `cannot determine staged blob size for ${item.path} (${item.oid})` };
      }
      sizeBytes = parsed;
    }
    entries.push({ path: item.path, mode: item.mode, oid: item.oid, sizeBytes });
  }
  return { ok: true, entries: entries.sort((a, b) => compareText(a.path, b.path)) };
}

function matchesGitBlobOid(buf: Uint8Array, expectedOid: string): boolean {
  const hash = createHash(expectedOid.length === 64 ? "sha256" : "sha1");
  hash.update(`blob ${String(buf.byteLength)}\0`);
  hash.update(buf);
  return hash.digest("hex") === expectedOid;
}

function readVerifiedDiskBytes(scanRoot: string, relPath: string, expectedOid: string): Uint8Array | undefined {
  let buf: Buffer;
  try {
    const fullPath = join(scanRoot, relPath);
    if (!lstatSync(fullPath).isFile()) return undefined;
    buf = readFileSync(fullPath);
  } catch {
    return undefined;
  }
  return matchesGitBlobOid(buf, expectedOid) ? buf : undefined;
}

async function readStrictUtf8Blob(params: {
  scanRoot: string;
  entry: GovernedEntry;
  revision: string;
  readBlob: (revision: string, path: string) => Promise<string | undefined>;
}): Promise<{ ok: true; text: string } | { ok: false; reason: string }> {
  const disk = readVerifiedDiskBytes(params.scanRoot, params.entry.path, params.entry.oid);
  if (disk !== undefined) {
    try {
      const text = new TextDecoder("utf-8", { fatal: true }).decode(disk);
      return { ok: true, text };
    } catch {
      return { ok: false, reason: "file contains invalid UTF-8 byte sequence" };
    }
  }
  const text = await params.readBlob(params.revision, params.entry.path);
  if (text === undefined) return { ok: false, reason: "cannot read file content from Git snapshot" };
  if (text.includes("\uFFFD")) {
    return { ok: false, reason: "file contains invalid UTF-8 replacement character" };
  }
  return { ok: true, text };
}

function parsePageDocument(file: string, rawText: string): ParsedPage {
  const kind = classifyWikiMarkdown(file);
  if (kind === "active-log") {
    return {
      file,
      kind,
      hasFrontmatter: false,
      markdown: parseMarkdown(rawText, 1),
      body: rawText,
      bodyStartLine: 1,
      rawText,
    };
  }
  const fm = extractFrontmatter(rawText);
  if (!fm.ok) {
    return {
      file,
      kind,
      yamlError: { line: fm.line, column: 1, message: fm.message },
      markdown: parseMarkdown(rawText, 1),
      body: rawText,
      bodyStartLine: 1,
      rawText,
    };
  }
  if (!fm.hasFrontmatter) {
    return {
      file,
      kind,
      hasFrontmatter: false,
      markdown: parseMarkdown(fm.body, fm.bodyStartLine),
      body: fm.body,
      bodyStartLine: fm.bodyStartLine,
      rawText,
    };
  }
  const parsedYaml = parseYaml(fm.yaml, fm.yamlStartLine);
  if (!parsedYaml.ok) {
    return {
      file,
      kind,
      yamlError: { line: parsedYaml.line, column: parsedYaml.column, message: parsedYaml.message },
      markdown: parseMarkdown(fm.body, fm.bodyStartLine),
      body: fm.body,
      bodyStartLine: fm.bodyStartLine,
      rawText,
    };
  }
  return {
    file,
    kind,
    hasFrontmatter: true,
    frontmatter: parsedYaml.value,
    markdown: parseMarkdown(fm.body, fm.bodyStartLine),
    body: fm.body,
    bodyStartLine: fm.bodyStartLine,
    rawText,
  };
}

function checkInventoryPathsAndModes(params: {
  entries: readonly GovernedEntry[];
  scanRoot: string;
  staged: boolean;
  failures: WikiFailure[];
}): void {
  const byNormalized = new Map<string, string>();
  for (const entry of params.entries) {
    const file = entry.path;
    if (hasUnsafePathSyntax(file)) {
      params.failures.push({
        file,
        code: "path-escape",
        message: `governed path "${file}" uses unsafe traversal, backslash, empty segment, or NUL`,
        fix: "move or rename the file to a canonical POSIX path inside wiki/ or .superman/vault/",
      });
    }
    const folded = normalizeGovernedPath(file);
    if (isGovernedCaseOrUnicodeAlias(file, folded)) {
      params.failures.push({
        file,
        code: "path-collision",
        message: `governed path "${file}" uses non-NFC Unicode or non-canonical root/reserved casing`,
        fix: "use canonical NFC lowercase root names (wiki/, .superman/vault/) and reserved filenames",
      });
    }
    const existing = byNormalized.get(folded);
    if (existing !== undefined) {
      params.failures.push({
        file,
        code: "path-collision",
        message: `case or Unicode normalization collision between "${file}" and "${existing}"`,
        fix: "rename one of the colliding files so every governed path has a unique NFC lowercase identity",
      });
    } else {
      byNormalized.set(folded, file);
    }

    if (entry.mode === "120000") {
      params.failures.push({
        file,
        code: "symlink",
        message: `symlink "${file}" is forbidden inside governed wiki/vault roots`,
        fix: "replace the symlink with a regular file (mode 100644)",
      });
    } else if (entry.mode !== GOVERNED_FILE_MODE) {
      params.failures.push({
        file,
        code: "non-regular-file",
        message: `governed file "${file}" has mode ${entry.mode}; expected regular file ${GOVERNED_FILE_MODE}`,
        fix: "change the file to a regular non-executable file (chmod 644)",
      });
    }

    if (!params.staged) {
      try {
        const sym = findSymlinkSegment(params.scanRoot, file);
        if (sym) {
          params.failures.push({
            file,
            code: "symlink",
            message: `on-disk symlink segment "${sym}" detected along governed path "${file}"`,
            fix: "remove the symlink so governed roots contain only regular directories and files",
          });
        }
      } catch (error) {
        params.failures.push({
          file,
          code: "symlink",
          message: `cannot inspect path safety for "${file}": ${(error as Error).message}`,
          fix: "ensure governed directories and files are readable regular entries",
        });
      }
    }

    if (
      file.startsWith(`${VAULT_CANDIDATES_DIR}/`) &&
      file !== `${VAULT_CANDIDATES_DIR}/.gitkeep` &&
      !file.endsWith(".md")
    ) {
      params.failures.push({
        file,
        code: "malformed-reserved-file",
        message: `candidate file "${file}" must be a regular Markdown (.md) file`,
        fix: "store candidates as .md files under .superman/vault/candidates/",
      });
    }
  }
}

function checkBudgets(entries: readonly GovernedEntry[], policy: VaultPolicy, failures: WikiFailure[]): void {
  let rawTotal = 0;
  for (const entry of entries) {
    const file = entry.path;
    const size = entry.sizeBytes;
    if (file.startsWith(`${VAULT_RAW_DIR}/`)) {
      rawTotal += size;
      if (size > policy.budgets_bytes.raw_source) {
        failures.push({
          file,
          code: "budget-overflow",
          message: `raw source size ${size} bytes exceeds budget ${policy.budgets_bytes.raw_source} bytes`,
          fix: `reduce ${file} to <= ${policy.budgets_bytes.raw_source} bytes or update budgets_bytes.raw_source via Gate 1`,
        });
      }
      continue;
    }
    if (file === WIKI_LOG_PATH) {
      if (size > policy.budgets_bytes.active_log) {
        failures.push({
          file,
          code: "budget-overflow",
          message: `active log size ${size} bytes exceeds budget ${policy.budgets_bytes.active_log} bytes`,
          fix: `archive older entries from ${WIKI_LOG_PATH} into an indexed concept archive within ${policy.budgets_bytes.concept_or_candidate} bytes`,
        });
      }
      continue;
    }
    if (file.startsWith("wiki/") && file.endsWith("/index.md")) {
      if (size > policy.budgets_bytes.index) {
        failures.push({
          file,
          code: "budget-overflow",
          message: `index size ${size} bytes exceeds budget ${policy.budgets_bytes.index} bytes`,
          fix: `split or trim ${file} within the ${policy.budgets_bytes.index}-byte index budget`,
        });
      }
      continue;
    }
    if ((file.startsWith("wiki/") || file.startsWith(`${VAULT_CANDIDATES_DIR}/`)) && file.endsWith(".md")) {
      if (size > policy.budgets_bytes.concept_or_candidate) {
        failures.push({
          file,
          code: "budget-overflow",
          message: `page size ${size} bytes exceeds budget ${policy.budgets_bytes.concept_or_candidate} bytes`,
          fix: `split or condense ${file} to <= ${policy.budgets_bytes.concept_or_candidate} bytes without truncating content`,
        });
      }
    }
  }
  if (rawTotal > policy.budgets_bytes.raw_total) {
    failures.push({
      file: VAULT_RAW_DIR,
      code: "budget-overflow",
      message: `total raw source size ${rawTotal} bytes exceeds budget ${policy.budgets_bytes.raw_total} bytes`,
      fix: "remove unused raw sources or update budgets_bytes.raw_total via Gate 1",
    });
  }
}

function validatePageLinks(params: {
  page: ParsedPage;
  inventorySet: ReadonlySet<string>;
  pagesByPath: ReadonlyMap<string, ParsedPage>;
  failures: WikiFailure[];
}): void {
  for (const link of params.page.markdown.links) {
    const resolved = resolveWikiLinkTarget(params.page.file, link);
    if (resolved.kind === "external") continue;
    if (resolved.kind === "invalid") {
      params.failures.push({
        file: params.page.file,
        line: link.line,
        code: resolved.code,
        message: resolved.message,
        fix: resolved.fix,
      });
      continue;
    }
    if (!params.inventorySet.has(resolved.targetFile)) {
      params.failures.push({
        file: params.page.file,
        line: link.line,
        code: "broken-link",
        message: `broken internal link target "${link.rawTarget}" (resolved to "${resolved.targetFile}")`,
        fix:
          link.kind === "wikilink"
            ? "use an exact wiki-root-relative ID matching an existing file under wiki/ (no basename search)"
            : "update the link to point to an existing file inside wiki/ or .superman/vault/raw/",
      });
      continue;
    }
    if (resolved.fragment !== undefined) {
      const targetPage = params.pagesByPath.get(resolved.targetFile);
      if (!targetPage) {
        params.failures.push({
          file: params.page.file,
          line: link.line,
          code: "broken-fragment",
          message: `fragment "#${resolved.fragment}" targets non-Markdown file "${resolved.targetFile}"`,
          fix: "remove the fragment or link to a Markdown heading",
        });
        continue;
      }
      if (!matchesHeadingFragment(resolved.fragment, targetPage.markdown.headingSlugs)) {
        params.failures.push({
          file: params.page.file,
          line: link.line,
          code: "broken-fragment",
          message: `missing heading fragment "#${resolved.fragment}" in "${resolved.targetFile}"`,
          fix: `update the fragment to match an existing heading slug in ${resolved.targetFile}`,
        });
      }
    }
  }
}

function checkRootIndexCompleteness(params: {
  indexPage: ParsedPage;
  wikiMarkdownFiles: readonly string[];
  failures: WikiFailure[];
}): Set<string> {
  const indexed = new Set<string>();
  for (const link of params.indexPage.markdown.links) {
    const resolved = resolveWikiLinkTarget(WIKI_INDEX_PATH, link);
    switch (resolved.kind) {
      case "internal":
        indexed.add(resolved.targetFile);
        break;
    }
  }
  for (const file of params.wikiMarkdownFiles) {
    if (file === WIKI_INDEX_PATH) continue;
    if (!indexed.has(file)) {
      params.failures.push({
        file: WIKI_INDEX_PATH,
        code: "incomplete-index",
        message: `wiki page "${file}" is not explicitly indexed from ${WIKI_INDEX_PATH}`,
        fix: `add a resolvable link to "${file.slice("wiki/".length)}" in ${WIKI_INDEX_PATH}`,
      });
    }
  }
  return indexed;
}

function sortAndBoundFailures(failures: readonly WikiFailure[]): {
  bounded: WikiFailure[];
  total: number;
  truncated: boolean;
} {
  const sorted = [...failures].sort(
    (a, b) =>
      compareText(a.file, b.file) ||
      (a.line ?? 0) - (b.line ?? 0) ||
      compareText(a.code, b.code) ||
      compareText(a.message, b.message),
  );
  return {
    bounded: sorted.slice(0, MAX_REPORTED_FAILURES),
    total: sorted.length,
    truncated: sorted.length > MAX_REPORTED_FAILURES,
  };
}

function formatFailureLine(failure: WikiFailure): string {
  const loc = failure.line === undefined ? failure.file : `${failure.file}:${failure.line}`;
  return `G12: ${loc} [${failure.code}]: ${failure.message} (fix: ${failure.fix})`;
}

function buildDiffCollection(
  options: WikiStageOptions,
  target: GitOptions,
): Promise<{ ok: true; diff: DiffCollection } | { ok: false; error: string }> {
  if (options.staged) return collectStagedDiff(options.root, target);
  return collectBranchDiff({ ...options, baseBranch: options.config.forge.baseBranch, target });
}

async function loadVaultPolicyFromSnapshot(params: {
  entriesByPath: ReadonlyMap<string, GovernedEntry>;
  scanRoot: string;
  revision: string;
  readBlob: (revision: string, path: string) => Promise<string | undefined>;
  failures: WikiFailure[];
}): Promise<{ policy?: VaultPolicy; summary: WikiPolicySummary | null; fallback?: string }> {
  const entry = params.entriesByPath.get(VAULT_POLICY_PATH);
  if (!entry) {
    params.failures.push({
      file: VAULT_POLICY_PATH,
      code: "policy-invalid",
      message: `missing required vault policy ${VAULT_POLICY_PATH}`,
      fix: `initialize ${VAULT_POLICY_PATH} via Gate 1 using superman init`,
    });
    return { summary: null, fallback: "missing vault policy; full validation required" };
  }
  const read = await readStrictUtf8Blob({
    scanRoot: params.scanRoot,
    entry,
    revision: params.revision,
    readBlob: params.readBlob,
  });
  if (!read.ok) {
    params.failures.push({
      file: VAULT_POLICY_PATH,
      code: "policy-invalid",
      message: `unreadable vault policy: ${read.reason}`,
      fix: `repair ${VAULT_POLICY_PATH} as valid UTF-8 JSON via Gate 1`,
    });
    return { summary: null, fallback: "unreadable vault policy; full validation required" };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(read.text);
  } catch {
    params.failures.push({
      file: VAULT_POLICY_PATH,
      code: "policy-invalid",
      message: `${VAULT_POLICY_PATH}: invalid JSON`,
      fix: `repair ${VAULT_POLICY_PATH} JSON syntax via Gate 1`,
    });
    return { summary: null, fallback: "malformed vault policy JSON; full validation required" };
  }
  const errors = validateVaultPolicy(parsed);
  if (errors.length > 0) {
    for (const err of errors) {
      params.failures.push({
        file: VAULT_POLICY_PATH,
        code: "policy-invalid",
        message: formatVaultError(err),
        fix: `align ${VAULT_POLICY_PATH} with schema/vault.v1.json via Gate 1`,
      });
    }
    return { summary: null, fallback: "invalid vault policy schema; full validation required" };
  }
  const policy = parsed as VaultPolicy;
  return {
    policy,
    summary: {
      profile: policy.profile,
      okf: { ...policy.okf },
      policyHash: sha256Prefixed(read.text),
      budgets_bytes: { ...policy.budgets_bytes },
    },
  };
}

function buildClosureReason(params: {
  targetFile: string;
  fragment?: string;
  inventorySet: ReadonlySet<string>;
  renamedOldPaths: ReadonlySet<string>;
  baseHeadingSlugs: ReadonlyMap<string, ReadonlySet<string>>;
  headPages: ReadonlyMap<string, ParsedPage>;
}): string {
  if (!params.inventorySet.has(params.targetFile)) {
    return params.renamedOldPaths.has(params.targetFile)
      ? `inbound link to renamed target ${params.targetFile}`
      : `inbound link to deleted target ${params.targetFile}`;
  }
  if (params.fragment !== undefined) {
    const baseSlugs = params.baseHeadingSlugs.get(params.targetFile);
    const headSlugs = params.headPages.get(params.targetFile)?.markdown.headingSlugs;
    if (
      baseSlugs &&
      headSlugs &&
      matchesHeadingFragment(params.fragment, baseSlugs) &&
      !matchesHeadingFragment(params.fragment, headSlugs)
    ) {
      return `inbound fragment link to removed or renamed heading #${params.fragment} in ${params.targetFile}`;
    }
  }
  return `inbound link to changed target ${params.targetFile}`;
}

function sortWarnings(warnings: readonly WikiWarning[]): WikiWarning[] {
  return [...warnings].sort((a, b) => compareText(a.file, b.file) || compareText(a.field, b.field));
}

function diffIdentityFields(diff: DiffCollection): {
  baseSha?: string;
  headSha?: string;
  testedMergeSha?: string;
  evaluatedSha?: string;
  branch?: string;
} {
  return {
    baseSha: diff.base === "UNBORN" ? undefined : diff.base,
    headSha: diff.head === "STAGED" ? undefined : diff.head,
    testedMergeSha: diff.testedMergeSha,
    evaluatedSha: diff.evaluatedSha === "STAGED" ? undefined : diff.evaluatedSha,
    branch: diff.branch || undefined,
  };
}

function toolErrorEvaluation(options: WikiStageOptions, nowIso: string, errorMessage: string): WikiCheckEvaluation {
  const prIdentity: WikiPrIdentity = { required: false, source: "none", verified: false };
  const wiki: WikiReceiptData = {
    requestedMode: options.full || options.stage === "nightly" ? "full" : "affected",
    actualMode: "full",
    fallbackReason: errorMessage,
    cached: false,
    clock: nowIso,
    policy: null,
    prIdentity,
    scannedFiles: [],
    validatedPages: [],
    changedKnowledgeFiles: [],
    closureDependents: [],
    warnings: [],
    failures: [],
    totalFailures: 0,
    truncatedFailures: false,
  };
  return {
    code: 2,
    result: { gate: "G12", status: "fail", kind: "failed-command", reason: `G12: ${errorMessage}` },
    wiki,
    stdout: "",
    stderr: line("wiki check: ", errorMessage),
  };
}

export async function evaluateWikiCheck(options: WikiStageOptions): Promise<WikiCheckEvaluation> {
  const now = options.now ?? (() => new Date());
  const nowDate = now();
  const nowMs = nowDate.getTime();
  if (!Number.isFinite(nowMs)) {
    return toolErrorEvaluation(options, "invalid-clock", "invalid clock timestamp (expected finite Date)");
  }
  const nowIso = nowDate.toISOString();
  const env = options.env ?? process.env;
  const target: GitOptions = { host: options.host, env };
  const scanRoot = options.scanRoot ?? options.root;

  const diffRes = await buildDiffCollection(options, target);
  if (!diffRes.ok) {
    return toolErrorEvaluation(options, nowIso, diffRes.error);
  }

  const diff = diffRes.diff;
  const evaluatedRevision = diff.evaluatedSha as string;
  const entriesRes = options.staged
    ? await listStagedGovernedEntries(options.root, target)
    : await listCommitGovernedEntries(options.root, evaluatedRevision, target);
  if (!entriesRes.ok) {
    return toolErrorEvaluation(options, nowIso, entriesRes.error);
  }

  const entries = entriesRes.entries;
  const entriesByPath = new Map<string, GovernedEntry>(entries.map((entry) => [entry.path, entry]));
  const inventorySet = new Set<string>(entries.map((entry) => entry.path));
  const scannedFiles = entries.map((entry) => entry.path);

  const failures: WikiFailure[] = [];
  const warnings: WikiWarning[] = [];

  checkInventoryPathsAndModes({ entries, scanRoot, staged: options.staged, failures });

  const policyRes = await loadVaultPolicyFromSnapshot({
    entriesByPath,
    scanRoot,
    revision: evaluatedRevision,
    readBlob: diff.readBlob,
    failures,
  });

  if (policyRes.policy) {
    checkBudgets(entries, policyRes.policy, failures);
  }

  const wikiMarkdownFiles = scannedFiles.filter((file) => file.startsWith("wiki/") && file.endsWith(".md"));
  const candidateMarkdownFiles = scannedFiles.filter(
    (file) => file.startsWith(`${VAULT_CANDIDATES_DIR}/`) && file.endsWith(".md"),
  );
  const allMarkdownFiles = [...candidateMarkdownFiles, ...wikiMarkdownFiles];

  if (!inventorySet.has(WIKI_INDEX_PATH)) {
    failures.push({
      file: WIKI_INDEX_PATH,
      code: "missing-reserved-file",
      message: `missing mandatory reserved root index ${WIKI_INDEX_PATH}`,
      fix: `create ${WIKI_INDEX_PATH} with okf_version: "0.2" linking every wiki page`,
    });
  }
  if (!inventorySet.has(WIKI_LOG_PATH)) {
    failures.push({
      file: WIKI_LOG_PATH,
      code: "missing-reserved-file",
      message: `missing mandatory reserved active log ${WIKI_LOG_PATH}`,
      fix: `create frontmatter-free ${WIKI_LOG_PATH} with newest-first YYYY-MM-DD headings`,
    });
  }

  const headPages = new Map<string, ParsedPage>();
  let parseUncertaintyReason: string | undefined;
  for (const file of allMarkdownFiles) {
    const entry = entriesByPath.get(file) as GovernedEntry;
    const read = await readStrictUtf8Blob({
      scanRoot,
      entry,
      revision: evaluatedRevision,
      readBlob: diff.readBlob,
    });
    if (!read.ok) {
      failures.push({
        file,
        code: "invalid-utf8",
        message: read.reason,
        fix: `save ${file} as valid UTF-8 text`,
      });
      parseUncertaintyReason ??= `unreadable or non-UTF-8 Markdown file ${file}; full validation required`;
      continue;
    }
    const page = parsePageDocument(file, read.text);
    headPages.set(file, page);
    if (page.yamlError && file === WIKI_INDEX_PATH) {
      parseUncertaintyReason ??= `malformed ${WIKI_INDEX_PATH}; full validation required`;
    } else if (page.yamlError) {
      parseUncertaintyReason ??= `malformed YAML frontmatter in ${file}; full validation required`;
    }
  }

  const changedTouches = expandChangedPaths(diff.changedFiles);
  const changedAllPaths = new Set<string>();
  const changedKnowledgeSet = new Set<string>();
  const renamedOldPaths = new Set<string>();
  for (const touch of changedTouches) {
    changedAllPaths.add(touch.path);
    if (targetsGovernedRoot(touch.path)) {
      changedKnowledgeSet.add(touch.path);
      if (touch.tag === "renamed-from") renamedOldPaths.add(touch.path);
    }
  }
  const changedKnowledgeFiles = [...changedKnowledgeSet].sort(compareText);
  const validatorOrConfigPath = [...changedAllPaths]
    .sort(compareText)
    .find((p) => p === "superman.config.json" || p === "schema/vault.v1.json" || p.startsWith("src/wiki/"));

  const requestedMode: "affected" | "full" = options.full || options.stage === "nightly" ? "full" : "affected";
  let actualMode: "affected" | "full" = requestedMode;
  let fallbackReason: string | null =
    options.stage === "nightly" ? "nightly stage always executes uncached full validation" : null;

  const forceFull = (reason: string): void => {
    actualMode = "full";
    fallbackReason = reason;
  };

  if (actualMode === "affected") {
    const modelTrigger = wikiForceFullTrigger(options.affectedModel);
    if (diff.baseBranchPush) {
      forceFull(`push event on base branch ${options.config.forge.baseBranch} always runs full validation`);
    } else if (diff.shallowReason) forceFull(diff.shallowReason);
    else if (diff.base === "UNBORN") forceFull("unborn HEAD has no base commit; full validation required");
    else if (policyRes.fallback) forceFull(policyRes.fallback);
    else if (changedKnowledgeSet.has(VAULT_POLICY_PATH)) forceFull("vault policy changed; full validation required");
    else if (validatorOrConfigPath) {
      forceFull(`wiki validator or config changed (${validatorOrConfigPath}); full validation required`);
    } else if (!headPages.has(WIKI_INDEX_PATH)) forceFull("wiki/index.md is missing; full validation required");
    else if (parseUncertaintyReason) forceFull(parseUncertaintyReason);
    else if (modelTrigger) forceFull(modelTrigger.reason);
  }

  const closureDependents: WikiClosureDependent[] = [];
  const validatedSet = new Set<string>();
  if (actualMode === "full") {
    for (const file of allMarkdownFiles) validatedSet.add(file);
  } else {
    const baseHeadingSlugs = new Map<string, ReadonlySet<string>>();
    for (const file of changedKnowledgeFiles) {
      if (!file.endsWith(".md") || !diff.baseFiles.includes(file)) continue;
      const baseRaw = await diff.readBlob(diff.base, file);
      if (baseRaw !== undefined) {
        const basePage = parsePageDocument(file, baseRaw);
        baseHeadingSlugs.set(file, basePage.markdown.headingSlugs);
      }
    }
    validatedSet.add(WIKI_INDEX_PATH);
    if (headPages.has(WIKI_LOG_PATH)) validatedSet.add(WIKI_LOG_PATH);
    for (const file of changedKnowledgeFiles) {
      if (headPages.has(file)) validatedSet.add(file);
    }
    for (const file of allMarkdownFiles) {
      if (validatedSet.has(file)) continue;
      const page = headPages.get(file) as ParsedPage;
      for (const link of page.markdown.links) {
        const resolved = resolveWikiLinkTarget(file, link);
        switch (resolved.kind) {
          case "internal":
            if (!changedKnowledgeSet.has(resolved.targetFile)) continue;
            validatedSet.add(file);
            closureDependents.push({
              file,
              target: resolved.fragment ? `${resolved.targetFile}#${resolved.fragment}` : resolved.targetFile,
              reason: buildClosureReason({
                targetFile: resolved.targetFile,
                fragment: resolved.fragment,
                inventorySet,
                renamedOldPaths,
                baseHeadingSlugs,
                headPages,
              }),
            });
            break;
        }
      }
    }
  }

  closureDependents.sort((a, b) => compareText(a.file, b.file) || compareText(a.target, b.target));

  for (const file of allMarkdownFiles) {
    const page = headPages.get(file);
    if (!page) continue;
    if (page.yamlError) {
      failures.push({
        file,
        line: page.yamlError.line,
        column: page.yamlError.column,
        code: "yaml-parse-error",
        message: page.yamlError.message,
        fix: `fix YAML frontmatter syntax at ${file}:${page.yamlError.line}`,
      });
      continue;
    }
    const okf = validateOkfFrontmatter({
      file,
      kind: page.kind,
      hasFrontmatter: page.hasFrontmatter,
      value: page.frontmatter,
      nowMs,
      nowIso,
    });
    warnings.push(...okf.warnings);
    if (validatedSet.has(file)) {
      failures.push(...okf.failures);
      validatePageLinks({ page, inventorySet, pagesByPath: headPages, failures });
    }
  }

  const indexPage = headPages.get(WIKI_INDEX_PATH);
  const indexedPages = indexPage
    ? checkRootIndexCompleteness({ indexPage, wikiMarkdownFiles, failures })
    : new Set<string>();

  const prRes = await resolveWikiPrIdentity({
    cwd: options.root,
    repo: options.config.forge.repo,
    branch: diff.branch,
    baseBranch: options.config.forge.baseBranch,
    stage: options.stage,
    staged: options.staged,
    claimedPr: options.claimedPr,
    host: options.host,
    env,
  });

  if (!prRes.ok) {
    const sortedWarnings = sortWarnings(warnings);
    const { bounded, total, truncated } = sortAndBoundFailures(failures);
    const prIdentity: WikiPrIdentity = {
      required: true,
      source: "forge-api",
      verified: false,
      reason: prRes.message,
    };
    const wiki: WikiReceiptData = {
      requestedMode,
      actualMode,
      fallbackReason,
      cached: false,
      clock: nowIso,
      policy: policyRes.summary,
      prIdentity,
      scannedFiles,
      validatedPages: [...validatedSet].sort(compareText),
      changedKnowledgeFiles,
      closureDependents,
      warnings: sortedWarnings,
      failures: bounded,
      totalFailures: total,
      truncatedFailures: truncated,
    };
    return {
      code: 2,
      result: {
        gate: "G12",
        status: "fail",
        kind: prRes.kind,
        reason: `G12: ${prRes.message}`,
        evidence: { wiki },
      },
      wiki,
      stdout: "",
      stderr: line("wiki check: ", prRes.message),
      ...diffIdentityFields(diff),
    };
  }

  const headLogPage = headPages.get(WIKI_LOG_PATH);
  if (headLogPage) {
    const headLog = parseActiveLog(headLogPage.rawText, WIKI_LOG_PATH);
    let baseLog: ReturnType<typeof parseActiveLog> | undefined;
    const baseArchiveBodies = new Map<string, ArchiveBodyInput>();
    const headArchiveBodies = new Map<string, ArchiveBodyInput>();

    for (const file of indexedPages) {
      const page = headPages.get(file);
      const fm = page && !page.yamlError ? page.frontmatter : undefined;
      if (page?.kind === "concept" && isLogArchivePage(file, fm)) {
        headArchiveBodies.set(file, { body: page.body, bodyStartLine: page.bodyStartLine });
      }
    }

    if (diff.baseFiles.includes(WIKI_LOG_PATH)) {
      const baseLogRaw = await diff.readBlob(diff.base, WIKI_LOG_PATH);
      if (baseLogRaw !== undefined) {
        baseLog = parseActiveLog(baseLogRaw, WIKI_LOG_PATH);
      } else if (prRes.identity.required) {
        failures.push({
          file: WIKI_LOG_PATH,
          line: 1,
          code: "unreadable-base-history",
          message: `cannot read base ${WIKI_LOG_PATH} from ${diff.base} to verify PR log transition`,
          fix: "fetch base commit history so G12 can verify base log entries",
        });
      }
    }
    for (const baseFile of diff.baseFiles) {
      if (!baseFile.startsWith("wiki/") || !baseFile.endsWith(".md")) continue;
      if (classifyWikiMarkdown(baseFile) !== "concept") continue;
      const raw = await diff.readBlob(diff.base, baseFile);
      if (raw === undefined) {
        if (prRes.identity.required) {
          failures.push({
            file: baseFile,
            line: 1,
            code: "unreadable-base-history",
            message: `cannot read base wiki page ${baseFile} from ${diff.base} to verify PR log archive history`,
            fix: "fetch base commit history so G12 can verify base log archives",
          });
        }
        continue;
      }
      const parsedBase = parsePageDocument(baseFile, raw);
      const baseFm = parsedBase.yamlError ? undefined : parsedBase.frontmatter;
      if (isLogArchivePage(baseFile, baseFm)) {
        baseArchiveBodies.set(baseFile, { body: parsedBase.body, bodyStartLine: parsedBase.bodyStartLine });
      }
    }

    const headArchives = extractArchivedPrEntries(headArchiveBodies);
    const baseArchives = extractArchivedPrEntries(baseArchiveBodies);

    failures.push(
      ...validatePrLogTransition({
        prIdentity: prRes.identity,
        headLog,
        baseLog,
        baseArchivedPrs: baseArchives.entries,
        headArchivedPrs: headArchives.entries,
        headArchiveFailures: headArchives.failures,
      }),
    );
  }

  const sortedWarnings = sortWarnings(warnings);
  const { bounded, total, truncated } = sortAndBoundFailures(failures);
  const validatedPages = [...validatedSet].sort(compareText);

  const wiki: WikiReceiptData = {
    requestedMode,
    actualMode,
    fallbackReason,
    cached: false,
    clock: nowIso,
    policy: policyRes.summary,
    prIdentity: prRes.identity,
    scannedFiles,
    validatedPages,
    changedKnowledgeFiles,
    closureDependents,
    warnings: sortedWarnings,
    failures: bounded,
    totalFailures: total,
    truncatedFailures: truncated,
  };

  if (total > 0) {
    const failureLines = bounded.map(formatFailureLine);
    if (truncated) {
      failureLines.push(`G12: ... and ${total - bounded.length} additional failure(s) truncated`);
    }
    const reasonText = failureLines.join("\n");
    return {
      code: 1,
      result: {
        gate: "G12",
        status: "fail",
        kind: "policy-refusal",
        reason: reasonText,
        metrics: {
          scannedFiles: scannedFiles.length,
          validatedPages: validatedPages.length,
          closureDependents: closureDependents.length,
          warnings: sortedWarnings.length,
          failures: total,
        },
        evidence: { wiki },
      },
      wiki,
      stdout: "",
      stderr: `${reasonText}\n`,
      ...diffIdentityFields(diff),
    };
  }

  const stdoutLines = [
    `wiki check: ok (${actualMode}, scanned=${scannedFiles.length}, validated=${validatedPages.length}, warnings=${sortedWarnings.length})`,
    ...sortedWarnings.map((warning) => `warning: ${warning.message}`),
  ];

  return {
    code: 0,
    result: {
      gate: "G12",
      status: "pass",
      metrics: {
        scannedFiles: scannedFiles.length,
        validatedPages: validatedPages.length,
        closureDependents: closureDependents.length,
        warnings: sortedWarnings.length,
        failures: 0,
      },
      evidence: { wiki },
    },
    wiki,
    stdout: `${stdoutLines.join("\n")}\n`,
    stderr: "",
    ...diffIdentityFields(diff),
  };
}
