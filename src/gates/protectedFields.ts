/**
 * Protected JSON-pointer fields. Supports both staged-index comparison
 * (`:0` against `HEAD` + `MERGE_HEAD` parents for pre-commit) and revision-pair
 * comparison (`baseSha` against `candidateSha` for G4 PR evaluation) with
 * built-in `package.json` pointers and RFC 6901 validation.
 */
import { canonicalJson } from "../canonicalJson.ts";
import type { ProtectedField } from "../config.ts";
import { type GitTarget, mergeParents, type StagedEntry, showBlob, stagedMode, treeMode } from "../git.ts";
import { asObject } from "../json.ts";
import { configTemplate } from "../templates/config.ts";

type Json = Record<string, unknown>;
type ParsedJson = { state: "absent" } | { state: "object"; value: Json } | { state: "invalid" };

export type FieldChange = { file: string; pointer: string; reason?: string };

const REGULAR_MODE = /^100(?:644|755)$/u;
const INVALID_TILDE = /~(?![01])/u;

let cachedPackagePointers: readonly string[] | undefined;

/** Built-in `package.json` protected pointers reused from `src/templates/config.ts`. */
export function builtInPackagePointers(): readonly string[] {
  if (!cachedPackagePointers) {
    const rendered = JSON.parse(
      configTemplate({ appId: 1, appSlug: "superman", approver: "approver", repo: "owner/repo", requiredChecks: [] }),
    ) as { paths: { protectedFields: ProtectedField[] } };
    cachedPackagePointers = rendered.paths.protectedFields[0].pointers;
  }
  return cachedPackagePointers;
}

/** Strict RFC 6901 JSON Pointer syntax validation (`""` or `/...` with only `~0`/`~1` escapes). */
export function isValidJsonPointer(pointer: string): boolean {
  return pointer === "" || (pointer.startsWith("/") && !INVALID_TILDE.test(pointer));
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
  if (value === undefined) return { found: false };
  let current: unknown = value;
  for (const segment of pointerSegments(pointer)) {
    if (typeof current !== "object" || current === null || Array.isArray(current)) return { found: false };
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

/**
 * The protected-field changes in the staged index. A file the base does not
 * hold is judged as `{}`, so every protected pointer that appears is a
 * change. A file the index deletes is judged the same way: every protected
 * pointer disappears. Invalid JSON on either side fails closed.
 */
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
    // A merge can leave the index equal to HEAD while another parent differs;
    // the file then has no staged diff, but the merge still records it.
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
      if (INVALID_TILDE.test(pointer)) {
        if (!seen.has(pointer)) {
          changes.push({ file: field.file, pointer, reason: "invalid JSON pointer" });
          seen.add(pointer);
        }
      } else {
        validPointers.push(pointer);
      }
    }
    const rightDoc = after.state === "object" ? after.value : undefined;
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
      const leftDoc = before.state === "object" ? before.value : undefined;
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
      for (const pointer of field.pointers) {
        if (!existing.pointers.includes(pointer)) existing.pointers.push(pointer);
      }
    } else {
      byFile.set(field.file, { file: field.file, pointers: [...field.pointers], configured: true });
    }
  }
  return [...byFile.values()];
}

/**
 * Revision-pair protected-field evaluation for G4 PR checks (`baseSha` vs
 * `candidateSha`). Always includes built-in `package.json` protected pointers
 * alongside configured `fields`, validates strict RFC 6901 pointer syntax,
 * rejects symlinks/submodules, invalid JSON, unsafe paths, and case/Unicode
 * aliases, while leaving unrelated `package.json` metadata editable.
 */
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
    diffPointers(
      entry.file,
      validPointers,
      before.state === "object" ? before.value : undefined,
      after.state === "object" ? after.value : undefined,
      seen,
      changes,
    );
  }
  return changes;
}
