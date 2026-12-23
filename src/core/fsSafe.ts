import { lstatSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { join, resolve, sep } from "node:path";

export type DirectoryRootState = { state: "missing" } | { state: "directory" } | { state: "invalid"; issue: string };
export type RegularFileState = { state: "missing" } | { state: "file" } | { state: "invalid"; issue: string };

function inspectPathState(
  path: string,
  label: string,
  expected: "directory" | "file",
): { state: "missing" } | { state: "ok" } | { state: "invalid"; issue: string } {
  let stat: ReturnType<typeof lstatSync>;
  try {
    stat = lstatSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { state: "missing" };
    throw error;
  }
  if (stat.isSymbolicLink()) return { state: "invalid", issue: `symlink is not allowed at ${label}` };
  if (expected === "directory" && !stat.isDirectory())
    return { state: "invalid", issue: `${label} is not a directory` };
  if (expected === "file" && !stat.isFile()) return { state: "invalid", issue: `${label} is not a regular file` };
  return { state: "ok" };
}

export function inspectDirectoryRoot(root: string, label: string): DirectoryRootState {
  const checked = inspectPathState(root, label, "directory");
  return checked.state === "ok" ? { state: "directory" } : checked;
}

export function inspectNestedDirectory(cwd: string, segments: readonly string[]): DirectoryRootState {
  let current = resolve(cwd);
  let label = "";
  for (const segment of segments) {
    current = join(current, segment);
    label = label ? `${label}/${segment}` : segment;
    const state = inspectDirectoryRoot(current, label);
    if (state.state !== "directory") return state;
  }
  return { state: "directory" };
}

export function inspectOptionalRegularFile(path: string, label: string): RegularFileState {
  const checked = inspectPathState(path, label, "file");
  return checked.state === "ok" ? { state: "file" } : checked;
}

export function walkRegularFiles(
  directory: string,
  baseRelative: string,
  treeLabel = "skill tree",
): { files: string[]; issues: string[] } {
  const files: string[] = [];
  const issues: string[] = [];
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const full = join(directory, entry.name);
    const relative = baseRelative ? `${baseRelative}/${entry.name}` : entry.name;
    if (entry.isSymbolicLink()) {
      issues.push(`symlink is not allowed in ${treeLabel}: ${relative}`);
      continue;
    }
    if (entry.isDirectory()) {
      const nested = walkRegularFiles(full, relative, treeLabel);
      files.push(...nested.files);
      issues.push(...nested.issues);
    } else if (entry.isFile()) {
      files.push(relative);
    } else {
      issues.push(`non-regular file is not allowed in ${treeLabel}: ${relative}`);
    }
  }
  return { files: files.sort(), issues };
}

export function findSymlinkSegment(
  root: string,
  relativePath: string,
  lstat: (path: string) => { isSymbolicLink(): boolean } = lstatSync,
): string | undefined {
  let current = "";
  for (const part of relativePath.split("/")) {
    current = current ? `${current}/${part}` : part;
    let stat: { isSymbolicLink(): boolean };
    try {
      stat = lstat(join(root, current));
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT" || code === "ENOTDIR") return undefined;
      throw error;
    }
    if (stat.isSymbolicLink()) return current;
  }
  return undefined;
}

type RootedFile = { state: "missing" | "irregular" | "escaped"; path?: undefined } | { state: "file"; path: string };

export function locateRegularFileInRoot(canonicalRoot: string, relPath: string): RootedFile {
  const candidate = resolve(canonicalRoot, relPath);
  const stat = lstatSync(candidate, { throwIfNoEntry: false });
  if (!stat) return { state: "missing" };
  if (!stat.isFile()) return { state: "irregular" };
  const path = realpathSync(candidate);
  return path.startsWith(`${canonicalRoot}${sep}`) ? { state: "file", path } : { state: "escaped" };
}

export function readRegularFileInRoot(root: string, relPath: string): Buffer | undefined {
  try {
    const canonicalRoot = realpathSync(root);
    const target = join(canonicalRoot, relPath);
    if (!lstatSync(target).isFile()) return undefined;
    const resolved = realpathSync(target);
    if (resolved.startsWith(`${canonicalRoot}${sep}`)) return readFileSync(resolved);
  } catch {}
  return undefined;
}
