import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, describe, expect, test } from "vitest";
import type { DiffCollection } from "../src/affected/gitDiff.ts";
import { evaluateChangeModel } from "../src/affected/model.ts";
import type { AffectedReceiptBlock, CriticalAcceptanceCase } from "../src/affected/types.ts";
import { run } from "../src/cli.ts";
import type { SupermanConfig } from "../src/config.ts";
import type { ExecHost } from "../src/exec.ts";
import { configTemplate } from "../src/templates/config.ts";
import { cleanAffectedEnv, gitIn } from "./support/affectedEnv.ts";
import { nodeHost } from "./support/execHost.ts";

const dirs: string[] = [];

afterAll(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function writeRepoFile(root: string, rel: string, content: string): void {
  const full = join(root, rel);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, content, "utf8");
}

function makePythonConfig(options: {
  affected?: Record<string, unknown>;
  gates?: Record<string, unknown>;
  paths?: Record<string, unknown>;
}): SupermanConfig {
  const baseConfig = JSON.parse(
    configTemplate({
      appId: 42,
      appSlug: "acme-agent",
      approver: "octo",
      repo: "acme/py-service",
      requiredChecks: [{ workflow: ".github/workflows/superman.yml", job: "gates", app: "github-actions" }],
    }),
  ) as Record<string, unknown>;
  baseConfig.gates = {
    ...(baseConfig.gates as Record<string, unknown>),
    typecheck: ["mypy", "src"],
    test: ["pytest"],
    ...(options.gates ?? {}),
  };
  baseConfig.paths = {
    ...(baseConfig.paths as Record<string, unknown>),
    tests: ["tests/**/test_*.py", "tests/**/*_test.py"],
    ...(options.paths ?? {}),
  };
  baseConfig.affected = {
    enabled: true,
    providers: "auto",
    typecheck: { mode: "verified-projects" },
    global: [],
    links: [],
    globs: [],
    ignore: ["docs/**", ".scratch/**"],
    forceFull: [],
    missWindowPrs: 50,
    missResetAt: null,
    safetyLedgerMaxAgeHours: 48,
    cache: {
      local: true,
      actions: true,
      resetAt: null,
      remote: { url: null, bucketPrefix: "superman", publicKey: null },
    },
    deploy: {},
    ...(options.affected ?? {}),
  };
  return baseConfig as unknown as SupermanConfig;
}

function createPythonFixtureRepo(options: {
  files: Record<string, string>;
  affected?: Record<string, unknown>;
  gates?: Record<string, unknown>;
  paths?: Record<string, unknown>;
}): { cwd: string; baseSha: string } {
  const cwd = mkdtempSync(join(tmpdir(), "superman-py-provider-"));
  dirs.push(cwd);
  gitIn(cwd, "init", "-b", "main");
  const baseConfig = makePythonConfig(options);
  writeRepoFile(cwd, "superman.config.json", `${JSON.stringify(baseConfig, null, 2)}\n`);
  for (const [rel, content] of Object.entries(options.files)) writeRepoFile(cwd, rel, content);
  gitIn(cwd, "add", "-A");
  gitIn(cwd, "commit", "-m", "initial python fixture");
  const baseSha = gitIn(cwd, "rev-parse", "HEAD");
  gitIn(cwd, "checkout", "-b", "ticket/py-19");
  return { cwd, baseSha };
}

async function evaluateTempDirFixture(options: {
  files: Record<string, string>;
  changedFile: string;
  updatedContent?: string;
  affected?: Record<string, unknown>;
  gates?: Record<string, unknown>;
  paths?: Record<string, unknown>;
  criticalCases?: readonly Omit<CriticalAcceptanceCase, "reason">[];
}): Promise<AffectedReceiptBlock> {
  const root = mkdtempSync(join(tmpdir(), "superman-py-dir-"));
  dirs.push(root);
  const config = makePythonConfig(options);
  writeRepoFile(root, "superman.config.json", `${JSON.stringify(config, null, 2)}\n`);
  for (const [rel, content] of Object.entries(options.files)) writeRepoFile(root, rel, content);
  const baseFiles = ["superman.config.json", ...Object.keys(options.files)];
  const baseSnapshot = { ...options.files };
  if (options.updatedContent !== undefined) writeRepoFile(root, options.changedFile, options.updatedContent);
  const candidateFiles = [...new Set([...baseFiles, options.changedFile])];
  const baseRev = "1".repeat(40);
  const headRev = "2".repeat(40);
  const readDisk = (path: string): string | undefined => {
    const full = join(root, path);
    return existsSync(full) ? readFileSync(full, "utf8") : undefined;
  };
  const diff: DiffCollection = {
    base: baseRev,
    head: headRev,
    testedMergeSha: headRev,
    evaluatedSha: headRev,
    branch: "ticket/py-19",
    baseBranchPush: false,
    staged: false,
    changedFiles: [{ path: options.changedFile, status: "M" }],
    baseFiles,
    candidateFiles,
    evaluatedFiles: candidateFiles,
    snapshotHash: `sha256-${"a".repeat(64)}`,
    readContent: async (path: string) => readDisk(path),
    readBlob: async (rev: string, path: string) => (rev === baseRev ? baseSnapshot[path] : readDisk(path)),
  };
  return evaluateChangeModel({ root, config, diff, criticalCases: options.criticalCases });
}

async function runAffectedJson(
  cwd: string,
  baseSha: string,
  host: ExecHost = nodeHost(),
): Promise<AffectedReceiptBlock> {
  const res = await run(["affected", "--base", baseSha, "--json"], {
    cwd,
    host,
    env: cleanAffectedEnv(),
  });
  expect(res.code, res.stderr).toBe(0);
  return JSON.parse(res.stdout) as AffectedReceiptBlock;
}

describe("Python provider — static import narrowing, miss fixture, and detection (AC 1)", () => {
  test("pkg/a.py <- pkg/b.py <- tests/test_b.py selects only tests/test_b.py, and removing the edge changes selection", async () => {
    const withEdge = createPythonFixtureRepo({
      files: {
        "pyproject.toml": '[project]\nname = "demo"\nversion = "0.1.0"\n',
        "pkg/__init__.py": "",
        "pkg/a.py": "def value():\n    return 1\n",
        "pkg/b.py": "from pkg import a\n\ndef compute():\n    return a.value() + 1\n",
        "tests/test_b.py": "from pkg.b import compute\n\ndef test_compute():\n    assert compute() == 2\n",
        "tests/test_other.py": "def test_other():\n    assert True\n",
      },
    });

    writeRepoFile(withEdge.cwd, "pkg/a.py", "def value():\n    return 2\n");
    gitIn(withEdge.cwd, "add", "pkg/a.py");
    gitIn(withEdge.cwd, "commit", "-m", "change pkg/a.py");

    const model = await runAffectedJson(withEdge.cwd, withEdge.baseSha);
    expect(model.mode).toBe("affected");
    expect(model.forceFull).toBeNull();
    expect(model.providers.map((p: { id: string }) => p.id)).toContain("python");
    expect(model.targets.map((t: { id: string }) => t.id)).toEqual(["python:tests/test_b.py"]);
    expect(model.targets[0]?.commands.test).toEqual(["pytest", "tests/test_b.py"]);
    expect(model.targets[0]?.commands.typecheck).toBeUndefined();
    expect(model.targets[0]?.reasons.some((r: string) => r.includes("pkg/a.py") && r.includes("pkg/b.py"))).toBe(true);

    // Miss fixture (spec Testing Decisions): removing the expected import edge from pkg/b.py changes selection!
    writeRepoFile(withEdge.cwd, "pkg/b.py", "def compute():\n    return 2\n");
    gitIn(withEdge.cwd, "add", "pkg/b.py");
    gitIn(withEdge.cwd, "commit", "-m", "remove import edge from pkg/b.py");
    const baseWithoutEdge = gitIn(withEdge.cwd, "rev-parse", "HEAD");
    writeRepoFile(withEdge.cwd, "pkg/a.py", "def value():\n    return 3\n");
    gitIn(withEdge.cwd, "add", "pkg/a.py");
    gitIn(withEdge.cwd, "commit", "-m", "change pkg/a.py without edge");

    const missModel = await runAffectedJson(withEdge.cwd, baseWithoutEdge);
    expect(missModel.targets.map((t: { id: string }) => t.id)).toEqual([]);
    // Ticket 12 B2 invariant: a non-ignored changed input with no covering test target forces full.
    expect(missModel.mode).toBe("full");
    expect(missModel.forceFull?.group).toBe("unknown-ownership");
    expect(missModel.forceFull?.file).toBe("pkg/a.py");
    expect(missModel.forceFull?.reason).toContain("no test target covers changed input: pkg/a.py");
  });

  test("auto-detects setup.cfg and pytest.ini as well as staged mode (--staged)", async () => {
    const setupModel = await evaluateTempDirFixture({
      files: {
        "setup.cfg": "[tool:pytest]\ntestpaths = tests\n",
        "pkg/__init__.py": "",
        "pkg/mod.py": "X = 1\n",
        "tests/test_mod.py": "import pkg.mod\n",
        "tests/mod_check.py": "import pkg.mod\n",
      },
      changedFile: "pkg/mod.py",
      updatedContent: "X = 2\n",
    });
    expect(setupModel.mode).toBe("affected");
    expect(setupModel.providers.map((p: { id: string }) => p.id)).toContain("python");
    expect(setupModel.targets.map((t: { id: string }) => t.id)).toEqual(["python:tests/test_mod.py"]);

    const fixture = createPythonFixtureRepo({
      files: {
        "pytest.ini": "[pytest]\npython_files = test_*.py *_check.py\n",
        "pkg/__init__.py": "",
        "pkg/mod.py": "X = 1\n",
        "tests/test_mod.py": "import pkg.mod\n",
        "tests/mod_check.py": "import pkg.mod\n",
      },
    });
    writeRepoFile(fixture.cwd, "pkg/mod.py", "X = 2\n");
    gitIn(fixture.cwd, "add", "pkg/mod.py");

    // Check --staged before committing!
    const stagedRes = await run(["affected", "--staged", "--json"], {
      cwd: fixture.cwd,
      host: nodeHost(),
      env: cleanAffectedEnv(),
    });
    expect(stagedRes.code, stagedRes.stderr).toBe(0);
    const stagedModel = JSON.parse(stagedRes.stdout) as AffectedReceiptBlock;
    expect(stagedModel.mode).toBe("affected");
    expect(stagedModel.head).toBe("STAGED");
    expect(stagedModel.providers.map((p: { id: string }) => p.id)).toContain("python");
    expect(stagedModel.targets.map((t: { id: string }) => t.id)).toEqual([
      "python:tests/mod_check.py",
      "python:tests/test_mod.py",
    ]);
  });
});

describe("Python provider — relative imports, src/ layout, conftest.py, __init__.py, and deletions (AC 2)", () => {
  test("resolves relative imports and src/ layout while ignoring fake imports in comments and strings", async () => {
    const model = await evaluateTempDirFixture({
      files: {
        "pyproject.toml": '[project]\nname = "src-demo"\nversion = "0.1.0"\n',
        "src/pkg/__init__.py": "from .core import answer\n",
        "src/pkg/core.py": "def answer():\n    return 42\n",
        "src/pkg/sub/__init__.py": "",
        "src/pkg/sub/leaf.py": "from .. import core\n\ndef read_leaf():\n    return core.answer()\n",
        "src/pkg/sub/bridge.py":
          "from . import (\n    leaf as lf,\n)\n\ndef read_bridge():\n    return lf.read_leaf()\n",
        "tests/test_bridge.py":
          "from pkg.sub.bridge import read_bridge\n\ndef test_bridge():\n    assert read_bridge() == 42\n",
        "tests/test_reexport.py": "from pkg import answer\n\ndef test_reexport():\n    assert answer() == 42\n",
        "tests/test_decoy.py":
          '# from pkg.core import answer\nDOC = """\nfrom pkg import core\nimportlib.import_module(name)\n"""\nRAW = r"import pkg.core\\\\"\nFSTR = f"from pkg.core import answer"\n\ndef test_decoy():\n    assert DOC and RAW and FSTR\n',
      },
      changedFile: "src/pkg/core.py",
      updatedContent: "def answer():\n    return 43\n",
    });
    expect(model.mode).toBe("affected");
    expect(model.targets.map((t: { id: string }) => t.id)).toEqual([
      "python:tests/test_bridge.py",
      "python:tests/test_reexport.py",
    ]);
  });

  test("conftest.py changes broaden to all descendant tests and root conftest.py broadens to all tests", async () => {
    const files: Record<string, string> = {
      "pyproject.toml": '[project]\nname = "conftest-demo"\nversion = "0.1.0"\n',
      "conftest.py": "ROOT_VAL = 1\n",
      "tests/unit/conftest.py": "from pkg import fixture_helper\n\nUNIT_VAL = fixture_helper.VAL\n",
      "pkg/__init__.py": "",
      "pkg/fixture_helper.py": "VAL = 1\n",
      "tests/unit/test_a.py": "def test_a():\n    assert True\n",
      "tests/unit/deep/test_deep.py": "def test_deep():\n    assert True\n",
      "tests/integration/test_int.py": "def test_int():\n    assert True\n",
    };

    // 1. Editing tests/unit/conftest.py affects tests/unit/** only, not tests/integration/**
    const unitModel = await evaluateTempDirFixture({
      files,
      changedFile: "tests/unit/conftest.py",
      updatedContent: "from pkg import fixture_helper\n\nUNIT_VAL = fixture_helper.VAL + 1\n",
    });
    expect(unitModel.mode).toBe("affected");
    expect(unitModel.targets.map((t: { id: string }) => t.id)).toEqual([
      "python:tests/unit/deep/test_deep.py",
      "python:tests/unit/test_a.py",
    ]);
    expect(unitModel.targets[0]?.reasons.some((r: string) => r.includes("conftest"))).toBe(true);

    // 2. Editing pkg/fixture_helper.py (imported by tests/unit/conftest.py) affects tests/unit/** only
    const helperModel = await evaluateTempDirFixture({
      files,
      changedFile: "pkg/fixture_helper.py",
      updatedContent: "VAL = 2\n",
    });
    expect(helperModel.mode).toBe("affected");
    expect(helperModel.targets.map((t: { id: string }) => t.id)).toEqual([
      "python:tests/unit/deep/test_deep.py",
      "python:tests/unit/test_a.py",
    ]);

    // 3. Editing root conftest.py affects EVERY test in the repo
    const rootModel = await evaluateTempDirFixture({
      files,
      changedFile: "conftest.py",
      updatedContent: "ROOT_VAL = 2\n",
    });
    expect(rootModel.mode).toBe("affected");
    expect(rootModel.targets.map((t: { id: string }) => t.id)).toEqual([
      "python:tests/integration/test_int.py",
      "python:tests/unit/deep/test_deep.py",
      "python:tests/unit/test_a.py",
    ]);
  });

  test("deleting or renaming a Python module selects surviving tests from the base import graph", async () => {
    const fixture = createPythonFixtureRepo({
      files: {
        "pyproject.toml": '[project]\nname = "del-demo"\nversion = "0.1.0"\n',
        "pkg/__init__.py": "",
        "pkg/legacy.py": "def old_fn():\n    return 'legacy-payload-for-rename-test-12345'\n",
        "pkg/moved.py": "def moved_fn():\n    return 'moved-payload-for-rename-detection-67890'\n",
        "tests/test_legacy.py": "from pkg.legacy import old_fn\n\ndef test_legacy():\n    assert old_fn()\n",
        "tests/test_moved.py": "from pkg.moved import moved_fn\n\ndef test_moved():\n    assert moved_fn()\n",
        "tests/test_untouched.py": "def test_untouched():\n    assert True\n",
      },
    });

    unlinkSync(join(fixture.cwd, "pkg/legacy.py"));
    writeRepoFile(fixture.cwd, "tests/test_legacy.py", "def test_legacy():\n    assert True\n");
    renameSync(join(fixture.cwd, "pkg/moved.py"), join(fixture.cwd, "pkg/relocated.py"));
    writeRepoFile(
      fixture.cwd,
      "tests/test_moved.py",
      "from pkg.relocated import moved_fn\n\ndef test_moved():\n    assert moved_fn()\n",
    );
    gitIn(fixture.cwd, "add", "-A");
    gitIn(fixture.cwd, "commit", "-m", "delete legacy and rename moved");

    const model = await runAffectedJson(fixture.cwd, fixture.baseSha);
    expect(model.mode).toBe("affected");
    expect(model.targets.map((t: { id: string }) => t.id)).toEqual([
      "python:tests/test_legacy.py",
      "python:tests/test_moved.py",
    ]);
    expect(
      model.targets
        .find((t: { id: string }) => t.id === "python:tests/test_legacy.py")
        ?.reasons.some((r: string) => r.includes("deleted")),
    ).toBe(true);
  });
});

describe("Python provider — conservative fail-closed rules and critical acceptance (AC 3)", () => {
  test("non-literal importlib.import_module(name) selects ALL required targets including tests outside conventional package naming, with explicit reason", async () => {
    const model = await evaluateTempDirFixture({
      files: {
        "pyproject.toml": '[project]\nname = "dyn-demo"\nversion = "0.1.0"\n',
        "pkg/__init__.py": "",
        "pkg/a.py": "VAL = 1\n",
        "pkg/loader.py": "import importlib\n\ndef load(name):\n    return importlib.import_module(name)\n",
        "tests/test_a.py": "from pkg import a\n\ndef test_a():\n    assert a.VAL == 1\n",
        "outside_checks/test_nonconventional.py": "def test_outside():\n    assert True\n",
      },
      changedFile: "pkg/a.py",
      updatedContent: "VAL = 2\n",
    });
    expect(model.mode).toBe("full");
    expect(model.forceFull?.group).toBe("unknown-ownership");
    expect(model.forceFull?.provider).toBe("python");
    expect(model.forceFull?.reason).toContain("importlib.import_module");
    expect(model.forceFull?.reason).toContain("pkg/loader.py");
    expect(model.targets.map((t: { id: string }) => t.id)).toEqual([
      "python:outside_checks/test_nonconventional.py",
      "python:tests/test_a.py",
    ]);
    expect(
      model.targets[0]?.reasons.some(
        (r: string) => r.includes("importlib.import_module") && r.includes("pkg/loader.py"),
      ),
    ).toBe(true);
  });

  test("critical acceptance cases remain fresh outside Python provider narrowing (§5.7)", async () => {
    const model = await evaluateTempDirFixture({
      files: {
        "pyproject.toml": '[project]\nname = "crit-demo"\nversion = "0.1.0"\n',
        "pkg/__init__.py": "",
        "pkg/a.py": "X = 1\n",
        "tests/test_a.py": "import pkg.a\n",
        "tests/test_b.py": "def test_b():\n    assert True\n",
      },
      changedFile: "pkg/a.py",
      updatedContent: "X = 2\n",
      criticalCases: [
        { id: "crit-python-auth", module: "pkg/auth.py", case: "tests/test_auth_critical.py", runner: "vitest" },
      ],
    });
    expect(model.mode).toBe("affected");
    expect(model.targets.map((t: { id: string }) => t.id)).toEqual(["python:tests/test_a.py"]);
    expect(model.criticalAcceptance).toEqual({
      outsideOrdinarySelection: true,
      cacheReuseAllowed: false,
      policyProtected: true,
      cases: [
        {
          id: "crit-python-auth",
          module: "pkg/auth.py",
          case: "tests/test_auth_critical.py",
          runner: "vitest",
          reason: "owner-governed critical acceptance runs fresh outside ordinary selection",
        },
      ],
    });
  });
});

describe("Python provider — force-full triggers (AC 4)", () => {
  test.each([
    [
      "pyproject.toml",
      "root-build",
      '[project]\nname = "demo"\nversion = "0.1.0"\n',
      '[project]\nname = "demo"\nversion = "0.2.0"\n',
    ],
    ["setup.cfg", "root-build", "[metadata]\nname = demo\n", "[metadata]\nname = demo2\n"],
    [
      "setup.py",
      "root-build",
      "from setuptools import setup\nsetup(name='demo')\n",
      "from setuptools import setup\nsetup(name='demo2')\n",
    ],
    ["pytest.ini", "root-build", "[pytest]\ntestpaths = tests\n", "[pytest]\ntestpaths = tests\naddopts = -q\n"],
    ["tox.ini", "root-build", "[pytest]\ntestpaths = tests\n", "[pytest]\ntestpaths = unit\n"],
    ["uv.lock", "lock-toolchain", "version = 1\n", "version = 2\n"],
    ["poetry.lock", "lock-toolchain", "package = []\n", "package = [{}]\n"],
    ["requirements.txt", "lock-toolchain", "pytest==8.3.0\n", "pytest==8.3.1\n"],
    ["requirements-dev.txt", "lock-toolchain", "mypy==1.11.0\n", "mypy==1.12.0\n"],
    ["Pipfile.lock", "lock-toolchain", '{"_meta": {}}\n', '{"_meta": {"v": 2}}\n'],
    ["pdm.lock", "lock-toolchain", "metadata = {}\n", "metadata = {v = 2}\n"],
    [".python-version", "lock-toolchain", "3.12.0\n", "3.12.1\n"],
  ] as const)(
    "changing %s forces full under group %s",
    async (file: string, expectedGroup: string, before: string, after: string) => {
      const model = await evaluateTempDirFixture({
        files: {
          "pyproject.toml": '[project]\nname = "demo"\nversion = "0.1.0"\n',
          [file]: before,
          "pkg/__init__.py": "",
          "pkg/a.py": "X = 1\n",
          "tests/test_a.py": "import pkg.a\n",
        },
        changedFile: file,
        updatedContent: after,
      });
      expect(model.mode).toBe("full");
      expect(model.forceFull?.group).toBe(expectedGroup);
      expect(model.forceFull?.file).toBe(file);
    },
  );
});

describe("Python provider — zero spawned Python programs and typecheck project contract (AC 5 & AC 6)", () => {
  test("never spawns Python subprocesses; unavailable typecheck graph falls back to full configured checker without claiming static imports prove typecheck scope", async () => {
    const fixture = createPythonFixtureRepo({
      gates: {
        test: ["uv", "run", "pytest"],
        typecheck: ["mypy", "src"],
      },
      files: {
        "pyproject.toml": '[project]\nname = "tc-fallback"\nversion = "0.1.0"\n',
        "src/pkg/__init__.py": "",
        "src/pkg/a.py": "def fn(x: int) -> int:\n    return x + 1\n",
        "tests/test_a.py": "from pkg.a import fn\n\ndef test_fn():\n    assert fn(1) == 2\n",
        "tests/test_b.py": "def test_b():\n    assert True\n",
      },
    });
    writeRepoFile(fixture.cwd, "src/pkg/a.py", "def fn(x: int) -> int:\n    return x + 2\n");
    gitIn(fixture.cwd, "add", "src/pkg/a.py");
    gitIn(fixture.cwd, "commit", "-m", "edit src/pkg/a.py");

    const spawnedPrograms: string[] = [];
    const baseHost = nodeHost();
    const spyingHost: ExecHost = {
      ...baseHost,
      Command: class {
        private readonly inner: InstanceType<ExecHost["Command"]>;
        constructor(program: string, opts: ConstructorParameters<ExecHost["Command"]>[1]) {
          spawnedPrograms.push(program);
          this.inner = new baseHost.Command(program, opts);
        }
        spawn() {
          return this.inner.spawn();
        }
      } as unknown as ExecHost["Command"],
    };

    const model = await runAffectedJson(fixture.cwd, fixture.baseSha, spyingHost);
    expect(spawnedPrograms.length).toBeGreaterThan(0);
    expect(spawnedPrograms.every((p: string) => p === "git")).toBe(true);

    expect(model.mode).toBe("affected");
    expect(model.targets.map((t: { id: string }) => t.id)).toEqual(["python:tests/test_a.py"]);
    expect(model.targets[0]?.commands.test).toEqual(["uv", "run", "pytest", "tests/test_a.py"]);
    expect(model.targets[0]?.commands.typecheck).toBeUndefined();
    expect(model.targets[0]?.identities.typecheck).toBeUndefined();
    expect(model.typecheckFallback).not.toBeNull();
    expect(model.typecheckFallback?.command).toEqual(["mypy", "src"]);
    expect(model.typecheckFallback?.reason).toContain("typecheck");
  });

  test("configured project graph never earns Python typecheck scope from the static import graph: reverse dependents still select, missing evidence falls back to the full configured checker", async () => {
    const model = await evaluateTempDirFixture({
      gates: {
        test: ["pytest"],
        typecheck: ["mypy", "packages"],
      },
      affected: {
        providers: "auto",
        typecheck: {
          mode: "verified-projects",
          projects: [
            {
              id: "py-core",
              root: "packages/core",
              match: ["packages/core/**"],
              command: ["mypy", "packages/core"],
            },
            {
              id: "py-app",
              root: "packages/app",
              match: ["packages/app/**"],
              references: ["py-core"],
              command: ["mypy", "packages/app"],
            },
          ],
        },
      },
      files: {
        "pyproject.toml": '[tool.pytest.ini_options]\npythonpath = ["packages/core", "packages/app"]\n',
        "packages/core/corelib/__init__.py": "",
        "packages/core/corelib/math.py": "def add(a: int, b: int) -> int:\n    return a + b\n",
        "packages/core/tests/test_math.py":
          "from corelib.math import add\n\ndef test_add():\n    assert add(1, 2) == 3\n",
        "packages/app/applib/__init__.py": "",
        "packages/app/applib/service.py": "from corelib.math import add\n\ndef total() -> int:\n    return add(2, 3)\n",
        "packages/app/tests/test_service.py":
          "from applib.service import total\n\ndef test_total():\n    assert total() == 5\n",
        "packages/app/tests/test_unrelated.py": "def test_unrelated():\n    assert True\n",
      },
      changedFile: "packages/core/corelib/math.py",
      updatedContent: "def add(a: int, b: int) -> int:\n    return a + b + 0\n",
    });
    expect(model.mode).toBe("affected");
    // The declared project graph is TypeScript compiler evidence (`compilerProjects.ts`); a pure-Python repo cannot
    // prove it, so §5.7 requires the full configured checker instead of a narrowed project typecheck.
    expect(model.typecheckFallback).not.toBeNull();
    expect(model.typecheckFallback?.command).toEqual(["mypy", "packages"]);
    expect(model.typecheckFallback?.reason).toContain("does not prove a typecheck project");
    expect(model.targets.map((t: { id: string }) => t.id)).toEqual([
      "python:packages/app/tests/test_service.py",
      "python:packages/core/tests/test_math.py",
    ]);
    expect(model.targets.every((t: { commands: { typecheck?: string[] } }) => t.commands.typecheck === undefined)).toBe(
      true,
    );

    // Missing project reference evidence falls back to full configured checker
    const brokenModel = await evaluateTempDirFixture({
      gates: {
        test: ["pytest"],
        typecheck: ["mypy", "packages"],
      },
      affected: {
        providers: "auto",
        typecheck: {
          mode: "verified-projects",
          projects: [
            {
              id: "py-app",
              root: "packages/app",
              match: ["packages/app/**"],
              references: ["missing-py-core"],
              command: ["mypy", "packages/app"],
            },
          ],
        },
      },
      files: {
        "pyproject.toml": '[project]\nname = "broken-tc"\nversion = "0.1.0"\n',
        "packages/app/mod.py": "X = 1\n",
        "packages/app/test_mod.py": "import packages.app.mod\n",
      },
      changedFile: "packages/app/mod.py",
      updatedContent: "X = 2\n",
    });
    expect(brokenModel.mode).toBe("affected");
    expect(brokenModel.typecheckFallback).not.toBeNull();
    expect(brokenModel.typecheckFallback?.command).toEqual(["mypy", "packages"]);
    expect(brokenModel.typecheckFallback?.reason).toContain("does not prove a typecheck project");
  });
});

describe("Python provider — adversarial soundness and fail-closed regressions", () => {
  test("diverged baseSha vs headSha reads real base blobs instead of reusing stale candidate blobs", async () => {
    const fixture = createPythonFixtureRepo({
      files: {
        "pyproject.toml": '[project]\nname = "diverged"\nversion = "0.1.0"\n',
        "pkg/__init__.py": "",
        "pkg/a.py": "VAL = 1\n",
        "pkg/b.py": "VAL = 2\n",
        "tests/test_b.py": "import pkg.b\n\ndef test_b():\n    assert pkg.b.VAL > 0\n",
      },
    });
    // Create feature branch from merge-base, then advance main (baseSha) so pkg/b.py imports pkg.a
    gitIn(fixture.cwd, "checkout", "-b", "feature/edit-a");
    writeRepoFile(fixture.cwd, "pkg/a.py", "VAL = 99\n");
    gitIn(fixture.cwd, "add", "pkg/a.py");
    gitIn(fixture.cwd, "commit", "-m", "branch modifies pkg/a.py");
    const headSha = gitIn(fixture.cwd, "rev-parse", "HEAD");

    gitIn(fixture.cwd, "checkout", "main");
    writeRepoFile(fixture.cwd, "pkg/b.py", "import pkg.a\nVAL = pkg.a.VAL + 1\n");
    gitIn(fixture.cwd, "add", "pkg/b.py");
    gitIn(fixture.cwd, "commit", "-m", "main links pkg/b.py -> pkg/a.py");
    const divergedBaseSha = gitIn(fixture.cwd, "rev-parse", "HEAD");

    gitIn(fixture.cwd, "checkout", "feature/edit-a");
    const model = await runAffectedJson(fixture.cwd, divergedBaseSha);
    expect(model.head).toBe(headSha);
    expect(model.mode).toBe("affected");
    expect(model.targets.map((t: { id: string }) => t.id)).toEqual(["python:tests/test_b.py"]);
  });

  test("package __init__.py takes precedence over module .py matching real Python FileFinder", async () => {
    const model = await evaluateTempDirFixture({
      files: {
        "pyproject.toml": '[project]\nname = "pkg-precedence"\nversion = "0.1.0"\n',
        "pkg/__init__.py": "",
        "pkg/a.py": "KIND = 'module'\n",
        "pkg/a/__init__.py": "KIND = 'package'\n",
        "tests/test_a.py": "import pkg.a\n\ndef test_a():\n    assert pkg.a.KIND == 'package'\n",
      },
      changedFile: "pkg/a/__init__.py",
      updatedContent: "KIND = 'package-v2'\n",
    });
    expect(model.mode).toBe("affected");
    expect(model.targets.map((t: { id: string }) => t.id)).toEqual(["python:tests/test_a.py"]);
  });

  test("resolves transitive test-dir helpers, enclosing test __init__.py, slash python_files, and declared pythonpath order", async () => {
    const files: Record<string, string> = {
      "pyproject.toml": '[tool.pytest]\npythonpath = ["a", "bb"]\npython_files = ["test_*.py", "checks/spec_*.py"]\n',
      "a/pkg.py": "V = 'a'\n",
      "bb/pkg.py": "V = 'bb'\n",
      "tests/conftest.py": "SHARED = 1\n",
      "tests/helper_a.py": "import helper_b\nH = helper_b.V\n",
      "tests/helper_b.py": "V = 1\n",
      "tests/shared_helper.py": "S = 1\n",
      "tests/test_api.py": "import helper_a\nimport pkg\n",
      "tests/unit/test_u.py": "import shared_helper\n",
      "pkg_tests/__init__.py": "INIT_FLAG = 1\n",
      "pkg_tests/test_pkg_init.py": "def test_ok():\n    assert True\n",
      "checks/spec_slash.py": "import pkg\n",
    };
    // (a) transitive helper_b -> helper_a -> test_api.py
    const mHelper = await evaluateTempDirFixture({
      files,
      changedFile: "tests/helper_b.py",
      updatedContent: "V = 2\n",
    });
    expect(mHelper.mode).toBe("affected");
    expect(mHelper.targets.map((t: { id: string }) => t.id)).toEqual(["python:tests/test_api.py"]);

    // (a2) nested unit test importing parent conftest-dir helper
    const mShared = await evaluateTempDirFixture({
      files,
      changedFile: "tests/shared_helper.py",
      updatedContent: "S = 2\n",
    });
    expect(mShared.mode).toBe("affected");
    expect(mShared.targets.map((t: { id: string }) => t.id)).toEqual(["python:tests/unit/test_u.py"]);

    // (b) enclosing __init__.py of packaged test file
    const mInit = await evaluateTempDirFixture({
      files,
      changedFile: "pkg_tests/__init__.py",
      updatedContent: "INIT_FLAG = 2\n",
    });
    expect(mInit.mode).toBe("affected");
    expect(mInit.targets.map((t: { id: string }) => t.id)).toEqual(["python:pkg_tests/test_pkg_init.py"]);

    // (c) & (d) slash-containing python_files AND declared pythonpath order ["a", "bb"] -> a/pkg.py wins
    const mOrder = await evaluateTempDirFixture({
      files,
      changedFile: "a/pkg.py",
      updatedContent: "V = 'a-v2'\n",
    });
    expect(mOrder.mode).toBe("affected");
    expect(mOrder.targets.map((t: { id: string }) => t.id)).toEqual([
      "python:checks/spec_slash.py",
      "python:tests/test_api.py",
    ]);
  });

  test("handles f-string alias start without crashing, rejects escaped import_module/importorskip, and validates gates.test flags", async () => {
    const mSafe = await evaluateTempDirFixture({
      files: {
        "pyproject.toml": '[project]\nname = "fstr-safe"\nversion = "0.1.0"\n',
        "pkg/__init__.py": "",
        "pkg/a.py": 'from sys import path as p\nLABEL = f"{p[0]}"\n',
        "tests/test_a.py": 'import pytest\nmod = pytest.importorskip("pkg.a")\n',
        "tests/test_other.py": "def test_other():\n    assert True\n",
      },
      changedFile: "pkg/a.py",
      updatedContent: 'from sys import path as p\nLABEL = f"{p[0]}-v2"\n',
    });
    expect(mSafe.mode).toBe("affected");
    expect(mSafe.targets.map((t: { id: string }) => t.id)).toEqual(["python:tests/test_a.py"]);

    const mGates = await evaluateTempDirFixture({
      gates: { test: ["pytest", "--doctest-modules"] },
      files: {
        "pyproject.toml": '[project]\nname = "gates-fail"\nversion = "0.1.0"\n',
        "pkg/__init__.py": "",
        "pkg/a.py": "X = 1\n",
        "tests/test_a.py": "import pkg.a\n",
      },
      changedFile: "pkg/a.py",
      updatedContent: "X = 2\n",
    });
    expect(mGates.mode).toBe("full");
    expect(mGates.forceFull?.reason).toContain("--doctest-modules");
  });

  test("B1: catches format-spec, PEP 701 comment, and backslash-escape f-string bypasses while allowing valid format specs", async () => {
    for (const [label, body] of [
      ["format-spec nested expr", 'X = f"{255:#{len(str(__import__(name)))}x}"\n'],
      ["PEP 701 # } comment", 'X = f"""{\n    1  # }\n    + __import__(name)\n}"""\n'],
      ["PEP 701 # { comment", 'X = f"""{\n    1  # {\n    + __import__(name)\n}"""\n'],
      ["backslash escape in inner string", `X = f"{'a\\\\' + str(__import__(name)) + '\\''}"\n`],
    ] as const) {
      const m = await evaluateTempDirFixture({
        files: {
          "pyproject.toml": '[project]\nname = "b1-repro"\nversion = "0.1.0"\n',
          "pkg/__init__.py": "",
          "pkg/a.py": "V = 1\n",
          "pkg/trick.py": body,
          "tests/test_a.py": "import pkg.a\n",
          "tests/test_other.py": "def test_o(): pass\n",
        },
        changedFile: "pkg/a.py",
        updatedContent: "V = 2\n",
      });
      expect(m.mode, label).toBe("full");
      expect(m.forceFull?.group, label).toBe("unknown-ownership");
      expect(m.forceFull?.reason, label).toContain("__import__");
      expect(
        m.targets.map((t: { id: string }) => t.id),
        label,
      ).toEqual(["python:tests/test_a.py", "python:tests/test_other.py"]);
    }

    const mValidSpec = await evaluateTempDirFixture({
      files: {
        "pyproject.toml": '[project]\nname = "b1-valid"\nversion = "0.1.0"\n',
        "pkg/__init__.py": "",
        "pkg/a.py": 'LABEL = f"{1:\'<10}"\n',
        "tests/test_a.py": "import pkg.a\n",
        "tests/test_other.py": "def test_o(): pass\n",
      },
      changedFile: "pkg/a.py",
      updatedContent: 'LABEL = f"{2:\'<10}"\n',
    });
    expect(mValidSpec.mode).toBe("affected");
    expect(mValidSpec.targets.map((t: { id: string }) => t.id)).toEqual(["python:tests/test_a.py"]);
  });

  test("B2: python_files honors pytest fnmatch_ex character classes and suffix slash matching", async () => {
    const m = await evaluateTempDirFixture({
      files: {
        "pyproject.toml": '[tool.pytest.ini_options]\npython_files = ["check_[0-9]*.py", "unit/check_*.py"]\n',
        "pkg/__init__.py": "",
        "pkg/a.py": "V = 1\n",
        "tests/check_1a.py": "import pkg.a\n",
        "tests/check_alpha.py": "import pkg.a\n",
        "packages/app/unit/check_a.py": "import pkg.a\n",
        "packages/app/myunit/check_a.py": "import pkg.a\n",
      },
      changedFile: "pkg/a.py",
      updatedContent: "V = 2\n",
    });
    expect(m.mode).toBe("affected");
    expect(m.targets.map((t: { id: string }) => t.id)).toEqual([
      "python:packages/app/unit/check_a.py",
      "python:tests/check_1a.py",
    ]);
  });

  test("B3: TOML dotted keys, quoted keys, and parent inline tables are handled soundly", async () => {
    for (const [label, pyproject] of [
      ["dotted pytest addopts", '[tool]\npytest.ini_options.addopts = "--doctest-modules"\n'],
      ["dotted entry-points pytest11", '[project]\nentry-points.pytest11.myplug = "pkg.plug"\n'],
      ["quoted addopts key", '[tool.pytest.ini_options]\n"addopts" = "--doctest-modules"\n'],
      ["parent inline tool.pytest", '[tool]\npytest = { ini_options = { addopts = "--doctest-modules" } }\n'],
      ["parent inline project.entry-points", '[project]\nentry-points = { pytest11 = { p = "pkg.p" } }\n'],
      ["parent inline setuptools.packages", '[tool.setuptools]\npackages = { find = { where = ["src"] } }\n'],
    ] as const) {
      const m = await evaluateTempDirFixture({
        files: {
          "pyproject.toml": pyproject,
          "pkg/a.py": "V = 1\n",
          "tests/test_a.py": "import pkg.a\n",
        },
        changedFile: "pkg/a.py",
        updatedContent: "V = 2\n",
      });
      expect(m.mode, label).toBe("full");
      expect(m.forceFull?.provider, label).toBe("python");
    }

    const dottedSetuptools = await evaluateTempDirFixture({
      files: {
        "pyproject.toml":
          '[tool.setuptools]\npackages.find.where = ["custom_src"]\n[tool.pytest.ini_options]\n"python_files" = ["spec_*.py"]\n',
        "custom_src/pkg/__init__.py": "",
        "custom_src/pkg/a.py": "V = 1\n",
        "tests/spec_a.py": "import pkg.a\n",
      },
      changedFile: "custom_src/pkg/a.py",
      updatedContent: "V = 2\n",
    });
    expect(dottedSetuptools.mode).toBe("affected");
    expect(dottedSetuptools.targets.map((t: { id: string }) => t.id)).toEqual(["python:tests/spec_a.py"]);
  });

  test("B4: INI colons, setup.cfg case-folding, interpolation, shlex addopts, bundled short flags, and .pytest.ini/pytest.toml/.pytest.toml", async () => {
    for (const [label, extraFiles] of [
      ["pytest.ini colon addopts", { "pytest.ini": "[pytest]\naddopts: --doctest-modules\n" }],
      ["setup.cfg uppercase ADDOPTS", { "setup.cfg": "[tool:pytest]\nADDOPTS = --doctest-modules\n" }],
      ["setup.cfg uppercase PYTEST11", { "setup.cfg": "[options.entry_points]\nPYTEST11 =\n  p = pkg:p\n" }],
      ["setup.cfg interpolation", { "setup.cfg": "[tool:pytest]\naddopts = %(extra)s\n" }],
      ["shlex quoted addopts", { "pyproject.toml": "[tool.pytest.ini_options]\naddopts = '\"--doctest-modules\"'\n" }],
      ["bundled -qo flag", { "pyproject.toml": '[tool.pytest.ini_options]\naddopts = "-qo python_files=spec_*.py"\n' }],
      ["bundled -vc flag", { "pyproject.toml": '[tool.pytest.ini_options]\naddopts = "-vc alt.ini"\n' }],
      ["bundled -qp flag", { "pyproject.toml": '[tool.pytest.ini_options]\naddopts = "-qp myplugin"\n' }],
      ["root .pytest.ini", { "pyproject.toml": "", ".pytest.ini": "[pytest]\naddopts = -q\n" }],
      ["root pytest.toml", { "pyproject.toml": "", "pytest.toml": '[pytest]\naddopts = "-q"\n' }],
      ["root .pytest.toml", { "pyproject.toml": "", ".pytest.toml": '[pytest]\naddopts = "-q"\n' }],
      ["nested .pytest.toml", { "pyproject.toml": "", "sub/.pytest.toml": '[pytest]\naddopts = "-q"\n' }],
    ] as const) {
      const m = await evaluateTempDirFixture({
        files: {
          ...extraFiles,
          "pkg/a.py": "V = 1\n",
          "tests/test_a.py": "import pkg.a\n",
        },
        changedFile: "pkg/a.py",
        updatedContent: "V = 2\n",
      });
      expect(m.mode, label).toBe("full");
      expect(m.forceFull?.provider, label).toBe("python");
    }

    for (const file of [".pytest.ini", "pytest.toml", ".pytest.toml"] as const) {
      const m = await evaluateTempDirFixture({
        files: {
          "pyproject.toml": '[project]\nname = "demo"\n',
          [file]: "[pytest]\n",
          "pkg/a.py": "V = 1\n",
          "tests/test_a.py": "import pkg.a\n",
        },
        changedFile: file,
        updatedContent: "[pytest]\n# v2\n",
      });
      expect(m.mode, file).toBe("full");
      expect(m.forceFull?.group, file).toBe("root-build");
      expect(m.forceFull?.file, file).toBe(file);
    }
  });

  test("Wave 1 hardening: root test_root.py + root __init__.py and astral Unicode python_files globs", async () => {
    const mRoot = await evaluateTempDirFixture({
      files: {
        "pyproject.toml": '[project]\nname = "root-init"\nversion = "0.1.0"\n',
        "__init__.py": "V = 1\n",
        "test_root.py": "def test_root():\n    assert True\n",
        "tests/test_other.py": "def test_other():\n    assert True\n",
      },
      changedFile: "__init__.py",
      updatedContent: "V = 2\n",
    });
    expect(mRoot.mode).toBe("affected");
    expect(mRoot.targets.map((t: { id: string }) => t.id)).toEqual(["python:test_root.py"]);

    const mAstral = await evaluateTempDirFixture({
      files: {
        "pyproject.toml": '[tool.pytest.ini_options]\npython_files = ["🧪_[0-9].py"]\n',
        "pkg/__init__.py": "",
        "pkg/a.py": "V = 1\n",
        "tests/🧪_5.py": "import pkg.a\n",
        "tests/🧪_a.py": "import pkg.a\n",
        "tests/🧪_[py": "import pkg.a\n",
      },
      changedFile: "pkg/a.py",
      updatedContent: "V = 2\n",
    });
    expect(mAstral.mode).toBe("affected");
    expect(mAstral.targets.map((t: { id: string }) => t.id)).toEqual(["python:tests/🧪_5.py"]);
  });
});
