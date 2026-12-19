import { type Dirent, readdirSync, realpathSync } from "node:fs";
import { posix, relative, resolve, sep } from "node:path";

export type Found<T> = { ok: true; value: T } | { ok: false; reason: string };

type Refusal = string | undefined;

const PACKAGE_DECLARATIONS = [
  "package.json",
  "pnpm-lock.yaml",
  "package-lock.json",
  "npm-shrinkwrap.json",
  "yarn.lock",
  "bun.lock",
];

const LOCAL_PACKAGE_MARKERS = ["link:", "file:", "workspace:", '"link": true', '"link":true', "injected"];

const UNWALKED = ["node_modules", ".git"];

const TSRS_LINKED_FILE_EFFECT =
  "the compiler reads what it links to with no project reference and no TS6307, so an undeclared project edge is not proven absent";

function listDirectory(root: string, dir: string): Found<Dirent[]> {
  try {
    return { ok: true, value: readdirSync(resolve(root, dir), { withFileTypes: true }) };
  } catch (error) {
    const code = (error as { code?: string }).code;
    return code === "ENOENT" || code === "ENOTDIR"
      ? { ok: true, value: [] }
      : { ok: false, reason: `cannot list ${dir} in the working tree (${code})` };
  }
}

export function workingTreeEntries(root: string, dirs: readonly string[]): Found<string[]> {
  const entries: string[] = [];
  for (const dir of new Set(dirs)) {
    const listed = listDirectory(root, dir);
    if (!listed.ok) return listed;
    entries.push(...listed.value.map((entry) => posix.join(dir, entry.name)));
  }
  return { ok: true, value: entries };
}

export function symlinkRefusal(
  read: readonly string[],
  root: string,
  linkedFileEffect = TSRS_LINKED_FILE_EFFECT,
  unwalkedNames: readonly string[] = UNWALKED,
): Refusal {
  for (const dir of read) {
    const real = resolvedEntry(root, dir);
    if (real.ok && real.value.join(sep) !== relative(root, resolve(root, dir))) {
      return `${dir} resolves to ${real.value.join("/")} through a symlink: ${linkedFileEffect}`;
    }
  }
  const unwalked = new Set(read.flatMap((dir) => unwalkedNames.map((name) => posix.join(dir, name))));
  const pending = new Set(read);
  for (const dir of pending) {
    const listed = listDirectory(root, dir);
    if (!listed.ok) return `${listed.reason}, so no symlink where a compiler project reads sources is proven absent`;
    for (const entry of listed.value) {
      const path = posix.join(dir, entry.name);
      if (unwalked.has(path)) continue;
      if (entry.isSymbolicLink()) {
        return `${path} is a symlink where a compiler project reads sources (its root, or a declared input outside it): ${linkedFileEffect}`;
      }
      pending.add(path);
    }
  }
  return undefined;
}

function ancestry(dir: string): string[] {
  const segments = dir.split("/");
  return [".", ...segments.map((_, index) => segments.slice(0, index + 1).join("/"))];
}

function packageEntries(root: string, dirs: readonly string[]): Found<string[]> {
  const top = workingTreeEntries(root, dirs);
  if (!top.ok) return top;
  const scoped = workingTreeEntries(
    root,
    top.value.filter((entry) => posix.basename(entry).startsWith("@")),
  );
  return scoped.ok ? { ok: true, value: [...top.value, ...scoped.value] } : scoped;
}

function resolvedEntry(root: string, entry: string): Found<string[]> {
  try {
    return { ok: true, value: relative(realpathSync(root), realpathSync(resolve(root, entry))).split(sep) };
  } catch (error) {
    return { ok: false, reason: `cannot resolve ${entry} in the working tree (${(error as { code?: string }).code})` };
  }
}

export function workspaceLinkRefusal(read: readonly string[], root: string): Refusal {
  const dirs = read.flatMap((source) => ancestry(source).map((dir) => posix.join(dir, "node_modules")));
  const entries = packageEntries(root, dirs);
  if (!entries.ok) return `${entries.reason}, so no workspace package link is proven absent`;
  for (const entry of entries.value) {
    const target = resolvedEntry(root, entry);
    if (!target.ok) return `${target.reason}, so no workspace package link is proven absent`;
    if (target.value[0] !== ".." && !target.value.includes("node_modules")) {
      return `${entry} links to ${target.value.join("/")}, inside the repository: a compiler project imports it by package name with no project reference and no TS6307, so an undeclared project edge is not proven absent`;
    }
  }
  return undefined;
}

export async function localPackageRefusal(
  trackedFiles: readonly string[],
  read: (path: string) => Promise<string | undefined>,
): Promise<Refusal> {
  for (const path of trackedFiles.filter((file) => PACKAGE_DECLARATIONS.includes(posix.basename(file)))) {
    const text = await read(path);
    if (text === undefined) return `cannot read ${path}, so no local package dependency is proven absent`;
    const marker = LOCAL_PACKAGE_MARKERS.find((known) => text.includes(known));
    if (marker) {
      return `${path} declares a local package (${marker}): a compiler project can resolve it by package name through a link or copy at any depth of node_modules, with no project reference and no TS6307, so an undeclared project edge is not proven absent`;
    }
  }
  return undefined;
}
