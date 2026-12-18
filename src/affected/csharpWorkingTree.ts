import { posix } from "node:path";
import { solutionOnlyImports } from "./csharpSolution.ts";
import { DIRECTORY_BUILD_FILES } from "./forceFull.ts";
import type { ProviderForceFullTrigger, RepoContext } from "./types.ts";
import { symlinkRefusal, workingTreeEntries } from "./workingTree.ts";

const NUGET_RESTORE_EXTENSIONS = ["nuget.g.props", "nuget.g.targets"];
const WORKING_TREE_ONLY = " (in the working tree only)";
const MSBUILD_LINKED_FILE_EFFECT =
  "MSBuild reads what it links to as the project's own file, with no ProjectReference, so an undeclared project edge is not proven absent";
const CSHARP_UNWALKED = [".git"];
const DIRECTORY_IMPORTS = [...DIRECTORY_BUILD_FILES, "Directory.Packages.props"].map((name) => name.toLowerCase());
const RESPONSE_FILES = ["directory.build.rsp", "msbuild.rsp"];

export function lowercaseName(path: string): string {
  return posix.basename(path).toLowerCase();
}

const BUILD_INPUT_EXTENSIONS = [
  ".cs",
  ".vb",
  ".fs",
  ".fsi",
  ".resx",
  ".razor",
  ".cshtml",
  ".xaml",
  ".csproj",
  ".vbproj",
  ".fsproj",
  ".props",
  ".targets",
];

export function isBuildInput(file: string): boolean {
  return BUILD_INPUT_EXTENSIONS.some((extension) => lowercaseName(file).endsWith(extension));
}

export function directoryPrefix(path: string): string {
  return path.slice(0, path.lastIndexOf("/") + 1);
}

export function isAutoResponseFile(file: string): boolean {
  return RESPONSE_FILES.includes(lowercaseName(file));
}

export function importsImplicitly(project: string, file: string): boolean {
  return (
    file.toLowerCase() === `${project}.user`.toLowerCase() ||
    (DIRECTORY_IMPORTS.includes(lowercaseName(file)) &&
      directoryPrefix(project).toLowerCase().startsWith(directoryPrefix(file).toLowerCase()))
  );
}

function rootToProjectDirectories(project: string): string[] {
  const segments = posix.dirname(project).split("/");
  return ["", ...segments.map((_, index) => segments.slice(0, index + 1).join("/"))];
}

export function workingTreeTrigger(
  project: string,
  solution: string,
  repo: RepoContext,
): ProviderForceFullTrigger | undefined {
  const obj = posix.join(posix.dirname(project), "obj");
  const listed = workingTreeEntries(repo.root, [...rootToProjectDirectories(project), obj]);
  if (!listed.ok) {
    const reason = `${listed.reason}, so no file MSBuild reads for ${project} only from the working tree is proven absent`;
    return { reason, file: project };
  }
  const prefix = `${lowercaseName(project)}.`;
  const extension = (file: string, exempt: readonly string[]) => {
    const name = lowercaseName(file);
    const rest = name.slice(prefix.length);
    return (
      posix.dirname(file).toLowerCase() === obj.toLowerCase() &&
      name.startsWith(prefix) &&
      [".props", ".targets"].some((suffix) => rest.endsWith(suffix)) &&
      !exempt.includes(rest)
    );
  };
  const imported = `is a project extension MSBuild imports into ${project}, which the C# provider does not read`;
  const tracked = repo.candidateFiles.find((file) => extension(file, []));
  if (tracked !== undefined) return { reason: `${tracked} ${imported}`, file: tracked };
  const committed = new Set(repo.candidateFiles.map((file) => file.toLowerCase()));
  const local = listed.value.filter((file) => !committed.has(file.toLowerCase()));
  const untracked = local.find((file) => extension(file, NUGET_RESTORE_EXTENSIONS));
  if (untracked !== undefined) return { reason: `${untracked}${WORKING_TREE_ONLY} ${imported}`, file: untracked };
  const rootOverrides = new Set(["global.json", ...solutionOnlyImports(solution)]);
  const implicit = local.find(
    (file) => importsImplicitly(project, file) || isAutoResponseFile(file) || rootOverrides.has(file.toLowerCase()),
  );
  if (implicit === undefined) return undefined;
  const reason = `${implicit}${WORKING_TREE_ONLY} is read by MSBuild for ${project}, and the C# provider reads only the commit`;
  return { reason, file: implicit };
}

export function symlinkTrigger(read: readonly string[], repo: RepoContext): ProviderForceFullTrigger | undefined {
  const reason = symlinkRefusal(read, repo.root, MSBUILD_LINKED_FILE_EFFECT, CSHARP_UNWALKED);
  return reason === undefined ? undefined : { reason };
}
