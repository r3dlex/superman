import { describe, expect, test } from "vitest";
import { parseJsoncObject, type ScannedComment, scanJsonComments } from "../src/core/syntax/jsonc.ts";
import { scanYamlComments } from "../src/core/syntax/yamlScanner.ts";

type ScannedEntry = { line: number; column: number; text: string };

describe("scanYamlComments", () => {
  test("scans YAML BOM, CRLF, document markers, flow collections, escapes, and block scalar headers", () => {
    const yaml = [
      "\uFEFF--- # doc start comment",
      "items:",
      "  - - run: |-",
      "        # inside nested sequence block scalar",
      "        echo ok",
      "    ? explicitKey",
      '    : "escaped \\" and \\\\" # after double quote',
      "  - 'it''s # inside single quote' # after single quote",
      'flow: { "k": [1, "v # ok"], "m": 2 } # after flow',
      "script: |+ # header comment",
      "  # inside script",
      "...",
      "# after doc end",
      "",
    ].join("\r\n");
    const comments = scanYamlComments(yaml);
    expect(
      comments.map((entry: ScannedEntry) => ({ line: entry.line, column: entry.column, text: entry.text })),
    ).toEqual([
      { line: 1, column: 5, text: "# doc start comment" },
      { line: 7, column: 27, text: "# after double quote" },
      { line: 8, column: 35, text: "# after single quote" },
      { line: 9, column: 38, text: "# after flow" },
      { line: 10, column: 12, text: "# header comment" },
      { line: 13, column: 1, text: "# after doc end" },
    ]);

    expect(
      scanYamlComments("empty: |\n# prose after empty block scalar\n").map((entry: ScannedEntry) => entry.line),
    ).toEqual([2]);
    expect(
      scanYamlComments("--- |\n  # inside root block scalar\n...\n# after root\n").map(
        (entry: ScannedEntry) => entry.line,
      ),
    ).toEqual([4]);
    expect(
      scanYamlComments("--- |\n  # inside root block scalar\n---\n# after next doc\n").map(
        (entry: ScannedEntry) => entry.line,
      ),
    ).toEqual([4]);
    expect(scanYamlComments("--- |2\n  # inside\n # prose\n").map((entry: ScannedEntry) => entry.line)).toEqual([3]);
    expect(scanYamlComments("? |\n# prose\n").map((entry: ScannedEntry) => entry.line)).toEqual([2]);
    expect(scanYamlComments("  ? |2\n    # inside\n   # prose\n").map((entry: ScannedEntry) => entry.line)).toEqual([
      3,
    ]);
    expect(scanYamlComments("a: 1\r# cr prose\rb: 2 # line 3\r").map((entry: ScannedEntry) => entry.line)).toEqual([
      2, 3,
    ]);
    expect(scanYamlComments('"a\nb": |\n# prose on line 3\n').map((entry: ScannedEntry) => entry.line)).toEqual([3]);
    expect(
      scanYamlComments('  "a\nb": |\n    # inside\n  # prose on line 4\n').map((entry: ScannedEntry) => entry.line),
    ).toEqual([4]);
    expect(scanYamlComments('flow: {"k":"v # ok"} # c\n').map((entry: ScannedEntry) => entry.text)).toEqual(["# c"]);
    expect(scanYamlComments("a: [ | ] # c\n").map((entry: ScannedEntry) => entry.text)).toEqual(["# c"]);
    expect(scanYamlComments("a: [ > ] # c\n").map((entry: ScannedEntry) => entry.text)).toEqual(["# c"]);
    expect(scanYamlComments('a:\t"x # ok" # c\n').map((entry: ScannedEntry) => entry.text)).toEqual(["# c"]);
    expect(scanYamlComments("run: |\n\n  # after blank line\n\n  # after second blank\n")).toEqual([]);
    expect(scanYamlComments("run: |\n  \n    \n    # after indented blanks\n")).toEqual([]);
    expect(scanYamlComments("run: >2-\n    # folded explicit\n  # at col 2\n")).toEqual([]);
    expect(scanYamlComments("run: >-2\n    # folded explicit reverse\n  # at col 2\n")).toEqual([]);
    expect(
      scanYamlComments("a: 1\t# after tab\n").map((entry: ScannedEntry) => ({
        line: entry.line,
        column: entry.column,
      })),
    ).toEqual([{ line: 1, column: 6 }]);
    expect(
      scanYamlComments('key: ! "v" # after non-specific tag\n').map((entry: ScannedEntry) => ({
        line: entry.line,
        column: entry.column,
      })),
    ).toEqual([{ line: 1, column: 12 }]);
  });

  test.each([
    ['key: "unterminated', "Unterminated YAML quoted scalar"],
    ["key: 'unterminated", "Unterminated YAML quoted scalar"],
    ["key: & ", "Invalid YAML node property"],
    ["key: & &b", "Invalid YAML node property"],
    ["key: !<unclosed", "Invalid YAML node property"],
    ["key: !< x>", "Invalid YAML node property"],
    ["key: !<a b>", "Invalid YAML node property"],
    ["key: |0\n  text\n", "Invalid YAML block scalar header"],
    ["key: |#nospace\n  text\n", "Invalid YAML block scalar header"],
    ["key: |# x |\n  text\n", "Invalid YAML block scalar header"],
    ["key: | unexpected\n  text\n", "Invalid YAML block scalar header"],
    ["key: [1, 2\n", "Unterminated YAML flow collection"],
    ["key: [1, 2}\n", "Mismatched YAML flow collection delimiter"],
    ["key: {a: [1}]\n", "Mismatched YAML flow collection delimiter"],
    ["key: |\n    \n  text\n", "Invalid YAML block scalar indentation"],
    ["key: |\n  \n     \n  text\n", "Invalid YAML block scalar indentation"],
    ["key: |\n    \n  \n  text\n", "Invalid YAML block scalar indentation"],
  ])("refuses the unreconcilable YAML %j", (input, message) => {
    expect(() => scanYamlComments(input)).toThrow(message);
  });

  test.each([
    ["a: b#c\n", []],
    ["# --- not a document marker\n", ["1:1 # --- not a document marker"]],
    ["url: http://x/#anchor\n", []],
    ["a: 1 #tight\n", ["1:6 #tight"]],
    ["#top\n", ["1:1 #top"]],
    ['key: "a\\" # not comment"\n', []],
    ['key: "a\\\\" # c\n', ["1:12 # c"]],
    ["key: 'a\\' # c\n", ["1:11 # c"]],
    ["key: 'it''s # x' # c\n", ["1:18 # c"]],
    ['key: "" # c\n', ["1:9 # c"]],
    ['key: "a"\' # c\n', ["1:11 # c"]],
    ["key: '' # c\n", ["1:9 # c"]],
    ['key: it"s # c\n', ["1:11 # c"]],
    ["key: it's # c\n", ["1:11 # c"]],
    ['key: a "x # y"\n', ['1:11 # y"']],
    ['key: a:"b # c"\n', ['1:11 # c"']],
    ['key: a :"b # c"\n', ['1:12 # c"']],
    ['key: {a:"b # c"}\n', []],
    ['key: ["a # b"]\n', []],
    ["key: {'a # b': 1}\n", []],
    ['key: [it"s, x] # c\n', ["1:16 # c"]],
    ['key: [a, "b # c"]\n', []],
    ['key: a,"b # c"\n', ['1:11 # c"']],
    ["key: a] # c\n", ["1:9 # c"]],
    ["key: a} # c\n", ["1:9 # c"]],
    ['key: [a] "b # c"\n', ['1:13 # c"']],
    ['key: "a" "b # c"\n', ['1:13 # c"']],
    ['key: "a\nb" "c # d"\n', ['2:7 # d"']],
    ["key: [&a] # c\n", ["1:11 # c"]],
    ['key: &ab "x # y"\n', []],
    ['key: !tag "x # y"\n', []],
    ['key: !!str "x # y"\n', []],
    ['key: !<tag:yaml.org,2002:str> "x # y"\n', []],
    ['key: [!t, "x # y"]\n', []],
    ['key: ! "x # y"\n', []],
    ['- "x # y"\n', []],
    ['? "x # y"\n', []],
    ['-"x # y"\n', ['1:5 # y"']],
    ['{\n  ? "x # y"\n}\n', []],
  ])("scans the inline YAML %j", (input, expected) => {
    expect(scanYamlComments(input).map((entry: ScannedEntry) => `${entry.line}:${entry.column} ${entry.text}`)).toEqual(
      expected,
    );
  });

  test.each([
    ["run: |\n  echo --- x\n  # inside\n", []],
    ["--- |\ntext\n---\n# after\n", [4]],
    ["--- |\ntext\n... # end\n", [3]],
    ["--- |\ntext\n--- # next doc\n", [3]],
    ["a b: |\n  # inside\n", []],
    ["-a: |\n # inside\n", []],
    ["  -a: |\n   # inside\n", []],
    ["- a: |\n   # inside\n", []],
    ["- a: |\n  # sibling\n", [2]],
    ['  "a\nbcd": |\n   # inside\n', []],
    ["key: |\n\n# after blank\n", [3]],
    ["outer:\n\n  inner: 1 # c\n", [3]],
    ["key: >\n  folded # inside\n  more\nnext: 1 # c\n", [4]],
    ["key: [a, |\n  b] # c\n", [2]],
  ])("tracks block scalar extents in %j", (input, lines) => {
    expect(scanYamlComments(input).map((entry: ScannedEntry) => entry.line)).toEqual(lines);
  });
});

describe("scanJsonComments", () => {
  test("reports line and block comments with their line, column and text across CRLF, CR and LF", () => {
    const jsonc = [
      "\uFEFF{",
      "  // line comment on line 2",
      '  "escaped": "a\\"b\\\\c\\/\\b\\f\\n\\r\\t\\u0041",',
      "  /* multi",
      "     block */",
      '  "arr": [true, false, null, -12.5e+2, [], {},],',
      "} // end",
    ].join("\r\n");
    expect(scanJsonComments(jsonc)).toEqual([
      { line: 2, column: 3, text: "// line comment on line 2", beforeCode: false },
      { line: 4, column: 3, text: "/* multi\r\n     block */", beforeCode: false },
      { line: 7, column: 3, text: "// end", beforeCode: false },
    ]);
    expect(scanJsonComments('{\r// cr line\r/* a\nb */\n"a":1 // after block\r}')).toEqual([
      { line: 2, column: 1, text: "// cr line", beforeCode: false },
      { line: 3, column: 1, text: "/* a\nb */", beforeCode: false },
      { line: 5, column: 7, text: "// after block", beforeCode: false },
    ]);
    expect(scanJsonComments('{"a": 1} // say "hi"')).toEqual([
      { line: 1, column: 10, text: '// say "hi"', beforeCode: false },
    ]);
    expect(scanJsonComments("[1]//x")).toEqual([{ line: 1, column: 4, text: "//x", beforeCode: false }]);
    expect(scanJsonComments("[1]/**/")).toEqual([{ line: 1, column: 4, text: "/**/", beforeCode: false }]);
    expect(scanJsonComments("[1,/*,*/2]")).toEqual([{ line: 1, column: 4, text: "/*,*/", beforeCode: false }]);
  });

  test("treats comment markers inside strings as string content", () => {
    expect(scanJsonComments('{"url": "https://x/*y*/", "q": "\\"//\\""}')).toEqual([]);
    expect(scanJsonComments('["\\\\", "/*"]')).toEqual([]);
  });

  test("accepts JSONC trailing commas and keeps commas inside strings", () => {
    expect(scanJsonComments('{"a": [1, 2,],\n "b": {"c": ", ]",\t},\r\n}')).toEqual([]);
    expect(scanJsonComments("[1, // tail\n]")).toEqual([{ line: 1, column: 5, text: "// tail", beforeCode: false }]);
  });

  test.each(["[]", "{}", "1", '"text"', "null", " \t\r\n[ ]\n"])("accepts the JSON value %j", (input) => {
    expect(scanJsonComments(input)).toEqual([]);
  });

  test.each([
    ['{"a": "unterminated', "Invalid JSON syntax"],
    ['{"a": "unterminated\\', "Invalid JSON syntax"],
    ['{"a": "x\\"}', "Invalid JSON syntax"],
    ["{ /* unterminated", "Invalid JSON syntax"],
    ["[1] /*/", "Invalid JSON syntax"],
    ["", "Invalid JSON syntax"],
    ['{"a": "bad\\q"}', "Invalid JSON syntax"],
    ['{"a": "raw\nline"}', "Invalid JSON syntax"],
    ["{'a': 1}", "Invalid JSON syntax"],
    ['{"a" 1}', "Invalid JSON syntax"],
    ['{"a": 1 "b": 2}', "Invalid JSON syntax"],
    ["[1 2]", "Invalid JSON syntax"],
    ["[1,,]", "Invalid JSON syntax"],
    ["[,]", "Invalid JSON syntax"],
    ["{ ,}", "Invalid JSON syntax"],
    ["[1, /* gap */ ,]", "Invalid JSON syntax"],
    ["{} extra", "Invalid JSON syntax"],
    ["undefined", "Invalid JSON syntax"],
    ["[1] / 2", "Invalid JSON syntax"],
    ['["a\\ b"]', "Invalid JSON syntax"],
    ['["a"] "b', "Invalid JSON syntax"],
  ])("refuses the unreconcilable JSON %j", (input, message) => {
    expect(() => scanJsonComments(input)).toThrow(message);
  });
});

test("a JSONC object with a block comment and spaced trailing commas is read without changing its strings", () => {
  const text = '{ /* two words */ "paths": { "a, ]": ["b, }",  ], },\n  }';
  expect(parseJsoncObject(text)).toEqual({ paths: { "a, ]": ["b, }"] } });
});
