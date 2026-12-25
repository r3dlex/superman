import { typecheckArgvs } from "../config.ts";
import { withLeftOut } from "../toolEnv.ts";
import { expandChangedPaths, repositoryFiles, tagSuffix } from "./changedPaths.ts";
import {
  type Element,
  lastPropertyValue,
  namedPaths,
  packageIds,
  profileTrigger,
  scan,
  testElements,
} from "./csharpMsbuild.ts";
import {
  isAnyMsbuildProject,
  isBuildableProject,
  referencedSolutionPath,
  rootSolutions,
  solutionBuildTrigger,
} from "./csharpSolution.ts";
import {
  directoryPrefix,
  importsImplicitly,
  isAutoResponseFile,
  isBuildInput,
  lowercaseName,
  symlinkTrigger,
  workingTreeTrigger,
} from "./csharpWorkingTree.ts";
import { walkDependents } from "./dependents.ts";
import { isRootPath, normalizeRepoPath } from "./forceFull.ts";
import { runProviderTool } from "./providerTool.ts";
import type {
  AffectedProvider,
  AffectedProviderInput,
  ProviderForceFullTrigger,
  ProviderOutput,
  ProviderTarget,
  RepoContext,
} from "./types.ts";

const RECORDED_TEST_PROJECT_PACKAGES = ["microsoft.net.test.sdk", "mstest", "xunit"];
const RECORDED_NEUTRAL_PACKAGES = [
  "coverlet.collector",
  "mstest.testframework",
  "nunit",
  "nunit.analyzers",
  "nunit3testadapter",
  "xunit.assert",
  "xunit.runner.visualstudio",
];
const RECORDED_TEST_PROPERTIES = ["istestproject", "enablemstestrunner"];
const ANALYZER_CONFIG_NAMES = [".editorconfig", ".globalconfig"];
const ELEMENTS_FORBIDDEN_IN_IMPORTS = ["projectreference", "import", "sdk"];
const LITERAL_BOOLEANS = ["true", "false"];

type Runner = {
  flagsBeforeProject: readonly string[];
  solutionFlags: readonly (readonly string[])[];
  passesNonTestProject: boolean;
};
const RUNNERS = new Map<unknown, Runner>([
  ["VSTest", { flagsBeforeProject: [], solutionFlags: [[]], passesNonTestProject: true }],
  [
    "Microsoft.Testing.Platform",
    { flagsBeforeProject: ["--project"], solutionFlags: [["--solution"], ["--project"]], passesNonTestProject: false },
  ],
]);

function testGateTrigger(
  claimed: ReadonlySet<string>,
  argv: readonly string[],
  solution: string,
  runner: Runner,
): ProviderForceFullTrigger | undefined {
  if (claimed.size === 0) return undefined;
  const accepted = [["dotnet", "test"], ...runner.solutionFlags.map((flags) => ["dotnet", "test", ...flags, solution])];
  if (accepted.some((candidate) => JSON.stringify(argv) === JSON.stringify(candidate))) return undefined;
  return {
    reason: `the configured full test command is not plain dotnet test for ${solution}, so a per-project dotnet test cannot stand in for it`,
  };
}

type GlobalJson = { test?: { runner?: unknown } };

type ProjectEdges = ReadonlyMap<string, Iterable<string>>;

class ForceFullTriggerError extends Error {
  readonly trigger: ProviderForceFullTrigger;
  constructor(trigger: ProviderForceFullTrigger) {
    super(trigger.reason);
    this.trigger = trigger;
  }
}

type AddedPackage = { id: string; file: string };

type Project = {
  path: string;
  dir: string;
  references: string[];
  imports: string[];
  testByOwnFile: boolean;
  ownTestPackages: AddedPackage[];
  undecidedPackages: AddedPackage[];
};

type Ownership = "import" | "implicit-import" | "project-directory";

function ownership(project: Project, file: string): Ownership | undefined {
  if (project.imports.includes(file)) return "import";
  if (importsImplicitly(project.path, file)) return "implicit-import";
  if (isBuildInput(file) && file.startsWith(project.dir)) return "project-directory";
  return undefined;
}

function imports(project: Project, file: string): boolean {
  return project.imports.includes(file) || importsImplicitly(project.path, file);
}

function raise(trigger: ProviderForceFullTrigger): never;
function raise(trigger: ProviderForceFullTrigger | undefined): void;
function raise(trigger: ProviderForceFullTrigger | undefined): void {
  if (trigger) throw new ForceFullTriggerError(trigger);
}

function parseXml(file: string, xml: string): Element[] {
  const scanned = scan(xml);
  if (!scanned.ok) raise({ reason: `${file}: ${scanned.reason} is outside the supported MSBuild profile`, file });
  return scanned.elements;
}

async function runDotnet(args: readonly string[], repo: RepoContext): Promise<string> {
  const result = await runProviderTool(["dotnet", ...args], { ...repo, declaredEnv: repo.config.gates.env });
  if (result.status !== 0) {
    const failure = `dotnet ${args.join(" ")} exited ${String(result.status)}: ${result.stderr}`;
    throw new Error(withLeftOut(failure, result));
  }
  return result.stdout;
}

async function listProjects(solution: string, repo: RepoContext): Promise<string[]> {
  const lines = (await runDotnet(["sln", solution, "list"], repo))
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== "");
  if (lines[0] !== "Project(s)" || lines[1] !== "----------") {
    raise({
      reason: `unexpected dotnet sln ${solution} list output; cannot establish listed projects`,
      file: solution,
    });
  }
  const projects = lines.slice(2).map((line) => normalizeRepoPath(line));
  const other = projects.find((path) => !isBuildableProject(path));
  if (other !== undefined) {
    const reason = `${solution} lists ${other}; only .csproj, .fsproj and .vbproj projects have dotnet build argv`;
    raise({ reason, file: other });
  }
  return projects;
}

function importedPackages(file: string, xml: string): AddedPackage[] {
  const elements = parseXml(file, xml);
  const forbidden = elements.map(({ name }) => name).filter((name) => ELEMENTS_FORBIDDEN_IN_IMPORTS.includes(name));
  const [name] = [...forbidden, ...testElements(elements)];
  if (name !== undefined) {
    const reason = `${file}: <${name} in an imported file is outside the supported MSBuild profile`;
    raise({ reason, file });
  }
  if (elements.some((element) => element.attributes.has("sdk"))) {
    const reason = `${file}: Sdk attribute in an imported file is outside the supported MSBuild profile`;
    raise({ reason, file });
  }
  raise(profileTrigger(file, elements));
  return packageIds(elements)
    .filter((id) => !RECORDED_NEUTRAL_PACKAGES.includes(id))
    .map((id) => ({ id, file }));
}

function readLiteralBoolean(path: string, elements: readonly Element[], name: string): string | undefined {
  const value = lastPropertyValue(elements, name);
  if (value !== undefined && !LITERAL_BOOLEANS.includes(value)) {
    raise({ reason: `${path}: <${name}> value "${value}" is not literal true or false`, file: path });
  }
  return value;
}

function classifyByOwnFile(
  path: string,
  elements: readonly Element[],
): Pick<Project, "testByOwnFile" | "ownTestPackages" | "undecidedPackages"> {
  const sdks = elements
    .filter((element) => element.attributes.has("sdk"))
    .map((element) => element.attributes.get("sdk"));
  if (sdks.join(", ").toLowerCase() !== "microsoft.net.sdk" || elements.some((element) => element.name === "sdk")) {
    const reason = `${path} does not use Sdk="Microsoft.NET.Sdk" alone, the one SDK the C# provider's test classification is recorded for`;
    raise({ reason, file: path });
  }
  const properties = testElements(elements);
  const unknown = properties.find((name) => !RECORDED_TEST_PROPERTIES.includes(name));
  if (unknown !== undefined) {
    const reason = `${path}: ${unknown} has no recorded effect on test classification`;
    raise({ reason, file: path });
  }
  const packages = packageIds(elements);
  const testPackages = packages.filter((id) => RECORDED_TEST_PROJECT_PACKAGES.includes(id));
  const recorded = [...testPackages, ...packages.filter((id) => RECORDED_NEUTRAL_PACKAGES.includes(id))];
  if (recorded.length + properties.length > 0 && elements.some((element) => element.attributes.has("condition"))) {
    const reason = `${path}: a Condition beside a test package or property is outside the supported MSBuild profile`;
    raise({ reason, file: path });
  }
  const declared = readLiteralBoolean(path, elements, "istestproject");
  const enableRunner = readLiteralBoolean(path, elements, "enablemstestrunner");
  const mstestRunner = enableRunner === "true" && packages.includes("mstest");
  const added = (ids: string[]) => ids.map((id) => ({ id, file: path }));
  return {
    testByOwnFile: (declared === undefined ? testPackages.length > 0 : declared === "true") || mstestRunner,
    ownTestPackages: added(testPackages),
    undecidedPackages: added(packages.filter((id) => !recorded.includes(id))),
  };
}

function parseProject(path: string, xml: string, files: readonly string[]): Project {
  const dir = directoryPrefix(path);
  const elements = parseXml(path, xml);
  raise(profileTrigger(path, elements));
  const imports = namedPaths(elements, "import", "project", dir);
  for (const imported of imports) {
    if (!files.includes(imported)) {
      const reason = `${path} imports ${imported}, which is not a repository file`;
      raise({ reason, file: path });
    }
  }
  return {
    path,
    dir,
    references: namedPaths(elements, "projectreference", "include", dir),
    imports,
    ...classifyByOwnFile(path, elements),
  };
}

async function readCommitted(input: AffectedProviderInput, path: string): Promise<string> {
  const text = await input.repo.readBlob(input.head, path);
  if (text === undefined) {
    raise({ reason: `cannot read ${path} from the commit under test`, file: path });
  }
  return text;
}

async function loadGraph(input: AffectedProviderInput, solution: string): Promise<Project[]> {
  const { repo } = input;
  const read = (path: string) => readCommitted(input, path);
  const paths = await listProjects(solution, repo);
  const projects: Project[] = [];
  for (const path of paths) {
    const project = parseProject(path, await read(path), repo.candidateFiles);
    const unlisted = project.references.find((reference) => !paths.includes(reference));
    if (unlisted) {
      const reason = `${path} references ${unlisted}, which ${solution} does not list`;
      raise({ reason, file: path });
    }
    projects.push(project);
  }
  const stray = repo.candidateFiles.find((file) => isAnyMsbuildProject(file) && !paths.includes(file));
  if (stray) {
    const reason = `the repository holds ${stray}, which ${solution} does not list`;
    raise({ reason, file: stray });
  }
  const responses = repo.candidateFiles.find(isAutoResponseFile);
  if (responses) {
    const reason = `${responses} passes switches to MSBuild runs, which the C# provider does not read`;
    raise({ reason, file: responses });
  }
  for (const project of projects) raise(workingTreeTrigger(project.path, solution, repo));
  const imported = repo.candidateFiles.filter((file) => projects.some((project) => imports(project, file)));
  raise(symlinkTrigger([...projects.map((project) => project.dir), ...imported], repo));
  for (const file of repo.candidateFiles) {
    const importers = projects.filter((project) => imports(project, file));
    const added = importers.length > 0 ? importedPackages(file, await read(file)) : [];
    for (const project of importers) project.undecidedPackages.push(...added);
  }
  return projects;
}

async function testRunner(input: AffectedProviderInput): Promise<Runner> {
  const nonExactGlobal = input.repo.candidateFiles.find(
    (file) => isRootPath(file) && file.toLowerCase() === "global.json" && file !== "global.json",
  );
  if (nonExactGlobal !== undefined) {
    raise({
      reason: `${nonExactGlobal} differs in case from global.json, so case-sensitive and case-insensitive filesystems disagree on the dotnet test runner`,
      file: nonExactGlobal,
    });
  }
  const text = await input.repo.readBlob(input.head, "global.json");
  const name = text === undefined ? "VSTest" : ((JSON.parse(text) as GlobalJson).test?.runner ?? "VSTest");
  const runner = RUNNERS.get(name);
  if (!runner) {
    const reason = `global.json names test runner ${JSON.stringify(name)}, which the C# provider has no dotnet test argv for`;
    raise({ reason, file: "global.json" });
  }
  return runner;
}

function targetId(path: string): string {
  return `csharp:${path}`;
}

function reach(start: string, edges: ProjectEdges): Map<string, string> {
  return walkDependents(start, edges, targetId);
}

function runsTestsOrForcesFull(
  project: Project,
  projects: readonly Project[],
  closure: ReadonlyMap<string, string>,
  runner: Runner,
): boolean {
  const brought = projects
    .filter((other) => other !== project && closure.has(other.path))
    .flatMap((other) =>
      [...other.ownTestPackages, ...other.undecidedPackages].map((added) => ({
        ...added,
        via: `, reached by ${closure.get(other.path)}`,
      })),
    );
  const [undecided] = [...project.undecidedPackages.map((added) => ({ ...added, via: "" })), ...brought];
  if (project.testByOwnFile || undecided === undefined) return project.testByOwnFile;
  if (runner.passesNonTestProject) return true;
  const { id, file, via } = undecided;
  const reason = `${project.path} may be a test project through package ${id} from ${file}${via}; Microsoft.Testing.Platform fails on a project that is not one`;
  raise({ reason, file });
}

function analyzerConfigTrigger(touches: readonly { path: string }[]): ProviderForceFullTrigger | undefined {
  const config = touches.find(({ path }) => ANALYZER_CONFIG_NAMES.includes(lowercaseName(path)));
  if (config === undefined) return undefined;
  const reason = `${config.path} sets compiler options for every source at or below its directory, whichever project compiles it, so the C# provider cannot bound the change to its owners`;
  return { reason, file: config.path };
}

function collectOwnedFiles(allFiles: readonly string[], projects: readonly Project[]): Map<string, string[]> {
  return new Map(
    projects.map((project) => [project.path, allFiles.filter((file) => ownership(project, file) !== undefined)]),
  );
}

function closureFiles(closure: ReadonlyMap<string, string>, owned: ReadonlyMap<string, string[]>): string[] {
  const files: string[] = [];
  for (const [path, projectFiles] of owned) {
    if (closure.has(path)) files.push(...projectFiles);
  }
  return files;
}

function collectImpact(
  touches: ReturnType<typeof expandChangedPaths>,
  projects: readonly Project[],
  dependentsOf: ProjectEdges,
): { claimed: Set<string>; reasons: Map<string, Set<string>> } {
  const claimed = new Set<string>();
  const reasons = new Map<string, Set<string>>();
  for (const { path: touch, tag } of touches) {
    for (const owner of projects) {
      const ownKind = ownership(owner, touch);
      if (!ownKind) continue;
      claimed.add(touch);
      for (const [selected, chain] of reach(owner.path, dependentsOf)) {
        const kind = selected === owner.path ? ownKind : "project-reference";
        const bucket = reasons.get(selected) ?? new Set<string>();
        bucket.add(`${touch} → ${chain} (${kind}${tagSuffix(tag)})`);
        reasons.set(selected, bucket);
      }
    }
  }
  return { claimed, reasons };
}

function select(
  input: AffectedProviderInput,
  projects: readonly Project[],
  solution: string,
  runner: Runner,
): ProviderOutput {
  const referencesOf: ProjectEdges = new Map(projects.map((project) => [project.path, project.references]));
  const dependentsOf = new Map(
    projects.map((project) => [
      project.path,
      projects.filter((other) => other.references.includes(project.path)).map((other) => other.path),
    ]),
  );
  const touches = expandChangedPaths(input.changed);
  raise(analyzerConfigTrigger(touches));
  const owned = collectOwnedFiles(repositoryFiles(input.repo, touches), projects);
  const { claimed, reasons } = collectImpact(touches, projects, dependentsOf);
  raise(testGateTrigger(claimed, input.repo.config.gates.test, solution, runner));
  const targets = projects.flatMap((project): ProviderTarget[] => {
    const selected = reasons.get(project.path);
    if (selected === undefined) return [];
    const closure = reach(project.path, referencesOf);
    const tests = runsTestsOrForcesFull(project, projects, closure, runner);
    return [
      {
        id: targetId(project.path),
        files: closureFiles(closure, owned),
        commands: {
          ...(tests ? { test: ["dotnet", "test", ...runner.flagsBeforeProject, project.path] } : {}),
          typecheck: ["dotnet", "build", project.path],
        },
        reasons: [...selected],
      },
    ];
  });
  const typecheck = JSON.stringify(typecheckArgvs(input.repo.config.gates.typecheck));
  const verified = claimed.size === 0 || typecheck === JSON.stringify([["dotnet", "build", solution]]);
  return {
    targets: verified ? targets : targets.filter((target) => target.commands.test !== undefined),
    claimed: [...claimed],
    precision: "project",
    confidence: "exact",
    typecheckGraph: verified
      ? { status: "verified", reason: `MSBuild project graph of ${solution} with dotnet build argv` }
      : {
          status: "unavailable",
          reason: `the configured full typecheck is not plain dotnet build ${solution}, so a per-project dotnet build cannot stand in for it`,
        },
  };
}

async function narrow(input: AffectedProviderInput): Promise<ProviderOutput> {
  const solutions = rootSolutions(input.repo.candidateFiles);
  if (solutions.length > 1) {
    const reason = `several root solutions (${solutions.join(", ")}); the C# provider cannot pick one`;
    raise({ reason });
  }
  const [solution] = solutions;
  const solutionText = await readCommitted(input, solution);
  raise(solutionBuildTrigger(solution, solutionText, input.repo.candidateFiles));
  const referenced = referencedSolutionPath(solution, solutionText);
  if (!referenced.ok) raise({ reason: referenced.reason, file: solution });
  if (referenced.path !== undefined) {
    const targetText = await readCommitted(input, referenced.path);
    raise(solutionBuildTrigger(referenced.path, targetText, input.repo.candidateFiles));
  }
  const runner = await testRunner(input);
  return select(input, await loadGraph(input, solution), solution, runner);
}

function forceFullOutput(trigger: ProviderForceFullTrigger): ProviderOutput {
  return {
    targets: [],
    claimed: [],
    precision: "project",
    confidence: "exact",
    typecheckGraph: { status: "unavailable", reason: trigger.reason },
    forceFullTriggers: [trigger],
  };
}

export function createCsharpProvider(): AffectedProvider {
  return {
    id: "csharp",
    async detect(repo) {
      return rootSolutions(repo.candidateFiles).length > 0;
    },
    async affected(input) {
      const toolVersion = `dotnet ${(await runDotnet(["--version"], input.repo)).trim()}`;
      try {
        return { ...(await narrow(input)), toolVersion };
      } catch (error) {
        if (!(error instanceof ForceFullTriggerError)) throw error;
        return { ...forceFullOutput(error.trigger), toolVersion };
      }
    },
  };
}
