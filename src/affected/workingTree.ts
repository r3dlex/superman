/**
 * What the checkout a narrowed typecheck compiles in proves (spec §5.7 "Verified typecheck scope", ADR 0010): the
 * compiler-project checks list the directories where a project's emitted outputs would be, no tracked lockfile or
 * package.json may declare a local package, and no workspace package may be linked into a node_modules a
 * declared project resolves through. A probe that cannot read what it needs refuses narrowing with the reason.
 */
import { readdirSync, realpathSync } from "node:fs";
import { join, posix, relative, sep } from "node:path";

/** What a probe read, or why it could not read it. */
export type Found<T> = { ok: true; value: T } | { ok: false; reason: string };

/** Why narrowing is refused, or undefined when the working tree holds no such edge. */
type Refusal = string | undefined;

/** Files that declare the packages an install links or copies into node_modules: every lockfile and package.json. */
const PACKAGE_DECLARATIONS = [
  "package.json",
  "pnpm-lock.yaml",
  "package-lock.json",
  "npm-shrinkwrap.json",
  "yarn.lock",
  "bun.lock",
];

/**
 * Text a declaration holds when a package is local: pnpm, yarn and bun's `link:`, `file:` and `workspace:`
 * specifiers, pnpm's injected dependencies, npm's `"link": true`. A textual match may refuse needlessly, never wrongly.
 */
const LOCAL_PACKAGE_MARKERS = ["link:", "file:", "workspace:", '"link": true', '"link":true', "injected"];

/**
 * The entries of each directory in the working tree, or why one cannot be listed. Only a directory that is
 * not there (ENOENT) or a file on its path (ENOTDIR) lists none; any other error proves nothing absent.
 */
export function workingTreeEntries(root: string, dirs: readonly string[]): Found<string[]> {
  const entries: string[] = [];
  for (const dir of new Set(dirs)) {
    try {
      entries.push(...readdirSync(join(root, dir)).map((name) => posix.join(dir, name)));
    } catch (error) {
      const code = (error as { code?: string }).code;
      if (code !== "ENOENT" && code !== "ENOTDIR") {
        return { ok: false, reason: `cannot list ${dir} in the working tree (${code})` };
      }
    }
  }
  return { ok: true, value: entries };
}

/** A project root and every directory above it, up to the repository root ("."). */
function ancestry(root: string): string[] {
  const segments = root.split("/");
  return [".", ...segments.map((_, index) => segments.slice(0, index + 1).join("/"))];
}

/** Each entry of the node_modules `dirs`, and of every scope (`@scope`) among them, or why one cannot be listed. */
function packageEntries(root: string, dirs: readonly string[]): Found<string[]> {
  const top = workingTreeEntries(root, dirs);
  if (!top.ok) return top;
  const scoped = workingTreeEntries(
    root,
    top.value.filter((entry) => posix.basename(entry).startsWith("@")),
  );
  return scoped.ok ? { ok: true, value: [...top.value, ...scoped.value] } : scoped;
}

/** Where a working-tree entry resolves, as segments from the repository root, or why it does not resolve. */
function resolvedEntry(root: string, entry: string): Found<string[]> {
  try {
    return { ok: true, value: relative(realpathSync(root), realpathSync(join(root, entry))).split(sep) };
  } catch (error) {
    return { ok: false, reason: `cannot resolve ${entry} in the working tree (${(error as { code?: string }).code})` };
  }
}

/**
 * An import resolved through a node_modules link into the repository compiles that package's sources with no
 * project reference, and composite never raises TS6307 for it (tsrs 0.20.1): a pnpm or hoisted workspace link
 * is an undeclared project edge. Read in the root's node_modules and each one up a declared project's root
 * (`projectRoots`, from the repository root): every package entry, scoped ones included.
 */
export function workspaceLinkRefusal(projectRoots: readonly string[], root: string): Refusal {
  const dirs = projectRoots.flatMap((projectRoot) =>
    ancestry(projectRoot).map((dir) => posix.join(dir, "node_modules")),
  );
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

/**
 * A local package an install links or copies into node_modules, at any depth: a pnpm store peer link, an npm
 * nested link, an injected or `file:` copy. Each resolves by package name with no project reference and no TS6307
 * (tsrs 0.20.1), so the declaration decides, not a walk of the store: any tracked lockfile or package.json naming
 * a local package, or one that cannot be read, refuses narrowing. `read` returns a tracked file's text.
 */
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
