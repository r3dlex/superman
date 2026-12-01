/**
 * The staged scope, computed once from the index. Selection reads the staged
 * list and nothing else: an unstaged edit, an untracked file or a stash entry
 * never widens it. Deletions stay in the scope as deletions so a check can
 * broaden rather than pretend the path disappeared.
 */
import type { SupermanConfig } from "../config.ts";
import type { StagedEntry } from "../git.ts";
import { branchMatches, matchesAny } from "../glob.ts";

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

/**
 * Paths protected even when a target config forgets them: the effective
 * config, the lock, the hook adapter and the wrapper that runs it. A config
 * may add paths; it cannot remove these built-ins by omission.
 */
const BUILT_IN_PROTECTED = [
  "superman.config.json",
  "superman.lock.json",
  "lefthook.yml",
  "lefthook.yaml",
  "lefthook-local.yml",
  "lefthook-local.yaml",
  ".lefthook.yml",
  ".lefthook.yaml",
  ".lefthook-local.yml",
  ".lefthook-local.yaml",
  ".config/lefthook.yml",
  ".config/lefthook.yaml",
  ".config/lefthook-local.yml",
  ".config/lefthook-local.yaml",
  ".superman/hooks/**",
  ".github/hooks/**",
] as const;

function ticketBranch(branch: string, config: SupermanConfig): boolean {
  const template = config.branches?.ticket ?? "ticket/{slug}-{nn}";
  return branchMatches(template, branch);
}

export function computeScope(entries: StagedEntry[], config: SupermanConfig, branch: string): Scope {
  const changed = entries.filter((entry) => entry.status !== "D");
  const deleted = entries.filter((entry) => entry.status === "D");
  const testFiles = changed.map((entry) => entry.path).filter((path) => matchesAny(config.paths.tests, path));
  const testSet = new Set(testFiles);
  const sourceFiles = changed
    .map((entry) => entry.path)
    .filter((path) => SOURCE.test(path) && !testSet.has(path) && !matchesAny(config.paths.testSupport, path));
  const protectedPatterns = [...BUILT_IN_PROTECTED, ...config.paths.protected];
  const protectedPaths = entries.map((entry) => entry.path).filter((path) => matchesAny(protectedPatterns, path));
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

/**
 * The argv list the test gate runs. An explicit test file uses `gates.test`; a
 * source file uses `gates.testRelated`; both staged run both. A deletion
 * cannot be named as a present file, so it falls back to the complete test
 * command, which covers the rest. An empty list is recorded as `n/a`, never
 * as a pass.
 */
export function testCommands(scope: Scope, config: SupermanConfig): string[][] {
  if (scope.deleted.length && config.gates.test) return [[...config.gates.test]];
  const commands: string[][] = [];
  if (scope.testFiles.length) commands.push([...config.gates.test, ...scope.testFiles]);
  if (scope.sourceFiles.length && config.gates.testRelated) {
    commands.push([...config.gates.testRelated, ...scope.sourceFiles]);
  }
  return commands;
}

/** The changed paths a lint runner checks; a deletion has no content to lint. */
export function lintPaths(scope: Scope): string[] {
  return scope.changed.map((entry) => entry.path);
}

/** The duplication runner reads source files only; a deletion has no bytes. */
export function duplicationPaths(scope: Scope): string[] {
  return scope.sourceFiles;
}
