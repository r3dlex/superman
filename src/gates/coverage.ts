/**
 * Unified four-metric coverage inventory, unloaded-file denominator,
 * fresh-profile, and deno SWC inline source-map parity validator (spec §5.4, §5.10).
 */
import { lstatSync, realpathSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import { matchesAny } from "../glob.ts";
import { asObject, nonEmptyText } from "../json.ts";

type CoverageMetricName = "lines" | "statements" | "branches" | "functions";
type CoverageMetricCount = { total: number; covered: number; skipped: number; pct: number };
export type CoverageMetricTotals = Record<CoverageMetricName, CoverageMetricCount>;

export type CoverageInventoryPolicy = {
  version: 1;
  target: 100;
  minimum: Record<CoverageMetricName, number>;
  inventories: Record<string, string[]>;
  inventoryFloors?: Record<string, number>;
  exclude: string[];
};

export type CoveragePolicyParseResult = { ok: true; policy: CoverageInventoryPolicy } | { ok: false; errors: string[] };

export type CoverageInventoryInput = {
  policy: CoverageInventoryPolicy;
  trackedFiles: readonly string[];
  readFile: (relativePath: string) => string | undefined;
};

export type CoverageInventoryResult = {
  ok: boolean;
  inventories: Record<string, string[]>;
  errors: string[];
};

type CoverageReportInventory = {
  name: string;
  expectedFiles: readonly string[];
  reportedFiles: readonly string[];
  totals: CoverageMetricTotals;
};

export type CoverageReportInput = {
  policy: CoverageInventoryPolicy;
  mode: "full" | "incremental" | "nightly";
  outputDir: string;
  reusedFiles: number;
  inventories: readonly CoverageReportInventory[];
};

export type CoverageReportResult = {
  ok: boolean;
  actualMode: "uncached-full" | "incremental";
  errors: string[];
};

export type DenoSourceMapCheckInput = {
  file: string;
  originalBytes: Buffer;
  emittedContent: string;
  unmappedCounts: { statements: number; functions: number; branches: number };
  mappedCounts: { statements: number; functions: number; branches: number };
};

const METRICS: readonly CoverageMetricName[] = ["lines", "statements", "branches", "functions"];
const SOURCE_EXT = /\.[cm]?[jt]sx?$/u;
const SUPPRESSION_PATTERN =
  /\/[/*]\*?\s*(?:(?:[cv]8|istanbul)\s+ignore\b|node:coverage\s+(?:ignore|disable|enable)\b|deno-coverage-ignore\b)|(?:[cv]8|istanbul|node:coverage)\s+ignore\s+(?:start|stop)\b/u;
const SOURCE_MAP_DIRECTIVE = /(?:\/\/[#@]?|\/\*[#@]?)\s*sourceMappingURL\s*=/u;

function isFiniteInRange(value: unknown, min: number, max: number): value is number {
  return Number.isFinite(value) && (value as number) >= min && (value as number) <= max;
}

function isStringArray(value: unknown, allowEmpty: boolean): value is string[] {
  return (
    Array.isArray(value) && (allowEmpty || value.length > 0) && value.every((item) => nonEmptyText(item) !== undefined)
  );
}

function uniformMinimum(floor: number): Record<CoverageMetricName, number> {
  return { lines: floor, statements: floor, branches: floor, functions: floor };
}

function parseExplicitInventoryEntry(
  name: string,
  rawEntry: unknown,
  errors: string[],
): { patterns: string[]; floor?: number } | undefined {
  if (Array.isArray(rawEntry)) {
    if (!isStringArray(rawEntry, false)) {
      errors.push(`coverage policy: inventories.${name} must be a non-empty array of non-empty strings`);
      return undefined;
    }
    return { patterns: [...rawEntry] };
  }
  const obj = asObject(rawEntry);
  if (!obj) {
    errors.push(`coverage policy: inventories.${name} must be a pattern array or inventory object`);
    return undefined;
  }
  const beforeErrors = errors.length;
  if (!isStringArray(obj.patterns, false)) {
    errors.push(`coverage policy: inventories.${name}.patterns must be a non-empty array of non-empty strings`);
  }
  const floor = isFiniteInRange(obj.floor, 90, 100) ? obj.floor : undefined;
  if (floor === undefined) errors.push(`coverage policy: inventories.${name}.floor must be in [90, 100]`);
  if (obj.target !== undefined && !isFiniteInRange(obj.target, floor ?? 90, 100)) {
    errors.push(`coverage policy: inventories.${name}.target must be in [floor, 100]`);
  }
  if (errors.length > beforeErrors) return undefined;
  return { patterns: [...(obj.patterns as string[])], floor };
}

function parseExplicitInventories(
  rawInventories: unknown,
  errors: string[],
): { inventories: Record<string, string[]>; inventoryFloors: Record<string, number> } {
  const obj = asObject(rawInventories);
  const inventories: Record<string, string[]> = {};
  const inventoryFloors: Record<string, number> = {};
  if (!obj || Object.keys(obj).length === 0) {
    errors.push("coverage policy: inventories must be a non-empty JSON object");
    return { inventories, inventoryFloors };
  }
  for (const [name, entry] of Object.entries(obj)) {
    const parsed = parseExplicitInventoryEntry(name, entry, errors);
    if (!parsed) continue;
    inventories[name] = parsed.patterns;
    if (parsed.floor !== undefined) inventoryFloors[name] = parsed.floor;
  }
  return { inventories, inventoryFloors };
}

function parseDenoScope(rawDeno: unknown, inventories: Record<string, string[]>, errors: string[]): void {
  const deno = asObject(rawDeno);
  if (!deno) {
    errors.push("coverage policy: deno must be a JSON object");
    return;
  }
  const beforeErrors = errors.length;
  if (!nonEmptyText(deno.root)) errors.push("coverage policy: deno.root must be a non-empty string");
  if (!isStringArray(deno.patterns, false)) {
    errors.push("coverage policy: deno.patterns must be a non-empty array of non-empty strings");
  }
  if (!isStringArray(deno.members, false)) {
    errors.push("coverage policy: deno.members must be a non-empty array of non-empty strings");
  }
  if (errors.length > beforeErrors) return;
  inventories.deno = [...(deno.patterns as string[])];
}

function parseRepoInventories(root: Record<string, unknown>, errors: string[]): Record<string, string[]> {
  const inventories: Record<string, string[]> = {};
  let sawScope = false;
  for (const key of ["node", "product"] as const) {
    if (!Object.hasOwn(root, key)) continue;
    sawScope = true;
    if (!isStringArray(root[key], false)) {
      errors.push(`coverage policy: ${key} must be a non-empty array of non-empty strings`);
    } else {
      inventories[key] = [...root[key]];
    }
  }
  if (Object.hasOwn(root, "deno")) {
    sawScope = true;
    parseDenoScope(root.deno, inventories, errors);
  }
  if (!sawScope) errors.push("coverage policy: must declare inventories or top-level node/product/deno scopes");
  return inventories;
}

function parseMinimumFloors(
  root: Record<string, unknown>,
  inventoryFloors: Record<string, number>,
  errors: string[],
): Record<CoverageMetricName, number> | undefined {
  if (Object.hasOwn(root, "minimum")) {
    const minObj = asObject(root.minimum);
    if (!minObj) {
      errors.push("coverage: minimum must be a JSON object");
      return undefined;
    }
    const result = {} as Record<CoverageMetricName, number>;
    for (const metric of METRICS) {
      if (!isFiniteInRange(minObj[metric], 90, 100)) errors.push(`coverage: minimum.${metric} must be in [90, 100]`);
      else result[metric] = minObj[metric];
    }
    return result;
  }
  if (Object.hasOwn(root, "floor")) {
    if (!isFiniteInRange(root.floor, 90, 100)) {
      errors.push("coverage: floor must be in [90, 100]");
      return undefined;
    }
    return uniformMinimum(root.floor);
  }
  const floors = Object.values(inventoryFloors);
  return uniformMinimum(floors.length > 0 ? Math.min(...floors) : 90);
}

/** Strictly parses and validates either structured `{ inventories }` or repo `.superman/ci/coverage.json` policies. */
export function parseCoverageInventoryPolicy(raw: unknown): CoveragePolicyParseResult {
  const root = asObject(raw);
  if (!root) return { ok: false, errors: ["coverage policy: must be a JSON object"] };
  const errors: string[] = [];
  if (Object.hasOwn(root, "version") && root.version !== 1) errors.push("coverage: version must be 1");
  if (Object.hasOwn(root, "target") && root.target !== 100) errors.push("coverage: target must be 100");
  let exclude: string[] = [];
  if (Object.hasOwn(root, "exclude")) {
    if (!isStringArray(root.exclude, true)) {
      errors.push("coverage policy: exclude must be an array of non-empty strings");
    } else {
      exclude = [...root.exclude];
    }
  }
  const { inventories, inventoryFloors } = Object.hasOwn(root, "inventories")
    ? parseExplicitInventories(root.inventories, errors)
    : { inventories: parseRepoInventories(root, errors), inventoryFloors: {} };
  const minimum = parseMinimumFloors(root, inventoryFloors, errors);
  if (errors.length > 0) return { ok: false, errors };
  const policy: CoverageInventoryPolicy = {
    version: 1,
    target: 100,
    minimum: minimum as Record<CoverageMetricName, number>,
    inventories,
    exclude,
    ...(Object.keys(inventoryFloors).length > 0 ? { inventoryFloors } : {}),
  };
  return { ok: true, policy };
}

function validatePolicyFloors(policy: CoverageInventoryPolicy, errors: string[]): void {
  if (policy.version !== 1) errors.push("coverage: version must be 1");
  if (policy.target !== 100) errors.push("coverage: target must be 100");
  for (const metric of METRICS) {
    if (!isFiniteInRange(policy.minimum[metric], 90, 100)) {
      errors.push(`coverage: minimum.${metric} must be in [90, 100]`);
    }
  }
}

function checkSourceDirectives(file: string, content: string | undefined, errors: string[]): void {
  if (content === undefined) {
    errors.push(`coverage: unreadable inventoried file ${file}`);
    return;
  }
  if (SOURCE_MAP_DIRECTIVE.test(content)) {
    errors.push(`coverage: sourceMappingURL directive requires reviewed modeling: ${file}`);
  }
  if (SUPPRESSION_PATTERN.test(content)) {
    errors.push(`coverage: inline coverage suppression is forbidden: ${file}`);
  }
}

/** Validates tracked source modeling across all coverage inventories and forbids suppressions. */
export function validateCoverageInventory(input: CoverageInventoryInput): CoverageInventoryResult {
  const errors: string[] = [];
  validatePolicyFloors(input.policy, errors);
  const inventories: Record<string, string[]> = {};
  const entries = Object.entries(input.policy.inventories);
  for (const [name] of entries) inventories[name] = [];
  for (const file of [...input.trackedFiles].sort()) {
    if (matchesAny(input.policy.exclude, file)) continue;
    const owner = entries.find(([, patterns]) => matchesAny(patterns, file));
    if (owner) {
      inventories[owner[0]].push(file);
      checkSourceDirectives(file, input.readFile(file), errors);
    } else if (SOURCE_EXT.test(file)) {
      errors.push(`coverage: unmodeled source file outside declared inventories: ${file}`);
    }
  }
  return { ok: errors.length === 0, inventories, errors };
}

function checkFreshOutputDir(outputDir: string, errors: string[]): void {
  const stat = lstatSync(outputDir, { throwIfNoEntry: false });
  if (!stat?.isDirectory()) {
    errors.push(`coverage: output directory cannot be missing or an alias: ${outputDir}`);
    return;
  }
  if (realpathSync.native(outputDir) !== outputDir) {
    errors.push(`coverage: output directory resolves through an alias: ${outputDir}`);
  }
}

function isValidMetricCounts(counts: CoverageMetricCount | undefined): counts is CoverageMetricCount {
  return (
    counts !== undefined &&
    [counts.total, counts.covered, counts.skipped].every(Number.isSafeInteger) &&
    Number.isFinite(counts.pct) &&
    counts.covered >= 0 &&
    counts.covered <= counts.total
  );
}

function checkInventoryCounts(inv: CoverageReportInventory, policy: CoverageInventoryPolicy, errors: string[]): void {
  if (inv.expectedFiles.length > 0 && inv.totals.lines?.total === 0 && inv.totals.statements?.total === 0) {
    errors.push(`coverage (${inv.name}): non-empty inventory cannot report 0 lines and 0 statements`);
  }
  for (const metric of METRICS) {
    const counts = inv.totals[metric];
    if (!isValidMetricCounts(counts)) {
      errors.push(`coverage (${inv.name}): invalid ${metric} counts`);
      continue;
    }
    const expectedPct = counts.total === 0 ? 100 : (counts.covered * 100) / counts.total;
    if (Math.abs(counts.pct - expectedPct) > 0.01) {
      errors.push(
        `coverage (${inv.name}): ${metric} pct ${counts.pct} disagrees with ${counts.covered}/${counts.total}`,
      );
    }
    if (counts.skipped !== 0) {
      errors.push(`coverage (${inv.name}): skipped ${metric} counts (${counts.skipped}) are forbidden`);
    }
    const floor = Math.max(policy.minimum[metric], policy.inventoryFloors?.[inv.name] ?? 0);
    if (counts.covered * 100 < floor * counts.total) {
      errors.push(`coverage (${inv.name}): ${metric} ${counts.covered}/${counts.total} below ${floor}%`);
    }
  }
}

function checkDeclaredInventories(
  policy: CoverageInventoryPolicy,
  inventories: readonly CoverageReportInventory[],
  errors: string[],
): void {
  const declared = new Set(Object.keys(policy.inventories));
  if (declared.size === 0) {
    errors.push("coverage: policy must declare at least one inventory");
    return;
  }
  const seen = new Set<string>();
  for (const inv of inventories) {
    if (seen.has(inv.name)) errors.push(`coverage: duplicate reported inventory ${inv.name}`);
    seen.add(inv.name);
    if (!declared.has(inv.name)) errors.push(`coverage: undeclared reported inventory ${inv.name}`);
  }
  for (const name of declared) {
    if (!seen.has(name)) errors.push(`coverage: missing declared inventory ${name}`);
  }
}

function checkInventoryMembership(
  inv: CoverageReportInventory,
  seenAcrossInventories: Set<string>,
  errors: string[],
): void {
  const expectedSet = new Set(inv.expectedFiles);
  const reportedSet = new Set<string>();
  for (const file of inv.reportedFiles) {
    if (reportedSet.has(file)) errors.push(`coverage (${inv.name}): duplicate reported file ${file}`);
    reportedSet.add(file);
    if (!expectedSet.has(file)) errors.push(`coverage (${inv.name}): unexpected reported file ${file}`);
    if (seenAcrossInventories.has(file)) {
      errors.push(`coverage (${inv.name}): duplicate source across inventories: ${file}`);
    }
    seenAcrossInventories.add(file);
  }
  for (const file of inv.expectedFiles) {
    if (!reportedSet.has(file)) {
      errors.push(`coverage (${inv.name}): unloaded or omitted inventoried file missing from denominator: ${file}`);
    }
  }
}

/** Evaluates coverage reports across all declared inventories, enforcing >=90% floors and fresh uncached full/nightly. */
export function evaluateCoverageReport(input: CoverageReportInput): CoverageReportResult {
  const errors: string[] = [];
  validatePolicyFloors(input.policy, errors);
  checkFreshOutputDir(input.outputDir, errors);
  if (!Number.isSafeInteger(input.reusedFiles) || input.reusedFiles < 0) {
    errors.push("coverage: reusedFiles must be a non-negative safe integer");
  } else if ((input.mode === "full" || input.mode === "nightly") && input.reusedFiles !== 0) {
    errors.push(`coverage: ${input.mode} coverage must run uncached full (reusedFiles must be 0)`);
  }
  checkDeclaredInventories(input.policy, input.inventories, errors);
  const seenAcrossInventories = new Set<string>();
  for (const inv of input.inventories) {
    checkInventoryMembership(inv, seenAcrossInventories, errors);
    checkInventoryCounts(inv, input.policy, errors);
  }
  const actualMode = input.mode === "incremental" && input.reusedFiles > 0 ? "incremental" : "uncached-full";
  return { ok: errors.length === 0, actualMode, errors };
}

function isSourceMapTargetMismatch(source: string, file: string): boolean {
  try {
    return fileURLToPath(new URL(source, pathToFileURL(file))) !== file;
  } catch {
    return true;
  }
}

function extractInlineSourceMap(
  file: string,
  emittedContent: string,
): { ok: true; source: string; sourceContent: string } | { ok: false; reason: string } {
  const marker = "\n// denoCacheMetadata=";
  const idx = emittedContent.lastIndexOf(marker);
  if (idx <= 0 || !/^\/\/ denoCacheMetadata=\d+,\d+$/u.test(emittedContent.slice(idx + 1).trim())) {
    return { ok: false, reason: `coverage: missing deno cache metadata for ${file}` };
  }
  const runtimeCode = emittedContent.slice(0, idx).trimEnd();
  const lastLine = runtimeCode.slice(runtimeCode.lastIndexOf("\n") + 1);
  const urlMatch =
    /^\/\/#\s*sourceMappingURL=data:application\/json(?:;charset=utf-8)?;base64,([A-Za-z0-9+/]+={0,2})$/iu.exec(
      lastLine,
    );
  if (!urlMatch?.[1]) return { ok: false, reason: `coverage: missing inline base64 source map for ${file}` };
  let parsed: Record<string, unknown> | undefined;
  try {
    parsed = asObject(JSON.parse(Buffer.from(urlMatch[1], "base64").toString("utf8")));
  } catch {
    return { ok: false, reason: `coverage: malformed inline source map JSON for ${file}` };
  }
  if (
    parsed?.version !== 3 ||
    !Array.isArray(parsed.sources) ||
    parsed.sources.length !== 1 ||
    !Array.isArray(parsed.sourcesContent) ||
    parsed.sourcesContent.length !== 1 ||
    typeof parsed.sources[0] !== "string" ||
    typeof parsed.sourcesContent[0] !== "string"
  ) {
    return { ok: false, reason: `coverage: inline source map must be v3 binding one source for ${file}` };
  }
  return { ok: true, source: parsed.sources[0], sourceContent: parsed.sourcesContent[0] };
}

/** Verifies deno SWC emit inline V3 source-map byte binding and zero dropped AST counts. */
export function validateDenoSourceMapBinding(
  input: DenoSourceMapCheckInput,
): { ok: true } | { ok: false; reason: string } {
  const extracted = extractInlineSourceMap(input.file, input.emittedContent);
  if (!extracted.ok) return extracted;
  if (isSourceMapTargetMismatch(extracted.source, input.file)) {
    return { ok: false, reason: `coverage: inline source map target mismatch for ${input.file}` };
  }
  if (!Buffer.from(extracted.sourceContent, "utf8").equals(input.originalBytes)) {
    return { ok: false, reason: `coverage: emitted source map does not match original bytes for ${input.file}` };
  }
  const dropped =
    input.mappedCounts.statements !== input.unmappedCounts.statements ||
    input.mappedCounts.functions !== input.unmappedCounts.functions ||
    input.mappedCounts.branches !== input.unmappedCounts.branches;
  if (dropped) {
    return { ok: false, reason: `coverage: source map dropped statements/functions/branches for ${input.file}` };
  }
  return { ok: true };
}
