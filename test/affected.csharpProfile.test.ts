import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join, posix } from "node:path";
import { afterAll, describe, expect, test } from "vitest";
import { profileTrigger, scan } from "../src/affected/csharpMsbuild.ts";
import { globalSection } from "../src/affected/csharpSolution.ts";
import { importsImplicitly } from "../src/affected/csharpWorkingTree.ts";
import type { AffectedReceiptBlock } from "../src/affected/types.ts";
import * as recorded from "./fixtures/dotnet-11.0.101.ts";
import {
  API_CHANGE,
  API_TESTS,
  memoryAffectedAfter as affectedAfter,
  argvs,
  BOTH_TEST_PROJECTS,
  BOTH_TEST_PROJECTS_MTP,
  CONFIG,
  CORE_CHANGE,
  CSHARP_RAN,
  coreTestsWith,
  disposeCsharpFixtures,
  expectNarrowedTo,
  expectProviderForceFull,
  type MemoryFixture as Fixture,
  memoryFixture as fixture,
  RECORDED_PROJECTS,
  RECORDED_SOLUTION,
  memoryWithCoreTests as withCoreTests,
  withLineBeforeReferences,
  memoryWithSolution as withSolution,
  memoryWithSymlink as withSymlink,
  withTestGate,
  withTypecheck,
  writeDiskFiles,
} from "./support/csharpFixture.ts";

afterAll(disposeCsharpFixtures);

function msbuildEvaluatesAsTestProject(row: { isTestProject: string; isTestingPlatformApplication: string }): boolean {
  return row.isTestProject === "true" || row.isTestingPlatformApplication === "true";
}

describe("C# provider: a literal IsTestProject decides, then the MSTest metapackage or the test SDK (AC1)", () => {
  test.each([
    {
      project: "the SDK 11 MSTest template, which references only the MSTest metapackage",
      csproj: recorded.MSTEST_CSPROJ,
    },
    {
      project: "a project that sets IsTestProject and references nothing else",
      csproj:
        '<Project Sdk="Microsoft.NET.Sdk">\n  <PropertyGroup>\n    <IsTestProject>true</IsTestProject>\n  </PropertyGroup>\n  <ItemGroup>\n    <ProjectReference Include="..\\..\\src\\Core\\Core.csproj" />\n  </ItemGroup>\n</Project>\n',
    },
  ])("$project is a test project", async ({ csproj }) => {
    const model = await affectedAfter(withCoreTests(csproj), CORE_CHANGE);

    expectNarrowedTo(model, BOTH_TEST_PROJECTS);
  });

  test("a helper that references the test SDK but sets IsTestProject false only typechecks", async () => {
    const helper = recorded.CORE_TESTS_CSPROJ.replace(
      "<IsPackable>false</IsPackable>",
      "<IsPackable>false</IsPackable>\n    <IsTestProject>false</IsTestProject>",
    );
    const model = await affectedAfter(withCoreTests(helper), CORE_CHANGE);

    expect(argvs(model, "test")).toEqual(API_TESTS);
    expect(argvs(model, "typecheck")).toContainEqual(["dotnet", "build", "tests/Core.Tests/Core.Tests.csproj"]);
  });
});

describe("C# provider: test projects are the ones MSBuild evaluates as test projects (AC1)", () => {
  const RUNNERS: { runner: string; files: Record<string, string>; flags: string[] }[] = [
    { runner: "VSTest", files: {}, flags: [] },
    { runner: "Microsoft.Testing.Platform", files: { "global.json": recorded.GLOBAL_JSON_MTP }, flags: ["--project"] },
  ];
  const models = new Map<string, Promise<AffectedReceiptBlock>>();

  function evaluated(runner: string, files: Record<string, string>): Promise<AffectedReceiptBlock> {
    const projects = recorded.MSBUILD_EVALUATION.map(({ project, csproj }) => [`${project}/${project}.csproj`, csproj]);
    const changes = recorded.MSBUILD_EVALUATION.map(({ project }) => [`${project}/Changed.cs`, "namespace Changed;\n"]);
    const model =
      models.get(runner) ??
      affectedAfter(
        fixture(
          {
            "Eval.slnx": recorded.EVAL_SLNX,
            ...Object.fromEntries(projects),
            ...withTypecheck(["dotnet", "build", "Eval.slnx"]),
            ...files,
          },
          { "sln Eval.slnx list": { stdout: recorded.EVAL_SLN_LIST } },
        ),
        Object.fromEntries(changes),
      );
    models.set(runner, model);
    return model;
  }

  test.each(RUNNERS.flatMap((runner) => recorded.MSBUILD_EVALUATION.map((row) => ({ ...runner, ...row }))))(
    "under $runner, $project runs dotnet test only if MSBuild evaluates it as a test project",
    async (row) => {
      const path = `${row.project}/${row.project}.csproj`;
      const target = (await evaluated(row.runner, row.files)).targets.find(({ id }) => id === `csharp:${path}`);
      expect(target?.commands).toEqual({
        ...(msbuildEvaluatesAsTestProject(row) ? { test: ["dotnet", "test", ...row.flags, path] } : {}),
        typecheck: ["dotnet", "build", path],
      });
    },
  );
});

describe("C# provider: EnableMSTestRunner with the MSTest package makes a test project, IsTestProject false or not (AC1)", () => {
  function changedAlone(project: string): Promise<AffectedReceiptBlock> {
    const projects = recorded.MSBUILD_EVALUATION.map((row) => [`${row.project}/${row.project}.csproj`, row.csproj]);
    const fx = fixture(
      {
        "Eval.slnx": recorded.EVAL_SLNX,
        ...Object.fromEntries(projects),
        ...withTypecheck(["dotnet", "build", "Eval.slnx"]),
      },
      { "sln Eval.slnx list": { stdout: recorded.EVAL_SLN_LIST } },
    );
    return affectedAfter(fx, { [`${project}/Changed.cs`]: "namespace Changed;\n" });
  }

  test.each([
    {
      project: "OptedOutMtp",
      input: "EnableMSTestRunner true beside the MSTest package",
      tests: [["dotnet", "test", "OptedOutMtp/OptedOutMtp.csproj"]],
    },
    { project: "OptedOutMSTest", input: "the MSTest package without EnableMSTestRunner", tests: [] },
  ])(
    "under VSTest, $project, with IsTestProject false and $input, runs the dotnet test MSBuild's evaluation calls for",
    async ({ project, tests }) => {
      const model = await changedAlone(project);

      expect(model.providers).toEqual(CSHARP_RAN);
      expect(argvs(model, "test")).toEqual(tests);
    },
  );
});

describe("C# provider: a project its recorded test profile cannot classify forces full (AC6)", () => {
  test.each([
    { input: "an SDK other than Microsoft.NET.Sdk", to: '<Project Sdk="MSTest.Sdk/4.0.2">' },
    { input: "a project file without an Sdk attribute", to: '<Project ToolsVersion="15.0">' },
    {
      input: "an Sdk element beside the Sdk attribute",
      to: '<Project Sdk="Microsoft.NET.Sdk">\n  <Sdk Name="Microsoft.Build.CentralPackageVersions" Version="2.1.3" />',
    },
  ])("$input forces full", async ({ to }) => {
    expectProviderForceFull(
      await affectedAfter(
        withCoreTests(recorded.CORE_TESTS_CSPROJ.replace('<Project Sdk="Microsoft.NET.Sdk">', to)),
        CORE_CHANGE,
      ),
      'tests/Core.Tests/Core.Tests.csproj does not use Sdk="Microsoft.NET.Sdk" alone, the one SDK the C# provider\'s test classification is recorded for',
      "tests/Core.Tests/Core.Tests.csproj",
    );
  });

  test("a test property without a recorded evaluation forces full", async () => {
    const fx = withCoreTests(coreTestsWith("<IsTestingPlatformApplication>true</IsTestingPlatformApplication>"));

    expectProviderForceFull(
      await affectedAfter(fx, CORE_CHANGE),
      "tests/Core.Tests/Core.Tests.csproj: istestingplatformapplication has no recorded effect on test classification",
      "tests/Core.Tests/Core.Tests.csproj",
    );
  });

  test("an IsTestProject under a Condition forces full", async () => {
    const api = recorded.API_CSPROJ.replace(
      "</PropertyGroup>",
      "</PropertyGroup>\n\n  <PropertyGroup Condition=\"'$(Configuration)' == 'Debug'\">\n    <IsTestProject>true</IsTestProject>\n  </PropertyGroup>",
    );
    const fx = fixture({ ...RECORDED_SOLUTION, "src/Api/Api.csproj": api });

    expectProviderForceFull(
      await affectedAfter(fx, CORE_CHANGE),
      "src/Api/Api.csproj: a Condition beside a test package or property is outside the supported MSBuild profile",
      "src/Api/Api.csproj",
    );
  });
});

describe("C# provider: a package outside the recorded test profile may make a test project (AC6)", () => {
  function changedIn(project: string, files: Record<string, string>): Promise<AffectedReceiptBlock> {
    const rows = recorded.PACKAGE_EVALUATION.flatMap((row) => Object.entries(row.files));
    const fx = fixture(
      { "Pkg.slnx": recorded.PKG_SLNX, ...Object.fromEntries(rows), ...files },
      { "sln Pkg.slnx list": { stdout: recorded.PKG_SLN_LIST } },
    );
    return affectedAfter(fx, { [`${posix.dirname(project)}/Changed.cs`]: "namespace Changed;\n" });
  }

  test.each(recorded.PACKAGE_EVALUATION)(
    "under VSTest, $project runs dotnet test, which passes it if it is not a test project ($addedBy adds $package)",
    async ({ project }) => {
      expectNarrowedTo(await changedIn(project, {}), [["dotnet", "test", project]]);
    },
  );

  test.each(recorded.PACKAGE_EVALUATION)(
    "under Microsoft.Testing.Platform, a change to $project forces full: $addedBy adds $package, and the runner fails on a project that is not a test project",
    async ({ project, package: id, addedBy }) => {
      expectProviderForceFull(
        await changedIn(project, { "global.json": recorded.GLOBAL_JSON_MTP }),
        `${project} may be a test project through package ${id} from ${addedBy}; Microsoft.Testing.Platform fails on a project that is not one`,
        addedBy,
      );
    },
  );
});

describe("C# provider: recorded neutral packages leave a project as its own file classifies it (AC1)", () => {
  test("under Microsoft.Testing.Platform, coverlet.collector from a Directory.Build.props keeps the narrowed selection", async () => {
    const fx = fixture({
      ...RECORDED_SOLUTION,
      "src/Api/Directory.Build.props":
        '<Project>\n  <ItemGroup>\n    <PackageReference Include="coverlet.collector" Version="6.0.4" />\n  </ItemGroup>\n</Project>\n',
      "global.json": recorded.GLOBAL_JSON_MTP,
    });

    expectNarrowedTo(await affectedAfter(fx, CORE_CHANGE), BOTH_TEST_PROJECTS_MTP);
  });
});

describe("C# provider: test projects covering the change do not hide one that may be a test project (AC6)", () => {
  const API_WITH_PACKAGE = withLineBeforeReferences(
    recorded.API_CSPROJ,
    '<ItemGroup>\n    <PackageReference Include="Newtonsoft.Json" Version="13.0.3" />\n  </ItemGroup>',
  );

  test("under VSTest, an Api that may be a test project runs dotnet test beside the test projects that cover a Core change", async () => {
    const model = await affectedAfter(
      fixture({ ...RECORDED_SOLUTION, "src/Api/Api.csproj": API_WITH_PACKAGE }),
      CORE_CHANGE,
    );

    expectNarrowedTo(model, [["dotnet", "test", "src/Api/Api.csproj"], ...BOTH_TEST_PROJECTS]);
  });

  test("under Microsoft.Testing.Platform, an Api that may be a test project forces full though test projects cover the change", async () => {
    const fx = fixture({
      ...RECORDED_SOLUTION,
      "src/Api/Api.csproj": API_WITH_PACKAGE,
      "global.json": recorded.GLOBAL_JSON_MTP,
    });

    expectProviderForceFull(
      await affectedAfter(fx, CORE_CHANGE),
      "src/Api/Api.csproj may be a test project through package newtonsoft.json from src/Api/Api.csproj; Microsoft.Testing.Platform fails on a project that is not one",
      "src/Api/Api.csproj",
    );
  });

  test("under Microsoft.Testing.Platform, a test project keeps the narrowed selection whatever package outside the recorded profile it adds", async () => {
    const fx = withCoreTests(coreTestsWith("<PackageReference Include='xunit.v3' Version='3.2.1' />"), {
      "global.json": recorded.GLOBAL_JSON_MTP,
    });

    expectNarrowedTo(await affectedAfter(fx, CORE_CHANGE), BOTH_TEST_PROJECTS_MTP);
  });
});

describe("C# provider: packages a referenced project brings in may make a test project (AC6)", () => {
  const CHANGE = { "Core/C.cs": "namespace Core; public static class C { public static int One => 2; }\n" };

  function transitive(files: Record<string, string>): Fixture {
    return fixture(
      { "App.slnx": recorded.TRANSITIVE_SLNX, ...recorded.TRANSITIVE_PROJECTS, ...files },
      { "sln App.slnx list": { stdout: recorded.TRANSITIVE_SLN_LIST } },
    );
  }

  test("under VSTest, a Core change runs dotnet test for every project MSBuild evaluates as a test project, A.Tests through Helper's package", async () => {
    const tests = recorded.TRANSITIVE_EVALUATION.filter(msbuildEvaluatesAsTestProject).map(({ project }) => [
      "dotnet",
      "test",
      project,
    ]);

    expectNarrowedTo(await affectedAfter(transitive({}), CHANGE), tests);
  });

  test("under Microsoft.Testing.Platform, a Core change forces full: Helper's package may make A.Tests a test project", async () => {
    const fx = transitive({
      "Core.Tests/Core.Tests.csproj": recorded.TRANSITIVE_MTP_CORE_TESTS,
      "global.json": recorded.GLOBAL_JSON_MTP,
    });

    expectProviderForceFull(
      await affectedAfter(fx, CHANGE),
      "A.Tests/A.Tests.csproj may be a test project through package mstest.testadapter from Helper/Helper.csproj, reached by csharp:A.Tests/A.Tests.csproj → csharp:Helper/Helper.csproj; Microsoft.Testing.Platform fails on a project that is not one",
      "Helper/Helper.csproj",
    );
  });

  test("under Microsoft.Testing.Platform, the recorded test packages of a referenced test project reach the project too", async () => {
    const api = withLineBeforeReferences(
      recorded.API_CSPROJ,
      '<ItemGroup>\n    <ProjectReference Include="..\\..\\tests\\Core.Tests\\Core.Tests.csproj" />\n  </ItemGroup>',
    );
    const fx = fixture({ ...RECORDED_SOLUTION, "src/Api/Api.csproj": api, "global.json": recorded.GLOBAL_JSON_MTP });

    expectProviderForceFull(
      await affectedAfter(fx, CORE_CHANGE),
      "src/Api/Api.csproj may be a test project through package microsoft.net.test.sdk from tests/Core.Tests/Core.Tests.csproj, reached by csharp:src/Api/Api.csproj → csharp:tests/Core.Tests/Core.Tests.csproj; Microsoft.Testing.Platform fails on a project that is not one",
      "tests/Core.Tests/Core.Tests.csproj",
    );
  });

  test("under Microsoft.Testing.Platform, a test project its own file makes one keeps the narrowed selection whatever its references bring in", async () => {
    const api = withLineBeforeReferences(
      recorded.API_CSPROJ,
      '<ItemGroup>\n    <PackageReference Include="Newtonsoft.Json" Version="13.0.3" />\n  </ItemGroup>',
    );
    const fx = fixture({ ...RECORDED_SOLUTION, "src/Api/Api.csproj": api, "global.json": recorded.GLOBAL_JSON_MTP });
    const model = await affectedAfter(fx, { "tests/Api.Tests/UnitTest1.cs": "namespace Api.Tests;\n" });

    expectNarrowedTo(model, [["dotnet", "test", "--project", "tests/Api.Tests/Api.Tests.csproj"]]);
  });
});

describe("C# provider: a per-project dotnet build stands in only for a plain dotnet build of the solution (AC6)", () => {
  test.each([
    {
      input: "a list of commands",
      typecheck: [
        ["dotnet", "build", "App.slnx"],
        ["pnpm", "exec", "tsrs", "--noEmit"],
      ],
    },
    {
      input: "-warnaserror, which fails on a warning (q-flags)",
      typecheck: ["dotnet", "build", "App.slnx", "-warnaserror"],
    },
    {
      input: "-c Release, which builds another configuration (q-flags)",
      typecheck: ["dotnet", "build", "App.slnx", "-c", "Release"],
    },
    { input: "a command other than dotnet build", typecheck: ["pnpm", "exec", "tsrs", "--noEmit"] },
    { input: "a dotnet build of one project", typecheck: ["dotnet", "build", "src/Core/Core.csproj"] },
  ])("a full typecheck with $input keeps the tests narrowed and runs the full typecheck", async ({ typecheck }) => {
    const model = await affectedAfter(fixture({ ...RECORDED_SOLUTION, ...withTypecheck(typecheck) }), CORE_CHANGE);

    expectNarrowedTo(model, BOTH_TEST_PROJECTS);
    expect(model.forceFull).toBeNull();
    expect(model.typecheckFallback).toEqual({
      reason:
        "the configured full typecheck is not plain dotnet build App.slnx, so a per-project dotnet build cannot stand in for it",
      command: typecheck,
    });
  });

  test("a list of typecheck commands beside a change no C# project claims runs no typecheck", async () => {
    const list = [
      ["dotnet", "build", "App.slnx"],
      ["pnpm", "exec", "tsrs", "--noEmit"],
    ];
    const model = await affectedAfter(fixture({ ...RECORDED_SOLUTION, ...withTypecheck(list) }), {
      "docs/notes.md": "notes\n",
    });

    expect(model.mode).toBe("affected");
    expect(model.providers).toEqual(CSHARP_RAN);
    expect(model.typecheckFallback).toBeNull();
  });

  test("beside a change only another provider claims, the C# provider adds no reason to the full typecheck's", async () => {
    const typecheck = ["pnpm", "exec", "tsrs", "--noEmit"];
    const affected = {
      ...CONFIG.affected,
      globs: [{ match: "web/**", target: "web", test: ["pnpm", "exec", "vitest"] }],
    };
    const config = { ...CONFIG, gates: { ...CONFIG.gates, typecheck }, affected };
    const fx = fixture({ ...RECORDED_SOLUTION, "superman.config.json": `${JSON.stringify(config, null, 2)}\n` });
    const model = await affectedAfter(fx, { "web/app.ts": "export const app = 1;\n" });

    expect(model.providers.map(({ id }) => id)).toEqual(["csharp", "glob"]);
    expect(model.typecheckFallback).toEqual({
      reason: "glob provider does not supply a verified compiler project graph",
      command: typecheck,
    });
  });
});

describe("C# provider: the test argv follows the runner global.json opts into (AC5)", () => {
  test("under Microsoft.Testing.Platform the project goes after --project", async () => {
    const model = await affectedAfter(
      fixture({ ...RECORDED_SOLUTION, "global.json": recorded.GLOBAL_JSON_MTP }),
      CORE_CHANGE,
    );

    expect(model.mode).toBe("affected");
    expect(argvs(model, "test")).toEqual(BOTH_TEST_PROJECTS_MTP);
    expect(argvs(model, "typecheck")).toContainEqual(["dotnet", "build", "src/Core/Core.csproj"]);
  });

  test("a global.json that pins only the SDK keeps VSTest and its positional project", async () => {
    const pin = '{\n  "sdk": {\n    "version": "11.0.101"\n  }\n}\n';
    const model = await affectedAfter(fixture({ ...RECORDED_SOLUTION, "global.json": pin }), CORE_CHANGE);

    expect(argvs(model, "test")).toEqual(BOTH_TEST_PROJECTS);
  });

  test("a runner the provider does not know has no argv, so it forces full", async () => {
    const fx = fixture({
      ...RECORDED_SOLUTION,
      "global.json": '{ "test": { "runner": "Microsoft.Testing.Platform.Next" } }\n',
    });

    expectProviderForceFull(
      await affectedAfter(fx, CORE_CHANGE),
      'global.json names test runner "Microsoft.Testing.Platform.Next", which the C# provider has no dotnet test argv for',
      "global.json",
    );
  });

  test("a global.json that is not JSON forces full", async () => {
    const model = await affectedAfter(
      fixture({ ...RECORDED_SOLUTION, "global.json": "{ test: runner }\n" }),
      CORE_CHANGE,
    );

    expect(model.mode).toBe("full");
    expect(model.forceFull).toMatchObject({ group: "provider-error", provider: "csharp" });
  });
});

describe("C# provider: NuGet and solution inputs force full wherever they sit", () => {
  test.each(["src/Api/nuget.config", "src/Api/Api.slnf"])(
    "a change to %s forces full in the root-build group, the spec's Root build row, which covers these inputs at any depth",
    async (file) => {
      const fx = fixture({ ...RECORDED_SOLUTION, [file]: "<configuration />\n" });
      const model = await affectedAfter(fx, { [file]: "<configuration>\n  <packageSources />\n</configuration>\n" });

      expect(model.mode).toBe("full");
      expect(model.forceFull?.triggers).toEqual([
        { group: "root-build", file, reason: `build or compiler config changed: ${file}` },
      ]);
    },
  );
});

describe("C# provider: conditions are ignored, so edges are a superset (AC2)", () => {
  test("a ProjectReference under a conditional ItemGroup, as `dotnet reference add --framework` writes it, is still an edge", async () => {
    const fx = fixture({ ...RECORDED_SOLUTION, "src/Api/Api.csproj": recorded.API_CSPROJ_FRAMEWORK_CONDITION });
    const model = await affectedAfter(fx, CORE_CHANGE);

    expectNarrowedTo(model, BOTH_TEST_PROJECTS);
  });

  test("a Condition on the ProjectReference itself, written with spaces around '=', is still an edge", async () => {
    const conditional = recorded.API_CSPROJ.replace(
      '<ProjectReference Include="..\\Core\\Core.csproj" />',
      "<ProjectReference Condition = \"'$(Configuration)' == 'Debug'\" Include = '..\\Core\\Core.csproj' />",
    );
    const fx = fixture({ ...RECORDED_SOLUTION, "src/Api/Api.csproj": conditional });
    const model = await affectedAfter(fx, CORE_CHANGE);

    expectNarrowedTo(model, BOTH_TEST_PROJECTS);
  });
});

describe("C# provider: XML comments and whitespace in MSBuild properties (AC1, AC6)", () => {
  test("commented-out IsTestProject false does not hide a real test project, and comments flanking a real tag leave it intact", async () => {
    const csproj =
      '<Project Sdk="Microsoft.NET.Sdk">\n  <PropertyGroup>\n    <TargetFramework>net11.0</TargetFramework>\n    <!-- lead --><IsTestProject>true</IsTestProject><!--\n      <IsTestProject>false</IsTestProject>\n    -->\n  </PropertyGroup>\n  <ItemGroup>\n    <ProjectReference Include="..\\..\\src\\Core\\Core.csproj" />\n  </ItemGroup>\n</Project>\n';
    const model = await affectedAfter(withCoreTests(csproj), CORE_CHANGE);

    expectNarrowedTo(model, BOTH_TEST_PROJECTS);
  });

  test("whitespace-padded IsTestProject and EnableMSTestRunner classify as MSBuild does", async () => {
    const padded =
      '<Project Sdk="Microsoft.NET.Sdk">\n  <PropertyGroup>\n    <TargetFramework>net11.0</TargetFramework>\n    <IsTestProject>\n      true\n    </IsTestProject>\n  </PropertyGroup>\n  <ItemGroup>\n    <ProjectReference Include="..\\..\\src\\Core\\Core.csproj" />\n  </ItemGroup>\n</Project>\n';
    expectNarrowedTo(await affectedAfter(withCoreTests(padded), CORE_CHANGE), BOTH_TEST_PROJECTS);

    const paddedMstest =
      '<Project Sdk="Microsoft.NET.Sdk">\n  <PropertyGroup>\n    <TargetFramework>net11.0</TargetFramework>\n    <IsTestProject> false </IsTestProject>\n    <EnableMSTestRunner> true </EnableMSTestRunner>\n  </PropertyGroup>\n  <ItemGroup>\n    <PackageReference Include="MSTest" Version="4.5.2" />\n    <ProjectReference Include="..\\..\\src\\Core\\Core.csproj" />\n  </ItemGroup>\n</Project>\n';
    expectNarrowedTo(await affectedAfter(withCoreTests(paddedMstest), CORE_CHANGE), BOTH_TEST_PROJECTS);
  });

  test.each([
    { input: "an unclosed XML comment", markup: "<!--unclosed", detail: "unclosed <!-- comment" },
    { input: "a CDATA section", markup: "<![CDATA[literal]]>", detail: "unsupported <![cdata[ section" },
  ])("$input in a project file forces full", async ({ markup, detail }) => {
    const csproj = `${recorded.CORE_TESTS_CSPROJ}\n${markup}\n`;
    expectProviderForceFull(
      await affectedAfter(withCoreTests(csproj), CORE_CHANGE),
      `tests/Core.Tests/Core.Tests.csproj: ${detail} is outside the supported MSBuild profile`,
      "tests/Core.Tests/Core.Tests.csproj",
    );
  });
});

describe("C# provider: a per-project dotnet test stands in only for a plain dotnet test of the solution (AC5, AC6)", () => {
  test.each<{ label: string; files: Record<string, string>; testCmd: string[]; expected: string[][] }>([
    {
      label: "VSTest with explicit solution",
      files: {},
      testCmd: ["dotnet", "test", "App.slnx"],
      expected: BOTH_TEST_PROJECTS,
    },
    {
      label: "MTP with --solution",
      files: { "global.json": recorded.GLOBAL_JSON_MTP },
      testCmd: ["dotnet", "test", "--solution", "App.slnx"],
      expected: BOTH_TEST_PROJECTS_MTP,
    },
    {
      label: "MTP with --project",
      files: { "global.json": recorded.GLOBAL_JSON_MTP },
      testCmd: ["dotnet", "test", "--project", "App.slnx"],
      expected: BOTH_TEST_PROJECTS_MTP,
    },
  ])("$label keeps narrowing", async ({ files, testCmd, expected }) => {
    const fx = fixture({ ...RECORDED_SOLUTION, ...files, ...withTestGate(testCmd) });
    expectNarrowedTo(await affectedAfter(fx, CORE_CHANGE), expected);
  });

  test.each<{ label: string; files: Record<string, string>; testCmd: string[] }>([
    { label: "-c Release under VSTest", files: {}, testCmd: ["dotnet", "test", "-c", "Release"] },
    { label: "--filter under VSTest", files: {}, testCmd: ["dotnet", "test", "App.slnx", "--filter", "Category=Unit"] },
    { label: "a non-dotnet test command", files: {}, testCmd: ["pnpm", "exec", "vitest", "run"] },
    { label: "a single test project", files: {}, testCmd: ["dotnet", "test", "tests/Core.Tests/Core.Tests.csproj"] },
    {
      label: "positional solution under MTP",
      files: { "global.json": recorded.GLOBAL_JSON_MTP },
      testCmd: ["dotnet", "test", "App.slnx"],
    },
  ])("a full test gate with $label forces full on a C# change", async ({ files, testCmd }) => {
    const fx = fixture({ ...RECORDED_SOLUTION, ...files, ...withTestGate(testCmd) });
    expectProviderForceFull(
      await affectedAfter(fx, CORE_CHANGE),
      "the configured full test command is not plain dotnet test for App.slnx, so a per-project dotnet test cannot stand in for it",
    );
  });

  test("a non-dotnet test gate beside a change no C# project claims does not force full", async () => {
    const fx = fixture({ ...RECORDED_SOLUTION, ...withTestGate(["pnpm", "exec", "vitest", "run"]) });
    const model = await affectedAfter(fx, { "docs/notes.md": "notes\n" });

    expect(model.mode).toBe("affected");
    expect(model.providers).toEqual(CSHARP_RAN);
  });
});

describe("C# provider: case-mismatched global.json and truncated .sln sections (AC5, AC6)", () => {
  test("a root Global.json whose case differs from global.json forces full", async () => {
    const fx = fixture({ ...RECORDED_SOLUTION, "Global.json": recorded.GLOBAL_JSON_MTP });
    expectProviderForceFull(
      await affectedAfter(fx, CORE_CHANGE),
      "Global.json differs in case from global.json, so case-sensitive and case-insensitive filesystems disagree on the dotnet test runner",
      "Global.json",
    );
  });

  test("a Global.json below the root does not affect the root dotnet test runner", async () => {
    const fx = fixture({ ...RECORDED_SOLUTION, "src/Global.json": recorded.GLOBAL_JSON_MTP });
    expectNarrowedTo(await affectedAfter(fx, CORE_CHANGE), BOTH_TEST_PROJECTS);
  });

  test("a classic .sln whose ProjectConfigurationPlatforms lacks EndGlobalSection forces full", async () => {
    const endOfProjectConfigs = recorded.CLASSIC_SLN.indexOf("\tEndGlobalSection\n\tGlobalSection(SolutionProperties)");
    const truncated = `${recorded.CLASSIC_SLN.slice(0, endOfProjectConfigs)}EndGlobal`;
    expectProviderForceFull(
      await affectedAfter(withSolution("App.sln", truncated), CORE_CHANGE),
      "App.sln: its project configurations may skip a listed project or build it otherwise than dotnet build <project>",
      "App.sln",
    );
  });

  test("globalSection returns empty for missing or unclosed sections and reads sections at index 0 or after earlier EndGlobalSection", () => {
    expect(globalSection(["a", "EndGlobalSection"], "Missing")).toEqual([]);
    expect(globalSection(["GlobalSection(X)", "a", "EndGlobal"], "X")).toEqual([]);
    expect(globalSection(["GlobalSection(X)", "a", "EndGlobalSection"], "X")).toEqual(["a"]);
    expect(globalSection(["EndGlobalSection", "GlobalSection(X)", "a", "EndGlobalSection"], "X")).toEqual(["a"]);
  });

  test("a repository with no root solution does not activate the C# provider", async () => {
    const model = await affectedAfter(fixture({ "docs/guide.md": "v1\n" }), { "docs/guide.md": "v2\n" });

    expect(model.providers).toEqual([]);
  });
});

describe("C# provider: linear XML scanner closes text-truncation and attribute-overwrite gaps (S1, S10)", () => {
  test.each([
    {
      label: "element text containing > before ../",
      line: "<PropertyGroup><CustomProp>cp ../Api/Class1.cs Gen.cs > /dev/null</CustomProp></PropertyGroup>",
      reason: '../ in "cp ../Api/Class1.cs Gen.cs > /dev/null"',
    },
    {
      label: "element text containing Condition=",
      line: "<PropertyGroup><DefineConstants Condition=\"'$(BuildingSolutionFile)' != 'true'\">Condition=\"safe\"</DefineConstants></PropertyGroup>",
      reason: "$(buildingsolutionfile in \"'$(BuildingSolutionFile)' != 'true'\"",
    },
    {
      label: "hyphenated metadata Foo-Include after Compile Include",
      line: '<ItemGroup><Compile Include="..\\Api\\Class1.cs" Foo-Include="safe.cs" /></ItemGroup>',
      reason: '..\\ in "..\\Api\\Class1.cs"',
    },
  ])("$label forces full", async ({ line, reason }) => {
    const fx = fixture({
      ...RECORDED_SOLUTION,
      "src/Core/Core.csproj": recorded.CORE_CSPROJ.replace("</Project>", `  ${line}\n</Project>`),
    });
    expectProviderForceFull(
      await affectedAfter(fx, CORE_CHANGE),
      `src/Core/Core.csproj: ${reason} is outside the supported MSBuild profile`,
      "src/Core/Core.csproj",
    );
  });

  test("hyphenated Foo-Include does not hide ProjectReference or PackageReference Include", async () => {
    const apiWithMeta = recorded.API_CSPROJ.replace(
      '<ProjectReference Include="..\\Core\\Core.csproj" />',
      '<ProjectReference Include="..\\Core\\Core.csproj" Foo-Include="safe.csproj" />',
    );
    expectNarrowedTo(
      await affectedAfter(fixture({ ...RECORDED_SOLUTION, "src/Api/Api.csproj": apiWithMeta }), CORE_CHANGE),
      BOTH_TEST_PROJECTS,
    );

    const pkgWithMeta = recorded.CORE_CSPROJ.replace(
      "</Project>",
      '  <ItemGroup><PackageReference Include="Acme.Tests" Foo-Include="xunit.assert" Version="1.0.0" /></ItemGroup>\n</Project>',
    );
    const mtpFx = fixture({
      ...RECORDED_SOLUTION,
      "global.json": recorded.GLOBAL_JSON_MTP,
      "src/Core/Core.csproj": pkgWithMeta,
    });
    expectProviderForceFull(
      await affectedAfter(mtpFx, CORE_CHANGE),
      "src/Api/Api.csproj may be a test project through package acme.tests from src/Core/Core.csproj, reached by csharp:src/Api/Api.csproj → csharp:src/Core/Core.csproj; Microsoft.Testing.Platform fails on a project that is not one",
      "src/Core/Core.csproj",
    );
  });
});

describe("C# provider: XML scanner syntax, quotes, PIs, and linear behavior (S1, S10)", () => {
  test("xml declaration and > inside quoted Condition narrow cleanly", async () => {
    const api = `<?xml version="1.0" encoding="utf-8"?>\n${recorded.API_CSPROJ.replace("<ItemGroup>", "<ItemGroup Condition=\"'$(Configuration)' > 'A'\">")}`;
    expectNarrowedTo(
      await affectedAfter(fixture({ ...RECORDED_SOLUTION, "src/Api/Api.csproj": api }), CORE_CHANGE),
      BOTH_TEST_PROJECTS,
    );
  });

  test("scan rejects malformed XML, duplicate attributes, PIs, DTD, and handles adversarial inputs linearly", () => {
    expect(scan("<Project Sdk='a' sdk='b' />")).toEqual({ ok: false, reason: "duplicate attribute sdk" });
    expect(scan("<Project foo />")).toEqual({ ok: false, reason: "malformed tag attributes" });
    expect(scan("<Project")).toEqual({ ok: false, reason: "unclosed opening tag" });
    expect(scan('<Project Sdk="a>')).toEqual({ ok: false, reason: "unclosed opening tag" });
    expect(scan("<1a />")).toEqual({ ok: false, reason: "malformed tag name" });
    expect(scan("< Project />")).toEqual({ ok: false, reason: "malformed tag name" });
    expect(scan("<?xml version='1.0'")).toEqual({ ok: false, reason: "unclosed <? processing instruction" });
    expect(scan("<?xml version='1.0'?><?xml unclosed")).toEqual({
      ok: false,
      reason: "unclosed <? processing instruction",
    });
    expect(scan("<?notxml data ?><Project />")).toEqual({
      ok: false,
      reason: "unsupported <? processing instruction",
    });
    expect(scan("<!DOCTYPE project><Project />")).toEqual({ ok: false, reason: "unsupported <! markup declaration" });
    expect(scan("<Project></Project")).toEqual({ ok: false, reason: "unclosed closing tag" });
    expect(scan("<Project></Wrong>")).toEqual({ ok: false, reason: "mismatched closing tag </wrong>" });
    expect(scan("</Project>")).toEqual({ ok: false, reason: "mismatched closing tag </project>" });
    expect(scan("<Project><PropertyGroup></Project>")).toEqual({
      ok: false,
      reason: "mismatched closing tag </project>",
    });
    expect(scan("<Project>")).toEqual({ ok: false, reason: "unclosed <project> element" });
    expect(scan("stray<Project />")).toEqual({ ok: false, reason: "unexpected text outside root element" });
    expect(scan("<Project />x")).toEqual({ ok: false, reason: "unexpected text outside root element" });
    expect(scan("<!-- a --><!--unclosed")).toEqual({ ok: false, reason: "unclosed <!-- comment" });
    expect(scan("<!--".repeat(20000))).toEqual({ ok: false, reason: "unclosed <!-- comment" });
    expect(scan(`<Project ${"a".repeat(20000)}>`)).toEqual({ ok: false, reason: "malformed tag attributes" });
    expect(scan("<!-- ab --><Project  Sdk='a'></Project >").ok).toBe(true);
    const singleQuoted = scan('<Project><Item Condition=\'"a" > "b"\' /></Project>');
    expect(singleQuoted.ok && singleQuoted.elements[1]?.attributes.get("condition")).toBe('"a" > "b"');
  });
});

describe("C# provider: profileTrigger semicolon lists and trimmed segments (S6, S11)", () => {
  test("handles semicolon-separated paths and whitespace-trimmed segments", () => {
    const abs = scan('<Project><ItemGroup><Compile Include="Extra.cs; /abs/Other.cs" /></ItemGroup></Project>');
    expect(abs.ok && profileTrigger("a.csproj", abs.elements)?.reason).toContain(
      'absolute path "Extra.cs; /abs/Other.cs"',
    );
    const mixed = scan('<Project><ItemGroup><Compile Include="Extra.cs; appsettings.json" /></ItemGroup></Project>');
    expect(mixed.ok && profileTrigger("a.csproj", mixed.elements)?.reason).toContain("non-MSBuild or wildcard");
    const padded = scan('<Project><ItemGroup><Compile Include=" Extra.cs " /></ItemGroup></Project>');
    expect(padded.ok && profileTrigger("a.csproj", padded.elements)).toBeUndefined();
  });
});

describe("C# provider: symlinks inside project node_modules and SDKs in imports (S2, S4)", () => {
  const LINKED =
    "MSBuild reads what it links to as the project's own file, with no ProjectReference, so an undeclared project edge is not proven absent";

  test("a symlinked node_modules or symlink inside node_modules under a project directory forces full", async () => {
    const dirLink = withSymlink("src/Core/node_modules", "../Api");
    expectProviderForceFull(
      await affectedAfter(dirLink, API_CHANGE),
      `src/Core/node_modules is a symlink where a compiler project reads sources (its root, or a declared input outside it): ${LINKED}`,
    );

    const fx = fixture(RECORDED_SOLUTION);
    mkdirSync(join(fx.cwd, "src/Core/node_modules"), { recursive: true });
    symlinkSync("../../Api/Class1.cs", join(fx.cwd, "src/Core/node_modules/Linked.cs"));
    expectProviderForceFull(
      await affectedAfter(fx, API_CHANGE),
      `src/Core/node_modules/Linked.cs is a symlink where a compiler project reads sources (its root, or a declared input outside it): ${LINKED}`,
    );
  });

  test("a .git symlink inside a project directory stays unwalked", async () => {
    const fx = fixture(RECORDED_SOLUTION);
    symlinkSync("../../docs", join(fx.cwd, "src/Core/.git"));
    expectNarrowedTo(await affectedAfter(fx, API_CHANGE), API_TESTS);
  });

  test.each([
    {
      label: "Project Sdk attribute in Directory.Build.props",
      content: '<Project Sdk="MSTest.Sdk/4.0.2"><PropertyGroup /></Project>\n',
      reason: "Sdk attribute",
    },
    {
      label: "Sdk element in Directory.Build.props",
      content: '<Project><Sdk Name="Custom.Sdk" /></Project>\n',
      reason: "<sdk",
    },
  ])("$label forces full", async ({ content, reason }) => {
    const fx = fixture({ ...RECORDED_SOLUTION, "tests/Directory.Build.props": content });
    expectProviderForceFull(
      await affectedAfter(fx, CORE_CHANGE),
      `tests/Directory.Build.props: ${reason} in an imported file is outside the supported MSBuild profile`,
      "tests/Directory.Build.props",
    );
  });
});

describe("C# provider: Target/UsingTask/MSBuild and non-boolean test properties force full (S5)", () => {
  test.each([
    {
      label: "<Target> hiding IsTestProject",
      line: '<Target Name="NeverRuns"><PropertyGroup><IsTestProject>false</IsTestProject></PropertyGroup></Target>',
      tag: "target",
    },
    { label: "<UsingTask>", line: '<UsingTask TaskName="T" AssemblyFile="a.dll" />', tag: "usingtask" },
    { label: "<MSBuild>", line: '<MSBuild Projects="x.csproj" />', tag: "msbuild" },
  ])("$label forces full", async ({ line, tag }) => {
    const csproj = recorded.CORE_TESTS_CSPROJ.replace("</Project>", `  ${line}\n</Project>`);
    expectProviderForceFull(
      await affectedAfter(withCoreTests(csproj), CORE_CHANGE),
      `tests/Core.Tests/Core.Tests.csproj: <${tag}> runs MSBuild build logic outside static evaluation`,
      "tests/Core.Tests/Core.Tests.csproj",
    );
  });

  test.each([
    { label: "self-closing <IsTestProject />", prop: "<IsTestProject />", name: "istestproject", val: "" },
    {
      label: "empty <IsTestProject></IsTestProject>",
      prop: "<IsTestProject></IsTestProject>",
      name: "istestproject",
      val: "",
    },
    {
      label: "non-boolean <IsTestProject>maybe</IsTestProject>",
      prop: "<IsTestProject>maybe</IsTestProject>",
      name: "istestproject",
      val: "maybe",
    },
    { label: "empty <EnableMSTestRunner />", prop: "<EnableMSTestRunner />", name: "enablemstestrunner", val: "" },
  ])("$label forces full", async ({ prop, name, val }) => {
    const csproj = recorded.CORE_TESTS_CSPROJ.replace("<IsPackable>false</IsPackable>", prop);
    expectProviderForceFull(
      await affectedAfter(withCoreTests(csproj), CORE_CHANGE),
      `tests/Core.Tests/Core.Tests.csproj: <${name}> value "${val}" is not literal true or false`,
      "tests/Core.Tests/Core.Tests.csproj",
    );
  });
});

describe("C# provider: Condition entities/functions and absolute paths force full (S6)", () => {
  test.each([
    {
      label: "numeric entity in Condition",
      line: "<PropertyGroup Condition=\"'$(&#83;olutionName)' == ''\" />",
      expected: "&# in \"'$(&#83;olutionName)' == ''\" is outside the supported MSBuild profile",
    },
    {
      label: "property function in Condition",
      line: "<PropertyGroup Condition=\"'$([MSBuild]::GetPathOfFileAbove(Feature.flag))' != ''\" />",
      expected:
        "$([ in \"'$([MSBuild]::GetPathOfFileAbove(Feature.flag))' != ''\" is outside the supported MSBuild profile",
    },
    {
      label: "Exists() in Condition",
      line: "<PropertyGroup Condition=\"Exists('Feature.flag')\" />",
      expected: "exists( in \"Exists('Feature.flag')\" is outside the supported MSBuild profile",
    },
    {
      label: "POSIX absolute path attribute",
      line: '<ItemGroup><Compile Include="/abs/other/Extra.cs" /></ItemGroup>',
      expected: 'absolute path "/abs/other/Extra.cs" is outside the supported MSBuild profile',
    },
    {
      label: "Windows drive absolute path",
      line: '<ItemGroup><Compile Include="C:\\abs\\Extra.cs" /></ItemGroup>',
      expected: 'absolute path "C:\\abs\\Extra.cs" is outside the supported MSBuild profile',
    },
    {
      label: "UNC absolute path",
      line: '<ItemGroup><Compile Include="\\\\server\\share\\Extra.cs" /></ItemGroup>',
      expected: 'absolute path "\\\\server\\share\\Extra.cs" is outside the supported MSBuild profile',
    },
    {
      label: "absolute path in element text",
      line: "<PropertyGroup><OutDir>/abs/out</OutDir></PropertyGroup>",
      expected: 'absolute path "/abs/out" is outside the supported MSBuild profile',
    },
  ])("$label forces full", async ({ line, expected }) => {
    const fx = fixture({
      ...RECORDED_SOLUTION,
      "src/Core/Core.csproj": recorded.CORE_CSPROJ.replace("</Project>", `  ${line}\n</Project>`),
    });
    expectProviderForceFull(
      await affectedAfter(fx, CORE_CHANGE),
      `src/Core/Core.csproj: ${expected}`,
      "src/Core/Core.csproj",
    );
  });
});

describe("C# provider: single-backslash paths, build events, and spaced Exists() force full (R2-S1, R2-S2, R2-S3)", () => {
  test.each([
    {
      label: "single leading backslash path",
      line: '<ItemGroup><Compile Include="\\var\\Other\\Extra.cs" /></ItemGroup>',
      expected: 'absolute path "\\var\\Other\\Extra.cs" is outside the supported MSBuild profile',
    },
    {
      label: "PreBuildEvent property",
      line: "<PropertyGroup><PreBuildEvent>echo build</PreBuildEvent></PropertyGroup>",
      expected: "<prebuildevent> runs MSBuild build logic outside static evaluation",
    },
    {
      label: "PostBuildEvent property",
      line: "<PropertyGroup><PostBuildEvent>echo build</PostBuildEvent></PropertyGroup>",
      expected: "<postbuildevent> runs MSBuild build logic outside static evaluation",
    },
    {
      label: "Exists with whitespace before ( on relative path",
      line: "<PropertyGroup Condition=\"Exists ('Feature.flag')\" />",
      expected: "exists( in \"Exists ('Feature.flag')\" is outside the supported MSBuild profile",
    },
    {
      label: "Exists with whitespace before ( on absolute path",
      line: "<PropertyGroup Condition=\"Exists ('/abs/Other/Extra.cs')\" />",
      expected: "exists( in \"Exists ('/abs/Other/Extra.cs')\" is outside the supported MSBuild profile",
    },
  ])("$label forces full", async ({ line, expected }) => {
    const fx = fixture({
      ...RECORDED_SOLUTION,
      "src/Core/Core.csproj": recorded.CORE_CSPROJ.replace("</Project>", `  ${line}\n</Project>`),
    });
    expectProviderForceFull(
      await affectedAfter(fx, CORE_CHANGE),
      `src/Core/Core.csproj: ${expected}`,
      "src/Core/Core.csproj",
    );
  });

  test("Exists( in a non-Condition attribute does not trigger condition hazard", async () => {
    const csproj = recorded.CORE_CSPROJ.replace("</Project>", '  <ItemGroup Label="Exists(x)" />\n</Project>');
    expectNarrowedTo(
      await affectedAfter(fixture({ ...RECORDED_SOLUTION, "src/Core/Core.csproj": csproj }), CORE_CHANGE),
      BOTH_TEST_PROJECTS,
    );
  });
});

describe("C# provider: MSBuild import-redirection properties force full and URLs narrow (S6)", () => {
  test.each([
    {
      label: "DirectoryBuildTargetsPath redirection",
      line: "<PropertyGroup><DirectoryBuildTargetsPath>Secret.targets</DirectoryBuildTargetsPath></PropertyGroup>",
      expected: "<directorybuildtargetspath> redirects implicit MSBuild imports outside the supported MSBuild profile",
    },
    {
      label: "CustomAfter* redirection",
      line: "<PropertyGroup><CustomAfterMicrosoftCommonTargets>Secret.targets</CustomAfterMicrosoftCommonTargets></PropertyGroup>",
      expected:
        "<customaftermicrosoftcommontargets> redirects implicit MSBuild imports outside the supported MSBuild profile",
    },
    {
      label: "CustomBefore* redirection",
      line: "<PropertyGroup><CustomBeforeMicrosoftCommonProps>Secret.props</CustomBeforeMicrosoftCommonProps></PropertyGroup>",
      expected:
        "<custombeforemicrosoftcommonprops> redirects implicit MSBuild imports outside the supported MSBuild profile",
    },
  ])("$label forces full", async ({ line, expected }) => {
    const fx = fixture({
      ...RECORDED_SOLUTION,
      "src/Core/Core.csproj": recorded.CORE_CSPROJ.replace("</Project>", `  ${line}\n</Project>`),
    });
    expectProviderForceFull(
      await affectedAfter(fx, CORE_CHANGE),
      `src/Core/Core.csproj: ${expected}`,
      "src/Core/Core.csproj",
    );
  });

  test("an https URL in PackageProjectUrl is not misclassified as an absolute path", async () => {
    const csproj = recorded.CORE_CSPROJ.replace(
      "</Project>",
      "  <PropertyGroup><PackageProjectUrl>https://example.com</PackageProjectUrl></PropertyGroup>\n</Project>",
    );
    expectNarrowedTo(
      await affectedAfter(fixture({ ...RECORDED_SOLUTION, "src/Core/Core.csproj": csproj }), CORE_CHANGE),
      BOTH_TEST_PROJECTS,
    );
  });
});

describe("C# provider: case-insensitive implicit dirs, CRLF/strict sln list, working-tree overrides (S3, S7, S8, S9)", () => {
  test("case-differing directory ancestor SRC/Directory.Build.props matches src/Api case-insensitively (S7)", () => {
    expect(importsImplicitly("src/Api/Api.csproj", "SRC/Directory.Build.props")).toBe(true);
    expect(importsImplicitly("SRC/Api/Api.csproj", "src/Directory.Build.targets")).toBe(true);
    expect(importsImplicitly("other/Api/Api.csproj", "SRC/Directory.Build.props")).toBe(false);
  });

  test("CRLF dotnet sln list narrows cleanly; non-proj entry and unexpected header force full (S8)", async () => {
    const crlfFx = fixture(RECORDED_SOLUTION, {
      "sln App.slnx list": {
        stdout: recorded.SLN_LIST.replace("src/Core/Core.csproj", "  src/Core/Core.csproj  ").replaceAll("\n", "\r\n"),
      },
    });
    expectNarrowedTo(await affectedAfter(crlfFx, CORE_CHANGE), BOTH_TEST_PROJECTS);

    const customFx = fixture(RECORDED_SOLUTION, {
      "sln App.slnx list": { stdout: `${recorded.SLN_LIST}build/Custom.msbuild\n` },
    });
    expectProviderForceFull(
      await affectedAfter(customFx, CORE_CHANGE),
      "App.slnx lists build/Custom.msbuild; only .csproj, .fsproj and .vbproj projects have dotnet build argv",
      "build/Custom.msbuild",
    );

    for (const bad of [
      "There are no projects in this solution.\n",
      "Project(s)\nnot-dashes\nsrc/Core/Core.csproj\n",
      "NotHeader\n----------\nsrc/Core/Core.csproj\n",
    ]) {
      const badHeaderFx = fixture(RECORDED_SOLUTION, {
        "sln App.slnx list": { stdout: bad },
      });
      expectProviderForceFull(
        await affectedAfter(badHeaderFx, CORE_CHANGE),
        "unexpected dotnet sln App.slnx list output; cannot establish listed projects",
        "App.slnx",
      );
    }
  });

  test.each([
    { file: "global.json", content: recorded.GLOBAL_JSON_MTP, project: "src/Api/Api.csproj" },
    { file: "Global.json", content: recorded.GLOBAL_JSON_MTP, project: "src/Api/Api.csproj" },
    { file: "MSBuild.rsp", content: "-p:IsTestProject=true\n", project: "src/Api/Api.csproj" },
    { file: "src/Core/MSBuild.rsp", content: "-p:IsTestProject=true\n", project: "src/Core/Core.csproj" },
    { file: "Directory.Solution.props", content: recorded.SOLUTION_GATE, project: "src/Api/Api.csproj" },
  ])("working-tree-only ignored $file forces full (S3, S9)", async ({ file, content, project }) => {
    const fx = fixture({
      ...RECORDED_SOLUTION,
      ".gitignore": "global.json\nGlobal.json\n*.rsp\nDirectory.Solution.*\n",
    });
    writeFileSync(join(fx.cwd, file), content);
    expectProviderForceFull(
      await affectedAfter(fx, CORE_CHANGE),
      `${file} (in the working tree only) is read by MSBuild for ${project}, and the C# provider reads only the commit`,
      file,
    );
  });
});

describe("C# provider: explicit non-build and wildcard item inputs force full (S11)", () => {
  test.each([
    {
      label: "EmbeddedResource json",
      line: '<ItemGroup><EmbeddedResource Include="docs/schema.json" /></ItemGroup>',
      attr: 'embeddedresource include="docs/schema.json"',
    },
    {
      label: "AdditionalFiles json",
      line: '<ItemGroup><AdditionalFiles Include="ClientApp/schema.json" /></ItemGroup>',
      attr: 'additionalfiles include="ClientApp/schema.json"',
    },
    {
      label: "Content json",
      line: '<ItemGroup><Content Include="appsettings.json" /></ItemGroup>',
      attr: 'content include="appsettings.json"',
    },
    {
      label: "None Update json",
      line: '<ItemGroup><None Update="fixture.json" CopyToOutputDirectory="PreserveNewest" /></ItemGroup>',
      attr: 'none update="fixture.json"',
    },
    {
      label: "Compile wildcard *",
      line: '<ItemGroup><Compile Include="**/*.cs" /></ItemGroup>',
      attr: 'compile include="**/*.cs"',
    },
    {
      label: "Compile wildcard ?",
      line: '<ItemGroup><Compile Include="a?.cs" /></ItemGroup>',
      attr: 'compile include="a?.cs"',
    },
  ])("$label forces full (S11)", async ({ line, attr }) => {
    const fx = fixture({
      ...RECORDED_SOLUTION,
      "src/Core/Core.csproj": recorded.CORE_CSPROJ.replace("</Project>", `  ${line}\n</Project>`),
    });
    expectProviderForceFull(
      await affectedAfter(fx, CORE_CHANGE),
      `src/Core/Core.csproj: <${attr}> references a non-MSBuild or wildcard input outside the supported MSBuild profile`,
      "src/Core/Core.csproj",
    );
  });

  test("literal Compile Include of a .cs file inside the project directory keeps narrowing (S11)", async () => {
    const csproj = recorded.CORE_CSPROJ.replace(
      "</Project>",
      '  <ItemGroup><Compile Include="Extra.cs" /></ItemGroup>\n</Project>',
    );
    expectNarrowedTo(
      await affectedAfter(fixture({ ...RECORDED_SOLUTION, "src/Core/Core.csproj": csproj }), CORE_CHANGE),
      BOTH_TEST_PROJECTS,
    );
  });
});

describe("C# provider: .slnf underlying solution validation and malformed .sln lines (L1, L2)", () => {
  test("root .slnf validates its referenced solution, Directory.Solution.*, and JSON shape (L1)", async () => {
    const badTarget = fixture(
      {
        ...RECORDED_PROJECTS,
        "sln/App.slnx": recorded.SLNX_SKIPPING_API_TESTS,
        "Filter.slnf": recorded.BELOW_ROOT_SLNF,
      },
      { "sln Filter.slnf list": { stdout: recorded.BELOW_ROOT_SLNF_LIST } },
    );
    expectProviderForceFull(
      await affectedAfter(badTarget, CORE_CHANGE),
      "sln/App.slnx: <build> may skip a listed project or build it otherwise than dotnet build <project>",
      "sln/App.slnx",
    );

    const withSolProps = fixture({
      ...RECORDED_PROJECTS,
      "sln/App.slnx": recorded.BELOW_ROOT_SLNX,
      "sln/Directory.Solution.props": recorded.SOLUTION_GATE,
      "Filter.slnf": recorded.BELOW_ROOT_SLNF,
    });
    expectProviderForceFull(
      await affectedAfter(withSolProps, CORE_CHANGE),
      "sln/Directory.Solution.props is imported only when MSBuild builds sln/App.slnx, not by dotnet build <project>",
      "sln/Directory.Solution.props",
    );

    expectProviderForceFull(
      await affectedAfter(fixture({ ...RECORDED_PROJECTS, "Filter.slnf": "not-json" }), CORE_CHANGE),
      "Filter.slnf is not valid JSON",
      "Filter.slnf",
    );
    for (const invalid of ["null", "{}", '{"solution":{}}', '{"solution":{"path":"   "}}']) {
      expectProviderForceFull(
        await affectedAfter(fixture({ ...RECORDED_PROJECTS, "Filter.slnf": invalid }), CORE_CHANGE),
        "Filter.slnf does not name a solution.path",
        "Filter.slnf",
      );
    }
  });

  test("malformed Project( line in classic .sln forces full cleanly without throwing (L2)", async () => {
    const malformed = recorded.CLASSIC_SLN.replace(
      'Project("{FAE04EC0-301F-11D3-BF4B-00C04F79EFBC}") = "Core", "src\\Core\\Core.csproj", "{98E406F8-FD98-467F-934A-D8AD17FB2C25}"',
      'Project("{FAE04EC0-301F-11D3-BF4B-00C04F79EFBC}") = "Core", "src\\Core\\Core.csproj',
    );
    expectProviderForceFull(
      await affectedAfter(withSolution("App.sln", malformed), CORE_CHANGE),
      "App.sln: its project configurations may skip a listed project or build it otherwise than dotnet build <project>",
      "App.sln",
    );
  });
});

describe("C# provider: F# and VB projects narrow through the same MSBuild graph (L4)", () => {
  test("F# (.fsproj/.fs/.fsi) and VB (.vbproj/.vb) changes select dependents and typechecks", async () => {
    const slnx =
      '<Solution>\n  <Project Path="src/Core/Core.fsproj" />\n  <Project Path="src/Api/Api.vbproj" />\n  <Project Path="tests/Api.Tests/Api.Tests.csproj" />\n</Solution>\n';
    const slnList =
      "Project(s)\n----------\nsrc/Core/Core.fsproj\nsrc/Api/Api.vbproj\ntests/Api.Tests/Api.Tests.csproj\n";
    const files = {
      "App.slnx": slnx,
      "src/Core/Core.fsproj": recorded.CORE_CSPROJ,
      "src/Core/Library.fs": "module Core\n",
      "src/Core/Library.fsi": "module Core\n",
      "src/Api/Api.vbproj": recorded.API_CSPROJ.replace("..\\Core\\Core.csproj", "..\\Core\\Core.fsproj"),
      "src/Api/Api.vb": "Public Class Api\nEnd Class\n",
      "tests/Api.Tests/Api.Tests.csproj": recorded.API_TESTS_CSPROJ.replace(
        "..\\..\\src\\Api\\Api.csproj",
        "..\\..\\src\\Api\\Api.vbproj",
      ),
    };
    const fsModel = await affectedAfter(fixture(files, { "sln App.slnx list": { stdout: slnList } }), {
      "src/Core/Library.fsi": "module Core\nval x: int\n",
    });
    expectNarrowedTo(fsModel, API_TESTS);
    expect(argvs(fsModel, "typecheck")).toEqual([
      ["dotnet", "build", "src/Api/Api.vbproj"],
      ["dotnet", "build", "src/Core/Core.fsproj"],
      ["dotnet", "build", "tests/Api.Tests/Api.Tests.csproj"],
    ]);
    const vbModel = await affectedAfter(fixture(files, { "sln App.slnx list": { stdout: slnList } }), {
      "src/Api/Api.vb": "Public Class Api\n  Public X As Integer\nEnd Class\n",
    });
    expectNarrowedTo(vbModel, API_TESTS);
    expect(argvs(vbModel, "typecheck")).toEqual([
      ["dotnet", "build", "src/Api/Api.vbproj"],
      ["dotnet", "build", "tests/Api.Tests/Api.Tests.csproj"],
    ]);
  });
});

describe("C# provider: a solution that builds a project otherwise than dotnet build <project> forces full (AC6)", () => {
  test.each([
    {
      input: "a .slnx that keeps Api.Tests out of the build",
      solution: "App.slnx",
      text: recorded.SLNX_SKIPPING_API_TESTS,
      entry: "<build>",
    },
    {
      input: "a .slnx that maps Api to x64 and Core.Tests to Release",
      solution: "App.slnx",
      text: recorded.SLNX_MAPPING_PROJECTS,
      entry: "<platform>",
    },
    {
      input: "a .sln without the Debug Build.0 line of Api.Tests",
      solution: "App.sln",
      text: recorded.SLN_SKIPPING_API_TESTS,
      entry: "its project configurations",
    },
    {
      input: "a .sln that maps Core.Tests' Debug to Release",
      solution: "App.sln",
      text: recorded.SLN_MAPPING_CORE_TESTS,
      entry: "its project configurations",
    },
    {
      input: "a .sln without a Debug configuration",
      solution: "App.sln",
      text: recorded.SLN_WITHOUT_DEBUG,
      entry: "its project configurations",
    },
    {
      input: "a .sln where Api.Tests depends on Core.Tests",
      solution: "App.sln",
      text: recorded.DERIVED_SLN_WITH_PROJECT_DEPENDENCY,
      entry: "ProjectSection(ProjectDependencies)",
    },
  ])("$input forces full", async ({ solution, text, entry }) => {
    expectProviderForceFull(
      await affectedAfter(withSolution(solution, text), CORE_CHANGE),
      `${solution}: ${entry} may skip a listed project or build it otherwise than dotnet build <project>`,
      solution,
    );
  });
  test("a .sln whose test projects sit in a solution folder keeps the narrowed selection: a folder builds nothing", async () => {
    const fx = withSolution("App.sln", recorded.SLN_WITH_TESTS_FOLDER);

    expectNarrowedTo(await affectedAfter(fx, CORE_CHANGE), BOTH_TEST_PROJECTS);
  });
});

describe("C# provider: a file only a solution build imports forces full (AC6)", () => {
  test.each([
    { solution: "App.slnx", text: recorded.APP_SLNX, file: "Directory.Solution.props" },
    { solution: "App.slnx", text: recorded.APP_SLNX, file: "Directory.Solution.targets" },
    { solution: "App.sln", text: recorded.CLASSIC_SLN, file: "before.App.sln.targets" },
    { solution: "App.sln", text: recorded.CLASSIC_SLN, file: "after.App.sln.targets" },
  ])("a $file beside $solution forces full", async ({ solution, text, file }) => {
    const fx = withSolution(solution, text, {
      [file]: recorded.SOLUTION_GATE.replace("Directory.Solution.targets", file),
    });

    expectProviderForceFull(
      await affectedAfter(fx, CORE_CHANGE),
      `${file} is imported only when MSBuild builds ${solution}, not by dotnet build <project>`,
      file,
    );
  });

  test.each(["before.App.slnx.targets", "after.App.slnx.targets"])(
    "a %s keeps the narrowed selection: a .slnx build does not import it",
    async (file) => {
      const fx = fixture({
        ...RECORDED_SOLUTION,
        [file]: recorded.SOLUTION_GATE.replace("Directory.Solution.targets", file),
      });

      expectNarrowedTo(await affectedAfter(fx, CORE_CHANGE), BOTH_TEST_PROJECTS);
    },
  );
});

describe("C# provider: unknown imported MSBuild inputs fall back to full checks (AC4)", () => {
  test("an Import whose path is an MSBuild expression forces full selection and the full typecheck", async () => {
    const fx = fixture({
      ...RECORDED_SOLUTION,
      "src/Api/Api.csproj": withLineBeforeReferences(
        recorded.API_CSPROJ,
        '<Import Project="$(RepoRoot)build/Api.targets" />',
      ),
      "build/Api.targets": "<Project />\n",
    });

    expectProviderForceFull(
      await affectedAfter(fx, CORE_CHANGE),
      `src/Api/Api.csproj: $( in "$(RepoRoot)build/Api.targets" is outside the supported MSBuild profile`,
      "src/Api/Api.csproj",
    );
  });

  test("a Directory.Build.props that evaluates a property path forces full", async () => {
    const fx = fixture({
      ...RECORDED_SOLUTION,
      "tests/Directory.Build.props":
        "<Project>\n  <PropertyGroup>\n    <OutputPath>$(MSBuildThisFileDirectory)bin</OutputPath>\n  </PropertyGroup>\n</Project>\n",
    });

    expectProviderForceFull(
      await affectedAfter(fx, CORE_CHANGE),
      'tests/Directory.Build.props: $( in "$(MSBuildThisFileDirectory)bin" is outside the supported MSBuild profile',
      "tests/Directory.Build.props",
    );
  });

  test("an Import of a file the repository does not hold forces full", async () => {
    const fx = fixture({
      ...RECORDED_SOLUTION,
      "src/Api/Api.csproj": withLineBeforeReferences(
        recorded.API_CSPROJ,
        '<Import Project="..\\..\\build\\Local.props" />',
      ),
    });

    expectProviderForceFull(
      await affectedAfter(fx, CORE_CHANGE),
      "src/Api/Api.csproj imports build/Local.props, which is not a repository file",
      "src/Api/Api.csproj",
    );
  });
});

describe("C# provider: a Condition on a property only a solution build sets forces full (AC6)", () => {
  test.each([
    { name: "BuildingSolutionFile", token: "$(buildingsolutionfile" },
    { name: "CurrentSolutionConfigurationContents", token: "$(currentsolutionconfigurationcontents" },
    { name: "SolutionDir", token: "$(solution" },
    { name: "SolutionExt", token: "$(solution" },
    { name: "SolutionFileName", token: "$(solution" },
    { name: "SolutionName", token: "$(solution" },
    { name: "SolutionPath", token: "$(solution" },
  ])("a Condition on $name in Core.csproj forces full", async ({ name, token }) => {
    const fx = fixture({
      ...RECORDED_SOLUTION,
      "src/Core/Core.csproj": recorded.SOLUTION_ONLY_CSPROJ.replace("BuildingSolutionFile", name),
    });

    expectProviderForceFull(
      await affectedAfter(fx, CORE_CHANGE),
      `src/Core/Core.csproj: ${token} in "'$(${name})' != 'true'" is outside the supported MSBuild profile`,
      "src/Core/Core.csproj",
    );
  });

  test("a Condition on a property function of BuildingSolutionFile forces full", async () => {
    const fx = fixture({
      ...RECORDED_SOLUTION,
      "src/Core/Core.csproj": recorded.SOLUTION_ONLY_CSPROJ.replace(
        "$(BuildingSolutionFile)",
        "$(BuildingSolutionFile.ToLower())",
      ),
    });

    expectProviderForceFull(
      await affectedAfter(fx, CORE_CHANGE),
      `src/Core/Core.csproj: $(buildingsolutionfile in "'$(BuildingSolutionFile.ToLower())' != 'true'" is outside the supported MSBuild profile`,
      "src/Core/Core.csproj",
    );
  });

  test("a Condition on SolutionDir in a Directory.Build.props Api imports forces full", async () => {
    const fx = fixture({
      ...RECORDED_SOLUTION,
      "src/Api/Directory.Build.props":
        "<Project>\n  <PropertyGroup Condition=\"'$(SolutionDir)' != ''\">\n    <Deterministic>true</Deterministic>\n  </PropertyGroup>\n</Project>\n",
    });

    expectProviderForceFull(
      await affectedAfter(fx, CORE_CHANGE),
      `src/Api/Directory.Build.props: $(solution in "'$(SolutionDir)' != ''" is outside the supported MSBuild profile`,
      "src/Api/Directory.Build.props",
    );
  });
});

describe("C# provider: a property a solution build passes to every project forces full (AC6)", () => {
  test.each([
    { input: "a <Configuration>", csproj: recorded.CONFIGURATION_CSPROJ, element: "configuration" },
    {
      input: "a <Platform>",
      csproj: recorded.CONFIGURATION_CSPROJ.replace(
        "<Configuration>Release</Configuration>",
        "<Platform>x64</Platform>",
      ),
      element: "platform",
    },
  ])("$input in Core.csproj forces full", async ({ csproj, element }) => {
    const fx = fixture({ ...RECORDED_SOLUTION, "src/Core/Core.csproj": csproj });

    expectProviderForceFull(
      await affectedAfter(fx, CORE_CHANGE),
      `src/Core/Core.csproj: <${element}> is a global property of a solution build, which dotnet build <project> does not pass`,
      "src/Core/Core.csproj",
    );
  });

  test("a <Configuration> in a Directory.Build.props Api imports forces full", async () => {
    const fx = fixture({
      ...RECORDED_SOLUTION,
      "src/Api/Directory.Build.props":
        "<Project>\n  <PropertyGroup>\n    <Configuration>Release</Configuration>\n  </PropertyGroup>\n</Project>\n",
    });

    expectProviderForceFull(
      await affectedAfter(fx, CORE_CHANGE),
      "src/Api/Directory.Build.props: <configuration> is a global property of a solution build, which dotnet build <project> does not pass",
      "src/Api/Directory.Build.props",
    );
  });
});

describe("C# provider: a file that moves the project extensions out of obj/ forces full (AC6)", () => {
  test.each([
    { property: "UseArtifactsOutput", element: "useartifactsoutput", text: recorded.ARTIFACTS_PROPS },
    {
      property: "ArtifactsPath",
      element: "artifactspath",
      text: recorded.ARTIFACTS_PROPS.replace(
        "<UseArtifactsOutput>true</UseArtifactsOutput>",
        "<ArtifactsPath>out</ArtifactsPath>",
      ),
    },
    {
      property: "FileBasedAppArtifactsPath",
      element: "filebasedappartifactspath",
      text: recorded.ARTIFACTS_PROPS.replace(
        "<UseArtifactsOutput>true</UseArtifactsOutput>",
        "<FileBasedAppArtifactsPath>fba</FileBasedAppArtifactsPath>",
      ),
    },
  ])("a root Directory.Build.props that sets $property forces full", async ({ element, text }) => {
    const fx = fixture({ ...RECORDED_SOLUTION, "Directory.Build.props": text });

    expectProviderForceFull(
      await affectedAfter(fx, CORE_CHANGE),
      `Directory.Build.props: <${element}> moves the project extensions MSBuild imports out of obj/, where the C# provider looks for them`,
      "Directory.Build.props",
    );
  });

  test.each([
    {
      input: "a root Directory.Build.props that sets BaseIntermediateOutputPath",
      file: "Directory.Build.props",
      text: "<Project>\n  <PropertyGroup>\n    <BaseIntermediateOutputPath>ext/</BaseIntermediateOutputPath>\n  </PropertyGroup>\n</Project>\n",
      element: "baseintermediateoutputpath",
    },
    {
      input: "an Api.csproj that sets MSBuildProjectExtensionsPath",
      file: "src/Api/Api.csproj",
      text: withLineBeforeReferences(
        recorded.API_CSPROJ,
        "<PropertyGroup>\n    <MSBuildProjectExtensionsPath>ext/</MSBuildProjectExtensionsPath>\n  </PropertyGroup>",
      ),
      element: "msbuildprojectextensionspath",
    },
  ])("$input forces full", async ({ file, text, element }) => {
    const fx = fixture({ ...RECORDED_SOLUTION, [file]: text });

    expectProviderForceFull(
      await affectedAfter(fx, CORE_CHANGE),
      `${file}: <${element}> moves the project extensions MSBuild imports out of obj/, where the C# provider looks for them`,
      file,
    );
  });
});

describe("C# provider: files MSBuild imports without an <Import> are read too (AC6)", () => {
  const REFERENCE_TO_CORE_TESTS =
    '<Project>\n  <ItemGroup>\n    <ProjectReference Include="..\\..\\tests\\Core.Tests\\Core.Tests.csproj" />\n  </ItemGroup>\n</Project>\n';
  const PINS =
    '<Project>\n  <PropertyGroup>\n    <ManagePackageVersionsCentrally>true</ManagePackageVersionsCentrally>\n  </PropertyGroup>\n  <ItemGroup>\n    <PackageVersion Include="xunit" Version="2.9.3" />\n  </ItemGroup>\n</Project>\n';

  test.each(["src/Api/Api.csproj.user", "src/Api/Api.csproj.User"])(
    "a committed %s that adds a ProjectReference forces full: MSBuild imports either on a case-insensitive file system",
    async (file) => {
      const fx = fixture({ ...RECORDED_SOLUTION, [file]: REFERENCE_TO_CORE_TESTS });

      expectProviderForceFull(
        await affectedAfter(fx, CORE_CHANGE),
        `${file}: <projectreference in an imported file is outside the supported MSBuild profile`,
        file,
      );
    },
  );

  test.each(["Directory.Build.rsp", "src/Api/Directory.Build.rsp", "MSBuild.rsp", "src/Api/msbuild.rsp"])(
    "committed %s forces full: it passes switches to MSBuild runs",
    async (file) => {
      const fx = fixture({ ...RECORDED_SOLUTION, [file]: "-p:IsTestProject=true\n" });

      expectProviderForceFull(
        await affectedAfter(fx, CORE_CHANGE),
        `${file} passes switches to MSBuild runs, which the C# provider does not read`,
        file,
      );
    },
  );

  test("a Directory.Packages.props that only pins versions keeps the narrowed selection", async () => {
    const model = await affectedAfter(fixture({ ...RECORDED_SOLUTION, "Directory.Packages.props": PINS }), CORE_CHANGE);

    expectNarrowedTo(model, BOTH_TEST_PROJECTS);
  });

  test("a Directory.Packages.props in a folder above no project is not read", async () => {
    const fx = fixture({ ...RECORDED_SOLUTION, "docs/Directory.Packages.props": REFERENCE_TO_CORE_TESTS });

    expectNarrowedTo(await affectedAfter(fx, CORE_CHANGE), BOTH_TEST_PROJECTS);
  });
});

describe("C# provider: a project without dotnet build argv falls back to full checks (AC4)", () => {
  test("a C++ project in the solution forces full selection and the full typecheck", async () => {
    const fx = fixture(
      { ...RECORDED_SOLUTION, "native/Native.vcxproj": recorded.NATIVE_VCXPROJ },
      { "sln App.slnx list": { stdout: recorded.SLN_LIST_WITH_VCXPROJ } },
    );

    expectProviderForceFull(
      await affectedAfter(fx, CORE_CHANGE),
      "App.slnx lists native/Native.vcxproj; only .csproj, .fsproj and .vbproj projects have dotnet build argv",
      "native/Native.vcxproj",
    );
  });
});

describe("C# provider: imported MSBuild files cannot hide edges (AC6)", () => {
  test("a ProjectReference that a Directory.Build.props adds to every project below it forces full", async () => {
    const fx = fixture({
      ...RECORDED_SOLUTION,
      "tests/Directory.Build.props":
        '<Project>\n  <ItemGroup>\n    <ProjectReference Include="..\\..\\src\\Api\\Api.csproj" />\n  </ItemGroup>\n</Project>\n',
    });

    expectProviderForceFull(
      await affectedAfter(fx, API_CHANGE),
      "tests/Directory.Build.props: <projectreference in an imported file is outside the supported MSBuild profile",
      "tests/Directory.Build.props",
    );
  });

  test("an imported file that imports further or adds a ProjectReference forces full", async () => {
    const fx = fixture({
      ...RECORDED_SOLUTION,
      "src/Api/Api.csproj": withLineBeforeReferences(
        recorded.API_CSPROJ,
        '<Import Project="..\\..\\build\\Api.targets" />',
      ),
      "build/Api.targets": '<Project>\n  <Import Project="Common.targets" />\n</Project>\n',
      "build/Common.targets": "<Project />\n",
    });

    expectProviderForceFull(
      await affectedAfter(fx, API_CHANGE),
      "build/Api.targets: <import in an imported file is outside the supported MSBuild profile",
      "build/Api.targets",
    );
  });
});

describe("C# provider: unlisted or missing solution projects force full (AC6)", () => {
  test("a ProjectReference to a project the solution does not list forces full", async () => {
    const fx = fixture({
      ...RECORDED_SOLUTION,
      "src/Api/Api.csproj": withLineBeforeReferences(
        recorded.API_CSPROJ,
        '<ItemGroup>\n    <ProjectReference Include="..\\Shared\\Shared.csproj" />\n  </ItemGroup>',
      ),
      "src/Shared/Shared.csproj": recorded.CORE_CSPROJ,
    });

    expectProviderForceFull(
      await affectedAfter(fx, API_CHANGE),
      "src/Api/Api.csproj references src/Shared/Shared.csproj, which App.slnx does not list",
      "src/Api/Api.csproj",
    );
  });

  test("a project the solution lists but the commit does not hold forces full", async () => {
    const fx = fixture(
      { ...RECORDED_SOLUTION, "App.slnx": recorded.APP_SLNX_WITH_GONE },
      { "sln App.slnx list": { stdout: recorded.SLN_LIST_WITH_GONE } },
    );

    expectProviderForceFull(
      await affectedAfter(fx, API_CHANGE),
      "cannot read src/Gone/Gone.csproj from the commit under test",
      "src/Gone/Gone.csproj",
    );
  });
});

describe("C# provider: linked, generated and conditional inputs it cannot resolve force full (AC6)", () => {
  test.each([
    {
      input: "a Compile item linked from another project's directory",
      line: '<ItemGroup>\n    <Compile Include="..\\..\\src\\Api\\Shared Code.cs" />\n  </ItemGroup>',
      reason: '..\\ in "..\\..\\src\\Api\\Shared Code.cs"',
    },
    {
      input: "a Compile item generated under a property path",
      line: '<ItemGroup>\n    <Compile Include="$(IntermediateOutputPath)Generated.cs" />\n  </ItemGroup>',
      reason: '$( in "$(IntermediateOutputPath)Generated.cs"',
    },
    {
      input: "a ProjectReference built from an item expression",
      line: '<ItemGroup>\n    <ProjectReference Include="@(DiscoveredPlugins)" />\n  </ItemGroup>',
      reason: '@( in "@(DiscoveredPlugins)"',
    },
    {
      input: "a Condition that reads a file out of the project directory",
      line: "<PropertyGroup Condition=\"Exists('..\\Shared\\Feature.flag')\">\n    <DefineConstants>FEATURE</DefineConstants>\n  </PropertyGroup>",
      reason: "..\\ in \"Exists('..\\Shared\\Feature.flag')\"",
    },
    {
      input: "a property value that climbs out of the project directory",
      line: "<PropertyGroup>\n    <CodeAnalysisRuleSet>../../src/Api/rules.ruleset</CodeAnalysisRuleSet>\n  </PropertyGroup>",
      reason: '../ in "../../src/Api/rules.ruleset"',
    },
  ])("$input forces full", async ({ line, reason }) => {
    const fx = fixture({
      ...RECORDED_SOLUTION,
      "tests/Core.Tests/Core.Tests.csproj": withLineBeforeReferences(recorded.CORE_TESTS_CSPROJ, line),
    });

    expectProviderForceFull(
      await affectedAfter(fx, CORE_CHANGE),
      `tests/Core.Tests/Core.Tests.csproj: ${reason} is outside the supported MSBuild profile`,
      "tests/Core.Tests/Core.Tests.csproj",
    );
  });

  test("a test marker a Directory.Build.props sets for the projects below it forces full", async () => {
    const fx = fixture({
      ...RECORDED_SOLUTION,
      "tests/Directory.Build.props":
        "<Project>\n  <PropertyGroup>\n    <IsTestProject>true</IsTestProject>\n  </PropertyGroup>\n</Project>\n",
    });

    expectProviderForceFull(
      await affectedAfter(fx, CORE_CHANGE),
      "tests/Directory.Build.props: <istestproject in an imported file is outside the supported MSBuild profile",
      "tests/Directory.Build.props",
    );
  });
});

describe("C# provider: a symlink where MSBuild reads a project's sources forces full (AC6)", () => {
  const LINKED =
    "MSBuild reads what it links to as the project's own file, with no ProjectReference, so an undeclared project edge is not proven absent";

  test("a symlink in Core's directory to an Api source forces full on an Api change: MSBuild compiles it into Core (o-symlink)", async () => {
    const fx = withSymlink("src/Core/Linked.cs", "../Api/Class1.cs");

    expectProviderForceFull(
      await affectedAfter(fx, API_CHANGE),
      `src/Core/Linked.cs is a symlink where a compiler project reads sources (its root, or a declared input outside it): ${LINKED}`,
    );
  });

  test("an implicit import that is a symlink forces full: MSBuild imports what it links to", async () => {
    const fx = withSymlink("src/Directory.Build.props", "Shared.props", {
      "src/Shared.props":
        '<Project>\n  <ItemGroup>\n    <ProjectReference Include="..\\Core\\Core.csproj" />\n  </ItemGroup>\n</Project>\n',
    });

    expectProviderForceFull(
      await affectedAfter(fx, API_CHANGE),
      `src/Directory.Build.props resolves to src/Shared.props through a symlink: ${LINKED}`,
    );
  });

  test("a symlink no project reads leaves an Api change narrowed to Api.Tests", async () => {
    const fx = withSymlink("docs/latest.md", "guide.md", { "docs/guide.md": "# Guide\n" });

    expectNarrowedTo(await affectedAfter(fx, API_CHANGE), API_TESTS);
  });
});

describe("C# provider: an analyzer config file applies to every project below it, so a change to one forces full (AC6)", () => {
  const ERROR_CS0168 = "[*.cs]\ndotnet_diagnostic.CS0168.severity = error\n";

  test.each([
    { file: "src/Core/.editorconfig", text: ERROR_CS0168 },
    { file: "src/.EditorConfig", text: ERROR_CS0168 },
    { file: "src/Core/.globalconfig", text: "is_global = true\ndotnet_diagnostic.CS0168.severity = error\n" },
  ])("a change to $file forces full (p-editorconfig)", async ({ file, text }) => {
    const fx = fixture(RECORDED_SOLUTION);

    expectProviderForceFull(
      await affectedAfter(fx, { [file]: text }),
      `${file} sets compiler options for every source at or below its directory, whichever project compiles it, so the C# provider cannot bound the change to its owners`,
      file,
    );
  });
});

describe("C# provider: a project's directory claims only the files MSBuild builds it from (AC6)", () => {
  test.each(["src/Core/ClientApp/src/app.test.js", "src/Core/appsettings.json"])(
    "%s, which MSBuild does not compile, stays unclaimed, so the full configured suite runs (s-default-items)",
    async (file) => {
      const model = await affectedAfter(fixture(RECORDED_SOLUTION), { [file]: "{}\n" });

      expect(model.mode).toBe("full");
      expect(model.providers).toEqual(CSHARP_RAN);
      expect(model.forceFull?.triggers).toEqual([
        { group: "unclaimed", file, reason: `unclaimed non-ignored input: ${file}` },
      ]);
    },
  );

  test.each(["src/Core/Strings.resx", "src/Core/Views/Index.CSHTML"])(
    "%s, a build input, selects Core and its dependents",
    async (file) => {
      expectNarrowedTo(await affectedAfter(fixture(RECORDED_SOLUTION), { [file]: "<root />\n" }), BOTH_TEST_PROJECTS);
    },
  );
});

describe("C# provider: the parsed graph against what dotnet reports (AC1, AC6)", () => {
  const referencing = Object.entries(recorded.REFERENCE_LIST).filter(([, listing]) =>
    listing.startsWith("Project reference(s)"),
  );

  test.each(referencing)(
    "every reference `dotnet reference list` reports for %s is an edge",
    async (project, listing) => {
      const references = listing
        .split("\n")
        .slice(2)
        .filter((line) => line !== "")
        .map((line) => posix.join(posix.dirname(project), line));
      const fx = fixture(RECORDED_SOLUTION);

      for (const reference of references) {
        const touch = `${posix.dirname(reference)}/Touch.cs`;
        const model = await affectedAfter(fx, { [touch]: "namespace Touch;\n" });

        expect(model.targets.find((target) => target.id === `csharp:${project}`)?.reasons).toContain(
          `${touch} → csharp:${reference} → csharp:${project} (project-reference)`,
        );
      }
    },
  );

  test("without the edge from Api.Tests to Api, no test covers an Api change, so it forces full (selection-miss fixture)", async () => {
    const unreferenced = recorded.API_TESTS_CSPROJ.replace(
      '\n  <ItemGroup>\n    <ProjectReference Include="..\\..\\src\\Api\\Api.csproj" />\n  </ItemGroup>\n',
      "",
    );
    const fx = fixture({ ...RECORDED_SOLUTION, "tests/Api.Tests/Api.Tests.csproj": unreferenced });
    const model = await affectedAfter(fx, API_CHANGE);

    expect(model.mode).toBe("full");
    expect(model.forceFull).toMatchObject({
      group: "unknown-ownership",
      reason: "no test target covers changed input: src/Api/Class1.cs",
    });
  });
});

describe("C# provider: metadata attributes and diamond shortest chains (AC1)", () => {
  test("a ProjectReference with metadata attributes after Include is still an edge", async () => {
    const api = recorded.API_CSPROJ.replace(
      '<ProjectReference Include="..\\Core\\Core.csproj" />',
      '<ProjectReference Include="..\\Core\\Core.csproj" PrivateAssets="all" />',
    );
    const model = await affectedAfter(fixture({ ...RECORDED_SOLUTION, "src/Api/Api.csproj": api }), {
      "src/Core/Class1.cs": "namespace Core;\n\npublic class Class1 { }\n",
    });

    expect(argvs(model, "test")).toEqual(BOTH_TEST_PROJECTS);
  });

  test("a diamond keeps the shortest chain to the project reached twice", async () => {
    const both = recorded.API_TESTS_CSPROJ.replace(
      '<ProjectReference Include="..\\..\\src\\Api\\Api.csproj" />',
      '<ProjectReference Include="..\\..\\src\\Api\\Api.csproj" />\n    <ProjectReference Include="..\\..\\src\\Core\\Core.csproj" />',
    );
    const fx = fixture({ ...RECORDED_SOLUTION, "tests/Api.Tests/Api.Tests.csproj": both });
    const model = await affectedAfter(fx, CORE_CHANGE);

    expect(model.targets.find((target) => target.id === "csharp:tests/Api.Tests/Api.Tests.csproj")?.reasons).toEqual([
      "src/Core/Class1.cs → csharp:src/Core/Core.csproj → csharp:tests/Api.Tests/Api.Tests.csproj (project-reference)",
    ]);
  });
});

describe("C# provider: a reason chain does not depend on the order dotnet lists projects in (AC1)", () => {
  test("through a diamond, a dependent's chain runs through the lexically first project, not the first one listed", async () => {
    const both = recorded.API_TESTS_CSPROJ.replace(
      '<ProjectReference Include="..\\..\\src\\Api\\Api.csproj" />',
      '<ProjectReference Include="..\\..\\src\\Zeta\\Zeta.csproj" />\n    <ProjectReference Include="..\\..\\src\\Api\\Api.csproj" />',
    );
    const listed = ["src/Zeta/Zeta.csproj", "src/Api/Api.csproj", "src/Core/Core.csproj", "tests/Both/Both.csproj"];
    const fx = fixture(
      {
        "App.slnx": `<Solution>\n${listed.map((path) => `  <Project Path="${path}" />\n`).join("")}</Solution>\n`,
        "src/Core/Core.csproj": recorded.CORE_CSPROJ,
        "src/Core/Class1.cs": recorded.CORE_CLASS,
        "src/Api/Api.csproj": recorded.API_CSPROJ,
        "src/Zeta/Zeta.csproj": recorded.API_CSPROJ,
        "tests/Both/Both.csproj": both,
      },
      { "sln App.slnx list": { stdout: `Project(s)\n----------\n${listed.join("\n")}\n` } },
    );
    const model = await affectedAfter(fx, CORE_CHANGE);

    expect(model.targets.find((target) => target.id === "csharp:tests/Both/Both.csproj")?.reasons).toEqual([
      "src/Core/Class1.cs → csharp:src/Core/Core.csproj → csharp:src/Api/Api.csproj → csharp:tests/Both/Both.csproj (project-reference)",
    ]);
  });
});

describe("C# provider: classic and filtered solution listings dotnet prints", () => {
  test("a classic App.sln, whose project lines use backslashes, selects the same projects", async () => {
    const fx = withSolution("App.sln", recorded.CLASSIC_SLN);

    expectNarrowedTo(await affectedAfter(fx, CORE_CHANGE), BOTH_TEST_PROJECTS);
  });

  test("a root solution filter over a solution below the root lists paths outside the root, so it forces full", async () => {
    const fx = fixture(
      { ...RECORDED_PROJECTS, "sln/App.slnx": recorded.BELOW_ROOT_SLNX, "Filter.slnf": recorded.BELOW_ROOT_SLNF },
      { "sln Filter.slnf list": { stdout: recorded.BELOW_ROOT_SLNF_LIST } },
    );

    expectProviderForceFull(
      await affectedAfter(fx, CORE_CHANGE),
      "cannot read ../src/Core/Core.csproj from the commit under test",
      "../src/Core/Core.csproj",
    );
  });
});

describe("C# provider: a project extension MSBuild imports from obj/ forces full (AC6)", () => {
  const IMPORTED_INTO_CORE =
    "is a project extension MSBuild imports into src/Core/Core.csproj, which the C# provider does not read";
  const RESTORE_OUTPUT = {
    "src/Core/obj/Core.csproj.nuget.dgspec.json": "{}\n",
    "src/Core/obj/Core.csproj.nuget.g.props": "<Project />\n",
    "src/Core/obj/Core.csproj.nuget.g.targets": "<Project />\n",
    "src/Core/obj/project.assets.json": "{}\n",
    "src/Core/obj/project.nuget.cache": "{}\n",
  };

  test.each([
    "src/Core/obj/Core.csproj.probe.props",
    "src/Core/obj/Core.csproj.probe.targets",
    "src/Core/Obj/Core.CSPROJ.probe.props",
    "src/Core/obj/Core.csproj.nuget.g.props",
  ])("a committed %s forces full", async (file) => {
    const fx = fixture({ ...RECORDED_SOLUTION, [file]: recorded.PROJECT_EXTENSION_PROPS });

    expectProviderForceFull(await affectedAfter(fx, CORE_CHANGE), `${file} ${IMPORTED_INTO_CORE}`, file);
  });

  test("an ignored src/Core/obj/Core.csproj.probe.props in the working tree forces full", async () => {
    const fx = fixture(RECORDED_SOLUTION);
    const file = "src/Core/obj/Core.csproj.probe.props";
    writeDiskFiles(fx.cwd, { [file]: recorded.PROJECT_EXTENSION_PROPS });

    expectProviderForceFull(
      await affectedAfter(fx, CORE_CHANGE),
      `${file} (in the working tree only) ${IMPORTED_INTO_CORE}`,
      file,
    );
  });

  test("an obj/ the working tree cannot list forces full: it proves no project extension absent", async () => {
    const fx = fixture({ ...RECORDED_SOLUTION, ".gitignore": "obj\n" });
    symlinkSync("obj", join(fx.cwd, "src/Core/obj"));

    expectProviderForceFull(
      await affectedAfter(fx, CORE_CHANGE),
      "cannot list src/Core/obj in the working tree (ELOOP), so no file MSBuild reads for src/Core/Core.csproj only from the working tree is proven absent",
      "src/Core/Core.csproj",
    );
  });

  test.each<{ input: string; files: Record<string, string> }>([
    { input: "what dotnet restore writes to obj/", files: RESTORE_OUTPUT },
    {
      input: "a file in obj/ named for another project",
      files: { "src/Core/obj/Api.csproj.probe.props": recorded.PROJECT_EXTENSION_PROPS },
    },
    {
      input: "a file named like one beside the project",
      files: { "src/Core/Core.csproj.probe.props": recorded.PROJECT_EXTENSION_PROPS },
    },
  ])("$input leaves the selection narrowed", async ({ files }) => {
    const fx = fixture(RECORDED_SOLUTION);
    writeDiskFiles(fx.cwd, files);

    expectNarrowedTo(await affectedAfter(fx, CORE_CHANGE), BOTH_TEST_PROJECTS);
  });
});

describe("C# provider: a file MSBuild reads that only the working tree holds forces full (AC6)", () => {
  test.each([
    { file: "src/Api/Api.csproj.user", project: "src/Api/Api.csproj" },
    { file: "src/Core/Directory.Build.targets", project: "src/Core/Core.csproj" },
    { file: "src/Directory.Build.props", project: "src/Api/Api.csproj" },
    { file: "tests/Directory.Packages.props", project: "tests/Api.Tests/Api.Tests.csproj" },
    { file: "Directory.Build.rsp", project: "src/Api/Api.csproj" },
  ])("an ignored $file forces full", async ({ file, project }) => {
    const fx = fixture(RECORDED_SOLUTION);
    writeDiskFiles(fx.cwd, { [file]: recorded.PROJECT_EXTENSION_PROPS });

    expectProviderForceFull(
      await affectedAfter(fx, CORE_CHANGE),
      `${file} (in the working tree only) is read by MSBuild for ${project}, and the C# provider reads only the commit`,
      file,
    );
  });

  test("an ignored Directory.Build.props above no project leaves the selection narrowed", async () => {
    const fx = fixture(RECORDED_SOLUTION);
    writeDiskFiles(fx.cwd, { "docs/Directory.Build.props": recorded.PROJECT_EXTENSION_PROPS });

    expectNarrowedTo(await affectedAfter(fx, CORE_CHANGE), BOTH_TEST_PROJECTS);
  });
});

describe("C# provider: detection by one root solution", () => {
  test("several root solutions force full until one is picked", async () => {
    const fx = fixture({ ...RECORDED_SOLUTION, "Filter.slnf": recorded.FILTER_SLNF });

    expectProviderForceFull(
      await affectedAfter(fx, CORE_CHANGE),
      "several root solutions (App.slnx, Filter.slnf); the C# provider cannot pick one",
    );
  });

  test("a project file the solution does not list forces full, since it may depend on listed projects", async () => {
    const fx = fixture({
      ...RECORDED_SOLUTION,
      "samples/Demo/Demo.csproj": recorded.API_CSPROJ.replace(
        "..\\Core\\Core.csproj",
        "..\\..\\src\\Core\\Core.csproj",
      ),
    });

    expectProviderForceFull(
      await affectedAfter(fx, CORE_CHANGE),
      "the repository holds samples/Demo/Demo.csproj, which App.slnx does not list",
      "samples/Demo/Demo.csproj",
    );
  });

  test("a solution below the root is not a second root solution", async () => {
    const model = await affectedAfter(
      fixture({ ...RECORDED_SOLUTION, "samples/Other.slnx": recorded.APP_SLNX }),
      CORE_CHANGE,
    );

    expectNarrowedTo(model, BOTH_TEST_PROJECTS);
  });
});
