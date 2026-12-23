import { canonicalJson } from "../canonicalJson.ts";
import type { ProtectedField } from "../config.ts";
import { asObject } from "../core/json.ts";
import { type GitTarget, mergeParents, type StagedEntry, showBlob, stagedMode, treeMode } from "../git.ts";
import { PROTECTED_PACKAGE_POINTERS } from "../policy/defaults.ts";

type Json = Record<string, unknown>;
type ParsedJson = { state: "absent"; value?: undefined } | { state: "object"; value: Json } | { state: "invalid" };

export type FieldChange = { file: string; pointer: string; reason?: string };

const REGULAR_MODE = /^100(?:644|755)$/u;

function hasInvalidTilde(pointer: string): boolean {
  return /~(?![01])/u.test(pointer);
}

export function builtInPackagePointers(): readonly string[] {
  return PROTECTED_PACKAGE_POINTERS;
}

export function isValidJsonPointer(pointer: string): boolean {
  return pointer === "" || (pointer.startsWith("/") && !hasInvalidTilde(pointer));
}

function normalizeFileKey(path: string): string {
  return path.normalize("NFC").replaceAll("\\", "/").replace(/^\.\//u, "").toLowerCase();
}

function isNonRegularMode(mode: string | undefined): boolean {
  return mode !== undefined && !REGULAR_MODE.test(mode);
}

function isSafeFieldPath(path: string): boolean {
  return path.length > 0 && !path.startsWith("/") && !path.split("/").includes("..");
}

function pointerSegments(pointer: string): string[] {
  if (pointer === "") return [];
  return pointer
    .replace(/^\//u, "")
    .split("/")
    .map((segment) => segment.replaceAll("~1", "/").replaceAll("~0", "~"));
}

function lookup(value: unknown, pointer: string): { found: boolean; value?: unknown } {
  let current: unknown = value;
  for (const segment of pointerSegments(pointer)) {
    if (Array.isArray(current)) {
      if (!/^(?:0|[1-9]\d*)$/u.test(segment)) return { found: false };
      const index = Number(segment);
      if (index >= current.length) return { found: false };
      current = current[index];
      continue;
    }
    if (typeof current !== "object" || current === null) return { found: false };
    if (!Object.hasOwn(current, segment)) return { found: false };
    current = (current as Json)[segment];
  }
  return { found: true, value: current };
}

function parse(text: string | undefined): ParsedJson {
  if (text === undefined) return { state: "absent" };
  try {
    const object = asObject(JSON.parse(text));
    return object ? { state: "object", value: object } : { state: "invalid" };
  } catch {
    return { state: "invalid" };
  }
}

function diffPointers(
  file: string,
  pointers: readonly string[],
  leftDoc: Json | undefined,
  rightDoc: Json | undefined,
  seen: Set<string>,
  changes: FieldChange[],
): void {
  for (const pointer of pointers) {
    if (seen.has(pointer)) continue;
    const left = lookup(leftDoc, pointer);
    const right = lookup(rightDoc, pointer);
    if (left.found !== right.found || (left.found && canonicalJson(left.value) !== canonicalJson(right.value))) {
      changes.push({ file, pointer });
      seen.add(pointer);
    }
  }
}

function recordAliasChanges(file: string, paths: readonly string[], changes: FieldChange[]): void {
  const fieldKey = normalizeFileKey(file);
  for (const candidate of paths) {
    if (candidate !== file && normalizeFileKey(candidate) === fieldKey) {
      changes.push({ file: candidate, pointer: "/", reason: `case/Unicode alias of ${file}` });
    }
  }
}

export async function protectedFieldChanges(
  cwd: string,
  entries: StagedEntry[],
  fields: ProtectedField[],
  target?: GitTarget,
): Promise<FieldChange[]> {
  const staged = new Map(entries.map((entry) => [entry.path, entry.status]));
  const entryPaths = entries.map((entry) => entry.path);
  const parents = ["HEAD", ...(await mergeParents(cwd, target))];
  const merge = parents.length > 1;
  const changes: FieldChange[] = [];
  for (const field of fields) {
    recordAliasChanges(field.file, entryPaths, changes);
    const status = staged.get(field.file);
    if (status === undefined && !merge) continue;
    if (status === "T" || (status !== "D" && isNonRegularMode(await stagedMode(cwd, field.file, target)))) {
      changes.push({ file: field.file, pointer: "/", reason: "non-regular file mode" });
      continue;
    }
    const after: ParsedJson =
      status === "D" ? { state: "absent" } : parse(await showBlob(cwd, ":0", field.file, target));
    if (after.state === "invalid") {
      changes.push({ file: field.file, pointer: "/", reason: "invalid JSON" });
      continue;
    }
    const seen = new Set<string>();
    const validPointers: string[] = [];
    for (const pointer of field.pointers) {
      if (hasInvalidTilde(pointer)) {
        if (!seen.has(pointer)) {
          changes.push({ file: field.file, pointer, reason: "invalid JSON pointer" });
          seen.add(pointer);
        }
      } else {
        validPointers.push(pointer);
      }
    }
    const rightDoc = after.value;
    for (const parent of parents) {
      const absentInParent = status === "A" && parent === "HEAD";
      if (!absentInParent && isNonRegularMode(await treeMode(cwd, parent, field.file, target))) {
        changes.push({ file: field.file, pointer: "/", reason: "non-regular file mode" });
        break;
      }
      const before: ParsedJson = absentInParent
        ? { state: "absent" }
        : parse(await showBlob(cwd, parent, field.file, target));
      if (before.state === "invalid") {
        changes.push({ file: field.file, pointer: "/", reason: "invalid JSON" });
        break;
      }
      const leftDoc = before.value;
      diffPointers(field.file, validPointers, leftDoc, rightDoc, seen, changes);
    }
  }
  return changes;
}

type RevisionFieldEntry = { file: string; pointers: string[]; configured: boolean };

function mergeBuiltInFields(fields: readonly ProtectedField[]): RevisionFieldEntry[] {
  const byFile = new Map<string, RevisionFieldEntry>();
  const builtIn = [...builtInPackagePointers()];
  byFile.set("package.json", { file: "package.json", pointers: builtIn, configured: false });
  for (const field of fields) {
    const existing = byFile.get(field.file);
    if (existing) {
      existing.configured = true;
      existing.pointers.push(...field.pointers);
    } else {
      byFile.set(field.file, { file: field.file, pointers: [...field.pointers], configured: true });
    }
  }
  return [...byFile.values()];
}

export async function protectedFieldChangesForRevisions(
  cwd: string,
  baseSha: string,
  candidateSha: string,
  changedFiles: readonly string[],
  fields: readonly ProtectedField[],
  target?: GitTarget,
): Promise<FieldChange[]> {
  const changedSet = new Set(changedFiles);
  const changes: FieldChange[] = [];
  for (const entry of mergeBuiltInFields(fields)) {
    if (!isSafeFieldPath(entry.file)) {
      changes.push({ file: entry.file, pointer: "/", reason: "invalid protected field path" });
      continue;
    }
    recordAliasChanges(entry.file, changedFiles, changes);
    const seen = new Set<string>();
    const validPointers: string[] = [];
    for (const pointer of entry.pointers) {
      if (!isValidJsonPointer(pointer)) {
        if (!seen.has(pointer)) {
          changes.push({ file: entry.file, pointer, reason: "invalid JSON pointer" });
          seen.add(pointer);
        }
      } else {
        validPointers.push(pointer);
      }
    }
    if (!entry.configured && !changedSet.has(entry.file)) continue;
    const [baseMode, candidateMode] = await Promise.all([
      treeMode(cwd, baseSha, entry.file, target),
      treeMode(cwd, candidateSha, entry.file, target),
    ]);
    if (isNonRegularMode(baseMode) || isNonRegularMode(candidateMode)) {
      changes.push({ file: entry.file, pointer: "/", reason: "non-regular file mode" });
      continue;
    }
    const [beforeRaw, afterRaw] = await Promise.all([
      showBlob(cwd, baseSha, entry.file, target),
      showBlob(cwd, candidateSha, entry.file, target),
    ]);
    const before = parse(beforeRaw);
    const after = parse(afterRaw);
    if (before.state === "invalid" || after.state === "invalid") {
      changes.push({ file: entry.file, pointer: "/", reason: "invalid JSON" });
      continue;
    }
    diffPointers(entry.file, validPointers, before.value, after.value, seen, changes);
  }
  return changes;
}
