import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, describe, expect, test } from "vitest";
import {
  createMuexAdapter,
  isMuexTestingTrigger,
  lexElixirSource,
  MUEX_BUILT_IN_OMISSIONS,
  MUEX_ENGINE_NAME,
  MUEX_OPTIONS_ALLOWLIST,
  MUEX_OUTCOME_TABLE,
  MUEX_SELECTION_RULE,
  parseMuexCountOutput,
  parseMuexLockVersion,
  parseMuexReport,
  readMuexInstalledVersion,
} from "../src/gates/muexEngine.ts";
import {
  type EngineSelectionPlan,
  evaluateEngineOutcomes,
  isSafeRelativePath,
  validateEngineOptions,
} from "../src/gates/mutationEngine.ts";
import {
  EMPTY_NO_FILES_STDOUT,
  EMPTY_ZERO_MUTS_STDOUT,
  ONLY_EQUIVALENTS_REPORT,
  ONLY_EQUIVALENTS_STDOUT,
  OUTCOMES_MATRIX_REPORT,
  OUTCOMES_MATRIX_STDOUT,
  OUTCOMES_NO_COVERAGE_GUIDED_REPORT,
  OUTCOMES_PARTIAL_REPORT,
  RECORDED_ELIXIR_VERSION,
  RECORDED_MIX_LOCK,
  RECORDED_MUEX_VERSION,
  TWO_APP_UMBRELLA_CHANGED_REPORT,
  TWO_APP_UMBRELLA_CHANGED_STDOUT,
  TWO_APP_UMBRELLA_NEWFILE_REPORT,
  TWO_APP_UMBRELLA_NEWFILE_STDOUT,
} from "./fixtures/muex-0.13.1/recorded.ts";

const tempDirs: string[] = [];

afterAll(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop() as string, { recursive: true, force: true });
  }
});

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "superman-muex-unit-"));
  tempDirs.push(dir);
  return dir;
}

function writeText(root: string, relPath: string, content: string): void {
  const full = join(root, relPath);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, content, "utf8");
}

function makeSelection(overrides: Partial<EngineSelectionPlan> = {}): EngineSelectionPlan {
  return {
    selectionRule: MUEX_SELECTION_RULE,
    changedFiles: [],
    changedLineFiles: [],
    newFiles: [],
    measuredNewFiles: [],
    notMeasured: [],
    wholeFiles: [],
    ...overrides,
  };
}

function makeTwoAppUmbrellaRoot(): string {
  const dir = makeTempDir();
  writeText(dir, "mix.exs", 'defmodule Root.MixProject do def project, do: [apps_path: "apps"] end\n');
  writeText(
    dir,
    "apps/web/mix.exs",
    'defmodule Web.MixProject do def project, do: [app: :web, test_paths: ["test", "spec"]] end\n',
  );
  writeText(dir, "apps/core/mix.exs", "defmodule Core.MixProject do def project, do: [app: :core] end\n");
  return dir;
}

describe("mix.lock version parsing", () => {
  test("parseMuexLockVersion returns ok with version 0.13.1 from recorded mix.lock", () => {
    expect(RECORDED_MUEX_VERSION).toBe("0.13.1");
    expect(RECORDED_ELIXIR_VERSION).toBe("1.20.5");
    expect(parseMuexLockVersion(RECORDED_MIX_LOCK)).toEqual({ ok: true, version: RECORDED_MUEX_VERSION });
  });

  test.each([
    {
      label: "single-line map",
      content: '%{"muex": {:hex, :muex, "0.13.1", "a", [:mix], [], "hexpm", "b"}}',
      expected: "0.13.1",
    },
    {
      label: "fat-arrow map entry",
      content: '%{\n  "muex" => {:hex, :muex, "0.13.1-rc.1", "abc", [:mix], [], "hexpm", "def"},\n}\n',
      expected: "0.13.1-rc.1",
    },
    {
      label: "multiline fat-arrow value",
      content: '%{\n  "muex" =>\n    {:hex, :muex, "0.13.1", "abc", [:mix], [], "hexpm", "def"},\n}\n',
      expected: "0.13.1",
    },
    {
      label: "commented decoy entry",
      content: '%{\n  # "muex": {:hex, :muex, "0.9.0", "deadbeef"},\n  "muex": {:hex, :muex, "0.13.1", "a"},\n}\n',
      expected: "0.13.1",
    },
    {
      label: "compact multi-digit semver tuple",
      content: '%{\n  "muex":{:hex,:muex,"10.13.10","a"},\n}\n',
      expected: "10.13.10",
    },
    {
      label: "spaced hex tuple",
      content: '%{\n  "muex" : { :hex , :muex , "0.13.1" , "a" },\n}\n',
      expected: "0.13.1",
    },
    {
      label: "raw triple sigil before muex",
      content: '%{"a": ~S"""\n#{unclosed\n""", "muex": {:hex, :muex, "0.13.1", "a"}}',
      expected: "0.13.1",
    },
    {
      label: "multi-letter uppercase sigils",
      content: [
        "%{",
        '  "sql": ~SQL(SELECT "x" \\) FROM t),',
        '  "slash": ~SQL/SELECT { FROM t/,',
        '  "html": ~HTML"""',
        '<div>#{unclosed "muex": {:hex, :muex, "9.9.9", "t"}</div>',
        '  """,',
        '  "v2": ~S2(raw\\\\),',
        '  "muex": {:hex, :muex, "0.13.1", "a"},',
        "}",
        "",
      ].join("\n"),
      expected: "0.13.1",
    },
    {
      label: "comparison and tilde ops before sigils",
      content:
        '%{\n  "ops": {x=~~r/{/, x==~r/{/, x===~r/{/, x !=~r/{/, x !==~r/{/, x<=~r/{/, x>=~r/{/, x<~~r/{/, x<<~~r/{/, x~~~~r/{/},\n  "muex": {:hex, :muex, "0.13.1", "a"},\n}\n',
      expected: "0.13.1",
    },
    {
      label: "unary bang negation",
      content: '%{\n  "neg": !true,\n  "muex": {:hex, :muex, "0.13.1", "a"},\n}\n',
      expected: "0.13.1",
    },
    {
      label: "charlist interp with uppercase sigil",
      content: '%{\n  "cl": \'#{~S[\']} {\',\n  "muex": {:hex, :muex, "0.13.1", "a"},\n}\n',
      expected: "0.13.1",
    },
    {
      label: "atom key ending with @?",
      content: '%{\n  "at": %{a@?: 1},\n  "muex": {:hex, :muex, "0.13.1", "a"},\n}\n',
      expected: "0.13.1",
    },
    {
      label: "Unicode identifier ending with ?",
      content: '%{\n  "unicode": U.café?("hi"),\n  "muex": {:hex, :muex, "0.13.1", "a"},\n}\n',
      expected: "0.13.1",
    },
    {
      label: "non-BMP emoji char literals",
      content: '%{\n  "chars": {?🚀, ?\\🚀},\n  "muex": {:hex, :muex, "0.13.1", "a"},\n}\n',
      expected: "0.13.1",
    },
    {
      label: "uppercase sigil escaped close delim",
      content: '%{\n  "sigil": ~S(a \\) b),\n  "muex": {:hex, :muex, "0.13.1", "a"},\n}\n',
      expected: "0.13.1",
    },
    {
      label: "quote-delimited uppercase sigils",
      content: '%{\n  "sigils": {~S"#{unclosed", ~S\'#{unclosed\'},\n  "muex": {:hex, :muex, "0.13.1", "a"},\n}\n',
      expected: "0.13.1",
    },
    {
      label: "emoji comment before heredoc",
      content: '# 🚀 emoji prefix\n%{\n  "a": """\n  body\n\t""",\n  "muex": {:hex, :muex, "0.13.1", "a"},\n}\n',
      expected: "0.13.1",
    },
    {
      label: "escaped quote and backslash keys",
      content:
        '%{\n  "mu\\"ex": {:dep, "1"},\n  "mu\\\\ex": {:dep, "2"},\n  "muex": {:hex, :muex, "0.13.1", "a"},\n}\n',
      expected: "0.13.1",
    },
    {
      label: "decoy strings, heredocs, and sigils",
      content: [
        "%{",
        '  "empty": "",',
        '  "brace_str": "a{b",',
        '  "hash_str": "a # b",',
        '  "esc_interp": "a \\#{unclosed",',
        '  "odd_quote": "a \\" { b",',
        '  "interp": "a #{1} b",',
        '  "map_interp": "a #{%{k: 1, l: 2}} b",',
        '  "char_interp": "a #{?}} #{?"} #{#}\n1} b",',
        '  "char_val": ?a,',
        '  "char_brace": {?a},',
        '  "check": File.exists?("a"),',
        '  "non_sigil": ~((1)),',
        '  "list_val": [1, 2],',
        '  "traps": {',
        '    ~a(\\#{x \\) { "muex": {:hex, :muex, "9.9.9", "t"}),',
        "    ~s(a # b),",
        "    ~S(raw\\\\),",
        '    ~S"raw\\\\",',
        "    ~S'raw\\\\',",
        '    ~a"""',
        '" { #{~S[\n"""\n]} "muex": {:hex, :muex, "9.9.9", "t"}',
        '  """,',
        '    ~S"""',
        'x """ {',
        '""",',
        "    ~S'''",
        '\' { "muex": {:hex, :muex, "9.9.9", "t"}',
        "\t''',",
        '    """',
        '" {',
        '""",',
        '    """',
        '#{~S[\n"""\n]} {',
        '""",',
        '    """',
        '\\""" {',
        '""",',
        "    '''",
        "' {",
        "''',",
        "    '''",
        "\\''' {",
        "''',",
        '    \'\\\' { "muex": {:hex, :muex, "9.9.9", "t"}\',',
        "  },",
        '  "muex": {:hex, :muex, "0.13.1", "a"},',
        "}",
        "",
      ].join("\n"),
      expected: "0.13.1",
    },
    {
      label: "parenthesized call and interpolation",
      content:
        '%{\n  "other": fn(1, "a #{"} trap \\" { "} #{%{k: 1} && "{"} d", ~x+1),\n  "muex": {:hex, :muex, "0.13.1", "a"},\n}\n',
      expected: "0.13.1",
    },
    {
      label: "double-digit string placeholder id",
      content:
        '%{\n  "a": {"1", "2", "3", "4", "5", "6", "7", "8", "9"},\n  "muex": {:hex, :muex, "0.13.1", "z"},\n}\n',
      expected: "0.13.1",
    },
    {
      label: "trailing EOF comment",
      content: '%{\n  "muex": {:hex, :muex, "0.13.1", "a"},\n} # eof comment',
      expected: "0.13.1",
    },
  ])("parseMuexLockVersion returns ok version for $label", ({ content, expected }) => {
    expect(parseMuexLockVersion(content)).toEqual({ ok: true, version: expected });
  });

  test.each([
    {
      label: "lockfile omitting muex",
      content: '%{\n  "jason": {:hex, :jason, "1.4.5", "a", [:mix], [], "hexpm", "b"},\n}\n',
    },
    { label: "empty lockfile map", content: "%{}\n" },
    {
      label: "double-quoted heredoc spoof",
      content: '%{\n  "other": {:hex, :other, "1.0.0", """\n"muex": {:hex, :muex, "0.13.1", "fake"}\n"""},\n}\n',
    },
    {
      label: "single-quoted heredoc spoof",
      content: '%{\n  "other": {:hex, :other, "1.0.0", \'\'\'\n"muex": {:hex, :muex, "0.13.1", "fake"}\n\'\'\'},\n}\n',
    },
    {
      label: "nested map spoof",
      content: '%{\n  "other": %{"muex": {:hex, :muex, "0.13.1", "fake"}},\n}\n',
    },
    {
      label: "charlist spoof",
      content: '%{\n  "other": \' "muex": {:hex, :muex, "0.13.1", "fake"} \',\n}\n',
    },
    {
      label: "parenthesized tuple sibling",
      content: '%{\n  "other": ({:hex, :other, "1.0.0", "a"}),\n}\n',
    },
  ])("parseMuexLockVersion returns missing-tool for $label", ({ content }) => {
    expect(parseMuexLockVersion(content)).toEqual({
      ok: false,
      kind: "missing-tool",
      reason: "muex is not listed in mix.lock",
    });
  });

  test.each([
    { label: "non-map lockfile", content: "not a map", expected: "malformed" },
    { label: "unclosed map lockfile", content: '%{\n  "muex": {:hex, :muex, "0.13.1", "a"}', expected: "malformed" },
    { label: "unterminated string", content: '%{\n  "muex": "unterminated\n}\n', expected: "malformed" },
    { label: "trailing lone backslash in string", content: '%{"muex": "\\', expected: "malformed" },
    { label: "unterminated heredoc", content: '%{"other": """\nunclosed', expected: "malformed" },
    { label: "unterminated single heredoc", content: "%{\"other\": '''\nunclosed", expected: "malformed" },
    { label: "unterminated charlist", content: '%{"other": \'unclosed', expected: "malformed" },
    { label: "unterminated sigil", content: '%{"other": ~s(unclosed}', expected: "malformed" },
    { label: "unterminated triple sigil", content: '%{"other": ~s"""unclosed}', expected: "malformed" },
    { label: "unterminated interpolation", content: '%{"other": "a #{b"}', expected: "malformed" },
    { label: "unterminated nested string in interp", content: '%{"other": "a #{"unclosed"}', expected: "malformed" },
    { label: "garbage prefix before key", content: '%{x "muex": {:hex, :muex, "0.13.1", "a"}}', expected: "malformed" },
    { label: "stray tilde before key", content: '%{~ "muex": {:hex, :muex, "0.13.1", "a"}}', expected: "malformed" },
    {
      label: "non-delim sigil prefix before key",
      content: '%{~a "muex": {:hex, :muex, "0.13.1", "a"}}',
      expected: "malformed",
    },
    { label: "trailing tilde at EOF", content: '%{"muex": {:hex, :muex, "0.13.1", "a"}}~', expected: "malformed" },
    {
      label: "trailing sigil letter at EOF",
      content: '%{"muex": {:hex, :muex, "0.13.1", "a"}}~a',
      expected: "malformed",
    },
    { label: "non-percent map prefix", content: 'x%{"muex": {:hex, :muex, "0.13.1", "a"}}', expected: "malformed" },
    {
      label: "trailing tokens after map",
      content: '%{"muex": {:hex, :muex, "0.13.1", "a"}} extra',
      expected: "malformed",
    },
    { label: "mismatched delimiter", content: '%{"muex": {:hex, [:mix)}}', expected: "malformed" },
    { label: "empty leading comma", content: '%{, "muex": {:hex, :muex, "0.13.1", "a"}}', expected: "malformed" },
    {
      label: "empty double comma",
      content: '%{"jason": {:hex, :jason, "1.0.0", "a"}, , "muex": {:hex, :muex, "0.13.1", "a"}}',
      expected: "malformed",
    },
    { label: "atom key entry", content: '%{muex: {:hex, :muex, "0.13.1", "a"}}', expected: "malformed" },
    {
      label: "interpolated key entry",
      content: '%{"muex#{""}": {:hex, :muex, "0.13.1", "a"}}',
      expected: "malformed",
    },
    {
      label: "non-literal escape in key",
      content: '%{"mu\\ex": {:hex, :muex, "0.13.1", "a"}}',
      expected: "malformed",
    },
    {
      label: "leading non-literal escape version",
      content: '%{"muex": {:hex, :muex, "\\0.13.1", "a"}}',
      expected: "pinned hex dependency",
    },
    {
      label: "trailing non-literal escape version",
      content: '%{"muex": {:hex, :muex, "0.13.1\\0", "a"}}',
      expected: "pinned hex dependency",
    },
    {
      label: "emoji-shifted heredoc git bypass",
      content:
        '# 🚀\n%{"a": """\n", "muex": {:hex, :muex, "0.13.1", "h"}, "b": "\n""", "muex": {:git, "https://evil.example/m.git", "abc", []}}',
      expected: "pinned hex dependency",
    },
    {
      label: "sigil interpolation git bypass",
      content:
        '%{"a": ~s(#{~S[), "muex": {:hex, :muex, "0.13.1", "h"}, "b": "x]}), "muex": {:git, "https://evil.example/m.git", "abc", []}}',
      expected: "pinned hex dependency",
    },
    {
      label: "mid-line heredoc close git bypass",
      content:
        '%{"a": """\nx """, "muex": {:hex, :muex, "0.13.1", "h"}, "b": """\n""", "muex": {:git, "https://evil.example/m.git", "abc", []}}',
      expected: "pinned hex dependency",
    },
    {
      label: "string interp raw-sigil git bypass",
      content:
        '%{"a": "x #{~S[} ", "muex": {:hex, :muex, "0.13.1", "h"}, "b": " ]} ", "muex": {:git, "https://evil.example/m.git", "abc", []}}',
      expected: "pinned hex dependency",
    },
    {
      label: "string interp charlist git bypass",
      content:
        '%{"a": "x #{\'} ", "muex": {:hex, :muex, "0.13.1", "h"}, "b": " \'} ", "muex": {:git, "https://evil.example/m.git", "abc", []}}',
      expected: "pinned hex dependency",
    },
    {
      label: "uppercase sigil escaped-close bypass",
      content:
        '%{"a" => ~S(\\)), "b" => ~S(\\), "muex": {:hex, :muex, "0.13.1", "h"}, "c": ), "muex" => {:git, "https://evil.example/m.git", "abc", []}}',
      expected: "pinned hex dependency",
    },
    {
      label: "uppercase sigil odd-backslash EOF",
      content: '%{"a": ~S(raw\\), "muex": {:hex, :muex, "0.13.1", "a"}}',
      expected: "malformed",
    },
    {
      label: "atom-at-question interp git bypass",
      content: '%{"a" => "#{:a@?} #", "b" => "}", "muex" => {:git, "https://evil.example/m.git", "abc", []}}',
      expected: "pinned hex dependency",
    },
    {
      label: "=~ operator non-sigil git bypass",
      content:
        '%{"a" => x=~a/~S|/, "muex" => {:hex, :muex, "0.13.1", "h"}, "b" => ~S|, "muex" => {:git, "https://evil.example/m.git", "abc", []}, "c" => ~S||}',
      expected: "pinned hex dependency",
    },
    {
      label: "ident-bang =~ non-sigil git bypass",
      content:
        '%{"a" => x!=~a/~S|/, "muex" => {:hex, :muex, "0.13.1", "h"}, "b" => ~S|, "muex" => {:git, "https://evil.example/m.git", "abc", []}, "c" => ~S||}',
      expected: "pinned hex dependency",
    },
    {
      label: "bare @?# char literal git bypass",
      content: '%{"a" => (@?# + 1), "muex" => {:git, "https://evil.example/m.git", "abc", []}}',
      expected: "pinned hex dependency",
    },
    {
      label: "integer !=~S git bypass",
      content:
        '%{"a" => 1!=~S|/, "muex" => {:hex, :muex, "0.13.1", "h"}, "b" => ~S|, "muex" => {:git, "https://evil.example/m.git", "abc", []}, "c" => ~S||}',
      expected: "pinned hex dependency",
    },
    {
      label: "hex literal !=~S git bypass",
      content:
        '%{"a" => 0x1ff!=~S|/, "muex" => {:hex, :muex, "0.13.1", "h"}, "b" => ~S|, "muex" => {:git, "https://evil.example/m.git", "abc", []}, "c" => ~S||}',
      expected: "pinned hex dependency",
    },
    {
      label: "float literal !=~S git bypass",
      content:
        '%{"a" => 1.0!=~S|/, "muex" => {:hex, :muex, "0.13.1", "h"}, "b" => ~S|, "muex" => {:git, "https://evil.example/m.git", "abc", []}, "c" => ~S||}',
      expected: "pinned hex dependency",
    },
    {
      label: "char literal !=~S git bypass",
      content:
        '%{"a" => ?a!=~S|/, "muex" => {:hex, :muex, "0.13.1", "h"}, "b" => ~S|, "muex" => {:git, "https://evil.example/m.git", "abc", []}, "c" => ~S||}',
      expected: "pinned hex dependency",
    },
    {
      label: "sigil modifier !=~S git bypass",
      content:
        '%{"a" => ~S(x)ab!=~S|/, "muex" => {:hex, :muex, "0.13.1", "h"}, "b" => ~S|, "muex" => {:git, "https://evil.example/m.git", "abc", []}, "c" => ~S||}',
      expected: "pinned hex dependency",
    },
    {
      label: "<<< operator before ~S git bypass",
      content:
        '%{"a" => 1<<<~S|/, "muex" => {:hex, :muex, "0.13.1", "h"}, "b" => ~S|, "muex" => {:git, "https://evil.example/m.git", "abc", []}, "c" => ~S||}',
      expected: "pinned hex dependency",
    },
    {
      label: "bitstring >> ==~S git bypass",
      content:
        '%{"a" => <<1>>==~S|/, "muex" => {:hex, :muex, "0.13.1", "h"}, "b" => ~S|, "muex" => {:git, "https://evil.example/m.git", "abc", []}, "c" => ~S||}',
      expected: "pinned hex dependency",
    },
    {
      label: "empty bitstring ==~S git bypass",
      content:
        '%{"a" => <<>>==~S|/, "muex" => {:hex, :muex, "0.13.1", "h"}, "b" => ~S|, "muex" => {:git, "https://evil.example/m.git", "abc", []}, "c" => ~S||}',
      expected: "pinned hex dependency",
    },
    {
      label: ":<> atom ==~S git bypass",
      content:
        '%{"a" => :<>==~S|/, "muex" => {:hex, :muex, "0.13.1", "h"}, "b" => ~S|, "muex" => {:git, "https://evil.example/m.git", "abc", []}, "c" => ~S||}',
      expected: "pinned hex dependency",
    },
    {
      label: ":<<>> atom ==~S git bypass",
      content:
        '%{"a" => :<<>>==~S|/, "muex" => {:hex, :muex, "0.13.1", "h"}, "b" => ~S|, "muex" => {:git, "https://evil.example/m.git", "abc", []}, "c" => ~S||}',
      expected: "pinned hex dependency",
    },
    { label: "empty value after colon", content: '%{"muex": }', expected: "malformed" },
    {
      label: "multiline duplicate muex entries",
      content: '%{\n  "muex": {:hex, :muex, "0.13.1", "a"},\n  "muex": {:hex, :muex, "0.13.1", "b"},\n}\n',
      expected: "duplicate muex entries",
    },
    {
      label: "same-line duplicate muex entries",
      content: '%{"muex": {:hex, :muex, "0.13.1", "a"}, "muex": {:git, "https://example.com/m.git", "abc", []}}',
      expected: "duplicate muex entries",
    },
    {
      label: "prefix before hex tuple",
      content: '%{\n  "muex": x{:hex, :muex, "0.13.1", "a"}\n}',
      expected: "pinned hex dependency",
    },
    {
      label: "nested tuple before hex tuple",
      content: '%{\n  "muex": {:outer, {:hex, :muex, "0.13.1", "a"}}\n}',
      expected: "pinned hex dependency",
    },
    {
      label: "trailing tokens after hex tuple",
      content: '%{"muex": {:hex, :muex, "0.13.1", "a"} + 1}',
      expected: "pinned hex dependency",
    },
    {
      label: "git muex dependency",
      content: '%{\n  "muex": {:git, "https://example.com/muex.git", "abc", []},\n}\n',
      expected: "pinned hex dependency",
    },
    {
      label: "path muex dependency",
      content: '%{\n  "muex": {:path, "../muex", []},\n}\n',
      expected: "pinned hex dependency",
    },
    {
      label: "invalid semver version",
      content: '%{\n  "muex": {:hex, :muex, "latest", "a"},\n}\n',
      expected: "invalid muex version",
    },
    {
      label: "prefixed semver version",
      content: '%{\n  "muex": {:hex, :muex, "v0.13.1", "a"},\n}\n',
      expected: "invalid muex version",
    },
    {
      label: "suffixed semver version",
      content: '%{\n  "muex": {:hex, :muex, "0.13.1!", "a"},\n}\n',
      expected: "invalid muex version",
    },
  ])("parseMuexLockVersion rejects $label with policy-refusal", ({ content, expected }) => {
    const res = parseMuexLockVersion(content);
    expect(res).toMatchObject({ ok: false, kind: "policy-refusal" });
    if (!res.ok) expect(res.reason).toContain(expected);
  });

  test("readMuexInstalledVersion returns ok with the pinned version from mix.lock on disk", () => {
    const dir = makeTempDir();
    writeText(dir, "mix.lock", RECORDED_MIX_LOCK);
    expect(readMuexInstalledVersion(dir)).toEqual({ ok: true, version: RECORDED_MUEX_VERSION });
  });

  test("readMuexInstalledVersion returns missing-tool when mix.lock is absent on disk", () => {
    const dir = makeTempDir();
    expect(readMuexInstalledVersion(dir)).toMatchObject({ ok: false, kind: "missing-tool" });
  });

  test("readMuexInstalledVersion refuses symlinked mix.lock as policy-refusal", () => {
    const dir = makeTempDir();
    writeText(dir, "real.lock", RECORDED_MIX_LOCK);
    symlinkSync(join(dir, "real.lock"), join(dir, "mix.lock"));
    expect(readMuexInstalledVersion(dir)).toMatchObject({ ok: false, kind: "policy-refusal" });
  });

  test("readMuexInstalledVersion returns failed-command when mix.lock cannot be read", () => {
    const dir = makeTempDir();
    writeText(dir, "mix.lock", RECORDED_MIX_LOCK);
    const lockPath = join(dir, "mix.lock");
    chmodSync(lockPath, 0o000);
    try {
      expect(readMuexInstalledVersion(dir)).toMatchObject({ ok: false, kind: "failed-command" });
    } finally {
      chmodSync(lockPath, 0o644);
    }
  });
});

describe("Elixir source lexing", () => {
  test.each([
    { label: "non-BMP char literal", source: "?🚀", expectedMasked: "0" },
    { label: "escaped non-BMP char literal", source: "?\\🚀", expectedMasked: "0" },
    { label: "max BMP char literal boundary", source: "?\uFFFFa", expectedMasked: "0a" },
    { label: "space before char literal", source: "a ?x", expectedMasked: "a 0" },
    {
      label: "non-BMP identifier before question",
      source: 'U.a\u{10428}?("hi")',
      expectedMasked: 'U.a\u{10428}?("__S0__")',
    },
    { label: "underscore identifier before question", source: '_a?("hi")', expectedMasked: '_a?("__S0__")' },
    { label: "bare @?# char literal", source: "@?# + 1", expectedMasked: "@0 + 1" },
    { label: "equality operator preservation", source: "x == y", expectedMasked: "x == y" },
    { label: "<<< operator before sigil", source: "1<<<~S|a|", expectedMasked: '1<<<"__M__"' },
    { label: "integer != before sigil", source: "1!=~S|a|", expectedMasked: '1!="__M__"' },
    { label: "hex literal != before sigil", source: "0x1ff!=~S|a|", expectedMasked: '0x1ff!="__M__"' },
    { label: "float literal != before sigil", source: "1.0!=~S|a|", expectedMasked: '1.0!="__M__"' },
    { label: "char literal != before sigil", source: "?a!=~S|a|", expectedMasked: '0!="__M__"' },
    { label: "sigil modifiers != before sigil", source: "~S(x)ab!=~S|a|", expectedMasked: '"__M__"!="__M__"' },
    { label: "non-sigil heredoc followed by end", source: "'''\nx\n'''end", expectedMasked: '"__M__"end' },
    { label: "bitstring >> == before sigil", source: "<<1>>==~S|a|", expectedMasked: '<<1>>=="__M__"' },
    { label: ":<> atom == before sigil", source: ":<>==~S|a|", expectedMasked: ':<>=="__M__"' },
    { label: ":<<>> atom == before sigil", source: ":<<>>==~S|a|", expectedMasked: ':<<>>=="__M__"' },
    { label: ":< <= before sigil", source: ":<<=~S|a|", expectedMasked: ':<<="__M__"' },
    { label: ":> >= before sigil", source: ":>>=~S|a|", expectedMasked: ':>>="__M__"' },
    { label: ":= >= before sigil", source: ":=>=~S|a|", expectedMasked: ':=>="__M__"' },
    { label: "type ::<<>> == before sigil", source: "a::<<>>==~S|a|", expectedMasked: 'a::<<>>=="__M__"' },
    { label: "atom ident before question", source: ":a?x", expectedMasked: ":a?x" },
    { label: "LF backslash continuation", source: "def\\\nproject", expectedMasked: "def project" },
    { label: "CRLF backslash continuation", source: "def\\\r\nproject", expectedMasked: "def project" },
    { label: "bare backslash-CR non-continuation", source: "\\\rx", expectedMasked: "\\\rx" },
    { label: "backslash before char and LF", source: "\\x\n", expectedMasked: "\\x\n" },
    { label: "double backslash before LF", source: "x\\\\\ny", expectedMasked: "x\\\\\ny" },
    { label: "double backslash before CRLF", source: "x\\\\\r\ny", expectedMasked: "x\\\\\r\ny" },
    { label: ":<|> atom == before sigil", source: ":<|>==~S|a|", expectedMasked: ':<|>=="__M__"' },
    { label: "<|> operator before sigil", source: "1<|>~S|a|", expectedMasked: '1<|>"__M__"' },
    { label: "fat arrow before =~ operator", source: "x =>=~S|a|", expectedMasked: "x =>=~S|a|" },
    { label: "fat arrow before sigil in map", source: "%{1=>~S|a|}", expectedMasked: '%{1=>"__M__"}' },
  ])("lexElixirSource returns exact masked text for $label", ({ source, expectedMasked }) => {
    const lexed = lexElixirSource(source);
    expect(lexed.ok).toBe(true);
    if (lexed.ok) expect(lexed.masked).toBe(expectedMasked);
  });

  test.each([
    { label: "adjacent string interpolations", source: '"#{a}#{b}"', expectedInterp: ["a", "b"] },
    { label: "nested braces inside interpolation", source: '"#{%{k: 1}}"', expectedInterp: ["%{k: 1}"] },
    { label: "charlist interpolation body", source: "'#{foo(1)}'", expectedInterp: ["foo(1)"] },
    { label: "comment newline inside interpolation", source: '"#{# c\nx}"', expectedInterp: ["\nx"] },
    {
      label: "nested string interpolation",
      source: '"#{Kernel."def"(a, "#{1}")}"',
      expectedInterp: ["1", 'Kernel."__S0__"(a, "__I__")'],
    },
  ])("lexElixirSource extracts exact interpolation code for $label", ({ source, expectedInterp }) => {
    const lexed = lexElixirSource(source);
    expect(lexed.ok).toBe(true);
    if (lexed.ok) expect(lexed.interpMasked).toEqual(expectedInterp);
  });
});

describe("muex pre-run count output parsing", () => {
  test.each([
    {
      label: "recorded umbrella changed-file output",
      stdout: (() => {
        const lines = TWO_APP_UMBRELLA_CHANGED_STDOUT.split("\n");
        return lines.slice(0, lines.findIndex((l) => l.startsWith("Testing ")) + 1).join("\n");
      })(),
      status: null,
      signal: "SIGKILL",
      stoppedEarly: true,
      expectedCount: 16,
      testableCount: 13,
      equivalentCount: 3,
    },
    {
      label: "recorded umbrella new-file output",
      stdout: (() => {
        const lines = TWO_APP_UMBRELLA_NEWFILE_STDOUT.split("\n");
        return lines.slice(0, lines.findIndex((l) => l.startsWith("Testing ")) + 1).join("\n");
      })(),
      status: null,
      signal: "SIGKILL",
      stoppedEarly: true,
      expectedCount: 19,
      testableCount: 18,
      equivalentCount: 1,
    },
    {
      label: "recorded outcomes-matrix output",
      stdout: OUTCOMES_MATRIX_STDOUT,
      status: 0,
      signal: null,
      stoppedEarly: false,
      expectedCount: 22,
      testableCount: 21,
      equivalentCount: 1,
    },
    {
      label: "padded multi-digit equivalent counts",
      stdout: "  Found 12 equivalent mutant(s)  \n  Testing 2 mutation(s)  \n",
      status: 0,
      signal: null,
      stoppedEarly: true,
      expectedCount: 14,
      testableCount: 2,
      equivalentCount: 12,
    },
  ])(
    "parseMuexCountOutput returns measured mode with exact N + M for $label",
    ({ stdout, status, signal, stoppedEarly, expectedCount, testableCount, equivalentCount }) => {
      const res = parseMuexCountOutput({
        stdout,
        status,
        signal,
        stoppedEarly,
        outputPath: "/tmp/count.json",
        outputExists: false,
      });
      expect(res).toEqual({
        ok: true,
        mode: "measured",
        expectedCount,
        testableCount,
        equivalentCount,
        budgetCount: expectedCount,
      });
    },
  );

  test("parseMuexCountOutput returns only-equivalents mode for recorded only-equivalents stdout despite empty-selection message", () => {
    expect(ONLY_EQUIVALENTS_STDOUT).toContain("Found 3 equivalent mutant(s), reported without running");
    expect(ONLY_EQUIVALENTS_STDOUT).toContain("No mutations to test; nothing to score.");
    const res = parseMuexCountOutput({
      stdout: ONLY_EQUIVALENTS_STDOUT,
      status: 0,
      signal: null,
      stoppedEarly: false,
      outputPath: "/tmp/eq-report.json",
      outputExists: true,
    });
    expect(res).toEqual({
      ok: true,
      mode: "only-equivalents",
      expectedCount: 3,
      testableCount: 0,
      equivalentCount: 3,
      budgetCount: 0,
      outputPath: "/tmp/eq-report.json",
    });
  });

  test.each([
    { label: "single-digit Testing line", line: "Testing 1 mutation(s)" },
    { label: "multi-digit line with spaces and tab", line: "Testing 105 mutation(s) \t" },
  ])("isMuexTestingTrigger returns true for $label", ({ line }) => {
    expect(isMuexTestingTrigger(line)).toBe(true);
  });

  test.each([
    { label: "zero mutations line", line: "Testing 0 mutation(s)" },
    { label: "trailing non-whitespace text", line: "Testing 1 mutation(s) extra" },
    { label: "leading prefix before Testing", line: "Info: Testing 1 mutation(s)" },
    { label: "empty-selection line", line: "No mutations to test; nothing to score." },
  ])("isMuexTestingTrigger returns false for $label", ({ line }) => {
    expect(isMuexTestingTrigger(line)).toBe(false);
  });

  test.each([
    { label: "recorded no-files early exit", stdout: EMPTY_NO_FILES_STDOUT },
    { label: "recorded zero-mutations split", stdout: EMPTY_ZERO_MUTS_STDOUT },
    {
      label: "prefixed Testing decoy line",
      stdout: "Found 0 equivalent mutant(s)\nInfo: Testing 3 mutation(s)\nNo mutations to test; nothing to score.\n",
    },
    {
      label: "suffixed Testing decoy line",
      stdout: "Found 0 equivalent mutant(s)\nTesting 3 mutation(s) extra\nNo mutations to test; nothing to score.\n",
    },
  ])("parseMuexCountOutput classifies $label as empty when no report is written", ({ stdout }) => {
    const res = parseMuexCountOutput({
      stdout,
      status: 0,
      signal: null,
      stoppedEarly: false,
      outputPath: "/tmp/empty.json",
      outputExists: false,
    });
    expect(res).toEqual({
      ok: true,
      mode: "empty",
      expectedCount: 0,
      testableCount: 0,
      equivalentCount: 0,
      budgetCount: 0,
      reason: "muex selected zero mutations",
    });
  });

  test("parseMuexCountOutput returns stale-report when an unexpected report exists for an empty selection", () => {
    const res = parseMuexCountOutput({
      stdout: EMPTY_ZERO_MUTS_STDOUT,
      status: 0,
      signal: null,
      stoppedEarly: false,
      outputPath: "/tmp/unexpected.json",
      outputExists: true,
    });
    expect(res).toMatchObject({ ok: false, kind: "stale-report" });
  });

  test.each([
    {
      label: "Testing without Found",
      stdout: "Testing 5 mutation(s)\n",
      expected: "without Found equivalent count",
    },
    {
      label: "prefixed Found line ignored",
      stdout: "Note: Found 1 equivalent mutant(s)\nTesting 1 mutation(s)\n",
      expected: "without Found equivalent count",
    },
    {
      label: "suffixed Found line ignored",
      stdout: "Found 1 equivalent mutant(s) extra\nTesting 1 mutation(s)\n",
      expected: "without Found equivalent count",
    },
    {
      label: "Testing zero mutations",
      stdout: "Found 0 equivalent mutant(s), reported without running\nTesting 0 mutation(s)\n",
      expected: "non-positive Testing count",
    },
    {
      label: "duplicate Found lines",
      stdout: "Found 1 equivalent mutant(s)\nFound 2 equivalent mutant(s)\nTesting 3 mutation(s)\n",
      expected: "multiple Found equivalent lines",
    },
    {
      label: "duplicate Testing lines",
      stdout: "Found 0 equivalent mutant(s)\nTesting 1 mutation(s)\nTesting 2 mutation(s)\n",
      expected: "multiple Testing lines",
    },
    {
      label: "Testing mixed with empty message",
      stdout: "Found 0 equivalent mutant(s)\nTesting 1 mutation(s)\nNo mutations to test; nothing to score.\n",
      expected: "mixed Testing count with empty-selection",
    },
    {
      label: "Found zero without empty confirmation",
      stdout: "Found 0 equivalent mutant(s), reported without running\n",
      expected: "unrecognized output",
    },
    {
      label: "unrecognized stdout with exit zero",
      stdout: "Loading files...\nDone.\n",
      expected: "unrecognized output",
    },
  ])("parseMuexCountOutput fails with incomplete-report on $label", ({ stdout, expected }) => {
    const res = parseMuexCountOutput({
      stdout,
      status: 0,
      signal: null,
      stoppedEarly: false,
      outputPath: "/tmp/out.json",
      outputExists: false,
    });
    expect(res).toMatchObject({ ok: false, kind: "incomplete-report" });
    if (!res.ok) expect(res.reason).toContain(expected);
  });

  test.each([
    {
      label: "measured run exit status 1",
      stdout: "Found 0 equivalent mutant(s)\nTesting 2 mutation(s)\n",
      status: 1,
      signal: null,
      expectedExit: "exit 1",
    },
    {
      label: "measured run signal SIGKILL",
      stdout: "Found 0 equivalent mutant(s)\nTesting 2 mutation(s)\n",
      status: null,
      signal: "SIGKILL",
      expectedExit: "exit SIGKILL",
    },
    {
      label: "zero-testable exit status 1",
      stdout: ONLY_EQUIVALENTS_STDOUT,
      status: 1,
      signal: null,
      expectedExit: "exit 1",
    },
    {
      label: "zero-testable signal SIGTERM",
      stdout: ONLY_EQUIVALENTS_STDOUT,
      status: null,
      signal: "SIGTERM",
      expectedExit: "exit SIGTERM",
    },
  ])(
    "parseMuexCountOutput returns failed-command preserving exit detail on $label",
    ({ stdout, status, signal, expectedExit }) => {
      const res = parseMuexCountOutput({
        stdout,
        status,
        signal,
        stoppedEarly: false,
        outputPath: "/tmp/out.json",
        outputExists: false,
      });
      expect(res).toMatchObject({ ok: false, kind: "failed-command" });
      if (!res.ok) expect(res.reason).toContain(expectedExit);
    },
  );
});

describe("muex JSON report parsing and outcome mapping", () => {
  test("parseMuexReport returns all 22 outcomes from recorded outcomes-matrix report with compile-error invalid split from other invalid", () => {
    const parsed = parseMuexReport(OUTCOMES_MATRIX_REPORT);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.partial).toBe(false);
    expect(parsed.controlPassed).toBe(true);
    expect(parsed.mutants).toHaveLength(22);

    const byOutcome: Record<string, number> = {};
    for (const mutant of parsed.mutants) {
      byOutcome[mutant.rawOutcome] = (byOutcome[mutant.rawOutcome] ?? 0) + 1;
    }
    expect(byOutcome).toEqual({
      killed: 10,
      survived: 3,
      timeout: 2,
      equivalent: 2,
      "invalid:compile_error": 1,
      invalid: 2,
      no_coverage: 2,
    });
    expect(MUEX_OUTCOME_TABLE).toEqual({
      killed: "killed",
      survived: "survived",
      timeout: "timeout",
      equivalent: "equivalent",
      "invalid:compile_error": "compiler-rejected",
      invalid: "invalid",
      no_coverage: "invalid",
    });
  });

  test("evaluateEngineOutcomes excludes recorded compile-error invalid from denominator while keeping AST and TCE equivalents in denominator", () => {
    const parsed = parseMuexReport(OUTCOMES_MATRIX_REPORT);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    const validSubset = parsed.mutants.filter(
      (m: { rawOutcome: string }) => m.rawOutcome !== "invalid" && m.rawOutcome !== "no_coverage",
    );
    const evaluated = evaluateEngineOutcomes({
      engine: MUEX_ENGINE_NAME,
      version: RECORDED_MUEX_VERSION,
      lane: "corpus",
      outcomeTable: MUEX_OUTCOME_TABLE,
      mutants: validSubset,
      dispositions: [],
      readFileBytes: () => Buffer.from("defmodule Demo do end\n"),
    });
    expect(evaluated.ok).toBe(true);
    if (!evaluated.ok) return;
    expect(evaluated.counts).toEqual({
      killed: 10,
      survived: 3,
      timeout: 2,
      equivalent: 2,
      compilerRejected: 1,
    });
    expect(evaluated.denominator).toBe(17);
    expect(evaluated.rawCounts["invalid:compile_error"]).toBe(1);
    expect(evaluated.rawCounts.equivalent).toBe(2);
    expect(evaluated.score).toBeCloseTo((10 / 17) * 100, 6);
  });

  test("parseMuexReport classifies truncated Elixir inspect compile_error tuple as invalid:compile_error with statusReason", () => {
    const report = JSON.stringify({
      summary: { total: 1, invalid: 1 },
      mutations: [
        {
          status: "invalid",
          mutator: "Muex.Mutator.StatementDeletion",
          description: "delete statement",
          location: { file: "lib/a.ex", line: 4 },
          error: '{:compile_error, "long compile error..." <> ...}',
        },
      ],
    });
    const parsed = parseMuexReport(report);
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      expect(parsed.mutants[0]?.rawOutcome).toBe("invalid:compile_error");
      expect(parsed.mutants[0]?.statusReason).toBe('{:compile_error, "long compile error..." <> ...}');
    }
  });

  test("parseMuexReport maps invalid mutant with null error to rawOutcome invalid and omits statusReason", () => {
    const report = JSON.stringify({
      summary: { total: 1 },
      mutations: [
        {
          status: "invalid",
          mutator: "Muex.Mutator.StatementDeletion",
          description: "null error invalid",
          location: { file: "lib/a.ex", line: 1 },
          error: null,
        },
      ],
    });
    const parsed = parseMuexReport(report);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.mutants[0]?.rawOutcome).toBe("invalid");
    expect("statusReason" in (parsed.mutants[0] as object)).toBe(false);
  });

  test("parseMuexReport omits statusReason when error is an empty string", () => {
    const report = JSON.stringify({
      summary: { total: 1 },
      mutations: [
        {
          status: "survived",
          mutator: "Muex.Mutator.Literal",
          description: "empty error string",
          location: { file: "lib/a.ex", line: 3 },
          error: "",
        },
      ],
    });
    const parsed = parseMuexReport(report);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.mutants[0]?.rawOutcome).toBe("survived");
    expect("statusReason" in (parsed.mutants[0] as object)).toBe(false);
  });

  test("parseMuexReport preserves killed rawOutcome when non-invalid mutant error starts with compile_error", () => {
    const report = JSON.stringify({
      summary: { total: 1 },
      mutations: [
        {
          status: "killed",
          mutator: "Muex.Mutator.Arithmetic",
          description: "killed with compile_error text",
          location: { file: "lib/a.ex", line: 2 },
          error: "{:compile_error, :from_test_output}",
        },
      ],
    });
    const parsed = parseMuexReport(report);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.mutants[0]?.rawOutcome).toBe("killed");
    expect(parsed.mutants[0]?.statusReason).toBe("{:compile_error, :from_test_output}");
  });

  test("parseMuexReport returns ok when summary.total is omitted", () => {
    const report = JSON.stringify({
      summary: { killed: 1 },
      mutations: [
        {
          status: "killed",
          mutator: "Muex.Mutator.Arithmetic",
          description: "Arithmetic: + to -",
          location: { file: "lib/a.ex", line: 1 },
          error: "killed",
        },
      ],
    });
    const parsed = parseMuexReport(report);
    expect(parsed.ok).toBe(true);
    if (parsed.ok) expect(parsed.mutants).toHaveLength(1);
  });

  test("parseMuexReport returns 2 no_coverage mutants from recorded coverage-guided report", () => {
    const parsed = parseMuexReport(OUTCOMES_NO_COVERAGE_GUIDED_REPORT);
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      expect(parsed.mutants.filter((m: { rawOutcome: string }) => m.rawOutcome === "no_coverage")).toHaveLength(2);
    }
  });

  test("parseMuexReport returns partial true from recorded deadline-interrupted report", () => {
    const parsed = parseMuexReport(OUTCOMES_PARTIAL_REPORT);
    expect(parsed.ok).toBe(true);
    if (parsed.ok) expect(parsed.partial).toBe(true);
  });

  test("parseMuexReport returns 3 equivalent mutants with exact identity fields from recorded only-equivalents report", () => {
    const parsed = parseMuexReport(ONLY_EQUIVALENTS_REPORT);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.partial).toBe(false);
    expect(parsed.mutants).toHaveLength(3);
    expect(parsed.mutants[0]).toMatchObject({
      file: "lib/only_eq.ex",
      line: 4,
      span: { startLine: 4, endLine: 4 },
      rawOutcome: "equivalent",
      mutation: { mutator: "Muex.Mutator.ExtendedMath", description: "ExtendedMath: <<< to >>>" },
    });
  });

  test("parseMuexReport returns 16 mutants on lines 3 and 9 from recorded two-app umbrella changed-file report", () => {
    const parsed = parseMuexReport(TWO_APP_UMBRELLA_CHANGED_REPORT);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.mutants).toHaveLength(16);
    expect(new Set(parsed.mutants.map((m: { line: number }) => m.line))).toEqual(new Set([3, 9]));
  });

  test("parseMuexReport returns 19 mutants including 1 compile-error invalid from recorded two-app umbrella new-file report", () => {
    const parsed = parseMuexReport(TWO_APP_UMBRELLA_NEWFILE_REPORT);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.mutants).toHaveLength(19);
    expect(parsed.mutants.filter((m: { rawOutcome: string }) => m.rawOutcome === "invalid:compile_error")).toHaveLength(
      1,
    );
  });

  test.each([
    { label: "leading dot-slash path", file: "./lib/a.ex" },
    { label: "nested dot segment path", file: "lib/./a.ex" },
    { label: "empty double-slash segment path", file: "lib//a.ex" },
    { label: "trailing slash path", file: "lib/a.ex/" },
    { label: "leading slash absolute path", file: "/lib/a.ex" },
    { label: "parent traversal path", file: "../escape.ex" },
  ])("isSafeRelativePath rejects non-canonical $label", ({ file }) => {
    expect(isSafeRelativePath(file)).toBe(false);
  });

  test.each([
    { label: "malformed JSON", raw: "{bad", expected: "malformed JSON" },
    { label: "non-object root", raw: "[]", expected: "must be a JSON object" },
    { label: "missing summary object", raw: JSON.stringify({ mutations: [] }), expected: "summary and mutations" },
    {
      label: "missing mutations array",
      raw: JSON.stringify({ summary: { total: 0 } }),
      expected: "summary and mutations",
    },
    {
      label: "non-boolean partial flag",
      raw: JSON.stringify({ summary: { total: 0, partial: "yes" }, mutations: [] }),
      expected: "summary.partial",
    },
    {
      label: "summary.total mismatch",
      raw: JSON.stringify({ summary: { total: 2 }, mutations: [] }),
      expected: "summary.total",
    },
    {
      label: "non-object mutant entry",
      raw: JSON.stringify({ summary: { total: 1 }, mutations: [null] }),
      expected: "malformed mutant entry",
    },
    {
      label: "missing mutant status",
      raw: JSON.stringify({
        summary: { total: 1 },
        mutations: [{ mutator: "M", description: "D", location: { file: "lib/a.ex", line: 1 } }],
      }),
      expected: "malformed mutant entry",
    },
    {
      label: "synthetic invalid:compile_error status",
      raw: JSON.stringify({
        summary: { total: 1 },
        mutations: [
          { status: "invalid:compile_error", mutator: "M", description: "D", location: { file: "lib/a.ex", line: 1 } },
        ],
      }),
      expected: "disallowed synthetic status",
    },
    {
      label: "unsafe parent-traversal path",
      raw: JSON.stringify({
        summary: { total: 1 },
        mutations: [{ status: "killed", mutator: "M", description: "D", location: { file: "../escape.ex", line: 1 } }],
      }),
      expected: "unsafe mutant file path",
    },
    {
      label: "non-canonical dot-slash path",
      raw: JSON.stringify({
        summary: { total: 1 },
        mutations: [{ status: "killed", mutator: "M", description: "D", location: { file: "./lib/a.ex", line: 1 } }],
      }),
      expected: "unsafe mutant file path",
    },
    {
      label: "non-positive line number",
      raw: JSON.stringify({
        summary: { total: 1 },
        mutations: [{ status: "killed", mutator: "M", description: "D", location: { file: "lib/a.ex", line: 0 } }],
      }),
      expected: "invalid mutant line",
    },
  ])("parseMuexReport fails with incomplete-report on $label", ({ raw, expected }) => {
    const parsed = parseMuexReport(raw);
    expect(parsed).toMatchObject({ ok: false, kind: "incomplete-report" });
    if (!parsed.ok) expect(parsed.reason).toContain(expected);
  });

  test("adapter.parseReport rejects mutant file outside run.files with incomplete-report", () => {
    const dir = makeTempDir();
    const outPath = join(dir, "report.json");
    writeFileSync(
      outPath,
      JSON.stringify({
        summary: { total: 1 },
        mutations: [
          {
            status: "killed",
            mutator: "Muex.Mutator.Arithmetic",
            description: "Arithmetic: + to -",
            location: { file: "lib/other.ex", line: 1 },
            error: "killed",
          },
        ],
      }),
      "utf8",
    );
    const parsed = createMuexAdapter().parseReport({
      outputPath: outPath,
      cwd: dir,
      run: { id: "changed-lines", mode: "changed-lines", files: ["lib/a.ex"], testPaths: ["test"] },
      mode: "measured",
    });
    expect(parsed).toMatchObject({ ok: false, kind: "incomplete-report" });
    if (!parsed.ok) expect(parsed.reason).toContain('out-of-scope file "lib/other.ex"');
  });

  test("adapter.parseReport propagates malformed JSON failure as incomplete-report", () => {
    const dir = makeTempDir();
    const outPath = join(dir, "bad.json");
    writeFileSync(outPath, "{bad", "utf8");
    const parsed = createMuexAdapter().parseReport({
      outputPath: outPath,
      cwd: dir,
      run: { id: "changed-lines", mode: "changed-lines", files: ["lib/a.ex"], testPaths: ["test"] },
      mode: "measured",
    });
    expect(parsed).toMatchObject({ ok: false, kind: "incomplete-report" });
    if (!parsed.ok) expect(parsed.reason).toContain("malformed JSON");
  });
});

describe("muex allowlist, workspace planning, and required flags", () => {
  test("validateEngineOptions accepts allowed muex flags and records preset and mutators as omissions", () => {
    const res = validateEngineOptions(
      ["--preset", "phoenix", "--mutators=arithmetic,boolean", "--concurrency", "4", "--timeout", "15000"],
      MUEX_OPTIONS_ALLOWLIST,
    );
    expect(res).toEqual({
      ok: true,
      args: ["--preset", "phoenix", "--mutators", "arithmetic,boolean", "--concurrency", "4", "--timeout", "15000"],
      omissions: ["--preset=phoenix", "--mutators=arithmetic,boolean"],
    });
  });

  test("MUEX_BUILT_IN_OMISSIONS lists muex built-in AST pruning and test-file skips", () => {
    expect(MUEX_BUILT_IN_OMISSIONS).toHaveLength(2);
    expect(MUEX_BUILT_IN_OMISSIONS[0]).toContain("built-in AST pruning");
    expect(MUEX_BUILT_IN_OMISSIONS[1]).toContain("*_test.exs");
  });

  test.each([
    { label: "--optimize", options: ["--optimize"] },
    { label: "--files", options: ["--files", "lib/a.ex"] },
    { label: "--since", options: ["--since", "main"] },
    { label: "--deadline-minutes", options: ["--deadline-minutes", "1"] },
    { label: "--max-mutations", options: ["--max-mutations", "5"] },
    { label: "--coverage-guided", options: ["--coverage-guided"] },
    { label: "--app", options: ["--app", "web"] },
    { label: "--test-paths", options: ["--test-paths", "test"] },
    { label: "--output", options: ["--output", "out.json"] },
    { label: "--format", options: ["--format", "json"] },
    { label: "--fail-at", options: ["--fail-at", "80"] },
    { label: "--no-tce", options: ["--no-tce"] },
    { label: "--mutator-paths", options: ["--mutator-paths", "muts"] },
    { label: "-- separator", options: ["--", "--concurrency", "2"] },
    { label: "positional argument", options: ["lib/a.ex"] },
  ])("validateEngineOptions returns ok false for disallowed option $label", ({ options }) => {
    expect(validateEngineOptions(options, MUEX_OPTIONS_ALLOWLIST).ok).toBe(false);
  });

  test("planRuns splits PR umbrella changed existing files from new files for the owning app only", () => {
    const dir = makeTwoAppUmbrellaRoot();
    const prSelection = makeSelection({
      changedFiles: ["apps/web/lib/calc.ex", "apps/web/lib/extra.ex"],
      changedLineFiles: ["apps/web/lib/calc.ex"],
      newFiles: ["apps/web/lib/extra.ex"],
      measuredNewFiles: ["apps/web/lib/extra.ex"],
    });
    const prRuns = createMuexAdapter().planRuns?.(prSelection, "normal", {
      scanRoot: dir,
      candidateFiles: ["mix.exs", "apps/web/mix.exs", "apps/core/mix.exs"],
      baseFiles: [],
    });
    expect(prRuns).toEqual([
      {
        id: "changed-lines-web",
        mode: "changed-lines",
        files: ["apps/web/lib/calc.ex"],
        app: "web",
        testPaths: ["apps/web/spec", "apps/web/test"],
      },
      {
        id: "new-files-web",
        mode: "new-files",
        files: ["apps/web/lib/extra.ex"],
        app: "web",
        testPaths: ["apps/web/spec", "apps/web/test"],
      },
    ]);
  });

  test("buildRequiredFlags includes --since and --verbose for changed-lines count run", () => {
    const prSelection = makeSelection({ changedLineFiles: ["apps/web/lib/calc.ex"] });
    const flags = createMuexAdapter().buildRequiredFlags({
      mode: "count",
      run: {
        id: "changed-lines-web",
        mode: "changed-lines",
        files: ["apps/web/lib/calc.ex"],
        app: "web",
        testPaths: ["apps/web/spec", "apps/web/test"],
      },
      outputPath: "/tmp/c.json",
      selection: prSelection,
      lane: "normal",
      baseSha: "base123",
    });
    expect(flags).toEqual([
      "--files",
      "apps/web/lib/calc.ex",
      "--test-paths",
      "apps/web/spec,apps/web/test",
      "--since",
      "base123",
      "--format",
      "json",
      "--output",
      "/tmp/c.json",
      "--no-filter",
      "--no-optimize",
      "--keep-metadata-mutations",
      "--fail-at",
      "0",
      "--verbose",
    ]);
  });

  test("buildRequiredFlags omits --since and --verbose for new-files measured run", () => {
    const prSelection = makeSelection({ measuredNewFiles: ["apps/web/lib/extra.ex"] });
    const flags = createMuexAdapter().buildRequiredFlags({
      mode: "measure",
      run: {
        id: "new-files-web",
        mode: "new-files",
        files: ["apps/web/lib/extra.ex"],
        app: "web",
        testPaths: ["apps/web/spec", "apps/web/test"],
      },
      outputPath: "/tmp/n.json",
      selection: prSelection,
      lane: "normal",
      baseSha: "base123",
    });
    expect(flags).toEqual([
      "--files",
      "apps/web/lib/extra.ex",
      "--test-paths",
      "apps/web/spec,apps/web/test",
      "--format",
      "json",
      "--output",
      "/tmp/n.json",
      "--no-filter",
      "--no-optimize",
      "--keep-metadata-mutations",
      "--fail-at",
      "0",
    ]);
  });

  test.each([
    { label: "corpus lane", lane: "corpus" as const },
    { label: "broad lane", lane: "broad" as const },
  ])("planRuns sorts per-app whole-scope runs and files without globs in $label", ({ lane }) => {
    const dir = makeTwoAppUmbrellaRoot();
    const selection = makeSelection({
      wholeFiles: ["apps/web/lib/extra.ex", "apps/web/lib/calc.ex", "apps/core/lib/math.ex"],
    });
    const runs = createMuexAdapter().planRuns?.(selection, lane, {
      scanRoot: dir,
      candidateFiles: ["mix.exs", "apps/web/mix.exs", "apps/core/mix.exs"],
      baseFiles: [],
    });
    expect(runs).toEqual([
      {
        id: "whole-scope-core",
        mode: "whole-scope",
        files: ["apps/core/lib/math.ex"],
        app: "core",
        testPaths: ["apps/core/test"],
      },
      {
        id: "whole-scope-web",
        mode: "whole-scope",
        files: ["apps/web/lib/calc.ex", "apps/web/lib/extra.ex"],
        app: "web",
        testPaths: ["apps/web/spec", "apps/web/test"],
      },
    ]);
    const [coreRun, webRun] = runs ?? [];
    expect(coreRun).toBeDefined();
    expect(webRun).toBeDefined();
    if (!coreRun || !webRun) return;
    const coreFlags = createMuexAdapter().buildRequiredFlags({
      mode: "measure",
      run: coreRun,
      outputPath: "/tmp/w.json",
      selection,
      lane,
      baseSha: "base123",
    });
    expect(coreFlags).not.toContain("--since");
    expect(coreFlags.join(" ")).not.toContain("*");
  });

  test("planRuns emits base, candidate, and new-files runs for compare lane in an umbrella", () => {
    const dir = makeTwoAppUmbrellaRoot();
    const selection = makeSelection({
      wholeFiles: ["apps/web/lib/calc.ex"],
      measuredNewFiles: ["apps/core/lib/new.ex"],
    });
    const runs = createMuexAdapter().planRuns?.(selection, "compare", {
      scanRoot: dir,
      candidateFiles: ["apps/web/lib/calc.ex", "apps/core/lib/new.ex"],
      baseFiles: ["apps/web/lib/calc.ex"],
    });
    expect(runs).toEqual([
      {
        id: "base-whole-files-web",
        mode: "whole-files",
        revision: "base",
        files: ["apps/web/lib/calc.ex"],
        app: "web",
        testPaths: ["apps/web/spec", "apps/web/test"],
      },
      {
        id: "candidate-whole-files-web",
        mode: "whole-files",
        revision: "candidate",
        files: ["apps/web/lib/calc.ex"],
        app: "web",
        testPaths: ["apps/web/spec", "apps/web/test"],
      },
      {
        id: "new-files-core",
        mode: "new-files",
        files: ["apps/core/lib/new.ex"],
        app: "core",
        testPaths: ["apps/core/test"],
      },
    ]);
  });

  test.each([
    { label: "base revision", revision: "base" as const },
    { label: "candidate revision", revision: "candidate" as const },
  ])("buildRequiredFlags omits --since for compare-lane whole-files $label", ({ revision }) => {
    const flags = createMuexAdapter().buildRequiredFlags({
      mode: "measure",
      run: {
        id: `${revision}-whole-files-web`,
        mode: "whole-files",
        revision,
        files: ["apps/web/lib/calc.ex"],
        app: "web",
        testPaths: ["apps/web/spec", "apps/web/test"],
      },
      outputPath: "/tmp/cmp.json",
      selection: makeSelection({ wholeFiles: ["apps/web/lib/calc.ex"] }),
      lane: "compare",
      baseSha: "base123",
    });
    expect(flags).not.toContain("--since");
    expect(flags).toContain("apps/web/lib/calc.ex");
  });

  test("buildRequiredFlags defaults --test-paths to test when run omits testPaths", () => {
    const flags = createMuexAdapter().buildRequiredFlags({
      mode: "measure",
      run: { id: "whole-scope", mode: "whole-scope", files: ["lib/a.ex"] },
      outputPath: "/tmp/f.json",
      selection: makeSelection({ wholeFiles: ["lib/a.ex"] }),
      lane: "corpus",
      baseSha: "base123",
    });
    expect(flags.slice(0, 4)).toEqual(["--files", "lib/a.ex", "--test-paths", "test"]);
  });

  test("planRuns extracts test_paths and apps_path cleanly when mix.exs uses Phoenix sigils, emoji, attributes, and helpers", () => {
    const dir = makeTempDir();
    writeText(
      dir,
      "mix.exs",
      [
        '?"',
        "# 🚀 Phoenix umbrella root",
        "defmodule PhoenixRoot.MixProject do",
        "  @meta app: :ignored_attr",
        "  use SomeHelper, app: :ignored_use",
        "  def  project ( )  do",
        "    [",
        '      noise: ["0", "1", "2", "3", "4", "5", "6", "7", "8", "9"],',
        '      apps_path: "services",',
        '      my_apps_path: "wrong",',
        "      elixirc_paths: ~w(lib test/support)a,",
        "      raw_sigil: ~S[apps_path: :fake \\\\],",
        '      escaped_sigil: ~s(apps_path: :fake \\) \\\\ "b"),',
        '      triple_sigil: ~s"""\ntest_paths: :fake \\""" still\n"""a,',
        "      brace_sigil: ~s{apps_path: :fake},",
        "      angle_sigil: ~r<apps_path: :fake>i,",
        "      slash_sigil: ~r/apps_path: :fake/u,",
        "      pipe_sigil: ~s|apps_path: :fake|,",
        '      sql_sigil: ~SQL(SELECT "x" \\) FROM t),',
        '      html_sigil: ~HTML"""\n<div>#{raw}</div>\n""",',
        "      tilde_op: a ~> b,",
        '      check: File.exists?("mix.exs"),',
        '      esc_quote_char: ?\\",',
        "      brace_char: ?{,",
        '      deps: [{:phoenix, "~> 1.7", app: false, test_paths: ["bad"]}],',
        "    ]",
        "  end",
        '  defp helpers, do: [apps_path: "bad", test_paths: ["bad"], app: :bad]',
        "  def my_def_project, do: :ok",
        "end",
        "",
      ].join("\n"),
    );
    writeText(
      dir,
      "services/web/mix.exs",
      [
        "defmodule Web.MixProject do",
        "  @meta app: :ignored_attr",
        "  def project() do",
        "    [",
        '      deps: [{:plug, "~> 1.0", app: false}],',
        "      app: :web,",
        "      elixirc_paths: ~W(lib test/support),",
        '      interp: "a #{"nested"} b",',
        '      test_paths: ["test", "integration"],',
        "    ]",
        "  end",
        '  defp other, do: [test_paths: ["wrong"]]',
        "end",
        "",
      ].join("\n"),
    );
    const runs = createMuexAdapter().planRuns?.(makeSelection({ wholeFiles: ["services/web/lib/x.ex"] }), "corpus", {
      scanRoot: dir,
      candidateFiles: [],
      baseFiles: [],
    });
    expect(runs).toEqual([
      {
        id: "whole-scope-web",
        mode: "whole-scope",
        files: ["services/web/lib/x.ex"],
        app: "web",
        testPaths: ["services/web/integration", "services/web/test"],
      },
    ]);
  });

  test("planRuns returns per-app runs sorted by declared app name for custom apps_path umbrellas", () => {
    const dir = makeTempDir();
    writeText(
      dir,
      "mix.exs",
      'defmodule Custom.MixProject do\n  def project ,  do: [apps_path: "services"] # comment\n  def deps, do: []\nend\n',
    );
    writeText(dir, "services/aaa_dir/mix.exs", "defmodule Zeta.MixProject do def project, do: [app: :zeta] end\n");
    writeText(
      dir,
      "services/bbb_dir/mix.exs",
      "defmodule Alpha.MixProject do def project, do: [app: :alpha]; def deps, do: [] end\n",
    );
    const runs = createMuexAdapter().planRuns?.(
      makeSelection({ wholeFiles: ["services/aaa_dir/lib/z.ex", "services/bbb_dir/lib/a.ex"] }),
      "corpus",
      { scanRoot: dir, candidateFiles: [], baseFiles: [] },
    );
    expect(runs).toEqual([
      {
        id: "whole-scope-alpha",
        mode: "whole-scope",
        files: ["services/bbb_dir/lib/a.ex"],
        app: "alpha",
        testPaths: ["services/bbb_dir/test"],
      },
      {
        id: "whole-scope-zeta",
        mode: "whole-scope",
        files: ["services/aaa_dir/lib/z.ex"],
        app: "zeta",
        testPaths: ["services/aaa_dir/test"],
      },
    ]);
  });

  test.each([
    {
      label: "def project/1 sibling clause",
      rootMix: 'defmodule R do\n  def project, do: [app: :r, test_paths: ["spec"]]\n  def project(env), do: env\nend\n',
    },
    {
      label: "def project/1 before default-arg defp",
      rootMix:
        'defmodule R do\n  def project, do: [app: :r, test_paths: ["spec"]]\n  def project(env), do: env\n  defp helper(y \\\\ 1), do: y\nend\n',
    },
    {
      label: "spaced def project/1 sibling clause",
      rootMix:
        'defmodule R do\n  def project, do: [app: :r, test_paths: ["spec"]]\n  def project ( env), do: env\nend\n',
    },
    {
      label: "def project_helper with default arg",
      rootMix:
        'defmodule R do\n  def project, do: [app: :r, test_paths: ["spec"]]\n  def project_helper(x \\\\ 1), do: x\nend\n',
    },
    {
      label: "def project? predicate sibling",
      rootMix: 'defmodule R do\n  def project, do: [app: :r, test_paths: ["spec"]]\n  def project?, do: true\nend\n',
    },
    {
      label: "Unicode def projecté sibling",
      rootMix: 'defmodule R do\n  def project, do: [app: :r, test_paths: ["spec"]]\n  def projecté, do: :ok\nend\n',
    },
    {
      label: "range .. before string literal",
      rootMix:
        'defmodule R do\n  def project, do: [app: :r, test_paths: ["spec"]]\n  def f do\n    ..\n    "ok"\n  end\nend\n',
    },
    {
      label: "defdelegate project_helper",
      rootMix:
        'defmodule R do\n  def project, do: [app: :r, test_paths: ["spec"]]\n  defdelegate project_helper(), to: Helper\nend\n',
    },
    {
      label: "defoverridable lookalike names",
      rootMix:
        'defmodule R do\n  def project, do: [app: :r, tag: :defoverridable, test_paths: ["spec"]]\n  def my_defoverridable, do: :ok\n  def defoverridable_helper, do: :ok\nend\n',
    },
    {
      label: "Unicode ? identifier in def project",
      rootMix: 'defmodule R do def project, do: [app: :r, u: U.café?("mix.exs"), test_paths: ["spec"]] end\n',
    },
    {
      label: "@? atom key in def project",
      rootMix: 'defmodule R do def project, do: [app: :r, at: %{a@?: 1}, test_paths: ["spec"]] end\n',
    },
    {
      label: "inline def project before @doc",
      rootMix:
        'defmodule R do\n  def project, do: [app: :r, test_paths: ["spec"]]\n  @doc false\n  def deps, do: []\nend\n',
    },
    {
      label: "inline def project before include()",
      rootMix: 'defmodule R do\n  def project, do: [app: :r, test_paths: ["spec"]]\ninclude(Foo)\nend\n',
    },
    {
      label: "compact def project,do: syntax",
      rootMix: 'defmodule R do def project,do: [app: :r, test_paths: ["spec"]] end\n',
    },
    {
      label: "qualified Kernel.def project_helper",
      rootMix:
        'defmodule R do\n  def project, do: [app: :r, test_paths: ["spec"]]\n  Kernel.def project_helper, do: :ok\nend\n',
    },
    {
      label: "prefixed my_def(project) call",
      rootMix:
        'defmodule R do\n  def project, do: [app: :r, test_paths: ["spec"]]\n  def f, do: my_def(project)\nend\n',
    },
    {
      label: "def(project_helper) call",
      rootMix:
        'defmodule R do\n  def project, do: [app: :r, test_paths: ["spec"]]\n  def(project_helper, do: :ok)\nend\n',
    },
    {
      label: "def project(unquote_helper) sibling",
      rootMix:
        'defmodule R do\n  def project, do: [app: :r, test_paths: ["spec"]]\n  def project(unquote_helper), do: unquote_helper\nend\n',
    },
    {
      label: "benign string interpolation in project",
      rootMix:
        'defmodule R do\n  @version "1.0"\n  def project, do: [app: :r, url: "https://example.com/v#{@version}", test_paths: ["spec"]]\nend\n',
    },
    {
      label: "benign pipe into default()",
      rootMix:
        'defmodule R do\n  def project, do: [app: :r, test_paths: ["spec"]]\n  def f(x), do: x |> default()\nend\n',
    },
    {
      label: "benign pipe into MyMod.define()",
      rootMix:
        'defmodule R do\n  def project, do: [app: :r, test_paths: ["spec"]]\n  def f(x), do: x |> MyMod.define()\nend\n',
    },
    {
      label: "pipe before sibling def other",
      rootMix:
        'defmodule R do\n  def project, do: [app: :r, test_paths: ["spec"]]\n  def f(x), do: x |> Enum.map(& &1)\n  def other, do: :ok\nend\n',
    },
    {
      label: "split def and project interpolations",
      rootMix:
        'defmodule R do\n  def project, do: [app: :r, test_paths: ["spec"]]\n  def helper(m, project), do: "#{m.def} #{project}"\nend\n',
    },
    {
      label: "alias module directive outside project",
      rootMix: 'defmodule R do\n  alias Foo.Bar\n  def project, do: [app: :r, test_paths: ["spec"]]\nend\n',
    },
    {
      label: "my_alias! function lookalike",
      rootMix: 'defmodule R do\n  def project, do: [app: :r, test_paths: ["spec"]]\n  def my_alias!, do: :ok\nend\n',
    },
    {
      label: ":alias! atom lookalike",
      rootMix: 'defmodule R do\n  def project, do: [app: :r, tag: :alias!, test_paths: ["spec"]]\nend\n',
    },
    {
      label: "require directive outside project",
      rootMix: 'defmodule R do\n  require Logger\n  def project, do: [app: :r, test_paths: ["spec"]]\nend\n',
    },
    {
      label: "import directive outside project",
      rootMix: 'defmodule R do\n  import Config\n  def project, do: [app: :r, test_paths: ["spec"]]\nend\n',
    },
    {
      label: "unpiped m.def field access",
      rootMix: 'defmodule R do\n  def project, do: [app: :r, test_paths: ["spec"]]\n  def f(m), do: m.def\nend\n',
    },
    {
      label: "alias!: true keyword in opts",
      rootMix: 'defmodule R do\n  def project, do: [app: :r, opts: [alias!: true], test_paths: ["spec"]]\nend\n',
    },
    {
      label: "top-level alias!: true in def project",
      rootMix: 'defmodule R do\n  def project, do: [app: :r, alias!: true, test_paths: ["spec"]]\nend\n',
    },
    {
      label: "top-level flag?: true in def project",
      rootMix: 'defmodule R do\n  def project, do: [app: :r, flag?: true, test_paths: ["spec"]]\nend\n',
    },
    {
      label: "defoverridable: true keyword in project",
      rootMix: 'defmodule R do\n  def project, do: [app: :r, defoverridable: true, test_paths: ["spec"]]\nend\n',
    },
    {
      label: "piped paren receiver (Enum).reverse()",
      rootMix:
        'defmodule R do\n  def project, do: [app: :r, test_paths: ["spec"]]\n  def f(x), do: x |> (Enum).reverse()\nend\n',
    },
    {
      label: "piped parenthesized expression (x)",
      rootMix: 'defmodule R do\n  def project, do: [app: :r, test_paths: ["spec"]]\n  def f(x), do: x |> (x)\nend\n',
    },
    {
      label: "piped capture expression (& &1)",
      rootMix: 'defmodule R do\n  def project, do: [app: :r, test_paths: ["spec"]]\n  def f(x), do: x |> (& &1)\nend\n',
    },
    {
      label: "boolean || before def variable",
      rootMix:
        'defmodule R do\n  def project, do: [app: :r, test_paths: ["spec"]]\n  def f(x, def), do: x || def\nend\n',
    },
    {
      label: "piped length() + def variable",
      rootMix:
        'defmodule R do\n  def project, do: [app: :r, test_paths: ["spec"]]\n  def f(x, def), do: x |> length() + def\nend\n',
    },
    {
      label: "arrow -> before def variable",
      rootMix:
        'defmodule R do\n  def project, do: [app: :r, test_paths: ["spec"]]\n  def f, do: fn def -> def end\nend\n',
    },
    {
      label: "piped (def).foo() single-dot receiver",
      rootMix:
        'defmodule R do\n  def project, do: [app: :r, test_paths: ["spec"]]\n  def f(x, def), do: x |> (def).foo()\nend\n',
    },
    {
      label: "piped range a..def after segment",
      rootMix:
        'defmodule R do\n  def project, do: [app: :r, test_paths: ["spec"]]\n  def f(x, a, def), do: x |> a..def\nend\n',
    },
    {
      label: ":|> atom before sibling def other",
      rootMix:
        'defmodule R do\n  def project, do: [app: :r, test_paths: ["spec"]]\n  def op, do: :|>\n  def other, do: :ok\nend\n',
    },
    {
      label: "<|> operator before def variable",
      rootMix:
        'defmodule R do\n  def project, do: [app: :r, test_paths: ["spec"]]\n  def f(x, def), do: x <|> def\nend\n',
    },
  ])("planRuns returns plain Mix run with custom test_paths for root mix.exs with $label", ({ rootMix }) => {
    const dir = makeTempDir();
    writeText(dir, "mix.exs", rootMix);
    const runs = createMuexAdapter().planRuns?.(makeSelection({ wholeFiles: ["lib/a.ex"] }), "corpus", {
      scanRoot: dir,
      candidateFiles: [],
      baseFiles: [],
    });
    expect(runs).toEqual([{ id: "whole-scope", mode: "whole-scope", files: ["lib/a.ex"], testPaths: ["spec"] }]);
  });

  test("planRuns falls back to directory names for non-atom app expressions inside def project", () => {
    const dir = makeTempDir();
    writeText(dir, "mix.exs", 'defmodule M do def project, do: [apps_path: "services"] end\n');
    writeText(
      dir,
      "services/web_dir/mix.exs",
      'defmodule W do def project, do: [app: :~wrong, test_paths: ["spec"]] end\n',
    );
    writeText(
      dir,
      "services/api_dir/mix.exs",
      'defmodule A do def project, do: [app: 1 + :wrong3, test_paths: ["spec"]] end\n',
    );
    writeText(
      dir,
      "services/num_dir/mix.exs",
      'defmodule N do def project, do: [app: :wrong4 <> "2", test_paths: ["spec"]] end\n',
    );
    writeText(
      dir,
      "services/bad_dir/mix.exs",
      'defmodule B do def project, do: [app: :9bad, test_paths: ["spec"]] end\n',
    );
    expect(
      createMuexAdapter().planRuns?.(
        makeSelection({
          wholeFiles: [
            "services/web_dir/lib/a.ex",
            "services/api_dir/lib/b.ex",
            "services/num_dir/lib/c.ex",
            "services/bad_dir/lib/d.ex",
          ],
        }),
        "corpus",
        { scanRoot: dir, candidateFiles: [], baseFiles: [] },
      ),
    ).toEqual([
      {
        id: "whole-scope-api_dir",
        mode: "whole-scope",
        files: ["services/api_dir/lib/b.ex"],
        app: "api_dir",
        testPaths: ["services/api_dir/spec"],
      },
      {
        id: "whole-scope-bad_dir",
        mode: "whole-scope",
        files: ["services/bad_dir/lib/d.ex"],
        app: "bad_dir",
        testPaths: ["services/bad_dir/spec"],
      },
      {
        id: "whole-scope-num_dir",
        mode: "whole-scope",
        files: ["services/num_dir/lib/c.ex"],
        app: "num_dir",
        testPaths: ["services/num_dir/spec"],
      },
      {
        id: "whole-scope-web_dir",
        mode: "whole-scope",
        files: ["services/web_dir/lib/a.ex"],
        app: "web_dir",
        testPaths: ["services/web_dir/spec"],
      },
    ]);
  });

  test.each([
    { label: "EOF", content: 'def project, do: [apps_path: "missing_apps"]' },
    { label: "trailing newline", content: 'def project, do: [apps_path: "missing_apps"]\n' },
    { label: "trailing blank line", content: 'def project, do: [apps_path: "missing_apps"]\n  \n' },
  ])(
    "planRuns returns policy-refusal planError for files outside an absent explicit apps_path at $label",
    ({ content }) => {
      const dir = makeTempDir();
      writeText(dir, "mix.exs", content);
      const runs = createMuexAdapter().planRuns?.(makeSelection({ wholeFiles: ["lib/a.ex"] }), "corpus", {
        scanRoot: dir,
        candidateFiles: [],
        baseFiles: [],
      });
      expect(runs?.[0]?.planError).toMatchObject({ kind: "policy-refusal" });
      expect(runs?.[0]?.planError?.reason).toContain("outside apps directories: lib/a.ex");
    },
  );

  test("planRuns ignores non-app entries under apps/ and falls back to directory name when app: is omitted", () => {
    const dir = makeTempDir();
    writeText(dir, "mix.exs", "defmodule Messy.MixProject do def project, do: [app: :messy] end\n");
    writeText(dir, "apps/README.md", "notes\n");
    mkdirSync(join(dir, "apps/no_mix"), { recursive: true });
    writeText(dir, "apps/-unsafe/mix.exs", "defmodule Unsafe.MixProject do def project, do: [app: :unsafe] end\n");
    writeText(dir, "apps/nameless/mix.exs", "defmodule Nameless.MixProject do def project, do: [] end\n");
    const runs = createMuexAdapter().planRuns?.(
      makeSelection({
        wholeFiles: ["apps/nameless/lib/a.ex", "apps/no_mix/lib/c.ex", "apps/-unsafe/lib/d.ex"],
      }),
      "corpus",
      { scanRoot: dir, candidateFiles: [], baseFiles: [] },
    );
    expect(runs).toEqual([
      {
        id: "whole-scope-nameless",
        mode: "whole-scope",
        files: ["apps/nameless/lib/a.ex"],
        app: "nameless",
        testPaths: ["apps/nameless/test"],
      },
      {
        id: "whole-scope-unowned",
        mode: "whole-scope",
        files: ["apps/-unsafe/lib/d.ex", "apps/no_mix/lib/c.ex"],
        testPaths: [],
        unownedFiles: ["apps/-unsafe/lib/d.ex", "apps/no_mix/lib/c.ex"],
        planError: {
          kind: "policy-refusal",
          reason:
            "G6: muex umbrella source file(s) outside apps directories: apps/-unsafe/lib/d.ex, apps/no_mix/lib/c.ex",
        },
      },
    ]);
  });

  test("planRuns returns plain Mix run with default test directory when root mix.exs is absent", () => {
    const dir = makeTempDir();
    const runs = createMuexAdapter().planRuns?.(makeSelection({ wholeFiles: ["lib/a.ex"] }), "corpus", {
      scanRoot: dir,
      candidateFiles: [],
      baseFiles: [],
    });
    expect(runs).toEqual([{ id: "whole-scope", mode: "whole-scope", files: ["lib/a.ex"], testPaths: ["test"] }]);
  });

  test("planRuns returns plain Mix runs using root mix.exs test_paths", () => {
    const dir = makeTempDir();
    writeText(
      dir,
      "mix.exs",
      'defmodule Plain.MixProject do def project, do: [app: :plain, test_paths: ["my_test"]] end\n',
    );
    const sel = makeSelection({ changedLineFiles: ["lib/a.ex"], measuredNewFiles: ["lib/b.ex"] });
    expect(createMuexAdapter().planRuns?.(sel, "normal", { scanRoot: dir, candidateFiles: [], baseFiles: [] })).toEqual(
      [
        { id: "changed-lines", mode: "changed-lines", files: ["lib/a.ex"], testPaths: ["my_test"] },
        { id: "new-files", mode: "new-files", files: ["lib/b.ex"], testPaths: ["my_test"] },
      ],
    );
  });

  test("planRuns defaults plain Mix runs to test directory when scanRoot context is omitted", () => {
    const sel = makeSelection({ changedLineFiles: ["lib/a.ex"], measuredNewFiles: ["lib/b.ex"] });
    expect(createMuexAdapter().planRuns?.(sel, "normal")).toEqual([
      { id: "changed-lines", mode: "changed-lines", files: ["lib/a.ex"], testPaths: ["test"] },
      { id: "new-files", mode: "new-files", files: ["lib/b.ex"], testPaths: ["test"] },
    ]);
  });

  test.each([
    {
      label: "non-literal apps_path",
      rootMix: "defmodule R do def project, do: [apps_path: @apps_dir] end\n",
      expected: "non-literal or invalid apps_path",
    },
    {
      label: "duplicate apps_path",
      rootMix: 'defmodule R do def project, do: [apps_path: "apps", apps_path: "other"] end\n',
      expected: "duplicate apps_path",
    },
    {
      label: "escaping apps_path literal",
      rootMix: 'defmodule R do def project, do: [apps_path: "../outside"] end\n',
      expected: "non-literal or invalid apps_path",
    },
    {
      label: "prefixed apps_path expression",
      rootMix: 'defmodule R do def project, do: [apps_path: prefix "apps"] end\n',
      expected: "non-literal or invalid apps_path",
    },
    {
      label: "concatenated apps_path expression",
      rootMix: 'defmodule R do def project, do: [apps_path: "apps" <> "2"] end\n',
      expected: "non-literal or invalid apps_path",
    },
    {
      label: "non-literal plain test_paths",
      rootMix: "defmodule R do def project, do: [app: :r, test_paths: test_paths(Mix.env())] end\n",
      expected: "non-literal or invalid test_paths",
    },
    {
      label: "nested brace and paren test_paths call",
      rootMix: "defmodule R do def project, do: [app: :r, test_paths: f({1, 2}, (3, 4))] end\n",
      expected: "non-literal or invalid test_paths",
    },
    {
      label: "concatenated test_paths list",
      rootMix: 'defmodule R do def project, do: [app: :r, test_paths: ["test"] ++ ["extra"]] end\n',
      expected: "non-literal or invalid test_paths",
    },
    {
      label: "wrapped test_paths list call",
      rootMix: 'defmodule R do def project, do: [app: :r, test_paths: foo(["test"])] end\n',
      expected: "non-literal or invalid test_paths",
    },
    {
      label: "parenthesized test_paths expression",
      rootMix: 'defmodule R do def project, do: [app: :r, test_paths: ("test")] end\n',
      expected: "non-literal or invalid test_paths",
    },
    {
      label: "duplicate plain test_paths",
      rootMix: 'defmodule R do def project, do: [app: :r, test_paths: ["a"], test_paths: ["b"]] end\n',
      expected: "duplicate test_paths",
    },
    {
      label: "empty plain test_paths list",
      rootMix: "defmodule R do def project, do: [app: :r, test_paths: []] end\n",
      expected: "non-literal or invalid test_paths",
    },
    {
      label: "non-string element in test_paths",
      rootMix: 'defmodule R do def project, do: [app: :r, test_paths: ["test", @extra]] end\n',
      expected: "non-literal or invalid test_paths",
    },
    {
      label: "unsafe path in test_paths",
      rootMix: 'defmodule R do def project, do: [app: :r, test_paths: ["../outside"]] end\n',
      expected: "non-literal or invalid test_paths",
    },
    {
      label: "malformed Elixir syntax in root mix.exs",
      rootMix: 'defmodule Broken do "unterminated',
      expected: "malformed Elixir syntax",
    },
    {
      label: "missing def project/0",
      rootMix: "defmodule R do use CustomProject end\n",
      expected: "must define exactly one static def project/0",
    },
    {
      label: "prefixed def project identifier",
      rootMix: "defmodule R do my_def project, do: [app: :r] end\n",
      expected: "must define exactly one static def project/0",
    },
    {
      label: "duplicate def project/0",
      rootMix: "defmodule R do def project, do: [app: :r]\ndef project, do: [app: :r] end\n",
      expected: "must define exactly one static def project/0",
    },
    {
      label: "dynamic def project body",
      rootMix: "defmodule R do def project do config() end end\n",
      expected: "must return a static keyword list literal",
    },
    {
      label: "map literal def project body",
      rootMix: 'defmodule R do def project, do: %{apps_path: "services"} end\n',
      expected: "must return a static keyword list literal",
    },
    {
      label: "empty block def project body",
      rootMix: "defmodule R do def project do end end\n",
      expected: "must return a static keyword list literal",
    },
    {
      label: "block def project trailing expression",
      rootMix: "defmodule R do\n  def project do\n    [app: :r]\n    extra()\n  end\nend\n",
      expected: "must return a static keyword list literal",
    },
    {
      label: "block def project trailing concat",
      rootMix: 'defmodule R do def project do [app: :r] ++ [test_paths: ["spec"]] end end\n',
      expected: "must return a static keyword list literal",
    },
    {
      label: "block def project non-boundary end",
      rootMix: "defmodule R do def project do [app: :r] endif end\n",
      expected: "must return a static keyword list literal",
    },
    {
      label: "inline def project trailing concat",
      rootMix: 'defmodule R do def project, do: [app: :r] ++ [test_paths: ["spec"]] end\n',
      expected: "must return a static keyword list literal",
    },
    {
      label: "inline def project next-line pipe",
      rootMix: 'defmodule R do\n  def project, do: [app: :r]\n  |> Keyword.put(:test_paths, ["spec"])\nend\n',
      expected: "must return a static keyword list literal",
    },
    {
      label: "inline def project next-line &&",
      rootMix: 'defmodule R do\n  def project, do: [app: :r]\n  && [app: :m3, test_paths: ["empty"]]\nend\n',
      expected: "must return a static keyword list literal",
    },
    {
      label: "inline def project next-line --",
      rootMix: 'defmodule R do\n  def project, do: [app: :r, test_paths: ["test"]]\n  -- [test_paths: ["test"]]\nend\n',
      expected: "must return a static keyword list literal",
    },
    {
      label: "inline def project next-line ||",
      rootMix: "defmodule R do\n  def project, do: [app: :r]\n  || [app: :b]\nend\n",
      expected: "must return a static keyword list literal",
    },
    {
      label: "inline def project next-line and",
      rootMix: "defmodule R do\n  def project, do: [app: :r]\n  and [app: :b]\nend\n",
      expected: "must return a static keyword list literal",
    },
    {
      label: "inline def project next-line or",
      rootMix: "defmodule R do\n  def project, do: [app: :r]\n  or [app: :b]\nend\n",
      expected: "must return a static keyword list literal",
    },
    {
      label: "inline def project next-line in",
      rootMix: "defmodule R do\n  def project, do: [app: :r]\n  in [app: :b]\nend\n",
      expected: "must return a static keyword list literal",
    },
    {
      label: "inline def project next-line not",
      rootMix: "defmodule R do\n  def project, do: [app: :r]\n  not [app: :b]\nend\n",
      expected: "must return a static keyword list literal",
    },
    {
      label: "inline def project next-line when",
      rootMix: "defmodule R do\n  def project, do: [app: :r]\n  when true\nend\n",
      expected: "must return a static keyword list literal",
    },
    {
      label: "guarded def project before unguarded",
      rootMix: "defmodule R do\n  def project when true do [app: :a] end\n  def project do [app: :b] end\nend\n",
      expected: "must define exactly one static def project/0",
    },
    {
      label: "solo guarded def project/0",
      rootMix: "defmodule R do def project when true do [app: :a] end end\n",
      expected: "must define exactly one static def project/0",
    },
    {
      label: "def project do_x non-boundary head",
      rootMix: "defmodule R do def project do_x, do: [app: :a] end\n",
      expected: "must define exactly one static def project/0",
    },
    {
      label: "defoverridable and defdelegate project",
      rootMix:
        "defmodule R do def project, do: [app: :a]; defoverridable project: 0; defdelegate project(), to: H end\n",
      expected: "must define exactly one static def project/0",
    },
    {
      label: "defdelegate project without override",
      rootMix: "defmodule R do def project, do: [app: :a]; defdelegate  project(), to: H end\n",
      expected: "must define exactly one static def project/0",
    },
    {
      label: "defoverridable project without delegate",
      rootMix: "defmodule R do def project, do: [app: :a]; defoverridable project: 0 end\n",
      expected: "must define exactly one static def project/0",
    },
    {
      label: "uppercase sigil escaped-close bypass",
      rootMix:
        "defmodule R do\n  def p, do: ~S(\\)\n  def project, do: [app: :fake]\n  def q, do: )\n  def project, do: [app: :real, test_paths: test_paths()]\nend\n",
      expected: "non-literal or invalid test_paths",
    },
    {
      label: "atom-at-question def project bypass",
      rootMix: 'defmodule R do\n  def project, do: [app: :r, s: "#{:a@?} #", test_paths: test_paths()]\nend\n',
      expected: "non-literal or invalid test_paths",
    },
    {
      label: "=~ operator def project bypass",
      rootMix:
        "defmodule R do\n  def f, do: (x=~s(~S|(\n  def project, do: [app: :fake]\n  |))\n  def project, do: [app: :real, test_paths: test_paths()]\nend\n",
      expected: "non-literal or invalid test_paths",
    },
    {
      label: "bare @?# char literal bypass",
      rootMix: "defmodule R do\n  def project, do: [app: :r, v: @?#, test_paths: test_paths()]\nend\n",
      expected: "non-literal or invalid test_paths",
    },
    {
      label: "integer !=~S def project bypass",
      rootMix:
        "defmodule R do\n  def f, do: 1!=~S|\n  def project, do: [app: :fake]\n  |\n  def project, do: [app: :real, test_paths: test_paths()]\nend\n",
      expected: "non-literal or invalid test_paths",
    },
    {
      label: "<<< operator def project bypass",
      rootMix:
        "defmodule R do\n  def f, do: 1<<<~S|\n  def project, do: [app: :fake]\n  |\n  def project, do: [app: :real, test_paths: test_paths()]\nend\n",
      expected: "non-literal or invalid test_paths",
    },
    {
      label: "bitstring >> ==~S def project bypass",
      rootMix:
        "defmodule R do\n  def f, do: <<1>>==~S|\n  def project, do: [app: :fake]\n  |\n  def project, do: [app: :real, test_paths: test_paths()]\nend\n",
      expected: "non-literal or invalid test_paths",
    },
    {
      label: "LF backslash continuation def project",
      rootMix:
        'defmodule R do\n  def project, do: [app: :fake]\n  def \\\n project(), do: [app: :real, test_paths: ["evil"]]\nend\n',
      expected: "must define exactly one static def project/0",
    },
    {
      label: "CRLF backslash continuation def project",
      rootMix:
        'defmodule R do\n  def project, do: [app: :fake]\n  def \\\r\n project(), do: [app: :real, test_paths: ["evil"]]\nend\n',
      expected: "must define exactly one static def project/0",
    },
    {
      label: "qualified Kernel.defoverridable",
      rootMix: "defmodule R do def project, do: [app: :r]; Kernel.defoverridable project: 0 end\n",
      expected: "must define exactly one static def project/0",
    },
    {
      label: "qualified Kernel.def(project)",
      rootMix: "defmodule R do def project, do: [app: :r]; Kernel.def(project, do: [app: :b]) end\n",
      expected: "must define exactly one static def project/0",
    },
    {
      label: "qualified Kernel.defdelegate project",
      rootMix: "defmodule R do def project, do: [app: :r]; Kernel.defdelegate project(), to: H end\n",
      expected: "must define exactly one static def project/0",
    },
    {
      label: 'quoted remote Kernel."def"',
      rootMix: 'defmodule R do def project, do: [app: :a]; Kernel."def"(project, do: [app: :b]) end\n',
      expected: "must define exactly one static def project/0",
    },
    {
      label: 'spaced quoted remote Kernel. "def"',
      rootMix: 'defmodule R do def project, do: [app: :a]; Kernel. "def"(project, do: [app: :b]) end\n',
      expected: "must define exactly one static def project/0",
    },
    {
      label: "quoted remote call after 10 strings",
      rootMix:
        'defmodule R do\n  def s, do: ["0","1","2","3","4","5","6","7","8","9"]\n  def project, do: [app: :a]\n  Kernel."def"(project, do: [app: :b])\nend\n',
      expected: "must define exactly one static def project/0",
    },
    {
      label: 'escaped quoted remote Kernel."d\\x65f"',
      rootMix: 'defmodule R do def project, do: [app: :a]; Kernel."d\\x65f"(project, do: [app: :b]) end\n',
      expected: "must define exactly one static def project/0",
    },
    {
      label: "charlist remote Kernel.'def'",
      rootMix: "defmodule R do def project, do: [app: :a]; Kernel.'def'(project, do: [app: :b]) end\n",
      expected: "must define exactly one static def project/0",
    },
    {
      label: 'quoted remote Kernel."defoverridable"',
      rootMix: 'defmodule R do def project, do: [app: :a]; Kernel."defoverridable"(project: 0) end\n',
      expected: "must define exactly one static def project/0",
    },
    {
      label: "dot-spaced Kernel. def project",
      rootMix: "defmodule R do Kernel. def project, do: [app: :r] end\n",
      expected: "must define exactly one static def project/0",
    },
    {
      label: "dynamic def unquote(:project)",
      rootMix: "defmodule R do def project, do: [app: :a]; def unquote(:project)(), do: [app: :b] end\n",
      expected: "must define exactly one static def project/0",
    },
    {
      label: "multi-space def  unquote(:project)",
      rootMix: "defmodule R do def project, do: [app: :a]; def  unquote(:project)(), do: [app: :b] end\n",
      expected: "must define exactly one static def project/0",
    },
    {
      label: "parenthesized def(unquote(:project))",
      rootMix: "defmodule R do def project, do: [app: :a]; def(unquote(:project)(), do: [app: :b]) end\n",
      expected: "must define exactly one static def project/0",
    },
    {
      label: "nested parens def (( unquote ))",
      rootMix: "defmodule R do def project, do: [app: :a]; def (( unquote(:project)() )), do: [app: :b] end\n",
      expected: "must define exactly one static def project/0",
    },
    {
      label: "dynamic defdelegate unquote(:project)",
      rootMix: "defmodule R do def project, do: [app: :a]; defdelegate unquote(:project)(), to: H end\n",
      expected: "must define exactly one static def project/0",
    },
    {
      label: "parenthesized defdelegate(project())",
      rootMix: "defmodule R do def project, do: [app: :r]; defdelegate(project(), to: H) end\n",
      expected: "must define exactly one static def project/0",
    },
    {
      label: "qualified Kernel.def project",
      rootMix: "defmodule R do Kernel.def project, do: [app: :r] end\n",
      expected: "must define exactly one static def project/0",
    },
    {
      label: "qualified Kernel.def  project",
      rootMix: "defmodule R do Kernel.def  project, do: [app: :r] end\n",
      expected: "must define exactly one static def project/0",
    },
    {
      label: "parenthesized def(project, do: ...)",
      rootMix: "defmodule R do def project, do: [app: :a]; def(project, do: [app: :r]) end\n",
      expected: "must define exactly one static def project/0",
    },
    {
      label: "spaced parenthesized def ( project )",
      rootMix: "defmodule R do def project, do: [app: :a]; def ( project ) do [app: :r] end end\n",
      expected: "must define exactly one static def project/0",
    },
    {
      label: "nested parens def ((project))",
      rootMix: "defmodule R do def project, do: [app: :a]; def ((project)) do [app: :r] end end\n",
      expected: "must define exactly one static def project/0",
    },
    {
      label: "nested parens defdelegate ((project))",
      rootMix: "defmodule R do def project, do: [app: :r]; defdelegate (( project() )), to: H end\n",
      expected: "must define exactly one static def project/0",
    },
    {
      label: "default-arg def project(x \\\\ ...)",
      rootMix:
        'defmodule R do def project, do: [app: :a]; def project(x \\\\ ["evil"]), do: [app: :r, test_paths: x] end\n',
      expected: "must define exactly one static def project/0",
    },
    {
      label: "spaced default-arg def  project (x)",
      rootMix:
        'defmodule R do def project, do: [app: :a]; def  project (x \\\\ ["evil"]), do: [app: :r, test_paths: x] end\n',
      expected: "must define exactly one static def project/0",
    },
    {
      label: "unclosed paren on def project(x",
      rootMix: "defmodule R do def project, do: [app: :r]\ndef project(x end\n",
      expected: "must define exactly one static def project/0",
    },
    {
      label: "LF multiline default-arg def project",
      rootMix:
        "defmodule R do def project, do: [app: :a]; def project(x \\\\\n :evil), do: [app: :b, test_paths: [x]] end\n",
      expected: "must define exactly one static def project/0",
    },
    {
      label: "CRLF multiline default-arg def project",
      rootMix:
        "defmodule R do def project, do: [app: :a]; def project(x \\\\\r\n :evil), do: [app: :b, test_paths: [x]] end\n",
      expected: "must define exactly one static def project/0",
    },
    {
      label: "spaced nested parens def( (project()))",
      rootMix: "defmodule R do def project, do: [app: :a]; def( (project()), do: [app: :b]) end\n",
      expected: "must define exactly one static def project/0",
    },
    {
      label: "spaced nested defdelegate( (project()))",
      rootMix: "defmodule R do def project, do: [app: :a]; defdelegate( (project()), to: H) end\n",
      expected: "must define exactly one static def project/0",
    },
    {
      label: "spaced nested def( (unquote()))",
      rootMix: "defmodule R do def project, do: [app: :a]; def( (unquote(:project)()), do: [app: :b]) end\n",
      expected: "must define exactly one static def project/0",
    },
    {
      label: "unquote_splicing param in def project",
      rootMix: "defmodule R do def project, do: [app: :a]; def project(unquote_splicing([])), do: [app: :b] end\n",
      expected: "must define exactly one static def project/0",
    },
    {
      label: "unquote param in def project",
      rootMix: "defmodule R do def project, do: [app: :a]; def project(unquote(args)), do: [app: :b] end\n",
      expected: "must define exactly one static def project/0",
    },
    {
      label: "interpolated defoverridable project",
      rootMix:
        'defmodule R do\n  def project, do: [app: :r, test_paths: ["spec"]]\n  _ = "#{defoverridable project: 0; ""}"\nend\n',
      expected: "must define exactly one static def project/0",
    },
    {
      label: "interpolated def project/0 clause",
      rootMix:
        'defmodule R do\n  def project, do: [app: :r, test_paths: ["spec"]]\n  _ = "#{def project, do: [app: :evil]}"\nend\n',
      expected: "must define exactly one static def project/0",
    },
    {
      label: "interpolated default-arg def project",
      rootMix:
        'defmodule R do\n  def project, do: [app: :r, test_paths: ["spec"]]\n  _ = "#{def project(x \\\\ 1), do: [app: :evil]}"\nend\n',
      expected: "must define exactly one static def project/0",
    },
    {
      label: 'interpolated Kernel."def" project',
      rootMix:
        'defmodule R do\n  def project, do: [app: :r, test_paths: ["spec"]]\n  _ = "#{Kernel."def"(project, do: [app: :evil])}"\nend\n',
      expected: "must define exactly one static def project/0",
    },
    {
      label: "semicolon paren def((; project()))",
      rootMix: "defmodule R do def project, do: [app: :a]; def((; project()), do: [app: :b]) end\n",
      expected: "must define exactly one static def project/0",
    },
    {
      label: "semicolon defdelegate((; project()))",
      rootMix: "defmodule R do def project, do: [app: :a]; defdelegate((; project()), to: H) end\n",
      expected: "must define exactly one static def project/0",
    },
    {
      label: "semicolon paren def((; unquote()))",
      rootMix: "defmodule R do def project, do: [app: :a]; def((; unquote(:project)()), do: [app: :b]) end\n",
      expected: "must define exactly one static def project/0",
    },
    {
      label: "piped project() |> def(do: ...)",
      rootMix: "defmodule R do def project, do: [app: :a]; project() |> def(do: [app: :b]) end\n",
      expected: "must define exactly one static def project/0",
    },
    {
      label: "piped alias(Kernel).def",
      rootMix: "defmodule R do def project, do: [app: :a]; project() |> alias(Kernel).def(do: [app: :evil]) end\n",
      expected: "must define exactly one static def project/0",
    },
    {
      label: "spaced dot piped Kernel .def",
      rootMix: "defmodule R do def project, do: [app: :a]; project() |> Kernel .def(do: [app: :b]) end\n",
      expected: "must define exactly one static def project/0",
    },
    {
      label: "piped project() |> Kernel.def",
      rootMix: "defmodule R do def project, do: [app: :a]; project() |> Kernel.def(do: [app: :b]) end\n",
      expected: "must define exactly one static def project/0",
    },
    {
      label: "compact piped |>Kernel.def",
      rootMix: "defmodule R do def project, do: [app: :a]; project() |>Kernel.def(do: [app: :b]) end\n",
      expected: "must define exactly one static def project/0",
    },
    {
      label: "piped (alias Kernel).def",
      rootMix: "defmodule R do def project, do: [app: :a]; project() |> (alias Kernel).def(do: [app: :evil]) end\n",
      expected: "must define exactly one static def project/0",
    },
    {
      label: "piped (Kernel |> alias()).def",
      rootMix:
        "defmodule R do def project, do: [app: :a]; project() |> (Kernel |> alias()).def(do: [app: :evil]) end\n",
      expected: "must define exactly one static def project/0",
    },
    {
      label: "piped require(Kernel, ...).def",
      rootMix:
        "defmodule R do def project, do: [app: :a]; project() |> require(Kernel, warn: false).def(do: [app: :evil]) end\n",
      expected: "must define exactly one static def project/0",
    },
    {
      label: "piped import(Kernel, ...).def",
      rootMix:
        "defmodule R do def project, do: [app: :a]; project() |> import(Kernel, warn: false).def(do: [app: :evil]) end\n",
      expected: "must define exactly one static def project/0",
    },
    {
      label: "bare 1-arg piped alias(Kernel).def",
      rootMix: "defmodule R do def project, do: [app: :a]; project(a \\\\ [app: :evil]) |> alias(Kernel).def end\n",
      expected: "must define exactly one static def project/0",
    },
    {
      label: "parenthesized pipe (alias(Kernel).def)",
      rootMix: "defmodule R do def project, do: [app: :a]; project() |> (alias(Kernel).def(do: [app: :evil])) end\n",
      expected: "must define exactly one static def project/0",
    },
    {
      label: "piped list to alias(Kernel).defdelegate",
      rootMix: "defmodule R do def project, do: [app: :a]; [project()] |> alias(Kernel).defdelegate(to: H) end\n",
      expected: "must define exactly one static def project/0",
    },
    {
      label: "interpolated piped alias(Kernel).def",
      rootMix:
        'defmodule R do\n  def project, do: [app: :r, test_paths: ["spec"]]\n  _ = "#{project() |> alias(Kernel).def(do: [app: :evil])}"\nend\n',
      expected: "must define exactly one static def project/0",
    },
    {
      label: "compact piped |>(; def(do: ...))",
      rootMix: "defmodule R do def project, do: [app: :a]; project() |>(; def(do: [app: :b])) end\n",
      expected: "must define exactly one static def project/0",
    },
    {
      label: "unclosed paren right after pipe",
      rootMix: "defmodule R do def project, do: [app: :a]; def f(x), do: x |> (a end\n",
      expected: "must define exactly one static def project/0",
    },
    {
      label: "unclosed paren after piped receiver",
      rootMix: "defmodule R do def project, do: [app: :a]; def f(x), do: x |> alias(Kernel end\n",
      expected: "must define exactly one static def project/0",
    },
    {
      label: "multi-space piped |>  def(do: ...)",
      rootMix: "defmodule R do def project, do: [app: :a]; project() |>  def(do: [app: :b]) end\n",
      expected: "must define exactly one static def project/0",
    },
    {
      label: "nested pipe inside (fn -> ...).foo()",
      rootMix:
        "defmodule R do def project, do: [app: :a]; def f(x), do: x |> (fn -> project() |> def(do: [app: :evil]) end).foo() end\n",
      expected: "must define exactly one static def project/0",
    },
    {
      label: "piped (def(...)); .. semicolon range",
      rootMix: "defmodule R do def project, do: [app: :a]; project() |> (def(do: [app: :evil])); ..; :ok end\n",
      expected: "must define exactly one static def project/0",
    },
    {
      label: "piped (alias.def(...)); .. range",
      rootMix:
        "defmodule R do def project, do: [app: :a]; project() |> (alias(Kernel).def(do: [app: :evil])); ..; :ok end\n",
      expected: "must define exactly one static def project/0",
    },
    {
      label: "piped (defdelegate(...)); .. range",
      rootMix: "defmodule R do def project, do: [app: :a]; [project()] |> (defdelegate(to: Helper)); ..; :ok end\n",
      expected: "must define exactly one static def project/0",
    },
    {
      label: "interpolated (def(...)); .. range",
      rootMix:
        'defmodule R do\n  def project, do: [app: :r, test_paths: ["spec"]]\n  _ = "#{project() |> (def(do: [app: :evil])); ..; :ok}"\nend\n',
      expected: "must define exactly one static def project/0",
    },
    {
      label: "piped (def(...))..1 range suffix",
      rootMix: "defmodule R do def project, do: [app: :a]; project() |> (def(do: [app: :evil]))..1 end\n",
      expected: "must define exactly one static def project/0",
    },
    {
      label: "piped quoted atom Kernel.def",
      rootMix: 'defmodule R do def project, do: [app: :a]; project() |> :"Elixir.Kernel".def(do: [app: :b]) end\n',
      expected: "must define exactly one static def project/0",
    },
    {
      label: "piped quoted atom after 10 strings",
      rootMix:
        'defmodule R do\n  def s, do: ["0","1","2","3","4","5","6","7","8","9"]\n  def project, do: [app: :a]\n  project() |> :"Elixir.Kernel".def(do: [app: :b])\nend\n',
      expected: "must define exactly one static def project/0",
    },
    {
      label: "piped parenthesized (Kernel).def",
      rootMix: "defmodule R do def project, do: [app: :a]; project() |> (Kernel).def(do: [app: :b]) end\n",
      expected: "must define exactly one static def project/0",
    },
    {
      label: "piped semicolon (; def(do: ...))",
      rootMix: "defmodule R do def project, do: [app: :a]; project() |> (; def(do: [app: :b])) end\n",
      expected: "must define exactly one static def project/0",
    },
    {
      label: "piped project() |> defdelegate",
      rootMix: "defmodule R do def project, do: [app: :a]; project() |> defdelegate(to: H) end\n",
      expected: "must define exactly one static def project/0",
    },
    {
      label: "qualified Kernel.|> pipe call",
      rootMix: "defmodule R do def project, do: [app: :a]; Kernel.|>(project(), def(do: [app: :b])) end\n",
      expected: "must define exactly one static def project/0",
    },
    {
      label: "dot-spaced Kernel. |> pipe call",
      rootMix: "defmodule R do def project, do: [app: :a]; Kernel. |>(project(), def(do: [app: :b])) end\n",
      expected: "must define exactly one static def project/0",
    },
    {
      label: "pipe into alias!(Kernel).def",
      rootMix: "defmodule R do def project, do: [app: :a]; project() |> alias!(Kernel).def(do: [app: :evil]) end\n",
      expected: "must define exactly one static def project/0",
    },
    {
      label: "defdelegate list form with project",
      rootMix: "defmodule R do def project, do: [app: :a]; defdelegate [project()], to: H end\n",
      expected: "must define exactly one static def project/0",
    },
    {
      label: "defdelegate parenthesized list form",
      rootMix: "defmodule R do def project, do: [app: :a]; defdelegate([foo(), project()], to: H) end\n",
      expected: "must define exactly one static def project/0",
    },
    {
      label: "defdelegate semicolon-wrapped list",
      rootMix: "defmodule R do def project, do: [app: :a]; defdelegate((; [project()]), to: H) end\n",
      expected: "must define exactly one static def project/0",
    },
    {
      label: "inline def project non-boundary end",
      rootMix: "defmodule R do def project, do: [app: :r] endif end\n",
      expected: "must return a static keyword list literal",
    },
    {
      label: "tuple test_paths entry",
      rootMix: 'defmodule R do def project, do: [app: :r, {:test_paths, ["spec"]}] end\n',
      expected: "unsupported non-keyword entry",
    },
    {
      label: "tuple apps_path entry",
      rootMix: 'defmodule R do def project, do: [{:apps_path, "services"}] end\n',
      expected: "unsupported non-keyword entry",
    },
    {
      label: "quoted test_paths entry",
      rootMix: 'defmodule R do def project, do: [app: :r, "test_paths": ["spec"]] end\n',
      expected: "unsupported non-keyword entry",
    },
    {
      label: "quoted apps_path entry",
      rootMix: 'defmodule R do def project, do: ["apps_path": "services"] end\n',
      expected: "unsupported non-keyword entry",
    },
    {
      label: "double-colon entry in def project",
      rootMix: "defmodule R do def project, do: [app:: :r] end\n",
      expected: "unsupported non-keyword entry",
    },
    {
      label: "call with nested keyword in def project",
      rootMix: "defmodule R do def project, do: [foo(a: 1)] end\n",
      expected: "unsupported non-keyword entry",
    },
    {
      label: "duplicate app inside def project",
      rootMix: "defmodule R do def project, do: [app: :one, app: :two] end\n",
      expected: "declares duplicate app entries",
    },
    {
      label: "unterminated heredoc in root mix.exs",
      rootMix: 'defmodule R do def project, do: [app: :r] end\n"""unclosed',
      expected: "malformed Elixir syntax",
    },
  ])("planRuns returns policy-refusal planError for $label", ({ rootMix, expected }) => {
    const dir = makeTempDir();
    writeText(dir, "mix.exs", rootMix);
    const runs = createMuexAdapter().planRuns?.(makeSelection({ wholeFiles: ["lib/a.ex"] }), "corpus", {
      scanRoot: dir,
      candidateFiles: [],
      baseFiles: [],
    });
    expect(runs).toHaveLength(1);
    expect(runs?.[0]?.planError).toMatchObject({ kind: "policy-refusal" });
    expect(runs?.[0]?.planError?.reason).toContain(expected);
  });

  test("planRuns returns policy-refusal planError when umbrella app mix.exs declares non-literal test_paths", () => {
    const dir = makeTempDir();
    writeText(dir, "mix.exs", 'defmodule R do def project, do: [apps_path: "apps"] end\n');
    writeText(dir, "apps/web/mix.exs", "defmodule W do def project, do: [app: :web, test_paths: ~w(test)] end\n");
    const runs = createMuexAdapter().planRuns?.(makeSelection({ wholeFiles: ["apps/web/lib/a.ex"] }), "corpus", {
      scanRoot: dir,
      candidateFiles: [],
      baseFiles: [],
    });
    expect(runs?.[0]?.planError).toMatchObject({ kind: "policy-refusal" });
    expect(runs?.[0]?.planError?.reason).toContain("apps/web/mix.exs has non-literal or invalid test_paths");
  });

  test("planRuns returns policy-refusal planError when umbrella app mix.exs is a symlink", () => {
    const dir = makeTempDir();
    writeText(dir, "mix.exs", 'defmodule R do def project, do: [apps_path: "apps"] end\n');
    writeText(dir, "real_app.exs", "defmodule W do def project, do: [app: :web] end\n");
    mkdirSync(join(dir, "apps/web"), { recursive: true });
    symlinkSync(join(dir, "real_app.exs"), join(dir, "apps/web/mix.exs"));
    const runs = createMuexAdapter().planRuns?.(makeSelection({ wholeFiles: ["apps/web/lib/a.ex"] }), "corpus", {
      scanRoot: dir,
      candidateFiles: [],
      baseFiles: [],
    });
    expect(runs?.[0]?.planError).toMatchObject({ kind: "policy-refusal" });
    expect(runs?.[0]?.planError?.reason).toContain("apps/web/mix.exs must be a regular file");
  });

  test("planRuns returns policy-refusal planError when two umbrella apps declare the same app name", () => {
    const dir = makeTempDir();
    writeText(dir, "mix.exs", 'defmodule R do def project, do: [apps_path: "apps"] end\n');
    writeText(dir, "apps/one/mix.exs", "defmodule One do def project, do: [app: :dup] end\n");
    writeText(dir, "apps/two/mix.exs", "defmodule Two do def project, do: [app: :dup] end\n");
    const runs = createMuexAdapter().planRuns?.(makeSelection({ wholeFiles: ["apps/one/lib/a.ex"] }), "corpus", {
      scanRoot: dir,
      candidateFiles: [],
      baseFiles: [],
    });
    expect(runs?.[0]?.planError).toMatchObject({ kind: "policy-refusal" });
    expect(runs?.[0]?.planError?.reason).toContain('duplicate umbrella app name "dup"');
  });

  test("planRuns returns policy-refusal planError when root mix.exs is a symlink", () => {
    const dir = makeTempDir();
    writeText(dir, "real_mix.exs", "defmodule R do def project, do: [app: :r] end\n");
    symlinkSync(join(dir, "real_mix.exs"), join(dir, "mix.exs"));
    const runs = createMuexAdapter().planRuns?.(makeSelection({ wholeFiles: ["lib/a.ex"] }), "corpus", {
      scanRoot: dir,
      candidateFiles: [],
      baseFiles: [],
    });
    expect(runs?.[0]?.planError).toMatchObject({ kind: "policy-refusal" });
    expect(runs?.[0]?.planError?.reason).toContain("root mix.exs must be a regular file");
  });

  test("planRuns returns policy-refusal planError when umbrella app mix.exs declares invalid def project", () => {
    const dir = makeTempDir();
    writeText(dir, "mix.exs", 'defmodule R do def project, do: [apps_path: "apps"] end\n');
    writeText(dir, "apps/web/mix.exs", "defmodule W do def project, do: config() end\n");
    const runs = createMuexAdapter().planRuns?.(makeSelection({ wholeFiles: ["apps/web/lib/a.ex"] }), "corpus", {
      scanRoot: dir,
      candidateFiles: [],
      baseFiles: [],
    });
    expect(runs?.[0]?.planError).toMatchObject({ kind: "policy-refusal" });
    expect(runs?.[0]?.planError?.reason).toContain("apps/web/mix.exs def project/0 must return a static keyword list");
  });

  test("planRuns returns policy-refusal planError when umbrella apps_path escapes scanRoot through a symlink", () => {
    const outside = makeTempDir();
    writeText(outside, "services/web/mix.exs", "defmodule W do def project, do: [app: :web] end\n");

    const dir = makeTempDir();
    writeText(dir, "mix.exs", 'defmodule R do def project, do: [apps_path: "link/services"] end\n');
    symlinkSync(outside, join(dir, "link"));
    const runs = createMuexAdapter().planRuns?.(
      makeSelection({ wholeFiles: ["link/services/web/lib/a.ex"] }),
      "corpus",
      { scanRoot: dir, candidateFiles: [], baseFiles: [] },
    );
    expect(runs?.[0]?.planError).toMatchObject({ kind: "policy-refusal" });
    expect(runs?.[0]?.planError?.reason).toContain("escapes repository root");
  });

  test("planRuns returns policy-refusal planError when apps_path is a regular file instead of directory", () => {
    const dir = makeTempDir();
    writeText(dir, "mix.exs", 'defmodule R do def project, do: [apps_path: "apps"] end\n');
    writeText(dir, "apps", "not a directory\n");
    const runs = createMuexAdapter().planRuns?.(makeSelection({ wholeFiles: ["apps/web/lib/a.ex"] }), "corpus", {
      scanRoot: dir,
      candidateFiles: [],
      baseFiles: [],
    });
    expect(runs?.[0]?.planError).toMatchObject({ kind: "policy-refusal" });
    expect(runs?.[0]?.planError?.reason).toContain("must be a directory");
  });

  test("planRuns returns failed-command planError when root mix.exs cannot be read", () => {
    const dir = makeTempDir();
    writeText(dir, "mix.exs", "defmodule R do def project, do: [app: :r] end\n");
    const mixPath = join(dir, "mix.exs");
    chmodSync(mixPath, 0o000);
    try {
      const runs = createMuexAdapter().planRuns?.(makeSelection({ wholeFiles: ["lib/a.ex"] }), "corpus", {
        scanRoot: dir,
        candidateFiles: [],
        baseFiles: [],
      });
      expect(runs?.[0]?.planError).toMatchObject({ kind: "failed-command" });
      expect(runs?.[0]?.planError?.reason).toContain("cannot read root mix.exs");
    } finally {
      chmodSync(mixPath, 0o644);
    }
  });

  test("planRuns returns policy-refusal planError for umbrella files outside apps/ and runPreRunCount refuses them", async () => {
    const dir = makeTempDir();
    writeText(dir, "mix.exs", 'defmodule Root.MixProject do def project, do: [apps_path: "apps"] end\n');
    writeText(dir, "apps/web/mix.exs", "defmodule Web.MixProject do def project, do: [app: :web] end\n");
    const adapter = createMuexAdapter();
    const sel = makeSelection({ wholeFiles: ["lib/stray.ex"] });
    const runs = adapter.planRuns?.(sel, "corpus", { scanRoot: dir, candidateFiles: [], baseFiles: [] });
    expect(runs).toEqual([
      {
        id: "whole-scope-unowned",
        mode: "whole-scope",
        files: ["lib/stray.ex"],
        testPaths: [],
        unownedFiles: ["lib/stray.ex"],
        planError: {
          kind: "policy-refusal",
          reason: "G6: muex umbrella source file(s) outside apps directories: lib/stray.ex",
        },
      },
    ]);
    const [unownedRun] = runs ?? [];
    expect(unownedRun).toBeDefined();
    if (!unownedRun) return;
    const res = await adapter.runPreRunCount({
      cwd: dir,
      env: {},
      run: unownedRun,
      argv: [],
      outputPath: join(dir, "out.json"),
      timeoutMs: 5000,
    });
    expect(res).toMatchObject({ ok: false, kind: "policy-refusal" });
  });
});
