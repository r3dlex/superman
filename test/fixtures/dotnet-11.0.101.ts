const BOM = "\uFEFF";

export const APP_SLNX =
  '<Solution>\n  <Folder Name="/src/">\n    <Project Path="src/Api/Api.csproj" />\n    <Project Path="src/Core/Core.csproj" />\n  </Folder>\n  <Folder Name="/tests/">\n    <Project Path="tests/Api.Tests/Api.Tests.csproj" />\n    <Project Path="tests/Core.Tests/Core.Tests.csproj" />\n  </Folder>\n</Solution>\n';

export const REFERENCE_LIST: Record<string, string> = {
  "src/Api/Api.csproj": "Project reference(s)\n--------------------\n../Core/Core.csproj\n",
  "src/Core/Core.csproj": "There are no Project to Project references in project src/Core/Core.csproj.\n",
  "tests/Api.Tests/Api.Tests.csproj": "Project reference(s)\n--------------------\n../../src/Api/Api.csproj\n",
  "tests/Core.Tests/Core.Tests.csproj": "Project reference(s)\n--------------------\n../../src/Core/Core.csproj\n",
};

export const SLN_LIST =
  "Project(s)\n----------\nsrc/Api/Api.csproj\nsrc/Core/Core.csproj\ntests/Api.Tests/Api.Tests.csproj\ntests/Core.Tests/Core.Tests.csproj\n";

export const CORE_CSPROJ = `${BOM}<Project Sdk="Microsoft.NET.Sdk">\n\n  <PropertyGroup>\n    <TargetFramework>net11.0</TargetFramework>\n    <ImplicitUsings>enable</ImplicitUsings>\n    <Nullable>enable</Nullable>\n  </PropertyGroup>\n\n</Project>\n`;

export const API_CSPROJ = `${BOM}<Project Sdk="Microsoft.NET.Sdk">\n\n  <ItemGroup>\n    <ProjectReference Include="..\\Core\\Core.csproj" />\n  </ItemGroup>\n\n  <PropertyGroup>\n    <TargetFramework>net11.0</TargetFramework>\n    <ImplicitUsings>enable</ImplicitUsings>\n    <Nullable>enable</Nullable>\n  </PropertyGroup>\n\n</Project>\n`;

export const API_CSPROJ_FRAMEWORK_CONDITION = `${BOM}<Project Sdk="Microsoft.NET.Sdk">\n\n  <ItemGroup Condition="'$(TargetFramework)' == 'net11.0'">\n    <ProjectReference Include="..\\Core\\Core.csproj" />\n  </ItemGroup>\n\n  <PropertyGroup>\n    <TargetFramework>net11.0</TargetFramework>\n    <ImplicitUsings>enable</ImplicitUsings>\n    <Nullable>enable</Nullable>\n  </PropertyGroup>\n\n</Project>\n`;

function xunitProject(reference: string): string {
  return `${BOM}<Project Sdk="Microsoft.NET.Sdk">\n\n  <PropertyGroup>\n    <TargetFramework>net11.0</TargetFramework>\n    <ImplicitUsings>enable</ImplicitUsings>\n    <Nullable>enable</Nullable>\n    <IsPackable>false</IsPackable>\n  </PropertyGroup>\n\n  <ItemGroup>\n    <PackageReference Include="coverlet.collector" Version="6.0.4" />\n    <PackageReference Include="Microsoft.NET.Test.Sdk" Version="17.14.1" />\n    <PackageReference Include="xunit" Version="2.9.3" />\n    <PackageReference Include="xunit.runner.visualstudio" Version="3.1.5" />\n  </ItemGroup>\n\n  <ItemGroup>\n    <Using Include="Xunit" />\n  </ItemGroup>\n\n  <ItemGroup>\n    <ProjectReference Include="${reference}" />\n  </ItemGroup>\n\n</Project>`;
}

export const API_TESTS_CSPROJ = xunitProject("..\\..\\src\\Api\\Api.csproj");

export const CORE_TESTS_CSPROJ = xunitProject("..\\..\\src\\Core\\Core.csproj");

export const CORE_CLASS = `${BOM}namespace Core;\n\npublic class Class1\n{\n\n}\n`;

export const API_CLASS = `${BOM}namespace Api;\n\npublic class Class1\n{\n\n}\n`;

export const NATIVE_VCXPROJ =
  '<?xml version="1.0" encoding="utf-8"?>\n<Project DefaultTargets="Build" xmlns="http://schemas.microsoft.com/developer/msbuild/2003">\n  <PropertyGroup Label="Globals">\n    <ProjectGuid>{8B1F0E1A-0C46-4E8B-9D57-2D4F1A1C7E11}</ProjectGuid>\n  </PropertyGroup>\n</Project>\n';

export const SLN_LIST_WITH_VCXPROJ =
  "Project(s)\n----------\nnative/Native.vcxproj\nsrc/Api/Api.csproj\nsrc/Core/Core.csproj\ntests/Api.Tests/Api.Tests.csproj\ntests/Core.Tests/Core.Tests.csproj\n";

export const FILTER_SLNF =
  '{\n  "solution": {\n    "path": "App.slnx",\n    "projects": [\n      "src\\\\Core\\\\Core.csproj",\n      "tests\\\\Core.Tests\\\\Core.Tests.csproj"\n    ]\n  }\n}\n';

export const GLOBAL_JSON_MTP = '{\n  "test": {\n    "runner": "Microsoft.Testing.Platform"\n  }\n}\n';

export const MSTEST_CSPROJ = `${BOM}<Project Sdk="Microsoft.NET.Sdk">\n\n  <PropertyGroup>\n    <TargetFramework>net11.0</TargetFramework>\n    <ImplicitUsings>enable</ImplicitUsings>\n    <Nullable>enable</Nullable>\n  </PropertyGroup>\n\n  <ItemGroup>\n    <PackageReference Include="MSTest" Version="4.5.2" />\n  </ItemGroup>\n\n  <ItemGroup>\n    <Using Include="Microsoft.VisualStudio.TestTools.UnitTesting" />\n  </ItemGroup>\n\n  <ItemGroup>\n    <ProjectReference Include="..\\..\\src\\Core\\Core.csproj" />\n  </ItemGroup>\n\n</Project>\n`;

export const CLASSIC_SLN =
  '\ufeff\nMicrosoft Visual Studio Solution File, Format Version 12.00\n# Visual Studio Version 17\nVisualStudioVersion = 17.0.31903.59\nMinimumVisualStudioVersion = 10.0.40219.1\nProject("{FAE04EC0-301F-11D3-BF4B-00C04F79EFBC}") = "Core", "src\\Core\\Core.csproj", "{98E406F8-FD98-467F-934A-D8AD17FB2C25}"\nEndProject\nProject("{FAE04EC0-301F-11D3-BF4B-00C04F79EFBC}") = "Api", "src\\Api\\Api.csproj", "{CFDABC68-7D0A-4E5E-82A3-DE8523BC4302}"\nEndProject\nProject("{FAE04EC0-301F-11D3-BF4B-00C04F79EFBC}") = "Api.Tests", "tests\\Api.Tests\\Api.Tests.csproj", "{833AFB61-49EA-4014-A384-49BB87F94305}"\nEndProject\nProject("{FAE04EC0-301F-11D3-BF4B-00C04F79EFBC}") = "Core.Tests", "tests\\Core.Tests\\Core.Tests.csproj", "{4E65F27A-593D-4A72-97D4-F4D53F2F361A}"\nEndProject\nGlobal\n\tGlobalSection(SolutionConfigurationPlatforms) = preSolution\n\t\tDebug|Any CPU = Debug|Any CPU\n\t\tDebug|x64 = Debug|x64\n\t\tDebug|x86 = Debug|x86\n\t\tRelease|Any CPU = Release|Any CPU\n\t\tRelease|x64 = Release|x64\n\t\tRelease|x86 = Release|x86\n\tEndGlobalSection\n\tGlobalSection(ProjectConfigurationPlatforms) = postSolution\n\t\t{98E406F8-FD98-467F-934A-D8AD17FB2C25}.Debug|Any CPU.ActiveCfg = Debug|Any CPU\n\t\t{98E406F8-FD98-467F-934A-D8AD17FB2C25}.Debug|Any CPU.Build.0 = Debug|Any CPU\n\t\t{98E406F8-FD98-467F-934A-D8AD17FB2C25}.Debug|x64.ActiveCfg = Debug|Any CPU\n\t\t{98E406F8-FD98-467F-934A-D8AD17FB2C25}.Debug|x64.Build.0 = Debug|Any CPU\n\t\t{98E406F8-FD98-467F-934A-D8AD17FB2C25}.Debug|x86.ActiveCfg = Debug|Any CPU\n\t\t{98E406F8-FD98-467F-934A-D8AD17FB2C25}.Debug|x86.Build.0 = Debug|Any CPU\n\t\t{98E406F8-FD98-467F-934A-D8AD17FB2C25}.Release|Any CPU.ActiveCfg = Release|Any CPU\n\t\t{98E406F8-FD98-467F-934A-D8AD17FB2C25}.Release|Any CPU.Build.0 = Release|Any CPU\n\t\t{98E406F8-FD98-467F-934A-D8AD17FB2C25}.Release|x64.ActiveCfg = Release|Any CPU\n\t\t{98E406F8-FD98-467F-934A-D8AD17FB2C25}.Release|x64.Build.0 = Release|Any CPU\n\t\t{98E406F8-FD98-467F-934A-D8AD17FB2C25}.Release|x86.ActiveCfg = Release|Any CPU\n\t\t{98E406F8-FD98-467F-934A-D8AD17FB2C25}.Release|x86.Build.0 = Release|Any CPU\n\t\t{CFDABC68-7D0A-4E5E-82A3-DE8523BC4302}.Debug|Any CPU.ActiveCfg = Debug|Any CPU\n\t\t{CFDABC68-7D0A-4E5E-82A3-DE8523BC4302}.Debug|Any CPU.Build.0 = Debug|Any CPU\n\t\t{CFDABC68-7D0A-4E5E-82A3-DE8523BC4302}.Debug|x64.ActiveCfg = Debug|Any CPU\n\t\t{CFDABC68-7D0A-4E5E-82A3-DE8523BC4302}.Debug|x64.Build.0 = Debug|Any CPU\n\t\t{CFDABC68-7D0A-4E5E-82A3-DE8523BC4302}.Debug|x86.ActiveCfg = Debug|Any CPU\n\t\t{CFDABC68-7D0A-4E5E-82A3-DE8523BC4302}.Debug|x86.Build.0 = Debug|Any CPU\n\t\t{CFDABC68-7D0A-4E5E-82A3-DE8523BC4302}.Release|Any CPU.ActiveCfg = Release|Any CPU\n\t\t{CFDABC68-7D0A-4E5E-82A3-DE8523BC4302}.Release|Any CPU.Build.0 = Release|Any CPU\n\t\t{CFDABC68-7D0A-4E5E-82A3-DE8523BC4302}.Release|x64.ActiveCfg = Release|Any CPU\n\t\t{CFDABC68-7D0A-4E5E-82A3-DE8523BC4302}.Release|x64.Build.0 = Release|Any CPU\n\t\t{CFDABC68-7D0A-4E5E-82A3-DE8523BC4302}.Release|x86.ActiveCfg = Release|Any CPU\n\t\t{CFDABC68-7D0A-4E5E-82A3-DE8523BC4302}.Release|x86.Build.0 = Release|Any CPU\n\t\t{833AFB61-49EA-4014-A384-49BB87F94305}.Debug|Any CPU.ActiveCfg = Debug|Any CPU\n\t\t{833AFB61-49EA-4014-A384-49BB87F94305}.Debug|Any CPU.Build.0 = Debug|Any CPU\n\t\t{833AFB61-49EA-4014-A384-49BB87F94305}.Debug|x64.ActiveCfg = Debug|Any CPU\n\t\t{833AFB61-49EA-4014-A384-49BB87F94305}.Debug|x64.Build.0 = Debug|Any CPU\n\t\t{833AFB61-49EA-4014-A384-49BB87F94305}.Debug|x86.ActiveCfg = Debug|Any CPU\n\t\t{833AFB61-49EA-4014-A384-49BB87F94305}.Debug|x86.Build.0 = Debug|Any CPU\n\t\t{833AFB61-49EA-4014-A384-49BB87F94305}.Release|Any CPU.ActiveCfg = Release|Any CPU\n\t\t{833AFB61-49EA-4014-A384-49BB87F94305}.Release|Any CPU.Build.0 = Release|Any CPU\n\t\t{833AFB61-49EA-4014-A384-49BB87F94305}.Release|x64.ActiveCfg = Release|Any CPU\n\t\t{833AFB61-49EA-4014-A384-49BB87F94305}.Release|x64.Build.0 = Release|Any CPU\n\t\t{833AFB61-49EA-4014-A384-49BB87F94305}.Release|x86.ActiveCfg = Release|Any CPU\n\t\t{833AFB61-49EA-4014-A384-49BB87F94305}.Release|x86.Build.0 = Release|Any CPU\n\t\t{4E65F27A-593D-4A72-97D4-F4D53F2F361A}.Debug|Any CPU.ActiveCfg = Debug|Any CPU\n\t\t{4E65F27A-593D-4A72-97D4-F4D53F2F361A}.Debug|Any CPU.Build.0 = Debug|Any CPU\n\t\t{4E65F27A-593D-4A72-97D4-F4D53F2F361A}.Debug|x64.ActiveCfg = Debug|Any CPU\n\t\t{4E65F27A-593D-4A72-97D4-F4D53F2F361A}.Debug|x64.Build.0 = Debug|Any CPU\n\t\t{4E65F27A-593D-4A72-97D4-F4D53F2F361A}.Debug|x86.ActiveCfg = Debug|Any CPU\n\t\t{4E65F27A-593D-4A72-97D4-F4D53F2F361A}.Debug|x86.Build.0 = Debug|Any CPU\n\t\t{4E65F27A-593D-4A72-97D4-F4D53F2F361A}.Release|Any CPU.ActiveCfg = Release|Any CPU\n\t\t{4E65F27A-593D-4A72-97D4-F4D53F2F361A}.Release|Any CPU.Build.0 = Release|Any CPU\n\t\t{4E65F27A-593D-4A72-97D4-F4D53F2F361A}.Release|x64.ActiveCfg = Release|Any CPU\n\t\t{4E65F27A-593D-4A72-97D4-F4D53F2F361A}.Release|x64.Build.0 = Release|Any CPU\n\t\t{4E65F27A-593D-4A72-97D4-F4D53F2F361A}.Release|x86.ActiveCfg = Release|Any CPU\n\t\t{4E65F27A-593D-4A72-97D4-F4D53F2F361A}.Release|x86.Build.0 = Release|Any CPU\n\tEndGlobalSection\n\tGlobalSection(SolutionProperties) = preSolution\n\t\tHideSolutionNode = FALSE\n\tEndGlobalSection\nEndGlobal\n';

export const APP_SLNX_WITH_GONE =
  '<Solution>\n  <Folder Name="/src/">\n    <Project Path="src/Api/Api.csproj" />\n    <Project Path="src/Core/Core.csproj" />\n    <Project Path="src/Gone/Gone.csproj" />\n  </Folder>\n  <Folder Name="/tests/">\n    <Project Path="tests/Api.Tests/Api.Tests.csproj" />\n    <Project Path="tests/Core.Tests/Core.Tests.csproj" />\n  </Folder>\n</Solution>\n';

export const SLN_LIST_WITH_GONE =
  "Project(s)\n----------\nsrc/Api/Api.csproj\nsrc/Core/Core.csproj\nsrc/Gone/Gone.csproj\ntests/Api.Tests/Api.Tests.csproj\ntests/Core.Tests/Core.Tests.csproj\n";

export const APP_SLNX_TRUNCATED = '<Solution>\n  <Project Path="src/Core/Core.csproj" />\n';

export const SLN_LIST_TRUNCATED_STDERR =
  "Invalid solution `/private/tmp/dotnet-rec-18/a-truncated/App.slnx`. Invalid solution `/private/tmp/dotnet-rec-18/a-truncated/App.slnx`. One or more errors occurred. (Unexpected end of file has occurred. The following elements are not closed: Solution. Line 3, position 1.)..\n";

export const BELOW_ROOT_SLNX =
  '<Solution>\n  <Project Path="../src/Api/Api.csproj" />\n  <Project Path="../src/Core/Core.csproj" />\n  <Project Path="../tests/Api.Tests/Api.Tests.csproj" />\n  <Project Path="../tests/Core.Tests/Core.Tests.csproj" />\n</Solution>\n';

export const BELOW_ROOT_SLNF =
  '{\n  "solution": {\n    "path": "sln\\\\App.slnx",\n    "projects": [\n      "..\\\\src\\\\Core\\\\Core.csproj",\n      "..\\\\tests\\\\Core.Tests\\\\Core.Tests.csproj"\n    ]\n  }\n}\n';

export const BELOW_ROOT_SLNF_LIST =
  "Project(s)\n----------\n../src/Core/Core.csproj\n../tests/Core.Tests/Core.Tests.csproj\n";

export const SLNX_SKIPPING_API_TESTS = APP_SLNX.replace(
  '<Project Path="tests/Api.Tests/Api.Tests.csproj" />',
  '<Project Path="tests/Api.Tests/Api.Tests.csproj">\n      <Build Project="false" />\n    </Project>',
);

export const SLNX_MAPPING_PROJECTS = APP_SLNX.replace(
  '<Project Path="src/Api/Api.csproj" />',
  '<Project Path="src/Api/Api.csproj">\n      <Platform Project="x64" />\n    </Project>',
).replace(
  '<Project Path="tests/Core.Tests/Core.Tests.csproj" />',
  '<Project Path="tests/Core.Tests/Core.Tests.csproj">\n      <BuildType Project="Release" />\n    </Project>',
);

export const SLN_SKIPPING_API_TESTS = CLASSIC_SLN.replace(
  "\t\t{833AFB61-49EA-4014-A384-49BB87F94305}.Debug|Any CPU.Build.0 = Debug|Any CPU\n",
  "",
);

export const SLN_MAPPING_CORE_TESTS = CLASSIC_SLN.replace(
  "{4E65F27A-593D-4A72-97D4-F4D53F2F361A}.Debug|Any CPU.ActiveCfg = Debug|Any CPU",
  "{4E65F27A-593D-4A72-97D4-F4D53F2F361A}.Debug|Any CPU.ActiveCfg = Release|Any CPU",
).replace(
  "{4E65F27A-593D-4A72-97D4-F4D53F2F361A}.Debug|Any CPU.Build.0 = Debug|Any CPU",
  "{4E65F27A-593D-4A72-97D4-F4D53F2F361A}.Debug|Any CPU.Build.0 = Release|Any CPU",
);

export const SLN_WITHOUT_DEBUG = CLASSIC_SLN.split("\n")
  .filter((line) => !line.includes("Debug|"))
  .join("\n");

export const DERIVED_SLN_WITH_PROJECT_DEPENDENCY = CLASSIC_SLN.replace(
  '"{833AFB61-49EA-4014-A384-49BB87F94305}"\nEndProject\n',
  '"{833AFB61-49EA-4014-A384-49BB87F94305}"\n\tProjectSection(ProjectDependencies) = postProject\n\t\t{4E65F27A-593D-4A72-97D4-F4D53F2F361A} = {4E65F27A-593D-4A72-97D4-F4D53F2F361A}\n\tEndProjectSection\nEndProject\n',
);

export const SLN_WITH_TESTS_FOLDER = CLASSIC_SLN.replace(
  "EndProject\nGlobal\n",
  'EndProject\nProject("{2150E333-8FDC-42A3-9474-1A3956D46DE8}") = "tests", "tests", "{6D5F1F64-3C1B-4C55-9E3A-0F4B8B5E1A20}"\nEndProject\nGlobal\n',
).replace(
  "\nEndGlobal\n",
  "\n\tGlobalSection(NestedProjects) = preSolution\n\t\t{833AFB61-49EA-4014-A384-49BB87F94305} = {6D5F1F64-3C1B-4C55-9E3A-0F4B8B5E1A20}\n\t\t{4E65F27A-593D-4A72-97D4-F4D53F2F361A} = {6D5F1F64-3C1B-4C55-9E3A-0F4B8B5E1A20}\n\tEndGlobalSection\nEndGlobal\n",
);

export const DOTNET_VERSION = "11.0.101\n";

export const GLOBAL_JSON_MISSING_SDK =
  '{\n  "sdk": {\n    "version": "9.0.100",\n    "rollForward": "disable"\n  }\n}\n';

export const DOTNET_VERSION_MISSING_SDK = {
  stdout: "11.0.101 [/opt/homebrew/Cellar/dotnet/11.0.101/libexec/sdk]\n",
  stderr:
    "The command could not be loaded, possibly because:\n  * You intended to execute a .NET application:\n      The application '--version' does not exist or is not a managed .dll or .exe.\n  * You intended to execute a .NET SDK command:\n      A compatible .NET SDK was not found.\n\nRequested SDK version: 9.0.100\nglobal.json file: /private/tmp/dotnet-rec-18/b-missing-sdk/global.json\n\nInstalled SDKs:\n\nInstall the [9.0.100] .NET SDK or update [/private/tmp/dotnet-rec-18/b-missing-sdk/global.json] to match an installed SDK.\n\nLearn about SDK resolution:\nhttps://aka.ms/dotnet/sdk-not-found\n",
  status: 155,
};

type Outcome = { exit: number; output: string };

type RunnerOutcomes = { vstest: Outcome; mtp: Outcome };

type Evaluation = { project: string; isTestProject: string; isTestingPlatformApplication: string };

export const MSBUILD_EVALUATION: readonly (Evaluation & { csproj: string } & RunnerOutcomes)[] = [
  {
    project: "Core",
    csproj:
      '﻿<Project Sdk="Microsoft.NET.Sdk">\n\n  <PropertyGroup>\n    <TargetFramework>net11.0</TargetFramework>\n    <ImplicitUsings>enable</ImplicitUsings>\n    <Nullable>enable</Nullable>\n  </PropertyGroup>\n\n</Project>\n',
    isTestProject: "",
    isTestingPlatformApplication: "",
    vstest: { exit: 0, output: "" },
    mtp: { exit: 1, output: "No test projects were found." },
  },
  {
    project: "CoverletOnly",
    csproj:
      '<Project Sdk="Microsoft.NET.Sdk">\n\n  <PropertyGroup>\n    <TargetFramework>net11.0</TargetFramework>\n  </PropertyGroup>\n\n  <ItemGroup>\n    <PackageReference Include="coverlet.collector" Version="6.0.4" />\n  </ItemGroup>\n\n</Project>\n',
    isTestProject: "",
    isTestingPlatformApplication: "",
    vstest: { exit: 0, output: "" },
    mtp: { exit: 1, output: "No test projects were found." },
  },
  {
    project: "MarkedOnly",
    csproj:
      '<Project Sdk="Microsoft.NET.Sdk">\n\n  <PropertyGroup>\n    <TargetFramework>net11.0</TargetFramework>\n    <IsTestProject>true</IsTestProject>\n  </PropertyGroup>\n\n  <ItemGroup>\n  </ItemGroup>\n\n</Project>\n',
    isTestProject: "true",
    isTestingPlatformApplication: "",
    vstest: { exit: 1, output: "Test Run Aborted." },
    mtp: {
      exit: 1,
      output:
        "global.json defines test runner to be Microsoft.Testing.Platform. All projects must use that test runner.",
    },
  },
  {
    project: "MSTestHelper",
    csproj:
      '<Project Sdk="Microsoft.NET.Sdk">\n\n  <PropertyGroup>\n    <TargetFramework>net11.0</TargetFramework>\n  </PropertyGroup>\n\n  <ItemGroup>\n    <PackageReference Include="MSTest.TestFramework" Version="4.5.2" />\n  </ItemGroup>\n\n</Project>\n',
    isTestProject: "",
    isTestingPlatformApplication: "",
    vstest: { exit: 0, output: "" },
    mtp: { exit: 1, output: "No test projects were found." },
  },
  {
    project: "MSTestMeta",
    csproj:
      '<Project Sdk="Microsoft.NET.Sdk">\n\n  <PropertyGroup>\n    <TargetFramework>net11.0</TargetFramework>\n  </PropertyGroup>\n\n  <ItemGroup>\n    <PackageReference Include="MSTest" Version="4.5.2" />\n  </ItemGroup>\n\n</Project>\n',
    isTestProject: "true",
    isTestingPlatformApplication: "false",
    vstest: { exit: 0, output: "No test is available" },
    mtp: {
      exit: 1,
      output:
        "global.json defines test runner to be Microsoft.Testing.Platform. All projects must use that test runner.",
    },
  },
  {
    project: "MSTestTests",
    csproj:
      '﻿<Project Sdk="Microsoft.NET.Sdk">\n\n  <PropertyGroup>\n    <TargetFramework>net11.0</TargetFramework>\n    <ImplicitUsings>enable</ImplicitUsings>\n    <Nullable>enable</Nullable>\n  </PropertyGroup>\n\n  <ItemGroup>\n    <PackageReference Include="MSTest" Version="4.5.2" />\n  </ItemGroup>\n\n  <ItemGroup>\n    <Using Include="Microsoft.VisualStudio.TestTools.UnitTesting" />\n  </ItemGroup>\n\n  <ItemGroup>\n  </ItemGroup>\n\n</Project>\n',
    isTestProject: "true",
    isTestingPlatformApplication: "false",
    vstest: { exit: 0, output: "Passed!" },
    mtp: {
      exit: 1,
      output:
        "global.json defines test runner to be Microsoft.Testing.Platform. All projects must use that test runner.",
    },
  },
  {
    project: "MtpRunnerNoExe",
    csproj:
      '<Project Sdk="Microsoft.NET.Sdk">\n\n  <PropertyGroup>\n    <TargetFramework>net11.0</TargetFramework>\n    <EnableMSTestRunner>true</EnableMSTestRunner>\n  </PropertyGroup>\n\n  <ItemGroup>\n    <PackageReference Include="MSTest" Version="4.5.2" />\n  </ItemGroup>\n\n</Project>\n',
    isTestProject: "true",
    isTestingPlatformApplication: "true",
    vstest: {
      exit: 1,
      output:
        "Testing with VSTest target is no longer supported by Microsoft.Testing.Platform on .NET 10 SDK and later.",
    },
    mtp: { exit: 8, output: "Test run summary: Zero tests ran" },
  },
  {
    project: "MtpRunnerOnly",
    csproj:
      '<Project Sdk="Microsoft.NET.Sdk">\n\n  <PropertyGroup>\n    <TargetFramework>net11.0</TargetFramework>\n    <EnableMSTestRunner>true</EnableMSTestRunner>\n  </PropertyGroup>\n\n  <ItemGroup>\n  </ItemGroup>\n\n</Project>\n',
    isTestProject: "",
    isTestingPlatformApplication: "",
    vstest: { exit: 0, output: "" },
    mtp: { exit: 1, output: "No test projects were found." },
  },
  {
    project: "MtpTests",
    csproj:
      '﻿<Project Sdk="Microsoft.NET.Sdk">\n\n  <PropertyGroup>\n    <TargetFramework>net11.0</TargetFramework>\n    <ImplicitUsings>enable</ImplicitUsings>\n    <Nullable>enable</Nullable>\n    <EnableMSTestRunner>true</EnableMSTestRunner>\n    <OutputType>Exe</OutputType>\n  </PropertyGroup>\n\n  <ItemGroup>\n    <PackageReference Include="MSTest" Version="4.5.2" />\n  </ItemGroup>\n\n  <ItemGroup>\n    <Using Include="Microsoft.VisualStudio.TestTools.UnitTesting" />\n  </ItemGroup>\n\n</Project>\n',
    isTestProject: "true",
    isTestingPlatformApplication: "true",
    vstest: {
      exit: 1,
      output:
        "Testing with VSTest target is no longer supported by Microsoft.Testing.Platform on .NET 10 SDK and later.",
    },
    mtp: { exit: 0, output: "Test run summary: Passed!" },
  },
  {
    project: "NUnitAdapterOnly",
    csproj:
      '<Project Sdk="Microsoft.NET.Sdk">\n\n  <PropertyGroup>\n    <TargetFramework>net11.0</TargetFramework>\n  </PropertyGroup>\n\n  <ItemGroup>\n    <PackageReference Include="NUnit3TestAdapter" Version="6.2.0" />\n  </ItemGroup>\n\n</Project>\n',
    isTestProject: "",
    isTestingPlatformApplication: "false",
    vstest: { exit: 0, output: "" },
    mtp: { exit: 1, output: "No test projects were found." },
  },
  {
    project: "NUnitAnalyzersOnly",
    csproj:
      '<Project Sdk="Microsoft.NET.Sdk">\n\n  <PropertyGroup>\n    <TargetFramework>net11.0</TargetFramework>\n  </PropertyGroup>\n\n  <ItemGroup>\n    <PackageReference Include="NUnit.Analyzers" Version="4.14.0" />\n  </ItemGroup>\n\n</Project>\n',
    isTestProject: "",
    isTestingPlatformApplication: "",
    vstest: { exit: 0, output: "" },
    mtp: { exit: 1, output: "No test projects were found." },
  },
  {
    project: "NUnitHelper",
    csproj:
      '<Project Sdk="Microsoft.NET.Sdk">\n\n  <PropertyGroup>\n    <TargetFramework>net11.0</TargetFramework>\n  </PropertyGroup>\n\n  <ItemGroup>\n    <PackageReference Include="NUnit" Version="4.6.1" />\n  </ItemGroup>\n\n</Project>\n',
    isTestProject: "",
    isTestingPlatformApplication: "",
    vstest: { exit: 0, output: "" },
    mtp: { exit: 1, output: "No test projects were found." },
  },
  {
    project: "NUnitTests",
    csproj:
      '﻿<Project Sdk="Microsoft.NET.Sdk">\n\n  <PropertyGroup>\n    <TargetFramework>net11.0</TargetFramework>\n    <ImplicitUsings>enable</ImplicitUsings>\n    <Nullable>enable</Nullable>\n    <IsPackable>false</IsPackable>\n  </PropertyGroup>\n\n  <ItemGroup>\n    <PackageReference Include="coverlet.collector" Version="6.0.4" />\n    <PackageReference Include="Microsoft.NET.Test.Sdk" Version="17.14.0" />\n    <PackageReference Include="NUnit" Version="4.6.1" />\n    <PackageReference Include="NUnit.Analyzers" Version="4.14.0" />\n    <PackageReference Include="NUnit3TestAdapter" Version="6.2.0" />\n  </ItemGroup>\n\n  <ItemGroup>\n    <Using Include="NUnit.Framework" />\n  </ItemGroup>\n\n</Project>\n',
    isTestProject: "true",
    isTestingPlatformApplication: "false",
    vstest: { exit: 0, output: "Passed!" },
    mtp: {
      exit: 1,
      output:
        "global.json defines test runner to be Microsoft.Testing.Platform. All projects must use that test runner.",
    },
  },
  {
    project: "OptedOut",
    csproj:
      '<Project Sdk="Microsoft.NET.Sdk">\n\n  <PropertyGroup>\n    <TargetFramework>net11.0</TargetFramework>\n    <IsTestProject>false</IsTestProject>\n  </PropertyGroup>\n\n  <ItemGroup>\n    <PackageReference Include="Microsoft.NET.Test.Sdk" Version="17.14.1" />\n    <PackageReference Include="xunit" Version="2.9.3" />\n    <PackageReference Include="xunit.runner.visualstudio" Version="3.1.5" />\n  </ItemGroup>\n\n</Project>\n',
    isTestProject: "false",
    isTestingPlatformApplication: "",
    vstest: { exit: 0, output: "" },
    mtp: { exit: 1, output: "No test projects were found." },
  },
  {
    project: "OptedOutMSTest",
    csproj:
      '<Project Sdk="Microsoft.NET.Sdk">\n\n  <PropertyGroup>\n    <TargetFramework>net11.0</TargetFramework>\n    <IsTestProject>false</IsTestProject>\n  </PropertyGroup>\n\n  <ItemGroup>\n    <PackageReference Include="MSTest" Version="4.5.2" />\n  </ItemGroup>\n\n</Project>\n',
    isTestProject: "false",
    isTestingPlatformApplication: "false",
    vstest: { exit: 0, output: "" },
    mtp: { exit: 1, output: "No test projects were found." },
  },
  {
    project: "OptedOutMtp",
    csproj:
      '<Project Sdk="Microsoft.NET.Sdk">\n\n  <PropertyGroup>\n    <TargetFramework>net11.0</TargetFramework>\n    <IsTestProject>false</IsTestProject>\n    <EnableMSTestRunner>true</EnableMSTestRunner>\n  </PropertyGroup>\n\n  <ItemGroup>\n    <PackageReference Include="MSTest" Version="4.5.2" />\n  </ItemGroup>\n\n</Project>\n',
    isTestProject: "false",
    isTestingPlatformApplication: "true",
    vstest: {
      exit: 1,
      output:
        "Testing with VSTest target is no longer supported by Microsoft.Testing.Platform on .NET 10 SDK and later.",
    },
    mtp: { exit: 8, output: "Test run summary: Zero tests ran" },
  },
  {
    project: "OptedOutXunit",
    csproj:
      '<Project Sdk="Microsoft.NET.Sdk">\n\n  <PropertyGroup>\n    <TargetFramework>net11.0</TargetFramework>\n    <IsTestProject>false</IsTestProject>\n  </PropertyGroup>\n\n  <ItemGroup>\n    <PackageReference Include="xunit" Version="2.9.3" />\n  </ItemGroup>\n\n</Project>\n',
    isTestProject: "false",
    isTestingPlatformApplication: "",
    vstest: { exit: 0, output: "" },
    mtp: { exit: 1, output: "No test projects were found." },
  },
  {
    project: "RunnerOnly",
    csproj:
      '<Project Sdk="Microsoft.NET.Sdk">\n\n  <PropertyGroup>\n    <TargetFramework>net11.0</TargetFramework>\n  </PropertyGroup>\n\n  <ItemGroup>\n    <PackageReference Include="xunit.runner.visualstudio" Version="3.1.5" />\n  </ItemGroup>\n\n</Project>\n',
    isTestProject: "",
    isTestingPlatformApplication: "",
    vstest: { exit: 0, output: "" },
    mtp: { exit: 1, output: "No test projects were found." },
  },
  {
    project: "TestSdkOnly",
    csproj:
      '<Project Sdk="Microsoft.NET.Sdk">\n\n  <PropertyGroup>\n    <TargetFramework>net11.0</TargetFramework>\n  </PropertyGroup>\n\n  <ItemGroup>\n    <PackageReference Include="Microsoft.NET.Test.Sdk" Version="17.14.1" />\n  </ItemGroup>\n\n</Project>\n',
    isTestProject: "true",
    isTestingPlatformApplication: "",
    vstest: { exit: 0, output: "No test is available" },
    mtp: {
      exit: 1,
      output:
        "global.json defines test runner to be Microsoft.Testing.Platform. All projects must use that test runner.",
    },
  },
  {
    project: "XunitAssertHelper",
    csproj:
      '<Project Sdk="Microsoft.NET.Sdk">\n\n  <PropertyGroup>\n    <TargetFramework>net11.0</TargetFramework>\n  </PropertyGroup>\n\n  <ItemGroup>\n    <PackageReference Include="xunit.assert" Version="2.9.3" />\n  </ItemGroup>\n\n</Project>\n',
    isTestProject: "",
    isTestingPlatformApplication: "",
    vstest: { exit: 0, output: "" },
    mtp: { exit: 1, output: "No test projects were found." },
  },
  {
    project: "XunitHelper",
    csproj:
      '<Project Sdk="Microsoft.NET.Sdk">\n\n  <PropertyGroup>\n    <TargetFramework>net11.0</TargetFramework>\n  </PropertyGroup>\n\n  <ItemGroup>\n    <PackageReference Include="xunit" Version="2.9.3" />\n  </ItemGroup>\n\n</Project>\n',
    isTestProject: "true",
    isTestingPlatformApplication: "",
    vstest: { exit: 1, output: "Test Run Aborted." },
    mtp: {
      exit: 1,
      output:
        "global.json defines test runner to be Microsoft.Testing.Platform. All projects must use that test runner.",
    },
  },
  {
    project: "XunitTests",
    csproj:
      '﻿<Project Sdk="Microsoft.NET.Sdk">\n\n  <PropertyGroup>\n    <TargetFramework>net11.0</TargetFramework>\n    <ImplicitUsings>enable</ImplicitUsings>\n    <Nullable>enable</Nullable>\n    <IsPackable>false</IsPackable>\n  </PropertyGroup>\n\n  <ItemGroup>\n    <PackageReference Include="coverlet.collector" Version="6.0.4" />\n    <PackageReference Include="Microsoft.NET.Test.Sdk" Version="17.14.1" />\n    <PackageReference Include="xunit" Version="2.9.3" />\n    <PackageReference Include="xunit.runner.visualstudio" Version="3.1.5" />\n  </ItemGroup>\n\n  <ItemGroup>\n    <Using Include="Xunit" />\n  </ItemGroup>\n\n  <ItemGroup>\n    <ProjectReference Include="..\\Core\\Core.csproj" />\n  </ItemGroup>\n\n</Project>',
    isTestProject: "true",
    isTestingPlatformApplication: "",
    vstest: { exit: 0, output: "Passed!" },
    mtp: {
      exit: 1,
      output:
        "global.json defines test runner to be Microsoft.Testing.Platform. All projects must use that test runner.",
    },
  },
];

export const EVAL_SLNX =
  '<Solution>\n  <Project Path="Core/Core.csproj" />\n  <Project Path="CoverletOnly/CoverletOnly.csproj" />\n  <Project Path="MarkedOnly/MarkedOnly.csproj" />\n  <Project Path="MSTestHelper/MSTestHelper.csproj" />\n  <Project Path="MSTestMeta/MSTestMeta.csproj" />\n  <Project Path="MSTestTests/MSTestTests.csproj" />\n  <Project Path="MtpRunnerNoExe/MtpRunnerNoExe.csproj" />\n  <Project Path="MtpRunnerOnly/MtpRunnerOnly.csproj" />\n  <Project Path="MtpTests/MtpTests.csproj" />\n  <Project Path="NUnitAdapterOnly/NUnitAdapterOnly.csproj" />\n  <Project Path="NUnitAnalyzersOnly/NUnitAnalyzersOnly.csproj" />\n  <Project Path="NUnitHelper/NUnitHelper.csproj" />\n  <Project Path="NUnitTests/NUnitTests.csproj" />\n  <Project Path="OptedOut/OptedOut.csproj" />\n  <Project Path="OptedOutMSTest/OptedOutMSTest.csproj" />\n  <Project Path="OptedOutMtp/OptedOutMtp.csproj" />\n  <Project Path="OptedOutXunit/OptedOutXunit.csproj" />\n  <Project Path="RunnerOnly/RunnerOnly.csproj" />\n  <Project Path="TestSdkOnly/TestSdkOnly.csproj" />\n  <Project Path="XunitAssertHelper/XunitAssertHelper.csproj" />\n  <Project Path="XunitHelper/XunitHelper.csproj" />\n  <Project Path="XunitTests/XunitTests.csproj" />\n</Solution>\n';

export const EVAL_SLN_LIST =
  "Project(s)\n----------\nCore/Core.csproj\nCoverletOnly/CoverletOnly.csproj\nMarkedOnly/MarkedOnly.csproj\nMSTestHelper/MSTestHelper.csproj\nMSTestMeta/MSTestMeta.csproj\nMSTestTests/MSTestTests.csproj\nMtpRunnerNoExe/MtpRunnerNoExe.csproj\nMtpRunnerOnly/MtpRunnerOnly.csproj\nMtpTests/MtpTests.csproj\nNUnitAdapterOnly/NUnitAdapterOnly.csproj\nNUnitAnalyzersOnly/NUnitAnalyzersOnly.csproj\nNUnitHelper/NUnitHelper.csproj\nNUnitTests/NUnitTests.csproj\nOptedOut/OptedOut.csproj\nOptedOutMSTest/OptedOutMSTest.csproj\nOptedOutMtp/OptedOutMtp.csproj\nOptedOutXunit/OptedOutXunit.csproj\nRunnerOnly/RunnerOnly.csproj\nTestSdkOnly/TestSdkOnly.csproj\nXunitAssertHelper/XunitAssertHelper.csproj\nXunitHelper/XunitHelper.csproj\nXunitTests/XunitTests.csproj\n";

export const PKG_SLNX =
  '<Solution>\n  <Folder Name="/Central/">\n    <Project Path="Central/Lib/Lib.csproj" />\n  </Folder>\n  <Folder Name="/Imported/">\n    <Project Path="Imported/Lib/Lib.csproj" />\n  </Folder>\n  <Project Path="Plain/Plain.csproj" />\n  <Project Path="Wrapped/Wrapped.csproj" />\n</Solution>\n';

export const PKG_SLN_LIST =
  "Project(s)\n----------\nCentral/Lib/Lib.csproj\nImported/Lib/Lib.csproj\nPlain/Plain.csproj\nWrapped/Wrapped.csproj\n";

const PLAIN_LIBRARY =
  '<Project Sdk="Microsoft.NET.Sdk">\n\n  <PropertyGroup>\n    <TargetFramework>net11.0</TargetFramework>\n  </PropertyGroup>\n\n</Project>\n';

const GLOBAL_JSON_RUNNER_MESSAGE =
  "global.json defines test runner to be Microsoft.Testing.Platform. All projects must use that test runner.";

export const PACKAGE_EVALUATION: readonly (Evaluation & {
  files: Record<string, string>;
  package: string;
  addedBy: string;
} & RunnerOutcomes)[] = [
  {
    project: "Central/Lib/Lib.csproj",
    files: {
      "Central/Lib/Lib.csproj": PLAIN_LIBRARY,
      "Central/Directory.Packages.props":
        '<Project>\n  <PropertyGroup>\n    <ManagePackageVersionsCentrally>true</ManagePackageVersionsCentrally>\n  </PropertyGroup>\n  <ItemGroup>\n    <GlobalPackageReference Include="Acme.Quality" Version="1.0.0" />\n  </ItemGroup>\n</Project>\n',
    },
    package: "acme.quality",
    addedBy: "Central/Directory.Packages.props",
    isTestProject: "true",
    isTestingPlatformApplication: "",
    vstest: {
      exit: 1,
      output: "error CS0234: The type or namespace name 'VisualStudio' does not exist in the namespace 'Microsoft'",
    },
    mtp: { exit: 1, output: GLOBAL_JSON_RUNNER_MESSAGE },
  },
  {
    project: "Imported/Lib/Lib.csproj",
    files: {
      "Imported/Lib/Lib.csproj": PLAIN_LIBRARY,
      "Imported/Directory.Build.props":
        '<Project>\n  <ItemGroup>\n    <PackageReference Include="Acme.Quality" Version="1.0.0" />\n  </ItemGroup>\n</Project>\n',
    },
    package: "acme.quality",
    addedBy: "Imported/Directory.Build.props",
    isTestProject: "true",
    isTestingPlatformApplication: "",
    vstest: { exit: 0, output: "No test is available" },
    mtp: { exit: 1, output: GLOBAL_JSON_RUNNER_MESSAGE },
  },
  {
    project: "Plain/Plain.csproj",
    files: {
      "Plain/Plain.csproj":
        '<Project Sdk="Microsoft.NET.Sdk">\n\n  <PropertyGroup>\n    <TargetFramework>net11.0</TargetFramework>\n  </PropertyGroup>\n\n  <ItemGroup>\n    <PackageReference Include="Newtonsoft.Json" Version="13.0.3" />\n  </ItemGroup>\n\n</Project>\n',
    },
    package: "newtonsoft.json",
    addedBy: "Plain/Plain.csproj",
    isTestProject: "",
    isTestingPlatformApplication: "",
    vstest: { exit: 0, output: "" },
    mtp: { exit: 1, output: "No test projects were found." },
  },
  {
    project: "Wrapped/Wrapped.csproj",
    files: {
      "Wrapped/Wrapped.csproj":
        '<Project Sdk="Microsoft.NET.Sdk">\n\n  <PropertyGroup>\n    <TargetFramework>net11.0</TargetFramework>\n  </PropertyGroup>\n\n  <ItemGroup>\n    <PackageReference Include="Acme.Quality" Version="1.0.0" />\n  </ItemGroup>\n\n</Project>\n',
    },
    package: "acme.quality",
    addedBy: "Wrapped/Wrapped.csproj",
    isTestProject: "true",
    isTestingPlatformApplication: "",
    vstest: { exit: 0, output: "No test is available" },
    mtp: { exit: 1, output: GLOBAL_JSON_RUNNER_MESSAGE },
  },
];

export const TRANSITIVE_PROJECTS: Record<string, string> = {
  "A.Tests/A.Tests.csproj":
    '<Project Sdk="Microsoft.NET.Sdk">\n  <PropertyGroup>\n    <TargetFramework>net11.0</TargetFramework>\n    <EnableMSTestRunner>true</EnableMSTestRunner>\n    <OutputType>Exe</OutputType>\n  </PropertyGroup>\n  <ItemGroup>\n    <ProjectReference Include="..\\Core\\Core.csproj" />\n    <ProjectReference Include="..\\Helper\\Helper.csproj" />\n  </ItemGroup>\n</Project>\n',
  "Core.Tests/Core.Tests.csproj":
    '<Project Sdk="Microsoft.NET.Sdk">\n  <PropertyGroup>\n    <TargetFramework>net11.0</TargetFramework>\n  </PropertyGroup>\n  <ItemGroup>\n    <PackageReference Include="MSTest" Version="4.5.2" />\n  </ItemGroup>\n  <ItemGroup>\n    <ProjectReference Include="..\\Core\\Core.csproj" />\n  </ItemGroup>\n</Project>\n',
  "Core/Core.csproj":
    '<Project Sdk="Microsoft.NET.Sdk">\n  <PropertyGroup>\n    <TargetFramework>net11.0</TargetFramework>\n  </PropertyGroup>\n</Project>\n',
  "Helper/Helper.csproj":
    '<Project Sdk="Microsoft.NET.Sdk">\n  <PropertyGroup>\n    <TargetFramework>net11.0</TargetFramework>\n  </PropertyGroup>\n  <ItemGroup>\n    <PackageReference Include="MSTest.TestAdapter" Version="4.5.2" />\n    <PackageReference Include="MSTest.TestFramework" Version="4.5.2" />\n  </ItemGroup>\n</Project>\n',
};

export const TRANSITIVE_MTP_CORE_TESTS =
  '<Project Sdk="Microsoft.NET.Sdk">\n  <PropertyGroup>\n    <TargetFramework>net11.0</TargetFramework>\n    <EnableMSTestRunner>true</EnableMSTestRunner>\n    <OutputType>Exe</OutputType>\n  </PropertyGroup>\n  <ItemGroup>\n    <PackageReference Include="MSTest" Version="4.5.2" />\n  </ItemGroup>\n  <ItemGroup>\n    <ProjectReference Include="..\\Core\\Core.csproj" />\n  </ItemGroup>\n</Project>\n';

export const TRANSITIVE_SLNX =
  '<Solution>\n  <Project Path="A.Tests/A.Tests.csproj" />\n  <Project Path="Core.Tests/Core.Tests.csproj" />\n  <Project Path="Core/Core.csproj" />\n  <Project Path="Helper/Helper.csproj" />\n</Solution>\n';

export const TRANSITIVE_SLN_LIST =
  "Project(s)\n----------\nA.Tests/A.Tests.csproj\nCore.Tests/Core.Tests.csproj\nCore/Core.csproj\nHelper/Helper.csproj\n";

export const TRANSITIVE_EVALUATION: readonly Evaluation[] = [
  { project: "A.Tests/A.Tests.csproj", isTestProject: "", isTestingPlatformApplication: "true" },
  { project: "Core.Tests/Core.Tests.csproj", isTestProject: "true", isTestingPlatformApplication: "false" },
  { project: "Core/Core.csproj", isTestProject: "", isTestingPlatformApplication: "" },
  { project: "Helper/Helper.csproj", isTestProject: "", isTestingPlatformApplication: "false" },
];

export const SOLUTION_ONLY_CSPROJ =
  '<Project Sdk="Microsoft.NET.Sdk">\n  <PropertyGroup>\n    <TargetFramework>net11.0</TargetFramework>\n  </PropertyGroup>\n  <ItemGroup Condition="\'$(BuildingSolutionFile)\' != \'true\'">\n    <Compile Remove="SolutionOnly.cs" />\n  </ItemGroup>\n</Project>\n';

export const SOLUTION_GATE =
  '<Project>\n  <Target Name="SolutionGate" AfterTargets="Build">\n    <Error Text="Directory.Solution.targets gate failed" />\n  </Target>\n</Project>\n';

export const CONFIGURATION_CSPROJ =
  '<Project Sdk="Microsoft.NET.Sdk">\n  <PropertyGroup>\n    <TargetFramework>net11.0</TargetFramework>\n    <Configuration>Release</Configuration>\n  </PropertyGroup>\n</Project>\n';

export const PROJECT_EXTENSION_PROPS =
  "<Project>\n  <PropertyGroup>\n    <Configuration>Release</Configuration>\n    <Platform>x64</Platform>\n  </PropertyGroup>\n</Project>\n";

export const ARTIFACTS_PROPS =
  "<Project>\n  <PropertyGroup>\n    <UseArtifactsOutput>true</UseArtifactsOutput>\n  </PropertyGroup>\n</Project>\n";
