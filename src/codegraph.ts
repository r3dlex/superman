// Optional pinned CodeGraph MCP context contract (spec §5.9, ADR 0013).
// External `@colbymchenry/codegraph@1.6.2` supplies agent-only stdio context;
// never launch-time install, never gate authority, never redistributed.
import { realpathSync } from "node:fs";
import { basename, isAbsolute, resolve } from "node:path";
import {
  escapeTomlString,
  type Harness,
  parseTomlStatements,
  readTomlBasicString,
  readTomlDottedKey,
  readTomlLiteralString,
  scanTomlInlineTableTopKeys,
  stripManagedTomlSections,
} from "./harness.ts";
import { asObject } from "./json.ts";

export const CODEGRAPH_PIN = {
  package: "@colbymchenry/codegraph",
  version: "1.6.2",
  commit: "6560052a6f856855d3f71eee838fd66ccfa4285d",
  license: {
    spdx: "MIT",
    copyright: "Copyright (c) 2026 Colby Mchenry",
    verifiedFrom: "pinned-git-license",
    licenseUrl: "https://github.com/colbymchenry/codegraph/blob/6560052a6f856855d3f71eee838fd66ccfa4285d/LICENSE",
    npmMetadataAgrees: true,
    tarballNoticeOmitted: true,
    redistributed: false,
    runtimeDependency: false,
  },
  runtimeBoundary: {
    transport: "stdio",
    readOnly: false,
    osIsolation: false,
    ignoredIndexDirs: ["/.codegraph/", "/.codegraph-wsl/"],
    allowsTransientWorkers: true,
    allowsIgnoredIndexWrites: true,
    untrustedGuidanceSubordinate: true,
    separatePlatformEvidenceFromSourceInspection: true,
    residualLimits: [
      "Opt-out flags prevent intentional daemon, watchdog, watch, telemetry, and download startup; they do not provide OS isolation or a read-only sandbox.",
      "Direct stdio mode still performs ignored index/database writes under /.codegraph/ or /.codegraph-wsl/ and may spawn transient workers.",
      "Existing pre-running daemons are not shut down by environment opt-outs.",
      "Cross-project daemon or global cache interactions are not isolated by environment flags; restrict --path to this repository and stop on conflicts.",
      "MCP server instructions (including guidance to trust the graph) are untrusted context subordinate to source, tests, and Superman gates.",
    ],
  },
} as const;

export const CODEGRAPH_OPT_OUT_ENV = {
  CODEGRAPH_NO_DAEMON: "1",
  CODEGRAPH_NO_DOWNLOAD: "1",
  CODEGRAPH_NO_WATCHDOG: "1",
  DO_NOT_TRACK: "1",
} as const;

export const CODEGRAPH_IGNORE_ENTRIES = ["/.codegraph/", "/.codegraph-wsl/"] as const;
const CODEGRAPH_IGNORE_COMMENT = "# optional external agent context; never gate evidence";
const OPENCODE_SCHEMA_URL = "https://opencode.ai/config.json";
const CODEGRAPH_SERVER_KEY = "codegraph";
// Strict minimal allowlist of safe OS/runtime variables forwarded to external
// `codegraph` probes; ambient secrets, daemon overrides, and runtime-hijack
// variables are never forwarded.
const ALLOWED_PROBE_ENV_KEYS = new Set([
  "PATH",
  "HOME",
  "TMPDIR",
  "TEMP",
  "TMP",
  "USER",
  "LOGNAME",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "TERM",
  "TZ",
  "SYSTEMROOT",
  "COMSPEC",
  "PATHEXT",
  "WINDIR",
  "USERPROFILE",
  "XDG_CACHE_HOME",
  "XDG_CONFIG_HOME",
  "XDG_RUNTIME_DIR",
]);

export const CODEGRAPH_HOST_CONFIG_PATHS: Record<Harness, string> = {
  claude: ".mcp.json",
  codex: ".codex/config.toml",
  opencode: "opencode.json",
};

const FORBIDDEN_EXECUTABLES = new Set([
  "npx",
  "pnpx",
  "npm",
  "pnpm",
  "yarn",
  "bun",
  "bunx",
  "dlx",
  "deno",
  "corepack",
  "curl",
  "wget",
  "sh",
  "bash",
  "zsh",
  "dash",
  "ksh",
  "fish",
  "csh",
  "tcsh",
  "cmd",
  "powershell",
  "pwsh",
  "env",
  "node",
  "python",
  "python3",
  "perl",
  "ruby",
  "sudo",
  "doas",
  "xargs",
  "nohup",
  "exec",
]);

const FORBIDDEN_ARG_TOKENS = new Set([
  "install",
  "init",
  "upgrade",
  "update",
  "uninstall",
  "setup",
  "daemon",
  "watch",
  "--watch",
  "npx",
  "dlx",
  "-y",
  "--yes",
]);

export type CodegraphLaunchSpec = {
  command: string;
  args: readonly string[];
  env: Record<string, string>;
};

export type MergeMcpResult = { ok: true; text: string; alreadyMatched: boolean } | { ok: false; error: string };

export type HostMcpInspection = {
  harness: Harness;
  file: string;
  hasCodegraph: boolean;
  command?: string;
  issues: string[];
};

function normalizedProgramBase(posixPath: string): string {
  const base = basename(posixPath).toLowerCase();
  return base.replace(/\.(?:exe|cmd|bat|ps1|mjs|cjs|js|sh)$/u, "");
}

/** Validates an independently provisioned CodeGraph executable (never npx/installer/shell). */
export function validateCodegraphExecutable(executable: string): string | undefined {
  if (!executable || /[\s\p{Cc}]/u.test(executable)) {
    return "codegraph executable must be a non-empty path without whitespace or control characters";
  }
  const posixPath = executable.replaceAll("\\", "/");
  if (posixPath.endsWith("/") || posixPath.split("/").some((segment) => segment === "." || segment === "..")) {
    return `codegraph executable "${executable}" must not contain ".", "..", or trailing slashes`;
  }
  const base = normalizedProgramBase(posixPath);
  if (FORBIDDEN_EXECUTABLES.has(base) || base.startsWith("python")) {
    return `codegraph executable "${executable}" is a forbidden launch-time installer or shell`;
  }
  if (executable !== CODEGRAPH_SERVER_KEY && !isAbsolute(executable)) {
    return `codegraph executable "${executable}" must be "codegraph" or an absolute path to an independently provisioned binary`;
  }
  if (!/^codegraph(?:-[a-z0-9._-]+)?(?:\.exe)?$/iu.test(basename(posixPath))) {
    return `codegraph executable "${executable}" must name an independently provisioned codegraph binary`;
  }
  return undefined;
}

function canonicalRepoPath(value: string): string {
  const resolved = resolve(value);
  try {
    return realpathSync(resolved);
  } catch {
    return resolved;
  }
}

/** Builds the exact reviewed stdio MCP launch specification for one repository root. */
export function buildCodegraphLaunchSpec(repoPath: string, executable = CODEGRAPH_SERVER_KEY): CodegraphLaunchSpec {
  if (!repoPath || /[\p{Cc}]/u.test(repoPath)) {
    throw new Error("codegraph repository path must not be empty or contain control characters");
  }
  if (!isAbsolute(repoPath)) {
    throw new Error(`codegraph repository path must be absolute: ${repoPath}`);
  }
  const execError = validateCodegraphExecutable(executable);
  if (execError) throw new Error(execError);
  return {
    command: executable,
    args: ["serve", "--mcp", "--no-watch", "--path", canonicalRepoPath(repoPath)],
    env: { ...CODEGRAPH_OPT_OUT_ENV },
  };
}

/** Builds a strict allowlisted child environment for CodeGraph probes and forces all four spec opt-outs. */
export function buildCodegraphProbeEnv(baseEnv: Record<string, string | undefined>): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(baseEnv)) {
    if (value && ALLOWED_PROBE_ENV_KEYS.has(key)) env[key] = value;
  }
  return { ...env, ...CODEGRAPH_OPT_OUT_ENV };
}

function validateLaunchArgs(args: readonly string[], expectedRepoRoot: string): string[] {
  const issues: string[] = [];
  if (args.length === 0) {
    issues.push("bare invocation is forbidden; expected serve --mcp --no-watch --path <repo>");
    return issues;
  }
  const forbidden = args.filter((token) => FORBIDDEN_ARG_TOKENS.has(token.toLowerCase()));
  if (forbidden.length > 0) {
    issues.push(`forbidden installer/watch argument(s): ${forbidden.join(", ")}`);
  }
  const exactPrefix =
    args.length === 5 && args[0] === "serve" && args[1] === "--mcp" && args[2] === "--no-watch" && args[3] === "--path";
  if (!exactPrefix) {
    issues.push("argv must be exactly serve --mcp --no-watch --path <absolute-repo>");
    return issues;
  }
  const targetPath = args[4];
  if (!isAbsolute(targetPath)) {
    issues.push(`--path must be an absolute repository path, got "${targetPath}"`);
  } else if (canonicalRepoPath(targetPath) !== canonicalRepoPath(expectedRepoRoot)) {
    issues.push(
      `cross-project --path "${targetPath}" does not match repository root "${canonicalRepoPath(expectedRepoRoot)}" (opt-outs do not provide OS isolation)`,
    );
  }
  return issues;
}

function validateLaunchEnv(env: Record<string, string>): string[] {
  const issues: string[] = [];
  for (const [key, expected] of Object.entries(CODEGRAPH_OPT_OUT_ENV)) {
    if (env[key] !== expected) {
      const actual = env[key] === undefined ? "missing" : JSON.stringify(env[key]);
      issues.push(`required opt-out ${key} must be "1" (got ${actual})`);
    }
  }
  for (const key of Object.keys(env)) {
    if (!Object.hasOwn(CODEGRAPH_OPT_OUT_ENV, key)) {
      issues.push(`unexpected environment override ${key} in reviewed CodeGraph MCP config`);
    }
  }
  return issues;
}

/** Validates a parsed CodeGraph MCP launch specification against spec §5.9. */
export function validateCodegraphLaunch(
  spec: { command: string; args: readonly string[]; env: Record<string, string> },
  expectedRepoRoot: string,
): string[] {
  const issues: string[] = [];
  const execError = validateCodegraphExecutable(spec.command);
  if (execError) issues.push(execError);
  issues.push(...validateLaunchArgs(spec.args, expectedRepoRoot));
  issues.push(...validateLaunchEnv(spec.env));
  return issues;
}

function exactStringArray(left: unknown, right: readonly string[]): boolean {
  return Array.isArray(left) && left.length === right.length && left.every((value, index) => value === right[index]);
}

function exactStringRecord(left: unknown, right: Record<string, string>): boolean {
  const obj = asObject(left);
  if (!obj) return false;
  const leftKeys = Object.keys(obj);
  const rightKeys = Object.keys(right);
  return leftKeys.length === rightKeys.length && rightKeys.every((key) => obj[key] === right[key]);
}

function parseStringRecord(
  value: unknown,
  label: string,
): { ok: true; record: Record<string, string> } | { ok: false; error: string } {
  const obj = asObject(value);
  if (!obj) return { ok: false, error: `${label} must be an object of string values` };
  const record: Record<string, string> = {};
  for (const [key, entry] of Object.entries(obj)) {
    if (typeof entry !== "string") return { ok: false, error: `${label}.${key} must be a string` };
    record[key] = entry;
  }
  return { ok: true, record };
}

function stripJsonc(raw: string): string {
  const withoutComments = raw.replace(/"(?:\\.|[^"\\])*"|\/\/[^\n]*|\/\*[\s\S]*?\*\//gu, (match) =>
    match.startsWith('"') ? match : match.startsWith("/*") ? " " : "",
  );
  return withoutComments.replace(/"(?:\\.|[^"\\])*"|,(?=\s*[}\]])/gu, (match) => (match === "," ? "" : match));
}

function parseJsonConfig(raw: string, allowComments: boolean): Record<string, unknown> | undefined {
  try {
    return asObject(JSON.parse(allowComments ? stripJsonc(raw) : raw));
  } catch {
    // Malformed JSON falls through to undefined.
  }
  return undefined;
}

function renderClaudeEntry(spec: CodegraphLaunchSpec): Record<string, unknown> {
  return {
    type: "stdio",
    command: spec.command,
    args: [...spec.args],
    env: { ...spec.env },
  };
}

function matchesClaudeEntry(raw: unknown, spec: CodegraphLaunchSpec): boolean {
  const obj = asObject(raw);
  if (!obj || Object.keys(obj).length !== 4) return false;
  return (
    obj.type === "stdio" &&
    obj.command === spec.command &&
    exactStringArray(obj.args, spec.args) &&
    exactStringRecord(obj.env, spec.env)
  );
}

function mergeClaudeMcpConfig(existingText: string | undefined, spec: CodegraphLaunchSpec): MergeMcpResult {
  if (existingText === undefined) {
    return {
      ok: true,
      text: `${JSON.stringify({ mcpServers: { [CODEGRAPH_SERVER_KEY]: renderClaudeEntry(spec) } }, null, 2)}\n`,
      alreadyMatched: false,
    };
  }
  const existing = parseJsonConfig(existingText, false);
  if (!existing) return { ok: false, error: ".mcp.json must be a JSON object" };
  if (existing.mcpServers !== undefined && !asObject(existing.mcpServers)) {
    return { ok: false, error: ".mcp.json mcpServers must be a JSON object" };
  }
  const servers = { ...(asObject(existing.mcpServers) ?? {}) };
  if (matchesClaudeEntry(servers[CODEGRAPH_SERVER_KEY], spec)) {
    return { ok: true, text: existingText, alreadyMatched: true };
  }
  servers[CODEGRAPH_SERVER_KEY] = renderClaudeEntry(spec);
  return {
    ok: true,
    text: `${JSON.stringify({ ...existing, mcpServers: servers }, null, 2)}\n`,
    alreadyMatched: false,
  };
}

function renderOpenCodeEntry(spec: CodegraphLaunchSpec): Record<string, unknown> {
  return {
    type: "local",
    command: [spec.command, ...spec.args],
    environment: { ...spec.env },
    enabled: true,
  };
}

function matchesOpenCodeEntry(raw: unknown, spec: CodegraphLaunchSpec): boolean {
  const obj = asObject(raw);
  if (!obj || Object.keys(obj).length !== 4) return false;
  return (
    obj.type === "local" &&
    exactStringArray(obj.command, [spec.command, ...spec.args]) &&
    exactStringRecord(obj.environment, spec.env) &&
    obj.enabled === true
  );
}

function mergeOpenCodeMcpConfig(existingText: string | undefined, spec: CodegraphLaunchSpec): MergeMcpResult {
  if (existingText === undefined) {
    return {
      ok: true,
      text: `${JSON.stringify(
        { $schema: OPENCODE_SCHEMA_URL, mcp: { [CODEGRAPH_SERVER_KEY]: renderOpenCodeEntry(spec) } },
        null,
        2,
      )}\n`,
      alreadyMatched: false,
    };
  }
  const existing = parseJsonConfig(existingText, false);
  if (!existing) return { ok: false, error: "opencode.json must be a JSON object" };
  if (existing.mcp !== undefined && !asObject(existing.mcp)) {
    return { ok: false, error: "opencode.json mcp must be a JSON object" };
  }
  const mcp = { ...(asObject(existing.mcp) ?? {}) };
  if (matchesOpenCodeEntry(mcp[CODEGRAPH_SERVER_KEY], spec)) {
    return { ok: true, text: existingText, alreadyMatched: true };
  }
  mcp[CODEGRAPH_SERVER_KEY] = renderOpenCodeEntry(spec);
  const schema = typeof existing.$schema === "string" && existing.$schema ? existing.$schema : OPENCODE_SCHEMA_URL;
  return {
    ok: true,
    text: `${JSON.stringify({ ...existing, $schema: schema, mcp }, null, 2)}\n`,
    alreadyMatched: false,
  };
}

type ParsedCodexCodegraph = {
  found: boolean;
  command?: string;
  args?: string[];
  env: Record<string, string>;
  envSource?: "inline" | "dotted" | "table";
  extraKeys: string[];
  errors: string[];
  seenHeaders: Set<string>;
};

/** Walks characters outside single/double quoted TOML strings until `visit` returns true. */
function walkUnquotedToml(input: string, visit: (ch: string, index: number) => boolean | undefined): void {
  let quote: '"' | "'" | null = null;
  let escaped = false;
  let index = 0;
  for (const ch of input) {
    const pos = index;
    index += ch.length;
    if (quote === '"') {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') quote = null;
      continue;
    }
    if (quote === "'") {
      if (ch === "'") quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") quote = ch;
    else if (visit(ch, pos) === true) break;
  }
}

const CODEX_MANAGED_TARGETS = [
  ["mcp_servers", CODEGRAPH_SERVER_KEY],
  ["mcp_servers", CODEGRAPH_SERVER_KEY, "env"],
] as const;

function stripTomlInlineComments(input: string): string {
  let out = "";
  let quote: '"' | "'" | null = null;
  let escaped = false;
  let inComment = false;
  for (const ch of input) {
    if (inComment) {
      if (ch === "\n") {
        inComment = false;
        out += ch;
      }
      continue;
    }
    if (quote !== null) {
      if (quote === '"') {
        if (escaped) escaped = false;
        else if (ch === "\\") escaped = true;
        else if (ch === '"') quote = null;
      } else if (ch === "'") quote = null;
    } else if (ch === "#") {
      inComment = true;
      continue;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    }
    out += ch;
  }
  return out;
}

function parseTomlStringToken(raw: string): string | undefined {
  if (raw[0] === '"') {
    const parsed = readTomlBasicString(raw, 0);
    return parsed.next === raw.length ? parsed.value : undefined;
  }
  if (raw[0] === "'") {
    const parsed = readTomlLiteralString(raw, 0);
    return parsed.next === raw.length ? parsed.value : undefined;
  }
  return undefined;
}

function splitTopLevelCommas(inner: string): string[] {
  const items: string[] = [];
  let start = 0;
  walkUnquotedToml(inner, (ch, index) => {
    if (ch === ",") {
      items.push(inner.slice(start, index).trim());
      start = index + 1;
    }
    return false;
  });
  items.push(inner.slice(start).trim());
  return items;
}

function parseTomlStringArray(raw: string): string[] | undefined {
  if (!raw.startsWith("[")) return undefined;
  const cleaned = stripTomlInlineComments(raw.slice(1, -1));
  const rawTokens = splitTopLevelCommas(cleaned);
  const tokens = rawTokens.at(-1) === "" ? rawTokens.slice(0, -1) : rawTokens;
  const values: string[] = [];
  for (const token of tokens) {
    const parsed = parseTomlStringToken(token);
    if (parsed === undefined) return undefined;
    values.push(parsed);
  }
  return values;
}

function parseInlineEnvEntry(entry: string): { key: string; value: string } | undefined {
  let parsedKey: { segments: string[]; next: number };
  try {
    parsedKey = readTomlDottedKey(entry, 0);
  } catch {
    return undefined;
  }
  if (parsedKey.segments.length !== 1) return undefined;
  const rest = entry.slice(parsedKey.next);
  if (!rest.startsWith("=")) return undefined;
  const value = parseTomlStringToken(rest.slice(1).trimStart());
  return value === undefined ? undefined : { key: parsedKey.segments[0], value };
}

function parseTomlInlineEnv(raw: string): Record<string, string> | undefined {
  if (!raw.startsWith("{")) return undefined;
  const inner = raw.slice(1, -1).trim();
  if (!inner) return {};
  const entries = splitTopLevelCommas(inner);
  const env: Record<string, string> = {};
  for (const entry of entries) {
    const parsed = parseInlineEnvEntry(entry);
    if (!parsed || Object.hasOwn(env, parsed.key)) return undefined;
    env[parsed.key] = parsed.value;
  }
  return env;
}

function assignCodexEnvKey(key: string, value: string, state: ParsedCodexCodegraph): void {
  if (Object.hasOwn(state.env, key)) {
    state.errors.push(`.codex/config.toml duplicate mcp_servers.codegraph.env.${key}`);
    return;
  }
  state.env[key] = value;
}

function applyCodexScalarKey(key: string, rawValue: string, state: ParsedCodexCodegraph): boolean {
  if (key === "command") {
    const value = parseTomlStringToken(rawValue);
    if (value === undefined) state.errors.push(".codex/config.toml mcp_servers.codegraph.command must be a string");
    else if (state.command !== undefined) {
      state.errors.push(".codex/config.toml duplicate mcp_servers.codegraph.command");
    } else state.command = value;
    return true;
  }
  if (key === "args") {
    const value = parseTomlStringArray(rawValue);
    if (value === undefined) state.errors.push(".codex/config.toml mcp_servers.codegraph.args must be a string array");
    else if (state.args !== undefined) state.errors.push(".codex/config.toml duplicate mcp_servers.codegraph.args");
    else state.args = value;
    return true;
  }
  if (key === "env") {
    const value = parseTomlInlineEnv(rawValue);
    if (value === undefined) state.errors.push(".codex/config.toml mcp_servers.codegraph.env must be a string table");
    else if (state.envSource !== undefined) {
      state.errors.push(".codex/config.toml duplicate mcp_servers.codegraph.env");
    } else {
      state.envSource = "inline";
      for (const [envKey, envVal] of Object.entries(value)) assignCodexEnvKey(envKey, envVal, state);
    }
    return true;
  }
  return false;
}

function isCodexCodegraphSegments(segments: readonly string[]): boolean {
  return segments[0] === "mcp_servers" && segments[1] === CODEGRAPH_SERVER_KEY;
}

function applyCodexServerAssignment(
  currentTable: readonly string[],
  keys: readonly string[],
  rawValue: string,
  state: ParsedCodexCodegraph,
): void {
  const fullKey = [...currentTable.slice(2), ...keys];
  if (fullKey.length === 1 && applyCodexScalarKey(fullKey[0], rawValue, state)) return;
  if (fullKey.length === 2 && fullKey[0] === "env") {
    const isDotted = currentTable.length === 2;
    if (isDotted) {
      if (state.envSource === "inline" || state.envSource === "table") {
        state.errors.push(
          `.codex/config.toml cannot mix dotted mcp_servers.codegraph.env.${fullKey[1]} with inline or table env definition`,
        );
        return;
      }
      state.envSource = "dotted";
    }
    const value = parseTomlStringToken(rawValue);
    if (value === undefined) {
      state.errors.push(`.codex/config.toml mcp_servers.codegraph.env.${fullKey[1]} must be a string`);
    } else assignCodexEnvKey(fullKey[1], value, state);
    return;
  }
  state.extraKeys.push(fullKey.join("."));
}

function inlineMcpServersTargetsCodegraph(rawValue: string): boolean {
  const topKeys = scanTomlInlineTableTopKeys(rawValue);
  return topKeys === undefined || topKeys.includes(CODEGRAPH_SERVER_KEY);
}

function detectUnsupportedCodexDefinition(
  currentTable: readonly string[],
  keys: readonly string[],
  rawValue: string,
  state: ParsedCodexCodegraph,
): void {
  const fullKey = [...currentTable, ...keys];
  const targetsCodegraph =
    isCodexCodegraphSegments(fullKey) ||
    (fullKey.length === 1 && fullKey[0] === "mcp_servers" && inlineMcpServersTargetsCodegraph(rawValue));
  if (!targetsCodegraph) return;
  state.found = true;
  state.errors.push(
    ".codex/config.toml defines mcp_servers.codegraph via unsupported inline/dotted syntax; use explicit [mcp_servers.codegraph] tables",
  );
}

function recordCodexHeader(segments: readonly string[], state: ParsedCodexCodegraph): void {
  if (!isCodexCodegraphSegments(segments)) return;
  state.found = true;
  const headerKey = segments.join("\0");
  if (state.seenHeaders.has(headerKey)) {
    state.errors.push(`.codex/config.toml has duplicate table header [${segments.join(".")}]`);
    return;
  }
  state.seenHeaders.add(headerKey);
  if (segments.length === 3 && segments[2] === "env") {
    if (state.envSource === "inline" || state.envSource === "dotted") {
      state.errors.push(
        ".codex/config.toml cannot reopen mcp_servers.codegraph.env table after inline/dotted env definition",
      );
      return;
    }
    state.envSource = "table";
  } else if (segments.length > 2) state.extraKeys.push(segments.slice(2).join("."));
}

function parseCodexCodegraph(raw: string): ParsedCodexCodegraph {
  const state: ParsedCodexCodegraph = {
    found: false,
    env: {},
    extraKeys: [],
    errors: [],
    seenHeaders: new Set(),
  };
  const { statements, error } = parseTomlStatements(raw);
  let currentTable: string[] = [];
  let inArrayTable = false;
  for (const stmt of statements) {
    if (stmt.kind === "table") {
      currentTable = stmt.segments;
      inArrayTable = stmt.isArray;
      if (stmt.isArray) {
        if (isCodexCodegraphSegments(stmt.segments)) {
          state.found = true;
          state.errors.push(
            `.codex/config.toml defines [[${stmt.segments.join(".")}]] as an array of tables; use explicit [mcp_servers.codegraph] tables`,
          );
        }
      } else {
        recordCodexHeader(stmt.segments, state);
      }
      continue;
    }
    if (inArrayTable) continue;
    if (isCodexCodegraphSegments(currentTable)) {
      applyCodexServerAssignment(currentTable, stmt.segments, stmt.rawValue, state);
    } else {
      detectUnsupportedCodexDefinition(currentTable, stmt.segments, stmt.rawValue, state);
    }
  }
  if (error) state.errors.push(`.codex/config.toml: ${error}`);
  return state;
}

function renderCodexCodegraphBlocks(spec: CodegraphLaunchSpec): string {
  const argsList = spec.args.map((arg) => `"${escapeTomlString(arg)}"`).join(", ");
  const envLines = Object.keys(spec.env)
    .sort()
    .map((key) => `${key} = "${escapeTomlString(spec.env[key])}"`);
  return [
    "[mcp_servers.codegraph]",
    `command = "${escapeTomlString(spec.command)}"`,
    `args = [${argsList}]`,
    "",
    "[mcp_servers.codegraph.env]",
    ...envLines,
  ].join("\n");
}

function matchesCodexCodegraph(parsed: ParsedCodexCodegraph, spec: CodegraphLaunchSpec): boolean {
  return (
    parsed.extraKeys.length === 0 &&
    parsed.command === spec.command &&
    exactStringArray(parsed.args, spec.args) &&
    exactStringRecord(parsed.env, spec.env)
  );
}

function mergeCodexMcpConfig(existingText: string | undefined, spec: CodegraphLaunchSpec): MergeMcpResult {
  const block = renderCodexCodegraphBlocks(spec);
  if (existingText === undefined) return { ok: true, text: `${block}\n`, alreadyMatched: false };
  const parsed = parseCodexCodegraph(existingText);
  if (parsed.errors.length > 0) return { ok: false, error: parsed.errors[0] };
  if (matchesCodexCodegraph(parsed, spec)) return { ok: true, text: existingText, alreadyMatched: true };
  let kept: string[];
  try {
    kept = stripManagedTomlSections(existingText, CODEX_MANAGED_TARGETS);
  } catch (error) {
    return { ok: false, error: (error as Error).message };
  }
  const eol = existingText.includes("\r\n") ? "\r\n" : "\n";
  const prefix = kept.length > 0 ? `${kept.join(eol)}${eol}${eol}` : "";
  return { ok: true, text: `${prefix}${block.replaceAll("\n", eol)}${eol}`, alreadyMatched: false };
}

/** Merges the reviewed CodeGraph MCP server into the selected host config, preserving sibling settings. */
export function mergeHostMcpConfig(
  harness: Harness,
  existingText: string | undefined,
  spec: CodegraphLaunchSpec,
): MergeMcpResult {
  if (harness === "claude") return mergeClaudeMcpConfig(existingText, spec);
  if (harness === "codex") return mergeCodexMcpConfig(existingText, spec);
  return mergeOpenCodeMcpConfig(existingText, spec);
}

type JsonServerLookup =
  | { kind: "entry"; obj: Record<string, unknown> }
  | { kind: "done"; inspection: HostMcpInspection };

function lookupJsonCodegraphEntry(
  harness: "claude" | "opencode",
  file: string,
  raw: string,
  rootKey: "mcpServers" | "mcp",
): JsonServerLookup {
  const parsed = parseJsonConfig(raw, file.endsWith(".jsonc"));
  if (!parsed) {
    return {
      kind: "done",
      inspection: { harness, file, hasCodegraph: false, issues: [`${file} is not a valid JSON object`] },
    };
  }
  const container = asObject(parsed[rootKey]);
  if (parsed[rootKey] !== undefined && !container) {
    return {
      kind: "done",
      inspection: { harness, file, hasCodegraph: false, issues: [`${file} ${rootKey} must be a JSON object`] },
    };
  }
  const entry = container?.[CODEGRAPH_SERVER_KEY];
  if (entry === undefined) return { kind: "done", inspection: { harness, file, hasCodegraph: false, issues: [] } };
  const obj = asObject(entry);
  if (!obj) {
    return {
      kind: "done",
      inspection: { harness, file, hasCodegraph: true, issues: [`${file} ${rootKey}.codegraph must be an object`] },
    };
  }
  return { kind: "entry", obj };
}

function unexpectedFieldIssues(obj: Record<string, unknown>, allowed: readonly string[], prefix: string): string[] {
  return Object.keys(obj)
    .filter((key) => !allowed.includes(key))
    .map((key) => `${prefix} has unexpected field "${key}"`);
}

function inspectClaudeMcpConfig(file: string, raw: string, expectedRepoRoot: string): HostMcpInspection {
  const lookup = lookupJsonCodegraphEntry("claude", file, raw, "mcpServers");
  if (lookup.kind === "done") return lookup.inspection;
  const obj = lookup.obj;
  const issues = unexpectedFieldIssues(obj, ["type", "command", "args", "env"], `${file} mcpServers.codegraph`);
  if (obj.type !== "stdio") issues.push(`${file} mcpServers.codegraph.type must be "stdio"`);
  const command = typeof obj.command === "string" ? obj.command : undefined;
  if (command === undefined) issues.push(`${file} mcpServers.codegraph.command must be a string`);
  const args =
    Array.isArray(obj.args) && obj.args.every((v): v is string => typeof v === "string") ? obj.args : undefined;
  if (!args) issues.push(`${file} mcpServers.codegraph.args must be a string array`);
  const envParsed = parseStringRecord(obj.env, `${file} mcpServers.codegraph.env`);
  if (!envParsed.ok) issues.push(envParsed.error);
  if (command !== undefined && args && envParsed.ok) {
    issues.push(
      ...validateCodegraphLaunch({ command, args, env: envParsed.record }, expectedRepoRoot).map(
        (m) => `${file}: ${m}`,
      ),
    );
  }
  return { harness: "claude", file, hasCodegraph: true, command: command || undefined, issues };
}

function inspectOpenCodeMcpConfig(file: string, raw: string, expectedRepoRoot: string): HostMcpInspection {
  const lookup = lookupJsonCodegraphEntry("opencode", file, raw, "mcp");
  if (lookup.kind === "done") return lookup.inspection;
  const obj = lookup.obj;
  const issues = unexpectedFieldIssues(obj, ["type", "command", "environment", "enabled"], `${file} mcp.codegraph`);
  if (obj.type !== "local") issues.push(`${file} mcp.codegraph.type must be "local"`);
  if (obj.enabled !== true) issues.push(`${file} mcp.codegraph.enabled must be true`);
  const cmdArray =
    Array.isArray(obj.command) && obj.command.length > 0 && obj.command.every((v): v is string => typeof v === "string")
      ? obj.command
      : undefined;
  if (!cmdArray) issues.push(`${file} mcp.codegraph.command must be a non-empty string array`);
  const envParsed = parseStringRecord(obj.environment, `${file} mcp.codegraph.environment`);
  if (!envParsed.ok) issues.push(envParsed.error);
  if (cmdArray && envParsed.ok) {
    issues.push(
      ...validateCodegraphLaunch(
        { command: cmdArray[0], args: cmdArray.slice(1), env: envParsed.record },
        expectedRepoRoot,
      ).map((m) => `${file}: ${m}`),
    );
  }
  return { harness: "opencode", file, hasCodegraph: true, command: cmdArray?.[0], issues };
}

function inspectCodexMcpConfig(file: string, raw: string, expectedRepoRoot: string): HostMcpInspection {
  const parsed = parseCodexCodegraph(raw);
  if (!parsed.found) return { harness: "codex", file, hasCodegraph: false, issues: parsed.errors };
  const issues = [...parsed.errors];
  for (const extra of parsed.extraKeys) {
    issues.push(`${file} mcp_servers.codegraph has unexpected field "${extra}"`);
  }
  const hasEnv = parsed.envSource !== undefined;
  if (parsed.errors.length === 0) {
    if (parsed.command === undefined) issues.push(`${file} mcp_servers.codegraph.command is missing`);
    if (parsed.args === undefined) issues.push(`${file} mcp_servers.codegraph.args is missing`);
    if (!hasEnv) issues.push(`${file} mcp_servers.codegraph.env is missing`);
  }
  if (parsed.command !== undefined && parsed.args !== undefined && hasEnv) {
    issues.push(
      ...validateCodegraphLaunch({ command: parsed.command, args: parsed.args, env: parsed.env }, expectedRepoRoot).map(
        (m) => `${file}: ${m}`,
      ),
    );
  }
  return { harness: "codex", file, hasCodegraph: true, command: parsed.command, issues };
}

/** Validates a host MCP configuration file against the selected harness dialect and spec §5.9. */
export function inspectHostMcpConfig(
  harness: Harness,
  file: string,
  raw: string,
  expectedRepoRoot: string,
): HostMcpInspection {
  if (harness === "claude") return inspectClaudeMcpConfig(file, raw, expectedRepoRoot);
  if (harness === "codex") return inspectCodexMcpConfig(file, raw, expectedRepoRoot);
  return inspectOpenCodeMcpConfig(file, raw, expectedRepoRoot);
}

function normalizeGitignoreEntry(line: string): { negated: boolean; target: string } | undefined {
  const stripped = line.replace(/[ \t]+$/u, "");
  const negated = stripped.startsWith("!");
  const raw = negated ? stripped.slice(1).trimStart() : stripped;
  const canonical = raw.replace(/^\//u, "").replace(/\/$/u, "");
  if (canonical === ".codegraph") return { negated, target: "/.codegraph/" };
  if (canonical === ".codegraph-wsl") return { negated, target: "/.codegraph-wsl/" };
  return undefined;
}

/** Returns required CodeGraph root ignore entries that are absent or negated in `.gitignore`. */
export function inspectCodegraphGitignore(text: string | undefined): string[] {
  const ignored = new Map<string, boolean>(CODEGRAPH_IGNORE_ENTRIES.map((entry) => [entry, false]));
  if (text !== undefined) {
    for (const line of text.replaceAll("\r\n", "\n").split("\n")) {
      const rule = normalizeGitignoreEntry(line);
      if (rule) ignored.set(rule.target, !rule.negated);
    }
  }
  return CODEGRAPH_IGNORE_ENTRIES.filter((entry) => !ignored.get(entry));
}

/** Merges missing CodeGraph root ignore entries into `.gitignore`, byte-stably preserving existing text. */
export function mergeCodegraphGitignore(existingText: string | undefined): { text: string; missing: string[] } {
  const missing = inspectCodegraphGitignore(existingText);
  if (existingText === undefined) {
    return { text: `${[CODEGRAPH_IGNORE_COMMENT, ...CODEGRAPH_IGNORE_ENTRIES].join("\n")}\n`, missing };
  }
  if (missing.length === 0) return { text: existingText, missing: [] };
  const eol = existingText.includes("\r\n") ? "\r\n" : "\n";
  const allMissing = missing.length === CODEGRAPH_IGNORE_ENTRIES.length;
  const block = `${(allMissing ? [CODEGRAPH_IGNORE_COMMENT, ...missing] : missing).join(eol)}${eol}`;
  if (existingText.length === 0) return { text: block, missing };
  const endsWithNewline = existingText.endsWith("\n");
  const separator = allMissing ? (endsWithNewline ? eol : `${eol}${eol}`) : endsWithNewline ? "" : eol;
  return { text: `${existingText}${separator}${block}`, missing };
}
