import { describe, expect, test } from "vitest";
import {
  classifyForceFullPath,
  expandChangedPaths as expandChangedPathsFromForceFull,
} from "../src/affected/forceFull.ts";
import { collectStagedDiff, type DiffCollection } from "../src/affected/gitDiff.ts";
import { evaluateChangeModel } from "../src/affected/model.ts";
import { expandChangedPaths, resolveProviders } from "../src/affected/providers.ts";
import { collectForwardInputs, createPythonProvider } from "../src/affected/python.ts";
import {
  checkAddoptsTokens,
  matchesPythonFilePattern,
  parsePythonRepoConfig,
  parseTomlQuotedString,
} from "../src/affected/pythonConfig.ts";
import { parsePythonSource } from "../src/affected/pythonParser.ts";
import type { AffectedProvider, ChangedFile, RepoContext } from "../src/affected/types.ts";
import type { SupermanConfig } from "../src/config.ts";
import { configTemplate } from "../src/templates/config.ts";
import { cleanAffectedEnv } from "./support/affectedEnv.ts";
import { responderHost } from "./support/execHost.ts";

function makeConfig(
  affected?: Record<string, unknown>,
  gates?: Record<string, unknown>,
  paths?: Record<string, unknown>,
): SupermanConfig {
  const parsed = JSON.parse(
    configTemplate({
      appId: 42,
      appSlug: "acme-agent",
      approver: "octo",
      repo: "acme/py-demo",
      requiredChecks: [{ workflow: ".github/workflows/superman.yml", job: "gates", app: "github-actions" }],
    }),
  ) as Record<string, unknown>;
  parsed.gates = {
    ...(parsed.gates as Record<string, unknown>),
    typecheck: ["mypy", "src"],
    test: ["pytest"],
    testRelated: undefined,
    ...(gates ?? {}),
  };
  if (paths) parsed.paths = { ...(parsed.paths as Record<string, unknown>), ...paths };
  if (affected) parsed.affected = affected;
  return parsed as unknown as SupermanConfig;
}

function makeRepo(params: {
  baseBlobs: Record<string, string>;
  candBlobs: Record<string, string>;
  config?: SupermanConfig;
  unreadableBase?: readonly string[];
  unreadableCand?: readonly string[];
  baseFilesOrder?: readonly string[];
  candFilesOrder?: readonly string[];
  onRead?: (rev: string, path: string) => void;
}): RepoContext {
  const baseRev = "1".repeat(40);
  const headRev = "2".repeat(40);
  const unreadBase = new Set(params.unreadableBase ?? []);
  const unreadCand = new Set(params.unreadableCand ?? []);
  return {
    root: "/repo",
    config:
      params.config ?? makeConfig({ enabled: true, providers: ["python"], typecheck: { mode: "verified-projects" } }),
    baseFiles: params.baseFilesOrder ?? Object.keys(params.baseBlobs),
    candidateFiles: params.candFilesOrder ?? Object.keys(params.candBlobs),
    readBlob: async (rev: string, path: string) => {
      params.onRead?.(rev, path);
      if (rev === headRev) return unreadCand.has(path) ? undefined : params.candBlobs[path];
      if (rev === baseRev) return unreadBase.has(path) ? undefined : params.baseBlobs[path];
      return undefined;
    },
  };
}

function runPy(params: {
  changed: ChangedFile[];
  baseBlobs: Record<string, string>;
  candBlobs: Record<string, string>;
  config?: SupermanConfig;
  unreadableBase?: readonly string[];
  unreadableCand?: readonly string[];
  baseFilesOrder?: readonly string[];
  candFilesOrder?: readonly string[];
  onRead?: (rev: string, path: string) => void;
}) {
  return createPythonProvider().affected({
    changed: params.changed,
    base: "1".repeat(40),
    head: "2".repeat(40),
    repo: makeRepo(params),
  });
}

describe("pythonParser — lexer, strings, comments, imports, and dynamic hazards", () => {
  test("parses static imports, aliases, continuations, suites, and strips comments/strings accurately", () => {
    expect(parsePythonSource("import a#comment\nimport b\r\n")).toEqual({
      imports: [
        { kind: "import", module: "a" },
        { kind: "import", module: "b" },
      ],
      hazards: [],
    });
    expect(parsePythonSource("x = 1; import after_semi\n")).toEqual({
      imports: [{ kind: "import", module: "after_semi" }],
      hazards: [],
    });
    expect(parsePythonSource("from pkg.a import \\\n  one, \\\r\n  two as t2\n")).toEqual({
      imports: [{ kind: "from", level: 0, module: "pkg.a", names: ["one", "two"], isStar: false }],
      hazards: [],
    });
    expect(parsePythonSource("from . import (\n  sib1, # comment inside parens\n  sib2 as s2,\n)\n")).toEqual({
      imports: [{ kind: "from", level: 1, module: "", names: ["sib1", "sib2"], isStar: false }],
      hazards: [],
    });
    expect(parsePythonSource("from ..parent.mod import item\nfrom ... import top\nfrom starmod import *\n")).toEqual({
      imports: [
        { kind: "from", level: 2, module: "parent.mod", names: ["item"], isStar: false },
        { kind: "from", level: 3, module: "", names: ["top"], isStar: false },
        { kind: "from", level: 0, module: "starmod", names: [], isStar: true },
      ],
      hazards: [],
    });
    expect(parsePythonSource("if True: import inline_mod\ndef fn(x: int = 1): from inline_from import y\n")).toEqual({
      imports: [
        { kind: "import", module: "inline_mod" },
        { kind: "from", level: 0, module: "inline_from", names: ["y"], isStar: false },
      ],
      hazards: [],
    });
    // Colon inside parens must NOT split statements
    expect(parsePythonSource("d = {k: import_var}\n").imports).toEqual([]);
    // Strings, raw strings, triple quotes (preserving escaped/partial quotes in strValue), and comments
    expect(parsePythonSource('S1 = "import fake \\"still\\" \\\n"\nS2 = \'from fake import x\'\n')).toEqual({
      imports: [],
      hazards: [],
    });
    expect(
      parsePythonSource(
        'T1 = """\nimport fake\n""mid""\n\\"\\"\\"\n"""\nT2 = \'\'\'\'\'\'\nR1 = RF"import fake\\\\"\n',
      ),
    ).toEqual({
      imports: [],
      hazards: [],
    });
    // Escaped strings in static import_module fail closed (no silent escape corruption); unescaped triple/single work; CRLF string continuations parse cleanly
    expect(parsePythonSource('importlib.import_module("pkg.\\a")\n').hazards).toContain(
      "non-literal importlib.import_module call",
    );
    expect(parsePythonSource('importlib.import_module("""pkg.\\a""")\n').hazards).toContain(
      "non-literal importlib.import_module call",
    );
    expect(parsePythonSource('importlib.import_module("\\x70kg.a")\n').hazards).toContain(
      "non-literal importlib.import_module call",
    );
    expect(parsePythonSource('importlib.import_module(r"pkg.\\a")\n').hazards).toContain(
      "non-literal importlib.import_module call",
    );
    expect(parsePythonSource('importlib.import_module(t"pkg.a")\n').hazards).toContain(
      "non-literal importlib.import_module call",
    );
    expect(parsePythonSource('importlib.import_module("""pkg.a""")\n')).toEqual({
      imports: [{ kind: "import", module: "pkg.a" }],
      hazards: [],
    });
    expect(parsePythonSource('S1 = "foo\\\r\nbar"\nS2 = "foo\\\nbar"\nS3 = """foo\\\r\nbar\\\nbaz"""\n')).toEqual({
      imports: [],
      hazards: [],
    });
    // pytest.importorskip static literal extraction (1-arg and multi-arg) & alias
    expect(
      parsePythonSource(
        'import pytest\nfrom pytest import importorskip as ios\npytest.importorskip("pkg.a")\npytest.importorskip("pkg.b", minversion="1.0")\nios("pkg.c", reason="opt")\n',
      ),
    ).toEqual({
      imports: [
        { kind: "import", module: "pytest" },
        { kind: "from", level: 0, module: "pytest", names: ["importorskip"], isStar: false },
        { kind: "import", module: "pkg.a" },
        { kind: "import", module: "pkg.b" },
        { kind: "import", module: "pkg.c" },
      ],
      hazards: [],
    });
    // Finding 1: f-string starting directly with aliased sys.path or import_module does NOT crash
    expect(parsePythonSource('from sys import path as p\nx = f"{p[0]}"\n')).toEqual({
      imports: [{ kind: "from", level: 0, module: "sys", names: ["path"], isStar: false }],
      hazards: [],
    });
    expect(parsePythonSource('from sys import path as p\nx = f"{p.append(1)}"\n').hazards).toContain(
      "sys.path mutation",
    );
    expect(parsePythonSource('from importlib import import_module as im\nx = f"{im(name)}"\n').hazards).toContain(
      "non-literal importlib.import_module call",
    );
    expect(parsePythonSource("from importlib import import_module as im\nx = f\"{im('pkg.a')}\"\n")).toEqual({
      imports: [
        { kind: "from", level: 0, module: "importlib", names: ["import_module"], isStar: false },
        { kind: "import", module: "pkg.a" },
      ],
      hazards: [],
    });
    // Preserves inner single/double quotes in triple string (test via f""" ""{__import__(x)} """)
    expect(parsePythonSource('x = f"""a""{__import__(y)}"""\n').hazards).toContain("dynamic __import__ call");
    expect(parsePythonSource('x = f"""a\\"\\"{__import__(y)}"""\n').hazards).toContain("dynamic __import__ call");
    expect(parsePythonSource('x = f"""a""\\n{__import__(y)}"""\n').hazards).toContain("dynamic __import__ call");
    expect(parsePythonSource('x = f"a\\"b{__import__(y)}"\n').hazards).toContain("dynamic __import__ call");
    // Escaped f-string braces followed by real hazard
    expect(parsePythonSource('F1 = f"{{ok}} }} {normal_var}"\nF2 = f"dict { {\'k\': 1} }"\n')).toEqual({
      imports: [],
      hazards: [],
    });
    expect(parsePythonSource('x = f"{{ok}} {__import__(y)}"\n').hazards).toContain("dynamic __import__ call");
    expect(parsePythonSource('x = f"}} {__import__(y)}"\n').hazards).toContain("dynamic __import__ call");
    // Identifiers vs digits, aliases, non-mutating sys.path / pytest_plugins / non-stdlib aliases
    expect(
      parsePythonSource(
        [
          "import a1, beta.gamma as bg\n",
          "import foo as s\ns.path.append('ok')\n",
          "from other import import_module, path\nimport_module(var)\npath.append('ok')\n",
          "from sys import argv\nargv.append('ok')\n",
          "from .importlib import util\nfrom .importlib import *\nfrom .pkgutil import walk\n",
          "from importlib import import_module as im\nim('dyn.aliased')\nobj.im(var)\n",
          "import sys\nif sys.path == []: pass\nfirst = sys.path[0]\nfirst2 = sys.path[a[0]]\ncopy = sys.path.copy()\nobj.path.append('ok')\n",
          "d = {'a': 1}\ndb.exec('select 1')\nmodel.eval()\nother.exec(x)\nif pytest_plugins == []: pass\n",
          "(\n  # comment inside parens\n  1 + 2\n)\n",
        ].join(""),
      ),
    ).toEqual({
      imports: [
        { kind: "import", module: "a1" },
        { kind: "import", module: "beta.gamma" },
        { kind: "import", module: "foo" },
        { kind: "from", level: 0, module: "other", names: ["import_module", "path"], isStar: false },
        { kind: "from", level: 0, module: "sys", names: ["argv"], isStar: false },
        { kind: "from", level: 1, module: "importlib", names: ["util"], isStar: false },
        { kind: "from", level: 1, module: "importlib", names: [], isStar: true },
        { kind: "from", level: 1, module: "pkgutil", names: ["walk"], isStar: false },
        { kind: "from", level: 0, module: "importlib", names: ["import_module"], isStar: false },
        { kind: "import", module: "sys" },
        { kind: "import", module: "dyn.aliased" },
      ],
      hazards: [],
    });
    // EOF edge checks: bare tokens at EOF do not crash or false-trigger
    for (const safe of [
      "pytest_plugins",
      "sys",
      "sys.path",
      "sys.path[",
      "import_module('x')",
      "a = [1, 2]",
      "a = 1\t\n",
    ]) {
      const res = parsePythonSource(safe);
      if (safe !== "sys.path[") expect(res.hazards, safe).toEqual([]);
      else expect(res.hazards, safe).toEqual(["unbalanced delimiters"]);
    }
  });

  test("flags lexer syntax errors, malformed imports, f-string hazards, and all dynamic-loading constructs", () => {
    const cases: readonly [string, string][] = [
      ['"unterminated\n', "unterminated string literal"],
      ['"unterminated_eof', "unterminated string literal"],
      ['"""unterminated triple', "unterminated string literal"],
      ['import"str"', "malformed import statement"],
      ["x = 1 \\ y", "invalid backslash outside string"],
      ["x = 1 \\\r y", "invalid backslash outside string"],
      ["x = (1 + 2", "unbalanced delimiters"],
      [")(", "unbalanced delimiters"],
      ["x = 1)", "unbalanced delimiters"],
      ["x = 1]", "unbalanced delimiters"],
      ["x = 1}", "unbalanced delimiters"],
      ['x = f"{unclosed"', "unterminated f-string expression"],
      ['x = f"extra}"', "unmatched f-string closing brace"],
      ['x = f"{\'unterminated}"', "unterminated f-string expression"],
      ['x = f"{__import__(name)}"', "dynamic __import__ call"],
      ['x = f"""{f"{f\'{z}\'}"}"""', "nested f-string expression"],
      ["import ", "malformed import statement"],
      ["import as", "malformed import statement"],
      ["import 123", "malformed import statement"],
      ["import a..b", "malformed import statement"],
      ["import a b", "malformed import statement"],
      ["import a 1 b", "malformed import statement"],
      ["import a as", "malformed import alias"],
      ["import a as 1", "malformed import alias"],
      ["import a as b c", "malformed import alias"],
      ["from import a", "malformed from-import statement"],
      ["from a", "malformed from-import statement"],
      ["from a. import b", "malformed from-import module"],
      ["from a import ()", "malformed from-import target"],
      ["from a import (,)", "malformed from-import target"],
      ["from a import b,", "malformed from-import target"],
      ["from a import ,b", "malformed from-import target"],
      ["from a import 1", "malformed from-import target"],
      ["from a import b as", "malformed from-import target"],
      ["from a import b c d", "malformed from-import target"],
      ["from a import b as 1", "malformed from-import target"],
      ['from a import b "as" c', "malformed from-import target"],
      ["from a import (b", "unbalanced delimiters"],
      ["import pkgutil", "dynamic loader module pkgutil"],
      ["import pkgutil.iter_modules", "dynamic loader module pkgutil.iter_modules"],
      ["import importlib.util", "dynamic loader module importlib.util"],
      ["import importlib.machinery", "dynamic loader module importlib.machinery"],
      ["import runpy", "dynamic loader module runpy"],
      ["from pkgutil import walk_packages", "dynamic loader module pkgutil"],
      ["from importlib import util", "dynamic loader module importlib.util"],
      ["from importlib import machinery", "dynamic loader module importlib.machinery"],
      ["from importlib import *", "dynamic loader module importlib"],
      ["import importlib\nimportlib.import_module(name)", "non-literal importlib.import_module call"],
      ["importlib.import_module()", "non-literal importlib.import_module call"],
      ['importlib.import_module("pkg.a!")', "non-literal importlib.import_module call"],
      ['importlib.import_module("pkg.1a")', "non-literal importlib.import_module call"],
      ['importlib.import_module("pkg.a" + y)', "non-literal importlib.import_module call"],
      ['import importlib\nimportlib.import_module(f"pkg.{x}")', "non-literal importlib.import_module call"],
      ['import importlib\nimportlib.import_module(".rel")', "non-literal importlib.import_module call"],
      ['import importlib\nimportlib.import_module("pkg.a", "pkg")', "non-literal importlib.import_module call"],
      ["from importlib import import_module as im\nim(name)", "non-literal importlib.import_module call"],
      ["__import__(name)", "dynamic __import__ call"],
      ["builtins.__import__(name)", "dynamic __import__ call"],
      ["exec(code)", "dynamic exec call"],
      ["eval(expr)", "dynamic eval call"],
      ["builtins.exec(code)", "dynamic exec call"],
      ["builtins.eval(expr)", "dynamic eval call"],
      ["spec_from_file_location('m', p)", "dynamic importlib.util.spec_from_file_location call"],
      ["import sys\nsys.path = []", "sys.path mutation"],
      ["import sys\nsys.path += ['x']", "sys.path mutation"],
      ["import sys\nsys.path.append('x')", "sys.path mutation"],
      ["import sys\nsys.path.insert(0, 'x')", "sys.path mutation"],
      ["import sys\nsys.path.extend(['x'])", "sys.path mutation"],
      ["import sys\nsys.path.clear()", "sys.path mutation"],
      ["import sys\nsys.path.pop()", "sys.path mutation"],
      ["import sys\nsys.path.remove('x')", "sys.path mutation"],
      ["import sys\nsys.path.reverse()", "sys.path mutation"],
      ["import sys\nsys.path.sort()", "sys.path mutation"],
      ["import sys\nsys.path[0] = 'x'", "sys.path mutation"],
      ["import sys\nsys.path[a[0]] = 'x'", "sys.path mutation"],
      ["import sys as s\ns.path.insert(0, 'x')", "sys.path mutation"],
      ["from sys import path as p\np.append('x')", "sys.path mutation"],
      ['pytest_plugins = ["my.plugin"]', "dynamic pytest_plugins declaration"],
    ];
    for (const [code, expected] of cases) {
      const parsed = parsePythonSource(code);
      expect(parsed.hazards, `code: ${code}`).toContain(expected);
    }
    // Malformed from-target emits NO import entry
    expect(parsePythonSource("from a import 1").imports).toEqual([]);
    // Single-line unterminated string followed by real import on next line STILL parses next line!
    const afterUnterm = parsePythonSource('"unclosed\nimport ok_next\n');
    expect(afterUnterm.hazards).toContain("unterminated string literal");
    expect(afterUnterm.imports).toEqual([{ kind: "import", module: "ok_next" }]);
    // Multi-segment static import_module is valid (kills regex * removal)
    expect(parsePythonSource('importlib.import_module("a.b.c")\n')).toEqual({
      imports: [{ kind: "import", module: "a.b.c" }],
      hazards: [],
    });
    // Malformed non-parenthesized from-import with trailing tokens like `from a import b)`
    expect(parsePythonSource("from a import (b)\n")).toEqual({
      imports: [{ kind: "from", level: 0, module: "a", names: ["b"], isStar: false }],
      hazards: [],
    });
    expect(parsePythonSource("from a import (b,)\n")).toEqual({
      imports: [{ kind: "from", level: 0, module: "a", names: ["b"], isStar: false }],
      hazards: [],
    });
    // Non-mutating sys.path + x or sys.path.1 or sys.path[0] =?=
    expect(parsePythonSource("import sys\nx = sys.path + []\n").hazards).toEqual([]);
    expect(parsePythonSource("import sys\nx = sys.path[0] + 1\n").hazards).toEqual([]);
    // Finding 5(b)/(c): pytest.importorskip, pytest_plugins, sys hooks/modules/del, non-call refs, getattr, builtins/compile, importlib attrs, unittest discover, Python 3.14 t-strings
    const extraHazards: readonly [string, string][] = [
      ["pytest.importorskip(name)\n", "non-literal pytest.importorskip call"],
      ['pytest.importorskip("\\x70kg.a")\n', "non-literal pytest.importorskip call"],
      ['pytest.importorskip("pkg.a" + x)\n', "non-literal pytest.importorskip call"],
      ["fn = pytest.importorskip\n", "non-call pytest.importorskip reference"],
      ["from pytest import importorskip as ios\nfn = ios\n", "non-call pytest.importorskip reference"],
      ['pytest_plugins: list[str] = ["a"]\n', "dynamic pytest_plugins declaration"],
      ['pytest_plugins += ["a"]\n', "dynamic pytest_plugins declaration"],
      ['pytest_plugins.append("a")\n', "dynamic pytest_plugins declaration"],
      ["del pytest_plugins[0]\n", "dynamic pytest_plugins declaration"],
      ["import sys\nsys.meta_path.append(h)\n", "dynamic sys.meta_path import hook"],
      ["import sys\nx = sys.path_hooks\n", "dynamic sys.path_hooks import hook"],
      ["from sys import meta_path\n", "dynamic sys.meta_path import hook"],
      ["from sys import path_hooks\n", "dynamic sys.path_hooks import hook"],
      ["from sys import *\n", "dynamic loader module sys"],
      ["from builtins import *\n", "dynamic loader module builtins"],
      ['import sys\nsys.modules["x"] = m\n', "sys.modules mutation"],
      ['from sys import modules as m\nm.setdefault("x", 1)\n', "sys.modules mutation"],
      ['from sys import modules as m\ndel m["x"]\n', "sys.modules mutation"],
      ["import sys\ndel sys.path[0]\n", "sys.path mutation"],
      ["import sys\ndel sys.modules['x']\n", "sys.modules mutation"],
      ["from sys import path as p\ndel p[0]\n", "sys.path mutation"],
      ["import importlib\nloader = importlib.import_module\n", "non-call importlib.import_module reference"],
      ["from importlib import import_module as im\nfn = im\n", "non-call importlib.import_module reference"],
      ['import importlib\ngetattr(importlib, "import_module")\n', "dynamic getattr on importlib"],
      ['import importlib as il\ngetattr(il, "import_module")\n', "dynamic getattr on il"],
      ['import builtins as b\ngetattr(b, "exec")\n', "dynamic getattr on b"],
      ['import sys as s\ngetattr(s, "path")\n', "dynamic getattr on s"],
      ['import builtins as b\nb.exec("x")\n', "dynamic exec call"],
      ['import builtins as b\nb.eval("x")\n', "dynamic eval call"],
      ['import builtins as b\nb.compile("x", "", "exec")\n', "dynamic compile call"],
      ['import builtins as b\nb.__import__("x")\n', "dynamic __import__ call"],
      ["import builtins as b\nf = b.exec\n", "dynamic exec call"],
      ['from builtins import exec as f\nf("x")\n', "dynamic builtin alias f"],
      ['from builtins import __import__ as bi\nbi("x")\n', "dynamic builtin alias bi"],
      ['from builtins import compile as cp\ncp("x", "", "exec")\n', "dynamic builtin alias cp"],
      ['compile("x", "", "exec")\n', "dynamic compile call"],
      ["f = __import__\n", "dynamic __import__ call"],
      [
        'import importlib\nimportlib.machinery.SourceFileLoader("a", "b")\n',
        "dynamic loader access importlib.machinery",
      ],
      ['import importlib as il\nil.util.find_spec("a")\n', "dynamic loader access importlib.util"],
      ['unittest.TestLoader().discover("tests")\n', "dynamic unittest test discovery"],
      ['loader.discover("tests")\n', "dynamic unittest test discovery"],
      ["x = t\"{__import__('a')}\"\n", "dynamic __import__ call"],
      ["x = rt\"{eval('a')}\"\n", "dynamic eval call"],
      ['from sys import path as p\nx = tr"{p.append(1)}"\n', "sys.path mutation"],
    ];
    for (const [src, expected] of extraHazards) {
      const parsed = parsePythonSource(src);
      expect(
        parsed.hazards.some((h: string) => h.includes(expected)),
        `${src} -> ${parsed.hazards.join(",")}`,
      ).toBe(true);
    }
    // Benign controls: re.compile, obj.getattr, obj.pytest_plugins, non-mutating sys.modules read, obj.importlib
    expect(
      parsePythonSource(
        'import re\nimport sys\nre.compile("x")\ngetattr(obj, "x")\nobj.getattr(sys, "x")\nobj.pytest_plugins = 1\nx = sys.modules["a"]\nobj.importlib.machinery\nfrom sys import modules as m\ny = m["a"]\nobj.m.update({})\nfrom builtins import len as mylen\nmylen([])\nobj.f()\ndiscover("x")\n',
      ).hazards,
    ).toEqual([]);
  });
});

describe("pythonConfig — TOML/INI parsing, src/ detection, and fail-closed validation", () => {
  test("parses valid pyproject.toml, pytest.ini, tox.ini, setup.cfg, and src/ layout detection", async () => {
    const pyprojectOnly: Record<string, string> = {
      "pyproject.toml": [
        '  # comment with "quotes"\n',
        "[  project  ]\n",
        'name = "demo # not comment"\n',
        'description = """\nhello\n# not a comment\nworld\n""" # trailing\n',
        "literal_multi = '''\nline1\n'''\n",
        'escaped = "a\\"b"\n',
        "single = 'x\\\\'\n",
        "single_bs = 'abc\\'\n",
        "[  tool.pytest.ini_options  ]\n",
        "pythonpath = [\n",
        '  "custom_src" , # inline comment\n',
        "  'a_root',\n",
        "]\n",
        'python_files = "  check_*.py   spec_*.py  "\n',
        'addopts = ["-q", "-p", "no:cacheprovider", "-pno:warnings", "testmon", "a[1],b"]\n',
        "ignored_opt = 123\n",
        "[tool.setuptools.packages.find]\n",
        'include = ["pkg"]\n',
        'where = [ "pkg_root" ]\n',
        "[tool.setuptools]\n",
        "zip-safe = false\n",
        'package-dir = { "" = "set_src" }\n',
        "[tool.setuptools.package-dir]\n",
        '"" = "set_tbl_src"\n',
        "[tool.pdm.build]\n",
        'package-dir = "pdm_src"\n',
        "is-purelib = true\n",
        "[tool.hatch.build.targets.wheel]\n",
        "bypass-selection = false\n",
        "[other.section]\n",
        "where = 123\n",
        'package-dir = "x"\n',
        'packages = "x"\n',
        'sources = "x"\n',
        'force-include = "x"\n',
        "[[  tool.poetry.packages  ]]\n",
        'include = "p"\n',
        'from = "poetry_arr_src"\n',
        "[tool.poetry]\n",
        'name = "demo"\n',
        'packages = [ { include = "p3" } , { include = "p2", from = "poetry_inline_src" } ]\n',
      ].join(""),
      "setup.cfg":
        "[options]\npackage_dir =\n  =   cfg_src  \n[options.package_dir]\n= cfg_sec_src\n[options.packages.find]\nwhere = cfg_find_src\n[tool:pytest]\npythonpath = ignored_shadowed\n",
      "src/app/mod.py": "X = 1\n",
    };
    const res = await parsePythonRepoConfig(Object.keys(pyprojectOnly), async (p: string) => pyprojectOnly[p]);
    expect(res.ok, res.ok ? "" : res.reason).toBe(true);
    if (!res.ok) return;
    // Preserves declared pythonpath order first, then build roots, then auto-detected src, then ""
    expect(res.roots).toEqual([
      "custom_src",
      "a_root",
      "pkg_root",
      "set_src",
      "set_tbl_src",
      "pdm_src",
      "poetry_arr_src",
      "poetry_inline_src",
      "cfg_src",
      "cfg_sec_src",
      "cfg_find_src",
      "src",
      "",
    ]);
    expect(res.pythonFiles).toEqual(["check_*.py", "spec_*.py"]);

    // Pytest 9+ native [tool.pytest] table + whitespace-split string pythonpath + empty python_files preserves defaults
    const nativePytest = await parsePythonRepoConfig(
      ["pyproject.toml"],
      async () => '[tool.pytest]\npythonpath = "a bb"\npython_files = ["   ", ""]\naddopts = """\n-q\n"""\n',
    );
    expect(nativePytest).toEqual({ ok: true, roots: ["a", "bb", ""], pythonFiles: ["test_*.py", "*_test.py"] });

    // Real pytest config precedence: pytest.ini (without python_files) overrides pyproject.toml python_files and keeps defaults
    const precBlobs: Record<string, string> = {
      "pytest.ini":
        "orphan = ignored\n[  pytest  ]\n  # pythonpath = ../bad\n  ; addopts = --doctest-modules\npythonpath =\n  ini_src   ini_lib\n\tini_tab\nno_eq_line\n= ignored\n   \naddopts = -ra -p no:cacheprovider -pno:warnings testmon\n[options]\npackage_dir =\n  pkg = ignored_in_pytest_ini\n",
      "pyproject.toml": '[tool.pytest.ini_options]\npython_files = ["spec_*.py"]\n',
    };
    const precRes = await parsePythonRepoConfig(Object.keys(precBlobs), async (p: string) => precBlobs[p]);
    expect(precRes).toEqual({
      ok: true,
      roots: ["ini_src", "ini_lib", "ini_tab", ""],
      pythonFiles: ["test_*.py", "*_test.py"],
    });

    // tox.ini and setup.cfg [tool:pytest] when higher-precedence pytest configs are absent
    const toxRes = await parsePythonRepoConfig(
      ["tox.ini"],
      async () => "[tox]\nenvlist = py312\n[pytest]\npythonpath = tox_a tox_bb\npython_files = *_spec.py\n",
    );
    expect(toxRes).toEqual({ ok: true, roots: ["tox_a", "tox_bb", ""], pythonFiles: ["*_spec.py"] });

    const setupPytestRes = await parsePythonRepoConfig(
      ["setup.cfg"],
      async () => "[tool:pytest]\naddopts = -q\n[tool:pytest]\npythonpath = cfg_pytest_src\n",
    );
    expect(setupPytestRes).toEqual({
      ok: true,
      roots: ["cfg_pytest_src", ""],
      pythonFiles: ["test_*.py", "*_test.py"],
    });

    // "." and "" map to "" (not literal "."), and src/__init__.py / src/readme.txt / pkg/a.py do NOT add "src"
    const dotRoot = await parsePythonRepoConfig(
      ["pyproject.toml", "src/readme.txt", "pkg/a.py"],
      async () => '[tool.pytest.ini_options]\npythonpath = ["."]\n',
    );
    expect(dotRoot).toEqual({ ok: true, roots: [""], pythonFiles: ["test_*.py", "*_test.py"] });

    const emptyRoot = await parsePythonRepoConfig(
      ["pyproject.toml", "src/__init__.py", "src/a.py"],
      async () => '[tool.pytest.ini_options]\npythonpath = [""]\n[tool.setuptools]\npackage-dir = {  }\n',
    );
    expect(emptyRoot).toEqual({ ok: true, roots: [""], pythonFiles: ["test_*.py", "*_test.py"] });

    const emptyArr = await parsePythonRepoConfig(
      ["pyproject.toml"],
      async () => "[tool.pytest.ini_options]\npythonpath = [  ]\n",
    );
    expect(emptyArr).toEqual({ ok: true, roots: [""], pythonFiles: ["test_*.py", "*_test.py"] });

    // setup.cfg without [options] section succeeds cleanly
    const cfgNoOptions = await parsePythonRepoConfig(["setup.cfg"], async () => "[metadata]\nname = demo\n");
    expect(cfgNoOptions).toEqual({ ok: true, roots: [""], pythonFiles: ["test_*.py", "*_test.py"] });
  });

  test("fails closed on nested configs, unreadable configs, malformed TOML/INI, unsafe roots, remappings, and unsupported addopts", async () => {
    for (const nested of ["sub/pyproject.toml", "sub/setup.cfg", "sub/pytest.ini", "sub/tox.ini"]) {
      const res = await parsePythonRepoConfig(["pyproject.toml", nested], async () => "");
      expect(res.ok, nested).toBe(false);
    }
    for (const file of ["pyproject.toml", "pytest.ini", "tox.ini", "setup.cfg"]) {
      const res = await parsePythonRepoConfig([file], async () => undefined);
      expect(res.ok, `unreadable ${file}`).toBe(false);
    }

    const badTomlCases: readonly [string, string][] = [
      ["[unclosed\n", "malformed section header"],
      ["[[unclosed]\n", "malformed section header"],
      ["no_equals_line\n", "malformed assignment"],
      ["= val\n", "malformed assignment"],
      ['a = "unclosed\n', "unterminated string"],
      ["a = [\n  'unclosed\n]\n", "unterminated string"],
      ["a = ]\n", "malformed brackets"],
      ["a = [\n  1]]\n", "malformed brackets"],
      ["a = [\n  'x'\n", "unterminated array"],
      ["[tool.pytest.ini_options]\npythonpath = 123\n", "unsupported non-literal pythonpath"],
      ['[tool.pytest.ini_options]\npythonpath = "\n', "unterminated string"],
      ["[tool.pytest.ini_options]\npythonpath = \"'\n", "unterminated string"],
      ["[tool.pytest.ini_options]\npythonpath = [a]\n", "unsupported non-literal pythonpath"],
      ["[tool.pytest.ini_options]\npythonpath = [\"a']\n", "unterminated string"],
      ["[tool.pytest.ini_options]\npythonpath = [123]\n", "unsupported non-literal pythonpath"],
      ['[tool.pytest.ini_options]\npythonpath = ["/abs"]\n', "unsupported dynamic or absolute pythonpath"],
      ['[tool.pytest.ini_options]\npythonpath = ["$SRC"]\n', "unsupported dynamic or absolute pythonpath"],
      ['[tool.pytest.ini_options]\npythonpath = ["{src}"]\n', "unsupported dynamic or absolute pythonpath"],
      ['[tool.pytest.ini_options]\npythonpath = ["src}"]\n', "unsupported dynamic or absolute pythonpath"],
      ['[tool.pytest.ini_options]\npythonpath = [".."]\n', "unsafe parent pythonpath"],
      ['[tool.pytest.ini_options]\npythonpath = ["../outside"]\n', "unsafe parent pythonpath"],
      ["[tool.pytest.ini_options]\npython_files = 123\n", "unsupported non-literal python_files"],
      ["[tool.pytest.ini_options]\naddopts = 123\n", "unsupported non-literal addopts"],
      ['[tool.pytest.ini_options]\naddopts = "--doctest-modules"\n', "unsupported pytest addopts"],
      ['[tool.pytest.ini_options]\naddopts = "--doctest-glob=*.rst"\n', "unsupported pytest addopts"],
      ['[tool.pytest.ini_options]\naddopts = "--pyargs"\n', "unsupported pytest addopts"],
      ['[tool.pytest.ini_options]\naddopts = "-c other.ini"\n', "unsupported pytest addopts"],
      ['[tool.pytest.ini_options]\naddopts = "--config-file=other.ini"\n', "unsupported pytest addopts"],
      ['[tool.pytest.ini_options]\naddopts = "--testmon"\n', "unsupported pytest addopts"],
      ['[tool.pytest.ini_options]\naddopts = "--testmon-noselect"\n', "unsupported pytest addopts"],
      ['[tool.pytest.ini_options]\naddopts = "--confcutdir=."\n', "unsupported pytest addopts"],
      ['[tool.pytest.ini_options]\naddopts = "--rootdir=."\n', "unsupported pytest addopts"],
      ['[tool.pytest.ini_options]\naddopts = "-p testmon"\n', "unsupported pytest plugin flag"],
      ['[tool.pytest.ini_options]\naddopts = "-ptestmon"\n', "unsupported pytest plugin flag"],
      ['[tool.pytest.ini_options]\naddopts = "-p myplugin"\n', "unsupported pytest plugin flag"],
      ['[tool.pytest.ini_options]\naddopts = "-pmyplugin"\n', "unsupported pytest plugin flag"],
      ['[tool.pytest.ini_options]\naddopts = "-p"\n', "unsupported pytest plugin flag"],
      ['[tool.pytest.ini_options]\naddopts = "-calt.ini"\n', "unsupported pytest addopts"],
      ['[tool.pytest.ini_options]\naddopts = "-o python_files=foo_*.py"\n', "unsupported pytest addopts"],
      ['[tool.pytest.ini_options]\naddopts = "-opython_files=foo_*.py"\n', "unsupported pytest addopts"],
      ['[tool.pytest.ini_options]\naddopts = "--override-ini=python_files=foo_*.py"\n', "unsupported pytest addopts"],
      ['[tool.pytest.ini_options]\naddopts = "--import-mode=importlib"\n', "unsupported pytest addopts"],
      ['[tool.pytest.ini_options]\naddopts = """\n-q\n--doctest-modules\n"""\n', "unsupported pytest addopts"],
      ['[tool.pytest]\naddopts = "--doctest-modules"\n', "unsupported pytest addopts"],
      ['[tool.pytest]\nini_options = { addopts = "--doctest-modules" }\n', "unsupported nested ini_options"],
      ['[tool.pytest.ini_options]\naddopts = "--doctest-modules\\n-q"\n', "unsupported pytest addopts"],
      ['[tool.pytest.ini_options]\naddopts = "--doctest-modules\\t-q"\n', "unsupported pytest addopts"],
      ['[tool.pytest.ini_options]\naddopts = "--doctest-modules\\r-q"\n', "unsupported pytest addopts"],
      ['[tool.pytest.ini_options]\naddopts = "\\u002d-doctest-modules"\n', "unsupported non-literal addopts"],
      ['[tool.pytest.ini_options]\npythonpath = "\\U00000073rc"\n', "unsupported non-literal pythonpath"],
      ['[tool.pytest.ini_options]\npython_files = "test_\\x.py"\n', "unsupported non-literal python_files"],
      ['[tool.pytest.ini_options]\naddopts = "-k a\\#n"\n', "unsupported non-literal addopts"],
      ['[tool.hatch.build.targets.wheel.force-include]\na = "b"\n', "unsupported hatch build force-include"],
      ['[tool.hatch.build.targets.sdist.force-include]\na = "b"\n', "unsupported hatch build force-include"],
      ['[tool.pytest]\naddopts = "-q"\n[tool.pytest.ini_options]\naddopts = "-q"\n', "ambiguous [tool.pytest]"],
      ['[project.entry-points.pytest11]\nmyplug = "pkg.plug"\n', "unsupported pytest11 plugin entry-point"],
      ['[project.entry-points."pytest11"]\nmyplug = "pkg.plug"\n', "unsupported pytest11 plugin entry-point"],
      ['[tool.poetry.plugins.pytest11]\nmyplug = "pkg.plug"\n', "unsupported pytest11 plugin entry-point"],
      ['[project.entry-points]\npytest11 = { myplug = "pkg.plug" }\n', "unsupported pytest11 plugin entry-point"],
      ['[tool.poetry.plugins]\n"pytest11" = { myplug = "pkg.plug" }\n', "unsupported pytest11 plugin entry-point"],
      ['[tool.setuptools.package-dir]\npkg = "custom"\n', "unsupported setuptools package-dir remapping"],
      ['[tool.setuptools.package-dir]\n"" = 123\n', "unsupported setuptools package-dir"],
      ['[tool.hatch.build.targets.wheel.sources]\nsrc = ""\n', "unsupported hatch build sources"],
      ['[tool.hatch.build.targets.sdist.sources]\nsrc = ""\n', "unsupported hatch build sources"],
      ['[tool.hatch.build.targets.wheel]\npackages = ["src/pkg"]\n', "unsupported hatch build packages"],
      ["[tool.pdm.build]\npackage-dir = 123\n", "unsupported pdm build package-dir"],
      ['[tool.pdm.build]\nincludes = ["src/pkg"]\n', "unsupported pdm build includes"],
      ['[tool.pdm.build]\nsource-includes = ["tests"]\n', "unsupported pdm build source-includes"],
      ['[tool.pdm.build]\ncustom-config = "x"\n', "unsupported pdm build custom-config"],
      ["[tool.pdm.build.extra]\nx = 1\n", "unsupported pdm build config"],
      ['[tool.pytest.ini_options]\npythonpath = "\\\\abs"\n', "unsupported dynamic or absolute pythonpath"],
      ['[tool.pytest.ini_options]\npythonpath = "~/abs"\n', "unsupported dynamic or absolute pythonpath"],
      ['[tool.pytest.ini_options]\npythonpath = "C:/abs"\n', "unsupported dynamic or absolute pythonpath"],
      ['[tool.pytest.ini_options]\npythonpath = "a" "b"\n', "unsupported non-literal pythonpath"],
      ["[tool.pytest.ini_options]\npythonpath = 'a' 'b'\n", "unsupported non-literal pythonpath"],
      ['[tool.pytest.ini_options]\npythonpath = """a""" """b"""\n', "unsupported non-literal pythonpath"],
      ["[tool.pytest.ini_options]\npythonpath = '''a''' '''b'''\n", "unsupported non-literal pythonpath"],
      ['[project]\ndesc = """\nunclosed\n', "unterminated array or table"],
      ["[tool.setuptools.packages.find]\nwhere = 123\n", "unsupported setuptools where"],
      ['[tool.setuptools]\npackage-dir = "bad"\n', "unsupported setuptools package-dir"],
      ["[tool.setuptools]\npackage-dir = { broken }\n", "unsupported setuptools package-dir"],
      ['[tool.setuptools]\npackage-dir = { = "src" }\n', "unsupported setuptools package-dir"],
      ['[tool.setuptools]\npackage-dir = { "" = 123 }\n', "unsupported setuptools package-dir"],
      ['[tool.setuptools]\npackage-dir = { "" = "src" }""\n', "unsupported setuptools package-dir"],
      ['[tool.pytest.ini_options]\npythonpath = ["a"]""\n', "unsupported non-literal pythonpath"],
      ['[tool.pytest.ini_options]\npythonpath = ""["a"]\n', "unsupported non-literal pythonpath"],
      ["[tool.pytest.ini_options]\npythonpath = \"a\"''\n", "unsupported non-literal pythonpath"],
      ["[tool.pytest.ini_options]\npythonpath = ''\"a\"\n", "unsupported non-literal pythonpath"],
      ["[tool.setuptools]\npackage-dir = { a = 123 }\n", "unsupported setuptools package-dir"],
      ['[tool.setuptools]\npackage-dir = { pkg = "custom" }\n', "unsupported setuptools package-dir remapping"],
      ['[tool.setuptools]\npackage-dir = { "" = "/abs" }\n', "unsupported dynamic or absolute pythonpath"],
      ['[tool.hatch.build.targets.wheel]\nsources = { "src" = "" }\n', "unsupported hatch build sources"],
      ['[tool.hatch.build.targets.sdist]\nforce-include = { "a" = "b" }\n', "unsupported hatch build force-include"],
      ['[[tool.poetry.packages]]\nto = "remapped"\n', "unsupported poetry package remapping"],
      ["[[tool.poetry.packages]]\nfrom = 123\n", "unsupported poetry package from"],
      ['[[tool.poetry.packages]]\nfrom = "/abs"\n', "unsupported dynamic or absolute pythonpath"],
      ['[tool.poetry]\npackages = "bad"\n', "unsupported poetry packages config"],
      ["[tool.poetry]\npackages = [123]\n", "unsupported poetry packages entry"],
      ['[tool.poetry]\npackages = [{ include = "p", to = "x" }]\n', "unsupported poetry package remapping"],
      ['[tool.poetry]\npackages = [{ include = "p", from = "/abs" }]\n', "unsupported dynamic or absolute pythonpath"],
      // Malformed bracket-only strings (not ending in ] or not starting with [)
      ["[tool.pytest.ini_options]\npythonpath = x]\n", "malformed brackets"],
      ['[tool.pytest.ini_options]\npythonpath = x"y"\n', "unsupported non-literal pythonpath"],
      ['[tool.pytest.ini_options]\npythonpath = "a"b\n', "unsupported non-literal pythonpath"],
      ['[tool.setuptools]\npackage-dir = { "" = "src" }x\n', "unsupported setuptools package-dir"],
      ['[tool.setuptools]\npackage-dir = x{ "" = "src" }\n', "unsupported setuptools package-dir"],
      ['[tool.poetry]\npackages = [{ include = "p" }]x\n', "unsupported poetry packages config"],
      ['[tool.poetry]\npackages = x[{ include = "p" }]\n', "unsupported poetry packages config"],
      ['[tool.pytest.ini_options]\npythonpath = ["a"]x\n', "unsupported non-literal pythonpath"],
      ['[tool.pytest.ini_options]\npythonpath = x["a"]\n', "unsupported non-literal pythonpath"],
    ];
    for (const [toml, expected] of badTomlCases) {
      const res = await parsePythonRepoConfig(["pyproject.toml"], async () => toml);
      expect(res.ok, toml).toBe(false);
      if (!res.ok) expect(res.reason, toml).toContain(expected);
    }

    const badIniCases: readonly [string, string, string][] = [
      ["pytest.ini", "[unclosed\n", "malformed section header"],
      ["pytest.ini", "[pytest]\npythonpath = ../escape\n", "unsafe parent pythonpath"],
      ["pytest.ini", "[pytest]\naddopts = --doctest-modules\n", "unsupported pytest addopts"],
      ["setup.cfg", "[options]\npackage_dir =\n  no_equals\n", "unsupported setup.cfg package_dir entry"],
      ["setup.cfg", "[options]\npackage_dir =\n  pkg = custom\n", "unsupported setup.cfg package_dir remapping"],
      ["setup.cfg", "[options]\npackage_dir =\n  = /abs\n", "unsupported dynamic or absolute pythonpath"],
      [
        "setup.cfg",
        "[options]\npackage_dir =\n  pkg = custom\n  = src\n",
        "unsupported setup.cfg package_dir remapping",
      ],
      ["setup.cfg", "[options.entry_points]\npytest11 =\n  p = pkg:p\n", "unsupported pytest11 plugin entry-point"],
      ["setup.cfg", "[options.package_dir]\npkg = custom\n", "unsupported setup.cfg package_dir remapping"],
      ["setup.cfg", "[options.package_dir]\nno_equals\n", "unsupported setup.cfg package_dir entry"],
      ["setup.cfg", "[options.package_dir]\n= /abs\n", "unsupported dynamic or absolute pythonpath"],
      ["setup.cfg", "[options.packages.find]\nwhere = ../bad\n", "unsafe parent pythonpath"],
      ["tox.ini", "[pytest]\naddopts = --doctest-modules\n", "unsupported pytest addopts"],
      ["setup.cfg", "[tool:pytest]\naddopts = --doctest-modules\n", "unsupported pytest addopts"],
    ];
    for (const [filename, content, expected] of badIniCases) {
      const res = await parsePythonRepoConfig([filename], async () => content);
      expect(res.ok, `${filename}: ${content}`).toBe(false);
      if (!res.ok) expect(res.reason).toContain(expected);
    }
    // INI line with `=` at index 0 is ignored cleanly, indented `#`/`;` comment lines are skipped (not appended to addopts), and multi-space python_files produces no empty entries
    const iniEdge = await parsePythonRepoConfig(["pytest.ini"], async () =>
      [
        "[pytest]",
        "= ignored",
        "pythonpath = src_a",
        "python_files = spec_*.py  *_spec.py",
        "addopts =",
        "  -q",
        "  # --doctest-modules",
        "  ; --testmon",
        "",
      ].join("\n"),
    );
    expect(iniEdge).toEqual({ ok: true, roots: ["src_a", ""], pythonFiles: ["spec_*.py", "*_spec.py"] });
  });
});

describe("python provider — graph resolution, src/, conftest, renames, cycles, testmon, and integration", () => {
  test("detects markers among mixed files, resolves src/ layout, relative .. imports, conftest scoping, renames, deletions, and deterministic sorting", async () => {
    const provider = createPythonProvider();
    expect(
      await provider.detect(
        makeRepo({ baseBlobs: { "pyproject.toml": "", "pkg/a.py": "" }, candBlobs: { "pkg/a.py": "" } }),
      ),
    ).toBe(true);
    expect(
      await provider.detect(
        makeRepo({ baseBlobs: { "pkg/a.py": "" }, candBlobs: { "pytest.ini": "", "pkg/a.py": "" } }),
      ),
    ).toBe(true);
    expect(await provider.detect(makeRepo({ baseBlobs: { "a.ts": "" }, candBlobs: { "a.ts": "" } }))).toBe(false);

    // No .py touches -> empty targets, exact confidence even if config/source has hazards
    const noPy = await runPy({
      changed: [{ path: "docs/readme.md", status: "M" }],
      baseBlobs: { "pyproject.toml": "[broken", "pkg/a.py": "eval(x)\n" },
      candBlobs: { "pyproject.toml": "[broken", "pkg/a.py": "eval(x)\n" },
    });
    expect(noPy.targets).toEqual([]);
    expect(noPy.claimed).toEqual([]);
    expect(noPy.confidence).toBe("exact");

    // src/ layout + relative `from .. import core` + conftest (root + subdir) + conftest sibling helper + renames + deletions + sorting + blob cache reuse
    const baseBlobs: Record<string, string> = {
      "pyproject.toml": "",
      "conftest.py": "ROOT = 1\n",
      "src/pkg/__init__.py": "from .core import val\n",
      "src/pkg/core.py": "val = 1\n",
      "src/pkg/sub/__init__.py": "",
      "src/pkg/sub/leaf.py": "from .. import core\n",
      "src/pkg/old_mod.py": "OLD = 1\n",
      "src/pkg/deleted_mod.py": "DEL = 1\n",
      "src/pkg/wrapper.py": "from pkg.old_mod import OLD\n",
      "src/pkg/del_consumer.py": "from pkg.deleted_mod import DEL\n",
      "tests/unit/conftest.py": "import helper\n",
      "tests/unit/helper.py": "H = 1\n",
      "tests/unit/test_z.py": "from pkg.sub.leaf import core\nfrom pkg.del_consumer import X\n",
      "tests/unit/test_a.py": "from pkg.wrapper import W\nimport tests.unit.conftest\n",
      "tests/other/test_other.py": "def test_o(): pass\n",
    };
    const candBlobs: Record<string, string> = {
      ...baseBlobs,
      "src/pkg/core.py": "val = 2\n",
      "src/pkg/new_mod.py": "OLD = 2\n",
      "src/pkg/wrapper.py": "from pkg.new_mod import OLD\nW = OLD\n",
      "src/pkg/del_consumer.py": "X = 1\n",
    };
    delete candBlobs["src/pkg/old_mod.py"];
    delete candBlobs["src/pkg/deleted_mod.py"];

    // 1. Verify readBlob caching (unchanged files read once from head, changed files read from base too)
    const reads: string[] = [];
    const srcOut = await runPy({
      changed: [
        { path: "src/pkg/deleted_mod.py", status: "D" },
        { path: "src/pkg/del_consumer.py", status: "M" },
        { path: "src/pkg/core.py", status: "M" },
        { path: "src/pkg/new_mod.py", oldPath: "src/pkg/old_mod.py", status: "R" },
        { path: "src/pkg/wrapper.py", status: "M" },
      ],
      baseBlobs,
      candBlobs,
      baseFilesOrder: Object.keys(baseBlobs).reverse(),
      candFilesOrder: [...Object.keys(candBlobs).reverse(), ""],
      onRead: (rev: string, path: string) => reads.push(`${rev === "2".repeat(40) ? "H" : "B"}:${path}`),
    });
    expect(srcOut.confidence, srcOut.forceFullReasons?.join("; ")).toBe("exact");
    expect(srcOut.claimed).toEqual([
      "src/pkg/core.py",
      "src/pkg/del_consumer.py",
      "src/pkg/deleted_mod.py",
      "src/pkg/new_mod.py",
      "src/pkg/old_mod.py",
      "src/pkg/wrapper.py",
    ]);
    expect(srcOut.targets.map((t: { id: string }) => t.id)).toEqual([
      "python:tests/unit/test_a.py",
      "python:tests/unit/test_z.py",
    ]);
    // Both H and B are always read (never reuses candidate blobs for base on diverged branches)
    expect(reads.filter((r: string) => r.endsWith(":tests/other/test_other.py"))).toEqual([
      "H:tests/other/test_other.py",
      "B:tests/other/test_other.py",
    ]);
    expect(reads.filter((r: string) => r.endsWith(":src/pkg/core.py"))).toEqual([
      "H:src/pkg/core.py",
      "B:src/pkg/core.py",
    ]);
    // test_a has renamed-from and renamed-to reasons; test_z has deleted_mod.py in files AND exact sorted reasons
    const targetA = srcOut.targets[0];
    const targetZ = srcOut.targets[1];
    expect(targetA?.reasons).toEqual([
      "src/pkg/core.py → src/pkg/__init__.py → python:tests/unit/test_a.py (import)",
      "src/pkg/new_mod.py → src/pkg/wrapper.py → python:tests/unit/test_a.py (import, renamed-to)",
      "src/pkg/old_mod.py → src/pkg/wrapper.py → python:tests/unit/test_a.py (import, renamed-from)",
      "src/pkg/wrapper.py → python:tests/unit/test_a.py (import)",
    ]);
    expect(targetZ?.files).toEqual([
      "conftest.py",
      "src/pkg/__init__.py",
      "src/pkg/core.py",
      "src/pkg/del_consumer.py",
      "src/pkg/deleted_mod.py",
      "src/pkg/sub/__init__.py",
      "src/pkg/sub/leaf.py",
      "tests/unit/conftest.py",
      "tests/unit/helper.py",
      "tests/unit/test_z.py",
    ]);
    expect(targetZ?.reasons).toEqual([
      "src/pkg/core.py → src/pkg/__init__.py → python:tests/unit/test_z.py (import)",
      "src/pkg/del_consumer.py → python:tests/unit/test_z.py (import)",
      "src/pkg/deleted_mod.py → src/pkg/del_consumer.py → python:tests/unit/test_z.py (import, deleted)",
    ]);

    // 2. Subdir conftest.py affects ONLY tests/unit/* (and helper imported by conftest.py too), NOT tests/other/*
    //    AND tests/unit/test_a.py has BOTH conftest and import edges from tests/unit/conftest.py (dedup + sort)!
    const subConftestOut = await runPy({
      changed: [{ path: "tests/unit/conftest.py", status: "M" }],
      baseBlobs: candBlobs,
      candBlobs,
    });
    expect(subConftestOut.targets.map((t: { id: string }) => t.id)).toEqual([
      "python:tests/unit/test_a.py",
      "python:tests/unit/test_z.py",
    ]);
    expect(subConftestOut.targets[0]?.reasons).toEqual([
      "tests/unit/conftest.py → python:tests/unit/test_a.py (conftest)",
    ]);

    const conftestHelperOut = await runPy({
      changed: [{ path: "tests/unit/helper.py", status: "M" }],
      baseBlobs: candBlobs,
      candBlobs,
    });
    expect(conftestHelperOut.targets.map((t: { id: string }) => t.id)).toEqual([
      "python:tests/unit/test_a.py",
      "python:tests/unit/test_z.py",
    ]);

    // 3. Root conftest.py affects ALL tests (including tests/other/test_other.py)
    const rootConftestOut = await runPy({
      changed: [{ path: "conftest.py", status: "M" }],
      baseBlobs: candBlobs,
      candBlobs,
    });
    expect(rootConftestOut.targets.map((t: { id: string }) => t.id)).toEqual([
      "python:tests/other/test_other.py",
      "python:tests/unit/test_a.py",
      "python:tests/unit/test_z.py",
    ]);

    // 4. conftest.py and __init__.py are excluded even if paths.tests matches all .py files
    const wideTestsOut = await runPy({
      changed: [{ path: "conftest.py", status: "M" }],
      baseBlobs: candBlobs,
      candBlobs,
      config: makeConfig(
        { enabled: true, providers: ["python"], typecheck: { mode: "verified-projects" } },
        undefined,
        { tests: ["**/*.py"] },
      ),
    });
    expect(
      wideTestsOut.targets.some((t: { id: string }) => t.id.endsWith("conftest.py") || t.id.endsWith("__init__.py")),
    ).toBe(false);

    // 5. Pure relative `from .. import core` without __init__.py re-export selects test_leaf via sub/leaf.py
    const pureRelBlobs = {
      "pyproject.toml": "",
      "src/pkg/__init__.py": "",
      "src/pkg/core.py": "V = 1\n",
      "src/pkg/sub/__init__.py": "",
      "src/pkg/sub/leaf.py": "from .. import core\n",
      "tests/test_leaf.py": "from pkg.sub.leaf import core\n",
    };
    const relOut = await runPy({
      changed: [{ path: "src/pkg/core.py", status: "M" }],
      baseBlobs: pureRelBlobs,
      candBlobs: pureRelBlobs,
    });
    expect(relOut.targets[0]?.reasons).toEqual([
      "src/pkg/core.py → src/pkg/sub/leaf.py → python:tests/test_leaf.py (import)",
    ]);
  });

  test("handles __future__, external imports, root modules, cycles, package+submodule from-imports, deleted tests, unborn base, and pytest argv resolution", async () => {
    const richBlobs: Record<string, string> = {
      "pyproject.toml": "",
      "topmod.py": "T = 1\n",
      "pkg/__init__.py": "VERSION = 1\n",
      "pkg/sub/__init__.py": "",
      "pkg/sub/a.py":
        "from __future__ import annotations\nimport __future__\nimport os\nfrom json import loads\nimport pkg.sub.a\nfrom pkg.sub import b\nimport sibling\n",
      "pkg/sub/sibling.py": "S = 1\n",
      "pkg/sub/b.py": "from pkg.sub import a\n",
      "pkg/empty/__init__.py": "E = 1\n",
      "ns/x.py": "X = 1\n",
      "ns/y.py": "Y = 1\n",
      "tests/helper.py": "from pkg.sub.a import *\n",
      "tests/test_cycle.py":
        "import helper\nfrom pkg.empty import *\nfrom pkg import sub, VERSION\nfrom ns import x, y\nimport topmod\n",
      "tests/test_deleted.py": "def test_del(): pass\n",
    };
    const candWithoutDeleted = { ...richBlobs };
    delete candWithoutDeleted["tests/test_deleted.py"];

    // 1. Cycle produces EXACT single shortest chain (kills visited.has mutation!) + sibling ignored for non-test pkg/sub/a.py
    const cycleOut = await runPy({
      changed: [
        { path: "pkg/sub/a.py", status: "M" },
        { path: "tests/test_cycle.py", status: "M" },
      ],
      baseBlobs: richBlobs,
      candBlobs: candWithoutDeleted,
    });
    expect(cycleOut.confidence).toBe("exact");
    expect(cycleOut.targets.map((t: { id: string }) => t.id)).toEqual(["python:tests/test_cycle.py"]);
    expect(cycleOut.targets[0]?.files).toEqual([
      "ns/x.py",
      "ns/y.py",
      "pkg/__init__.py",
      "pkg/empty/__init__.py",
      "pkg/sub/__init__.py",
      "pkg/sub/a.py",
      "pkg/sub/b.py",
      "tests/helper.py",
      "tests/test_cycle.py",
      "topmod.py",
    ]);
    expect(cycleOut.targets[0]?.reasons).toEqual([
      "pkg/sub/a.py → tests/helper.py → python:tests/test_cycle.py (import)",
      "tests/test_cycle.py → python:tests/test_cycle.py (test-file)",
    ]);

    // Non-test pkg/sub/a.py did NOT resolve sibling pkg/sub/sibling.py
    const nonTestSibling = await runPy({
      changed: [{ path: "pkg/sub/sibling.py", status: "M" }],
      baseBlobs: candWithoutDeleted,
      candBlobs: candWithoutDeleted,
    });
    expect(nonTestSibling.targets).toEqual([]);

    // 2. Deleted test file is claimed but NOT emitted as a runnable pytest target
    const delTestOut = await runPy({
      changed: [{ path: "tests/test_deleted.py", status: "D" }],
      baseBlobs: richBlobs,
      candBlobs: candWithoutDeleted,
    });
    expect(delTestOut.claimed).toEqual(["tests/test_deleted.py"]);
    expect(delTestOut.targets).toEqual([]);

    // 3. Unborn / pre-Python base (no base .py files) skips base snapshot graph cleanly
    const unbornOut = await runPy({
      changed: [{ path: "pkg/sub/a.py", status: "A" }],
      baseBlobs: { "pyproject.toml": "[unclosed\n" },
      candBlobs: candWithoutDeleted,
    });
    expect(unbornOut.confidence).toBe("exact");
    expect(unbornOut.targets.map((t: { id: string }) => t.id)).toEqual(["python:tests/test_cycle.py"]);

    // 4. Ancestor __init__.py change propagates through submodule imports
    const initOut = await runPy({
      changed: [{ path: "pkg/__init__.py", status: "M" }],
      baseBlobs: richBlobs,
      candBlobs: candWithoutDeleted,
    });
    expect(initOut.targets.map((t: { id: string }) => t.id)).toEqual(["python:tests/test_cycle.py"]);

    // 5. testRelated invoking pytest (including /usr/bin/pytest), safe -p plugin, and non-pytest fallback
    const relatedOut = await runPy({
      changed: [{ path: "pkg/sub/a.py", status: "M" }],
      baseBlobs: richBlobs,
      candBlobs: candWithoutDeleted,
      config: makeConfig(
        { enabled: true, providers: ["python"], typecheck: { mode: "verified-projects" } },
        { test: ["pnpm", "test"], testRelated: ["/usr/bin/pytest", "-p", "no:cacheprovider", "testmon"] },
      ),
    });
    expect(relatedOut.confidence).toBe("exact");
    expect(relatedOut.targets[0]?.commands.test).toEqual([
      "/usr/bin/pytest",
      "-p",
      "no:cacheprovider",
      "testmon",
      "tests/test_cycle.py",
    ]);

    const polyglotOut = await runPy({
      changed: [{ path: "pkg/sub/a.py", status: "M" }],
      baseBlobs: richBlobs,
      candBlobs: candWithoutDeleted,
      config: makeConfig(
        { enabled: true, providers: ["python"], typecheck: { mode: "verified-projects" } },
        { test: ["pnpm", "test"] },
      ),
    });
    expect(polyglotOut.confidence).toBe("exact");
    expect(polyglotOut.targets[0]?.commands.test).toEqual(["pytest", "tests/test_cycle.py"]);
  });

  test("fails closed on unresolved local/relative imports, unproved star imports, unreadable blobs, base hazards, and pytest-testmon with sorted output", async () => {
    const failCases: readonly [string, Record<string, string>, string][] = [
      [
        "unresolved absolute local import",
        {
          "pyproject.toml": "",
          "pkg/__init__.py": "",
          "pkg/a.py": "import pkg.missing\n",
          "tests/test_z.py": "import pkg.a\n",
          "tests/test_a.py": "import pkg.a\n",
        },
        "unresolved local import 'pkg.missing'",
      ],
      [
        "unresolved root module submodule import",
        {
          "pyproject.toml": "",
          "topmod.py": "X = 1\n",
          "tests/test_z.py": "import topmod.missing\n",
          "tests/test_a.py": "import topmod\n",
        },
        "unresolved local import 'topmod.missing'",
      ],
      [
        "unresolved local from-import",
        {
          "pyproject.toml": "",
          "pkg/__init__.py": "",
          "pkg/a.py": "from pkg.missing import fn\n",
          "tests/test_z.py": "import pkg.a\n",
          "tests/test_a.py": "import pkg.a\n",
        },
        "unresolved local import 'pkg.missing'",
      ],
      [
        "namespace package missing submodule",
        {
          "pyproject.toml": "",
          "ns/a.py": "X = 1\n",
          "tests/test_z.py": "from ns import a, missing\n",
          "tests/test_a.py": "import ns.a\n",
        },
        "unresolved local import from 'ns'",
      ],
      [
        "relative beyond top-level package (root)",
        {
          "pyproject.toml": "",
          "root_mod.py": "from . import other\n",
          "tests/test_z.py": "import root_mod\n",
          "tests/test_a.py": "import root_mod\n",
        },
        "relative import beyond top-level package",
      ],
      [
        "relative beyond top-level package (pkg)",
        {
          "pyproject.toml": "",
          "pkg/a.py": "from .. import other\n",
          "tests/test_z.py": "import pkg.a\n",
          "tests/test_a.py": "import pkg.a\n",
        },
        "relative import beyond top-level package",
      ],
      [
        "unresolved relative import",
        {
          "pyproject.toml": "",
          "pkg/a.py": "from .missing import x\n",
          "tests/test_z.py": "import pkg.a\n",
          "tests/test_a.py": "import pkg.a\n",
        },
        "unresolved relative import 'missing'",
      ],
      [
        "unresolved dot-only relative import without __init__.py",
        {
          "pyproject.toml": "",
          "pkg/a.py": "from . import missing\n",
          "tests/test_z.py": "import pkg.a\n",
          "tests/test_a.py": "import pkg.a\n",
        },
        "unresolved relative import '.'",
      ],
      [
        "unproved wildcard package import with submodules",
        {
          "pyproject.toml": "",
          "pkg/__init__.py": "",
          "pkg/sub.py": "X = 1\n",
          "tests/test_z.py": "from pkg import *\n",
          "tests/test_a.py": "import pkg.sub\n",
        },
        "unproved wildcard package import",
      ],
      [
        "unproved wildcard external/unknown import",
        {
          "pyproject.toml": "",
          "pkg/a.py": "from third_party import *\n",
          "tests/test_z.py": "import pkg.a\n",
          "tests/test_a.py": "import pkg.a\n",
        },
        "unproved wildcard import 'from third_party import *'",
      ],
      [
        "unproved wildcard relative import without __init__.py",
        {
          "pyproject.toml": "",
          "pkg/a.py": "from . import *\n",
          "tests/test_z.py": "import pkg.a\n",
          "tests/test_a.py": "import pkg.a\n",
        },
        "unproved wildcard import 'from . import *'",
      ],
      [
        "invalid config triggers fail-closed with fallback tests",
        {
          "pyproject.toml": "[unclosed\n",
          "pkg/a.py": "X = 1\n",
          "tests/test_z.py": "import pkg.a\n",
          "tests/test_a.py": "import pkg.a\n",
        },
        "malformed section header",
      ],
    ];
    for (const [label, blobs, expected] of failCases) {
      const changedPaths = Object.keys(blobs)
        .filter((k: string) => k.endsWith(".py"))
        .reverse();
      const out = await runPy({
        changed: changedPaths.slice(0, 2).map((path: string) => ({ path, status: "M" as const })),
        baseBlobs: blobs,
        candBlobs: blobs,
        candFilesOrder: Object.keys(blobs).reverse(),
      });
      expect(out.confidence, label).toBe("heuristic");
      expect(out.conservativeCoverage, label).toBe(false);
      expect(out.forceFullReasons?.length, label).toBe(1);
      expect(out.forceFullReasons?.[0], label).toContain(expected);
      expect(
        out.targets.map((t: { id: string }) => t.id),
        label,
      ).toEqual(["python:tests/test_a.py", "python:tests/test_z.py"]);
      expect(out.claimed, label).toEqual([...out.claimed].sort());
      expect(out.targets[0]?.files, label).toEqual([...(out.targets[0]?.files ?? [])].sort());
      expect(out.targets[0]?.reasons, label).toEqual(
        out.claimed.map(
          (f: string) => `${f} → python:tests/test_a.py (conservative-full: ${out.forceFullReasons?.[0]})`,
        ),
      );
    }

    // Unreadable candidate blob and unreadable base blob both fail closed
    const validBlobs = { "pyproject.toml": "", "pkg/a.py": "X = 1\n", "tests/test_a.py": "import pkg.a\n" };
    const unreadCand = await runPy({
      changed: [{ path: "pkg/a.py", status: "M" }],
      baseBlobs: validBlobs,
      candBlobs: validBlobs,
      unreadableCand: ["pkg/a.py"],
    });
    expect(unreadCand.confidence).toBe("heuristic");
    expect(unreadCand.forceFullReasons?.[0]).toContain("unreadable Python source blob: pkg/a.py");

    const unreadBase = await runPy({
      changed: [{ path: "pkg/a.py", status: "M" }],
      baseBlobs: validBlobs,
      candBlobs: validBlobs,
      unreadableBase: ["pkg/a.py"],
    });
    expect(unreadBase.confidence).toBe("heuristic");
    expect(unreadBase.forceFullReasons?.[0]).toContain("unreadable Python source blob: pkg/a.py");

    // Base hazard fails closed even when candidate is clean
    const baseHazard = await runPy({
      changed: [{ path: "pkg/a.py", status: "M" }],
      baseBlobs: { ...validBlobs, "pkg/a.py": "eval(x)\n" },
      candBlobs: validBlobs,
    });
    expect(baseHazard.confidence).toBe("heuristic");
    expect(baseHazard.forceFullReasons?.[0]).toContain("dynamic eval call");

    // pytest-testmon in gates.test or gates.testRelated fails closed and never emits --testmon
    for (const gateOverride of [
      { test: ["pytest", "--testmon"] },
      { test: ["pytest", "--testmon=1"] },
      { test: ["pytest-testmon"] },
      { test: ["pytest", "-ptestmon"] },
      { test: ["pytest", "-p", "testmon"] },
      { test: ["pytest"], testRelated: ["pytest", "--testmon"] },
    ]) {
      const tmOut = await runPy({
        changed: [{ path: "pkg/a.py", status: "M" }],
        baseBlobs: validBlobs,
        candBlobs: validBlobs,
        config: makeConfig(
          { enabled: true, providers: ["python"], typecheck: { mode: "verified-projects" } },
          gateOverride,
        ),
      });
      expect(tmOut.confidence).toBe("heuristic");
      expect(tmOut.forceFullReasons?.[0]).toContain("pytest-testmon");
      expect(tmOut.targets[0]?.commands.test).toEqual(["pytest", "tests/test_a.py"]);
    }
  });

  test("covers model.ts forceFullReasons fallback, shared expandChangedPaths, forceFull.ts patterns, and gitDiff.ts STAGED readBlob", async () => {
    expect(expandChangedPaths).toBe(expandChangedPathsFromForceFull);
    const cfg = makeConfig({ enabled: true, providers: ["glob"], typecheck: { mode: "verified-projects" } });
    const autoCfg = makeConfig({ enabled: true, providers: "auto", typecheck: { mode: "verified-projects" } });
    expect(resolveProviders(autoCfg).map((p: { id: string }) => p.id)).toContain("python");
    expect(classifyForceFullPath("requirements.txt", cfg)?.group).toBe("lock-toolchain");
    expect(classifyForceFullPath("requirements-dev.txt", cfg)?.group).toBe("lock-toolchain");
    expect(classifyForceFullPath("pytest.ini", cfg)?.group).toBe("root-build");
    expect(classifyForceFullPath("tox.ini", cfg)?.group).toBe("root-build");

    const blankReasonProvider: AffectedProvider = {
      id: "blank-heur",
      async detect() {
        return true;
      },
      async affected() {
        return {
          targets: [],
          claimed: ["a.py"],
          precision: "file",
          confidence: "heuristic",
          forceFullReasons: ["   "],
          typecheckGraph: { status: "unavailable", reason: "none" },
        };
      },
    };
    const customReasonProvider: AffectedProvider = {
      ...blankReasonProvider,
      id: "custom-heur",
      async affected() {
        return {
          targets: [],
          claimed: ["a.py"],
          precision: "file",
          confidence: "heuristic",
          forceFullReasons: ["  explicit unproved reason  ", "   ", "second reason"],
          typecheckGraph: { status: "unavailable", reason: "none" },
        };
      },
    };
    const diff: DiffCollection = {
      base: "1".repeat(40),
      head: "2".repeat(40),
      branch: "ticket/py-19",
      baseBranchPush: false,
      staged: false,
      changedFiles: [{ path: "a.py", status: "M" }],
      baseFiles: ["a.py"],
      candidateFiles: ["a.py"],
      evaluatedFiles: ["a.py"],
      snapshotHash: `sha256-${"a".repeat(64)}`,
      readContent: async () => undefined,
      readBlob: async () => undefined,
    };
    const blankModel = await evaluateChangeModel({
      root: "/repo",
      config: cfg,
      diff,
      providers: [blankReasonProvider],
    });
    expect(blankModel.forceFull?.reason).toContain("reports heuristic confidence without proved conservative coverage");
    const customModel = await evaluateChangeModel({
      root: "/repo",
      config: cfg,
      diff,
      providers: [customReasonProvider],
    });
    expect(customModel.forceFull?.reason).toBe("explicit unproved reason");
    expect(
      customModel.forceFull?.triggers
        .filter((t: { provider?: string }) => t.provider === "custom-heur")
        .map((t: { reason: string }) => t.reason),
    ).toEqual(["explicit unproved reason", "second reason"]);

    // collectStagedDiff readBlob handles both STAGED (":path") and commit sha ("sha:path")
    const sha = "a".repeat(40);
    const stagedOid = "b".repeat(40);
    const { host } = responderHost(
      [
        [({ args }: { args: string[] }) => args[0] === "symbolic-ref", { stdout: "ticket/py-19\n" }],
        [({ args }: { args: string[] }) => args[0] === "rev-parse", { stdout: `${sha}\n` }],
        [({ args }: { args: string[] }) => args[0] === "diff", { stdout: "M\0pkg/a.py\0" }],
        [({ args }: { args: string[] }) => args[0] === "ls-files", { stdout: `100644 ${stagedOid} 0\tpkg/a.py\0` }],
        [({ args }: { args: string[] }) => args[0] === "ls-tree", { stdout: `100644 blob ${sha}\tpkg/a.py\0` }],
        [({ args }: { args: string[] }) => args[0] === "show" && args[1] === ":pkg/a.py", { stdout: "staged-py" }],
        [({ args }: { args: string[] }) => args[0] === "show" && args[1] === `${sha}:pkg/a.py`, { stdout: "base-py" }],
      ],
      "/repo",
    );
    const staged = await collectStagedDiff("/repo", { host, env: cleanAffectedEnv() });
    expect(staged.ok).toBe(true);
    if (staged.ok) {
      expect(await staged.diff.readBlob("STAGED", "pkg/a.py")).toBe("staged-py");
      expect(await staged.diff.readBlob(sha, "pkg/a.py")).toBe("base-py");
    }

    // Undefined forceFullReasons triggers default fallback message in model.ts
    const undefReasonProvider: AffectedProvider = {
      ...blankReasonProvider,
      id: "undef-heur",
      async affected() {
        return {
          targets: [],
          claimed: ["a.py"],
          precision: "file",
          confidence: "heuristic",
          typecheckGraph: { status: "unavailable", reason: "none" },
        };
      },
    };
    const undefModel = await evaluateChangeModel({
      root: "/repo",
      config: cfg,
      diff,
      providers: [undefReasonProvider],
    });
    expect(undefModel.forceFull?.reason).toContain("reports heuristic confidence without proved conservative coverage");
  });

  test("kills remaining boundary, sorting, and edge-case mutants across pythonParser, pythonConfig, and python", async () => {
    // Parser edge killers
    expect(parsePythonSource("exec[0]\neval[0]\n")).toEqual({ imports: [], hazards: [] });
    expect(parsePythonSource("from a import [b]\n").hazards).toContain("malformed from-import target");
    expect(parsePythonSource("x = 1 \\ \n").hazards).toContain("invalid backslash outside string");
    expect(parsePythonSource('s = ""\n')).toEqual({ imports: [], hazards: [] });
    expect(parsePythonSource("import\tmod_tab\n")).toEqual({
      imports: [{ kind: "import", module: "mod_tab" }],
      hazards: [],
    });
    expect(parsePythonSource('f"{{__import__(x)}}"\n')).toEqual({ imports: [], hazards: [] });
    expect(parsePythonSource('import pkg "as" x\n').hazards).toContain("malformed import statement");
    expect(parsePythonSource('from pkg "import" a\n').hazards).toContain("malformed from-import statement");
    expect(parsePythonSource("from a import 1 as b\n").hazards).toContain("malformed from-import target");
    expect(parsePythonSource("from a import \n").hazards).toContain("malformed from-import target");
    expect(parsePythonSource("from a import (b) c\n").hazards).toContain("malformed from-import target");
    expect(parsePythonSource("from a import (b]\n").hazards).toContain("malformed from-import target");
    expect(parsePythonSource('importlib.import_module("pkg.a"]\n').hazards).toContain(
      "non-literal importlib.import_module call",
    );
    expect(parsePythonSource("from sys import path as p\nobj.p.append('ok')\n")).toEqual({
      imports: [{ kind: "from", level: 0, module: "sys", names: ["path"], isStar: false }],
      hazards: [],
    });
    expect(parsePythonSource("from a import b)\n").hazards).toContain("malformed from-import target");
    expect(parsePythonSource("from a import (b, , c)\n").hazards).toContain("malformed from-import target");
    expect(parsePythonSource("from importlib import reload\nreload(x)\n")).toEqual({
      imports: [{ kind: "from", level: 0, module: "importlib", names: ["reload"], isStar: false }],
      hazards: [],
    });
    expect(parsePythonSource("sys.path[0]").hazards).toEqual([]);
    expect(parsePythonSource("sys.path =").hazards).toContain("sys.path mutation");
    expect(parsePythonSource("sys.path +").hazards).toEqual([]);
    expect(parsePythonSource("sys.path.").hazards).toEqual([]);
    expect(parsePythonSource("a.b.sys.path.append(1)\n").hazards).toContain("sys.path mutation");
    expect(parsePythonSource("sys.path(1)\na[0] = 1\n").hazards).toEqual([]);
    expect(parsePythonSource("a = [0]\nsys.path[0]\n").hazards).toEqual([]);
    expect(parsePythonSource("pytest_plugins =").hazards).toContain("dynamic pytest_plugins declaration");
    expect(parsePythonSource("sys.").hazards).toEqual([]);
    expect(parsePythonSource("sys + path.append(1)\n").hazards).toEqual([]);
    expect(parsePythonSource("sys.argv = []\n").hazards).toEqual([]);
    expect(parsePythonSource('"eval"(x)\n"__import__"(x)\n')).toEqual({ imports: [], hazards: [] });
    expect(parsePythonSource(".exec(x)\n").hazards).toEqual([]);
    expect(parsePythonSource("importlib.import_module(").hazards).toContain("non-literal importlib.import_module call");
    expect(parsePythonSource('importlib.import_module("pkg.a"').hazards).toContain(
      "non-literal importlib.import_module call",
    );

    // Provider killers:
    // 1. findMatchingRoot stripping "src/" is essential for localTopLevels & relative beyond-root
    const srcMissing = await runPy({
      changed: [{ path: "src/pkg/a.py", status: "M" }],
      baseBlobs: { "pyproject.toml": "", "src/pkg/a.py": "import pkg.missing\n", "tests/test_a.py": "import pkg.a\n" },
      candBlobs: { "pyproject.toml": "", "src/pkg/a.py": "import pkg.missing\n", "tests/test_a.py": "import pkg.a\n" },
    });
    expect(srcMissing.forceFullReasons?.[0]).toContain("unresolved local import 'pkg.missing'");

    const srcBeyond = await runPy({
      changed: [{ path: "src/pkg/a.py", status: "M" }],
      baseBlobs: { "pyproject.toml": "", "src/pkg/a.py": "from .. import x\n", "tests/test_a.py": "import pkg.a\n" },
      candBlobs: { "pyproject.toml": "", "src/pkg/a.py": "from .. import x\n", "tests/test_a.py": "import pkg.a\n" },
    });
    expect(srcBeyond.forceFullReasons?.[0]).toContain("relative import beyond top-level package");

    // 2a. Module file with same name as subdir (no __init__.py) allows `from pkg.a import *` (kills isPackage = true)
    const modOnlyBlobs = {
      "pyproject.toml": "",
      "pkg/__init__.py": "",
      "pkg/a.py": "X = 1\n",
      "pkg/a/child.py": "C = 1\n",
      "tests/test_star.py": "from pkg.a import *\n",
    };
    const modOnly = await runPy({
      changed: [{ path: "pkg/a.py", status: "M" }],
      baseBlobs: modOnlyBlobs,
      candBlobs: modOnlyBlobs,
    });
    expect(modOnly.confidence, modOnly.forceFullReasons?.join("; ")).toBe("exact");
    expect(modOnly.targets.map((t: { id: string }) => t.id)).toEqual(["python:tests/test_star.py"]);
    expect(modOnly.targets[0]?.files).toEqual(["pkg/__init__.py", "pkg/a.py", "tests/test_star.py"]);

    // 2b. Package __init__.py takes precedence over module .py matching real Python FileFinder (and fails closed on star-import with submodules)
    const pkgWinsBlobs = {
      "pyproject.toml": "",
      "pkg/__init__.py": "",
      "pkg/a.py": "X = 1\n",
      "pkg/a/__init__.py": "Y = 1\n",
      "pkg/a/child.py": "C = 1\n",
      "tests/test_star.py": "from pkg.a import *\n",
    };
    const pkgWinsStar = await runPy({
      changed: [{ path: "pkg/a/__init__.py", status: "M" }],
      baseBlobs: pkgWinsBlobs,
      candBlobs: pkgWinsBlobs,
    });
    expect(pkgWinsStar.forceFullReasons?.[0]).toContain("unproved wildcard package import");

    // 2c. Leading-dash test file uses `./` prefix in both narrow and fail-closed modes, and gates.test/testRelated flags fail closed
    const dashBlobs = {
      "pyproject.toml": "",
      "pkg/a.py": "X = 1\n",
      "-k_test.py": "import pkg.a\n",
    };
    const dashOut = await runPy({
      changed: [{ path: "pkg/a.py", status: "M" }],
      baseBlobs: dashBlobs,
      candBlobs: dashBlobs,
    });
    expect(dashOut.targets[0]?.commands.test).toEqual(["pytest", "./-k_test.py"]);
    const dashFailOut = await runPy({
      changed: [{ path: "pkg/a.py", status: "M" }],
      baseBlobs: dashBlobs,
      candBlobs: dashBlobs,
      config: makeConfig(
        { enabled: true, providers: ["python"], typecheck: { mode: "verified-projects" } },
        { testRelated: ["pytest", "-p", "custom"], test: ["pytest"] },
      ),
    });
    expect(dashFailOut.forceFullReasons?.[0]).toContain("unsupported pytest plugin flag");
    expect(dashFailOut.targets[0]?.commands.test).toEqual(["pytest", "./-k_test.py"]);
    expect(checkAddoptsTokens(["-q", "-p", "no:cacheprovider"], "gates.test")).toBeUndefined();
    expect(checkAddoptsTokens(["--doctest-modules"], "gates.test")).toContain("--doctest-modules");

    // 2d. collectForwardInputs does not revisit cyclic nodes (kills visited.has(dep) continue mutant)
    let depLookups = 0;
    const cyclicDeps: ReadonlyMap<string, ReadonlySet<string>> = {
      size: 2,
      entries: () => [][Symbol.iterator](),
      forEach: () => {},
      has: () => true,
      keys: () => [][Symbol.iterator](),
      values: () => [][Symbol.iterator](),
      [Symbol.iterator]: () => [][Symbol.iterator](),
      get: (key: string) => {
        depLookups += 1;
        return new Set(key === "a.py" ? ["b.py"] : ["a.py"]);
      },
    };
    const allCycleNodes = new Set(["a.py", "b.py", "c.py", "d.py", "e.py"]);
    expect(collectForwardInputs("a.py", cyclicDeps, allCycleNodes).sort()).toEqual(["a.py", "b.py"]);
    expect(depLookups).toBe(2);

    // 2e. Enclosing __init__.py stops at non-package boundary (outer/__init__.py NOT pulled into outer/inner/test_x.py)
    const boundaryInitBlobs = {
      "pyproject.toml": "",
      "outer/__init__.py": "O = 1\n",
      "outer/inner/test_x.py": "def test_x(): pass\n",
    };
    const boundaryOut = await runPy({
      changed: [{ path: "outer/__init__.py", status: "M" }],
      baseBlobs: boundaryInitBlobs,
      candBlobs: boundaryInitBlobs,
    });
    expect(boundaryOut.targets).toEqual([]);

    // 2f. Unresolved import inside test basedir fails closed via basedir localTopLevels, and pytest basedir with nested package resolves cleanly
    const basedirLocalFail = await runPy({
      changed: [{ path: "tests/helper_a.py", status: "M" }],
      baseBlobs: {
        "pyproject.toml": "",
        "tests/sub/__init__.py": "",
        "tests/sub/test_s.py": "import helper_a\n",
        "tests/helper_a.py": "import sub.missing\n",
      },
      candBlobs: {
        "pyproject.toml": "",
        "tests/sub/__init__.py": "",
        "tests/sub/test_s.py": "import helper_a\n",
        "tests/helper_a.py": "import sub.missing\n",
      },
    });
    expect(basedirLocalFail.forceFullReasons?.[0]).toContain("unresolved local import 'sub.missing'");

    // 3. Outer __init__.py ancestor when middle dir is namespace package (kills subHit.ancestors add)
    const nsAncBlobs = {
      "pyproject.toml": "",
      "outer/__init__.py": "O = 1\n",
      "outer/mid/leaf.py": "L = 1\n",
      "tests/test_ns_anc.py": "from outer.mid import leaf\n",
    };
    const nsAnc = await runPy({
      changed: [{ path: "outer/__init__.py", status: "M" }],
      baseBlobs: nsAncBlobs,
      candBlobs: nsAncBlobs,
    });
    expect(nsAnc.targets.map((t: { id: string }) => t.id)).toEqual(["python:tests/test_ns_anc.py"]);

    // 4. Non-.py files filtered out (README.md with invalid Python), deterministic file sort picks pkg/a.py hazard over pkg/z.py
    const nonPyBlobs = {
      "pyproject.toml": "",
      "README.md": "(\n",
      "pkg/z.py": "eval(z)\n",
      "pkg/a.py": "eval(a)\n",
      "tests/test_z.py": "def test_z(): pass\n",
      "tests/test_a.py": "def test_a(): pass\n",
    };
    const hazardSort = await runPy({
      changed: [
        { path: "pkg/z.py", status: "M" },
        { path: "pkg/a.py", status: "M" },
      ],
      baseBlobs: nonPyBlobs,
      candBlobs: nonPyBlobs,
      candFilesOrder: ["README.md", "pyproject.toml", "pkg/z.py", "pkg/a.py", "tests/test_z.py", "tests/test_a.py"],
    });
    expect(hazardSort.forceFullReasons).toEqual(["dynamic eval call in pkg/a.py"]);
    expect(hazardSort.claimed).toEqual(["pkg/a.py", "pkg/z.py"]);
    expect(hazardSort.targets.map((t: { id: string }) => t.id)).toEqual([
      "python:tests/test_a.py",
      "python:tests/test_z.py",
    ]);
    expect(hazardSort.targets[0]?.files).toEqual(["pkg/a.py", "pkg/z.py", "tests/test_a.py"]);

    // Clean repo with README.md invalid Python does NOT fail closed (kills .filter(endsWith(".py")))
    const readmeClean = {
      "pyproject.toml": "",
      "README.md": "(\n",
      "pkg/z.py": "Z = 1\n",
      "pkg/a.py": "A = 1\n",
      "tests/test_order.py": "import pkg.z\nimport pkg.a\n",
    };
    const orderOut = await runPy({
      changed: [{ path: "pkg/a.py", status: "M" }],
      baseBlobs: readmeClean,
      candBlobs: readmeClean,
      config: makeConfig(
        { enabled: true, providers: ["python"], typecheck: { mode: "verified-projects" } },
        { test: ["uv", "run", "pytest"] },
      ),
    });
    expect(orderOut.confidence).toBe("exact");
    expect(orderOut.targets[0]?.files).toEqual(["pkg/a.py", "pkg/z.py", "tests/test_order.py"]);
    expect(orderOut.targets[0]?.commands.test).toEqual(["uv", "run", "pytest", "tests/test_order.py"]);

    // 5. Rename overwriting an existing file reads base content of overwritten path (kills baseChanged.add(path))
    const overwriteBase = {
      "pyproject.toml": "",
      "pkg/a.py": "A = 1\n",
      "pkg/b.py": "import pkg.c\n",
      "pkg/c.py": "C = 1\n",
      "tests/test_b.py": "import pkg.b\n",
    };
    const overwriteCand = {
      "pyproject.toml": "",
      "pkg/b.py": "A = 1\n",
      "pkg/c.py": "C = 1\n",
      "tests/test_b.py": "import pkg.b\n",
    };
    const overwriteOut = await runPy({
      changed: [
        { path: "pkg/b.py", oldPath: "pkg/a.py", status: "R" },
        { path: "pkg/c.py", status: "M" },
      ],
      baseBlobs: overwriteBase,
      candBlobs: overwriteCand,
    });
    expect(overwriteOut.targets[0]?.reasons.some((r: string) => r.includes("pkg/c.py"))).toBe(true);

    // 6. Parser mutant killers for new constructs
    expect(parsePythonSource('x = "a\\b\nc"\n').hazards).toContain("unterminated string literal");
    expect(parsePythonSource('x = "a\\\r" + __import__(y)\n').hazards).toContain("dynamic __import__ call");
    expect(parsePythonSource('x = f"{sys.path\\\n.append(1)}"\n').hazards).toContain("sys.path mutation");
    expect(parsePythonSource('x = """a\\"""b"""\n')).toEqual({ imports: [], hazards: [] });
    expect(parsePythonSource('x = f"""{a == ""\\\n}"""\n')).toEqual({ imports: [], hazards: [] });
    expect(parsePythonSource('x = f"""{sys.path\\\r\n.append(1)}"""\n').hazards).toContain("sys.path mutation");
    expect(parsePythonSource('x = """\na\\\r""" + __import__(y)\n').hazards).toContain("dynamic __import__ call");
    expect(parsePythonSource('s = "a\\b"\nimportlib.import_module("pkg.a")\n')).toEqual({
      imports: [{ kind: "import", module: "pkg.a" }],
      hazards: [],
    });
    expect(
      parsePythonSource(
        [
          "import foo as il\nil.util\n",
          'from other import exec as f\nf("ok")\n',
          "from pytest import fixture as fx\nfx()\n",
          "from other import importorskip as ios\nios(x)\n",
          "f(sys.path, a[0] = 1)\n",
          "foo.util\n",
          "importorskip(x)\n",
          "from pytest import importorskip as ios2\nobj.ios2(x)\n",
          "builtins.len(x)\nexec\n",
          "importlib + util\n",
          "builtins + exec\n",
          "from builtins import exec as bex\nobj.bex()\n",
          'getattr("sys", "x")\n',
        ].join(""),
      ).hazards,
    ).toEqual([]);
    expect(parsePythonSource('pytest.importorskip("pkg.a"').hazards).toContain("non-literal pytest.importorskip call");
    expect(parsePythonSource("importlib").hazards).toEqual([]);
    expect(parsePythonSource("importlib.").hazards).toEqual([]);
    expect(parsePythonSource("getattr(").hazards).toContain("unbalanced delimiters");
    const suiteRes = parsePythonSource("if __import__(x): import pkg.a\n");
    expect(suiteRes.imports).toEqual([{ kind: "import", module: "pkg.a" }]);
    expect(suiteRes.hazards).toContain("dynamic __import__ call");

    // 7. Config mutant killers for new TOML/INI features & strict TOML basic escapes
    expect(
      await parsePythonRepoConfig(
        ["pyproject.toml"],
        async () =>
          '[tool.pytest.ini_options]\npythonpath = [\n  "foo:bar",\n  """t1""",\n  "t2",\n  "p1\\np2\\tp3\\rp4",\n  """src\\\n_cont""",\n]   \npython_files = ["test_\\\\a.py", "test_\\"b.py", """test_"a.py""", """test_"x"a.py"""]\n[other.section]\npytest11 = "ok"\n',
      ),
    ).toEqual({
      ok: true,
      roots: ["foo:bar", "t1", "t2", "p1", "p2", "p3", "p4", "src_cont", ""],
      pythonFiles: ["test_\\a.py", 'test_"b.py', 'test_"a.py', 'test_"x"a.py'],
    });
    expect(await parsePythonRepoConfig(["pytest.ini"], async () => "[pytest]\npythonpathx\n")).toEqual({
      ok: true,
      roots: [""],
      pythonFiles: ["test_*.py", "*_test.py"],
    });
    expect(
      await parsePythonRepoConfig(
        ["pyproject.toml"],
        async () => '[tool.pytest.ini_options]\npythonpath = """\nsrc_tri\n"""\naddopts = """a""b -q"""\n',
      ),
    ).toEqual({ ok: true, roots: ["src_tri", ""], pythonFiles: ["test_*.py", "*_test.py"] });
    expect(
      await parsePythonRepoConfig(
        ["pyproject.toml"],
        async () => '[tool.pytest.ini_options]\npythonpath = """"""\naddopts = """a\\"b\\" -q"""\n',
      ),
    ).toEqual({ ok: true, roots: [""], pythonFiles: ["test_*.py", "*_test.py"] });
    expect(
      await parsePythonRepoConfig(["pyproject.toml"], async () => "[tool.pytest.ini_options]\npythonpath = ''''''\n"),
    ).toEqual({ ok: true, roots: [""], pythonFiles: ["test_*.py", "*_test.py"] });
    expect(
      await parsePythonRepoConfig(
        ["pyproject.toml"],
        async () => "[tool.pytest.ini_options]\npythonpath = '''lit_src'''\n",
      ),
    ).toEqual({ ok: true, roots: ["lit_src", ""], pythonFiles: ["test_*.py", "*_test.py"] });
    expect(
      await parsePythonRepoConfig(
        ["pyproject.toml"],
        async () => '[project.entry-points]\nother = { a = "b" }\n[tool.poetry.plugins]\nother = { a = "b" }\n',
      ),
    ).toEqual({ ok: true, roots: [""], pythonFiles: ["test_*.py", "*_test.py"] });
    const escHashFail = await parsePythonRepoConfig(
      ["pyproject.toml"],
      async () => '[tool.pytest.ini_options]\naddopts = "-q \\# --doctest-modules"\n',
    );
    expect(escHashFail.ok).toBe(false);
    if (!escHashFail.ok) expect(escHashFail.reason).toContain("unsupported non-literal addopts");
    const tripleHashFail = await parsePythonRepoConfig(
      ["pyproject.toml"],
      async () => '[tool.pytest.ini_options]\naddopts = """\n# --doctest-modules\n"""\n',
    );
    expect(tripleHashFail.ok).toBe(false);
    if (!tripleHashFail.ok) expect(tripleHashFail.reason).toContain("--doctest-modules");
    for (const [badToml, expected] of [
      ['[tool.pytest.ini_options]\npythonpath = """a"""b\n', "unsupported non-literal pythonpath"],
      ['[tool.pytest.ini_options]\npythonpath = b"""a"""\n', "unsupported non-literal pythonpath"],
      ["[tool.pytest.ini_options]\npythonpath = '''a'''b\n", "unsupported non-literal pythonpath"],
      ["[tool.pytest.ini_options]\npythonpath = b'''a'''\n", "unsupported non-literal pythonpath"],
      ["[tool.pytest.ini_options]\npythonpath = 12\n", "unsupported non-literal pythonpath"],
      ["[tool.setuptools]\npackage-dir = 12\n", "unsupported setuptools package-dir"],
      ['[tool.setuptools.package-dir]\npkg = "custom"\n', "remapping 'pkg'"],
    ] as const) {
      const r = await parsePythonRepoConfig(["pyproject.toml"], async () => badToml);
      expect(r.ok, badToml).toBe(false);
      if (!r.ok) expect(r.reason, badToml).toContain(expected);
    }
    // Pyproject without pytest section delegates to tox.ini; empty pytest.ini skips [pytest] and ignores [options.package_dir]
    const toxFallback = await parsePythonRepoConfig(["pyproject.toml", "tox.ini"], async (p: string) =>
      p === "pyproject.toml" ? '[project]\nname = "x"\n' : "[pytest]\npythonpath = tox_only\n",
    );
    expect(toxFallback).toEqual({ ok: true, roots: ["tox_only", ""], pythonFiles: ["test_*.py", "*_test.py"] });
    const emptyPytestIni = await parsePythonRepoConfig(["pytest.ini", "pyproject.toml"], async (p: string) =>
      p === "pytest.ini"
        ? "[options.package_dir]\nno_equals\n= bad\n"
        : '[tool.pytest.ini_options]\npython_files = ["spec_*.py"]\n',
    );
    expect(emptyPytestIni).toEqual({ ok: true, roots: [""], pythonFiles: ["test_*.py", "*_test.py"] });
    const setupSpaces = await parsePythonRepoConfig(
      ["setup.cfg"],
      async () =>
        "[metadata]\nno_equals_ignored\n[options]\npackage_dir =\n   = src_sp  \n[options.package_dir]\n=   src_val  \n",
    );
    expect(setupSpaces).toEqual({
      ok: true,
      roots: ["src_sp", "src_val", ""],
      pythonFiles: ["test_*.py", "*_test.py"],
    });
    const setupTrimRemap = await parsePythonRepoConfig(
      ["setup.cfg"],
      async () => "[options]\npackage_dir =\n  pkg  = src\n",
    );
    expect(setupTrimRemap.ok).toBe(false);
    if (!setupTrimRemap.ok) expect(setupTrimRemap.reason).toContain("remapping 'pkg'");

    // 8. Provider mutant killers: ownershipRoots sort + non-mutation of parsedConfig.roots, multi-basedir isolation & conftest-only basedir, enclosing __init__.py, gates.test validation
    const nestedRootsOut = await runPy({
      changed: [{ path: "a/sub/pkg/m.py", status: "M" }],
      baseBlobs: {
        "pyproject.toml": '[tool.pytest.ini_options]\npythonpath = ["a", "a/sub", "b"]\n',
        "a/sub/pkg/__init__.py": "",
        "a/sub/pkg/m.py": "from .. import escape\n",
        "b/other.py": "X = 1\n",
        "tests/test_m.py": "import pkg.m\n",
      },
      candBlobs: {
        "pyproject.toml": '[tool.pytest.ini_options]\npythonpath = ["a", "a/sub", "b"]\n',
        "a/sub/pkg/__init__.py": "",
        "a/sub/pkg/m.py": "from .. import escape\n",
        "b/other.py": "X = 1\n",
        "tests/test_m.py": "import pkg.m\n",
      },
    });
    expect(nestedRootsOut.forceFullReasons?.[0]).toContain("relative import beyond top-level package");

    // Declared pythonpath order ["a", "bb"] MUST NOT be mutated in-place by ownershipRoots sort (kills .slice() removal)
    const orderPreservedBlobs = {
      "pyproject.toml": '[tool.pytest.ini_options]\npythonpath = ["a", "bb"]\n',
      "a/pkg.py": "V = 'a'\n",
      "bb/pkg.py": "V = 'bb'\n",
      "tests/test_p.py": "import pkg\n",
    };
    const orderPreservedOut = await runPy({
      changed: [{ path: "a/pkg.py", status: "M" }],
      baseBlobs: orderPreservedBlobs,
      candBlobs: orderPreservedBlobs,
    });
    expect(orderPreservedOut.targets.map((t: { id: string }) => t.id)).toEqual(["python:tests/test_p.py"]);

    // Multi-basedir precedence, conftest-only basedir, non-test dir exclusion, sibling test dir isolation, prefix slice isolation
    const multiBasedirBlobs = {
      "pyproject.toml": "",
      "pkg/mod.py": "import sibling\n",
      "pkg/sibling.py": "S = 1\n",
      "t_only/help.py": "H = 1\n",
      "t_only/test_only.py": "import help\nimport pkg.mod\nimport only_other\n",
      "tests/conftest.py": "C = 1\n",
      "tests/shared.py": "SH = 1\n",
      "tests/helper.py": "H = 'parent'\n",
      "tests/unit/helper.py": "H = 'unit'\n",
      "tests/unit/test_u.py": "import helper\nimport shared\nimport extlib\n",
      "123456extlib.py": "E = 1\n",
      "other_tests/only_other.py": "O = 1\n",
      "other_tests/test_o.py": "import only_other\n",
      "pkg_tests/__init__.py": "PI = 1\n",
      "pkg_tests/sub/__init__.py": "SI = 1\n",
      "pkg_tests/sub/test_pi.py": "def test_pi(): pass\n",
      "test_root.py": "def test_root(): pass\n",
    };
    // pkg/ is NOT a test basedir -> pkg/sibling.py does NOT link to pkg/mod.py
    const nonTestDirOut = await runPy({
      changed: [{ path: "pkg/sibling.py", status: "M" }],
      baseBlobs: multiBasedirBlobs,
      candBlobs: multiBasedirBlobs,
    });
    expect(nonTestDirOut.confidence, nonTestDirOut.forceFullReasons?.join("; ")).toBe("exact");
    expect(nonTestDirOut.targets).toEqual([]);
    // t_only/test_only.py resolves t_only/help.py (testFileSet basedir without conftest.py)
    const testOnlyBasedirOut = await runPy({
      changed: [{ path: "t_only/help.py", status: "M" }],
      baseBlobs: multiBasedirBlobs,
      candBlobs: multiBasedirBlobs,
    });
    expect(testOnlyBasedirOut.targets.map((t: { id: string }) => t.id)).toEqual(["python:t_only/test_only.py"]);
    // tests/conftest.py adds tests/ basedir (even with NO test directly in tests/), so tests/unit/test_u.py resolves tests/shared.py
    const conftestBasedirOut = await runPy({
      changed: [{ path: "tests/shared.py", status: "M" }],
      baseBlobs: multiBasedirBlobs,
      candBlobs: multiBasedirBlobs,
    });
    expect(conftestBasedirOut.targets.map((t: { id: string }) => t.id)).toEqual(["python:tests/unit/test_u.py"]);
    // sibling other_tests/only_other.py selects ONLY other_tests/test_o.py, NOT t_only/test_only.py (kills unfiltered testBasedirs)
    const siblingIsoOut = await runPy({
      changed: [{ path: "other_tests/only_other.py", status: "M" }],
      baseBlobs: multiBasedirBlobs,
      candBlobs: multiBasedirBlobs,
    });
    expect(siblingIsoOut.targets.map((t: { id: string }) => t.id)).toEqual(["python:other_tests/test_o.py"]);
    const unitHelperOut = await runPy({
      changed: [{ path: "tests/unit/helper.py", status: "M" }],
      baseBlobs: multiBasedirBlobs,
      candBlobs: multiBasedirBlobs,
    });
    expect(unitHelperOut.targets.map((t: { id: string }) => t.id)).toEqual(["python:tests/unit/test_u.py"]);
    const parentInitOut = await runPy({
      changed: [{ path: "pkg_tests/__init__.py", status: "M" }],
      baseBlobs: multiBasedirBlobs,
      candBlobs: multiBasedirBlobs,
    });
    expect(parentInitOut.targets.map((t: { id: string }) => t.id)).toEqual(["python:pkg_tests/sub/test_pi.py"]);
    // Root-level file inside basedir (rel.slice(0, -3)): helper.missing fails closed
    const basedirModFail = await runPy({
      changed: [{ path: "tests/test_u.py", status: "M" }],
      baseBlobs: {
        "pyproject.toml": "",
        "tests/helper.py": "X = 1\n",
        "tests/test_u.py": "import helper.missing\n",
      },
      candBlobs: {
        "pyproject.toml": "",
        "tests/helper.py": "X = 1\n",
        "tests/test_u.py": "import helper.missing\n",
      },
    });
    expect(basedirModFail.forceFullReasons?.[0]).toContain("unresolved local import 'helper.missing'");
    // gates.test validation (with testRelated unset): fails on --doctest-modules, passes when non-pytest tool
    const gatesTestFail = await runPy({
      changed: [{ path: "pkg/a.py", status: "M" }],
      baseBlobs: { "pyproject.toml": "", "pkg/a.py": "X = 1\n", "tests/test_a.py": "import pkg.a\n" },
      candBlobs: { "pyproject.toml": "", "pkg/a.py": "X = 1\n", "tests/test_a.py": "import pkg.a\n" },
      config: makeConfig(
        { enabled: true, providers: ["python"], typecheck: { mode: "verified-projects" } },
        { test: ["pytest", "--doctest-modules"], testRelated: undefined },
      ),
    });
    expect(gatesTestFail.forceFullReasons?.[0]).toContain("--doctest-modules");
    const nonPytestGatesOk = await runPy({
      changed: [{ path: "pkg/a.py", status: "M" }],
      baseBlobs: { "pyproject.toml": "", "pkg/a.py": "X = 1\n", "tests/test_a.py": "import pkg.a\n" },
      candBlobs: { "pyproject.toml": "", "pkg/a.py": "X = 1\n", "tests/test_a.py": "import pkg.a\n" },
      config: makeConfig(
        { enabled: true, providers: ["python"], typecheck: { mode: "verified-projects" } },
        { test: ["vitest", "--doctest-modules"], testRelated: undefined },
      ),
    });
    expect(nonPytestGatesOk.confidence).toBe("exact");
    // Runner flags before `pytest` (e.g. `uv run -p 3.12 pytest` / `-p3.12 pytest`) are NOT misclassified as pytest `-p` plugin flags
    const uvPyVersionOk = await runPy({
      changed: [{ path: "pkg/a.py", status: "M" }],
      baseBlobs: { "pyproject.toml": "", "pkg/a.py": "X = 1\n", "tests/test_a.py": "import pkg.a\n" },
      candBlobs: { "pyproject.toml": "", "pkg/a.py": "X = 1\n", "tests/test_a.py": "import pkg.a\n" },
      config: makeConfig(
        { enabled: true, providers: ["python"], typecheck: { mode: "verified-projects" } },
        { test: ["uv", "run", "-p3.12", "pytest"], testRelated: ["uv", "run", "-p3.12", "pytest"] },
      ),
    });
    expect(uvPyVersionOk.confidence, uvPyVersionOk.forceFullReasons?.join("; ")).toBe("exact");
    expect(uvPyVersionOk.targets[0]?.commands.test).toEqual(["uv", "run", "-p3.12", "pytest", "tests/test_a.py"]);
    // gates.test starting at index 0 with extra flags preserves full argv (kills testIdx >= 0 -> testIdx > 0)
    const pytestZeroFlag = await runPy({
      changed: [{ path: "pkg/a.py", status: "M" }],
      baseBlobs: { "pyproject.toml": "", "pkg/a.py": "X = 1\n", "tests/test_a.py": "import pkg.a\n" },
      candBlobs: { "pyproject.toml": "", "pkg/a.py": "X = 1\n", "tests/test_a.py": "import pkg.a\n" },
      config: makeConfig(
        { enabled: true, providers: ["python"], typecheck: { mode: "verified-projects" } },
        { test: ["pytest", "-q"], testRelated: undefined },
      ),
    });
    expect(pytestZeroFlag.targets[0]?.commands.test).toEqual(["pytest", "-q", "tests/test_a.py"]);
  });

  test("covers B1–B4, N1, and N4 unit regressions and edge cases", async () => {
    // B1: f-string & t-string format spec, PEP 701 comments, nested strings, backslash escapes, and valid specs
    for (const [code, expected] of [
      ['x = f"{255:#{len(str(__import__(name)))}x}"\n', "dynamic __import__ call"],
      ['x = t"{255:#{__import__(name)}x}"\n', "dynamic __import__ call"],
      ['x = f"""{\n  1  # }\n  + __import__(name)\n}"""\n', "dynamic __import__ call"],
      ['x = f"""{\n  1  # {\n  + __import__(name)\n}"""\n', "dynamic __import__ call"],
      [`x = f"{'a\\\\' + str(__import__(name)) + '\\''}"\n`, "dynamic __import__ call"],
      ["x = f\"{'}' + str(__import__(name))}\"\n", "dynamic __import__ call"],
      ["x = f\"\"\"{'''a}b''' + str(__import__(name))}\"\"\"\n", "dynamic __import__ call"],
      ['x = f"{1:#{unclosed}"\n', "unterminated f-string expression"],
      ['x = f"{1:x{a:{b:{c}}}}"\n', "nested f-string expression"],
      ['x = f"{1)}"\n', "unbalanced f-string delimiters"],
      ['x = f"{\'unclosed}"\n', "unterminated f-string expression"],
    ] as const) {
      expect(parsePythonSource(code).hazards, code).toContain(expected);
    }
    expect(parsePythonSource('x = f"{1:\'<10}"\ny = f"{1:#{2}x}"\nz = f"{1:{2:>3}}"\n')).toEqual({
      imports: [],
      hazards: [],
    });

    // N1: setattr/delattr, __builtins__, sys.modules |=, parenthesized & multi-target del
    for (const [code, expected] of [
      ['import sys\nsetattr(sys, "path", [])\n', "dynamic setattr on sys"],
      ['import importlib\ndelattr(importlib, "import_module")\n', "dynamic delattr on importlib"],
      ['import builtins\nsetattr(builtins, "exec", f)\n', "dynamic setattr on builtins"],
      ['getattr(__builtins__, "exec")\n', "dynamic getattr on __builtins__"],
      ['setattr(__builtins__, "exec", f)\n', "dynamic setattr on __builtins__"],
      ['delattr(__builtins__, "exec")\n', "dynamic delattr on __builtins__"],
      ['__builtins__.exec("x")\n', "dynamic exec call"],
      ['import sys\nsys.modules |= {"a": m}\n', "sys.modules mutation"],
      ['from sys import modules as m\nm |= {"a": 1}\n', "sys.modules mutation"],
      ["import sys\ndel (sys.path[0])\n", "sys.path mutation"],
      ["import sys\ndel a, sys.path[0]\n", "sys.path mutation"],
      ['import sys\ndel a, (sys.modules["x"])\n', "sys.modules mutation"],
      ["if True: del (pytest_plugins)\n", "dynamic pytest_plugins declaration"],
    ] as const) {
      expect(parsePythonSource(code).hazards, code).toContain(expected);
    }
    expect(
      parsePythonSource(
        'import sys\nx = sys.modules | {}\nf(a, sys.path[0])\nsetattr(obj, "x", 1)\ndelattr(obj, "x")\n',
      ).hazards,
    ).toEqual([]);

    // N4: strHasEscape reset in startString so unterminated string with escape doesn't taint next static import_module
    const n4 = parsePythonSource('"a\\n\nimportlib.import_module("pkg.a")\n');
    expect(n4.hazards).toContain("unterminated string literal");
    expect(n4.imports).toEqual([{ kind: "import", module: "pkg.a" }]);

    // B2: fnmatch_ex character classes [!seq], literal ], unclosed [, literal ^, **/ prefix, invalid range fail-closed
    const fnmatchOut = await runPy({
      changed: [{ path: "pkg/a.py", status: "M" }],
      baseBlobs: {
        "pyproject.toml":
          '[tool.pytest.ini_options]\npython_files = ["c_[0-9].py", "n_[!0-9].py", "b_[]x].py", "u_[open.py", "hat_[^a].py", "**/sub/t_*.py"]\n',
        "pkg/a.py": "X = 1\n",
        "tests/c_5.py": "import pkg.a\n",
        "tests/c_z.py": "import pkg.a\n",
        "tests/n_z.py": "import pkg.a\n",
        "tests/n_5.py": "import pkg.a\n",
        "tests/b_].py": "import pkg.a\n",
        "tests/u_[open.py": "import pkg.a\n",
        "tests/hat_^.py": "import pkg.a\n",
        "tests/hat_b.py": "import pkg.a\n",
        "deep/sub/t_one.py": "import pkg.a\n",
        "sub/t_two.py": "import pkg.a\n",
      },
      candBlobs: {
        "pyproject.toml":
          '[tool.pytest.ini_options]\npython_files = ["c_[0-9].py", "n_[!0-9].py", "b_[]x].py", "u_[open.py", "hat_[^a].py", "**/sub/t_*.py"]\n',
        "pkg/a.py": "X = 1\n",
        "tests/c_5.py": "import pkg.a\n",
        "tests/c_z.py": "import pkg.a\n",
        "tests/n_z.py": "import pkg.a\n",
        "tests/n_5.py": "import pkg.a\n",
        "tests/b_].py": "import pkg.a\n",
        "tests/u_[open.py": "import pkg.a\n",
        "tests/hat_^.py": "import pkg.a\n",
        "tests/hat_b.py": "import pkg.a\n",
        "deep/sub/t_one.py": "import pkg.a\n",
        "sub/t_two.py": "import pkg.a\n",
      },
    });
    expect(fnmatchOut.confidence, fnmatchOut.forceFullReasons?.join("; ")).toBe("exact");
    expect(fnmatchOut.targets.map((t: { id: string }) => t.id)).toEqual([
      "python:deep/sub/t_one.py",
      "python:sub/t_two.py",
      "python:tests/b_].py",
      "python:tests/c_5.py",
      "python:tests/hat_^.py",
      "python:tests/n_z.py",
      "python:tests/u_[open.py",
    ]);
    const badRange = await parsePythonRepoConfig(
      ["pyproject.toml"],
      async () => '[tool.pytest.ini_options]\npython_files = ["bad_[z-a].py"]\n',
    );
    expect(badRange.ok).toBe(false);

    // B3 & B4: config unit edge cases (dotted/quoted TOML, parent inline tables, INI colons, shlex quotes/escapes, bundled flags, .pytest.ini/pytest.toml/.pytest.toml)
    const dottedOk = await parsePythonRepoConfig(
      ["pyproject.toml"],
      async () => '[tool]\npytest.ini_options."pythonpath" = ["alt_src"]\n',
    );
    expect(dottedOk).toEqual({ ok: true, roots: ["alt_src", ""], pythonFiles: ["test_*.py", "*_test.py"] });

    for (const [label, toml] of [
      ["root inline tool", 'tool = { pytest = { addopts = "-q" } }\n'],
      ["root inline project", "project = { entry-points = {} }\n"],
      ["tool.poetry inline plugins", '[tool.poetry]\nplugins = { pytest11 = { p = "m" } }\n'],
      ["tool.hatch inline build", "[tool.hatch]\nbuild = { targets = {} }\n"],
      ["tool.pdm inline build", '[tool.pdm]\nbuild = { package-dir = "src" }\n'],
      ["shlex unclosed quote", '[tool.pytest.ini_options]\naddopts = "\'--doctest-modules"\n'],
      ["shlex trailing backslash", '[tool.pytest.ini_options]\naddopts = "-q \\\\"\n'],
      ["shlex single-quoted -p", "[tool.pytest.ini_options]\naddopts = \"'-p' 'myplug'\"\n"],
      ["shlex escaped flag", '[tool.pytest.ini_options]\naddopts = "\\"--doctest-modules\\""\n'],
      ["bundled -xco", '[tool.pytest.ini_options]\naddopts = "-xco foo"\n'],
    ] as const) {
      const r = await parsePythonRepoConfig(["pyproject.toml"], async () => toml);
      expect(r.ok, label).toBe(false);
    }

    const cfg = makeConfig({ enabled: true, providers: ["glob"], typecheck: { mode: "verified-projects" } });
    for (const f of [".pytest.ini", "pytest.toml", ".pytest.toml"] as const) {
      expect(classifyForceFullPath(f, cfg)?.group, f).toBe("root-build");
    }
    const colonSetup = await parsePythonRepoConfig(
      ["setup.cfg"],
      async () => "[options]\nPackage_Dir:\n  = cfg_col_src\n[tool:pytest]\nPythonPath: cfg_py\n",
    );
    expect(colonSetup).toEqual({
      ok: true,
      roots: ["cfg_py", "cfg_col_src", ""],
      pythonFiles: ["test_*.py", "*_test.py"],
    });
    const toxInterp = await parsePythonRepoConfig(["tox.ini"], async () => "[pytest]\npythonpath = %(here)s/src\n");
    expect(toxInterp.ok).toBe(false);
  });

  test("Wave 1 hardening: parseTomlQuotedString rejects malformed/unclosed quotes and overlapping triple quotes", async () => {
    for (const invalid of [
      '"""',
      '""""',
      '"""""',
      "'''",
      "''''",
      "'''''",
      '"',
      "'",
      "'src",
      '"src',
      '"""src',
      "'''src",
    ]) {
      expect(parseTomlQuotedString(invalid), `invalid: ${invalid}`).toBeUndefined();
    }
    expect(parseTomlQuotedString('""')).toBe("");
    expect(parseTomlQuotedString("''")).toBe("");
    expect(parseTomlQuotedString('""""""')).toBe("");
    expect(parseTomlQuotedString("''''''")).toBe("");
    expect(parseTomlQuotedString('"src"')).toBe("src");
    expect(parseTomlQuotedString("'src'")).toBe("src");
    expect(parseTomlQuotedString('"""src"""')).toBe("src");
    expect(parseTomlQuotedString("'''src'''")).toBe("src");

    // Public seam: malformed inline table whose '=' split yields '"' and "'src\"" must fail closed
    const badInline = await parsePythonRepoConfig(
      ["pyproject.toml"],
      async () => '[tool.setuptools]\npackage-dir = { " = \'src" }\n',
    );
    expect(badInline.ok).toBe(false);
  });

  test("Wave 1 hardening: root test_root.py links to root __init__.py without bogus '/__init__.py' or '/' prefix", async () => {
    const blobs = {
      "pyproject.toml": '[project]\nname = "root-init"\nversion = "0.1.0"\n',
      "__init__.py": "ROOT_CONST = 1\n",
      "test_root.py": "def test_root():\n    assert True\n",
      "pkg/__init__.py": "PKG = 1\n",
      "pkg/test_pkg.py": "def test_pkg():\n    assert True\n",
      "tests/test_plain.py": "def test_plain():\n    assert True\n",
    };
    const out = await runPy({
      changed: [{ path: "__init__.py", status: "M" }],
      baseBlobs: blobs,
      candBlobs: blobs,
    });
    expect(out.confidence).toBe("exact");
    expect(out.targets.map((t: { id: string }) => t.id)).toEqual(["python:pkg/test_pkg.py", "python:test_root.py"]);
  });

  test("Wave 1 hardening: translateFnmatch handles astral Unicode characters before and inside character classes", async () => {
    expect(matchesPythonFilePattern("🧪_[0-9].py", "tests/🧪_5.py")).toBe(true);
    expect(matchesPythonFilePattern("🧪_[0-9].py", "tests/🧪_a.py")).toBe(false);
    expect(matchesPythonFilePattern("🧪_[0-9].py", "tests/🧪_[py")).toBe(false);
    expect(matchesPythonFilePattern("🧪_[!0-9].py", "tests/🧪_a.py")).toBe(true);
    expect(matchesPythonFilePattern("🧪_[!0-9].py", "tests/🧪_5.py")).toBe(false);
    expect(matchesPythonFilePattern("t_[🧪].py", "tests/t_🧪.py")).toBe(true);
    expect(matchesPythonFilePattern("t_[🧪].py", "tests/t_x.py")).toBe(false);

    const blobs = {
      "pyproject.toml": '[tool.pytest.ini_options]\npython_files = ["🧪_[0-9].py", "t_[🧪].py"]\n',
      "pkg/a.py": "X = 1\n",
      "tests/🧪_5.py": "import pkg.a\n",
      "tests/🧪_a.py": "import pkg.a\n",
      "tests/🧪_[py": "import pkg.a\n",
      "tests/t_🧪.py": "import pkg.a\n",
      "tests/t_x.py": "import pkg.a\n",
    };
    const out = await runPy({
      changed: [{ path: "pkg/a.py", status: "M" }],
      baseBlobs: blobs,
      candBlobs: blobs,
    });
    expect(out.confidence).toBe("exact");
    expect(out.targets.map((t: { id: string }) => t.id)).toEqual(["python:tests/t_🧪.py", "python:tests/🧪_5.py"]);
  });

  test("Wave 1 hardening: python provider emits forceFullReasons array aligned with ProviderOutput contract", async () => {
    const blobs = {
      "pyproject.toml": "",
      "pkg/a.py": "eval(x)\n",
      "tests/test_a.py": "import pkg.a\n",
    };
    const out = await runPy({
      changed: [{ path: "pkg/a.py", status: "M" }],
      baseBlobs: blobs,
      candBlobs: blobs,
    });
    expect(out.confidence).toBe("heuristic");
    expect(out.forceFullReasons).toEqual(["dynamic eval call in pkg/a.py"]);
  });
});

describe("python mutation hardening (G6 changed-hunk/new-file survivors)", () => {
  test("fnmatch classes: negation, leading close bracket, caret escape, unterminated class, and ? wildcard", () => {
    expect(matchesPythonFilePattern("test_?.py", "test_a.py")).toBe(true);
    expect(matchesPythonFilePattern("test_[!b].py", "test_c.py")).toBe(true);
    expect(matchesPythonFilePattern("test_[!b].py", "test_b.py")).toBe(false);
    expect(matchesPythonFilePattern("test_[]a].py", "test_].py")).toBe(true);
    expect(matchesPythonFilePattern("test_[^a].py", "test_b.py")).toBe(false);
    expect(matchesPythonFilePattern("test_[^a].py", "test_^.py")).toBe(true);
    expect(matchesPythonFilePattern("test_[.py", "test_[.py")).toBe(true);
    expect(matchesPythonFilePattern("test_*.py", "test_a.py")).toBe(true);
  });

  test("addopts tokens keep a bare -- and malformed TOML string tokens are rejected", () => {
    expect(checkAddoptsTokens(["--"], "gates.test")).toBeUndefined();
    expect(checkAddoptsTokens(["-c"], "gates.test")).toContain("unsupported pytest addopts '-c'");
    expect(parseTomlQuotedString("x'")).toBeUndefined();
    expect(parseTomlQuotedString('x"')).toBeUndefined();
  });

  test("shlex addopts: double and single quotes, escapes, trailing escape, unterminated quote, empty tokens", async () => {
    const parse = (addopts: string) =>
      parsePythonRepoConfig(["pyproject.toml"], async () => `[tool.pytest.ini_options]\naddopts = ${addopts}\n`);
    // Double-quoted token with an inner space, plus a plugin allowlist token
    await expect(parse('"-q \\"a b\\" -p no:x"')).resolves.toEqual({
      ok: true,
      roots: [""],
      pythonFiles: ["test_*.py", "*_test.py"],
    });
    // `\\` keeps one backslash and `\n` keeps the backslash-n pair inside a double-quoted token
    await expect(parse('"-q \\"a\\\\\\\\b\\" -p no:x"')).resolves.toEqual({
      ok: true,
      roots: [""],
      pythonFiles: ["test_*.py", "*_test.py"],
    });
    await expect(parse('"-q \\"a\\\\nb\\" -p no:x"')).resolves.toEqual({
      ok: true,
      roots: [""],
      pythonFiles: ["test_*.py", "*_test.py"],
    });
    // Single quotes group a token and cannot be closed by a double quote
    await expect(parse("\"-q 'a b' -p no:x\"")).resolves.toEqual({
      ok: true,
      roots: [""],
      pythonFiles: ["test_*.py", "*_test.py"],
    });
    await expect(parse("\"'-p' 'no:cacheprovider'\"")).resolves.toEqual({
      ok: true,
      roots: [""],
      pythonFiles: ["test_*.py", "*_test.py"],
    });
    const single = await parse("\"'-c other.ini'\"");
    expect(single.ok).toBe(false);
    if (!single.ok) expect(single.reason).toContain("unsupported pytest addopts '-c other.ini'");
    // A trailing escape inside a double-quoted token is an unterminated escape
    const trailing = await parse('"-q \\"a\\\\"');
    expect(trailing.ok).toBe(false);
    if (!trailing.ok) expect(trailing.reason).toContain("unterminated escape in addopts");
    // An unquoted escape still starts a token, so an escaped `-c` still fails closed
    const escapedFlag = await parse('"\\\\-c other.ini -q"');
    expect(escapedFlag.ok).toBe(false);
    if (!escapedFlag.ok) expect(escapedFlag.reason).toContain("unsupported pytest addopts '-c'");
    // A dangling quote is an unterminated quote
    const dangling = await parse('"-q \\"abc"');
    expect(dangling.ok).toBe(false);
    if (!dangling.ok) expect(dangling.reason).toContain("unterminated quote in addopts");
    // Whitespace alone never produces an empty argv token
    await expect(parse('"-q "')).resolves.toEqual({
      ok: true,
      roots: [""],
      pythonFiles: ["test_*.py", "*_test.py"],
    });
    await expect(parse('"  -q"')).resolves.toEqual({
      ok: true,
      roots: [""],
      pythonFiles: ["test_*.py", "*_test.py"],
    });
    // An explicitly empty addopts argv token is rejected rather than silently ignored
    const empty = await parse("\"''\"");
    expect(empty.ok).toBe(false);
    if (!empty.ok) expect(empty.reason).toContain("empty pytest addopts token");
  });

  test("pyproject TOML: malformed headers, spaced and dotted keys, section tracking, and python_files validation", async () => {
    const parse = (raw: string, files: string[] = ["pyproject.toml"]) => parsePythonRepoConfig(files, async () => raw);
    const malformed = await parse("[tool.]\n");
    expect(malformed.ok).toBe(false);
    if (!malformed.ok) expect(malformed.reason).toContain("malformed section header");
    const leading = await parse("= value\n");
    expect(leading.ok).toBe(false);
    if (!leading.ok) expect(leading.reason).toContain("malformed assignment");
    // A spaced key still trims to the real option name
    await expect(parse('[tool.pytest.ini_options]\npythonpath = "src"\n')).resolves.toEqual({
      ok: true,
      roots: ["src", ""],
      pythonFiles: ["test_*.py", "*_test.py"],
    });
    // The section header itself must register so pytest entries are read
    await expect(parse('[tool.pytest.ini_options]\npython_files = "spec_*.py"\n')).resolves.toEqual({
      ok: true,
      roots: [""],
      pythonFiles: ["spec_*.py"],
    });
    // A top-level key before the section is harmless
    await expect(parse('title = "x"\n[tool.pytest.ini_options]\npythonpath = "top"\n')).resolves.toEqual({
      ok: true,
      roots: ["top", ""],
      pythonFiles: ["test_*.py", "*_test.py"],
    });
    const badPattern = await parse('[tool.pytest.ini_options]\npython_files = "test_[z-a].py"\n');
    expect(badPattern.ok).toBe(false);
    if (!badPattern.ok) expect(badPattern.reason).toContain("unsupported python_files pattern");
    // A plain project file parses without inventing an unsupported config
    await expect(parse('[project]\nname = "plain"\n')).resolves.toEqual({
      ok: true,
      roots: [""],
      pythonFiles: ["test_*.py", "*_test.py"],
    });
  });

  test("INI config: delimiter choice, setup.cfg lowercasing, and interpolated values per file", async () => {
    // The earliest delimiter wins: a colon before an equals keeps the value intact
    await expect(parsePythonRepoConfig(["pytest.ini"], async () => "[pytest]\npythonpath: a = b\n")).resolves.toEqual({
      ok: true,
      roots: ["a", "=", "b", ""],
      pythonFiles: ["test_*.py", "*_test.py"],
    });
    // Only setup.cfg keys are case-insensitive
    await expect(parsePythonRepoConfig(["pytest.ini"], async () => "[pytest]\nPYTHONPATH = src\n")).resolves.toEqual({
      ok: true,
      roots: [""],
      pythonFiles: ["test_*.py", "*_test.py"],
    });
    // An ini key with no equals colon-free still parses package_dir roots
    await expect(
      parsePythonRepoConfig(["setup.cfg"], async () => "[options.package_dir]\n= src_col\n"),
    ).resolves.toEqual({ ok: true, roots: ["src_col", ""], pythonFiles: ["test_*.py", "*_test.py"] });
    // A colon-only line still splits at its delimiter
    await expect(
      parsePythonRepoConfig(["pytest.ini"], async () => "[pytest]\npythonpath: colon_only\n"),
    ).resolves.toEqual({ ok: true, roots: ["colon_only", ""], pythonFiles: ["test_*.py", "*_test.py"] });
    // Interpolation is rejected for setup.cfg and tox.ini only
    for (const [file, body] of [
      ["tox.ini", "[pytest]\naddopts = -q %(x)s\n"],
      ["setup.cfg", "[tool:pytest]\naddopts = -q %(x)s\n"],
    ] as const) {
      const interpolation = await parsePythonRepoConfig([file], async () => body);
      expect(interpolation.ok, file).toBe(false);
      if (!interpolation.ok) expect(interpolation.reason).toContain("unsupported INI interpolation");
    }
    await expect(parsePythonRepoConfig(["pytest.ini"], async () => "[pytest]\naddopts = -q %(x)s\n")).resolves.toEqual({
      ok: true,
      roots: [""],
      pythonFiles: ["test_*.py", "*_test.py"],
    });
    // tox.ini and setup.cfg still apply their own pytest sections
    await expect(parsePythonRepoConfig(["tox.ini"], async () => "[pytest]\npythonpath = toxsrc\n")).resolves.toEqual({
      ok: true,
      roots: ["toxsrc", ""],
      pythonFiles: ["test_*.py", "*_test.py"],
    });
  });

  test("pythonParser: f-string literal braces, escapes, specs, comments, and del targets stay conservative", () => {
    expect(parsePythonSource("f\"{ {'a': importlib.import_module('pkg.a')} }\"\n")).toEqual({
      imports: [{ kind: "import", module: "pkg.a" }],
      hazards: [],
    });
    expect(parsePythonSource("f\"{ '''abc''' + importlib.import_module('pkg.a').__name__ }\"\n")).toEqual({
      imports: [{ kind: "import", module: "pkg.a" }],
      hazards: [],
    });
    expect(parsePythonSource("f\"{ 'a\\\r\nb' + importlib.import_module('pkg.a') }\"\n")).toEqual({
      imports: [{ kind: "import", module: "pkg.a" }],
      hazards: [],
    });
    expect(parsePythonSource("f\"{importlib.import_module('pkg.a')}\"\n")).toEqual({
      imports: [{ kind: "import", module: "pkg.a" }],
      hazards: [],
    });
    expect(parsePythonSource('f"{eval(x)}"\n').hazards).toContain("dynamic eval call");
    expect(parsePythonSource("f\"{f'{eval(y)}'}\"\n").hazards).toContain("dynamic eval call");
    expect(parsePythonSource("f\"{'a\nb'}\"\n").hazards).toContain("unterminated string literal");
    expect(parsePythonSource('f"{a}{b:{c}}"\n').hazards).toEqual([]);
    expect(parsePythonSource('f"{a:}{b:{c}}"\n').hazards).toEqual([]);
    expect(parsePythonSource("del (sys.path)\n").hazards).toContain("sys.path mutation");
    expect(parsePythonSource("del [sys.path[0]]\n").hazards).toContain("sys.path mutation");
    expect(parsePythonSource("if x: del a, sys.path\n").hazards).toContain("sys.path mutation");
    expect(parsePythonSource("a = sys.path\n").hazards).toEqual([]);
    expect(parsePythonSource("del a b sys.path\n").hazards).toEqual([]);
    expect(parsePythonSource("x = (a: b, sys.path)\n").hazards).toEqual([]);
  });
});

describe("python mutation hardening (round 2: observable branches)", () => {
  test("fnmatch class bodies escape only regex-significant leaders", () => {
    expect(matchesPythonFilePattern("test_[ab].py", "test_a.py")).toBe(true);
    expect(matchesPythonFilePattern("test_[ab].py", "test_b.py")).toBe(true);
    expect(matchesPythonFilePattern("test_[!b].py", "test_!.py")).toBe(true);
    expect(matchesPythonFilePattern("test_[!b].py", "test_[.py")).toBe(true);
    expect(matchesPythonFilePattern("test_[!b].py", "test_b.py")).toBe(false);
    expect(matchesPythonFilePattern("test_[a^].py", "test_a.py")).toBe(true);
    expect(matchesPythonFilePattern("test_[]a].py", "test_].py")).toBe(true);
    expect(matchesPythonFilePattern("test_[]a].py", "test_a.py")).toBe(true);
  });

  test("addopts short flags keep a literal -- suffix check", () => {
    expect(checkAddoptsTokens(["-c--"], "gates.test")).toContain("unsupported pytest addopts '-c--'");
    expect(checkAddoptsTokens(["--"], "gates.test")).toBeUndefined();
  });

  test("shlex escapes inside double quotes produce the exact token text", async () => {
    const parse = (addopts: string) =>
      parsePythonRepoConfig(["pyproject.toml"], async () => `[tool.pytest.ini_options]\naddopts = ${addopts}\n`);
    const quote = await parse(`'''-q "-c\\"x"'''`);
    expect(quote.ok).toBe(false);
    if (!quote.ok) expect(quote.reason).toBe(`unsupported pytest addopts '-c"x' in pyproject.toml`);
    const backslash = await parse(`'''-q "-c\\\\x"'''`);
    expect(backslash.ok).toBe(false);
    if (!backslash.ok) expect(backslash.reason).toBe("unsupported pytest addopts '-c\\x' in pyproject.toml");
    const other = await parse(`'''-q "-c\\nx"'''`);
    expect(other.ok).toBe(false);
    if (!other.ok) expect(other.reason).toBe("unsupported pytest addopts '-c\\nx' in pyproject.toml");
    const escapedFlag = await parse(`'''\\-c other.ini -q'''`);
    expect(escapedFlag.ok).toBe(false);
    if (!escapedFlag.ok) expect(escapedFlag.reason).toContain("unsupported pytest addopts '-c'");
  });

  test("TOML key segments, quoted sections, ambiguous empty sections, and unsupported configs", async () => {
    const parse = (raw: string, files: string[] = ["pyproject.toml"]) => parsePythonRepoConfig(files, async () => raw);
    await expect(parse('[tool."pytest".ini_options]\npythonpath = "quoted_src"\n')).resolves.toEqual({
      ok: true,
      roots: ["quoted_src", ""],
      pythonFiles: ["test_*.py", "*_test.py"],
    });
    const ambiguous = await parse('[tool.pytest]\npythonpath = "x"\n[tool.pytest.ini_options]\n');
    expect(ambiguous.ok).toBe(false);
    if (!ambiguous.ok) expect(ambiguous.reason).toContain("ambiguous [tool.pytest]");
    const iniGlob = await parsePythonRepoConfig(["pytest.ini"], async () => "[pytest]\npython_files = test_[z-a].py\n");
    expect(iniGlob.ok).toBe(false);
    if (!iniGlob.ok) expect(iniGlob.reason).toContain("unsupported python_files pattern");
    const unsupported = await parsePythonRepoConfig(["pytest.toml"], async () => "[pytest]\n");
    expect(unsupported.ok).toBe(false);
    if (!unsupported.ok) expect(unsupported.reason).toContain("unsupported Python pytest config: pytest.toml");
  });

  test("pythonParser: format specs, nested strings, comments, and del targets are observable", () => {
    expect(parsePythonSource("f\"{importlib.import_module('pkg.a'):>10}\"\n")).toEqual({
      imports: [{ kind: "import", module: "pkg.a" }],
      hazards: [],
    });
    expect(parsePythonSource("f\"{ 'a:b' }\"\n")).toEqual({ imports: [], hazards: [] });
    expect(parsePythonSource("f\"\"\"{'''a\nb'''}\"\"\"\n")).toEqual({ imports: [], hazards: [] });
    expect(parsePythonSource('f"""{\'a\nb\'}"""\n').hazards).toContain("unterminated f-string expression");
    expect(parsePythonSource('f"""{\'a\\\r\nb\' + importlib.import_module(\'pkg.a\')}"""\n')).toEqual({
      imports: [{ kind: "import", module: "pkg.a" }],
      hazards: [],
    });
    expect(parsePythonSource('f"""{importlib.import_module(\'pkg.a\') # note\n}"""\n')).toEqual({
      imports: [{ kind: "import", module: "pkg.a" }],
      hazards: [],
    });
    expect(parsePythonSource("f\"\"\"{'''abc''' + eval(x)}\"\"\"\n").hazards).toContain("dynamic eval call");
    expect(parsePythonSource("f\"{ '''a:b}''' }\"\n")).toEqual({ imports: [], hazards: [] });
    expect(parsePythonSource('x = (a: "del", sys.path)\n').hazards).toEqual([]);
    expect(parsePythonSource("del (sys.path)\n").hazards).toContain("sys.path mutation");
    expect(parsePythonSource('x = f"{ a\\ b }"\n').hazards).toContain("invalid backslash outside string");
    expect(parsePythonSource('importlib.import_module("pkg\\.a")\n')).toEqual({
      imports: [],
      hazards: ["non-literal importlib.import_module call"],
    });
  });
});

describe("python mutation hardening (round 3: operand branches)", () => {
  test("fnmatch class keeps an escaped backslash literal", () => {
    expect(matchesPythonFilePattern("test_[\\a].py", "test_a.py")).toBe(true);
  });

  test("shlex tokens made only of escapes still split and validate", async () => {
    const parse = (addopts: string) =>
      parsePythonRepoConfig(["pyproject.toml"], async () => `[tool.pytest.ini_options]\naddopts = ${addopts}\n`);
    const separated = await parse(`'''-q \\-\\p x'''`);
    expect(separated.ok).toBe(false);
    if (!separated.ok) expect(separated.reason).toContain("unsupported pytest plugin flag '-p'");
    const trailing = await parse(`'''-q \\-\\p'''`);
    expect(trailing.ok).toBe(false);
    if (!trailing.ok) expect(trailing.reason).toContain("unsupported pytest plugin flag '-p'");
  });

  test("pythonParser: double quotes, escapes, and newlines inside f-string operands stay observable", () => {
    expect(parsePythonSource("f'{ \"a:b\" }'\n")).toEqual({ imports: [], hazards: [] });
    expect(parsePythonSource('f"""{\'a\\a\nb\'}"""\n').hazards).toContain("unterminated f-string expression");
    expect(parsePythonSource('f"""{\'a\\\n\'}"""\n')).toEqual({ imports: [], hazards: [] });
    expect(parsePythonSource('f"""{\'a\nb\' + eval(x)}"""\n').hazards).toContain("unterminated f-string expression");
    expect(parsePythonSource("f\"\"\"{'''ab}c''' + eval(x)}\"\"\"\n").hazards).toContain("dynamic eval call");
    expect(parsePythonSource("f\"\"\"{'''abc''' + eval(x)}\"\"\"\n").hazards).toContain("dynamic eval call");
  });
});

describe("python mutation hardening (round 4: leftover operands)", () => {
  test("pythonParser: CR escapes, triple-quote closes, and del heads keep their exact hazards", () => {
    expect(parsePythonSource('f"""{\'a\\\r\'} + eval(x)}"""\n').hazards).toEqual(["unmatched f-string closing brace"]);
    expect(parsePythonSource("f\"\"\"{'''a''b''' + eval(x)}\"\"\"\n").hazards).toEqual(["dynamic eval call"]);
    expect(parsePythonSource("f\"\"\"{'''a''' + eval(x)}\"\"\"\n").hazards).toEqual(["dynamic eval call"]);
    expect(parsePythonSource('x = "del" sys.path\n').hazards).toEqual([]);
  });
});
