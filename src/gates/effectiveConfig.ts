import { posix } from "node:path";
import type { SupermanConfig } from "../config.ts";
import { asObject } from "../core/json.ts";
import { stripStackYamlComment } from "../core/syntax/yamlScanner.ts";
import { exec } from "../exec.ts";
import { type GitOptions, type GitTarget, lsStagedObjects, lsTreeObjects, mergeParents, showBlob } from "../git.ts";
import { type MatchOptions, matchesAny } from "../glob.ts";
import { protectedList } from "../policy/defaults.ts";
import { type PnpmImporterEvidence, readPnpmImporterEvidence } from "./lockfileProjection.ts";

type EffectiveConfigError = { file: string; message: string };
export type EffectiveConfigResult = { paths: string[]; errors: EffectiveConfigError[] };
export type EffectivePolicyResult = { paths: string[]; globs: string[]; errors: EffectiveConfigError[] };
export type TreeObjectEntry = { mode: string; oid: string; path: string };

type ConfigKind =
  | "tsconfig"
  | "biome"
  | "stryker"
  | "deno"
  | "deno-lock"
  | "deno-version"
  | "runtime"
  | "archgate"
  | "hook"
  | "js"
  | "other";
type ConfigRef = { ref: string; kind: ConfigKind; fromRoot?: boolean };

const JS_IMPORT =
  /(?:^|[;\r\n\u2028\u2029}])\s*(?:import\s+(?:[^;]*?\sfrom\s*)?|export\s+[^;]*?\sfrom\s*)["']([^"']+)["']|\b(?:require|import)\s*\(\s*["']([^"']+)["']\s*\)/gu;
const MAX_GIT_BYTES = 16 * 1024 * 1024;
const REGULAR_FILE_MODE = /^100(?:644|755)$/u;
const EXACT_PIN = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/u;
const BOOTSTRAP_PATH = ".superman/ci/bootstrap.json";
const WORKSPACE_FILE = "pnpm-workspace.yaml";
const REVIEWED_NODE_BUILTINS = new Set([
  "assert",
  "buffer",
  "constants",
  "crypto",
  "events",
  "os",
  "path",
  "perf_hooks",
  "punycode",
  "querystring",
  "readline",
  "stream",
  "string_decoder",
  "timers",
  "tty",
  "url",
  "util",
  "zlib",
]);
export const KNOWLEDGE_PATTERNS = ["wiki/**.md", ".superman/vault/candidates/**.md"] as const;

export function isRegularFileMode(mode: string): boolean {
  return REGULAR_FILE_MODE.test(mode);
}

const BUILT_IN_PROTECTED_PATHS: readonly string[] = protectedList("docs/adr");

export function builtInProtectedPaths(): readonly string[] {
  return BUILT_IN_PROTECTED_PATHS;
}

export function matchesAnchored(patterns: readonly string[], path: string, options?: MatchOptions): boolean {
  const normalized = path.normalize("NFC").replaceAll("\\", "/").replace(/^\.\//u, "");
  const hasSlash = normalized.includes("/");
  return patterns.some((pattern) => {
    if (!pattern.includes("/") && hasSlash) return false;
    return matchesAny([pattern], normalized, options);
  });
}

export function unpackTarget(target?: GitTarget): GitOptions {
  if (!target) return {};
  return "Command" in target ? { host: target } : target;
}

export async function lsTreeEntries(
  cwd: string,
  revision: string,
  target?: GitTarget,
): Promise<TreeObjectEntry[] | undefined> {
  const { host, env } = unpackTarget(target);
  const result = await exec(
    ["git", "ls-tree", "-r", "-z", revision],
    { cwd, env: { ...(env ?? process.env) }, maxBytes: MAX_GIT_BYTES },
    host,
  );
  if (result.error || result.status !== 0) return undefined;
  const entries: TreeObjectEntry[] = [];
  for (const record of result.stdout.split("\0")) {
    if (!record) continue;
    const [header, ...rest] = record.split("\t");
    const path = rest.join("\t");
    const [mode, type, oid, extra] = header.split(" ");
    if (!mode || !type || !oid || extra !== undefined || !path) return undefined;
    entries.push({ mode, oid, path });
  }
  return entries;
}

function comparePath(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function configRootKind(file: string, strict = false): ConfigKind | undefined {
  const normalized = file.normalize("NFC");
  if (/(?:^|\/)tsconfig[^/]*\.json$/iu.test(normalized)) return "tsconfig";
  if (/(?:^|\/)biome\.jsonc?$/iu.test(normalized)) return "biome";
  if (/(?:^|\/)stryker\.config\.[^/]+$/iu.test(normalized)) return "stryker";
  if (/(?:^|\/)(?:deno\.jsonc?|import_map[^/]*\.json)$/iu.test(normalized)) return "deno";
  if (strict) {
    if (/(?:^|\/)deno\.lock$/iu.test(normalized)) return "deno-lock";
    if (/(?:^|\/)\.deno-version$/iu.test(normalized)) return "deno-version";
    if (/^\.superman\/(?:runtime[^/]*|deno-bootstrap\/runtime-[^/]+)\.json$/iu.test(normalized)) return "runtime";
    if (/^\.archgate\/config\.jsonc?$/iu.test(normalized)) return "archgate";
  } else {
    if (/^\.superman\/runtime\.json$/iu.test(normalized)) return "runtime";
    if (/^\.archgate\/.*\.(?:jsonc?|[cm]?[jt]sx?)$/iu.test(normalized)) return "archgate";
  }
  if (/(?:^|\/)\.?lefthook[^/]*\.(?:ya?ml|toml|jsonc?)$/iu.test(normalized)) return "hook";
  if (/(?:^|\/)(?:vitest\.config\.[^/]+|\.pnpmfile\.[cm]?js)$/iu.test(normalized)) return "js";
  if (/(?:^|\/)(?:knip\.jsonc?|\.jscpd\.json)$/iu.test(normalized)) return "other";
  return undefined;
}

function parseJsoncStrict(text: string): Record<string, unknown> {
  let cleaned = "";
  let quoted = false;
  let resume = 0;
  for (let index = 0; index < text.length; index = Math.max(index + 1, resume)) {
    const character = text[index];
    resume = index + 1;
    if (quoted) {
      cleaned += character;
      if (character === "\\") {
        cleaned += text[index + 1] ?? "";
        resume = index + 2;
      } else if (character === '"') quoted = false;
    } else if (character === '"') {
      quoted = true;
      cleaned += character;
    } else if (text.startsWith("//", index)) {
      const newline = text.indexOf("\n", index);
      cleaned += "\n";
      resume = newline < 0 ? text.length : newline + 1;
    } else if (text.startsWith("/*", index)) {
      const end = text.indexOf("*/", index + 2);
      if (end === -1) throw new Error("Unterminated policy comment");
      cleaned += " ";
      resume = end + 2;
    } else {
      if (character === "}" || character === "]") cleaned = cleaned.replace(/,\s*$/u, "");
      cleaned += character;
    }
  }
  const value: unknown = JSON.parse(cleaned);
  const object = asObject(value);
  if (!object) throw new Error("Expected a policy object");
  return object;
}

export function parseJsonc(text: string): Record<string, unknown> | undefined {
  try {
    return parseJsoncStrict(text);
  } catch {
    return undefined;
  }
}

function stripJsComments(text: string): string {
  let out = "";
  let quote: string | undefined;
  let resume = 0;
  for (let index = 0; index < text.length; index = Math.max(index + 1, resume)) {
    const ch = text[index];
    resume = index + 1;
    if (quote) {
      out += ch;
      if (ch === "\\") {
        out += text[index + 1] ?? "";
        resume = index + 2;
      } else if (ch === quote) quote = undefined;
    } else if (ch === '"' || ch === "'" || ch === "`") {
      quote = ch;
      out += ch;
    } else if (text.startsWith("//", index)) {
      const newline = text.indexOf("\n", index);
      out += "\n";
      resume = newline < 0 ? text.length : newline + 1;
    } else if (text.startsWith("/*", index)) {
      const end = text.indexOf("*/", index + 2);
      out += " ";
      resume = end < 0 ? text.length : end + 2;
    } else {
      out += ch;
    }
  }
  return out;
}

function stringList(value: unknown): string[] {
  if (typeof value === "string") return [value];
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is string => typeof item === "string");
}

function jsonRefs(data: Record<string, unknown>, kind: ConfigKind): ConfigRef[] {
  const refs: ConfigRef[] = [];
  for (const item of stringList(data.extends)) {
    if (item !== "//") refs.push({ ref: item, kind });
  }
  if (Array.isArray(data.references)) {
    for (const ref of data.references) {
      if (ref && typeof ref === "object" && typeof (ref as { path?: unknown }).path === "string") {
        const path = (ref as { path: string }).path;
        refs.push({ ref: path.startsWith(".") ? path : `./${path}`, kind: "tsconfig" });
      }
    }
  }
  if (typeof data.importMap === "string") refs.push({ ref: data.importMap, kind: "deno" });
  if (typeof data.tsconfigFile === "string") refs.push({ ref: data.tsconfigFile, kind: "tsconfig" });
  const vitest = data.vitest;
  if (vitest && typeof vitest === "object" && typeof (vitest as { configFile?: unknown }).configFile === "string") {
    refs.push({ ref: (vitest as { configFile: string }).configFile, kind: "js" });
  }
  if (kind === "runtime") {
    for (const key of ["config", "inputs"] as const) {
      for (const item of stringList(data[key])) refs.push({ ref: item, kind: "other", fromRoot: true });
    }
  } else if (kind === "hook" || kind === "archgate") {
    for (const key of ["include", "includes", "inputs", "config", "configs"] as const) {
      for (const item of stringList(data[key])) refs.push({ ref: item, kind });
    }
  }
  return refs;
}

function findOutsideQuotes(raw: string, target: string): number {
  let quote: string | undefined;
  for (let index = 0; index < raw.length; index += 1) {
    const ch = raw[index];
    if (quote) {
      if (ch === "\\" && quote === '"') index += 1;
      else if (ch === quote) quote = undefined;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === target) {
      return index;
    }
  }
  return -1;
}

function stripHashComment(raw: string): string {
  const hash = findOutsideQuotes(raw, "#");
  return hash < 0 ? raw : raw.slice(0, hash);
}

function stripQuotes(raw: string): string {
  const trimmed = stripHashComment(raw).trim();
  if ((trimmed.startsWith('"') && trimmed.endsWith('"')) || (trimmed.startsWith("'") && trimmed.endsWith("'"))) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

function arrayItems(content: string): string[] {
  const refs: string[] = [];
  let current = "";
  let quote: string | undefined;
  for (let index = 0; index < content.length; index += 1) {
    const ch = content[index];
    if (quote) {
      current += ch;
      if (ch === "\\" && quote === '"') {
        current += content[index + 1] ?? "";
        index += 1;
      } else if (ch === quote) quote = undefined;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      current += ch;
    } else if (ch === ",") {
      const value = stripQuotes(current);
      if (value) refs.push(value);
      current = "";
    } else {
      current += ch;
    }
  }
  const value = stripQuotes(current);
  if (value) refs.push(value);
  return refs;
}

function hookRefs(text: string): string[] {
  const refs: string[] = [];
  const lines = text.split(/\r?\n/u);
  let blockIndent: number | undefined;
  let bracketBuffer: string | undefined;
  for (const line of lines) {
    const clean = stripHashComment(line);
    if (bracketBuffer !== undefined) {
      const close = findOutsideQuotes(clean, "]");
      if (close >= 0) {
        refs.push(...arrayItems(`${bracketBuffer},${clean.slice(0, close)}`));
        bracketBuffer = undefined;
      } else {
        bracketBuffer = `${bracketBuffer},${clean}`;
      }
      continue;
    }
    const indent = line.length - line.trimStart().length;
    if (blockIndent !== undefined) {
      const item = /^\s*-\s+(.+)$/u.exec(clean);
      if (item && indent >= blockIndent) {
        const value = stripQuotes(item[1]);
        if (value) refs.push(value);
        continue;
      }
      if (clean.trim() !== "") blockIndent = undefined;
    }
    const header = /^\s*(?:extends|include|configs?)\s*[:=]\s*(.*)$/u.exec(clean);
    if (!header) continue;
    const rest = header[1].trim();
    if (!rest) {
      blockIndent = indent;
    } else if (rest.startsWith("[")) {
      const close = findOutsideQuotes(rest, "]");
      if (close >= 0) refs.push(...arrayItems(rest.slice(1, close)));
      else bracketBuffer = rest.slice(1);
    } else {
      const value = stripQuotes(rest);
      if (value) refs.push(value);
    }
  }
  return refs;
}

function extractRefs(file: string, text: string, kind: ConfigKind): { refs: ConfigRef[]; error?: string } {
  if (/\.jsonc?$/iu.test(file)) {
    const data = parseJsonc(text);
    if (!data) return { refs: [], error: "invalid config JSON" };
    return { refs: jsonRefs(data, kind) };
  }
  if (/\.[cm]?[jt]sx?$/iu.test(file)) {
    const refs: ConfigRef[] = [];
    for (const match of stripJsComments(text).matchAll(JS_IMPORT)) {
      const specifier = match[1] ?? match[2];
      if (specifier) refs.push({ ref: specifier, kind: "js" });
    }
    return { refs };
  }
  return { refs: hookRefs(text).map((ref) => ({ ref, kind: "hook" })) };
}

function esmExtensionCandidates(relative: string): string[] {
  if (/\.js$/iu.test(relative)) {
    return [relative.replace(/\.js$/iu, ".ts"), relative.replace(/\.js$/iu, ".tsx")];
  }
  if (/\.jsx$/iu.test(relative)) {
    return [relative.replace(/\.jsx$/iu, ".tsx"), relative.replace(/\.jsx$/iu, ".ts")];
  }
  if (/\.mjs$/iu.test(relative)) return [relative.replace(/\.mjs$/iu, ".mts")];
  if (/\.cjs$/iu.test(relative)) return [relative.replace(/\.cjs$/iu, ".cts")];
  return [];
}

function resolutionCandidates(relative: string): string[] {
  return [
    relative,
    ...esmExtensionCandidates(relative),
    `${relative}.json`,
    `${relative}.jsonc`,
    `${relative}.ts`,
    `${relative}.tsx`,
    `${relative}.mts`,
    `${relative}.cts`,
    `${relative}.js`,
    `${relative}.jsx`,
    `${relative}.mjs`,
    `${relative}.cjs`,
    `${relative}/tsconfig.json`,
    `${relative}/index.ts`,
    `${relative}/index.tsx`,
    `${relative}/index.js`,
  ];
}

function resolveRef(
  fromFile: string,
  ref: string,
  byKey: ReadonlyMap<string, string>,
  fromRoot = false,
): string | undefined {
  if (!ref || /[*?\\]/u.test(ref) || posix.isAbsolute(ref) || /^[A-Za-z][A-Za-z0-9+.-]*:/u.test(ref)) {
    return undefined;
  }
  const base = fromRoot ? "." : posix.dirname(fromFile);
  const relative = posix.normalize(posix.join(base, ref));
  if (!relative || relative === "." || relative === ".." || relative.startsWith("../") || posix.isAbsolute(relative)) {
    return undefined;
  }
  for (const candidate of resolutionCandidates(relative)) {
    const match = byKey.get(candidate.normalize("NFC").toLowerCase());
    if (match !== undefined) return match;
  }
  return ref.startsWith(".") || fromRoot ? relative : undefined;
}

function formatResult(paths: ReadonlySet<string>, errors: ReadonlyMap<string, string>): EffectiveConfigResult {
  return {
    paths: [...paths].sort(comparePath),
    errors: [...errors.entries()]
      .sort(([left], [right]) => comparePath(left, right))
      .map(([file, message]) => ({ file, message })),
  };
}

export async function resolveEffectiveProtected(
  files: readonly string[],
  read: (file: string) => Promise<string | undefined>,
): Promise<EffectiveConfigResult> {
  const byKey = new Map<string, string>();
  for (const file of files) byKey.set(file.normalize("NFC").toLowerCase(), file);
  const visited = new Set<string>();
  const closure = new Set<string>();
  const errors = new Map<string, string>();

  const visit = async (file: string, kind: ConfigKind): Promise<void> => {
    const effectiveKind = configRootKind(file) ?? kind;
    const visitKey = `${effectiveKind}\0${file.normalize("NFC").toLowerCase()}`;
    if (visited.has(visitKey)) return;
    visited.add(visitKey);
    const text = await read(file);
    if (text === undefined) return;
    const extracted = extractRefs(file, text, effectiveKind);
    if (extracted.error && !errors.has(file)) errors.set(file, extracted.error);
    const children: Promise<void>[] = [];
    for (const ref of extracted.refs) {
      const target = resolveRef(file, ref.ref, byKey, ref.fromRoot);
      if (!target) continue;
      closure.add(target);
      children.push(visit(target, ref.kind));
    }
    await Promise.all(children);
  };

  const roots: Promise<void>[] = [];
  for (const file of files) {
    const kind = configRootKind(file);
    if (kind) roots.push(visit(file, kind));
  }
  await Promise.all(roots);
  return formatResult(closure, errors);
}

export async function effectiveProtectedPaths(root: string, target?: GitTarget): Promise<EffectiveConfigResult> {
  const paths = new Set<string>();
  const errors = new Map<string, string>();
  const blobCache = new Map<string, Promise<string | undefined>>();

  const readTree = (revision: string, objects: ReadonlyMap<string, string>) => (file: string) => {
    const oid = objects.get(file);
    if (!oid) return Promise.resolve(undefined);
    let pending = blobCache.get(oid);
    if (!pending) {
      pending = showBlob(root, revision, file, target);
      blobCache.set(oid, pending);
    }
    return pending;
  };

  const [staged, headTree, merged] = await Promise.all([
    lsStagedObjects(root, target),
    lsTreeObjects(root, "HEAD", target),
    mergeParents(root, target),
  ]);
  const mergedTrees = await Promise.all(merged.map((revision) => lsTreeObjects(root, revision, target)));
  const snapshots: { revision: string; objects: Map<string, string> }[] = [];
  if (staged) snapshots.push({ revision: ":0", objects: staged });
  if (headTree) snapshots.push({ revision: "HEAD", objects: headTree });
  for (let index = 0; index < merged.length; index += 1) {
    const objects = mergedTrees[index];
    if (objects) snapshots.push({ revision: merged[index], objects });
  }

  const results = await Promise.all(
    snapshots.map(({ revision, objects }) =>
      resolveEffectiveProtected([...objects.keys()], readTree(revision, objects)),
    ),
  );
  for (const result of results) {
    for (const file of result.paths) paths.add(file);
    for (const error of result.errors) if (!errors.has(error.file)) errors.set(error.file, error.message);
  }

  return formatResult(paths, errors);
}

export function executablePolicyRefs(text: string): string[] {
  if (
    [...text.matchAll(/"(?:\\[\s\S]|[^"\\\r\n])*"|'(?:\\[\s\S]|[^'\\\r\n])*'|[/`]/gu)].some(
      ([token]) => token === "/" || token === "`",
    )
  ) {
    throw new Error("Executable policy comments, slash expressions and templates require reviewed lexical modeling");
  }
  const refs: string[] = [];
  for (const match of text.matchAll(JS_IMPORT)) {
    refs.push((match[1] ?? match[2]) as string);
  }
  if (/\b(?:import|require)\s*\(\s*[^\s"']|\b(?:readFile(?:Sync)?|readdir(?:Sync)?|globSync)\s*\(/u.test(text)) {
    throw new Error("Dynamic policy input loading is not modeled by the bootstrap");
  }
  const stripped = text
    .replace(/"(?:\\[\s\S]|[^"\\\r\n])*"|'(?:\\[\s\S]|[^'\\\r\n])*'/gu, '""')
    .replace(/\bmodule\s*\.\s*exports\b/gu, "");
  if (
    /\\|\b(?:process|globalThis|global|module|eval|Function|Reflect|Object|fetch|constructor|getBuiltinModule)\b|\b(?:require|import)\s*\((?!\s*""\s*\))|\brequire\b(?!\s*\(\s*""\s*\))|(?:[\w$)\]}]|[{,])\s*\[/u.test(
      stripped,
    )
  ) {
    throw new Error(
      "Module-loader capabilities, computed access and escaped identifiers require reviewed input modeling",
    );
  }
  return refs;
}

function requireStringArray(value: unknown, errorMessage: string): string[] {
  const values = Array.isArray(value) ? value : [value];
  if (!values.every((item): item is string => typeof item === "string")) throw new Error(errorMessage);
  return values;
}

function isDotRelative(ref: string): boolean {
  return /^\.\.?(?:\/|$)/u.test(ref);
}

function asLocalRef(ref: string): string {
  if (ref.startsWith(".") || ref.startsWith("/")) return ref;
  return `./${ref}`;
}

function appendRuntimeJsonRefs(data: Record<string, unknown>, refs: ConfigRef[]): void {
  for (const key of ["config", "inputs", "declarations"] as const) {
    if (data[key] !== undefined) {
      for (const item of requireStringArray(data[key], "Invalid runtime policy input")) {
        refs.push({ ref: item, kind: "other", fromRoot: true });
      }
    }
  }
  if (data.manifests !== undefined) {
    const manifests = asObject(data.manifests);
    if (!manifests) throw new Error("Invalid runtime manifests");
    for (const value of Object.values(manifests)) {
      if (typeof value !== "string") throw new Error("Invalid runtime manifests");
      refs.push({ ref: value, kind: "runtime", fromRoot: true });
    }
  }
}

function appendDenoJsonRefs(data: Record<string, unknown>, kind: ConfigKind, refs: ConfigRef[]): void {
  if (data.importMap !== undefined) {
    if (typeof data.importMap !== "string") throw new Error("Invalid policy importMap");
    refs.push({ ref: asLocalRef(data.importMap), kind: "deno", fromRoot: kind === "runtime" });
  }
  if (kind === "deno" || kind === "runtime") {
    const lockPath =
      typeof data.lock === "string"
        ? data.lock
        : typeof asObject(data.lock)?.path === "string"
          ? (asObject(data.lock)?.path as string)
          : undefined;
    if (lockPath !== undefined) {
      refs.push({ ref: asLocalRef(lockPath), kind: "deno-lock", fromRoot: kind === "runtime" });
    }
  }
}

function strictJsonRefs(data: Record<string, unknown>, kind: ConfigKind): ConfigRef[] {
  if (kind === "hook") {
    for (const key of ["extends", "remotes", "remote", "include", "includes", "config", "configs"] as const) {
      if (data[key] !== undefined) throw new Error("Hook include/remote closure requires reviewed activation");
    }
    return [];
  }
  const refs: ConfigRef[] = [];
  if (data.extends !== undefined) {
    for (const ref of requireStringArray(data.extends, "Invalid policy extends")) {
      if (!(kind === "biome" && ref === "//")) refs.push({ ref, kind });
    }
  }
  if (data.references !== undefined) {
    if (!Array.isArray(data.references)) throw new Error("Invalid compiler reference");
    for (const entry of data.references) {
      const obj = asObject(entry);
      if (!obj || typeof obj.path !== "string") throw new Error("Invalid compiler reference");
      refs.push({ ref: asLocalRef(obj.path), kind: "tsconfig" });
    }
  }
  appendDenoJsonRefs(data, kind, refs);
  if (data.tsconfigFile !== undefined) {
    if (typeof data.tsconfigFile !== "string") throw new Error("Invalid tsconfigFile");
    refs.push({
      ref: asLocalRef(data.tsconfigFile),
      kind: "tsconfig",
      fromRoot: !isDotRelative(data.tsconfigFile),
    });
  }
  const vitestObj = asObject(data.vitest);
  if (vitestObj && vitestObj.configFile !== undefined) {
    if (typeof vitestObj.configFile !== "string") throw new Error("Invalid vitest configFile");
    refs.push({
      ref: asLocalRef(vitestObj.configFile),
      kind: "js",
      fromRoot: !isDotRelative(vitestObj.configFile),
    });
  }
  if (kind === "runtime") appendRuntimeJsonRefs(data, refs);
  else if (kind === "archgate") {
    for (const key of ["include", "includes", "inputs", "config", "configs"] as const) {
      if (data[key] !== undefined) {
        for (const item of requireStringArray(data[key], "Invalid archgate policy input")) {
          refs.push({ ref: asLocalRef(item), kind: "archgate" });
        }
      }
    }
  }
  return refs;
}

function strictExtractRefs(file: string, text: string, kind: ConfigKind, fromExecutable: boolean): ConfigRef[] {
  if (kind === "deno-version") return [];
  if (kind === "deno-lock") {
    parseJsoncStrict(text);
    return [];
  }
  if (/\.jsonc?$/iu.test(file)) return strictJsonRefs(parseJsoncStrict(text), kind);
  if (/\.[cm]?[jt]sx?$/iu.test(file) || fromExecutable) {
    return executablePolicyRefs(text).map((ref) => ({ ref, kind: "js" }));
  }
  if (/\b(?:extends|include|configs?|remotes?)\s*[:=]/u.test(text)) {
    throw new Error("Hook include/remote closure requires reviewed activation");
  }
  const refs: ConfigRef[] = [];
  for (const match of text.matchAll(JS_IMPORT)) {
    refs.push({ ref: (match[1] ?? match[2]) as string, kind: "other" });
  }
  return refs;
}

async function isReviewedVitestHelper(
  file: string,
  ref: string,
  tree: ReadonlyMap<string, TreeObjectEntry>,
  read: (path: string) => Promise<string | undefined>,
): Promise<boolean> {
  if (ref !== "vitest/config" && ref !== "vitest/node") return false;
  if (file !== "vitest.config.ts" && file !== "vitest.config.stryker.ts") return false;
  if (tree.has("pnpm-workspace.yaml")) return false;
  const pkgEntry = tree.get("package.json");
  const lockEntry = tree.get("pnpm-lock.yaml");
  if (!pkgEntry || !REGULAR_FILE_MODE.test(pkgEntry.mode)) return false;
  if (!lockEntry || !REGULAR_FILE_MODE.test(lockEntry.mode)) return false;
  const lockText = await read("pnpm-lock.yaml");
  if (!lockText?.trim()) return false;
  const pkgText = await read("package.json");
  const pkgObj = asObject(JSON.parse(pkgText ?? ""));
  const vitestPin = asObject(pkgObj?.devDependencies)?.vitest;
  if (typeof vitestPin !== "string" || !/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/u.test(vitestPin)) return false;
  const bootstrapEntry = tree.get(".superman/ci/bootstrap.json");
  if (bootstrapEntry) {
    if (!REGULAR_FILE_MODE.test(bootstrapEntry.mode)) return false;
    const bootstrapText = await read(".superman/ci/bootstrap.json");
    const bootstrapObj = asObject(JSON.parse(bootstrapText ?? ""));
    if (asObject(bootstrapObj?.tools)?.vitest !== vitestPin) return false;
  }
  return true;
}

const NESTED_REFUSAL = "Package policy resolution requires reviewed input modeling";

function nestedRefusal(detail = ""): never {
  throw new Error(detail ? `${NESTED_REFUSAL}: ${detail}` : NESTED_REFUSAL);
}

type WorkspacePattern = { negative: boolean; glob: string };

type NestedVitestReview = {
  manifest: Record<string, unknown>;
  tools: Record<string, unknown>;
  importer: PnpmImporterEvidence;
};

function normalizeWorkspacePattern(raw: string): WorkspacePattern {
  const negative = raw.startsWith("!");
  const glob = raw.slice(negative ? 1 : 0);
  if (glob.includes("\\") || glob.split("/").some((segment) => segment === "" || segment === "." || segment === "..")) {
    nestedRefusal("invalid workspace package pattern");
  }
  return { negative, glob };
}

const RESERVED_WORKSPACE_CHARS = new Set(["[", "]", "{", "}"]);
const RESERVED_WORKSPACE_PREFIXES = new Set(["*", "&", "|", ">", "%", "@", "`"]);

function workspaceScalar(raw: string): string {
  const trimmed = raw.trim();
  const first = trimmed.charAt(0);
  if (first === "'" || first === '"') {
    if (trimmed.length === 1 || trimmed.charAt(trimmed.length - 1) !== first) {
      nestedRefusal("unterminated workspace quote");
    }
    if (first === '"') {
      try {
        return JSON.parse(trimmed) as string;
      } catch {
        nestedRefusal("malformed double-quoted workspace scalar");
      }
    }
    return trimmed.slice(1, -1);
  }
  if ([...trimmed].some((character) => RESERVED_WORKSPACE_CHARS.has(character))) {
    nestedRefusal("reserved workspace scalar character");
  }
  if (RESERVED_WORKSPACE_PREFIXES.has(first)) nestedRefusal("reserved workspace scalar prefix");
  return trimmed;
}

function workspacePackagePatterns(text: string): WorkspacePattern[] {
  const patterns: WorkspacePattern[] = [];
  let seen = false;
  for (const line of text.split(/\r?\n/u)) {
    if (line.includes("\t")) nestedRefusal("tab in workspace declaration");
    const clean = stripStackYamlComment(line).trimEnd();
    if (!clean) continue;
    if (!seen) {
      if (clean !== "packages:") nestedRefusal("workspace declaration must start with packages");
      seen = true;
      continue;
    }
    if (!clean.startsWith("  - ")) nestedRefusal("invalid workspace package entry");
    patterns.push(normalizeWorkspacePattern(workspaceScalar(clean.slice(4))));
  }
  if (!seen) nestedRefusal("missing workspace packages declaration");
  if (patterns.length === 0) nestedRefusal("empty workspace packages declaration");
  return patterns;
}

function workspaceCoversDirectory(patterns: readonly WorkspacePattern[], directory: string): boolean {
  let covered = false;
  for (const pattern of patterns) {
    if (!matchesAnchored([pattern.glob], directory)) continue;
    if (pattern.negative) return false;
    covered = true;
  }
  return covered;
}

function coveringWorkspaceFile(file: string, tree: ReadonlyMap<string, TreeObjectEntry>): string {
  const ancestors = ["."];
  let prefix = "";
  for (const part of posix.dirname(file).split("/")) {
    prefix = prefix === "" ? part : `${prefix}/${part}`;
    ancestors.unshift(prefix);
  }
  for (const directory of ancestors) {
    const candidate = directory === "." ? WORKSPACE_FILE : `${directory}/${WORKSPACE_FILE}`;
    if (tree.has(candidate)) return candidate;
  }
  nestedRefusal("missing covering workspace declaration");
}

function workspacePackageForConfig(
  file: string,
  workspaceFile: string,
  tree: ReadonlyMap<string, TreeObjectEntry>,
  patterns: readonly WorkspacePattern[],
): { manifestPath: string; importerPath: string } {
  const workspaceDir = posix.dirname(workspaceFile);
  const baseCount = workspaceDir === "." ? 0 : workspaceDir.split("/").length;
  const relativeParts = posix.dirname(file).split("/").slice(baseCount);
  const candidates = relativeParts.map((_, index) => relativeParts.slice(0, index + 1).join("/")).reverse();
  for (const relative of candidates) {
    const directory = workspaceDir === "." ? relative : `${workspaceDir}/${relative}`;
    const manifestPath = `${directory}/package.json`;
    if (!tree.has(manifestPath)) continue;
    if (!workspaceCoversDirectory(patterns, relative)) {
      nestedRefusal("nested config is not in a covered workspace package");
    }
    return { manifestPath, importerPath: relative };
  }
  nestedRefusal("nested config is not in a covered workspace package");
}

function regularTreeEntry(tree: ReadonlyMap<string, TreeObjectEntry>, path: string, detail: string): TreeObjectEntry {
  const entry = tree.get(path);
  if (!entry || !REGULAR_FILE_MODE.test(entry.mode)) nestedRefusal(detail);
  return entry;
}

async function readRequiredText(
  tree: ReadonlyMap<string, TreeObjectEntry>,
  path: string,
  read: (path: string) => Promise<string | undefined>,
  detail: string,
): Promise<string> {
  regularTreeEntry(tree, path, detail);
  const text = await read(path);
  if (text === undefined) nestedRefusal(detail);
  return text;
}

function declaredPolicyInputs(bootstrap: Record<string, unknown>): string[] {
  const declared = bootstrap.policyInputs;
  if (!Array.isArray(declared)) nestedRefusal("policyInputs is not an array");
  if (!declared.every(isSafeRelativeInventoryPath)) nestedRefusal("policyInputs has an invalid entry");
  return declared as string[];
}

function manifestDependencyPin(manifest: Record<string, unknown>, packageName: string): string {
  const values: unknown[] = [];
  for (const section of ["dependencies", "devDependencies", "optionalDependencies"] as const) {
    const group = asObject(manifest[section]);
    if (group && Object.hasOwn(group, packageName)) values.push(group[packageName]);
  }
  if (values.length !== 1) nestedRefusal(`workspace manifest must declare exactly one ${packageName} package`);
  const value = values[0];
  if (typeof value !== "string" || !EXACT_PIN.test(value)) {
    nestedRefusal(`workspace manifest ${packageName} pin is not exact`);
  }
  return value;
}

function isNodeBuiltinModuleName(packageName: string): boolean {
  return process
    .getBuiltinModule("module")
    .builtinModules.map((name) => (name.startsWith("node:") ? name.slice(5) : name).split("/")[0])
    .includes(packageName);
}

function packageNameFromImport(ref: string): string | undefined {
  if (ref.startsWith("@")) {
    const [scope, name] = ref.split("/");
    return scope && name ? `${scope}/${name}` : undefined;
  }
  return ref.split("/")[0] || undefined;
}

const PEER_PACKAGE = /^(?:@[a-z0-9._-]+\/[a-z0-9._-]+|[a-z0-9._-]+)$/u;

function isPeerEntry(label: string): boolean {
  const at = label.lastIndexOf("@");
  if (at === -1) return false;
  return PEER_PACKAGE.test(label.slice(0, at)) && EXACT_PIN.test(label.slice(at + 1));
}

function isPeerSuffix(tail: string): boolean {
  let depth = 0;
  let readingPeerLabel = false;
  let peerLabel = "";
  for (const character of tail) {
    if (character === "(") {
      if (readingPeerLabel && !isPeerEntry(peerLabel)) return false;
      depth += 1;
      readingPeerLabel = true;
      peerLabel = "";
    } else if (character === ")") {
      if (!depth) return false;
      if (readingPeerLabel && !isPeerEntry(peerLabel)) return false;
      depth -= 1;
      readingPeerLabel = false;
    } else {
      if (!depth || !readingPeerLabel) return false;
      peerLabel += character;
    }
  }
  return !depth;
}

function lockVersionMatchesPin(version: string, pin: string): boolean {
  return version.startsWith(pin) && isPeerSuffix(version.slice(pin.length));
}

function isNestedVitestConfigPath(file: string): boolean {
  return posix.dirname(file) !== "." && posix.basename(file).startsWith("vitest.config.");
}

async function buildNestedVitestReview(
  file: string,
  tree: ReadonlyMap<string, TreeObjectEntry>,
  read: (path: string) => Promise<string | undefined>,
): Promise<NestedVitestReview> {
  const workspaceFile = coveringWorkspaceFile(file, tree);
  const workspaceText = await readRequiredText(
    tree,
    workspaceFile,
    read,
    "workspace declaration is not a regular readable file",
  );
  const patterns = workspacePackagePatterns(workspaceText);
  const workspacePackage = workspacePackageForConfig(file, workspaceFile, tree, patterns);
  const workspaceDir = posix.dirname(workspaceFile);
  const lockPath = workspaceDir === "." ? "pnpm-lock.yaml" : `${workspaceDir}/pnpm-lock.yaml`;
  const bootstrapText = await readRequiredText(tree, BOOTSTRAP_PATH, read, "");
  const bootstrap = parseStrictJsonObject(bootstrapText);
  if (!bootstrap) nestedRefusal("bootstrap declaration is not a JSON object");
  const declared = declaredPolicyInputs(bootstrap);
  const requiredPaths = [...new Set([file, workspaceFile, workspacePackage.manifestPath, lockPath])];
  if (!requiredPaths.every((required) => declared.includes(required))) {
    nestedRefusal();
  }
  const tools = asObject(bootstrap.tools);
  if (!tools) nestedRefusal("bootstrap tools are missing");
  if (typeof tools.vitest !== "string" || !EXACT_PIN.test(tools.vitest)) nestedRefusal("bootstrap anchor is invalid");
  const manifestText = await readRequiredText(
    tree,
    workspacePackage.manifestPath,
    read,
    "workspace manifest is not a regular readable file",
  );
  const manifest = parseStrictJsonObject(manifestText);
  if (!manifest) nestedRefusal("workspace manifest is not a JSON object");
  const lockText = await readRequiredText(tree, lockPath, read, "workspace lockfile is not a regular readable file");
  if (!lockText.trim()) nestedRefusal("workspace lockfile is empty");
  const importers = readPnpmImporterEvidence(lockText);
  if (!importers) nestedRefusal("workspace lockfile importer evidence is invalid");
  const importer = importers.find((entry) => entry.path === workspacePackage.importerPath);
  if (!importer) nestedRefusal("workspace lockfile has no importer for the nested config");
  return { manifest, tools, importer };
}

async function isReviewedNestedVitestImport(
  file: string,
  ref: string,
  tree: ReadonlyMap<string, TreeObjectEntry>,
  read: (path: string) => Promise<string | undefined>,
): Promise<boolean> {
  if (!isNestedVitestConfigPath(file)) return false;
  const review = await buildNestedVitestReview(file, tree, read);
  if (ref.startsWith("node:")) {
    if (!REVIEWED_NODE_BUILTINS.has(ref.slice(5))) nestedRefusal("node builtin is not reviewed");
    return true;
  }
  const packageName = packageNameFromImport(ref);
  if (!packageName) nestedRefusal("import specifier has no package name");
  if (isNodeBuiltinModuleName(packageName)) {
    nestedRefusal("bare Node builtin import is not reviewed");
  }
  const pin = manifestDependencyPin(review.manifest, packageName);
  if (packageName === "vitest" && review.tools.vitest !== pin) {
    nestedRefusal("vitest pin does not match the bootstrap anchor");
  }
  const anchor = Object.hasOwn(review.tools, packageName) ? review.tools[packageName] : undefined;
  if (anchor !== undefined && anchor !== pin) nestedRefusal("package pin does not match the bootstrap anchor");
  const dependency = review.importer.dependencies.find((entry) => entry.name === packageName);
  if (!dependency) nestedRefusal("lock importer is missing the package");
  if (dependency.specifier !== pin) nestedRefusal("lock importer specifier does not match the manifest pin");
  if (!lockVersionMatchesPin(dependency.version, pin))
    nestedRefusal("lock importer version does not match the manifest pin");
  return true;
}

function resolveStrictLocalRef(
  fromFile: string,
  ref: string,
  tree: ReadonlyMap<string, TreeObjectEntry>,
  fromRoot: boolean,
  packageName: unknown,
): string {
  const baseDir = fromRoot ? "." : posix.dirname(fromFile);
  const relative = posix.normalize(posix.join(baseDir, ref));
  if (relative === "." || relative === ".." || relative.startsWith("../") || posix.isAbsolute(relative)) {
    throw new Error("Policy input escapes the repository");
  }
  if (fromRoot && !ref.startsWith(".")) {
    assertSafePolicyRef(relative, packageName);
  }
  const resolved = resolutionCandidates(relative).find((candidate) => tree.has(candidate));
  if (!resolved) throw new Error(`Unresolved local policy input ${ref}`);
  return resolved;
}

function isSafeRelativeInventoryPath(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && !value.startsWith("/") && !value.split("/").includes("..");
}

function isLocalPackageAlias(ref: string, packageName: unknown): boolean {
  return (
    typeof packageName === "string" &&
    packageName.length > 0 &&
    (ref === packageName || ref.startsWith(`${packageName}/`))
  );
}

function assertSafePolicyRef(ref: string, packageName: unknown): void {
  if (ref.includes("\\")) throw new Error("Escaped policy identities require reviewed input modeling");
  if (/^(?:node:)?fs(?:\/promises)?$/u.test(ref)) {
    throw new Error("Filesystem policy loading requires reviewed input modeling, including aliased reads");
  }
  if (/^(?:node:)?module$/u.test(ref)) {
    throw new Error("Module-loader policy inputs require reviewed modeling, including aliased loaders");
  }
  if (posix.isAbsolute(ref) || (ref.includes(":") && !ref.startsWith("node:"))) {
    throw new Error("Absolute/URL policy inputs require reviewed input modeling");
  }
  if (ref.startsWith("node:") && ref.split("/").includes("..")) {
    throw new Error("Escaped policy identities require reviewed input modeling");
  }
  if (ref.startsWith("#") || isLocalPackageAlias(ref, packageName)) {
    throw new Error("Local package policy aliases require reviewed input modeling");
  }
}

export function parseStrictJsonObject(text: string | undefined): Record<string, unknown> | null {
  try {
    return asObject(JSON.parse(text as string)) ?? null;
  } catch {
    return null;
  }
}

async function scanRevisionPolicy(
  tree: ReadonlyMap<string, TreeObjectEntry>,
  read: (file: string) => Promise<string | undefined>,
  paths: Set<string>,
  globs: Set<string>,
  recordError: (file: string, message: string) => void,
): Promise<void> {
  const queue = new Map<string, { kind: ConfigKind; fromExecutable: boolean }>();
  for (const file of tree.keys()) {
    const kind = configRootKind(file, true);
    if (kind) queue.set(file, { kind, fromExecutable: false });
  }

  const bootstrapEntry = tree.get(".superman/ci/bootstrap.json");
  if (bootstrapEntry) {
    const bootstrapObj = REGULAR_FILE_MODE.test(bootstrapEntry.mode)
      ? parseStrictJsonObject(await read(".superman/ci/bootstrap.json"))
      : null;
    const declared = bootstrapObj !== null ? bootstrapObj.policyInputs : undefined;
    if (!Array.isArray(declared) || !declared.every(isSafeRelativeInventoryPath)) {
      recordError(".superman/ci/bootstrap.json", "G4: Cannot establish reviewed policy input inventory");
    } else {
      for (const declaredFile of declared) queue.set(declaredFile, { kind: "other", fromExecutable: false });
    }
  }

  for (const [file, { kind, fromExecutable }] of queue) {
    paths.add(file);
    if (matchesAnchored(KNOWLEDGE_PATTERNS, file, { caseInsensitive: true })) {
      recordError(file, "G4: Governing policy cannot live under writable knowledge roots");
    }
    const entry = tree.get(file);
    if (!entry || !REGULAR_FILE_MODE.test(entry.mode)) {
      recordError(file, "G4: Effective policy inputs must exist as regular files, not aliases or symlinks");
      continue;
    }
    const text = (await read(file)) ?? "";
    try {
      const effectiveKind = configRootKind(file, true) ?? kind;
      const refs = strictExtractRefs(file, text, effectiveKind, fromExecutable);
      const pkgText = await read("package.json");
      const packageName = pkgText !== undefined ? asObject(JSON.parse(pkgText))?.name : undefined;
      for (const item of refs) {
        assertSafePolicyRef(item.ref, packageName);
        if (!item.fromRoot && !item.ref.startsWith(".")) {
          if (item.ref.split("/").includes("..")) {
            throw new Error("Escaped policy identities require reviewed input modeling");
          }
          const reviewed =
            file === "vitest.config.ts" || file === "vitest.config.stryker.ts"
              ? await isReviewedVitestHelper(file, item.ref, tree, read)
              : await isReviewedNestedVitestImport(file, item.ref, tree, read);
          if (reviewed) continue;
          throw new Error("Package policy resolution requires reviewed input modeling");
        }
        const resolved = resolveStrictLocalRef(file, item.ref, tree, Boolean(item.fromRoot), packageName);
        const childFromExecutable = /\.[cm]?[jt]sx?$/iu.test(file) || (fromExecutable && !/\.jsonc?$/iu.test(file));
        queue.set(resolved, { kind: item.kind, fromExecutable: childFromExecutable });
      }
    } catch (error) {
      const detail = error instanceof Error ? error.message : "invalid config";
      recordError(file, `G4: Cannot establish effective policy: ${detail}`);
    }
  }

  const configEntry = tree.get("superman.config.json");
  if (configEntry) {
    const parsed = REGULAR_FILE_MODE.test(configEntry.mode)
      ? parseStrictJsonObject(await read("superman.config.json"))
      : null;
    const extra = parsed !== null ? (asObject(parsed.paths)?.protected ?? []) : undefined;
    if (!Array.isArray(extra) || !extra.every((item): item is string => typeof item === "string")) {
      recordError("superman.config.json", "G4: Cannot establish configured protected paths");
    } else {
      for (const pattern of extra) globs.add(pattern);
    }
  }
}

export async function collectProtectedRevisions(
  cwd: string,
  revisions: readonly string[],
  config?: SupermanConfig,
  target?: GitTarget,
): Promise<EffectivePolicyResult> {
  const paths = new Set<string>();
  const globs = new Set<string>(builtInProtectedPaths());
  if (config) {
    for (const pattern of config.paths.protected) globs.add(pattern);
  }
  const errors = new Map<string, string>();
  const recordError = (file: string, message: string) => {
    errors.set(`${file}\0${message}`, message);
  };
  const blobCache = new Map<string, Promise<string | undefined>>();

  for (const revision of revisions) {
    const entries = await lsTreeEntries(cwd, revision, target);
    if (!entries) {
      recordError(revision, "G4: Cannot read revision tree");
      continue;
    }
    const tree = new Map<string, TreeObjectEntry>(entries.map((entry) => [entry.path, entry]));
    const read = (file: string): Promise<string | undefined> => {
      const entry = tree.get(file);
      if (!entry) return Promise.resolve(undefined);
      let pending = blobCache.get(entry.oid);
      if (!pending) {
        pending = showBlob(cwd, revision, file, target);
        blobCache.set(entry.oid, pending);
      }
      return pending;
    };
    await scanRevisionPolicy(tree, read, paths, globs, recordError);
  }

  return {
    paths: [...paths].sort(comparePath),
    globs: [...globs],
    errors: [...errors.entries()]
      .map(([key, message]) => ({ file: key.slice(0, key.indexOf("\0")), message }))
      .sort((left, right) => comparePath(left.file, right.file) || comparePath(left.message, right.message)),
  };
}
