import { compareText, normalizeRepoPath } from "./forceFull.ts";

const ARCHIVE_SUFFIXES = [".tar.gz", ".tgz", ".zip", ".tar.bz2", ".tar.xz"];
const UNMODELED_EXTENSIONS = new Set(["CPP", "TemplateHaskell", "TemplateHaskellQuotes", "QuasiQuotes"]);
const UNMODELED_GHC_OPTS = new Set([
  "-XCPP",
  "-XTemplateHaskell",
  "-XTemplateHaskellQuotes",
  "-XQuasiQuotes",
  "-cpp",
  "-F",
  "-fplugin",
]);
const EXTERNAL_GHC_FLAG_PREFIXES = [
  "-I",
  "-L",
  "-optP-I",
  "-optc-I",
  "-optl-L",
  "-include",
  "-optP-include",
  "-optc-include",
];
const UNMODELED_GHC_PREFIXES = [
  "-fplugin=",
  "-fplugin-library",
  "-plugin-package",
  "-optP",
  "-optF",
  "-pgmF",
  "-pgmP",
  "-pgmL",
  "-pgmc",
  "-pgml",
];
const GHC_OPTION_FIELDS = new Set(["ghc-options", "ghc-prof-options", "ghc-shared-options"]);
const INCLUDE_LIB_OPTION_FIELDS = new Set(["cc-options", "ld-options", "cxx-options", "asm-options", "cmm-options"]);
const PREPROCESSOR_OPTION_FIELDS = new Set([
  "cpp-options",
  "hsc2hs-options",
  "cpphs-options",
  "c2hs-options",
  "alex-options",
  "happy-options",
]);
const LITERATE_SOURCE_EXTS = [".lhs", ".lhs-boot", ".lhsig"];

const TOP_PATH_FIELDS = new Set([
  "extra-source-files",
  "extra-doc-files",
  "data-files",
  "data-dir",
  "extra-tmp-files",
  "license-file",
  "license-files",
]);

const COMPONENT_PATH_FIELDS = new Set([
  "hs-source-dirs",
  "include-dirs",
  "extra-lib-dirs",
  "main-is",
  "c-sources",
  "cxx-sources",
  "asm-sources",
  "cmm-sources",
  "js-sources",
  "includes",
  "install-includes",
  "extra-source-files",
  "data-files",
]);

const COMPONENT_SECTIONS = new Set([
  "library",
  "executable",
  "test-suite",
  "benchmark",
  "foreign-library",
  "custom-setup",
]);

const ALLOWED_SETUP_EXTRAS = new Set(["main :: IO ()", "module Main where", "module Main (main) where"]);
const IGNORED_SECTIONS = new Set(["flag", "source-repository"]);

export type ParsedCabalProject = {
  packageEntries: string[];
  optionalEntries: string[];
  unresolvedReasons: string[];
};

export type ParsedStackYaml = {
  packageDirs: string[];
  unresolvedReasons: string[];
};

export type ParsedCabalFile = {
  name: string;
  hasTestSuite: boolean;
  buildDepends: string[];
  sourcePaths: string[];
  unresolvedReasons: string[];
};

type StackSectionKind = "packages" | "extra-deps" | "ghc-options" | "other";

function isCabalCommentLine(rawLine: string): boolean {
  return rawLine.trimStart().startsWith("--");
}

function stripYamlComment(rawLine: string): string {
  let quote: "" | "'" | '"' = "";
  const chars = [...rawLine];
  for (const [i, ch] of chars.entries()) {
    if (quote) {
      if (ch === quote) quote = "";
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (ch === "#" && (i === 0 || /\s/u.test(chars[i - 1] as string))) {
      return chars.slice(0, i).join("");
    }
  }
  return rawLine;
}

function lineIndent(rawLine: string, context: string): number {
  const trimmed = rawLine.trimStart();
  const prefix = rawLine.slice(0, rawLine.length - trimmed.length);
  if (prefix.includes("\t")) throw new Error(`${context}: tab indentation is not supported`);
  return prefix.length;
}

function splitQuotedTokens(raw: string, allowCommas: boolean): string[] {
  const tokens: string[] = [];
  let current = "";
  let inQuotes = false;
  for (const ch of raw) {
    if (ch === '"') {
      inQuotes = !inQuotes;
      continue;
    }
    if (!inQuotes && (/\s/u.test(ch) || (allowCommas && ch === ","))) {
      if (current) tokens.push(current);
      current = "";
      continue;
    }
    current += ch;
  }
  if (inQuotes) throw new Error(`unclosed quote in Haskell manifest field: ${raw}`);
  if (current) tokens.push(current);
  return tokens;
}

function validateSafeLocalPath(rawToken: string, label: string): string {
  const replaced = rawToken.replaceAll("\\", "/");
  const lower = replaced.toLowerCase();
  if (replaced.includes("://") || ARCHIVE_SUFFIXES.some((ext) => lower.endsWith(ext))) {
    throw new Error(`unsupported remote or archive path in ${label}: ${rawToken}`);
  }
  if (replaced.startsWith("/") || /^[A-Za-z]:/u.test(replaced)) {
    throw new Error(`absolute path outside repository in ${label}: ${rawToken}`);
  }
  const normalized = normalizeRepoPath(replaced).replace(/\/$/u, "");
  if (normalized === ".." || normalized.startsWith("../")) {
    throw new Error(`escaping path outside package or repository in ${label}: ${rawToken}`);
  }
  return normalized;
}

function inspectIncludeLibFlags(tokens: readonly string[], context: string): void {
  for (const token of tokens) {
    if (token.startsWith("-I") || token.startsWith("-L") || token.startsWith("-include")) {
      throw new Error(`${context}: external include/lib flag is not supported: ${token}`);
    }
  }
}

function inspectGhcOptions(tokens: readonly string[], context: string, target: string[]): void {
  for (const token of tokens) {
    if (
      EXTERNAL_GHC_FLAG_PREFIXES.some((prefix) => token.startsWith(prefix)) ||
      (token.startsWith("-i") && token.length > 2)
    ) {
      throw new Error(`${context}: external include/lib flag is not supported: ${token}`);
    }
    if (UNMODELED_GHC_OPTS.has(token) || UNMODELED_GHC_PREFIXES.some((prefix) => token.startsWith(prefix))) {
      target.push(`${context} enables ${token} (unmodeled compile-time/generated inputs)`);
    }
  }
}

function applySharedOptionField(key: string, rawVal: string, labelPrefix: string, unresolvedReasons: string[]): void {
  if (GHC_OPTION_FIELDS.has(key)) {
    inspectGhcOptions(splitQuotedTokens(rawVal, false), `${labelPrefix}${key}`, unresolvedReasons);
  } else if (PREPROCESSOR_OPTION_FIELDS.has(key) && rawVal) {
    inspectIncludeLibFlags(splitQuotedTokens(rawVal, false), `${labelPrefix}${key}`);
    unresolvedReasons.push(`${labelPrefix}sets ${key} (unresolved preprocessor condition)`);
  } else if (INCLUDE_LIB_OPTION_FIELDS.has(key)) {
    inspectIncludeLibFlags(splitQuotedTokens(rawVal, false), `${labelPrefix}${key}`);
  }
}

function parseCabalKey(trimmed: string): { key: string; val: string } | null {
  const colon = trimmed.indexOf(":");
  if (colon === -1) return null;
  const rawKey = trimmed.slice(0, colon).trim();
  if (!/^[A-Za-z][A-Za-z0-9-]*$/u.test(rawKey)) return null;
  return { key: rawKey.toLowerCase(), val: trimmed.slice(colon + 1).trim() };
}

type ProjectActiveField = { key: string; indent: number; values: string[] };

type ProjectParseState = {
  packageRaw: string[];
  optionalRaw: string[];
  unresolvedReasons: string[];
};

function flushProjectField(state: ProjectParseState, field: ProjectActiveField | null): void {
  if (!field) return;
  const raw = field.values.join(" ");
  if (field.key === "packages") {
    state.packageRaw.push(raw);
  } else if (field.key === "optional-packages") {
    state.optionalRaw.push(raw);
  } else if ((field.key === "extra-include-dirs" || field.key === "extra-lib-dirs") && raw) {
    throw new Error(`unsupported cabal.project ${field.key} directive: ${raw}`);
  } else {
    applySharedOptionField(field.key, raw, "cabal.project ", state.unresolvedReasons);
  }
}

function openCabalProjectHeader(trimmed: string, indent: number): ProjectActiveField | null {
  if (trimmed.includes("{") || trimmed.includes("}")) {
    throw new Error(`unsupported brace-delimited cabal.project syntax: ${trimmed}`);
  }
  const lower = trimmed.toLowerCase();
  if (/^source-repository-package\b/u.test(lower)) {
    throw new Error("unsupported cabal.project directive: source-repository-package");
  }
  if (/^(?:if|elif|else)\b/u.test(lower)) {
    throw new Error(`unsupported cabal.project conditional: ${trimmed}`);
  }
  const parsed = parseCabalKey(trimmed);
  if (!parsed) {
    if (trimmed.includes(":")) throw new Error(`malformed cabal.project field: ${trimmed}`);
    return null;
  }
  if (parsed.key === "import") throw new Error("unsupported cabal.project directive: import");
  return { key: parsed.key, indent, values: parsed.val ? [parsed.val] : [] };
}

function parseProjectPathList(lines: readonly string[], label: string): string[] {
  return splitQuotedTokens(lines.join(" "), true).map((token) => validateSafeLocalPath(token, label));
}

function walkCabalIndentedFields<TField extends { indent: number; values: string[] }>(params: {
  text: string;
  context: string;
  onFlush: (field: TField | null) => void;
  onOpen: (trimmed: string, indent: number) => TField | null;
}): void {
  let activeField: TField | null = null;
  for (const rawLine of params.text.split(/\r?\n/u)) {
    if (isCabalCommentLine(rawLine)) continue;
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    const indent = lineIndent(rawLine, params.context);
    if (activeField && indent > activeField.indent) {
      activeField.values.push(trimmed);
      continue;
    }
    params.onFlush(activeField);
    activeField = params.onOpen(trimmed, indent);
  }
  params.onFlush(activeField);
}

export function parseCabalProject(text: string, options?: { allowEmptyPackages?: boolean }): ParsedCabalProject {
  const state: ProjectParseState = { packageRaw: [], optionalRaw: [], unresolvedReasons: [] };
  walkCabalIndentedFields<ProjectActiveField>({
    text,
    context: "cabal.project",
    onFlush: (field) => flushProjectField(state, field),
    onOpen: openCabalProjectHeader,
  });

  const packageEntries = parseProjectPathList(state.packageRaw, "cabal.project packages");
  const optionalEntries = parseProjectPathList(state.optionalRaw, "cabal.project optional-packages");
  if (!options?.allowEmptyPackages && packageEntries.length === 0) {
    throw new Error("cabal.project declares no local packages");
  }
  return {
    packageEntries,
    optionalEntries,
    unresolvedReasons: [...new Set(state.unresolvedReasons)].sort(compareText),
  };
}

function unquoteYamlScalar(trimmed: string, context: string): string {
  if (!trimmed) throw new Error(`${context}: empty YAML item`);
  const isDouble = trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"');
  const isSingle = trimmed.length >= 2 && trimmed.startsWith("'") && trimmed.endsWith("'");
  if (isDouble || isSingle) {
    const inner = trimmed.slice(1, -1);
    if (!inner) throw new Error(`${context}: empty YAML item`);
    return inner;
  }
  if (trimmed.startsWith('"') || trimmed.startsWith("'")) {
    throw new Error(`${context}: unclosed YAML quote: ${trimmed}`);
  }
  if (trimmed.startsWith("|") || trimmed.startsWith(">")) {
    throw new Error(`${context}: unsupported YAML block scalar: ${trimmed}`);
  }
  if (trimmed.startsWith("{") || trimmed.startsWith("&") || trimmed.startsWith("*")) {
    throw new Error(`${context}: unsupported YAML construct: ${trimmed}`);
  }
  return trimmed;
}

function findYamlColon(trimmed: string): number {
  let quote: "" | "'" | '"' = "";
  for (const [i, ch] of trimmed.split("").entries()) {
    if (quote) {
      if (ch === quote) quote = "";
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (ch === ":") return i;
  }
  return -1;
}

function parseStackPackageItem(trimmed: string): string {
  if (trimmed.includes(":") && !trimmed.startsWith('"') && !trimmed.startsWith("'")) {
    throw new Error(`unsupported stack.yaml package mapping: ${trimmed}`);
  }
  const value = unquoteYamlScalar(trimmed, "stack.yaml packages");
  if (value.includes("*") || value.includes("?") || value.toLowerCase().endsWith(".cabal")) {
    throw new Error(`unsupported stack.yaml package path: ${value}`);
  }
  return validateSafeLocalPath(value, "stack.yaml packages");
}

function validateStackExtraDep(rawItem: string): void {
  const value = unquoteYamlScalar(rawItem, "stack.yaml extra-deps");
  if (!/^[A-Za-z0-9][A-Za-z0-9-]*-\d+(?:\.\d+)*(?:@[^\s/\\]+)?$/u.test(value)) {
    throw new Error(`unsupported non-Hackage stack.yaml extra-deps entry: ${value}`);
  }
}

function parseInlineYamlSequence(raw: string, context: string): string[] {
  if (!raw.endsWith("]")) throw new Error(`${context}: unclosed inline sequence`);
  const inner = raw.slice(1, -1).trim();
  return inner ? inner.split(",").map((part) => part.trim()) : [];
}

function validateStackResolver(key: string, val: string): void {
  if (!val) throw new Error(`unsupported custom stack.yaml ${key} mapping`);
  const unquoted = unquoteYamlScalar(val, `stack.yaml ${key}`);
  const lower = unquoted.toLowerCase();
  if (unquoted.includes("://") || unquoted.includes("/") || lower.endsWith(".yaml") || lower.endsWith(".yml")) {
    throw new Error(`unsupported custom stack.yaml ${key}: ${unquoted}`);
  }
}

function parseStackListHeader(
  kind: "packages" | "extra-deps",
  val: string,
  onItem: (item: string) => void,
): StackSectionKind {
  if (!val) return kind;
  if (!val.startsWith("[")) throw new Error(`unsupported stack.yaml ${kind} value: ${val}`);
  for (const item of parseInlineYamlSequence(val, `stack.yaml ${kind}`)) onItem(item);
  return "other";
}

function handleStackTopLevel(trimmed: string, packageDirs: string[]): StackSectionKind {
  const colon = findYamlColon(trimmed);
  if (colon <= 0) throw new Error(`malformed stack.yaml line: ${trimmed}`);
  const key = unquoteYamlScalar(trimmed.slice(0, colon).trim(), "stack.yaml key");
  if (key === "<<") throw new Error("unsupported stack.yaml YAML merge key: <<");
  const val = trimmed.slice(colon + 1).trim();
  if (val.startsWith("&") || val.startsWith("*")) {
    throw new Error(`unsupported stack.yaml YAML anchor/alias: ${val}`);
  }
  if (key === "packages") {
    return parseStackListHeader("packages", val, (item) => packageDirs.push(parseStackPackageItem(item)));
  }
  if (key === "extra-deps") return parseStackListHeader("extra-deps", val, validateStackExtraDep);
  if (key === "ghc-options") {
    if (val) throw new Error(`unsupported stack.yaml ghc-options value: ${val}`);
    return "ghc-options";
  }
  if (
    key === "extra-include-dirs" ||
    key === "extra-lib-dirs" ||
    key === "configure-options" ||
    key === "extra-package-dbs"
  ) {
    throw new Error(`unsupported stack.yaml ${key} directive`);
  }
  if (key === "resolver" || key === "snapshot") validateStackResolver(key, val);
  return "other";
}

type StackParseState = {
  packageDirs: string[];
  unresolvedReasons: string[];
  ghcChildIndent: number | null;
};

function handleStackGhcOptionLine(trimmed: string, indent: number, state: StackParseState): void {
  if (state.ghcChildIndent === null) {
    state.ghcChildIndent = indent;
  } else if (indent !== state.ghcChildIndent) {
    throw new Error(`unsupported multiline stack.yaml ghc-options entry: ${trimmed}`);
  }
  const colon = findYamlColon(trimmed);
  if (colon <= 0) throw new Error(`malformed stack.yaml ghc-options entry: ${trimmed}`);
  const key = unquoteYamlScalar(trimmed.slice(0, colon).trim(), "stack.yaml ghc-options");
  if (key === "<<") throw new Error("unsupported stack.yaml YAML merge key: <<");
  const val = trimmed.slice(colon + 1).trim();
  if (!val) throw new Error(`unsupported empty or multiline stack.yaml ghc-options entry: ${trimmed}`);
  const opts = unquoteYamlScalar(val, "stack.yaml ghc-options");
  inspectGhcOptions(splitQuotedTokens(opts, false), "stack.yaml ghc-options", state.unresolvedReasons);
}

function handleStackChild(
  activeKey: "packages" | "extra-deps" | "ghc-options",
  trimmed: string,
  indent: number,
  state: StackParseState,
): void {
  if (activeKey === "ghc-options") {
    handleStackGhcOptionLine(trimmed, indent, state);
    return;
  }
  if (!trimmed.startsWith("-")) {
    throw new Error(`unsupported nested stack.yaml ${activeKey} mapping: ${trimmed}`);
  }
  const item = trimmed.slice(1).trim();
  if (activeKey === "packages") state.packageDirs.push(parseStackPackageItem(item));
  else validateStackExtraDep(item);
}

export function parseStackYaml(text: string): ParsedStackYaml {
  const state: StackParseState = { packageDirs: [], unresolvedReasons: [], ghcChildIndent: null };
  let activeKey: StackSectionKind = "other";
  let seenDocStart = false;

  for (const rawLine of text.split(/\r?\n/u)) {
    const stripped = stripYamlComment(rawLine);
    const trimmed = stripped.trim();
    if (!trimmed) continue;
    if (trimmed === "---") {
      if (seenDocStart) throw new Error("unsupported multi-document stack.yaml");
      seenDocStart = true;
      continue;
    }
    seenDocStart = true;
    const indent = lineIndent(stripped, "stack.yaml");
    if (indent === 0 && !trimmed.startsWith("-")) {
      activeKey = handleStackTopLevel(trimmed, state.packageDirs);
      state.ghcChildIndent = null;
    } else if (activeKey !== "other") {
      handleStackChild(activeKey, trimmed, indent, state);
    }
  }

  if (state.packageDirs.length === 0) throw new Error("stack.yaml declares no local packages");
  return { packageDirs: state.packageDirs, unresolvedReasons: [...new Set(state.unresolvedReasons)].sort(compareText) };
}

function delimiterDelta(ch: string): readonly [number, number] {
  if (ch === "{") return [1, 0];
  if (ch === "}") return [-1, 0];
  if (ch === "(") return [0, 1];
  if (ch === ")") return [0, -1];
  return [0, 0];
}

function splitDependsChunks(raw: string, fieldName: string): string[] {
  const chunks: string[] = [];
  let current = "";
  let braceDepth = 0;
  let parenDepth = 0;
  for (const ch of raw) {
    const [db, dp] = delimiterDelta(ch);
    braceDepth += db;
    parenDepth += dp;
    if (braceDepth < 0 || parenDepth < 0) throw new Error(`malformed ${fieldName}: unbalanced delimiter`);
    if (ch === "," && braceDepth === 0 && parenDepth === 0) {
      chunks.push(current);
      current = "";
    } else {
      current += ch;
    }
  }
  if (braceDepth !== 0 || parenDepth !== 0) throw new Error(`malformed ${fieldName}: unbalanced delimiter`);
  chunks.push(current);
  return chunks;
}

function parseBuildDepends(raw: string, fieldName: string): string[] {
  const names = new Set<string>();
  for (const chunk of splitDependsChunks(raw, fieldName)) {
    const entry = chunk.trim();
    if (!entry) continue;
    const match = /^([A-Za-z0-9][A-Za-z0-9-]*)(?:$|\s|[:<>=^!(&|])/u.exec(entry);
    if (!match) throw new Error(`malformed ${fieldName} entry: ${entry}`);
    names.add(match[1] as string);
  }
  return [...names];
}

type StanzaAccumulator = {
  imports: string[];
  unconditionalImports: string[];
  buildDepends: string[];
  sourcePaths: string[];
  autogenModules: string[];
  unresolvedReasons: string[];
  sectionKind: string;
  hasUnconditionalSourceDirs: boolean;
};

type CabalParseState = {
  cabalPath: string;
  name?: string;
  hasTestSuite: boolean;
  section: StanzaAccumulator | null;
  condIndent: number;
  commonMap: Map<string, StanzaAccumulator>;
  topComponent: StanzaAccumulator;
  components: StanzaAccumulator[];
  topSourcePaths: string[];
};

type ActiveField = { key: string; indent: number; values: string[]; unconditional?: boolean };

type PackageBuckets = {
  pkgUnderscore: string;
  deps: Set<string>;
  paths: Set<string>;
  unresolved: Set<string>;
};

const NO_SOURCE_DIR_KINDS = new Set(["common", "top", "custom-setup"]);
const NO_CONDITIONAL_INDENT = Number.POSITIVE_INFINITY;

function emptyStanza(sectionKind: string): StanzaAccumulator {
  return {
    imports: [],
    unconditionalImports: [],
    buildDepends: [],
    sourcePaths: [],
    autogenModules: [],
    unresolvedReasons: [],
    sectionKind,
    hasUnconditionalSourceDirs: false,
  };
}

function recordUnmodeledMatches(
  tokens: readonly string[],
  flagged: ReadonlySet<string>,
  prefix: string,
  target: string[],
): void {
  for (const token of tokens) {
    if (flagged.has(token)) target.push(`${prefix} ${token} (unmodeled compile-time/generated inputs)`);
  }
}

function applyStanzaOptionField(section: StanzaAccumulator, key: string, rawVal: string): void {
  if (key === "default-extensions" || key === "other-extensions" || key === "extensions") {
    recordUnmodeledMatches(splitQuotedTokens(rawVal, true), UNMODELED_EXTENSIONS, "enables", section.unresolvedReasons);
  } else {
    applySharedOptionField(key, rawVal, "", section.unresolvedReasons);
  }
}

function rejectUnsupportedStanzaField(key: string, rawVal: string, cabalPath: string): void {
  if (!rawVal) return;
  if (key === "build-tools") throw new Error(`${cabalPath}: unqualified build-tools is not supported: ${rawVal}`);
  if (key === "signatures") throw new Error(`${cabalPath}: Backpack signatures are not supported: ${rawVal}`);
  if (key === "mixins") throw new Error(`${cabalPath}: Backpack mixins are not supported: ${rawVal}`);
}

function applyStanzaField(params: {
  section: StanzaAccumulator;
  key: string;
  rawVal: string;
  cabalPath: string;
  unconditional?: boolean;
}): void {
  const { section, key, rawVal, cabalPath, unconditional } = params;
  rejectUnsupportedStanzaField(key, rawVal, cabalPath);
  if (key === "import") {
    const names = splitQuotedTokens(rawVal, true);
    section.imports.push(...names);
    if (unconditional) section.unconditionalImports.push(...names);
  } else if (key === "build-depends" || key === "setup-depends" || key === "build-tool-depends") {
    section.buildDepends.push(...parseBuildDepends(rawVal, key));
  } else if (COMPONENT_PATH_FIELDS.has(key)) {
    const paths = splitQuotedTokens(rawVal, true);
    section.sourcePaths.push(...paths);
    if (key === "hs-source-dirs" && unconditional && paths.length > 0) section.hasUnconditionalSourceDirs = true;
  } else if (key === "autogen-modules") {
    section.autogenModules.push(...splitQuotedTokens(rawVal, true));
  } else {
    applyStanzaOptionField(section, key, rawVal);
  }
}

function applyTopField(state: CabalParseState, key: string, rawVal: string): void {
  if (key === "name") {
    if (!/^[A-Za-z0-9][A-Za-z0-9-]*$/u.test(rawVal)) {
      throw new Error(`${state.cabalPath}: invalid package name: ${rawVal}`);
    }
    state.name = rawVal;
    return;
  }
  if (key === "build-type") {
    if (rawVal && rawVal.toLowerCase() !== "simple") {
      throw new Error(`${state.cabalPath}: unsupported build-type: ${rawVal}`);
    }
    return;
  }
  if (TOP_PATH_FIELDS.has(key)) {
    state.topSourcePaths.push(...splitQuotedTokens(rawVal, true));
    return;
  }
  applyStanzaField({ section: state.topComponent, key, rawVal, cabalPath: state.cabalPath, unconditional: true });
}

function flushCabalField(state: CabalParseState, field: ActiveField | null): void {
  if (!field) return;
  const rawVal = field.values.join(" ");
  if (field.indent === 0) applyTopField(state, field.key, rawVal);
  else {
    applyStanzaField({
      section: state.section as StanzaAccumulator,
      key: field.key,
      rawVal,
      cabalPath: state.cabalPath,
      unconditional: field.unconditional,
    });
  }
}

function openTopSection(state: CabalParseState, trimmed: string): void {
  if (trimmed.includes("{") || trimmed.includes("}")) {
    throw new Error(`${state.cabalPath}: unsupported brace-delimited cabal syntax: ${trimmed}`);
  }
  const parts = trimmed.split(/\s+/u);
  const kind = (parts[0] as string).toLowerCase();
  if (kind === "common") {
    const commonName = parts[1];
    if (!commonName) throw new Error(`${state.cabalPath}: unnamed common stanza`);
    const stanza = state.commonMap.get(commonName) ?? emptyStanza("common");
    state.commonMap.set(commonName, stanza);
    state.section = stanza;
    return;
  }
  if (COMPONENT_SECTIONS.has(kind)) {
    if (kind === "test-suite") state.hasTestSuite = true;
    const stanza = emptyStanza(kind);
    state.components.push(stanza);
    state.section = stanza;
    return;
  }
  if (IGNORED_SECTIONS.has(kind)) {
    state.section = null;
    return;
  }
  throw new Error(`${state.cabalPath}: unsupported cabal section: ${trimmed}`);
}

function processIndentedCabalLine(state: CabalParseState, trimmed: string, indent: number): ActiveField | null {
  if (indent <= state.condIndent) state.condIndent = NO_CONDITIONAL_INDENT;
  const lower = trimmed.toLowerCase();
  if (/^(?:if|elif|else)\b/u.test(lower)) {
    if (trimmed.includes("{") || trimmed.includes("}")) {
      throw new Error(`${state.cabalPath}: unsupported brace-delimited conditional: ${trimmed}`);
    }
    if (state.condIndent === NO_CONDITIONAL_INDENT) state.condIndent = indent;
    return null;
  }
  if (!state.section) return null;
  const parsed = parseCabalKey(trimmed);
  if (!parsed) {
    if (trimmed.includes("{") || trimmed.includes("}")) {
      throw new Error(`${state.cabalPath}: unsupported brace-delimited cabal syntax: ${trimmed}`);
    }
    throw new Error(`${state.cabalPath}: malformed cabal line: ${trimmed}`);
  }
  return {
    key: parsed.key,
    indent,
    values: parsed.val ? [parsed.val] : [],
    unconditional: state.condIndent === NO_CONDITIONAL_INDENT,
  };
}

function processTopCabalLine(state: CabalParseState, trimmed: string): ActiveField | null {
  state.condIndent = NO_CONDITIONAL_INDENT;
  const parsed = parseCabalKey(trimmed);
  if (!parsed) {
    openTopSection(state, trimmed);
    return null;
  }
  state.section = null;
  return { key: parsed.key, indent: 0, values: parsed.val ? [parsed.val] : [] };
}

function parseCabalLines(text: string, cabalPath: string): CabalParseState {
  const topComponent = emptyStanza("top");
  const state: CabalParseState = {
    cabalPath,
    hasTestSuite: false,
    section: null,
    condIndent: NO_CONDITIONAL_INDENT,
    commonMap: new Map(),
    topComponent,
    components: [topComponent],
    topSourcePaths: [],
  };
  walkCabalIndentedFields<ActiveField>({
    text,
    context: cabalPath,
    onFlush: (field) => flushCabalField(state, field),
    onOpen: (trimmed, indent) =>
      indent === 0 ? processTopCabalLine(state, trimmed) : processIndentedCabalLine(state, trimmed, indent),
  });
  return state;
}

function stepCommonFrontier(params: {
  frontier: ReadonlySet<string>;
  commonMap: ReadonlyMap<string, StanzaAccumulator>;
  resolved: StanzaAccumulator[];
  cabalPath: string;
  cycleGuard?: string;
  unconditionalOnly?: boolean;
}): Set<string> {
  const next = new Set<string>();
  for (const name of params.frontier) {
    if (params.cycleGuard && name === params.cycleGuard) {
      throw new Error(`${params.cabalPath}: cyclic common stanza import: ${params.cycleGuard}`);
    }
    const stanza = params.commonMap.get(name);
    if (!stanza) throw new Error(`${params.cabalPath}: unknown common stanza in import: ${name}`);
    params.resolved.push(stanza);
    const nestedList = params.unconditionalOnly ? stanza.unconditionalImports : stanza.imports;
    for (const nested of nestedList) next.add(nested);
  }
  return next;
}

function expandCommonImports(params: {
  rootImports: readonly string[];
  commonMap: ReadonlyMap<string, StanzaAccumulator>;
  cabalPath: string;
  cycleGuard?: string;
  unconditionalOnly?: boolean;
}): StanzaAccumulator[] {
  let frontier = new Set<string>(params.rootImports);
  const resolved: StanzaAccumulator[] = [];
  const step = () => {
    frontier = stepCommonFrontier({
      frontier,
      commonMap: params.commonMap,
      resolved,
      cabalPath: params.cabalPath,
      cycleGuard: params.cycleGuard,
      unconditionalOnly: params.unconditionalOnly,
    });
  };
  step();
  params.commonMap.forEach(step);
  return resolved;
}

function collectStanzaDetails(stanza: StanzaAccumulator, buckets: PackageBuckets): void {
  for (const dep of stanza.buildDepends) buckets.deps.add(dep);
  for (const rawPath of stanza.sourcePaths) buckets.paths.add(rawPath);
  for (const reason of stanza.unresolvedReasons) buckets.unresolved.add(reason);
  for (const mod of stanza.autogenModules) {
    if (mod !== `Paths_${buckets.pkgUnderscore}` && mod !== `PackageInfo_${buckets.pkgUnderscore}`) {
      buckets.unresolved.add(`declares unmodeled autogen-modules: ${mod}`);
    }
  }
}

function componentNeedsDefaultSourceDir(component: StanzaAccumulator, state: CabalParseState): boolean {
  const isFlatTop = component === state.topComponent && component.buildDepends.length > 0;
  if (NO_SOURCE_DIR_KINDS.has(component.sectionKind) && !isFlatTop) return false;
  if (component.hasUnconditionalSourceDirs) return false;
  const imported = expandCommonImports({
    rootImports: component.unconditionalImports,
    commonMap: state.commonMap,
    cabalPath: state.cabalPath,
    unconditionalOnly: true,
  });
  return !imported.some((stanza) => stanza.hasUnconditionalSourceDirs);
}

export function parseCabalFile(text: string, cabalPath: string): ParsedCabalFile {
  const state = parseCabalLines(text, cabalPath);
  if (!state.name) throw new Error(`${cabalPath}: missing package name`);
  for (const [commonName, stanza] of state.commonMap) {
    expandCommonImports({ rootImports: stanza.imports, commonMap: state.commonMap, cabalPath, cycleGuard: commonName });
  }

  const buckets: PackageBuckets = {
    pkgUnderscore: state.name.replaceAll("-", "_"),
    deps: new Set<string>(),
    paths: new Set<string>(state.topSourcePaths),
    unresolved: new Set<string>(),
  };
  for (const component of state.components) {
    collectStanzaDetails(component, buckets);
    for (const imported of expandCommonImports({
      rootImports: component.imports,
      commonMap: state.commonMap,
      cabalPath,
    })) {
      collectStanzaDetails(imported, buckets);
    }
    if (componentNeedsDefaultSourceDir(component, state)) buckets.paths.add("");
  }

  const sourcePaths = [...buckets.paths].map((p) => validateSafeLocalPath(p, `${cabalPath} source path`));
  return {
    name: state.name,
    hasTestSuite: state.hasTestSuite,
    buildDepends: [...buckets.deps].sort(compareText),
    sourcePaths: [...new Set(sourcePaths)].sort(compareText),
    unresolvedReasons: [...buckets.unresolved].sort(compareText),
  };
}

function extractHaskellCodeLines(content: string, filePath: string): string[] {
  const rawLines = content.split(/\r?\n/u);
  const lower = filePath.toLowerCase();
  if (!LITERATE_SOURCE_EXTS.some((ext) => lower.endsWith(ext))) return rawLines;
  const codeLines: string[] = [];
  let inLatexCode = false;
  for (const line of rawLines) {
    const trimmed = line.trim();
    if (inLatexCode) {
      if (trimmed === "\\end{code}") inLatexCode = false;
      else codeLines.push(line);
    } else if (trimmed === "\\begin{code}") {
      inLatexCode = true;
    } else if (line.startsWith(">")) {
      codeLines.push(line.slice(1));
    }
  }
  if (inLatexCode) throw new Error(`${filePath}: unclosed \\begin{code} block`);
  return codeLines;
}

function checkCppIncludes(codeLines: readonly string[], filePath: string): void {
  for (const line of codeLines) {
    const inc = /^\s*#\s*include\b/u.exec(line);
    if (!inc) continue;
    const rest = line.slice(inc[0].length).trim();
    const quoted = /^"([^"]+)"/u.exec(rest) ?? /^<([^>]+)>/u.exec(rest);
    if (!quoted) throw new Error(`${filePath}: unsupported dynamic or malformed #include: ${line.trim()}`);
    validateSafeLocalPath(quoted[1] as string, `${filePath} #include`);
  }
}

type LexMode = "code" | "line-comment" | "block-comment" | "string" | "string-gap" | "pragma";

type LexState = {
  filePath: string;
  mode: LexMode;
  skipUntil: number;
  blockDepth: number;
  pragmaCommentDepth: number;
  pragmaBody: string;
  pragmas: string[];
};

function matchHaskellCharLiteral(text: string, index: number, prevChar: string): number {
  if (prevChar && /[A-Za-z0-9_']/u.test(prevChar)) return 0;
  const match = /^'(?:\\[^\r\n]|[^'\\\r\n])'/u.exec(text.slice(index));
  return match ? match[0].length : 0;
}

function stepCodeLex(state: LexState, i: number, chars: readonly string[], text: string): void {
  const ch = chars[i] as string;
  if (ch === '"') {
    state.mode = "string";
  } else if (ch === "'") {
    state.skipUntil = i + matchHaskellCharLiteral(text, i, chars[i - 1] ?? "");
  } else if (/^-{2,}(?![!#$%&*+./<=>?@\\^|~:-])/u.test(text.slice(i))) {
    state.mode = "line-comment";
  } else if (text.startsWith("{-#", i)) {
    state.mode = "pragma";
    state.pragmaBody = "";
    state.pragmaCommentDepth = 0;
    state.skipUntil = i + 3;
  } else if (text.startsWith("{-", i)) {
    state.mode = "block-comment";
    state.blockDepth = 1;
    state.skipUntil = i + 2;
  }
}

function stepBlockCommentLex(state: LexState, i: number, text: string): void {
  if (text.startsWith("{-", i)) {
    state.blockDepth += 1;
    state.skipUntil = i + 2;
  } else if (text.startsWith("-}", i)) {
    state.blockDepth -= 1;
    if (state.blockDepth === 0) state.mode = "code";
  }
}

function stepPragmaLex(state: LexState, i: number, chars: readonly string[], text: string): void {
  if (state.pragmaCommentDepth > 0) {
    if (text.startsWith("{-", i)) {
      state.pragmaCommentDepth += 1;
      state.skipUntil = i + 2;
    } else if (text.startsWith("-}", i)) {
      state.pragmaCommentDepth -= 1;
      state.skipUntil = i + 2;
    }
    return;
  }
  if (text.startsWith("#-}", i)) {
    state.pragmas.push(state.pragmaBody.trim());
    state.mode = "code";
  } else if (text.startsWith("{-", i)) {
    state.pragmaCommentDepth = 1;
    state.pragmaBody += " ";
    state.skipUntil = i + 2;
  } else {
    state.pragmaBody += chars[i] as string;
  }
}

function stepStringLex(state: LexState, i: number, chars: readonly string[]): void {
  const ch = chars[i] as string;
  if (ch === '"') {
    state.mode = "code";
  } else if (ch === "\\") {
    if (/\s/u.test(chars[i + 1] ?? "")) state.mode = "string-gap";
    else state.skipUntil = i + 2;
  }
}

function stepStringGapLex(state: LexState, ch: string): void {
  if (ch === "\\") state.mode = "string";
  else if (!/\s/u.test(ch)) throw new Error(`${state.filePath}: malformed Haskell string gap`);
}

function stepLexChar(state: LexState, i: number, chars: readonly string[], text: string): void {
  const ch = chars[i] as string;
  if (state.mode === "code") {
    stepCodeLex(state, i, chars, text);
  } else if (state.mode === "line-comment") {
    if (ch === "\n") state.mode = "code";
  } else if (state.mode === "string") {
    stepStringLex(state, i, chars);
  } else if (state.mode === "string-gap") {
    stepStringGapLex(state, ch);
  } else if (state.mode === "block-comment") {
    stepBlockCommentLex(state, i, text);
  } else {
    stepPragmaLex(state, i, chars, text);
  }
}

function lexHaskellPragmas(text: string, filePath: string): string[] {
  const chars = text.split("");
  const state: LexState = {
    filePath,
    mode: "code",
    skipUntil: 0,
    blockDepth: 0,
    pragmaCommentDepth: 0,
    pragmaBody: "",
    pragmas: [],
  };
  for (const [i] of chars.entries()) {
    if (i < state.skipUntil) continue;
    stepLexChar(state, i, chars, text);
  }
  if (state.mode === "pragma") throw new Error(`${filePath}: unclosed Haskell pragma`);
  if (state.mode === "block-comment") throw new Error(`${filePath}: unclosed Haskell block comment`);
  if (state.mode === "string" || state.mode === "string-gap") {
    throw new Error(`${filePath}: unclosed Haskell string literal`);
  }
  return state.pragmas;
}

export function parseHaskellPragmas(content: string, filePath: string): string[] {
  const codeLines = extractHaskellCodeLines(content, filePath);
  checkCppIncludes(codeLines, filePath);
  const pragmas = lexHaskellPragmas(codeLines.join("\n"), filePath);
  const unresolved: string[] = [];
  for (const body of pragmas) {
    const kind = (body.split(/\s/u)[0] as string).toLowerCase();
    if (kind === "language") {
      recordUnmodeledMatches(splitQuotedTokens(body, true), UNMODELED_EXTENSIONS, "pragma enables", unresolved);
    } else if (kind === "options_ghc" || kind === "options") {
      inspectGhcOptions(splitQuotedTokens(body, false), "pragma OPTIONS_GHC", unresolved);
    } else if (kind === "include") {
      throw new Error(`${filePath}: unsupported INCLUDE pragma: ${body}`);
    }
  }
  return [...new Set(unresolved)].sort(compareText);
}

function stripSetupCommentLine(rawLine: string): string {
  const trimmed = rawLine.trim();
  return /^--+(?:$|\s)/u.test(trimmed) ? "" : trimmed;
}

export function isTrivialDefaultSetup(content: string): boolean {
  const lines = content.split(/\r?\n/u).map(stripSetupCommentLine).filter(Boolean);
  let hasImport = false;
  let hasMain = false;
  for (const entry of lines) {
    if (entry === "import Distribution.Simple") {
      hasImport = true;
    } else if (entry === "main = defaultMain") {
      hasMain = true;
    } else if (!ALLOWED_SETUP_EXTRAS.has(entry)) {
      return false;
    }
  }
  return hasImport && hasMain;
}
