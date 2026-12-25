import { readFileSync, writeFileSync } from "node:fs";
import { join, posix } from "node:path";
import { asObject, nonEmptyText } from "../core/json.ts";
import { type ExecHost, type ExecResult, exec, sanitizeChildToolEnv } from "../exec.ts";
import { matchesAny } from "../glob.ts";
import { explainFailure, runTool, type ToolRun } from "../runTool.ts";
import { toolEnvironment } from "../toolEnv.ts";
import {
  type AllowedOptionSpec,
  type EngineMutantRecord,
  type EnginePreRunCountResult,
  type EngineReportResult,
  type EngineRunSpec,
  type EngineVersionResult,
  type G6OutcomeClass,
  isSafeRelativePath,
  type MutantSpan,
  type MutationEngineAdapter,
  type MutationEngineFailureKind,
  readDiskBytes,
} from "./mutationEngine.ts";

export const CARGO_MUTANTS_ENGINE_NAME = "cargo-mutants";
export const CARGO_MUTANTS_DEFAULT_VERSION = "27.1.0";
export const CARGO_MUTANTS_SELECTION_RULE = "cargo-mutants-in-diff-span-overlap";

const VERSION_PROBE_TIMEOUT_MS = 30_000;
const CARGO_MUTANTS_MAX_BYTES = 33_554_432;

export function isSafeCargoMutantsPin(value: string): boolean {
  return /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/u.test(value);
}

export const CARGO_MUTANTS_OUTCOME_TABLE: Readonly<Record<string, G6OutcomeClass>> = {
  CaughtMutant: "killed",
  MissedMutant: "survived",
  Timeout: "timeout",
  Unviable: "compiler-rejected",
  Failure: "invalid",
  Success: "invalid",
};

const CARGO_MUTANTS_OPTIONS_ALLOWLIST: readonly AllowedOptionSpec[] = [
  { flag: "--features", kind: "value" },
  { flag: "--all-features", kind: "boolean" },
  { flag: "--no-default-features", kind: "boolean" },
  { flag: "--jobs", kind: "value", aliases: ["-j"] },
  { flag: "--timeout", kind: "value", aliases: ["-t"] },
  { flag: "--timeout-multiplier", kind: "value" },
  { flag: "--build-timeout", kind: "value" },
  { flag: "--build-timeout-multiplier", kind: "value" },
  { flag: "--minimum-test-timeout", kind: "value" },
  { flag: "--profile", kind: "value" },
];

export const CARGO_MUTANTS_BUILT_IN_OMISSIONS: readonly string[] = [
  "#[cfg(test)] items",
  "test attributes (*test)",
  "unsafe fn",
  "methods named new",
  "impl Default blocks",
  "empty function bodies",
  "with_capacity arguments",
];

type ParsedCargoManifest = {
  packageName?: string;
  hasWorkspace: boolean;
  members?: string[];
  exclude: string[];
};

type ResolvedCargoWorkspace = {
  wsRelDir: string;
  wsCwd: string;
  isWorkspace: boolean;
  packages: string[];
  wsRelFiles: string[];
};

type PreparedCargoRun = ResolvedCargoWorkspace & {
  diffPath?: string;
};

type ParsedCargoMutant = {
  id: string;
  file: string;
  line: number;
  span: MutantSpan;
  mutation: { genre: string; replacement: string };
  populationKey: string;
};

export function parseCargoMutantsVersion(stdout: string): string | undefined {
  for (const line of stdout.split("\n")) {
    const match = /^cargo-mutants\s+(\S+)$/u.exec(line.trim());
    if (match && isSafeCargoMutantsPin(match[1] as string)) return match[1];
  }
  return undefined;
}

export async function readCargoMutantsInstalledVersion(ctx: {
  cwd: string;
  env: Record<string, string | undefined>;
  host?: ExecHost;
}): Promise<EngineVersionResult> {
  const probed = await exec(
    ["cargo", "mutants", "--version"],
    { cwd: ctx.cwd, env: toolEnvironment(ctx.cwd, ctx.env, { sanitized: true }), timeoutMs: VERSION_PROBE_TIMEOUT_MS },
    ctx.host,
  );
  if (probed.error?.code === "ENOENT") {
    return { ok: false, kind: "missing-tool", reason: "cargo-mutants is not installed" };
  }
  if (probed.error || probed.status !== 0) {
    if (probed.stderr.includes("no such command: `mutants`")) {
      return { ok: false, kind: "missing-tool", reason: "cargo-mutants is not installed" };
    }
    return { ok: false, kind: "failed-command", reason: "cargo-mutants --version failed" };
  }
  const version = parseCargoMutantsVersion(probed.stdout);
  if (!version) return { ok: false, kind: "policy-refusal", reason: "cargo-mutants version is missing" };
  return { ok: true, version };
}

const RUST_WHITESPACE_RE = /[\s\u0085\u200e\u200f]+/duy;
const RUST_MUTANTS_IDENT_RE = /(?<!\w)(?:r#)?mutants(?!\w)/gu;
const RUST_SKIP_IDENT_RE = /(?:r#)?skip(?!\w)/uy;

function indexBlockComments(text: string): ReadonlyMap<number, number> {
  const ends = new Map<number, number>();
  const stack: number[] = [];
  for (const match of text.matchAll(/\/\*|\*\//dgu)) {
    if (match[0] === "/*") {
      stack.push(match.index);
    } else {
      for (const open of stack.splice(-1)) {
        ends.set(open, ((match.indices as RegExpIndicesArray)[0] as [number, number])[1]);
      }
    }
  }
  return ends;
}

function indexLineCommentEnds(text: string): ReadonlyMap<number, number> {
  const ends = new Map<number, number>();
  let pending: number[] = [];
  for (const match of text.matchAll(/(?=\/\/)|\n/gu)) {
    if (match[0] === "\n") {
      for (const pos of pending) ends.set(pos, match.index + 1);
      pending = [];
    } else {
      pending.push(match.index);
    }
  }
  return ends;
}

function advanceRustTrivia(
  text: string,
  pos: number,
  blockEnds: ReadonlyMap<number, number>,
  lineEnds: ReadonlyMap<number, number>,
  memo: ReadonlyMap<number, number>,
): { finalPos: number; nextPos?: number } {
  const cached = memo.get(pos);
  if (cached !== undefined) return { finalPos: cached };
  RUST_WHITESPACE_RE.lastIndex = pos;
  const ws = RUST_WHITESPACE_RE.exec(text);
  const afterWs = ws ? ((ws.indices as RegExpIndicesArray)[0] as [number, number])[1] : pos;
  return { finalPos: afterWs, nextPos: blockEnds.get(afterWs) ?? lineEnds.get(afterWs) };
}

function skipRustTrivia(
  text: string,
  start: number,
  blockEnds: ReadonlyMap<number, number>,
  lineEnds: ReadonlyMap<number, number>,
  memo: Map<number, number>,
): number {
  const trail = [start];
  let step = advanceRustTrivia(text, start, blockEnds, lineEnds, memo);
  for (; step.nextPos; step = advanceRustTrivia(text, step.nextPos, blockEnds, lineEnds, memo)) {
    trail.push(step.nextPos);
  }
  for (const visited of trail) memo.set(visited, step.finalPos);
  return step.finalPos;
}

function findMutantsSkipLine(text: string): number | undefined {
  const blockEnds = indexBlockComments(text);
  const lineEnds = indexLineCommentEnds(text);
  const memo = new Map<number, number>();
  for (const match of text.matchAll(RUST_MUTANTS_IDENT_RE)) {
    const afterMutants = skipRustTrivia(text, match.index + match[0].length, blockEnds, lineEnds, memo);
    if (!text.startsWith("::", afterMutants)) continue;
    const afterColons = skipRustTrivia(text, afterMutants + 2, blockEnds, lineEnds, memo);
    RUST_SKIP_IDENT_RE.lastIndex = afterColons;
    if (RUST_SKIP_IDENT_RE.test(text)) {
      return text.slice(0, match.index).split("\n").length;
    }
  }
  return undefined;
}

export function scanInScopeRustForMutantsSkip(
  cwd: string,
  scope: readonly string[],
  candidateFiles: readonly string[],
): { ok: true } | { ok: false; file: string; line?: number; reason: string } {
  const rustFiles = candidateFiles.filter((file) => file.endsWith(".rs") && matchesAny(scope, file)).sort();
  for (const file of rustFiles) {
    const bytes = readDiskBytes(cwd, file);
    if (bytes === undefined) {
      return { ok: false, file, reason: `G6: cargo-mutants cannot read in-scope Rust file "${file}"` };
    }
    const line = findMutantsSkipLine(bytes.toString("utf8"));
    if (line !== undefined) {
      return {
        ok: false,
        file,
        line,
        reason: `G6: cargo-mutants refuses in-scope mutants::skip at ${file}:${line}`,
      };
    }
  }
  return { ok: true };
}

function scanTomlLine(rawLine: string): { line: string; unclosedMultiline?: '"""' | "'''" } {
  let quote: '"' | "'" | '"""' | "'''" | undefined;
  let skipUntil = 0;
  for (const [i, ch] of rawLine.split("").entries()) {
    if (i < skipUntil) continue;
    if (quote !== undefined) {
      if ((quote === '"' || quote === '"""') && ch === "\\") {
        skipUntil = i + 2;
      } else if (rawLine.startsWith(quote, i)) {
        if (quote.length === 3) {
          const ch = quote[0];
          skipUntil = i + 3 + (rawLine[i + 3] === ch ? (rawLine[i + 4] === ch ? 2 : 1) : 0);
        }
        quote = undefined;
      }
      continue;
    }
    if (ch === "#") return { line: rawLine.slice(0, i) };
    if (rawLine.startsWith('"""', i) || rawLine.startsWith("'''", i)) {
      quote = rawLine.slice(i, i + 3) as '"""' | "'''";
      skipUntil = i + 3;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    }
  }
  return {
    line: rawLine,
    unclosedMultiline: quote === '"""' || quote === "'''" ? quote : undefined,
  };
}

function normalizeMemberPattern(raw: string): string {
  return raw.replace(/^(?:\.\/)+/u, "").replace(/\/+$/u, "");
}

function extractQuotedStrings(raw: string): string[] {
  const out: string[] = [];
  for (const match of raw.matchAll(/"([^"]+)"|'([^']+)'/gu)) {
    out.push(normalizeMemberPattern((match[1] ?? match[2]) as string));
  }
  return out;
}

function unquoteTomlString(value: string): string | undefined {
  const quote = value[0];
  if ((quote === '"' || quote === "'") && value.endsWith(quote)) {
    return value.slice(1, -1);
  }
  return undefined;
}

function applyWorkspaceArray(
  target: { members?: string[]; exclude: string[] },
  key: "members" | "exclude",
  raw: string,
): void {
  const items = extractQuotedStrings(raw);
  if (key === "members") target.members = items;
  else target.exclude.push(...items);
}

function hasClosingTripleQuote(text: string, quote: '"""' | "'''"): boolean {
  if (quote === "'''") return text.includes("'''");
  for (const match of text.matchAll(/\\.|"""/gu)) {
    if (match[0] === '"""') return true;
  }
  return false;
}

function parseCargoManifest(rawText: string): ParsedCargoManifest {
  const state: ParsedCargoManifest = { hasWorkspace: false, exclude: [] };
  let section = "";
  let pending: { key: "members" | "exclude"; buffer: string } | undefined;
  let multilineQuote: '"""' | "'''" | undefined;
  for (const rawLine of rawText.split(/\r?\n/u)) {
    if (multilineQuote !== undefined) {
      if (hasClosingTripleQuote(rawLine, multilineQuote)) multilineQuote = undefined;
      continue;
    }
    const scanned = scanTomlLine(rawLine);
    if (scanned.unclosedMultiline !== undefined) {
      multilineQuote = scanned.unclosedMultiline;
      continue;
    }
    const line = scanned.line.trim();
    if (pending) {
      pending.buffer = `${pending.buffer} ${line}`;
      if (line.includes("]")) {
        applyWorkspaceArray(state, pending.key, pending.buffer);
        pending = undefined;
      }
      continue;
    }
    if (line.startsWith("[") && line.endsWith("]")) {
      section = line.slice(1, -1).trim();
      if (section === "workspace") state.hasWorkspace = true;
      continue;
    }
    const [rawKey, ...rest] = line.split("=");
    const key = (rawKey as string).trim();
    const value = rest.join("=").trim();
    if (section === "package" && key === "name") {
      const parsedName = unquoteTomlString(value);
      if (parsedName !== undefined) state.packageName = parsedName;
    } else if (section === "workspace" && (key === "members" || key === "exclude")) {
      if (value.includes("]")) applyWorkspaceArray(state, key, value);
      else pending = { key, buffer: value };
    }
  }
  return state;
}

function ancestorDirs(file: string): string[] {
  const dir = posix.dirname(file);
  if (dir === ".") return [""];
  const parts = dir.split("/");
  return [...parts.map((_, idx) => parts.slice(0, parts.length - idx).join("/")), ""];
}

function matchesCargoMember(patterns: readonly string[], pkgRelToWs: string): boolean {
  return matchesAny(
    patterns.map((pattern) => `/${pattern}`),
    `/${pkgRelToWs}`,
  );
}

function matchesCargoExclude(patterns: readonly string[], pkgRelToWs: string): boolean {
  return matchesAny(
    patterns.flatMap((pattern) => [`/${pattern}`, `/${pattern}/**`]),
    `/${pkgRelToWs}`,
  );
}

function validateWorkspaceMembership(
  wsManifest: ParsedCargoManifest,
  wsDir: string,
  pkgDir: string,
  packageName: string,
): string | undefined {
  const pkgRelToWs = posix.relative(wsDir, pkgDir);
  if (pkgRelToWs === "") return undefined;
  if (matchesCargoExclude(wsManifest.exclude, pkgRelToWs)) {
    return `G6: cargo-mutants package "${packageName}" at "${pkgRelToWs}" is excluded from Cargo workspace`;
  }
  if (wsManifest.members !== undefined && !matchesCargoMember(wsManifest.members, pkgRelToWs)) {
    return `G6: cargo-mutants package "${packageName}" at "${pkgRelToWs}" is not a Cargo workspace member`;
  }
  return undefined;
}

function resolveFileCargoLocation(
  cwd: string,
  file: string,
):
  | { ok: true; pkgDir: string; packageName: string; wsDir: string; wsManifest: ParsedCargoManifest }
  | { ok: false; reason: string } {
  let pkg: { dir: string; name: string; manifest: ParsedCargoManifest } | undefined;
  let ws: { dir: string; manifest: ParsedCargoManifest } | undefined;
  for (const dir of ancestorDirs(file)) {
    const manifestRel = dir === "" ? "Cargo.toml" : `${dir}/Cargo.toml`;
    const bytes = readDiskBytes(cwd, manifestRel);
    if (!bytes) continue;
    const manifest = parseCargoManifest(bytes.toString("utf8"));
    if (pkg === undefined && manifest.packageName !== undefined) {
      pkg = { dir, name: manifest.packageName, manifest };
    }
    if (manifest.hasWorkspace) {
      ws = { dir, manifest };
      break;
    }
  }
  if (!pkg || !/^[A-Za-z][A-Za-z0-9_-]*$/u.test(pkg.name)) {
    return { ok: false, reason: `G6: cargo-mutants could not resolve a Cargo.toml package for "${file}"` };
  }
  const effectiveWsDir = ws ? ws.dir : pkg.dir;
  const effectiveWsManifest = ws ? ws.manifest : pkg.manifest;
  const memberErr = validateWorkspaceMembership(effectiveWsManifest, effectiveWsDir, pkg.dir, pkg.name);
  if (memberErr) return { ok: false, reason: memberErr };
  return { ok: true, pkgDir: pkg.dir, packageName: pkg.name, wsDir: effectiveWsDir, wsManifest: effectiveWsManifest };
}

export function resolveCargoWorkspace(
  cwd: string,
  files: readonly string[],
): { ok: true; workspace: ResolvedCargoWorkspace } | { ok: false; reason: string } {
  const wsDirs = new Set<string>();
  const packages = new Set<string>();
  let isWorkspace = false;
  for (const file of files) {
    const resolved = resolveFileCargoLocation(cwd, file);
    if (!resolved.ok) return resolved;
    wsDirs.add(resolved.wsDir);
    packages.add(resolved.packageName);
    if (resolved.wsManifest.hasWorkspace) isWorkspace = true;
  }
  if (wsDirs.size !== 1) {
    return {
      ok: false,
      reason: `G6: cargo-mutants scope spans multiple Cargo workspaces: ${[...wsDirs].sort().join(", ")}`,
    };
  }
  const wsRelDir = [...wsDirs][0] as string;
  const wsCwd = join(cwd, wsRelDir);
  const wsRelFiles = [...new Set(files.map((file) => posix.relative(wsRelDir, file)))].sort();
  return {
    ok: true,
    workspace: {
      wsRelDir,
      wsCwd,
      isWorkspace,
      packages: [...packages].sort(),
      wsRelFiles,
    },
  };
}

type CargoMutantsCommand = Omit<Parameters<MutationEngineAdapter["runMeasured"]>[0], "run" | "outputPath">;

function runCargoMutants(command: CargoMutantsCommand): Promise<ToolRun> {
  const { cwd, argv, host, env, declaredEnv, timeoutMs } = command;
  return runTool(
    cwd,
    ["cargo", "mutants", ...argv],
    { host, env, declared: declaredEnv, repositoryCommand: true, sanitized: true },
    timeoutMs,
    CARGO_MUTANTS_MAX_BYTES,
  );
}

function classifyCargoMutantsListFailure(res: ExecResult): {
  ok: false;
  kind: MutationEngineFailureKind;
  reason: string;
} {
  if (res.error?.code === "ENOENT") {
    return { ok: false, kind: "missing-tool", reason: "G6: cargo is not installed" };
  }
  if (res.error?.code === "ETIMEDOUT") {
    return { ok: false, kind: "deadline-exceeded", reason: "G6: cargo-mutants --list timed out" };
  }
  return {
    ok: false,
    kind: "failed-command",
    reason: `G6: cargo-mutants --list --json failed (exit ${String(res.status)})`,
  };
}

async function writeChangedFilesDiff(params: {
  root: string;
  wsRelDir: string;
  files: readonly string[];
  baseSha: string;
  evaluatedSha: string;
  diffPath: string;
  env: Record<string, string | undefined>;
  host?: ExecHost;
  timeoutMs: number;
}): Promise<{ ok: true } | { ok: false; kind: MutationEngineFailureKind; reason: string }> {
  const gitEnv = sanitizeChildToolEnv(params.env);
  const mergeBase = await exec(
    ["git", "merge-base", params.baseSha, params.evaluatedSha],
    { cwd: params.root, env: gitEnv, timeoutMs: params.timeoutMs },
    params.host,
  );
  if (mergeBase.error?.code === "ETIMEDOUT") {
    return {
      ok: false,
      kind: "deadline-exceeded",
      reason: "G6: cargo-mutants git merge-base timed out",
    };
  }
  const diffBase =
    !mergeBase.error && mergeBase.status === 0 && nonEmptyText(mergeBase.stdout)
      ? mergeBase.stdout.trim()
      : params.baseSha;
  const diffArgs = [
    "git",
    "-c",
    "core.quotePath=false",
    "--literal-pathspecs",
    "diff",
    "--no-renames",
    "--no-ext-diff",
    "--no-textconv",
    "--no-color",
    "--src-prefix=a/",
    "--dst-prefix=b/",
    ...(params.wsRelDir !== "" ? [`--relative=${params.wsRelDir}`] : []),
    diffBase,
    params.evaluatedSha,
    "--",
    ...params.files,
  ];
  const diffRes = await exec(
    diffArgs,
    { cwd: params.root, env: gitEnv, timeoutMs: params.timeoutMs, maxBytes: CARGO_MUTANTS_MAX_BYTES },
    params.host,
  );
  if (diffRes.error?.code === "ETIMEDOUT") {
    return {
      ok: false,
      kind: "deadline-exceeded",
      reason: "G6: cargo-mutants git diff timed out",
    };
  }
  if (diffRes.error || diffRes.status !== 0) {
    return {
      ok: false,
      kind: "failed-command",
      reason: `G6: cargo-mutants failed to build unified diff for --in-diff`,
    };
  }
  writeFileSync(params.diffPath, diffRes.stdout, "utf8");
  return { ok: true };
}

function isPositiveInt(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) >= 1;
}

function parseCargoSpan(raw: unknown): MutantSpan | undefined {
  const span = asObject(raw);
  const start = asObject(span?.start);
  const end = asObject(span?.end);
  if (
    !start ||
    !end ||
    !isPositiveInt(start.line) ||
    !isPositiveInt(start.column) ||
    !isPositiveInt(end.line) ||
    !isPositiveInt(end.column)
  ) {
    return undefined;
  }
  if (end.line < start.line || (end.line === start.line && end.column < start.column)) {
    return undefined;
  }
  return {
    startLine: start.line,
    startColumn: start.column,
    endLine: end.line,
    endColumn: end.column,
  };
}

function parseCargoMutantObject(raw: unknown, wsRelDir: string): ParsedCargoMutant | undefined {
  const obj = asObject(raw);
  if (!obj) return undefined;
  const id = nonEmptyText(obj.name);
  const rawFile = obj.file;
  const genre = nonEmptyText(obj.genre);
  const replacement = obj.replacement;
  const span = parseCargoSpan(obj.span);
  if (!id || !isSafeRelativePath(rawFile) || !genre || typeof replacement !== "string" || !span) {
    return undefined;
  }
  const file = wsRelDir === "" ? rawFile : `${wsRelDir}/${rawFile}`;
  const populationKey = JSON.stringify([
    file,
    span.startLine,
    span.startColumn,
    span.endLine,
    span.endColumn,
    genre,
    replacement,
  ]);
  return {
    id,
    file,
    line: span.startLine,
    span,
    mutation: { genre, replacement },
    populationKey,
  };
}

type CargoMutantsListResult = EnginePreRunCountResult & { populationKeys?: string[] };

export function parseCargoMutantsListOutput(
  stdout: string,
  stderr: string,
  options: { isInDiff: boolean; workspaceRelDir?: string },
): CargoMutantsListResult {
  const wsRelDir = options.workspaceRelDir ?? "";
  if (stdout.trim() === "") {
    const hasNoMutantsInfo = stderr.split("\n").some((line) => /^INFO\s+No mutants to filter$/u.test(line.trim()));
    if (options.isInDiff && hasNoMutantsInfo) {
      return {
        ok: true,
        mode: "empty",
        expectedCount: 0,
        testableCount: 0,
        equivalentCount: 0,
        budgetCount: 0,
        reason: "cargo-mutants --in-diff selected 0 mutants (No mutants to filter)",
      };
    }
    return {
      ok: false,
      kind: "incomplete-report",
      reason: "G6: cargo-mutants --list --json exited 0 with unrecognized empty stdout",
    };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return {
      ok: false,
      kind: "incomplete-report",
      reason: "G6: cargo-mutants --list --json emitted malformed JSON",
    };
  }
  if (!Array.isArray(parsed)) {
    return {
      ok: false,
      kind: "incomplete-report",
      reason: "G6: cargo-mutants --list --json must emit a JSON array",
    };
  }
  if (parsed.length === 0) {
    return {
      ok: true,
      mode: "empty",
      expectedCount: 0,
      testableCount: 0,
      equivalentCount: 0,
      budgetCount: 0,
      reason: "cargo-mutants --list --json selected 0 mutants",
    };
  }
  const populationKeys: string[] = [];
  for (const item of parsed) {
    const mutant = parseCargoMutantObject(item, wsRelDir);
    if (!mutant) {
      return {
        ok: false,
        kind: "incomplete-report",
        reason: "G6: cargo-mutants --list --json contained a malformed mutant entry",
      };
    }
    populationKeys.push(mutant.populationKey);
  }
  populationKeys.sort();
  return {
    ok: true,
    mode: "measured",
    expectedCount: parsed.length,
    testableCount: parsed.length,
    equivalentCount: 0,
    budgetCount: parsed.length,
    populationKeys,
  };
}

function sameSortedKeys(expected: readonly string[], actual: readonly string[]): boolean {
  return expected.length === actual.length && expected.every((key, idx) => key === actual[idx]);
}

export function parseCargoMutantsOutcomes(
  rawText: string,
  options?: { workspaceRelDir?: string; expectedPopulationKeys?: readonly string[]; expectedVersion?: string },
): EngineReportResult {
  const wsRelDir = options?.workspaceRelDir ?? "";
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    return { ok: false, kind: "incomplete-report", reason: "G6: cargo-mutants outcomes.json is malformed JSON" };
  }
  const obj = asObject(parsed);
  const reportVersion = nonEmptyText(obj?.cargo_mutants_version);
  if (!obj || !Array.isArray(obj.outcomes) || typeof obj.total_mutants !== "number" || !reportVersion) {
    return {
      ok: false,
      kind: "incomplete-report",
      reason: "G6: cargo-mutants outcomes.json has invalid top-level fields",
    };
  }
  if (options?.expectedVersion !== undefined && reportVersion !== options.expectedVersion) {
    return {
      ok: false,
      kind: "incomplete-report",
      reason: `G6: cargo-mutants outcomes.json version ${reportVersion} does not match expected ${options.expectedVersion}`,
    };
  }
  const partial = !nonEmptyText(obj.end_time);
  let baselineSeen = false;
  let baselineFailed = false;
  const mutants: EngineMutantRecord[] = [];
  const actualKeys: string[] = [];
  for (const rawEntry of obj.outcomes) {
    const entry = asObject(rawEntry);
    const summary = nonEmptyText(entry?.summary);
    if (!entry || !summary) {
      return { ok: false, kind: "incomplete-report", reason: "G6: cargo-mutants outcomes.json entry missing summary" };
    }
    if (entry.scenario === "Baseline") {
      baselineSeen = true;
      if (summary !== "Success") baselineFailed = true;
      continue;
    }
    const scenarioObj = asObject(entry.scenario);
    if (!scenarioObj || !Object.hasOwn(scenarioObj, "Mutant")) {
      return { ok: false, kind: "incomplete-report", reason: "G6: cargo-mutants outcomes.json has unknown scenario" };
    }
    const parsedMutant = parseCargoMutantObject(scenarioObj.Mutant, wsRelDir);
    if (!parsedMutant) {
      return { ok: false, kind: "incomplete-report", reason: "G6: cargo-mutants outcomes.json has malformed mutant" };
    }
    mutants.push({
      id: parsedMutant.id,
      file: parsedMutant.file,
      line: parsedMutant.line,
      span: parsedMutant.span,
      rawOutcome: summary,
      mutation: parsedMutant.mutation,
    });
    actualKeys.push(parsedMutant.populationKey);
  }
  const controlPassed = baselineSeen && !baselineFailed;
  if (obj.total_mutants !== mutants.length) {
    return {
      ok: false,
      kind: "incomplete-report",
      reason: `G6: cargo-mutants outcomes.json total_mutants ${obj.total_mutants} does not match ${mutants.length} mutant outcomes`,
    };
  }
  if (controlPassed && !partial && options?.expectedPopulationKeys !== undefined) {
    actualKeys.sort();
    if (!sameSortedKeys(options.expectedPopulationKeys, actualKeys)) {
      return {
        ok: false,
        kind: "incomplete-report",
        reason: "G6: cargo-mutants outcomes.json population does not match --list --json",
      };
    }
  }
  return { ok: true, partial, controlPassed, mutants };
}

export function buildCargoMutantsFlags(params: {
  mode: "count" | "measure";
  runMode: EngineRunSpec["mode"];
  files: readonly string[];
  packages: readonly string[];
  isWorkspace: boolean;
  diffPath?: string;
  outputDir?: string;
}): string[] {
  const pkgFlags = params.packages.flatMap((pkg) => ["--package", pkg]);
  let selectionFlags: string[];
  if (params.runMode === "whole-scope") {
    selectionFlags = pkgFlags;
  } else if (params.runMode === "changed-lines") {
    selectionFlags = [...(params.isWorkspace ? pkgFlags : []), "--in-diff", params.diffPath as string];
  } else {
    selectionFlags = [...(params.isWorkspace ? pkgFlags : []), ...params.files.flatMap((file) => ["--file", file])];
  }
  if (params.mode === "count") {
    return ["--list", "--json", ...selectionFlags, "--no-config"];
  }
  return [...selectionFlags, "--no-config", "--output", params.outputDir as string];
}

function classifyCargoMutantsRunResult(
  result: ExecResult,
): { ok: true } | { ok: false; kind: MutationEngineFailureKind; reason: string } {
  if (result.error?.code === "ENOENT") {
    return { ok: false, kind: "missing-tool", reason: "G6: cargo is not installed" };
  }
  if (result.error?.code === "ETIMEDOUT") {
    return { ok: false, kind: "deadline-exceeded", reason: "G6: cargo-mutants timed out" };
  }
  if (result.error) {
    return { ok: false, kind: "failed-command", reason: `G6: cargo-mutants failed: ${result.error.message}` };
  }
  if (result.status === 0 || result.status === 2 || result.status === 3) {
    return { ok: true };
  }
  if (result.status === 4) {
    return { ok: false, kind: "failed-command", reason: "G6: cargo-mutants baseline failed (exit 4)" };
  }
  if (result.status === 5) {
    return { ok: false, kind: "failed-command", reason: "G6: cargo-mutants filter diff mismatch (exit 5)" };
  }
  if (result.status === 6) {
    return { ok: false, kind: "failed-command", reason: "G6: cargo-mutants filter diff invalid (exit 6)" };
  }
  return {
    ok: false,
    kind: "failed-command",
    reason: `G6: cargo-mutants failed (exit ${result.status === null ? `signal ${String(result.signal)}` : String(result.status)})`,
  };
}

export function createCargoMutantsAdapter(): MutationEngineAdapter {
  const preparedByRun = new WeakMap<EngineRunSpec, PreparedCargoRun>();
  const listedKeysByRun = new WeakMap<EngineRunSpec, readonly string[] | undefined>();
  let verifiedVersion: string | undefined;
  return {
    name: CARGO_MUTANTS_ENGINE_NAME,
    languages: ["rust"],
    canonicalLeg: "linux-arm64",
    selectionRule: CARGO_MUTANTS_SELECTION_RULE,
    builtInOmissions: CARGO_MUTANTS_BUILT_IN_OMISSIONS,
    optionsAllowlist: CARGO_MUTANTS_OPTIONS_ALLOWLIST,
    outcomeTable: CARGO_MUTANTS_OUTCOME_TABLE,
    reportRelativePath: "mutants.out/outcomes.json",
    readPin: ({ lockTools }) => nonEmptyText(lockTools[CARGO_MUTANTS_ENGINE_NAME]),
    readInstalledVersion: async (ctx) => {
      const result = await readCargoMutantsInstalledVersion(ctx);
      verifiedVersion = (result as { version?: string }).version;
      return result;
    },
    runControl: async ({ cwd, scope, candidateFiles }) => {
      const scan = scanInScopeRustForMutantsSkip(cwd, scope ?? [], candidateFiles ?? []);
      if (!scan.ok) {
        return { ok: false, kind: "policy-refusal", reason: scan.reason };
      }
      return { ok: true };
    },
    prepareRun: async ({ run, root, cwd, runDir, baseSha, evaluatedSha, env, host, timeoutMs }) => {
      const resolved = resolveCargoWorkspace(cwd, run.files);
      if (!resolved.ok) {
        return { ok: false, kind: "policy-refusal", reason: resolved.reason };
      }
      let diffPath: string | undefined;
      if (run.mode === "changed-lines") {
        diffPath = join(runDir, "changes.diff");
        const diffRes = await writeChangedFilesDiff({
          root,
          wsRelDir: resolved.workspace.wsRelDir,
          files: run.files,
          baseSha,
          evaluatedSha,
          diffPath,
          env,
          host,
          timeoutMs,
        });
        if (!diffRes.ok) return diffRes;
      }
      preparedByRun.set(run, { ...resolved.workspace, diffPath });
      return { ok: true, cwd: resolved.workspace.wsCwd };
    },
    buildRequiredFlags: ({ mode, run, outputDir }) => {
      const prepared = preparedByRun.get(run) as PreparedCargoRun;
      return buildCargoMutantsFlags({
        mode,
        runMode: run.mode,
        files: prepared.wsRelFiles,
        packages: prepared.packages,
        isWorkspace: prepared.isWorkspace,
        diffPath: prepared.diffPath,
        outputDir,
      });
    },
    runPreRunCount: async ({ run, ...command }) => {
      const res = await runCargoMutants(command);
      if (res.error || res.status !== 0) return explainFailure(classifyCargoMutantsListFailure(res), res);
      const prepared = preparedByRun.get(run) as PreparedCargoRun;
      const counted = parseCargoMutantsListOutput(res.stdout, res.stderr, {
        isInDiff: run.mode === "changed-lines",
        workspaceRelDir: prepared.wsRelDir,
      });
      listedKeysByRun.set(run, counted.populationKeys);
      return counted;
    },
    runMeasured: async (command) => {
      const res = await runCargoMutants(command);
      return explainFailure(classifyCargoMutantsRunResult(res), res);
    },
    parseReport: ({ outputPath, run }) => {
      const prepared = preparedByRun.get(run);
      let rawText: string;
      try {
        rawText = readFileSync(outputPath, "utf8");
      } catch {
        return {
          ok: false,
          kind: "incomplete-report",
          reason: `G6: cannot read cargo-mutants outcomes.json at ${outputPath}`,
        };
      }
      return parseCargoMutantsOutcomes(rawText, {
        workspaceRelDir: prepared?.wsRelDir,
        expectedPopulationKeys: listedKeysByRun.get(run),
        expectedVersion: verifiedVersion,
      });
    },
  };
}
