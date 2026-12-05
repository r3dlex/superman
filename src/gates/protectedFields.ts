/**
 * Protected JSON-pointer fields. The comparison reads the index blob for the
 * candidate and `HEAD` for the approved base, so a staged edit is judged
 * before it is committed. A pointer that is absent on both sides is not a
 * change; a pointer that appears or disappears is. Invalid or non-object JSON
 * fails closed rather than silently matching an absent base pointer.
 */
import { canonicalJson } from "../canonicalJson.ts";
import type { ProtectedField } from "../config.ts";
import { type GitTarget, mergeParents, type StagedEntry, showBlob, stagedMode, treeMode } from "../git.ts";

type Json = Record<string, unknown>;
type ParsedJson = { state: "absent" } | { state: "object"; value: Json } | { state: "invalid" };

export type FieldChange = { file: string; pointer: string; reason?: string };

const REGULAR_MODE = /^100(?:644|755)$/u;

function normalizeFileKey(path: string): string {
  return path.normalize("NFC").replaceAll("\\", "/").replace(/^\.\//u, "").toLowerCase();
}

function isNonRegularMode(mode: string | undefined): boolean {
  return mode !== undefined && !REGULAR_MODE.test(mode);
}

function pointerSegments(pointer: string): string[] {
  return pointer
    .replace(/^\//u, "")
    .split("/")
    .map((segment) => segment.replaceAll("~1", "/").replaceAll("~0", "~"));
}

function lookup(value: unknown, pointer: string): { found: boolean; value?: unknown } {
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
    const value = JSON.parse(text) as unknown;
    return typeof value === "object" && value !== null && !Array.isArray(value)
      ? { state: "object", value: value as Json }
      : { state: "invalid" };
  } catch {
    return { state: "invalid" };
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
  const parents = ["HEAD", ...(await mergeParents(cwd, target))];
  const merge = parents.length > 1;
  const changes: FieldChange[] = [];
  for (const field of fields) {
    const fieldKey = normalizeFileKey(field.file);
    for (const entry of entries) {
      if (entry.path !== field.file && normalizeFileKey(entry.path) === fieldKey) {
        changes.push({ file: entry.path, pointer: "/", reason: `case/Unicode alias of ${field.file}` });
      }
    }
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
    const rightDoc = after.state === "object" ? after.value : undefined;
    const seen = new Set<string>();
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
      for (const pointer of field.pointers) {
        if (seen.has(pointer)) continue;
        const left = lookup(leftDoc, pointer);
        const right = lookup(rightDoc, pointer);
        if (left.found !== right.found || (left.found && canonicalJson(left.value) !== canonicalJson(right.value))) {
          changes.push({ file: field.file, pointer });
          seen.add(pointer);
        }
      }
    }
  }
  return changes;
}
