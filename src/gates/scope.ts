import type { SupermanConfig } from "../config.ts";
import type { StagedEntry } from "../git.ts";
import { branchMatches, matchesAny } from "../glob.ts";
import { LEFTHOOK_PATHS } from "../lefthookPaths.ts";
import { isDisallowedGovernedWrite, isWritableKnowledgePath, VAULT_POLICY_PATH, VAULT_RAW_DIR } from "../vault.ts";

export type Scope = {
  entries: StagedEntry[];
  changed: StagedEntry[];
  deleted: StagedEntry[];
  testFiles: string[];
  sourceFiles: string[];
  protectedPaths: string[];
  ticketBranch: boolean;
};

const SOURCE = /\.(?:[cm]?[jt]sx?|vue|exs?|rs|cs|py|hs|go)$/u;

const BUILT_IN_PROTECTED = [
  "superman.config.json",
  "superman.lock.json",
  ...LEFTHOOK_PATHS,
  ".superman/hooks/**",
  VAULT_POLICY_PATH,
  `${VAULT_RAW_DIR}/**`,
  ".github/hooks/**",
] as const;

function ticketBranch(branch: string, config: SupermanConfig): boolean {
  const template = config.branches?.ticket ?? "ticket/{slug}-{nn}";
  return branchMatches(template, branch);
}

function normalizeExactPath(path: string): string {
  return path.normalize("NFC").replaceAll("\\", "/").replace(/^\.\//u, "").toLowerCase();
}

function isProtectedEntry(
  path: string,
  protectedPatterns: readonly string[],
  exactProtected: ReadonlySet<string>,
): boolean {
  if (exactProtected.has(normalizeExactPath(path))) return true;
  if (isWritableKnowledgePath(path)) return false;
  return matchesAny(protectedPatterns, path, { caseInsensitive: true }) || isDisallowedGovernedWrite(path);
}

export function computeScope(
  entries: StagedEntry[],
  config: SupermanConfig,
  branch: string,
  extraProtected: readonly string[] = [],
): Scope {
  const changed = entries.filter((entry) => entry.status !== "D");
  const deleted = entries.filter((entry) => entry.status === "D");
  const testFiles = changed.map((entry) => entry.path).filter((path) => matchesAny(config.paths.tests, path));
  const testSet = new Set(testFiles);
  const sourceFiles = changed
    .map((entry) => entry.path)
    .filter((path) => SOURCE.test(path) && !testSet.has(path) && !matchesAny(config.paths.testSupport, path));
  const protectedPatterns = [...BUILT_IN_PROTECTED, ...config.paths.protected];
  const exactProtected = new Set(extraProtected.map(normalizeExactPath));
  const protectedPaths = entries
    .map((entry) => entry.path)
    .filter((path) => isProtectedEntry(path, protectedPatterns, exactProtected));
  return {
    entries,
    changed,
    deleted,
    testFiles,
    sourceFiles,
    protectedPaths,
    ticketBranch: ticketBranch(branch, config),
  };
}

export function testCommands(scope: Scope, config: SupermanConfig): string[][] {
  if (!config.gates.test.length) return [];
  if (scope.deleted.length) return [[...config.gates.test]];
  if (scope.sourceFiles.length && !config.gates.testRelated?.length) return [[...config.gates.test]];
  const commands: string[][] = [];
  if (scope.testFiles.length) commands.push([...config.gates.test, ...scope.testFiles]);
  if (scope.sourceFiles.length && config.gates.testRelated?.length) {
    commands.push([...config.gates.testRelated, ...scope.sourceFiles]);
  }
  return commands;
}

export function lintPaths(scope: Scope): string[] {
  return scope.changed.map((entry) => entry.path);
}

export function duplicationPaths(scope: Scope): string[] {
  return scope.sourceFiles;
}
