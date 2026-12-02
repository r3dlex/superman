/**
 * Protected JSON-pointer fields. The comparison reads the index blob for the
 * candidate and `HEAD` for the approved base, so a staged edit is judged
 * before it is committed. A pointer that is absent on both sides is not a
 * change; a pointer that appears or disappears is.
 */
import type { ProtectedField } from "../config.ts";
import type { StagedEntry } from "../git.ts";
import { mergeParents, showBlob } from "../git.ts";

type Json = Record<string, unknown>;

export type FieldChange = { file: string; pointer: string };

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

function parse(text: string | undefined): Json | undefined {
  if (text === undefined) return undefined;
  try {
    const value = JSON.parse(text) as unknown;
    return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Json) : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The protected-field changes in the staged index. A file the base does not
 * hold is judged as `{}`, so every protected pointer that appears is a
 * change. A file the index deletes is judged the same way: every protected
 * pointer disappears.
 */
export async function protectedFieldChanges(
  cwd: string,
  entries: StagedEntry[],
  fields: ProtectedField[],
  host?: Parameters<typeof showBlob>[3],
): Promise<FieldChange[]> {
  const staged = new Map(entries.map((entry) => [entry.path, entry.status]));
  const parents = ["HEAD", ...(await mergeParents(cwd, host))];
  const merge = parents.length > 1;
  const changes: FieldChange[] = [];
  for (const field of fields) {
    const status = staged.get(field.file);
    // A merge can leave the index equal to HEAD while another parent differs;
    // the file then has no staged diff, but the merge still records it.
    if (status === undefined && !merge) continue;
    const after = status === "D" ? undefined : parse(await showBlob(cwd, ":0", field.file, host));
    const seen = new Set<string>();
    for (const parent of parents) {
      const before = status === "A" ? undefined : parse(await showBlob(cwd, parent, field.file, host));
      for (const pointer of field.pointers) {
        if (seen.has(pointer)) continue;
        const left = lookup(before, pointer);
        const right = lookup(after, pointer);
        if (left.found !== right.found) {
          changes.push({ file: field.file, pointer });
          seen.add(pointer);
          continue;
        }
        if (left.found && JSON.stringify(left.value) !== JSON.stringify(right.value)) {
          changes.push({ file: field.file, pointer });
          seen.add(pointer);
        }
      }
    }
  }
  return changes;
}
