/**
 * Conservative Elixir `mix.exs` lexical normalizer and manifest parser
 * (Ticket 16). Masks comments, heredocs, strings, charlists, and `?` char
 * literals before scanning keywords so documentation/description strings can
 * never hijack `app:`, `apps_path:`, `test_paths:`, `elixirc_paths:`, `deps:`,
 * `in_umbrella:`, or `path:` extraction, and fails closed on dynamic forms,
 * sigils, nested interpolation literals, duplicate keys, atom-tuple keywords,
 * and non-trivial string escapes.
 */
import { compareText } from "./forceFull.ts";

const INTERP_UNSAFE_CHARS = new Set(['"', "'", "#", "?", "~"]);

function isValidAfterValue(after: string): boolean {
  return /^(?:\s*(?:,|\}|\]|\)|;|\bend\b|$)|[ \t]*\r?\n\s*(?:defp?\b|@))/u.test(after);
}

/** Validates one relative path segment against empty/traversal segments, leading flags, and ExUnit `:line` filters. */
export function isSafeElixirPathSegment(segment: string): boolean {
  return (
    segment.length > 0 && segment !== "." && segment !== ".." && !segment.startsWith("-") && !segment.includes(":")
  );
}

export type ParsedElixirApp = {
  name: string;
  dir: string;
  testPaths: string[];
  explicitTestPaths: boolean;
  elixircPaths: string[];
  deps: string[];
  pathDeps: string[];
};

export type LexedElixir = {
  masked: string;
  literals: (string | undefined)[];
};

type LexMode = "code" | "comment" | "str" | "charlist" | "heredoc-dbl" | "heredoc-sgl";

type LexState = {
  mode: LexMode;
  skip: number;
  escaped: boolean;
  interpDepth: number;
  buf: string;
  interpolated: boolean;
  out: string;
  literals: (string | undefined)[];
  error?: string;
};

function isSigilStart(source: string, index: number): boolean {
  const sigilStart = /~(?:[a-z]|[A-Z][A-Z0-9]*)[/|"'([{<]/uy;
  sigilStart.lastIndex = index;
  return sigilStart.test(source);
}

function stepInterpChar(state: LexState, ch: string): void {
  if (ch === "{") state.interpDepth += 1;
  else if (ch === "}") state.interpDepth -= 1;
  else if (INTERP_UNSAFE_CHARS.has(ch)) state.error = "unsupported nested literal in string interpolation";
}

function stepCodeChar(state: LexState, source: string, index: number, ch: string): void {
  if (ch === "#") {
    state.mode = "comment";
    return;
  }
  if (isSigilStart(source, index)) {
    state.error = "unsupported sigil literal in mix.exs";
    return;
  }
  const triple = source.slice(index, index + 3);
  if (triple === '"""' || triple === "'''") {
    state.mode = triple === '"""' ? "heredoc-dbl" : "heredoc-sgl";
    state.skip = 2;
    return;
  }
  if (ch === '"') {
    state.mode = "str";
    return;
  }
  if (ch === "'") {
    state.mode = "charlist";
    return;
  }
  const prevIdent = index > 0 && /[A-Za-z0-9_]/u.test(source[index - 1] as string);
  if (ch === "?" && !prevIdent) {
    state.skip = source[index + 1] === "\\" ? 2 : 1;
    state.out += "0";
    return;
  }
  state.out += ch;
}

function stepQuotedString(state: LexState, source: string, index: number, ch: string): void {
  if (state.escaped) {
    state.escaped = false;
    if (ch !== "\\" && ch !== '"') state.interpolated = true;
    state.buf += ch;
    return;
  }
  if (ch === "\\") {
    state.escaped = true;
    return;
  }
  if (ch === '"') {
    const id = state.literals.length;
    state.literals.push(state.interpolated ? undefined : state.buf);
    state.out += `"__S${String(id)}__"`;
    state.buf = "";
    state.interpolated = false;
    state.mode = "code";
    return;
  }
  if (ch === "#" && source[index + 1] === "{") {
    state.interpolated = true;
    state.interpDepth = 1;
    state.skip = 1;
    return;
  }
  state.buf += ch;
}

function stepNonStringQuotedChar(state: LexState, source: string, index: number, ch: string): void {
  if (state.escaped) {
    state.escaped = false;
  } else if (ch === "\\") {
    state.escaped = true;
  } else if (ch === "#" && source[index + 1] === "{") {
    state.interpDepth = 1;
    state.skip = 1;
  } else if (state.mode === "charlist" && ch === "'") {
    state.mode = "code";
    state.out += " ";
  } else if (
    (state.mode === "heredoc-dbl" && source.slice(index, index + 3) === '"""') ||
    (state.mode === "heredoc-sgl" && source.slice(index, index + 3) === "'''")
  ) {
    state.mode = "code";
    state.skip = 2;
    state.out += " ";
  }
}

function stepQuotedChar(state: LexState, source: string, index: number, ch: string): void {
  if (state.mode === "comment") {
    if (ch === "\n") {
      state.mode = "code";
      state.out += "\n";
    }
    return;
  }
  if (state.interpDepth > 0) {
    stepInterpChar(state, ch);
    return;
  }
  if (state.mode === "str") {
    stepQuotedString(state, source, index, ch);
    return;
  }
  stepNonStringQuotedChar(state, source, index, ch);
}

/** Lexes Elixir source using exact UTF-16 code-unit offsets, stripping comments and masking literals. */
export function lexElixir(source: string): { ok: true; lexed: LexedElixir } | { ok: false; reason: string } {
  const state: LexState = {
    mode: "code",
    skip: 0,
    escaped: false,
    interpDepth: 0,
    buf: "",
    interpolated: false,
    out: "",
    literals: [],
  };
  for (const [index, ch] of source.split("").entries()) {
    if (state.skip > 0) {
      state.skip -= 1;
      continue;
    }
    if (state.mode === "code") stepCodeChar(state, source, index, ch);
    else stepQuotedChar(state, source, index, ch);
    if (state.error) return { ok: false, reason: state.error };
  }
  if (state.mode !== "code" && state.mode !== "comment") {
    return { ok: false, reason: "unterminated string or heredoc literal" };
  }
  return { ok: true, lexed: { masked: state.out, literals: state.literals } };
}

function resolvePlaceholder(token: string, literals: readonly (string | undefined)[]): string | undefined {
  const match = /^"__S(\d+)__"$/u.exec(token);
  return match ? literals[Number(match[1])] : undefined;
}

function parseAtomToken(token: string, literals: readonly (string | undefined)[]): string | undefined {
  const quoted = resolvePlaceholder(token.slice(1), literals);
  if (quoted !== undefined) return /^[A-Za-z0-9_]+$/u.test(quoted) ? quoted : undefined;
  return token.startsWith(':"') ? undefined : token.slice(1);
}

function safeRelativeDir(raw: string): string | undefined {
  const normalized = raw.replaceAll("\\", "/").replace(/\/$/u, "");
  return normalized.split("/").every(isSafeElixirPathSegment) ? normalized : undefined;
}

function checkSingleKeywordKey(
  masked: string,
  key: string,
  label: string,
): { ok: true; present: boolean } | { ok: false; reason: string } {
  if (new RegExp(`:${key}\\b`, "u").test(masked)) {
    return { ok: false, reason: `${label} uses non-keyword :${key} syntax` };
  }
  const matches = [...masked.matchAll(new RegExp(`\\b${key}:`, "gu"))];
  if (matches.length > 1) return { ok: false, reason: `${label} declares multiple ${key} entries` };
  return { ok: true, present: matches.length === 1 };
}

/** Extracts a unique static `app: :atom` declaration from lexed `mix.exs`, failing closed on duplicates. */
export function parseAppAtom(
  lexed: LexedElixir,
  label: string,
): { ok: true; app?: string } | { ok: false; reason: string } {
  const matches = [...lexed.masked.matchAll(/\bapp:\s+(:(?:"__S\d+__"|[a-z][A-Za-z0-9_]*))/gu)];
  if (matches.length === 0) return { ok: true };
  if (matches.length > 1) return { ok: false, reason: `${label} declares multiple app entries` };
  const atom = parseAtomToken((matches[0] as RegExpExecArray)[1] as string, lexed.literals);
  if (!atom) return { ok: false, reason: `${label} does not declare a static app atom` };
  return { ok: true, app: atom };
}

function extractBalancedList(source: string, openIndex: number): { inner: string; endIndex: number } | undefined {
  let depth = 0;
  for (const [offset, ch] of source.slice(openIndex).split("").entries()) {
    if (ch === "[") depth += 1;
    else if (ch === "]") {
      depth -= 1;
      if (depth === 0) return { inner: source.slice(openIndex + 1, openIndex + offset), endIndex: openIndex + offset };
    }
  }
  return undefined;
}

function extractValidatedList(
  source: string,
  openIndex: number,
  reason: string,
): { ok: true; inner: string } | { ok: false; reason: string } {
  const list = extractBalancedList(source, openIndex);
  if (!list || !isValidAfterValue(source.slice(list.endIndex + 1))) return { ok: false, reason };
  return { ok: true, inner: list.inner };
}

function adjustBracketDepth(depth: number, ch: string): number {
  if (ch === "{" || ch === "[" || ch === "(") return depth + 1;
  if (ch === "}" || ch === "]" || ch === ")") return depth - 1;
  return depth;
}

function isSingleBalancedTuple(element: string): boolean {
  let depth = 0;
  for (const [index, ch] of element.split("").entries()) {
    depth = adjustBracketDepth(depth, ch);
    if (depth === 0) return index === element.length - 1;
  }
  return false;
}

function splitTopLevelElements(inner: string): string[] {
  const items: string[] = [];
  let depth = 0;
  let buf = "";
  for (const ch of inner) {
    depth = adjustBracketDepth(depth, ch);
    if (ch === "," && depth === 0) {
      items.push(buf.trim());
      buf = "";
    } else {
      buf += ch;
    }
  }
  if (buf.trim()) items.push(buf.trim());
  return items;
}

function parseSafeStringList(params: {
  inner: string;
  literals: readonly (string | undefined)[];
  label: string;
  field: string;
}): { ok: true; dirs: string[] } | { ok: false; reason: string } {
  const { inner, literals, label, field } = params;
  const rawItems = splitTopLevelElements(inner);
  if (rawItems.length === 0) return { ok: false, reason: `${label} declares empty ${field}` };
  const dirs: string[] = [];
  for (const item of rawItems) {
    const raw = resolvePlaceholder(item, literals);
    if (raw === undefined) return { ok: false, reason: `${label} uses non-literal ${field}` };
    const normalized = safeRelativeDir(raw);
    if (!normalized) return { ok: false, reason: `${label} uses unsafe ${field} entry` };
    dirs.push(normalized);
  }
  return { ok: true, dirs: [...new Set(dirs)].sort(compareText) };
}

function parseTestPaths(
  lexed: LexedElixir,
  label: string,
): { ok: true; testPaths: string[]; explicit: boolean } | { ok: false; reason: string } {
  const keyCheck = checkSingleKeywordKey(lexed.masked, "test_paths", label);
  if (!keyCheck.ok) return keyCheck;
  if (!keyCheck.present) return { ok: true, testPaths: ["test"], explicit: false };
  const match = /\btest_paths:\s+\[/u.exec(lexed.masked);
  if (!match) return { ok: false, reason: `${label} uses non-literal test_paths` };
  const list = extractValidatedList(
    lexed.masked,
    match.index + match[0].length - 1,
    `${label} uses non-literal test_paths`,
  );
  if (!list.ok) return list;
  const parsed = parseSafeStringList({ inner: list.inner, literals: lexed.literals, label, field: "test_paths" });
  return parsed.ok ? { ok: true, testPaths: parsed.dirs, explicit: true } : parsed;
}

function parseElixircPathDefs(
  lexed: LexedElixir,
  label: string,
): { ok: true; elixircPaths: string[] } | { ok: false; reason: string } {
  const allDefs = [...lexed.masked.matchAll(/\bdefp?\s+elixirc_paths\b/gu)];
  const staticDefs = [...lexed.masked.matchAll(/\bdefp?\s+elixirc_paths\([^)]*\)\s*(?:,\s*do:|do\b)\s*\[/gu)];
  if (allDefs.length === 0 || allDefs.length !== staticDefs.length) {
    return { ok: false, reason: `${label} uses dynamic elixirc_paths` };
  }
  const combined = new Set<string>();
  for (const defMatch of staticDefs) {
    const list = extractValidatedList(
      lexed.masked,
      defMatch.index + defMatch[0].length - 1,
      `${label} uses dynamic elixirc_paths`,
    );
    if (!list.ok) return list;
    const parsed = parseSafeStringList({ inner: list.inner, literals: lexed.literals, label, field: "elixirc_paths" });
    if (!parsed.ok) return parsed;
    for (const dir of parsed.dirs) combined.add(dir);
  }
  return { ok: true, elixircPaths: [...combined] };
}

function parseElixircPaths(
  lexed: LexedElixir,
  label: string,
): { ok: true; elixircPaths: string[] } | { ok: false; reason: string } {
  const keyCheck = checkSingleKeywordKey(lexed.masked, "elixirc_paths", label);
  if (!keyCheck.ok) return keyCheck;
  if (!keyCheck.present) return { ok: true, elixircPaths: ["lib"] };
  const inline = /\belixirc_paths:\s+\[/u.exec(lexed.masked);
  if (inline) {
    const list = extractValidatedList(
      lexed.masked,
      inline.index + inline[0].length - 1,
      `${label} uses dynamic elixirc_paths`,
    );
    if (!list.ok) return list;
    const parsed = parseSafeStringList({ inner: list.inner, literals: lexed.literals, label, field: "elixirc_paths" });
    return parsed.ok ? { ok: true, elixircPaths: parsed.dirs } : parsed;
  }
  const fnRef = /\belixirc_paths:\s+elixirc_paths\(\s*Mix\.env\(\s*\)\s*\)/u.exec(lexed.masked);
  if (!fnRef || !isValidAfterValue(lexed.masked.slice(fnRef.index + fnRef[0].length))) {
    return { ok: false, reason: `${label} uses dynamic elixirc_paths` };
  }
  return parseElixircPathDefs(lexed, label);
}

function findEnclosingTuple(source: string, fromIndex: number): string | undefined {
  let depth = 0;
  for (const [step, ch] of source.slice(0, fromIndex).split("").reverse().entries()) {
    if (ch === "}") depth += 1;
    else if (ch === "{") {
      if (depth === 0) return source.slice(fromIndex - step - 1);
      depth -= 1;
    }
  }
  return undefined;
}

function parseInUmbrellaDeps(
  lexed: LexedElixir,
  label: string,
): { ok: true; deps: string[] } | { ok: false; reason: string } {
  const deps = new Set<string>();
  const pattern = /(?:\bin_umbrella:|:in_umbrella\b)/gu;
  for (const match of lexed.masked.matchAll(pattern)) {
    if (match[0] === ":in_umbrella") {
      return { ok: false, reason: `${label} uses non-keyword :in_umbrella syntax` };
    }
    const after = lexed.masked.slice(match.index + match[0].length);
    const valMatch = /^\s+(true|false)\b/u.exec(after);
    if (!valMatch || !isValidAfterValue(after.slice(valMatch[0].length))) {
      return { ok: false, reason: `${label} uses non-literal in_umbrella option` };
    }
    if (valMatch[1] === "false") continue;
    const tuple = findEnclosingTuple(lexed.masked, match.index);
    const depMatch = /^\{\s*(:(?:"__S\d+__"|[a-z][A-Za-z0-9_]*))\s*,/u.exec(tuple ?? "");
    const depAtom = depMatch ? parseAtomToken(depMatch[1] as string, lexed.literals) : undefined;
    if (!depAtom) return { ok: false, reason: `${label} uses dynamic in_umbrella dependency` };
    deps.add(depAtom);
  }
  return { ok: true, deps: [...deps].sort(compareText) };
}

function extractDepsListInner(
  lexed: LexedElixir,
  label: string,
): { ok: true; inner?: string } | { ok: false; reason: string } {
  const keyCheck = checkSingleKeywordKey(lexed.masked, "deps", label);
  if (!keyCheck.ok) return keyCheck;
  if (!keyCheck.present) return { ok: true };
  const reason = `${label} uses dynamic deps expression`;
  const inline = /\bdeps:\s+\[/u.exec(lexed.masked);
  if (inline) return extractValidatedList(lexed.masked, inline.index + inline[0].length - 1, reason);
  const fnRef = /\bdeps:\s+deps\(\s*\)/u.exec(lexed.masked);
  if (!fnRef || !isValidAfterValue(lexed.masked.slice(fnRef.index + fnRef[0].length))) return { ok: false, reason };
  const allDefs = [...lexed.masked.matchAll(/\bdefp?\s+deps\b/gu)];
  const staticDef = /\bdefp?\s+deps(?:\(\s*\))?\s*(?:,\s*do:|do\b)\s*\[/u.exec(lexed.masked);
  if (allDefs.length !== 1 || !staticDef) return { ok: false, reason };
  return extractValidatedList(lexed.masked, staticDef.index + staticDef[0].length - 1, reason);
}

function parseDepElementPath(
  element: string,
  literals: readonly (string | undefined)[],
  label: string,
): { ok: true; pathDep?: string } | { ok: false; reason: string } {
  if (!isSingleBalancedTuple(element)) return { ok: false, reason: `${label} uses dynamic deps entry` };
  const depMatch = /^\{\s*(:(?:"__S\d+__"|[a-z][A-Za-z0-9_]*))\s*,/u.exec(element);
  const depAtom = depMatch ? parseAtomToken(depMatch[1] as string, literals) : undefined;
  if (!depAtom) return { ok: false, reason: `${label} uses dynamic deps entry` };
  if (/:path\b/u.test(element)) return { ok: false, reason: `${label} uses dynamic path dependency` };
  if (!/\bpath:/u.test(element)) return { ok: true };
  const pathMatch = /\bpath:\s+("__S\d+__")/u.exec(element);
  const afterPath = pathMatch ? element.slice(pathMatch.index + pathMatch[0].length) : "";
  const rel =
    pathMatch && isValidAfterValue(afterPath) ? resolvePlaceholder(pathMatch[1] as string, literals) : undefined;
  if (!rel || rel.startsWith("/")) return { ok: false, reason: `${label} uses dynamic path dependency` };
  return { ok: true, pathDep: rel };
}

function parseDepsBlock(
  lexed: LexedElixir,
  label: string,
): { ok: true; pathDeps: string[] } | { ok: false; reason: string } {
  const extracted = extractDepsListInner(lexed, label);
  if (!extracted.ok) return extracted;
  if (extracted.inner === undefined) return { ok: true, pathDeps: [] };
  const pathDeps = new Set<string>();
  for (const element of splitTopLevelElements(extracted.inner)) {
    const parsed = parseDepElementPath(element, lexed.literals, label);
    if (!parsed.ok) return parsed;
    if (parsed.pathDep) pathDeps.add(parsed.pathDep);
  }
  return { ok: true, pathDeps: [...pathDeps].sort(compareText) };
}

/** Parses optional `apps_path:` from lexed root `mix.exs`, rejecting atom-tuple, duplicate, or dynamic forms. */
export function parseRootAppsPath(lexed: LexedElixir): { ok: true; appsPath?: string } | { ok: false; reason: string } {
  const keyCheck = checkSingleKeywordKey(lexed.masked, "apps_path", "root mix.exs");
  if (!keyCheck.ok) return keyCheck;
  if (!keyCheck.present) return { ok: true };
  const match = /\bapps_path:\s+("__S\d+__")/u.exec(lexed.masked);
  if (!match || !isValidAfterValue(lexed.masked.slice(match.index + match[0].length))) {
    return { ok: false, reason: "root mix.exs uses non-literal apps_path" };
  }
  const raw = resolvePlaceholder(match[1] as string, lexed.literals);
  if (raw === undefined) return { ok: false, reason: "root mix.exs uses non-literal apps_path" };
  const dir = safeRelativeDir(raw);
  if (!dir) return { ok: false, reason: "root mix.exs uses invalid apps_path" };
  return { ok: true, appsPath: dir };
}

/** Parses and conservatively validates one app's `mix.exs` manifest. */
export function parseAppMixExs(
  source: string,
  dir: string,
): { ok: true; app: ParsedElixirApp } | { ok: false; reason: string } {
  const label = dir ? `${dir}/mix.exs` : "mix.exs";
  const lexRes = lexElixir(source);
  if (!lexRes.ok) return { ok: false, reason: `${label}: ${lexRes.reason}` };
  const appRes = parseAppAtom(lexRes.lexed, label);
  if (!appRes.ok) return appRes;
  if (!appRes.app) return { ok: false, reason: `${label} does not declare a static app atom` };
  const testPaths = parseTestPaths(lexRes.lexed, label);
  if (!testPaths.ok) return testPaths;
  const elixircPaths = parseElixircPaths(lexRes.lexed, label);
  if (!elixircPaths.ok) return elixircPaths;
  const depsBlock = parseDepsBlock(lexRes.lexed, label);
  if (!depsBlock.ok) return depsBlock;
  const inUmbrella = parseInUmbrellaDeps(lexRes.lexed, label);
  if (!inUmbrella.ok) return inUmbrella;
  return {
    ok: true,
    app: {
      name: appRes.app,
      dir,
      testPaths: testPaths.testPaths,
      explicitTestPaths: testPaths.explicit,
      elixircPaths: elixircPaths.elixircPaths,
      deps: inUmbrella.deps,
      pathDeps: depsBlock.pathDeps,
    },
  };
}
