/**
 * Effective config-closure discovery for G4. A protected config such as
 * `tsconfig.json`, `biome.jsonc`, `lefthook.yml`, `vitest.config.ts`,
 * `stryker.config.json`, `deno.json(c)`, `.superman/runtime.json` or
 * `.archgate/config.json` may pull in local files through `extends`,
 * `references`, `include`, `importMap` or static module imports. Every file
 * reached through that closure across the staged index, `HEAD` and merge
 * parents is protected on a `ticket/*` branch even when its filename matches
 * no root glob.
 */
import { posix } from "node:path";
import { type GitTarget, lsStagedObjects, lsTreeObjects, mergeParents, showBlob } from "../git.ts";

type EffectiveConfigError = { file: string; message: string };
export type EffectiveConfigResult = { paths: string[]; errors: EffectiveConfigError[] };

type ConfigKind = "tsconfig" | "biome" | "stryker" | "deno" | "runtime" | "archgate" | "hook" | "js" | "other";
type ConfigRef = { ref: string; kind: ConfigKind; fromRoot?: boolean };

const JS_IMPORT =
  /(?:^|[;\r\n\u2028\u2029}])\s*(?:import\s+(?:[^;]*?\sfrom\s*)?|export\s+[^;]*?\sfrom\s*)["']([^"']+)["']|\b(?:require|import)\s*\(\s*["']([^"']+)["']\s*\)/gu;

function comparePath(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function configRootKind(file: string): ConfigKind | undefined {
  const normalized = file.normalize("NFC");
  if (/(?:^|\/)tsconfig[^/]*\.json$/iu.test(normalized)) return "tsconfig";
  if (/(?:^|\/)biome\.jsonc?$/iu.test(normalized)) return "biome";
  if (/(?:^|\/)stryker\.config\.[^/]+$/iu.test(normalized)) return "stryker";
  if (/(?:^|\/)(?:deno\.jsonc?|import_map[^/]*\.json)$/iu.test(normalized)) return "deno";
  if (/^\.superman\/runtime\.json$/iu.test(normalized)) return "runtime";
  if (/^\.superman\/deno\.json$/iu.test(normalized)) return "deno";
  if (/^\.archgate\/.*\.(?:jsonc?|[cm]?[jt]sx?)$/iu.test(normalized)) return "archgate";
  if (/(?:^|\/)\.?lefthook[^/]*\.(?:ya?ml|toml|jsonc?)$/iu.test(normalized)) return "hook";
  if (/(?:^|\/)(?:vitest\.config\.[^/]+|\.pnpmfile\.[cm]?js)$/iu.test(normalized)) return "js";
  if (/(?:^|\/)(?:knip\.jsonc?|\.jscpd\.json)$/iu.test(normalized)) return "other";
  return undefined;
}

/** Comment- and trailing-comma-safe JSONC parser without dependencies. */
export function parseJsonc(text: string): Record<string, unknown> | undefined {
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
      if (end < 0) return undefined;
      cleaned += " ";
      resume = end + 2;
    } else {
      if (character === "}" || character === "]") cleaned = cleaned.replace(/,\s*$/u, "");
      cleaned += character;
    }
  }
  try {
    const value: unknown = JSON.parse(cleaned);
    return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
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
  const candidates = [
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
  for (const candidate of candidates) {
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

/**
 * Pure closure resolver over a file inventory and async content reader.
 * Returns only files pulled in by config references (sorted), not the roots
 * themselves (which `paths.protected` already owns), plus any unparsable
 * protected JSON/JSONC configs so G4 fails closed.
 */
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

/**
 * Inspect both the staged index (`:0`) and base trees (`HEAD` plus any
 * `MERGE_HEAD` parents) so deleting or renaming an effective-config target
 * cannot drop it out of G4's closure. Blob reads are deduplicated by Git OID
 * across `:0` and parent trees so unchanged configs spawn `git show` once.
 */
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
