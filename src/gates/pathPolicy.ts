import { parseNameStatusZ } from "../affected/gitDiff.ts";
import type { ProtectedField, SupermanConfig } from "../config.ts";
import { asObject } from "../core/json.ts";
import { exec } from "../exec.ts";
import { type GitTarget, showBlob } from "../git.ts";
import { compileTicketBranch } from "../glob.ts";
import { normalizeAdrsDir } from "../policy/defaults.ts";
import { escapeRegex } from "../remote.ts";
import {
  foldedGovernedIdentity,
  GOVERNED_FILE_MODE,
  hasUnsafePathSyntax,
  isDisallowedGovernedWrite,
  isGovernedCaseOrUnicodeAlias,
  isKnowledgeIdentity,
  isSupermanRootIdentity,
  isVaultIdentity,
  isWikiChoreBranch,
  isWritableKnowledgePath,
  WIKI_LOG_PATH,
} from "../vault.ts";
import { createRevisionTreeView, evaluateAtomicVersionFieldAllowance, type RevisionTreeView } from "../versionBump.ts";
import { validateCommentBaselineChange } from "./commentBaselines.ts";
import { resolveCommentBaselinePath } from "./commentGate.ts";
import {
  collectProtectedRevisions,
  isRegularFileMode,
  KNOWLEDGE_PATTERNS,
  lsTreeEntries,
  matchesAnchored,
  parseStrictJsonObject,
  type TreeObjectEntry,
  unpackTarget,
} from "./effectiveConfig.ts";
import { type FieldChange, protectedFieldChangesForRevisions } from "./protectedFields.ts";
import { validateRatchetChange } from "./ratchetPolicy.ts";
import { onlyStatusLineChanged } from "./traceability.ts";

export type ClassifyBranchOptions = {
  baseSpecSlugs: readonly string[];
  baseBranch?: string;
  specTemplate?: string;
  ticketTemplate?: string;
};

export type BranchClassification =
  | { kind: "main" }
  | { kind: "spec"; slug: string; rawName: string }
  | { kind: "ticket"; slug: string; number: number; rawNumber: string }
  | { kind: "chore"; subtype: "skills" | "wiki" }
  | { kind: "unknown"; error: string };

export type TicketKind = "behavior" | "refactor" | "knowledge" | "regression-test";

export type PathPolicyFinding = {
  file?: string;
  message: string;
};

export type PathPolicyOptions = {
  cwd: string;
  baseSha: string;
  candidateSha: string;
  branch: string;
  config?: SupermanConfig;
  ticketKind?: TicketKind;
  ticketPath?: string;
  broughtTicket?: boolean;
  onlyStatusChanged?: boolean;
  target?: GitTarget;
};

export type PathPolicyResult = {
  status: "pass" | "fail" | "n/a";
  classification: BranchClassification;
  changedFiles: string[];
  findings: PathPolicyFinding[];
  notes: string[];
};

const MAX_GIT_BYTES = 16 * 1024 * 1024;
const DEFAULT_SPEC_TEMPLATE = "spec/{slug}";
const DEFAULT_TICKET_TEMPLATE = "ticket/{slug}-{nn}";
const DEFAULT_TEST_GLOBS = ["test/**/*.test.ts", "src/**/*.test.ts"] as const;
const DEFAULT_TEST_SUPPORT_GLOBS = ["test/**"] as const;
const RATCHET_FILE = "superman.ratchet.json";

const SPEC_EXTRA = [
  "GLOSSARY.md",
  "CONTEXT.md",
  "README.md",
  "WORKFLOW.md",
  "AGENTS.md",
  "docs/agents/**",
  "package.json",
  "pnpm-lock.yaml",
  ".gitignore",
] as const;

const CHORE_SKILLS_PATHS = [
  "superman.lock.json",
  "skills/**",
  ".claude-plugin/plugin.json",
  ".claude-plugin/marketplace.json",
  ".codex-plugin/plugin.json",
  ".agents/plugins/marketplace.json",
  ".github/plugin/marketplace.json",
  "wiki/log.md",
] as const;

async function gitText(cwd: string, args: readonly string[], target?: GitTarget): Promise<string | undefined> {
  const { host, env } = unpackTarget(target);
  const result = await exec(["git", ...args], { cwd, env: { ...(env ?? process.env) }, maxBytes: MAX_GIT_BYTES }, host);
  return !result.error && result.status === 0 ? result.stdout : undefined;
}

function matchSpecName(branch: string, template: string): string | undefined {
  const parts = template.split("{slug}");
  if (parts.length !== 2) return undefined;
  const pattern = new RegExp(`^${escapeRegex(parts[0])}([a-z0-9][a-z0-9-]*)${escapeRegex(parts[1])}$`, "u");
  return pattern.exec(branch)?.[1];
}

function resolveSpecSlug(rawName: string, baseSpecSlugs: readonly string[]): string {
  if (rawName.includes("--")) return rawName.split("--")[0];
  const baseSet = new Set(baseSpecSlugs);
  let prefix = "";
  let best = rawName;
  for (const part of rawName.split("-")) {
    prefix = prefix ? `${prefix}-${part}` : part;
    if (baseSet.has(prefix)) best = prefix;
  }
  return best;
}

function matchTicketBranch(
  branch: string,
  template: string,
): { slug: string; number: number; rawNumber: string } | undefined {
  if (template === DEFAULT_TICKET_TEMPLATE) {
    const match = /^ticket\/([a-z0-9][a-z0-9-]*)-(\d{2,})$/u.exec(branch);
    if (!match) return undefined;
    const rawNumber = match[2];
    const number = Number(rawNumber);
    return Number.isSafeInteger(number) && number >= 1 ? { slug: match[1], number, rawNumber } : undefined;
  }
  const compiled = compileTicketBranch(template);
  if (!compiled) return undefined;
  const match = compiled.pattern.exec(branch);
  if (!match) return undefined;
  const rawNumber = match[compiled.nnGroup];
  const number = Number(rawNumber);
  if (rawNumber.length < 2 || !Number.isSafeInteger(number) || number < 1) return undefined;
  return { slug: match[compiled.slugGroup], number, rawNumber };
}

export function classifyBranch(branch: string, options: ClassifyBranchOptions): BranchClassification {
  const baseBranch = options.baseBranch ?? "main";
  if (branch === baseBranch) return { kind: "main" };

  const specName = matchSpecName(branch, options.specTemplate ?? DEFAULT_SPEC_TEMPLATE);
  if (specName !== undefined) {
    return { kind: "spec", slug: resolveSpecSlug(specName, options.baseSpecSlugs), rawName: specName };
  }

  const ticket = matchTicketBranch(branch, options.ticketTemplate ?? DEFAULT_TICKET_TEMPLATE);
  if (ticket) return { kind: "ticket", ...ticket };

  if (/^chore\/skills-[a-z0-9-]+$/u.test(branch)) return { kind: "chore", subtype: "skills" };
  if (isWikiChoreBranch(branch)) return { kind: "chore", subtype: "wiki" };

  return {
    kind: "unknown",
    error: `Unknown PR kind for branch "${branch}"; use spec/<slug>, ticket/<slug>-<nn>, chore/skills-<name> or chore/wiki-<name>`,
  };
}

function pushGovernedFindings(
  entry: TreeObjectEntry,
  raw: string,
  kind: "knowledge" | "vault",
  findings: PathPolicyFinding[],
): void {
  const isKnowledge = kind === "knowledge";
  if (entry.mode !== GOVERNED_FILE_MODE) {
    findings.push({
      file: entry.path,
      message: isKnowledge
        ? "G4: Knowledge paths must be regular files (mode 100644), never executables, symlinks or submodules"
        : "G4: Protected paths must be regular files (mode 100644), never executables, symlinks or submodules",
    });
  }
  if (hasUnsafePathSyntax(entry.path)) {
    findings.push({
      file: entry.path,
      message: isKnowledge
        ? "G4: Governed knowledge path must not contain traversal or backslash escapes"
        : "G4: Protected vault path must not contain traversal or backslash escapes",
    });
  } else if (isGovernedCaseOrUnicodeAlias(entry.path, raw)) {
    findings.push({
      file: entry.path,
      message: isKnowledge
        ? "G4: Case/Unicode alias of a governed knowledge path"
        : "G4: Case/Unicode alias of a protected policy path",
    });
  }
}

function inspectGovernedEntry(entry: TreeObjectEntry, findings: PathPolicyFinding[]): void {
  const { raw, resolved } = foldedGovernedIdentity(entry.path);
  if (isSupermanRootIdentity(resolved)) {
    findings.push({
      file: entry.path,
      message: "G4: Protected root .superman must be a directory, never a file, symlink, or alias",
    });
    return;
  }
  if (isKnowledgeIdentity(raw)) {
    pushGovernedFindings(entry, raw, "knowledge", findings);
    return;
  }
  if (isVaultIdentity(raw) || isVaultIdentity(resolved)) {
    pushGovernedFindings(entry, raw, "vault", findings);
    return;
  }
  if (hasUnsafePathSyntax(entry.path) && isKnowledgeIdentity(resolved)) {
    findings.push({
      file: entry.path,
      message: "G4: Governed knowledge path must not contain traversal or backslash escapes",
    });
  }
}

function inspectCandidateTree(
  candidateEntries: readonly TreeObjectEntry[],
  changedFiles: readonly string[],
  protectedGlobs: readonly string[],
  policyPaths: ReadonlySet<string>,
  findings: PathPolicyFinding[],
): void {
  const identities = new Map<string, string>();
  const byPath = new Map<string, TreeObjectEntry>();
  for (const entry of candidateEntries) {
    byPath.set(entry.path, entry);
    const identity = entry.path.normalize("NFC").toLowerCase();
    const existing = identities.get(identity);
    if (existing !== undefined) {
      findings.push({ file: entry.path, message: `G4: Case/Unicode path collision with ${existing}` });
    }
    identities.set(identity, entry.path);

    if (
      matchesAnchored(protectedGlobs, entry.path, { caseInsensitive: true }) &&
      (entry.path !== entry.path.normalize("NFC") || !matchesAnchored(protectedGlobs, entry.path))
    ) {
      findings.push({ file: entry.path, message: "G4: Case/Unicode alias of a protected policy path" });
    }

    inspectGovernedEntry(entry, findings);
  }

  for (const file of changedFiles) {
    const entry = byPath.get(file);
    if (!entry || isRegularFileMode(entry.mode)) continue;
    const identity = file.normalize("NFC").toLowerCase();
    if (isKnowledgeIdentity(identity)) continue;
    const isProtected =
      policyPaths.has(file) ||
      matchesAnchored(protectedGlobs, file, { caseInsensitive: true }) ||
      file === "package.json";
    if (isProtected) {
      findings.push({
        file,
        message: "G4: Protected paths must be regular files, never symlinks or submodules",
      });
    }
  }
}

function isProtectedFieldEntry(entry: unknown): entry is ProtectedField {
  const obj = asObject(entry);
  return (
    obj !== undefined &&
    typeof obj.file === "string" &&
    Array.isArray(obj.pointers) &&
    obj.pointers.every((p): p is string => typeof p === "string")
  );
}

async function readRevisionProtectedFields(
  cwd: string,
  revisions: readonly string[],
  config: SupermanConfig | undefined,
  target: GitTarget | undefined,
  findings: PathPolicyFinding[],
): Promise<ProtectedField[]> {
  const collected: ProtectedField[] = [...(config?.paths.protectedFields ?? [])];
  for (const revision of revisions) {
    const raw = await showBlob(cwd, revision, "superman.config.json", target);
    if (raw === undefined) continue;
    const parsed = parseStrictJsonObject(raw);
    if (parsed === null) {
      findings.push({
        file: "superman.config.json",
        message: "G4: Cannot verify protected fields; invalid declaration or referenced JSON",
      });
      continue;
    }
    const entries = asObject(parsed.paths)?.protectedFields;
    if (entries === undefined) continue;
    if (!Array.isArray(entries) || !entries.every(isProtectedFieldEntry)) {
      findings.push({
        file: "superman.config.json",
        message: "G4: Cannot verify protected fields; invalid declaration or referenced JSON",
      });
      continue;
    }
    for (const entry of entries) collected.push({ file: entry.file, pointers: entry.pointers });
  }
  return collected;
}

function formatFieldChange(change: FieldChange): PathPolicyFinding {
  if (change.reason) {
    return { file: change.file, message: `G4: Protected field ${change.pointer} invalid (${change.reason})` };
  }
  return {
    file: change.file,
    message: `G4: Protected field ${change.pointer} added, removed or changed; needs a spec-kind PR`,
  };
}

async function isOnlyStatusLineChanged(
  cwd: string,
  baseSha: string,
  candidateSha: string,
  file: string,
  target?: GitTarget,
): Promise<boolean> {
  const diff = await gitText(cwd, ["diff", "-U0", "--no-renames", `${baseSha}...${candidateSha}`, "--", file], target);
  return diff !== undefined && onlyStatusLineChanged(diff);
}

function statusOnlyChecker(options: PathPolicyOptions): (file: string) => Promise<boolean> {
  return (file) =>
    options.onlyStatusChanged !== undefined
      ? Promise.resolve(options.onlyStatusChanged)
      : isOnlyStatusLineChanged(options.cwd, options.baseSha, options.candidateSha, file, options.target);
}

function buildSpecAllowedGlobs(slug: string, protectedGlobs: readonly string[], config?: SupermanConfig): string[] {
  const allowed: string[] = [`.scratch/${slug}/**`, ...protectedGlobs, ...SPEC_EXTRA, ...KNOWLEDGE_PATTERNS];
  if (config?.paths.glossary) allowed.push(config.paths.glossary);
  if (config?.paths.whyAdrs) allowed.push(`${normalizeAdrsDir(config.paths.whyAdrs)}/**`);
  if (config?.paths.rules) allowed.push(`${config.paths.rules.replace(/\/+$/u, "")}/**`);
  return allowed;
}

async function checkRatchetFile(
  options: PathPolicyOptions,
  prKind: "spec" | "ticket",
  findings: PathPolicyFinding[],
): Promise<void> {
  const [beforeText, afterText] = await Promise.all([
    showBlob(options.cwd, options.baseSha, RATCHET_FILE, options.target),
    showBlob(options.cwd, options.candidateSha, RATCHET_FILE, options.target),
  ]);
  const ratchet = validateRatchetChange({ beforeText, afterText, prKind });
  for (const error of ratchet.errors) findings.push({ file: RATCHET_FILE, message: `G4: ${error}` });
}

async function readRenamedPathsAtGitDefaultSimilarity(
  options: PathPolicyOptions,
): Promise<Map<string, string> | undefined> {
  const diff = await gitText(
    options.cwd,
    ["diff", "--name-status", "-z", "-M", `${options.baseSha}...${options.candidateSha}`],
    options.target,
  );
  if (diff === undefined) return undefined;
  const pairs = parseNameStatusZ(diff).flatMap((entry) =>
    entry.status === "R" ? [[entry.oldPath as string, entry.path] as const] : [],
  );
  return new Map(pairs);
}

async function checkCommentBaselineFile(
  options: PathPolicyOptions,
  prKind: "spec" | "ticket",
  findings: PathPolicyFinding[],
): Promise<void> {
  const baselinePath = resolveCommentBaselinePath(options.config?.gates.comments);
  const [beforeText, afterText, renamedPaths] = await Promise.all([
    showBlob(options.cwd, options.baseSha, baselinePath, options.target),
    showBlob(options.cwd, options.candidateSha, baselinePath, options.target),
    readRenamedPathsAtGitDefaultSimilarity(options),
  ]);
  if (renamedPaths === undefined) {
    findings.push({ file: baselinePath, message: "G4: Cannot read Git rename detection for the comment baseline" });
    return;
  }
  const change = validateCommentBaselineChange({ beforeText, afterText, prKind, renamedPaths });
  for (const error of change.errors) findings.push({ file: baselinePath, message: `G4: ${error}` });
}

async function evaluateSpecFiles(
  options: PathPolicyOptions,
  slug: string,
  changedFiles: readonly string[],
  protectedGlobs: readonly string[],
  policyPaths: ReadonlySet<string>,
  findings: PathPolicyFinding[],
): Promise<void> {
  const allowed = buildSpecAllowedGlobs(slug, protectedGlobs, options.config);
  const baselinePath = resolveCommentBaselinePath(options.config?.gates.comments);
  for (const file of changedFiles) {
    const isCodeOrTest = file === "src" || file.startsWith("src/") || file === "test" || file.startsWith("test/");
    if (isCodeOrTest || (!policyPaths.has(file) && !matchesAnchored(allowed, file))) {
      findings.push({
        file,
        message: "G4: spec-kind PRs may not change this path (no source code or tests at Gate 1)",
      });
    } else if (file === RATCHET_FILE) {
      await checkRatchetFile(options, "spec", findings);
    } else if (file === baselinePath) {
      await checkCommentBaselineFile(options, "spec", findings);
    }
  }
}

async function evaluateRegressionTestFiles(params: {
  options: PathPolicyOptions;
  candidateView: RevisionTreeView;
  changedFiles: readonly string[];
  protectedGlobs: readonly string[];
  policyPaths: ReadonlySet<string>;
  findings: PathPolicyFinding[];
  baselinePath: string;
  checkOnlyStatus: (file: string) => Promise<boolean>;
}): Promise<void> {
  const { options, candidateView, changedFiles, protectedGlobs, policyPaths, findings, baselinePath, checkOnlyStatus } =
    params;
  const testGlobs = options.config?.paths.tests ?? DEFAULT_TEST_GLOBS;
  const supportGlobs = options.config?.paths.testSupport ?? DEFAULT_TEST_SUPPORT_GLOBS;
  const isTestPath = (file: string): boolean => matchesAnchored(testGlobs, file);
  const isSupportPath = (file: string): boolean => matchesAnchored(supportGlobs, file);
  let hasChangedTest = false;
  for (const file of changedFiles) {
    const isOwnTicket = file === options.ticketPath;
    const isWikiLog = file === WIKI_LOG_PATH;
    const isTest = isTestPath(file);
    const isSupport = isSupportPath(file);
    const isRatchetOrBaseline = file === RATCHET_FILE || file === baselinePath;
    const allowedPath = isOwnTicket || isWikiLog || isTest || isSupport;
    const protectedHit =
      policyPaths.has(file) ||
      isDisallowedGovernedWrite(file) ||
      (!isWikiLog && matchesAnchored(protectedGlobs, file, { caseInsensitive: true }));
    if (!allowedPath || isRatchetOrBaseline) {
      findings.push({
        file,
        message:
          protectedHit && !isRatchetOrBaseline
            ? "G4: ticket PRs may not touch protected paths (use a spec-kind follow-up PR)"
            : "G4: regression-test tickets may only change regular test or test-support files, their own Status line, and wiki/log.md",
      });
      continue;
    }
    if (protectedHit) {
      findings.push({
        file,
        message: "G4: ticket PRs may not touch protected paths (use a spec-kind follow-up PR)",
      });
      continue;
    }
    if (isOwnTicket && !(await checkOnlyStatus(file))) {
      findings.push({
        file,
        message: "G4: regression-test tickets may only edit the Status line of their own ticket",
      });
    }
    const candidateEntry = candidateView.entries.get(file);
    if (!candidateEntry) {
      findings.push({ file, message: "G4: regression-test tickets may not delete files" });
      continue;
    }
    if (candidateEntry.mode !== GOVERNED_FILE_MODE) {
      findings.push({
        file,
        message: "G4: regression-test ticket paths must be regular files (mode 100644), never executables or symlinks",
      });
      continue;
    }
    if (isTest) hasChangedTest = true;
  }
  if (!hasChangedTest) {
    findings.push({
      message: "G4: regression-test tickets require at least one changed regular test file matching paths.tests",
    });
  }
}

async function evaluateTicketFiles(
  options: PathPolicyOptions,
  baseView: RevisionTreeView,
  candidateView: RevisionTreeView,
  changedFiles: readonly string[],
  protectedGlobs: readonly string[],
  policyPaths: ReadonlySet<string>,
  findings: PathPolicyFinding[],
): Promise<void> {
  const baselinePath = resolveCommentBaselinePath(options.config?.gates.comments);
  const checkOnlyStatus = statusOnlyChecker(options);
  if (options.broughtTicket && options.ticketKind === "knowledge") {
    findings.push({ file: options.ticketPath, message: "G4: a brought ticket cannot declare Kind: knowledge" });
  }
  if (options.broughtTicket && options.ticketKind === "regression-test") {
    findings.push({
      file: options.ticketPath,
      message: "G4: a brought ticket cannot declare Kind: regression-test",
    });
    return;
  }
  if (options.ticketKind === "regression-test") {
    await evaluateRegressionTestFiles({
      options,
      candidateView,
      changedFiles,
      protectedGlobs,
      policyPaths,
      findings,
      baselinePath,
      checkOnlyStatus,
    });
    return;
  }
  const knowledgeTicket = !options.broughtTicket && options.ticketKind === "knowledge";
  const versionAllowance = knowledgeTicket
    ? { exemptedPaths: new Set<string>(), findings: [] }
    : await evaluateAtomicVersionFieldAllowance({
        base: baseView,
        head: candidateView,
        changedFiles,
        prKind: "ticket",
      });
  for (const finding of versionAllowance.findings) findings.push(finding);

  for (const file of changedFiles) {
    if (knowledgeTicket) {
      const allowedKnowledge =
        isWritableKnowledgePath(file) || (file === options.ticketPath && (await checkOnlyStatus(file)));
      if (!allowedKnowledge) {
        findings.push({
          file,
          message: "G4: knowledge tickets may only change wiki/candidate content and their own Status line",
        });
      }
      continue;
    }
    if (file === RATCHET_FILE) {
      await checkRatchetFile(options, "ticket", findings);
    } else if (file === baselinePath) {
      await checkCommentBaselineFile(options, "ticket", findings);
    } else if (versionAllowance.exemptedPaths.has(file)) {
    } else if (file === "package.json" && !policyPaths.has(file)) {
    } else if (
      policyPaths.has(file) ||
      isDisallowedGovernedWrite(file) ||
      (matchesAnchored(protectedGlobs, file, { caseInsensitive: true }) && !isWritableKnowledgePath(file))
    ) {
      findings.push({
        file,
        message: "G4: ticket PRs may not touch protected paths (use a spec-kind follow-up PR)",
      });
    } else if (file.startsWith(".scratch/")) {
      const allowedOwnTicket =
        (options.broughtTicket && file === options.ticketPath) ||
        (file === options.ticketPath && (await checkOnlyStatus(file)));
      if (!allowedOwnTicket) {
        findings.push({ file, message: "G4: ticket PRs may only edit the Status line of their own ticket" });
      }
    }
  }
}

function deduplicateFindings(findings: readonly PathPolicyFinding[]): PathPolicyFinding[] {
  const seen = new Set<string>();
  const unique: PathPolicyFinding[] = [];
  for (const finding of findings) {
    const key = `${finding.file ?? ""}\0${finding.message}`;
    if (!seen.has(key)) {
      seen.add(key);
      unique.push(finding);
    }
  }
  return unique;
}

export async function evaluatePathPolicy(options: PathPolicyOptions): Promise<PathPolicyResult> {
  const [baseEntries, candidateEntries, diffText] = await Promise.all([
    lsTreeEntries(options.cwd, options.baseSha, options.target),
    lsTreeEntries(options.cwd, options.candidateSha, options.target),
    gitText(
      options.cwd,
      ["diff", "--name-only", "-z", "--no-renames", `${options.baseSha}...${options.candidateSha}`],
      options.target,
    ),
  ]);

  if (!baseEntries || !candidateEntries || diffText === undefined) {
    return {
      status: "fail",
      classification: classifyBranch(options.branch, {
        baseSpecSlugs: [],
        baseBranch: options.config?.forge.baseBranch,
        specTemplate: options.config?.branches?.spec,
        ticketTemplate: options.config?.branches?.ticket,
      }),
      changedFiles: [],
      findings: [{ message: "G4: Cannot read Git revisions or diff" }],
      notes: [],
    };
  }

  const changedFiles = diffText.split("\0").filter(Boolean);
  const baseSpecSlugs: string[] = [];
  for (const entry of baseEntries) {
    const match = /^\.scratch\/([^/]+)\/spec\.md$/u.exec(entry.path);
    if (match && isRegularFileMode(entry.mode)) baseSpecSlugs.push(match[1]);
  }

  const classification = classifyBranch(options.branch, {
    baseSpecSlugs,
    baseBranch: options.config?.forge.baseBranch,
    specTemplate: options.config?.branches?.spec,
    ticketTemplate: options.config?.branches?.ticket,
  });

  if (classification.kind === "unknown") {
    return {
      status: "fail",
      classification,
      changedFiles,
      findings: [{ message: classification.error }],
      notes: [],
    };
  }

  const findings: PathPolicyFinding[] = [];
  const notes: string[] = [];
  const policy = await collectProtectedRevisions(
    options.cwd,
    [options.baseSha, options.candidateSha],
    options.config,
    options.target,
  );
  for (const error of policy.errors) findings.push({ file: error.file, message: error.message });

  const policyPathSet = new Set(policy.paths);
  inspectCandidateTree(candidateEntries, changedFiles, policy.globs, policyPathSet, findings);

  if (classification.kind === "main") {
    notes.push("kind: main (nightly)", "G4 protected paths: n/a (post-merge run on main)");
    const unique = deduplicateFindings(findings);
    return {
      status: unique.length === 0 ? "n/a" : "fail",
      classification,
      changedFiles,
      findings: unique,
      notes,
    };
  }

  if (classification.kind === "spec") {
    await evaluateSpecFiles(options, classification.slug, changedFiles, policy.globs, policyPathSet, findings);
    notes.push(`kind: spec (${classification.rawName})`);
  } else {
    const configuredFields = await readRevisionProtectedFields(
      options.cwd,
      [options.baseSha, options.candidateSha],
      options.config,
      options.target,
      findings,
    );
    const fieldChanges = await protectedFieldChangesForRevisions(
      options.cwd,
      options.baseSha,
      options.candidateSha,
      changedFiles,
      configuredFields,
      options.target,
    );
    for (const change of fieldChanges) findings.push(formatFieldChange(change));

    const baseView = createRevisionTreeView(baseEntries, (path) =>
      showBlob(options.cwd, options.baseSha, path, options.target),
    );
    const candidateView = createRevisionTreeView(candidateEntries, (path) =>
      showBlob(options.cwd, options.candidateSha, path, options.target),
    );

    if (classification.kind === "chore") {
      if (classification.subtype === "skills") {
        const versionAllowance = await evaluateAtomicVersionFieldAllowance({
          base: baseView,
          head: candidateView,
          changedFiles,
          prKind: "chore-skills",
        });
        for (const finding of versionAllowance.findings) findings.push(finding);
        for (const file of changedFiles) {
          if (!versionAllowance.exemptedPaths.has(file) && !matchesAnchored(CHORE_SKILLS_PATHS, file)) {
            findings.push({
              file,
              message:
                "G4: chore/skills-* PRs may only change canonical skills, manifests/catalogs, lock and wiki/log.md",
            });
          }
        }
        notes.push("kind: chore/skills");
      } else {
        for (const file of changedFiles) {
          if (!isWritableKnowledgePath(file)) {
            findings.push({
              file,
              message: "G4: chore/wiki-* PRs may only change regular Markdown wiki and candidate content",
            });
          }
        }
        notes.push("kind: chore/wiki");
      }
    } else {
      await evaluateTicketFiles(options, baseView, candidateView, changedFiles, policy.globs, policyPathSet, findings);
      notes.push(`kind: ticket (${classification.slug} #${classification.rawNumber})`);
    }
  }

  const unique = deduplicateFindings(findings);
  return {
    status: unique.length === 0 ? "pass" : "fail",
    classification,
    changedFiles,
    findings: unique,
    notes,
  };
}
