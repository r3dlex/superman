import { posix } from "node:path";

const EXCLUDED_IMPORTERS = new Set(["knip", "c8"]);
const IMPORTER_DEP_GROUPS = new Set(["dependencies", "devDependencies", "optionalDependencies"]);
const SNAPSHOT_DEP_SECTIONS = new Set(["dependencies", "optionalDependencies"]);
const TOP_SECTION_RE = /^([A-Za-z][A-Za-z0-9_-]*):(?:\s(.*))?$/u;
const SINGLE_QUOTED_INNER_RE = /^(?:[^']|'')*$/u;
const SINGLE_QUOTED_KV_RE = /^'((?:[^']|'')+)':(?:\s(.*))?$/u;
const DOUBLE_QUOTED_KV_RE = /^"((?:[^"\\]|\\.)+)":(?:\s(.*))?$/u;
const UNQUOTED_KV_RE = /^([^:'"\s][^:]*):(?:\s(.*))?$/u;
const EMPTY_GROUP_RE = /^ {4}([A-Za-z][A-Za-z0-9_-]*):\s*\{\}$/u;
const IMPORTER_FIELD_RE = /^ {8}(specifier|version):\s+(\S.*)/u;
const PEER_ITEM_RE = /^ {6}- \S/u;
const OPTIONAL_BOOL_RE = /^ {4}optional:\s+(?:true|false)$/u;

type RawSection = { name: string; header: string; value: string; body: string[] };

type ImporterDep = { name: string; version: string; lines: string[] };

type ImporterGroup = { kind: "empty"; line: string } | { kind: "deps"; header: string; entries: ImporterDep[] };

type ParsedImporters = {
  importerHeader: string;
  groups: ImporterGroup[];
  roots: Array<{ name: string; version: string }>;
};

type PackageEntry = { key: string; name: string; lines: string[]; closed: boolean };

type SnapshotEntry = {
  key: string;
  name: string;
  lines: string[];
  deps: Array<{ dep: string; version: string }>;
  closed: boolean;
};

type ParsedDocument = {
  importers: ParsedImporters;
  packages: Map<string, PackageEntry>;
  snapshots: Map<string, SnapshotEntry>;
};

function unquoteSingle(trimmed: string): string | null {
  if (trimmed.length < 2 || !trimmed.endsWith("'")) return null;
  const inner = trimmed.slice(1, -1);
  return SINGLE_QUOTED_INNER_RE.test(inner) ? inner.replace(/''/gu, "'") : null;
}

function unquoteDouble(trimmed: string): string | null {
  try {
    return JSON.parse(trimmed) as string;
  } catch {
    return null;
  }
}

function unquoteScalar(raw: string): string | null {
  const trimmed = raw.trim();
  if (trimmed.startsWith("'")) return unquoteSingle(trimmed);
  if (trimmed.startsWith('"')) return unquoteDouble(trimmed);
  return trimmed.includes("#") ? null : trimmed;
}

function splitKeyValue(content: string): { key: string; rest: string } | undefined {
  const single = SINGLE_QUOTED_KV_RE.exec(content);
  if (single) return { key: single[1].replace(/''/gu, "'"), rest: (single[2] ?? "").trim() };
  const dbl = DOUBLE_QUOTED_KV_RE.exec(content);
  if (dbl) {
    const key = unquoteDouble(`"${dbl[1]}"`);
    return key === null ? undefined : { key, rest: (dbl[2] ?? "").trim() };
  }
  const plain = UNQUOTED_KV_RE.exec(content);
  return plain ? { key: plain[1], rest: (plain[2] ?? "").trim() } : undefined;
}

function stripPeers(key: string): string {
  const paren = key.indexOf("(");
  return paren === -1 ? key : key.slice(0, paren);
}

function packageNameOf(key: string): string | undefined {
  const base = stripPeers(key);
  const at = base.indexOf("@", 1);
  return at !== -1 && at < base.length - 1 ? base.slice(0, at) : undefined;
}

function resolveTargetSnapshot(depName: string, version: string): string {
  const head = stripPeers(version);
  return head.indexOf("@", 1) !== -1 ? version : `${depName}@${version}`;
}

function splitDocuments(text: string): { firstDoc?: string; targetLines: string[] } | undefined {
  if (text.includes("\r")) return undefined;
  const lines = text.split("\n");
  const markers: number[] = [];
  for (const [i, line] of lines.entries()) {
    if (line === "---") markers.push(i);
  }
  if (markers.length === 0) return { targetLines: lines };
  if (markers.length === 1) {
    return markers[0] === 0
      ? { targetLines: lines.slice(1) }
      : { firstDoc: lines.slice(0, markers[0]).join("\n"), targetLines: lines.slice(markers[0] + 1) };
  }
  if (markers[0] === 0) {
    return { firstDoc: lines.slice(0, markers[1]).join("\n"), targetLines: lines.slice(markers[1] + 1) };
  }
  return undefined;
}

function parseSections(lines: readonly string[]): RawSection[] | undefined {
  const sections: RawSection[] = [];
  let current: RawSection | undefined;
  for (const line of lines) {
    if (line === "") continue;
    if (line[0] !== " ") {
      const match = TOP_SECTION_RE.exec(line);
      if (!match) return undefined;
      current = { name: match[1], header: line, value: (match[2] ?? "").trim(), body: [] };
      sections.push(current);
      continue;
    }
    if (!current || !line.startsWith("  ")) return undefined;
    current.body.push(line);
  }
  return sections;
}

function leadingSpaces(line: string): number {
  let count = 0;
  while (line[count] === " ") count += 1;
  return count;
}

type ActiveImporterDep = {
  group: Extract<ImporterGroup, { kind: "deps" }>;
  name: string;
  version?: string;
  lines: string[];
};

type ImporterState = {
  importerHeader?: string;
  groups: ImporterGroup[];
  activeGroup?: Extract<ImporterGroup, { kind: "deps" }>;
  activeDep?: ActiveImporterDep;
};

function flushImporterDep(state: ImporterState): boolean {
  const dep = state.activeDep;
  if (!dep) return true;
  if (!dep.version) return false;
  dep.group.entries.push({ name: dep.name, version: dep.version, lines: dep.lines });
  state.activeDep = undefined;
  return true;
}

function stepImporterGroup(state: ImporterState, line: string): boolean {
  if (!flushImporterDep(state)) return false;
  if (EMPTY_GROUP_RE.test(line)) {
    state.groups.push({ kind: "empty", line });
    state.activeGroup = undefined;
    return true;
  }
  const kv = splitKeyValue(line.slice(4));
  if (kv?.rest !== "" || !IMPORTER_DEP_GROUPS.has(kv.key)) return false;
  state.activeGroup = { kind: "deps", header: line, entries: [] };
  state.groups.push(state.activeGroup);
  return true;
}

function stepImporterField(state: ImporterState, line: string): boolean {
  if (!state.activeDep) return false;
  const field = IMPORTER_FIELD_RE.exec(line);
  if (!field) return false;
  const val = unquoteScalar(field[2]);
  if (val === null) return false;
  if (field[1] === "version") state.activeDep.version = val;
  state.activeDep.lines.push(line);
  return true;
}

function stepImporterLine(state: ImporterState, line: string): boolean {
  const indent = leadingSpaces(line);
  if (indent === 2) {
    if (state.importerHeader !== undefined) return false;
    const kv = splitKeyValue(line.slice(2));
    if (kv?.rest !== "") return false;
    state.importerHeader = line;
    return true;
  }
  if (!state.importerHeader) return false;
  if (indent === 4) return stepImporterGroup(state, line);
  if (indent === 6) {
    if (!flushImporterDep(state) || !state.activeGroup) return false;
    const kv = splitKeyValue(line.slice(6));
    if (kv?.rest !== "") return false;
    state.activeDep = { group: state.activeGroup, name: kv.key, lines: [line] };
    return true;
  }
  return stepImporterField(state, line);
}

function parseImporters(body: readonly string[]): ParsedImporters | undefined {
  const state: ImporterState = { groups: [] };
  for (const line of body) {
    if (!stepImporterLine(state, line)) return undefined;
  }
  if (!flushImporterDep(state) || !state.importerHeader) return undefined;
  const roots: Array<{ name: string; version: string }> = [];
  for (const group of state.groups) {
    if (group.kind !== "deps") continue;
    for (const entry of group.entries) {
      if (!EXCLUDED_IMPORTERS.has(entry.name)) roots.push({ name: entry.name, version: entry.version });
    }
  }
  return { importerHeader: state.importerHeader, groups: state.groups, roots };
}

function isValidPackageChild(line: string, indent: number): boolean {
  if (indent !== 4 && indent !== 6 && indent !== 8) return false;
  return PEER_ITEM_RE.test(line) || splitKeyValue(line.slice(indent)) !== undefined;
}

function parsePackages(body: readonly string[]): Map<string, PackageEntry> | undefined {
  const entries = new Map<string, PackageEntry>();
  let current: PackageEntry | undefined;
  for (const line of body) {
    const indent = leadingSpaces(line);
    if (indent === 2) {
      const kv = splitKeyValue(line.slice(2));
      if (!kv || (kv.rest !== "" && kv.rest !== "{}")) return undefined;
      const name = packageNameOf(kv.key);
      if (!name || entries.has(kv.key)) return undefined;
      current = { key: kv.key, name, lines: [line], closed: kv.rest === "{}" };
      entries.set(kv.key, current);
      continue;
    }
    if (!current || current.closed || !isValidPackageChild(line, indent)) return undefined;
    current.lines.push(line);
  }
  return entries;
}

type SnapshotState = {
  entries: Map<string, SnapshotEntry>;
  current?: SnapshotEntry;
  sub?: "deps" | "peers";
};

function stepSnapshotHeader(state: SnapshotState, line: string): boolean {
  const kv = splitKeyValue(line.slice(2));
  if (!kv || (kv.rest !== "" && kv.rest !== "{}")) return false;
  const name = packageNameOf(kv.key);
  if (!name || state.entries.has(kv.key)) return false;
  state.current = { key: kv.key, name, lines: [line], deps: [], closed: kv.rest === "{}" };
  state.sub = undefined;
  state.entries.set(kv.key, state.current);
  return true;
}

function stepSnapshotSection(state: SnapshotState, current: SnapshotEntry, line: string): boolean {
  if (OPTIONAL_BOOL_RE.test(line)) {
    state.sub = undefined;
    current.lines.push(line);
    return true;
  }
  const kv = splitKeyValue(line.slice(4));
  if (kv?.rest !== "") return false;
  if (SNAPSHOT_DEP_SECTIONS.has(kv.key)) {
    state.sub = "deps";
  } else if (kv.key === "transitivePeerDependencies") {
    state.sub = "peers";
  } else {
    return false;
  }
  current.lines.push(line);
  return true;
}

function stepSnapshotItem(state: SnapshotState, current: SnapshotEntry, line: string): boolean {
  if (state.sub === "deps") {
    const kv = splitKeyValue(line.slice(6));
    const ver = kv ? unquoteScalar(kv.rest) : null;
    if (!ver) return false;
    current.deps.push({ dep: (kv as { key: string; rest: string }).key, version: ver });
    current.lines.push(line);
    return true;
  }
  if (state.sub === "peers" && PEER_ITEM_RE.test(line)) {
    current.lines.push(line);
    return true;
  }
  return false;
}

function parseSnapshots(body: readonly string[]): Map<string, SnapshotEntry> | undefined {
  const state: SnapshotState = { entries: new Map() };
  for (const line of body) {
    const indent = leadingSpaces(line);
    if (indent === 2) {
      if (!stepSnapshotHeader(state, line)) return undefined;
      continue;
    }
    if (!state.current || state.current.closed) return undefined;
    const ok =
      indent === 4
        ? stepSnapshotSection(state, state.current, line)
        : indent === 6 && stepSnapshotItem(state, state.current, line);
    if (!ok) return undefined;
  }
  return state.entries;
}

function validateSettingsBody(body: readonly string[]): boolean {
  return body.every((line) => {
    const indent = leadingSpaces(line);
    return indent % 2 === 0 && splitKeyValue(line.slice(indent)) !== undefined;
  });
}

function isValidBlockSectionValue(section: RawSection): boolean {
  if (section.value === "") return true;
  return section.value === "{}" && section.body.length === 0;
}

function collectReachedPackageNames(
  roots: readonly { name: string; version: string }[],
  packages: ReadonlyMap<string, PackageEntry>,
  snapshots: ReadonlyMap<string, SnapshotEntry>,
): Set<string> | undefined {
  const reached = new Set<string>();
  for (const root of roots) {
    reached.add(resolveTargetSnapshot(root.name, root.version));
  }
  const names = new Set<string>();
  for (const key of reached) {
    const snap = snapshots.get(key);
    if (!snap || !packages.has(stripPeers(key))) return undefined;
    names.add(snap.name);
    for (const edge of snap.deps) {
      reached.add(resolveTargetSnapshot(edge.dep, edge.version));
    }
  }
  return names;
}

function parseKnownSections(sections: readonly RawSection[]): ParsedDocument | undefined {
  const seen = new Set<string>();
  let importers: ParsedImporters | undefined;
  let packages: Map<string, PackageEntry> | undefined;
  let snapshots: Map<string, SnapshotEntry> | undefined;

  for (const section of sections) {
    if (section.name === "lockfileVersion") {
      if (seen.has("lockfileVersion") || section.body.length > 0 || unquoteScalar(section.value) !== "9.0") {
        return undefined;
      }
      seen.add("lockfileVersion");
    } else if (section.name === "settings") {
      if (!isValidBlockSectionValue(section) || !validateSettingsBody(section.body)) return undefined;
    } else if (section.name === "importers") {
      if (seen.has("importers") || section.value !== "") return undefined;
      seen.add("importers");
      importers = parseImporters(section.body);
    } else if (section.name === "packages") {
      if (seen.has("packages") || !isValidBlockSectionValue(section)) return undefined;
      seen.add("packages");
      packages = parsePackages(section.body);
    } else if (section.name === "snapshots") {
      if (seen.has("snapshots") || !isValidBlockSectionValue(section)) return undefined;
      seen.add("snapshots");
      snapshots = parseSnapshots(section.body);
    }
  }

  return seen.has("lockfileVersion") && importers && packages && snapshots
    ? { importers, packages, snapshots }
    : undefined;
}

function renderProjectedImporters(header: string, parsed: ParsedImporters): string[] {
  const out = [header, parsed.importerHeader];
  for (const group of parsed.groups) {
    if (group.kind === "empty") {
      out.push(group.line);
      continue;
    }
    const kept = group.entries.filter((entry) => !EXCLUDED_IMPORTERS.has(entry.name));
    if (kept.length === 0) continue;
    out.push(group.header);
    for (const entry of kept) out.push(...entry.lines);
  }
  return out;
}

function renderFilteredEntries(
  header: string,
  entries: ReadonlyMap<string, { name: string; lines: string[] }>,
  keptNames: ReadonlySet<string>,
): string[] {
  const out = [header];
  for (const entry of entries.values()) {
    if (keptNames.has(entry.name)) out.push(...entry.lines);
  }
  return out;
}

type PnpmImporterDependencyEvidence = { name: string; specifier: string; version: string };
export type PnpmImporterEvidence = { path: string; dependencies: PnpmImporterDependencyEvidence[] };

function normalizeImporterPath(raw: string): string | undefined {
  if (raw === ".") return ".";
  if (!raw || raw.includes("\\") || raw.startsWith("/") || raw.endsWith("/")) return undefined;
  const segments = raw.split("/");
  if (segments.some((segment) => !segment || segment === "." || segment === "..")) return undefined;
  const normalized = posix.normalize(raw);
  return normalized === raw ? normalized : undefined;
}

function splitImporterChunks(body: readonly string[]): string[][] | undefined {
  const chunks: string[][] = [];
  let current: string[] | undefined;
  for (const line of body) {
    if (leadingSpaces(line) === 2) {
      current = [line];
      chunks.push(current);
      continue;
    }
    if (!current) return undefined;
    current.push(line);
  }
  return chunks.length > 0 ? chunks : undefined;
}

function importerDependencyFields(lines: readonly string[]): { specifier: string; version: string } | undefined {
  let specifier: string | undefined;
  let version: string | undefined;
  for (const line of lines) {
    const field = IMPORTER_FIELD_RE.exec(line);
    if (!field) continue;
    const value = unquoteScalar(field[2]);
    if (value === null || value === "") return undefined;
    if (field[1] === "specifier") {
      if (specifier !== undefined) return undefined;
      specifier = value;
    } else {
      if (version !== undefined) return undefined;
      version = value;
    }
  }
  return specifier !== undefined && version !== undefined ? { specifier, version } : undefined;
}

export function readPnpmImporterEvidence(text: string): PnpmImporterEvidence[] | undefined {
  const docs = splitDocuments(text);
  if (!docs) return undefined;
  const sections = parseSections(docs.targetLines);
  if (!sections) return undefined;
  let lockfileVersionSeen = false;
  let importersBody: string[] | undefined;
  for (const section of sections) {
    if (section.name === "lockfileVersion") {
      if (lockfileVersionSeen || section.body.length > 0 || unquoteScalar(section.value) !== "9.0") {
        return undefined;
      }
      lockfileVersionSeen = true;
      continue;
    }
    if (section.name === "importers") {
      if (importersBody !== undefined || section.value !== "" || section.body.length === 0) return undefined;
      importersBody = section.body;
    }
  }
  if (!lockfileVersionSeen || importersBody === undefined) return undefined;
  const chunks = splitImporterChunks(importersBody);
  if (!chunks) return undefined;
  const seenImporters = new Set<string>();
  const importers: PnpmImporterEvidence[] = [];
  for (const chunk of chunks) {
    const parsed = parseImporters(chunk);
    if (!parsed) return undefined;
    const header = splitKeyValue(parsed.importerHeader.slice(2));
    if (!header) return undefined;
    if (header.rest !== "") return undefined;
    const path = normalizeImporterPath(header.key);
    if (!path || seenImporters.has(path)) return undefined;
    seenImporters.add(path);
    const seenDependencies = new Set<string>();
    const dependencies: PnpmImporterDependencyEvidence[] = [];
    for (const group of parsed.groups) {
      if (group.kind !== "deps") continue;
      for (const entry of group.entries) {
        if (seenDependencies.has(entry.name)) return undefined;
        seenDependencies.add(entry.name);
        const fields = importerDependencyFields(entry.lines);
        if (!fields) return undefined;
        dependencies.push({ name: entry.name, specifier: fields.specifier, version: fields.version });
      }
    }
    if (dependencies.length === 0) return undefined;
    importers.push({ path, dependencies });
  }
  return importers;
}

export function projectPnpmLockfile(text: string): string {
  const docs = splitDocuments(text);
  if (!docs) return text;
  const sections = parseSections(docs.targetLines);
  if (!sections) return text;
  const parsed = parseKnownSections(sections);
  if (!parsed) return text;
  const keptNames = collectReachedPackageNames(parsed.importers.roots, parsed.packages, parsed.snapshots);
  if (!keptNames) return text;

  const out: string[] = [];
  if (docs.firstDoc !== undefined) out.push(docs.firstDoc, "---");
  for (const section of sections) {
    if (section.name === "importers") {
      out.push(...renderProjectedImporters(section.header, parsed.importers));
    } else if (section.name === "packages") {
      out.push(...renderFilteredEntries(section.header, parsed.packages, keptNames));
    } else if (section.name === "snapshots") {
      out.push(...renderFilteredEntries(section.header, parsed.snapshots, keptNames));
    } else {
      out.push(section.header, ...section.body);
    }
  }
  return out.join("\n");
}
