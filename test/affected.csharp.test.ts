import { afterAll, describe, expect, test } from "vitest";
import * as recorded from "./fixtures/dotnet-11.0.101.ts";
import {
  API_CHANGE,
  API_TESTS,
  API_TYPECHECKS,
  affectedAfter,
  argvs,
  BOTH_TEST_PROJECTS,
  CORE_CHANGE,
  CSHARP_RAN,
  disposeCsharpFixtures,
  expectNarrowedTo,
  expectProviderFailure,
  expectProviderForceFull,
  fixture,
  RECORDED_SOLUTION,
  withLineBeforeReferences,
} from "./support/csharpFixture.ts";

afterAll(disposeCsharpFixtures);

describe("C# provider: project references select test projects (AC1)", () => {
  test("a Core library change runs both test projects and typechecks Core and every reverse dependent", async () => {
    const fx = fixture(RECORDED_SOLUTION);
    const model = await affectedAfter(fx, CORE_CHANGE);

    expectNarrowedTo(model, BOTH_TEST_PROJECTS);
    expect(model.providers).toEqual(CSHARP_RAN);
    expect(argvs(model, "typecheck")).toEqual([
      ["dotnet", "build", "src/Api/Api.csproj"],
      ["dotnet", "build", "src/Core/Core.csproj"],
      ["dotnet", "build", "tests/Api.Tests/Api.Tests.csproj"],
      ["dotnet", "build", "tests/Core.Tests/Core.Tests.csproj"],
    ]);
    expect(model.typecheckFallback).toBeNull();
    expect(model.targets.find((target) => target.id === "csharp:tests/Api.Tests/Api.Tests.csproj")).toMatchObject({
      provider: "csharp",
      files: [
        "src/Api/Api.csproj",
        "src/Api/Class1.cs",
        "src/Core/Class1.cs",
        "src/Core/Core.csproj",
        "tests/Api.Tests/Api.Tests.csproj",
      ],
      reasons: [
        "src/Core/Class1.cs → csharp:src/Core/Core.csproj → csharp:src/Api/Api.csproj → csharp:tests/Api.Tests/Api.Tests.csproj (project-reference)",
      ],
    });
    expect(model.targets.find((target) => target.id === "csharp:src/Core/Core.csproj")?.reasons).toEqual([
      "src/Core/Class1.cs → csharp:src/Core/Core.csproj (project-directory)",
    ]);
  });

  test("an Api change runs only Api.Tests and typechecks only Api and Api.Tests", async () => {
    const fx = fixture(RECORDED_SOLUTION);
    const model = await affectedAfter(fx, API_CHANGE);

    expectNarrowedTo(model, API_TESTS);
    expect(argvs(model, "typecheck")).toEqual(API_TYPECHECKS);
  });
});

describe("C# provider: Directory.Build files reach the projects below them (AC3)", () => {
  const PROPS = "<Project>\n  <PropertyGroup>\n    <LangVersion>latest</LangVersion>\n  </PropertyGroup>\n</Project>\n";

  test("a Directory.Build.props in a subfolder selects every project below it; at the root it forces full", async () => {
    const fx = fixture(RECORDED_SOLUTION);
    const nested = await affectedAfter(fx, { "tests/Directory.Build.props": PROPS });

    expect(nested.mode).toBe("affected");
    expect(argvs(nested, "test")).toEqual(BOTH_TEST_PROJECTS);
    expect(argvs(nested, "typecheck")).toEqual([
      ["dotnet", "build", "tests/Api.Tests/Api.Tests.csproj"],
      ["dotnet", "build", "tests/Core.Tests/Core.Tests.csproj"],
    ]);
    expect(nested.targets.find((target) => target.id === "csharp:tests/Core.Tests/Core.Tests.csproj")).toMatchObject({
      files: [
        "src/Core/Class1.cs",
        "src/Core/Core.csproj",
        "tests/Core.Tests/Core.Tests.csproj",
        "tests/Directory.Build.props",
      ],
      reasons: ["tests/Directory.Build.props → csharp:tests/Core.Tests/Core.Tests.csproj (implicit-import)"],
    });

    const root = await affectedAfter(fx, { "Directory.Build.props": PROPS });

    expect(root.mode).toBe("full");
    expect(root.forceFull?.triggers).toEqual([
      {
        group: "root-build",
        file: "Directory.Build.props",
        reason: "build or compiler config changed: Directory.Build.props",
      },
    ]);

    const lowerCaseRoot = await affectedAfter(fx, { "Directory.Build.props": null, "directory.build.targets": PROPS });

    expect(lowerCaseRoot.forceFull?.file).toBe("directory.build.targets");
  });

  test("a Directory.Build.targets inside a project directory selects that project and its dependents", async () => {
    const fx = fixture(RECORDED_SOLUTION);
    const model = await affectedAfter(fx, { "src/Api/Directory.Build.targets": PROPS });

    expectNarrowedTo(model, API_TESTS);
    expect(model.targets.find((target) => target.id === "csharp:src/Api/Api.csproj")?.reasons).toEqual([
      "src/Api/Directory.Build.targets → csharp:src/Api/Api.csproj (implicit-import)",
    ]);
  });
});

describe("C# provider: imported MSBuild inputs select tests, not only compiler projects (AC6)", () => {
  test("a change to a file Api.csproj imports selects Api and Api.Tests", async () => {
    const fx = fixture({
      ...RECORDED_SOLUTION,
      "src/Api/Api.csproj": withLineBeforeReferences(
        recorded.API_CSPROJ,
        '<Import Project="..\\..\\build\\Api.targets" />',
      ),
      "build/Api.targets":
        "<Project>\n  <PropertyGroup>\n    <Deterministic>true</Deterministic>\n  </PropertyGroup>\n</Project>\n",
    });
    const model = await affectedAfter(fx, {
      "build/Api.targets":
        "<Project>\n  <PropertyGroup>\n    <Deterministic>false</Deterministic>\n  </PropertyGroup>\n</Project>\n",
    });

    expectNarrowedTo(model, API_TESTS);
    expect(argvs(model, "typecheck")).toEqual(API_TYPECHECKS);
    expect(model.targets.find((target) => target.id === "csharp:src/Api/Api.csproj")?.reasons).toEqual([
      "build/Api.targets → csharp:src/Api/Api.csproj (import)",
    ]);
  });
});

describe("C# provider: critical acceptance stays outside its narrowing (AC6, spec §5.7)", () => {
  test("an Api change narrows to Api.Tests while a critical case on Core still runs fresh", async () => {
    const critical = {
      id: "crit-core",
      module: "src/Core/Class1.cs",
      case: "tests/Core.Tests/UnitTest1.cs",
      runner: "vitest",
    };
    const bootstrap = JSON.stringify({ quality: { mutation: { critical: [critical] } } });
    const fx = fixture({ ...RECORDED_SOLUTION, ".superman/ci/bootstrap.json": bootstrap });
    const model = await affectedAfter(fx, API_CHANGE);

    expectNarrowedTo(model, API_TESTS);
    expect(model.execution.freshOnlyGates).toContain("critical-acceptance");
    expect(model.criticalAcceptance).toEqual({
      outsideOrdinarySelection: true,
      cacheReuseAllowed: false,
      policyProtected: true,
      cases: [{ ...critical, reason: "owner-governed critical acceptance runs fresh outside ordinary selection" }],
    });
  });
});

describe("C# provider: reason chains and listing forms (AC1)", () => {
  test("a file moved from Core to Api selects through both projects, tagged as renamed", async () => {
    const fx = fixture(RECORDED_SOLUTION);
    const model = await affectedAfter(fx, { "src/Core/Class1.cs": null, "src/Api/Moved.cs": recorded.CORE_CLASS });

    expect(model.mode).toBe("affected");
    expect(model.targets.find((target) => target.id === "csharp:tests/Api.Tests/Api.Tests.csproj")?.reasons).toEqual([
      "src/Api/Moved.cs → csharp:src/Api/Api.csproj → csharp:tests/Api.Tests/Api.Tests.csproj (project-reference, renamed-to)",
      "src/Core/Class1.cs → csharp:src/Core/Core.csproj → csharp:src/Api/Api.csproj → csharp:tests/Api.Tests/Api.Tests.csproj (project-reference, renamed-from)",
    ]);
    expect(argvs(model, "test")).toEqual(BOTH_TEST_PROJECTS);
  });

  test("a deleted Core file selects through Core, tagged as deleted", async () => {
    const model = await affectedAfter(fixture(RECORDED_SOLUTION), { "src/Core/Class1.cs": null });

    expectNarrowedTo(model, BOTH_TEST_PROJECTS);
    expect(model.targets.find((target) => target.id === "csharp:src/Core/Core.csproj")?.reasons).toEqual([
      "src/Core/Class1.cs → csharp:src/Core/Core.csproj (project-directory, deleted)",
    ]);
  });
});

describe("C# provider: real gitignore working-tree overrides and dotnet subprocess errors (AC6)", () => {
  test("an ignored src/Api/Api.csproj.user in the working tree forces full", async () => {
    const fx = fixture({ ...RECORDED_SOLUTION, ".gitignore": "*.user\n" });
    expectProviderForceFull(
      await affectedAfter(fx, { ...CORE_CHANGE, "src/Api/Api.csproj.user": recorded.PROJECT_EXTENSION_PROPS }),
      "src/Api/Api.csproj.user (in the working tree only) is read by MSBuild for src/Api/Api.csproj, and the C# provider reads only the commit",
      "src/Api/Api.csproj.user",
    );
  });

  test("a dotnet that cannot find the SDK global.json pins fails the provider with its stderr", async () => {
    const fx = fixture(
      { ...RECORDED_SOLUTION, "global.json": recorded.GLOBAL_JSON_MISSING_SDK },
      { "--version": recorded.DOTNET_VERSION_MISSING_SDK },
    );

    expectProviderFailure(
      await affectedAfter(fx, CORE_CHANGE),
      `dotnet --version exited 155: ${recorded.DOTNET_VERSION_MISSING_SDK.stderr.trim()}`,
    );
  });

  test("a failing dotnet sln list forces full with its stderr", async () => {
    const fx = fixture(
      { ...RECORDED_SOLUTION, "App.slnx": recorded.APP_SLNX_TRUNCATED },
      { "sln App.slnx list": { stderr: recorded.SLN_LIST_TRUNCATED_STDERR, status: 1 } },
    );

    expectProviderFailure(
      await affectedAfter(fx, CORE_CHANGE),
      `dotnet sln App.slnx list exited 1: ${recorded.SLN_LIST_TRUNCATED_STDERR.trim()}`,
    );
  });
});
