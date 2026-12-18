/**
 * What the checkout a narrowed typecheck compiles in proves (spec §5.7 "Verified typecheck scope", ADR 0010): the
 * compiler-project checks list the directories where a project's emitted outputs would be, no tracked lockfile or
 * package.json may declare a local package, no symlink may lie where a declared project reads sources (its root,
 * and each declared input outside it), and no workspace package may be linked into a node_modules a declared
 * project resolves through. Links and symlinks are read in the working tree, not from tracked file modes: the
 * narrowed and the full typecheck both compile in the tree the model reads (CI's checkout or the developer's), and
 * pre-pr's snapshot writes a tracked symlink as a plain text file, which neither compile follows. A probe that
 * cannot read what it needs refuses narrowing.
 */
import { type Dirent, readdirSync, realpathSync } from "node:fs";
import { posix, relative, resolve, sep } from "node:path";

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
 * What right under a walked directory is not walked for symlinks: its node_modules, read for package links instead
 * (even when it is itself a symlink, as a lane worktree's is), and its .git, which holds no source.
 */
const UNWALKED = ["node_modules", ".git"];

const TSRS_LINKED_FILE_EFFECT =
  "the compiler reads what it links to with no project reference and no TS6307, so an undeclared project edge is not proven absent";

/**
 * A working-tree directory's entries, or why it cannot be listed. Only a directory that is not there (ENOENT) or
 * a file on its path (ENOTDIR) lists none; any other error proves nothing absent.
 */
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

/** The entries of each directory in the working tree, from the repository root, or why one cannot be listed. */
export function workingTreeEntries(root: string, dirs: readonly string[]): Found<string[]> {
  const entries: string[] = [];
  for (const dir of new Set(dirs)) {
    const listed = listDirectory(root, dir);
    if (!listed.ok) return listed;
    entries.push(...listed.value.map((entry) => posix.join(dir, entry.name)));
  }
  return { ok: true, value: entries };
}

/**
 * A symlink where a declared project reads sources (`read`, from the repository root: its root, and the directory
 * of each declared input outside it) lets the compiler read what it links to as the project's own file, with no
 * project reference and no TS6307: with packages/app/src/linked -> ../../core/src, `tsrs --noEmit -p
 * packages/app/tsconfig.json` (tsrs 0.20.1) type-checks core's source through it (TS2345). So any symlink there,
 * file or directory, dangling or not, refuses narrowing, and so does a directory in `read` that a symlink on its
 * way puts elsewhere (a listing would follow it). Every other entry is walked in turn (a file lists nothing), and
 * a Set visits each once.
 */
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

/** A directory and every directory above it, up to the repository root ("."). */
function ancestry(dir: string): string[] {
  const segments = dir.split("/");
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
    return { ok: true, value: relative(realpathSync(root), realpathSync(resolve(root, entry))).split(sep) };
  } catch (error) {
    return { ok: false, reason: `cannot resolve ${entry} in the working tree (${(error as { code?: string }).code})` };
  }
}

/**
 * An import resolved through a node_modules link into the repository compiles that package's sources with no
 * project reference, and composite never raises TS6307 for it (tsrs 0.20.1): a pnpm or hoisted workspace link
 * is an undeclared project edge. Read in the root's node_modules and each one up a directory where a declared
 * project reads sources (`read`, as {@link symlinkRefusal} takes it): every package entry, scoped ones included.
 */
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
