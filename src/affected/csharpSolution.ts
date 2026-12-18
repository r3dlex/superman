import { posix } from "node:path";
import { isRootPath } from "./forceFull.ts";
import type { ProviderForceFullTrigger } from "./types.ts";

const BUILDABLE_PROJECT_EXTENSIONS = [".csproj", ".fsproj", ".vbproj"];
const SOLUTION_EXTENSIONS = [".sln", ".slnx", ".slnf"];
const SLNX_ELEMENTS_SLN_ADD_WRITES = ["solution", "folder", "project", "file"];

export function solutionOnlyImports(solution: string): string[] {
  const name = posix.basename(solution);
  const classic = posix.extname(name).toLowerCase() === ".sln";
  const beforeAfter = classic ? [`before.${name}.targets`, `after.${name}.targets`] : [];
  return ["Directory.Solution.props", "Directory.Solution.targets", ...beforeAfter].map((entry) => entry.toLowerCase());
}

function hasExtension(path: string, extensions: readonly string[]): boolean {
  return extensions.some((extension) => path.toLowerCase().endsWith(extension));
}

export function isAnyMsbuildProject(path: string): boolean {
  return path.toLowerCase().endsWith("proj");
}

export function isBuildableProject(path: string): boolean {
  return hasExtension(path, BUILDABLE_PROJECT_EXTENSIONS);
}

export function rootSolutions(files: readonly string[]): string[] {
  return files.filter((file) => isRootPath(file) && hasExtension(file, SOLUTION_EXTENSIONS));
}

export function globalSection(lines: readonly string[], name: string): string[] {
  const start = lines.findIndex((line) => line.startsWith(`GlobalSection(${name})`));
  if (start < 0) return [];
  const end = lines.indexOf("EndGlobalSection", start + 1);
  return end === -1 ? [] : lines.slice(start + 1, end);
}

function configuresAsSlnAddWrites(lines: readonly string[]): boolean {
  const configurations = globalSection(lines, "SolutionConfigurationPlatforms").map((line) => line.split(" = ")[0]);
  const projectLines = lines.filter((line) => line.startsWith("Project(")).map((line) => line.split('", "'));
  if (projectLines.some((parts) => parts.length < 3)) return false;
  const expected = projectLines
    .filter(([, path]) => isAnyMsbuildProject(path))
    .flatMap(([, , guid]) =>
      configurations.flatMap((configuration) => {
        const entry = `${guid.slice(0, -1)}.${configuration}`;
        const mapped = `${configuration.split("|")[0]}|Any CPU`;
        return [`${entry}.ActiveCfg = ${mapped}`, `${entry}.Build.0 = ${mapped}`];
      }),
    );
  const actual = globalSection(lines, "ProjectConfigurationPlatforms");
  return (
    configurations.some((configuration) => configuration.startsWith("Debug|")) &&
    expected.sort().join("\n") === actual.sort().join("\n")
  );
}

function entrySlnAddDoesNotWrite(solution: string, text: string): string | undefined {
  const extension = posix.extname(solution).toLowerCase();
  if (extension === ".slnx") {
    const element = [...text.matchAll(/<(\w+)/g)]
      .map(([, name]) => name.toLowerCase())
      .find((name) => !SLNX_ELEMENTS_SLN_ADD_WRITES.includes(name));
    return element && `<${element}>`;
  }
  if (extension !== ".sln") return undefined;
  const lines = text.split("\n").map((line) => line.trim());
  const section = lines.find((line) => line.startsWith("ProjectSection("));
  if (section !== undefined) return section.split(" ")[0];
  return configuresAsSlnAddWrites(lines) ? undefined : "its project configurations";
}

export function referencedSolutionPath(
  solution: string,
  text: string,
): { ok: true; path: string | undefined } | { ok: false; reason: string } {
  if (posix.extname(solution).toLowerCase() !== ".slnf") return { ok: true, path: undefined };
  try {
    const parsed = JSON.parse(text) as { solution?: { path?: unknown } };
    if (typeof parsed?.solution?.path !== "string" || parsed.solution.path.trim() === "") {
      return { ok: false, reason: `${solution} does not name a solution.path` };
    }
    return { ok: true, path: posix.normalize(parsed.solution.path.replaceAll("\\", "/")) };
  } catch {
    return { ok: false, reason: `${solution} is not valid JSON` };
  }
}

export function solutionBuildTrigger(
  solution: string,
  text: string,
  files: readonly string[],
): ProviderForceFullTrigger | undefined {
  const dir = solution.slice(0, solution.lastIndexOf("/") + 1).toLowerCase();
  const solutionTargets = solutionOnlyImports(solution).map((name) => `${dir}${name}`);
  const imported = files.find((file) => solutionTargets.includes(file.toLowerCase()));
  if (imported !== undefined) {
    return {
      reason: `${imported} is imported only when MSBuild builds ${solution}, not by dotnet build <project>`,
      file: imported,
    };
  }
  const entry = entrySlnAddDoesNotWrite(solution, text);
  if (entry === undefined) return undefined;
  const reason = `${solution}: ${entry} may skip a listed project or build it otherwise than dotnet build <project>`;
  return { reason, file: solution };
}
