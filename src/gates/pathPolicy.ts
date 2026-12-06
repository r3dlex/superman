/**
 * G4 path policy evaluator and branch classifier (spec §5.3–5.4, full parity
 * with `.superman/deno-bootstrap/pr-policy.ts`).
 *
 * Classifies branches into `main`, `spec` (including single-hyphen and legacy
 * double-hyphen lanes landed onto the longest base spec slug), `ticket`,
 * `chore/skills-*`, `chore/wiki-*`, or a single-line `unknown` refusal.
 * Enforces effective policy closure, protected fields, ratchet monotonicity,
 * regular-file knowledge exceptions, base-declared `Kind: knowledge` lockdown,
 * candidate-tree NFC lowercase collisions, and case/Unicode protected aliases.
 */
import type { ProtectedField, SupermanConfig } from "../config.ts";
import { exec } from "../exec.ts";
import { type GitOptions, type GitTarget, showBlob } from "../git.ts";
import { compileTicketBranch } from "../glob.ts";
import { asObject } from "../json.ts";
import { escapeRegex } from "../remote.ts";
import { normalizeAdrsDir } from "../templates/config.ts";
import {
  KNOWLEDGE_PATTERNS,
  lsTreeEntries,
  matchesAnchored,
  REGULAR_FILE_MODE,
  resolveEffectiveProtectedForRevisions,
  type TreeObjectEntry,
} from "./effectiveConfig.ts";
import { type FieldChange, protectedFieldChangesForRevisions } from "./protectedFields.ts";
import { validateRatchetChange } from "./ratchetPolicy.ts";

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

export type TicketKind = "behavior" | "refactor" | "knowledge";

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
const DEFAULT_TICKET_PATTERN = /^ticket\/([a-z0-9][a-z0-9-]*)-(\d{2,})$/u;
const CHORE_SKILLS_BRANCH = /^chore\/skills-[a-z0-9-]+$/u;
const CHORE_WIKI_BRANCH = /^chore\/wiki-[a-z0-9-]+$/u;
const BASE_SPEC_PATH = /^\.scratch\/([^/]+)\/spec\.md$/u;
const KNOWLEDGE_ROOT = /^(?:wiki(?:\/|$)|\.superman\/vault\/candidates(?:\/|$))/u;
const STATUS_DIFF_LINE = /^[+-](?:\*\*)?Status:(?:\*\*)?[ \t]/u;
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
  ".codex-plugin/**",
  ".agents/plugins/**",
  "wiki/log.md",
] as const;

function unpackTarget(target?: GitTarget): GitOptions {
  if (!target) return {};
  return "Command" in target ? { host: target } : target;
}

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
  const prefixes: string[] = [];
  for (let index = 0; index < rawName.length; index += 1) {
    if (rawName[index] === "-") prefixes.push(rawName.slice(0, index));
  }
  prefixes.push(rawName);
  for (let index = prefixes.length - 1; index >= 0; index -= 1) {
    if (baseSet.has(prefixes[index])) return prefixes[index];
  }
  return rawName;
}

function matchTicketBranch(
  branch: string,
  template: string,
): { slug: string; number: number; rawNumber: string } | undefined {
  if (template === DEFAULT_TICKET_TEMPLATE) {
    const match = DEFAULT_TICKET_PATTERN.exec(branch);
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

/** Classifies a branch name into its G4 PR kind or a single-line refusal. */
export function classifyBranch(branch: string, options: ClassifyBranchOptions): BranchClassification {
  const baseBranch = options.baseBranch ?? "main";
  if (branch === baseBranch) return { kind: "main" };

  const specName = matchSpecName(branch, options.specTemplate ?? DEFAULT_SPEC_TEMPLATE);
  if (specName !== undefined) {
    return { kind: "spec", slug: resolveSpecSlug(specName, options.baseSpecSlugs), rawName: specName };
  }

  const ticket = matchTicketBranch(branch, options.ticketTemplate ?? DEFAULT_TICKET_TEMPLATE);
  if (ticket) return { kind: "ticket", ...ticket };

  if (CHORE_SKILLS_BRANCH.test(branch)) return { kind: "chore", subtype: "skills" };
  if (CHORE_WIKI_BRANCH.test(branch)) return { kind: "chore", subtype: "wiki" };

  return {
    kind: "unknown",
    error: `Unknown PR kind for branch "${branch}"; use spec/<slug>, ticket/<slug>-<nn>, chore/skills-<name> or chore/wiki-<name>`,
  };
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

    if (KNOWLEDGE_ROOT.test(identity) && !REGULAR_FILE_MODE.test(entry.mode)) {
      findings.push({
        file: entry.path,
        message: "G4: Knowledge paths must be regular files, never symlinks or submodules",
      });
    }
  }

  for (const file of changedFiles) {
    const entry = byPath.get(file);
    if (!entry || REGULAR_FILE_MODE.test(entry.mode)) continue;
    const identity = file.normalize("NFC").toLowerCase();
    if (KNOWLEDGE_ROOT.test(identity)) continue;
    const isProtected =
      policyPaths.has(file) ||
      matchesAnchored(protectedGlobs, file, { caseInsensitive: true }) ||
      file === RATCHET_FILE ||
      file === "package.json";
    if (isProtected) {
      findings.push({
        file,
        message: "G4: Protected paths must be regular files, never symlinks or submodules",
      });
    }
  }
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
    try {
      const parsed = asObject(JSON.parse(raw));
      if (!parsed) throw new Error("invalid config");
      const entries = asObject(parsed.paths)?.protectedFields;
      if (entries === undefined) continue;
      if (!Array.isArray(entries)) throw new Error("expected array");
      for (const entry of entries) {
        const obj = asObject(entry);
        if (
          !obj ||
          typeof obj.file !== "string" ||
          !Array.isArray(obj.pointers) ||
          !obj.pointers.every((p): p is string => typeof p === "string")
        ) {
          throw new Error("invalid entry");
        }
        collected.push({ file: obj.file, pointers: obj.pointers });
      }
    } catch {
      findings.push({
        file: "superman.config.json",
        message: "G4: Cannot verify protected fields; invalid declaration or referenced JSON",
      });
    }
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
  if (diff === undefined) return false;
  const changed = diff
    .split("\n")
    .filter(
      (line) => (line.startsWith("+") || line.startsWith("-")) && !line.startsWith("+++") && !line.startsWith("---"),
    );
  return changed.length > 0 && changed.every((line) => STATUS_DIFF_LINE.test(line));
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

async function evaluateSpecFiles(
  options: PathPolicyOptions,
  slug: string,
  changedFiles: readonly string[],
  protectedGlobs: readonly string[],
  policyPaths: ReadonlySet<string>,
  findings: PathPolicyFinding[],
): Promise<void> {
  const allowed = buildSpecAllowedGlobs(slug, protectedGlobs, options.config);
  for (const file of changedFiles) {
    const isCodeOrTest = file === "src" || file.startsWith("src/") || file === "test" || file.startsWith("test/");
    if (isCodeOrTest || (!policyPaths.has(file) && !matchesAnchored(allowed, file))) {
      findings.push({
        file,
        message: "G4: spec-kind PRs may not change this path (no source code or tests at Gate 1)",
      });
    } else if (file === RATCHET_FILE) {
      await checkRatchetFile(options, "spec", findings);
    }
  }
}

async function evaluateTicketFiles(
  options: PathPolicyOptions,
  changedFiles: readonly string[],
  protectedGlobs: readonly string[],
  policyPaths: ReadonlySet<string>,
  findings: PathPolicyFinding[],
): Promise<void> {
  if (options.broughtTicket && options.ticketKind === "knowledge") {
    findings.push({ file: options.ticketPath, message: "G4: a brought ticket cannot declare Kind: knowledge" });
  }
  const knowledgeTicket = !options.broughtTicket && options.ticketKind === "knowledge";
  const statusCache = new Map<string, boolean>();
  const checkOnlyStatus = async (file: string): Promise<boolean> => {
    if (options.onlyStatusChanged !== undefined) return options.onlyStatusChanged;
    const cached = statusCache.get(file);
    if (cached !== undefined) return cached;
    const computed = await isOnlyStatusLineChanged(
      options.cwd,
      options.baseSha,
      options.candidateSha,
      file,
      options.target,
    );
    statusCache.set(file, computed);
    return computed;
  };

  for (const file of changedFiles) {
    if (knowledgeTicket) {
      const allowedKnowledge =
        matchesAnchored(KNOWLEDGE_PATTERNS, file) || (file === options.ticketPath && (await checkOnlyStatus(file)));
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
    } else if (file === "package.json" && !policyPaths.has(file)) {
      // Protected package fields are validated separately; unrelated metadata stays editable.
    } else if (
      policyPaths.has(file) ||
      (matchesAnchored(protectedGlobs, file, { caseInsensitive: true }) && !matchesAnchored(KNOWLEDGE_PATTERNS, file))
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

/** Evaluates full G4 path policy for `baseSha...candidateSha` on `branch`. */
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
    const match = BASE_SPEC_PATH.exec(entry.path);
    if (match && REGULAR_FILE_MODE.test(entry.mode)) baseSpecSlugs.push(match[1]);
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
  const policy = await resolveEffectiveProtectedForRevisions(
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

    if (classification.kind === "chore" && classification.subtype === "skills") {
      for (const file of changedFiles) {
        if (!matchesAnchored(CHORE_SKILLS_PATHS, file)) {
          findings.push({
            file,
            message:
              "G4: chore/skills-* PRs may only change canonical skills, manifests/catalogs, lock and wiki/log.md",
          });
        }
      }
      notes.push("kind: chore/skills");
    } else if (classification.kind === "chore") {
      for (const file of changedFiles) {
        if (!matchesAnchored(KNOWLEDGE_PATTERNS, file)) {
          findings.push({
            file,
            message: "G4: chore/wiki-* PRs may only change regular Markdown wiki and candidate content",
          });
        }
      }
      notes.push("kind: chore/wiki");
    } else {
      await evaluateTicketFiles(options, changedFiles, policy.globs, policyPathSet, findings);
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
