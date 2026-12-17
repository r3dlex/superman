import { describe, expect, test } from "vitest";
import { extractFrontmatter, parseYaml } from "../src/wiki/yaml.ts";

describe("YAML frontmatter extraction", () => {
  test("extracts frontmatter with LF line endings and computes body start line", () => {
    const res = extractFrontmatter("---\ntype: note\n---\n\n# Title\n");
    expect(res).toEqual({
      ok: true,
      hasFrontmatter: true,
      yaml: "type: note\n",
      yamlStartLine: 2,
      body: "\n# Title\n",
      bodyStartLine: 4,
    });
  });

  test("extracts frontmatter with CRLF line endings and dot closing marker", () => {
    const res = extractFrontmatter("---  \r\ntype: note\r\n...\r\nBody\r\n");
    expect(res).toEqual({
      ok: true,
      hasFrontmatter: true,
      yaml: "type: note\n",
      yamlStartLine: 2,
      body: "Body\n",
      bodyStartLine: 4,
    });
  });

  test("reports absence of frontmatter when first line is not triple dash", () => {
    const res = extractFrontmatter("# Heading\nBody\n");
    expect(res).toEqual({ ok: true, hasFrontmatter: false, body: "# Heading\nBody\n", bodyStartLine: 1 });
  });

  test("rejects unterminated frontmatter without closing marker", () => {
    const res = extractFrontmatter("---\ntype: note\nbody without closing");
    expect(res).toEqual({
      ok: false,
      line: 1,
      message: "unterminated YAML frontmatter (missing closing '---')",
    });
  });
});

describe("YAML scalar parsing", () => {
  test.each([
    { label: "null keyword", input: "v: null", expected: null },
    { label: "Null titlecase", input: "v: Null", expected: null },
    { label: "NULL uppercase", input: "v: NULL", expected: null },
    { label: "tilde null", input: "v: ~", expected: null },
    { label: "empty mapping value", input: "v:", expected: null },
    { label: "true lowercase", input: "v: true", expected: true },
    { label: "True titlecase", input: "v: True", expected: true },
    { label: "TRUE uppercase", input: "v: TRUE", expected: true },
    { label: "false lowercase", input: "v: false", expected: false },
    { label: "False titlecase", input: "v: False", expected: false },
    { label: "FALSE uppercase", input: "v: FALSE", expected: false },
    { label: "positive integer", input: "v: 42", expected: 42 },
    { label: "negative integer", input: "v: -7", expected: -7 },
    { label: "octal integer", input: "v: 0o17", expected: 15 },
    { label: "non-octal prefix stays string", input: "v: x0o17", expected: "x0o17" },
    { label: "non-octal suffix stays string", input: "v: 0o17x", expected: "0o17x" },
    { label: "hexadecimal integer", input: "v: 0x1a", expected: 26 },
    { label: "non-hex prefix stays string", input: "v: x0x1a", expected: "x0x1a" },
    { label: "non-hex suffix stays string", input: "v: 0x1az", expected: "0x1az" },
    { label: "decimal float", input: "v: 3.25", expected: 3.25 },
    { label: "leading-dot float", input: "v: .25", expected: 0.25 },
    { label: "multi-digit integer float", input: "v: 12.5", expected: 12.5 },
    { label: "trailing-dot float", input: "v: 12.", expected: 12 },
    { label: "scientific float", input: "v: 1.5e+12", expected: 1.5e12 },
    { label: "unsigned exponent float", input: "v: 1.5e2", expected: 150 },
    { label: "integer exponent float", input: "v: 2e-3", expected: 0.002 },
    { label: "non-float prefix stays string", input: "v: a1.5", expected: "a1.5" },
    { label: "non-float suffix stays string", input: "v: 1.5x", expected: "1.5x" },
    { label: "non-float dot-alpha stays string", input: "v: .ab", expected: ".ab" },
    { label: "non-float bad exp stays string", input: "v: 1.5e_2", expected: "1.5e_2" },
    { label: "non-float exp-alpha stays string", input: "v: 1.5eab", expected: "1.5eab" },
    { label: "positive infinity", input: "v: .inf", expected: Number.POSITIVE_INFINITY },
    { label: "plus infinity", input: "v: +.Inf", expected: Number.POSITIVE_INFINITY },
    { label: "suffixed inf stays string", input: "v: .info", expected: ".info" },
    { label: "negative infinity", input: "v: -.Inf", expected: Number.NEGATIVE_INFINITY },
    { label: "prefixed neg-inf stays string", input: "v: x-.Inf", expected: "x-.Inf" },
    { label: "suffixed neg-inf stays string", input: "v: -.info", expected: "-.info" },
    { label: "prefixed nan stays string", input: "v: x.nan", expected: "x.nan" },
    { label: "suffixed nan stays string", input: "v: .nano", expected: ".nano" },
    { label: "iso timestamp stays string", input: "v: 2026-12-16T10:00:00Z", expected: "2026-12-16T10:00:00Z" },
    { label: "hash without space stays plain", input: "v: item#anchor", expected: "item#anchor" },
  ])("parses plain core-schema scalar $label", ({ input, expected }) => {
    const res = parseYaml(input);
    expect(res.ok).toBe(true);
    if (res.ok) expect((res.value as Record<string, unknown>).v).toBe(expected);
  });

  test("parses .nan plain scalar as NaN", () => {
    const res = parseYaml("v: .nan");
    expect(res.ok).toBe(true);
    if (res.ok) expect(Number.isNaN((res.value as Record<string, unknown>).v)).toBe(true);
  });

  test("decodes double-quoted escapes including unicode and line continuation", () => {
    const input =
      'v: "a\\0\\a\\b\\t\\n\\v\\f\\r\\e\\ \\"\\/\\\\\\N\\_\\L\\P\\x41\\u0042\\U0010FFFF\\\n  joined \\\nword keep space"';
    const res = parseYaml(input);
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect((res.value as Record<string, unknown>).v).toBe(
        'a\u0000\u0007\b\t\n\u000b\f\r\u001b "/\\\u0085\u00a0\u2028\u2029AB\u{10FFFF}joined word keep space',
      );
    }
  });

  test("folds multiline double-quoted scalars with single breaks as space and blank lines as newlines", () => {
    const input = 'v: "first  \n  second\n\n  third\n\n\n  fourth"';
    const res = parseYaml(input);
    expect(res.ok).toBe(true);
    if (res.ok) expect((res.value as Record<string, unknown>).v).toBe("first second\nthird\n\nfourth");
  });

  test("parses single-quoted scalars with doubled apostrophes and multiline folding", () => {
    const input = "v: 'it''s  \n  folded\n\n  paragraph'";
    const res = parseYaml(input);
    expect(res.ok).toBe(true);
    if (res.ok) expect((res.value as Record<string, unknown>).v).toBe("it's folded\nparagraph");
  });

  test.each([
    { label: "line continuation escape", input: 'v: "ok\\\n  \\q"', expectedLine: 2 },
    { label: "line continuation blank line", input: 'v: "ok\\\n\n  \\q"', expectedLine: 3 },
    { label: "folded multiline double quote", input: 'v: "ok\n\n  \\q"', expectedLine: 3 },
    { label: "multiline single-quoted flow item", input: "a: ['one\n  two', : ]", expectedLine: 2 },
  ])("tracks exact error line for $label", ({ input, expectedLine }) => {
    expect(parseYaml(input)).toMatchObject({ ok: false, line: expectedLine });
  });

  test("preserves escaped spaces and tabs before folded double-quoted line breaks", () => {
    const res = parseYaml(
      [
        'a: "hello\\   \n  world"',
        'b: "tab\\t\n  next"',
        'c: "a\\ \n  b"',
        'd: "a  \\\n  b"',
        'e: "a  \\\n\n  b"',
        'f: "a  \\\n   \n  b"',
        'g: "a  \\\n\n\n  b"',
        'h: "trim\t\n  tab"',
      ].join("\n"),
    );
    expect(res).toEqual({
      ok: true,
      value: {
        a: "hello  world",
        b: "tab\t next",
        c: "a  b",
        d: "a  b",
        e: "a  \nb",
        f: "a  \nb",
        g: "a  \n\nb",
        h: "trim tab",
      },
      tags: {},
    });
  });

  test("terminates multiline plain scalar at inline comment on first or continuation line", () => {
    expect(parseYaml("a: first # end\nb: second\n  cont # stop\nc: 3")).toEqual({
      ok: true,
      value: { a: "first", b: "second cont", c: 3 },
      tags: {},
    });
  });

  test.each([
    { label: "first line inline comment", input: "a: first # end\n  orphaned", line: 2 },
    { label: "continuation inline comment", input: "a: first\n  second # end\n  orphaned", line: 3 },
    { label: "apostrophe scalar inline comment", input: "title: User's guide # end\n  orphaned", line: 2 },
  ])("rejects orphaned continuation line after $label", ({ input, line }) => {
    expect(parseYaml(input)).toMatchObject({ ok: false, line });
  });

  test("treats apostrophes and quotes inside plain scalars and keys as ordinary characters", () => {
    expect(
      parseYaml(
        [
          "title: User's guide   # updated",
          "trail: plain   ",
          "it's: value",
          "items:",
          "  - it's: nested",
          "  - ab &c 'd: e'",
          "  - User's note # note: ok",
          "  - tab\t# comment: ok",
          "  - foo# bar: 2",
          "  - foo#\tbar: 3",
          "  - # comment: ignored",
          "    nested: 4",
          "  - # empty: comment",
        ].join("\n"),
      ),
    ).toEqual({
      ok: true,
      value: {
        title: "User's guide",
        trail: "plain",
        "it's": "value",
        items: [
          { "it's": "nested" },
          { "ab &c 'd": "e'" },
          "User's note",
          "tab",
          { "foo# bar": 2 },
          { "foo#\tbar": 3 },
          { nested: 4 },
          null,
        ],
      },
      tags: {},
    });
  });

  test.each([
    {
      label: "apostrophe before colon",
      input: "title: it's broken: yes",
      line: 1,
      needle: "ambiguous nested mapping colon",
    },
    {
      label: "unquoted bracket before colon",
      input: "title: foo [bar: baz",
      line: 1,
      needle: "ambiguous nested mapping colon",
    },
    {
      label: "unquoted brace before colon",
      input: "title: foo {bar: baz",
      line: 1,
      needle: "ambiguous nested mapping colon",
    },
    {
      label: "trailing colon at end of plain scalar",
      input: "title: trailing:",
      line: 1,
      needle: "ambiguous nested mapping colon",
    },
    {
      label: "quoted colon on continuation line",
      input: 'title: first\n  "second: line"',
      line: 2,
      needle: "unexpected indentation",
    },
  ])("rejects plain scalar with ambiguous mapping colon for $label", ({ input, line, needle }) => {
    expect(parseYaml(input)).toMatchObject({ ok: false, line, message: expect.stringContaining(needle) });
  });

  test("parses block mapping key containing an unquoted opening bracket", () => {
    expect(parseYaml("foo [bar: baz\nurls:\n  - http://example.com\n")).toEqual({
      ok: true,
      value: { "foo [bar": "baz", urls: ["http://example.com"] },
      tags: {},
    });
  });

  test("parses root multiline quoted scalar containing a mapping colon", () => {
    expect(parseYaml('"hello: world\n  cont"')).toEqual({
      ok: true,
      value: "hello: world cont",
      tags: {},
    });
  });

  test.each([
    {
      label: "double-quoted brace in sequence map",
      input: 'sources:\n  - { label: "close }", ref: "docs/a.md" }',
      expected: { sources: [{ label: "close }", ref: "docs/a.md" }] },
    },
    {
      label: "single-quoted brace in sequence map",
      input: "sources:\n  - { label: 'close }', ref: \"docs/a.md\" }",
      expected: { sources: [{ label: "close }", ref: "docs/a.md" }] },
    },
    {
      label: "quoted bracket in sequence flow array",
      input: 'items:\n  - [ "array ]", k: 1 ]',
      expected: { items: [["array ]", { k: 1 }]] },
    },
    {
      label: "apostrophe and tagged bracket in root",
      input: '[it\'s, !t "a]b", k: 1]',
      expected: ["it's", "a]b", { k: 1 }],
    },
    {
      label: "explicit space and tab flow keys",
      input: "{ ? \"a}b\": 1, ?\t'c}d': 2, e: 3 }",
      expected: { "a}b": 1, "c}d": 2, e: 3 },
    },
    {
      label: "block-indented flow map with brace",
      input: 'meta:\n  { label: "close }", ref: "docs/a.md" }',
      expected: { meta: { label: "close }", ref: "docs/a.md" } },
    },
    {
      label: "anchored and tagged sequence flow map",
      input: 'items:\n  - &m !t { label: "close }", ref: "b" }',
      expected: { items: [{ label: "close }", ref: "b" }] },
    },
    {
      label: "JSON-style double-quoted brace value",
      input: '{"a":"}", "": "x}", "b": 1}',
      expected: { a: "}", "": "x}", b: 1 },
    },
    {
      label: "JSON-style single-quoted brace value",
      input: '{"a":\'}\', "b": 1}',
      expected: { a: "}", b: 1 },
    },
    {
      label: "anchored quote and nested flow array",
      input: 'items:\n  - { a: [&x "y]z", *x], b: { c: 1 }, ref: "docs/a.md" }',
      expected: { items: [{ a: ["y]z", "y]z"], b: { c: 1 }, ref: "docs/a.md" }] },
    },
    {
      label: "apostrophe before quoted brace",
      input: "items:\n  - { a: it's, b: \"don't close }\", c: 1 }",
      expected: { items: [{ a: "it's", b: "don't close }", c: 1 }] },
    },
    {
      label: "multi-word plain quote before brace",
      input: "items:\n  - { a: foo 'bar, b: \"don't }\", c: 1 }",
      expected: { items: [{ a: "foo 'bar", b: "don't }", c: 1 }] },
    },
    {
      label: "single-char word before tick and brace",
      input: "items:\n  - { a: x 'bar, b: \"don't }\", c: 1 }",
      expected: { items: [{ a: "x 'bar", b: "don't }", c: 1 }] },
    },
    {
      label: "multiline quoted bracket with colon",
      input: '["unclosed ] : 1\n  still quoted", k: 1]',
      expected: ["unclosed ] : 1 still quoted", { k: 1 }],
    },
    {
      label: "plain colon-quote token in flow map",
      input: "items:\n  - { a: x:'y, b: \"don't }\", c: 1 }",
      expected: { items: [{ a: "x:'y", b: "don't }", c: 1 }] },
    },
    {
      label: "leading colon-quote in flow array",
      input: "items:\n  - [ :'y, \"don't ]\", k: 1 ]",
      expected: { items: [[":'y", "don't ]", { k: 1 }]] },
    },
    {
      label: "quoted item then plain colon-quote",
      input: 'items:\n  - [ "q", :\'y, "don\'t ]", k: 1 ]',
      expected: { items: [["q", ":'y", "don't ]", { k: 1 }]] },
    },
    {
      label: "plain question-quote token in flow map",
      input: "items:\n  - { a: ?'y, b: \"don't }\", c: 1 }",
      expected: { items: [{ a: "?'y", b: "don't }", c: 1 }] },
    },
    {
      label: "multiline flow comment bracket",
      input: '["a", # comment ] : 1\n  "b"]',
      expected: ["a", "b"],
    },
    {
      label: "multiline quoted colon in root flow",
      input: '["line1: a\n  line2", k: 1]',
      expected: ["line1: a line2", { k: 1 }],
    },
    {
      label: "multiline nested flow map with colon",
      input: "[{ a: 1,\n  b: 2 }]",
      expected: [{ a: 1, b: 2 }],
    },
    {
      label: "verbatim str tag with quoted brace",
      input: 'items:\n  - { a: !<tag:yaml.org,2002:str> "close }", b: 1 }',
      expected: { items: [{ a: "close }", b: 1 }] },
    },
    {
      label: "verbatim seq tag with quoted bracket",
      input: 'items:\n  - { a: !<tag:yaml.org,2002:seq> ["close ]"], b: 1 }',
      expected: { items: [{ a: ["close ]"], b: 1 }] },
    },
    {
      label: "explicit key with verbatim str tag",
      input: '{ ? !<tag:yaml.org,2002:str> "a}": 1, b: 2 }',
      expected: { "a}": 1, b: 2 },
    },
    {
      label: "verbatim tag URI containing bracket",
      input: "items:\n  - [ !<http://example.com/a]b> x, k: 1 ]",
      expected: { items: [["x", { k: 1 }]] },
    },
    {
      label: "empty and escaped single-quoted items",
      input: "items:\n  - [ '', '''', '''''' ]",
      expected: { items: [["", "'", "''"]] },
    },
    {
      label: "multiline single-quoted doubled quote",
      input: "['unclosed '' ] : 1\n  cont', k: 1]",
      expected: ["unclosed ' ] : 1 cont", { k: 1 }],
    },
    {
      label: "multiline escaped quote before bracket",
      input: '["a\\" ] : 1\n  cont", k: 1]',
      expected: ['a" ] : 1 cont', { k: 1 }],
    },
    {
      label: "mid-scalar question tick in root array",
      input: "[ what? 'a, b ] # it's ] : 1",
      expected: ["what? 'a", "b"],
    },
    {
      label: "mid-scalar question tick in seq array",
      input: "items:\n  - [ what? 'a, b ] # it's ] : 1",
      expected: { items: [["what? 'a", "b"]] },
    },
    {
      label: "mid-scalar question tick in flow map",
      input: "{ a: what? 'b } # it's } : 1",
      expected: { a: "what? 'b" },
    },
    {
      label: "mid-scalar question quote in array",
      input: '[ what? "a, b ] # " ] : 1',
      expected: ['what? "a', "b"],
    },
    {
      label: "empty line in multiline flow scalar",
      input: "[a\n\nb]",
      expected: ["a\nb"],
    },
    {
      label: "spaced blank line in flow scalar",
      input: "[a\n  \n  b]",
      expected: ["a\nb"],
    },
    {
      label: "blank line then folded line in flow",
      input: "[a\n\nb\nc]",
      expected: ["a\nb c"],
    },
    {
      label: "tabs and multi-blank lines in flow",
      input: "[a\t\n\tb\n  \t \n\n  c]",
      expected: ["a b\n\nc"],
    },
  ])("parses flow collection with embedded delimiters or comments for $label", ({ input, expected }) => {
    const res = parseYaml(input);
    expect(res.ok, res.ok ? "" : res.message).toBe(true);
    if (res.ok) expect(res.value).toEqual(expected);
  });

  test("recognizes quoted keys after node properties and flow values containing quotes and tags", () => {
    expect(
      parseYaml(
        "%TAG !e! tag:example.com,2026:\n---\n&k1   !e!key  'key '' : v': 1\nflow_seq: [it's, !e!s \"a]b\", 'c''d', { ? \"e:f\": 'g}h' }]\n",
      ),
    ).toEqual({
      ok: true,
      value: {
        "key ' : v": 1,
        flow_seq: ["it's", "a]b", "c'd", { "e:f": "g}h" }],
      },
      tags: { "/flow_seq/1": "!e!s" },
    });
  });

  test("parses root flow collections containing apostrophes, tags, and quoted brackets", () => {
    expect(parseYaml("[it's, !t \"a]b\", &a 'c''d', *a]")).toEqual({
      ok: true,
      value: ["it's", "a]b", "c'd", "c'd"],
      tags: { "/1": "!t" },
    });
  });

  test("parses multiline plain scalars with blank line paragraph breaks", () => {
    const input = "v: alpha\n  beta\n\n  gamma\nnext: 1";
    const res = parseYaml(input);
    expect(res.ok).toBe(true);
    if (res.ok) expect(res.value).toEqual({ v: "alpha beta\ngamma", next: 1 });
  });

  test.each([
    { label: "literal clip", input: "v: |\n  line1\n  line2\n\n", expected: "line1\nline2\n" },
    { label: "literal strip", input: "v: |-\n  line1\n  line2\n\n", expected: "line1\nline2" },
    { label: "literal keep", input: "v: |+\n  line1\n\n", expected: "line1\n\n" },
    { label: "literal equal leading blank", input: "v: |\n  \n  text\n", expected: "\ntext\n" },
    { label: "literal spaced interior blank", input: "v: |\n  a\n    \n  b\n", expected: "a\n  \nb\n" },
    {
      label: "literal explicit indent then next",
      input: "v: |2 # note\n    indented\n  base\nnext: 1",
      expected: "  indented\nbase\n",
    },
    { label: "literal indent then chomp", input: "v: |2-\n    a\n", expected: "  a" },
    { label: "literal chomp then indent", input: "v: |-2\n    a\n", expected: "  a" },
    { label: "folded clip", input: "v: >\n  one\n  two\n\n  three\n", expected: "one two\nthree\n" },
    {
      label: "folded strip with indented",
      input: "v: >-\n  one\n    code\n\n  mid\n  \ttab\n  two\n",
      expected: "one\n  code\n\nmid\n\ttab\ntwo",
    },
    { label: "folded empty keep", input: "v: >+\n\n\nnext: 1", expected: "\n\n" },
    { label: "folded empty clip", input: "v: >\n\nnext: 1", expected: "" },
    { label: "folded leading blank line", input: "v: >\n\n  hello\n", expected: "\nhello\n" },
    {
      label: "folded blank before indented",
      input: "v: >-\n  normal\n\n    indented\n",
      expected: "normal\n\n  indented",
    },
    { label: "folded indented to indented", input: "v: >2-\n    ind1\n\n    ind2\n", expected: "  ind1\n\n  ind2" },
  ])("parses multiline block scalar $label", ({ input, expected }) => {
    const res = parseYaml(input);
    expect(res.ok, res.ok ? "" : res.message).toBe(true);
    if (res.ok) expect((res.value as Record<string, unknown>).v).toBe(expected);
  });

  test("parses root-level explicit-indent block scalar", () => {
    expect(parseYaml("|2\n  root\n")).toEqual({ ok: true, value: "root\n", tags: {} });
  });

  test("parses empty-root keep block scalar preserving trailing spaces", () => {
    expect(parseYaml("|+\n   \n")).toEqual({ ok: true, value: "  \n", tags: {} });
  });

  test.each([
    { label: "unterminated double quote", input: 'v: "unterminated', needle: "unterminated double-quoted", line: 1 },
    {
      label: "trailing backslash double quote",
      input: 'v: "unterminated\\',
      needle: "unterminated double-quoted",
      line: 1,
    },
    { label: "unterminated single quote", input: "v: 'unterminated", needle: "unterminated single-quoted", line: 1 },
    { label: "invalid escape sequence", input: 'v: "\\q"', needle: "invalid escape", line: 1 },
    { label: "invalid hex escape", input: 'v: "\\xZZ"', needle: 'invalid hex escape sequence "\\xZZ"', line: 1 },
    { label: "short hex escape at EOF", input: 'v: "\\x4', needle: "invalid hex escape", line: 1 },
    { label: "leading-bad hex escape", input: 'v: "\\xZ4"', needle: "invalid hex escape", line: 1 },
    { label: "trailing-bad hex escape", input: 'v: "\\x4Z"', needle: "invalid hex escape", line: 1 },
    { label: "low surrogate unicode escape", input: 'v: "\\uD800"', needle: "out-of-range Unicode", line: 1 },
    { label: "high surrogate unicode escape", input: 'v: "\\uDFFF"', needle: "out-of-range Unicode", line: 1 },
    { label: "out-of-range unicode escape", input: 'v: "\\U00110000"', needle: "out-of-range Unicode", line: 1 },
    { label: "invalid block header text", input: "v: |abc\n  x", needle: "block scalar header", line: 1 },
    {
      label: "unspaced block header comment",
      input: "v: |#comment here\n  x",
      needle: "preceding whitespace",
      line: 1,
    },
    { label: "over-indented leading blank", input: "v: |\n    \n  text", needle: "blank line indented", line: 3 },
    { label: "trailing text after quoted", input: 'v: "ok" extra', needle: "trailing content", line: 1 },
  ])("rejects malformed scalar $label", ({ input, needle, line }) => {
    const res = parseYaml(input);
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.message).toContain(needle);
      expect(res.line).toBe(line);
    }
  });
});

describe("YAML collections, nesting, and comments", () => {
  test("parses nested block mappings, sequences at mapping indent, and compact sequences", () => {
    const input = [
      "# leading comment",
      "outer:",
      "- name: alpha # inline comment",
      "  nested:",
      "    - - deep1",
      "      - deep2",
      "-",
      "  solo: true",
      "- ",
    ].join("\n");
    const res = parseYaml(input);
    expect(res.ok, res.ok ? "" : res.message).toBe(true);
    if (res.ok) {
      expect(res.value).toEqual({
        outer: [{ name: "alpha", nested: [["deep1", "deep2"]] }, { solo: true }, null],
      });
    }
  });

  test("parses flow mappings, flow sequences, trailing commas, single-pair items, and multiline flow", () => {
    const input = [
      "flow_map: {",
      '  "a: b": [1, 2, { nested: "ok", empty: },], # flow comment',
      "  pair_list: [x: 10, y:],",
      "  ? explicit_flow_key",
      "}",
    ].join("\n");
    const res = parseYaml(input);
    expect(res.ok, res.ok ? "" : res.message).toBe(true);
    if (res.ok) {
      expect(res.value).toEqual({
        flow_map: {
          "a: b": [1, 2, { nested: "ok", empty: null }],
          pair_list: [{ x: 10 }, { y: null }],
          explicit_flow_key: null,
        },
      });
    }
  });

  test("parses explicit block mapping keys with inline and multiline forms", () => {
    const input = ["? first_key", ": first_val", "?", "  second_key", ": second_val", "? valueless_key"].join("\n");
    const res = parseYaml(input);
    expect(res.ok, res.ok ? "" : res.message).toBe(true);
    if (res.ok) {
      expect(res.value).toEqual({
        first_key: "first_val",
        second_key: "second_val",
        valueless_key: null,
      });
    }
  });

  test("parses empty or comment-only document as null", () => {
    const res = parseYaml("# only comment\n\n");
    expect(res).toEqual({ ok: true, value: null, tags: {} });
  });

  test("parses %YAML 1.2 and %TAG directives with document markers", () => {
    const input = ["%YAML 1.2", "%TAG !app! tag:example.com,2026:", "---", "kind: !app!note hello", "..."].join("\n");
    const res = parseYaml(input);
    expect(res.ok, res.ok ? "" : res.message).toBe(true);
    if (res.ok) {
      expect(res.value).toEqual({ kind: "hello" });
      expect(res.tags).toEqual({ "/kind": "!app!note" });
    }
  });

  test.each([
    { label: "tab indentation", input: "a:\n\tb: 1", needle: "tabs are not allowed" },
    { label: "unterminated flow seq", input: "a: [1, 2", needle: "unterminated flow sequence" },
    { label: "unterminated flow map", input: "a: {k: 1", needle: "unterminated flow mapping" },
    { label: "missing flow map colon", input: "a: {k 1}", needle: "expected ':'" },
    { label: "trailing after flow", input: "a: [1, 2] junk", needle: "trailing content" },
    { label: "unsupported yaml version", input: "%YAML 1.1\n---\na: 1", needle: "unsupported %YAML" },
    { label: "duplicate yaml directive", input: "%YAML 1.2\n%YAML 1.2\n---\na: 1", needle: "duplicate %YAML" },
    { label: "directive without doc start", input: "%YAML 1.2\na: 1", needle: "must be followed by document start" },
    { label: "multiple yaml documents", input: "a: 1\n---\nb: 2", needle: "multiple YAML documents" },
    { label: "content after end marker", input: "a: 1\n...\nb: 2", needle: "multiple YAML documents" },
  ])("rejects invalid structure $label", ({ input, needle }) => {
    const res = parseYaml(input);
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.message).toContain(needle);
  });
});

describe("YAML tags, anchors, aliases, and safety defenses", () => {
  test("preserves safe standard and custom tags as data without execution", () => {
    const input = [
      "%TAG ! tag:yaml.org,2002:",
      "%TAG !y! tag:yaml.org,2002:",
      "---",
      "s: !!str 123",
      "primary_str: !str 456",
      "named_str: !y!str 789",
      "non_spec: ! 456",
      'n: !!null ""',
      'b: !!bool "true"',
      'bf: !!bool "false"',
      'i: !!int "0x10"',
      'i_dec: !!int "42"',
      'f: !!float "2"',
      "seq: !!seq [1, 2]",
      "map: !!map { a: 1 }",
      "local: !a_!b!c value",
      "local_exec_word: !execution ok",
      "verbatim_str: !<tag:yaml.org,2002:str> 789",
      "safe_js_mid: !<tag:example.com:docs/!js> ok1",
      "safe_js_word: !<tag:example.com:myjs/note> ok2",
      "safe_exec_mid: !<tag:example.com:my!exec> ok3",
      "custom_plain_num: !<tag:example.com,2026:num> 42",
    ].join("\n");
    const res = parseYaml(input);
    expect(res.ok, res.ok ? "" : res.message).toBe(true);
    if (res.ok) {
      expect(res.value).toEqual({
        s: "123",
        primary_str: "456",
        named_str: "789",
        non_spec: "456",
        n: null,
        b: true,
        bf: false,
        i: 16,
        i_dec: 42,
        f: 2,
        seq: [1, 2],
        map: { a: 1 },
        local: "value",
        local_exec_word: "ok",
        verbatim_str: "789",
        safe_js_mid: "ok1",
        safe_js_word: "ok2",
        safe_exec_mid: "ok3",
        custom_plain_num: 42,
      });
      expect(res.tags["/local"]).toBe("!a_!b!c");
      expect(res.tags["/verbatim_str"]).toBe("!<tag:yaml.org,2002:str>");
    }
  });

  test.each([
    { label: "js function tag", input: 'x: !!js/function "function(){return 1}"' },
    { label: "uppercase JS tag", input: 'x: !!JS/function "()=>1"' },
    { label: "single-bang js tag", input: 'x: !js "code"' },
    { label: "single-bang exec tag", input: 'x: !exec "cmd"' },
    { label: "js regexp tag", input: "x: !!js/regexp /abc/" },
    { label: "python apply tag", input: "x: !!python/object/apply:os.system ['id']" },
    { label: "ruby object tag", input: "x: !!ruby/object:Gem::Installer {}" },
    { label: "php object tag", input: "x: !!php/object O:1" },
    { label: "perl code tag", input: "x: !!perl/code '{}'" },
    { label: "java object tag", input: "x: !!java/object:Runtime {}" },
    { label: "exec keyword tag", input: "x: !!exec ls" },
    { label: "eval keyword tag", input: "x: !!eval 1+1" },
    { label: "verbatim yaml js tag", input: 'x: !<tag:yaml.org,2002:js/function> "()=>1"' },
    { label: "verbatim custom python segment", input: "x: !<python/apply> []" },
    {
      label: "tag handle expanding to python",
      input: "%TAG !p! tag:yaml.org,2002:python/\n---\nx: !p!object/apply:os.system [id]",
    },
    {
      label: "primary handle expanding to python",
      input: "%TAG ! tag:yaml.org,2002:python/\n---\nx: !apply [id]",
    },
    { label: "percent-encoded js function tag", input: 'x: !!%6as/function "()=>1"' },
    { label: "malformed percent escape in tag", input: 'x: !!%ZZ "bad"' },
    { label: "ruby yaml.org authority tag", input: "x: !<tag:ruby.yaml.org,2002:object:Foo> {}" },
    { label: "python yaml.org authority tag", input: "x: !<tag:python.yaml.org,2002:object/apply:os.system> [id]" },
    { label: "javax script engine tag", input: "x: !!javax.script.ScriptEngine {}" },
    { label: "bare javax tag", input: "x: !javax {}" },
    { label: "suffixed object apply keyword tag", input: "x: !!object/apply:os.system [id]" },
    { label: "suffixed object new keyword tag", input: "x: !!object/new:Foo {}" },
    { label: "suffixed object construct keyword tag", input: "x: !!object/construct:Bar {}" },
    { label: "suffixed function keyword tag", input: 'x: !!function:custom "()=>1"' },
    { label: "suffixed exec keyword tag", input: 'x: !!exec/shell "id"' },
  ])("rejects executable YAML tag $label", ({ input }) => {
    const res = parseYaml(input);
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.message).toContain("unsafe executable YAML tag");
  });

  test.each([
    { label: "invalid !!int", input: "x: !!int notanumber", needle: "invalid !!int" },
    { label: "invalid !!bool", input: "x: !!bool maybe", needle: "invalid !!bool" },
    { label: "invalid !!null", input: "x: !!null nope", needle: "invalid !!null" },
    { label: "invalid !!float", input: "x: !!float nope", needle: "invalid !!float" },
    { label: "seq tag on scalar", input: "x: !!seq scalar", needle: "cannot apply to scalar" },
    { label: "map tag on scalar", input: "x: !!map scalar", needle: "cannot apply to scalar" },
    { label: "scalar tag on sequence", input: "x: !!str [1, 2]", needle: "cannot apply to seq" },
    { label: "map tag on sequence", input: "x: !!map [1, 2]", needle: "does not match sequence" },
    { label: "seq tag on mapping", input: "x: !!seq { a: 1 }", needle: "does not match mapping" },
    { label: "undefined tag handle", input: "x: !missing!foo bar", needle: "undefined tag handle" },
  ])("rejects mismatched or malformed tag $label", ({ input, needle }) => {
    const res = parseYaml(input);
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.message).toContain(needle);
  });

  test("resolves anchors and aliases across scalars, flow collections, and block mappings", () => {
    const input = [
      "base: &actor human:alice",
      "pair: &meta",
      "  by: *actor",
      "  tags: &t [a, b]",
      "copy: *meta",
      "more: [*t, *actor]",
    ].join("\n");
    const res = parseYaml(input);
    expect(res.ok, res.ok ? "" : res.message).toBe(true);
    if (res.ok) {
      expect(res.value).toEqual({
        base: "human:alice",
        pair: { by: "human:alice", tags: ["a", "b"] },
        copy: { by: "human:alice", tags: ["a", "b"] },
        more: [["a", "b"], "human:alice"],
      });
    }
  });

  test("rejects direct cyclic alias in flow sequence", () => {
    const res = parseYaml("a: &loop [*loop]");
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.message).toContain("cyclic YAML alias");
  });

  test("rejects direct cyclic alias in block mapping", () => {
    const res = parseYaml("a: &self\n  child: *self");
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.message).toContain("cyclic YAML alias");
  });

  test("rejects undefined YAML alias", () => {
    const res = parseYaml("a: *nonexistent");
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.message).toContain("undefined YAML alias");
  });

  test("rejects alias carrying anchor or tag properties", () => {
    const res = parseYaml("a: &x 1\nb: !tag *x");
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.message).toContain("cannot carry anchor or tag");
  });

  test("rejects explosive billion-laughs alias expansion within bounded budget", () => {
    const input = [
      "a: &a [x, x, x, x, x, x, x, x]",
      "b: &b [*a, *a, *a, *a, *a, *a, *a, *a]",
      "c: &c [*b, *b, *b, *b, *b, *b, *b, *b]",
      "d: [*c, *c, *c, *c, *c, *c]",
    ].join("\n");
    const res = parseYaml(input);
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.message).toContain("YAML node budget exceeded");
  });

  test("enforces exact 65536-byte payload budget", () => {
    const exactBytes = `v: ${"a".repeat(65_533)}`;
    expect(Buffer.byteLength(exactBytes, "utf8")).toBe(65_536);
    expect(parseYaml(exactBytes).ok).toBe(true);
    expect(parseYaml(`${exactBytes}b`, 7)).toMatchObject({ ok: false, line: 7, column: 1 });
  });

  test("enforces exact 256 alias expansion budget", () => {
    const okAliases = `a: &x 1\nb: [${Array.from({ length: 256 }, () => "*x").join(", ")}]`;
    expect(parseYaml(okAliases).ok).toBe(true);
    const tooManyAliases = parseYaml(`a: &x 1\nb: [${Array.from({ length: 257 }, () => "*x").join(", ")}]`);
    expect(tooManyAliases.ok).toBe(false);
    if (!tooManyAliases.ok) expect(tooManyAliases.message).toContain("alias expansion budget exceeded");
  });

  test("enforces exact 4096 node budget", () => {
    const exactNodes = [
      "a: &a [1,1,1,1,1,1,1,1]",
      "b: &b [*a,*a,*a,*a,*a,*a,*a,*a]",
      "c: &c [*b,*b,*b,*b,*b,*b,*b,*b]",
      "d: [*c,*c,*c,*c,*c,*b,*b,*b,*b,*b,*b,*a,*a,*a,*a,*a,*a,*a,1]",
    ].join("\n");
    expect(parseYaml(exactNodes).ok).toBe(true);
    expect(parseYaml(`${exactNodes}\ne: 1`).ok).toBe(false);
  });

  test("enforces exact 32 nesting depth budget", () => {
    expect(parseYaml(`${"[".repeat(31)}1${"]".repeat(31)}`).ok).toBe(true);
    expect(parseYaml(`${"[".repeat(32)}1${"]".repeat(32)}`).ok).toBe(false);
  });

  test.each([
    { label: "flow sequence", input: `v: ${"[".repeat(40)}1${"]".repeat(40)}` },
    { label: "flow seq pair value", input: `${"[k: ".repeat(33)}1${"]".repeat(33)}` },
    { label: "flow mapping value", input: `${"{ k: ".repeat(33)}1${"}".repeat(33)}` },
    { label: "flow mapping key", input: `{ ${"[".repeat(32)}1${"]".repeat(32)}: 1 }` },
    {
      label: "block mapping",
      input: `${Array.from({ length: 34 }, (_, i) => `${"  ".repeat(i)}k${i}:`).join("\n")} 1`,
    },
    {
      label: "block sequence",
      input: `${Array.from({ length: 34 }, (_, i) => `${"  ".repeat(i)}-`).join("\n")} 1`,
    },
    { label: "compact sequence", input: `${"- ".repeat(34)}1` },
    {
      label: "compact map in sequence",
      input: Array.from({ length: 18 }, (_, i) => `${"  ".repeat(i)}- k:`).join("\n"),
    },
    { label: "block seq item flow", input: `- ${"[".repeat(32)}1${"]".repeat(32)}` },
    { label: "explicit inline key", input: `? ${"[".repeat(32)}1${"]".repeat(32)}` },
    { label: "explicit block key", input: `?\n  ${"[".repeat(32)}1${"]".repeat(32)}` },
    { label: "explicit map value", input: `? k\n: ${"[".repeat(32)}1${"]".repeat(32)}` },
    {
      label: "cloned sequence alias",
      input: `a: &a ${"[".repeat(20)}1${"]".repeat(20)}\nb: ${"[".repeat(15)}*a${"]".repeat(15)}`,
    },
    {
      label: "cloned mapping alias",
      input: `a: &a ${"{k: ".repeat(20)}1${"}".repeat(20)}\nb: ${"{k: ".repeat(15)}*a${"}".repeat(15)}`,
    },
  ])("rejects nesting beyond depth budget in $label", ({ input }) => {
    const res = parseYaml(input);
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.message).toContain("depth budget exceeded");
  });

  test("rejects oversized YAML payload beyond byte budget", () => {
    const res = parseYaml(`v: ${"a".repeat(70_000)}`);
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.message).toContain("safety budget");
  });

  test.each([
    { label: "plain duplicate key", input: "a: 1\na: 2", needle: 'duplicate YAML mapping key "a"' },
    { label: "quoted colliding key", input: 'a: 1\n"a": 2', needle: 'duplicate YAML mapping key "a"' },
    { label: "flow duplicate key", input: 'm: { k: 1, "k": 2 }', needle: 'duplicate YAML mapping key "k"' },
    { label: "int-coerced colliding key", input: '1: a\n"1": b', needle: 'duplicate YAML mapping key "1"' },
    { label: "explicit duplicate key", input: "a: 1\n? a\n: 2", needle: 'duplicate YAML mapping key "a"' },
    { label: "non-scalar flow key", input: "m: { [a, b]: 1 }", needle: "non-scalar mapping key" },
    { label: "non-scalar explicit key", input: "?\n  - a\n: 1", needle: "non-scalar mapping key" },
    { label: "null mapping key", input: "null: 1", needle: "null or empty mapping key" },
    { label: "empty mapping key", input: ": 1", needle: "empty mapping key" },
    { label: "ambiguous nested colon", input: "a: b: c", needle: "ambiguous nested mapping colon" },
  ])("rejects duplicate or ambiguous key $label", ({ input, needle }) => {
    const res = parseYaml(input);
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.message.toLowerCase()).toContain(needle.toLowerCase());
  });

  test("rejects duplicate key produced through a scalar alias", () => {
    const res = parseYaml("first: &k alpha\nalpha: 1\n*k: 2");
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.message).toContain('duplicate YAML mapping key "alpha"');
  });

  test.each([
    { label: "top-level undefined alias", input: "a: 1\nb: *undefined", needle: 'undefined YAML alias "*undefined"' },
    { label: "flow seq undefined alias", input: "a: [ *undefined ]", needle: 'undefined YAML alias "*undefined"' },
    { label: "flow map undefined alias", input: "a: { k: *undefined }", needle: 'undefined YAML alias "*undefined"' },
    { label: "cyclic flow mapping", input: "a: &m { self: *m }", needle: 'cyclic YAML alias "*m"' },
    { label: "cyclic block sequence", input: "a: &s\n  - *s", needle: 'cyclic YAML alias "*s"' },
    { label: "duplicate anchor on node", input: "a: &x &y 1", needle: "duplicate anchor" },
    { label: "duplicate tag on node", input: "a: !t1 !t2 1", needle: "duplicate tag" },
    { label: "invalid anchor syntax", input: "a: & 1", needle: "invalid YAML anchor syntax" },
    { label: "invalid verbatim tag syntax", input: "a: !<bad 1", needle: "invalid YAML tag syntax" },
    {
      label: "missing space after property",
      input: "a: &x[1]",
      needle: "expected whitespace after YAML node property",
    },
    { label: "flow duplicate anchor", input: "a: [ &x &y 1 ]", needle: "duplicate anchor" },
    { label: "flow duplicate tag", input: "a: [ !t1 !t2 1 ]", needle: "duplicate tag" },
    { label: "flow invalid anchor", input: "a: [ & 1 ]", needle: "invalid YAML anchor syntax" },
    { label: "flow invalid tag", input: "a: [ !<bad 1 ]", needle: "invalid YAML tag syntax" },
    { label: "flow alias with anchor", input: "a: &x 1\nb: [ &y *x ]", needle: "cannot carry anchor or tag" },
    { label: "flow alias with tag", input: "a: &x 1\nb: [ !t *x ]", needle: "cannot carry anchor or tag" },
    { label: "flow invalid alias", input: "a: [ * ]", needle: "invalid YAML alias syntax" },
    { label: "block alias with anchor", input: "a: &x 1\nb: &y *x", needle: "cannot carry anchor or tag" },
    { label: "block invalid alias", input: "a: *x y", needle: "invalid YAML alias syntax" },
    { label: "alias key with anchor", input: "a: &x k\n&y *x: 1", needle: "alias key cannot carry properties" },
    { label: "alias key with tag", input: "a: &x k\n!t *x: 1", needle: "alias key cannot carry properties" },
    { label: "invalid alias key", input: "*a b: 1", needle: "invalid YAML alias key" },
    {
      label: "trailing after quoted key",
      input: '"a" extra: 1',
      needle: "trailing characters after quoted mapping key",
    },
    { label: "block sequence key", input: "[1]: 2", needle: "non-scalar mapping key" },
    { label: "nested block sequence key", input: "[[1]]: 2", needle: "non-scalar mapping key" },
    { label: "quoted flow map key", input: '{"a": "}"}: 2', needle: "non-scalar mapping key" },
    { label: "block mapping key", input: "{a: 1}: 2", needle: "non-scalar mapping key" },
    {
      label: "unexpected bracket in flow scalar",
      input: "a: [ x[1] ]",
      needle: 'unexpected "[" inside flow plain scalar',
    },
    {
      label: "unexpected brace in flow scalar",
      input: "a: [ x{1} ]",
      needle: 'unexpected "{" inside flow plain scalar',
    },
    { label: "ambiguous colon in flow seq value", input: "a: [ k: b: c ]", needle: "ambiguous unquoted colon" },
    { label: "ambiguous colon in flow map value", input: "a: { k: b: c }", needle: "ambiguous unquoted colon" },
    { label: "unexpected token in flow seq", input: "a: [ , ]", needle: "unexpected token in flow sequence" },
    { label: "missing comma in flow seq", input: 'a: [ "1" "2" ]', needle: "expected ',' or ']' in flow sequence" },
    {
      label: "missing comma after pair in flow seq",
      input: 'a: [ k: "1" "2" ]',
      needle: "expected ',' or ']' in flow sequence",
    },
    { label: "missing comma in flow map", input: 'a: { k: "1" "2" }', needle: "expected ',' or '}' in flow mapping" },
    { label: "indented map after plain scalar", input: "a: line1\n  b: 2", needle: "unexpected indentation" },
    { label: "indented seq after plain scalar", input: "a: line1\n  - item", needle: "unexpected indentation" },
    {
      label: "over-indented block sequence",
      input: "- a\n  - b",
      needle: "unexpected indentation inside YAML sequence",
    },
    {
      label: "over-indented block mapping",
      input: "a: 1\n  b: 2",
      needle: "unexpected indentation inside YAML mapping",
    },
    { label: "missing colon in block mapping", input: "a: 1\nb", needle: "expected ':' in YAML mapping entry" },
    { label: "missing explicit key at EOF", input: "?", needle: "missing key after explicit '?'" },
    { label: "unindented explicit key", input: "?\na: 1", needle: "missing indented key after explicit '?'" },
    { label: "invalid TAG directive", input: "%TAG bad\n---\na: 1", needle: "invalid %TAG directive" },
    { label: "unsupported directive", input: "%FOO bar\n---\na: 1", needle: "unsupported YAML directive" },
    {
      label: "TAG without doc start",
      input: "%TAG !e! tag:example.com,2026:\na: 1",
      needle: "followed by document start marker",
    },
    { label: "trailing content after root scalar", input: '"hello"\nb: 1', needle: "unexpected trailing YAML content" },
    {
      label: "trailing after flow with hash",
      input: "a: [1] extra # ok",
      needle: "unexpected trailing content after flow",
    },
    { label: "trailing single char after flow", input: "a: [1] x", needle: "unexpected trailing content after flow" },
    {
      label: "anchor named undefined cyclic",
      input: "a: &undefined [ [ 1 ], *undefined ]",
      needle: 'cyclic YAML alias "*undefined"',
    },
    {
      label: "quoted key undefined alias",
      input: '"a": 1\nb: *undefined',
      needle: 'undefined YAML alias "*undefined"',
    },
    { label: "line ending dash tab after seq", input: "- a\nfoo-\t", needle: "unexpected trailing YAML content" },
    { label: "bad anchor before valid anchor", input: "a: & &valid 1", needle: "invalid YAML anchor syntax" },
    { label: "bad tag before valid tag", input: "a: !<bad !ok 1", needle: "invalid YAML tag syntax" },
    { label: "unterminated flow seq after comma", input: "a: [1, ", needle: "unterminated flow sequence" },
    { label: "unterminated flow map after comma", input: "a: { a: 1, ", needle: "unterminated flow mapping" },
    { label: "flow invalid alias before valid", input: "a: &ok 1\nb: [ * *ok ]", needle: "invalid YAML alias syntax" },
    { label: "key invalid alias before valid", input: "a: &ok k\n* *ok: 1", needle: "invalid YAML alias key" },
    { label: "value invalid alias before valid", input: "a: &ok 1\nb: * *ok", needle: "invalid YAML alias syntax" },
    { label: "block seq with map tag", input: "a: !!map\n  - 1", needle: "does not match sequence" },
    { label: "block map with seq tag", input: "a: !!seq\n  k: 1", needle: "does not match mapping" },
    { label: "duplicate explicit first key", input: "? a\n: 1\na: 2", needle: 'duplicate YAML mapping key "a"' },
    {
      label: "less-indented colon after explicit key",
      input: "? a\n:\n  ? b\n: c",
      needle: "null or empty mapping key",
    },
    { label: "seq at same indent under explicit key", input: "? &a\n- b", needle: "null or empty mapping key" },
    { label: "seq at parent indent under block node", input: "a:\n  &y\n - b", needle: "unexpected indentation" },
    { label: "YAML directive extra text", input: "%YAML 1.2 extra\n---\na: 1", needle: "unsupported %YAML directive" },
    { label: "YAML directive malformed prefix", input: "%YAMLx 1.2\n---\na: 1", needle: "unsupported %YAML directive" },
    {
      label: "TAG directive extra text",
      input: "%TAG !e! tag:example.com: extra\n---\na: 1",
      needle: "invalid %TAG directive",
    },
    {
      label: "TAG directive malformed prefix",
      input: "%TAGx !e! tag:example.com:\n---\na: 1",
      needle: "invalid %TAG directive",
    },
    { label: "explicit key comment only at EOF", input: "? # comment only", needle: "missing key after explicit '?'" },
    { label: "flow colon at EOF", input: "a: [ k:", needle: "unterminated flow sequence" },
    { label: "unclosed triple single-quoted scalar", input: "'''", needle: "unterminated single-quoted scalar" },
    { label: "adjacent quote before unclosed tick", input: '[ "1" \'2 ]: 3', needle: "non-scalar mapping key" },
    {
      label: "plain bracket hiding quoted brackets",
      input: 'items:\n  - [ a["]] : 1"] ]',
      needle: 'unexpected "[" inside flow plain scalar',
    },
    { label: "quoted item before bracket colon tick", input: '["a"[:\'b]] : 1', needle: "non-scalar mapping key" },
    { label: "empty nested list before unclosed tick", input: "[[] 'b] : 1", needle: "non-scalar mapping key" },
    { label: "nested quoted list before colon tick", input: '[ ["a"]:\'b] : 1', needle: "non-scalar mapping key" },
    { label: "quoted item with plain text colon tick", input: '["a"x:\'b] : 1', needle: "non-scalar mapping key" },
    { label: "angle-bracket anchor flow key", input: "[&<x> 1]: 2", needle: "non-scalar mapping key" },
    { label: "tagged non-verbatim flow key", input: "[!t 1]: 2", needle: "non-scalar mapping key" },
    {
      label: "verbatim-tagged quoted flow key",
      input: '[!<tag:yaml.org,2002:str> "a]"]: 2',
      needle: "non-scalar mapping key",
    },
    { label: "unclosed verbatim tag before colon", input: "[!<bad] : 1", needle: "invalid YAML tag syntax" },
    { label: "question tick after quoted flow item", input: '[ "a" ? \'b] : 1', needle: "non-scalar mapping key" },
    { label: "question tick after plain flow item", input: "[ a? 'b] : 1", needle: "non-scalar mapping key" },
  ])("rejects syntax error $label", ({ input, needle }) => {
    const res = parseYaml(input);
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.message).toContain(needle);
  });

  test("defines __proto__ as own data property without mutating prototypes across block, flow, and aliases", () => {
    const input = [
      "__proto__: &p",
      "  type: concept",
      '  okf_version: "0.2"',
      "alias_copy: *p",
      "flow_map: { __proto__: { poisoned: true } }",
      "flow_pair: [ __proto__: { pair: true } ]",
      "explicit_map:",
      "  ? __proto__",
      "  : { explicit: true }",
      "explicit_null:",
      "  ? __proto__",
    ].join("\n");
    const res = parseYaml(input);
    expect(res.ok, res.ok ? "" : res.message).toBe(true);
    if (!res.ok) return;
    const root = res.value as Record<string, unknown>;
    expect(Object.getPrototypeOf(root)).toBe(Object.prototype);
    expect(Object.hasOwn(root, "type")).toBe(false);
    expect("type" in root).toBe(false);
    expect(Object.getOwnPropertyDescriptor(root, "__proto__")).toEqual({
      value: { type: "concept", okf_version: "0.2" },
      writable: true,
      enumerable: true,
      configurable: true,
    });
    const flowMap = root.flow_map as Record<string, unknown>;
    expect(Object.getPrototypeOf(flowMap)).toBe(Object.prototype);
    expect(Object.hasOwn(flowMap, "__proto__")).toBe(true);
    expect("poisoned" in flowMap).toBe(false);
    const flowPair = (root.flow_pair as Array<Record<string, unknown>>)[0] as Record<string, unknown>;
    expect(Object.getPrototypeOf(flowPair)).toBe(Object.prototype);
    expect(Object.hasOwn(flowPair, "__proto__")).toBe(true);
    const explicitMap = root.explicit_map as Record<string, unknown>;
    expect(Object.hasOwn(explicitMap, "__proto__")).toBe(true);
    const explicitNull = root.explicit_null as Record<string, unknown>;
    expect(Object.hasOwn(explicitNull, "__proto__")).toBe(true);
    expect(Object.getOwnPropertyDescriptor(explicitNull, "__proto__")?.value).toBeNull();
  });

  test("parses astral Unicode emojis inside flow plain scalars without splitting surrogates", () => {
    const res = parseYaml("tags: [🚀, ok, 🧪-lab]");
    expect(res).toEqual({ ok: true, value: { tags: ["🚀", "ok", "🧪-lab"] }, tags: {} });
  });

  test("parses compact explicit-key block mapping inside block sequence", () => {
    const res = parseYaml("items:\n  - ? alpha\n    : beta\n    k2: 2\n");
    expect(res).toEqual({ ok: true, value: { items: [{ alpha: "beta", k2: 2 }] }, tags: {} });
  });

  test("rethrows unexpected non-YamlSyntaxError runtime errors from parseYaml", () => {
    expect(() => parseYaml(null as unknown as string)).toThrow(TypeError);
  });

  test.each([
    {
      label: "directives with trailing comments",
      input:
        "# lead\n%YAML  1.2 # yaml\n%TAG  !e!  tag:example.com,2026: # tag\n--- # start\nk: !e!v 1\n... # end\n\n# tail",
      expected: { k: 1 },
      tags: { "/k": "!e!v" },
    },
    {
      label: "quoted strings with hashes and colons",
      input:
        "d: \"a \\\" # \\\\ not comment\" # trailing\ns: 'a '' # not comment'\t# tab\nc: \"a: b\"\npd: foo \"bar \\\" # baz\" # real # 2\nps: foo 'bar '' # baz'\t# tab real\nm1: foo# bar\nm2: foo#\tbar",
      expected: {
        d: 'a " # \\ not comment',
        s: "a ' # not comment",
        c: "a: b",
        pd: 'foo "bar \\"',
        ps: "foo 'bar ''",
        m1: "foo# bar",
        m2: "foo#\tbar",
      },
    },
    {
      label: "empty value comment and tab separators",
      input: "empty: # comment only\ntab_a: &ta\t7\nref_ta: *ta\ntab_c:\t8",
      expected: { empty: null, tab_a: 7, ref_ta: 7, tab_c: 8 },
    },
    {
      label: "quoted, punctuated, and alias keys",
      input:
        "\"key \\\" : inside\": 11\n'key '' : inside': 12\nunmatched_bracket]: 13\ntrimmed_key   : 14\na'b': 15\n\"null\": 16\na: &ab alias_k\n*ab: 17",
      expected: {
        'key " : inside': 11,
        "key ' : inside": 12,
        "unmatched_bracket]": 13,
        trimmed_key: 14,
        "a'b'": 15,
        null: 16,
        a: "alias_k",
        alias_k: 17,
      },
    },
    {
      label: "quoted scalar preserving string type",
      input: 'b: "true"\nf: [ "123" , "456" ]\nqv: { "k": "v" , "k2": "v2" }',
      expected: { b: "true", f: ["123", "456"], qv: { k: "v", k2: "v2" } },
    },
    {
      label: "flow colon spacing and pair items",
      input:
        'ps: [ "k" : 1 ]\nms: { "k" : 1 }\ntight: [ a:, b:]\nws: [ a:\t1, b:\n2 ]\npairs: [ p1:, p2: ]\nwords: [ http://example.com, a:b ]\ntab_map: { a:\t1, b:\n2 }',
      expected: {
        ps: [{ k: 1 }],
        ms: { k: 1 },
        tight: [{ a: null }, { b: null }],
        ws: [{ a: 1 }, { b: 2 }],
        pairs: [{ p1: null }, { p2: null }],
        words: ["http://example.com", "a:b"],
        tab_map: { a: 1, b: 2 },
      },
    },
    {
      label: "flow comments, empty map, explicit key",
      input:
        "tc: [ hello\t# tab\n, world# mid, next#\tmid ]\nnl: [\n  line1\n  line2\n]\net: {? only_tight}\nsp: [1] \nem: {}\nex: { ? only_key, empty_c:, empty_e: }\nml: [\n  # comment\n  hello\t\n    world # inline\n]",
      expected: {
        tc: ["hello", "world# mid", "next#\tmid"],
        nl: ["line1 line2"],
        et: { only_tight: null },
        sp: [1],
        em: {},
        ex: { only_key: null, empty_c: null, empty_e: null },
        ml: ["hello world"],
      },
    },
    {
      label: "multiline plain blank and comment stop",
      input: "p: p1\n   \n  p2\n\ns: line1\n  # stops here",
      expected: { p: "p1\np2", s: "line1" },
    },
    {
      label: "block sequence colons and nesting",
      input:
        "items:\n  - hello # note: not a mapping\n  - foo#bar: 1\n  - a:\n  - b\n  - \n  - &empty_seq\n  - c\nseq_then:\n- 1\nafter_seq: 2\ncomment_items:\n  - # comment\n    nested: 1\n  - \n    nested2: 2",
      expected: {
        items: ["hello", { "foo#bar": 1 }, { a: null }, "b", null, null, "c"],
        seq_then: [1],
        after_seq: 2,
        comment_items: [{ nested: 1 }, { nested2: 2 }],
      },
    },
    {
      label: "explicit block keys with missing value",
      input:
        "ex:\n  ?   spaced_k\n  : 1\n  ? # comment\n    multi_k\n  : 2\n  ? hash_end#\n  : 3\nno_val:\n  ? k1\n  ? k2\n  :\n  - s1",
      expected: {
        ex: { spaced_k: 1, multi_k: 2, "hash_end#": 3 },
        no_val: { k1: null, k2: ["s1"] },
      },
    },
    {
      label: "anchored keys, blocks, and flow nodes",
      input:
        "'single''key': 1\n\"double\\\"key\": 2\n&aqk 'anchored_q': 3\n&apk anchored_p: 4\nref_q: *aqk\nref_p: *apk\nempty_a: &ev\nref_e: *ev\naq: &aq \"hello\"\nref_aq: *aq\nab: &ab2 |-\n  blk\nref_ab: *ab2\nas: &as\n  - 1\nref_as: *as\nfa: [ &fa 10, &fq 'hi', &fm { x: 2 }, &fs [ 3 ], *fa, *fq, *fm, *fs ]",
      expected: {
        "single'key": 1,
        'double"key': 2,
        anchored_q: 3,
        anchored_p: 4,
        ref_q: "anchored_q",
        ref_p: "anchored_p",
        empty_a: null,
        ref_e: null,
        aq: "hello",
        ref_aq: "hello",
        ab: "blk",
        ref_ab: "blk",
        as: [1],
        ref_as: [1],
        fa: [10, "hi", { x: 2 }, [3], 10, "hi", { x: 2 }, [3]],
      },
    },
    {
      label: "flow tags, pointer escapes, next-line",
      input:
        '%TAG !e! tag:example.com,2026:\n---\nflow_tags: [ !e!num 1, !e!str \'two\', !e!seq [ 3 ], !e!map { a: 4 } ]\n"a/b~c": !e!esc 9\nnext_line: !e!nl\n  "wrapped"',
      expected: {
        flow_tags: [1, "two", [3], { a: 4 }],
        "a/b~c": 9,
        next_line: "wrapped",
      },
      tags: {
        "/flow_tags/0": "!e!num",
        "/flow_tags/1": "!e!str",
        "/flow_tags/2": "!e!seq",
        "/flow_tags/3": "!e!map",
        "/a~1b~0c": "!e!esc",
        "/next_line": "!e!nl",
      },
    },
  ])("parses YAML syntax for $label", ({ input, expected, tags }) => {
    const res = parseYaml(input, 10);
    expect(res.ok, res.ok ? "" : `${res.line}:${res.column} ${res.message}`).toBe(true);
    if (res.ok) {
      expect(res.value).toEqual(expected);
      if (tags) expect(res.tags).toEqual(tags);
    }
  });

  test.each([
    { label: "untagged block map", input: "a: 1", expected: { ok: true, value: { a: 1 }, tags: {} } },
    { label: "untagged flow pair list", input: "[a: 1]", expected: { ok: true, value: [{ a: 1 }], tags: {} } },
    { label: "untagged flow map", input: "{a: 1}", expected: { ok: true, value: { a: 1 }, tags: {} } },
    { label: "untagged null flow map", input: "{ c:}", expected: { ok: true, value: { c: null }, tags: {} } },
    { label: "tagged root scalar", input: "!root 5", expected: { ok: true, value: 5, tags: { "/": "!root" } } },
  ])("records expected root tags for $label", ({ input, expected }) => {
    expect(parseYaml(input)).toStrictEqual(expected);
  });

  test.each([
    { label: "tab indent in mapping", input: "a: 1\n  \tb: 2", expected: { ok: false, line: 11, column: 3 } },
    { label: "over-indented sequence", input: "a:\n  - 1\n    - 2", expected: { ok: false, line: 12, column: 5 } },
    { label: "over-indented mapping", input: "a:\n  k: 1\n    m: 2", expected: { ok: false, line: 12, column: 5 } },
    { label: "duplicate nested key", input: "a:\n  k: 1\n  k: 2", expected: { ok: false, line: 12, column: 3 } },
    { label: "missing colon in map", input: "a:\n  k: 1\n  bad", expected: { ok: false, line: 12, column: 3 } },
    { label: "flow separator error", input: 'a: [\n  1,\n  "bad" "token"\n]', expected: { ok: false, line: 12 } },
    {
      label: "flow error after multiline",
      input: 'a: [\n  line1\n  line2,\n  "x" "y"\n]',
      expected: { ok: false, line: 13 },
    },
    { label: "unterminated multiline flow", input: "x: 1\na: [\n  1\n", expected: { ok: false, line: 12 } },
    { label: "unterminated quoted value", input: 'x: 1\na: "unterm', expected: { ok: false, line: 11 } },
    { label: "undefined inline alias", input: "x: 1\na: *missing", expected: { ok: false, line: 11 } },
    { label: "tab after empty value", input: "a:\n\tb: 1", expected: { ok: false, line: 11 } },
    { label: "mismatched block seq tag", input: "x: 1\na: !!map\n  - 1", expected: { ok: false, line: 12 } },
    { label: "tab inside sequence", input: 'a:\n  - "1"\n  \t- 2', expected: { ok: false, line: 12 } },
    { label: "missing explicit key", input: "x: 1\n?", expected: { ok: false, line: 11 } },
    { label: "tab in explicit block key", input: "x: 1\n?\n  \tk", expected: { ok: false, line: 12 } },
    { label: "non-scalar explicit key", input: "x: 1\n?\n  - a\n: 1", expected: { ok: false, line: 12 } },
    { label: "mismatched block map tag", input: "x: 1\na: !!seq\n  k: 1", expected: { ok: false, line: 12 } },
    { label: "tab before explicit colon", input: 'x: 1\n? "k"\n\t: 1', expected: { ok: false, line: 12 } },
    { label: "duplicate YAML directive", input: "%YAML 1.2\n%YAML 1.2\n---\na: 1", expected: { ok: false, line: 11 } },
    { label: "tab after doc start blank", input: "---\n\n\ta: 1", expected: { ok: false, line: 12 } },
    { label: "content after end marker", input: "a: 1\n...\n\nb: 2", expected: { ok: false, line: 13 } },
    { label: "second document marker", input: "a: 1\n---\nb: 2", expected: { ok: false, line: 11 } },
    { label: "directive missing doc start", input: "%YAML 1.2\na: 1", expected: { ok: false, line: 11 } },
    { label: "trailing after root scalar", input: '---\n"a"\nb: 1', expected: { ok: false, line: 12 } },
  ])("reports exact offset error location for $label", ({ input, expected }) => {
    expect(parseYaml(input, 10)).toMatchObject(expected);
  });

  test("extracts empty frontmatter block with tab-padded markers", () => {
    expect(extractFrontmatter("---\t\n---\t\n# Body")).toEqual({
      ok: true,
      hasFrontmatter: true,
      yaml: "",
      yamlStartLine: 2,
      body: "# Body",
      bodyStartLine: 3,
    });
  });

  test.each([
    {
      label: "prefixed opening line",
      input: "prefix---\nkey: 1\n---",
      expected: { ok: true, hasFrontmatter: false, body: "prefix---\nkey: 1\n---", bodyStartLine: 1 },
    },
    {
      label: "suffixed opening line",
      input: "---extra\nkey: 1\n---",
      expected: { ok: true, hasFrontmatter: false, body: "---extra\nkey: 1\n---", bodyStartLine: 1 },
    },
    {
      label: "non-marker lines inside frontmatter",
      input: "---\na: 1\nfoo---\n---extra\n--- \nbody",
      expected: {
        ok: true,
        hasFrontmatter: true,
        yaml: "a: 1\nfoo---\n---extra\n",
        yamlStartLine: 2,
        body: "body",
        bodyStartLine: 6,
      },
    },
  ])("ignores non-marker triple-dash lines for $label", ({ input, expected }) => {
    expect(extractFrontmatter(input)).toEqual(expected);
  });

  test("rejects 65 KB single-line quoted flow array at node budget in linear time", () => {
    const payload = `[${Array.from({ length: 21_800 }, () => '""').join(",")}]`;
    expect(payload.length).toBeGreaterThan(65_000);
    expect(payload.length).toBeLessThanOrEqual(65_536);
    const res = parseYaml(payload);
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.message).toContain("YAML node budget exceeded");
  });

  test("rejects 65 KB repeated malformed verbatim tag array in linear time", () => {
    const payload = `[${Array.from({ length: 21_800 }, () => "!<").join(",")}]`;
    expect(payload.length).toBeGreaterThan(65_000);
    expect(payload.length).toBeLessThanOrEqual(65_536);
    const res = parseYaml(payload);
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.message).toContain("invalid YAML tag syntax");
  });

  test("parses 65 KB multiline quoted scalar in linear time", () => {
    const lineCount = 21_000;
    const payload = `"${"a \n".repeat(lineCount)}z"`;
    expect(payload.length).toBeGreaterThan(60_000);
    expect(payload.length).toBeLessThanOrEqual(65_536);
    const res = parseYaml(payload);
    expect(res.ok).toBe(true);
    if (res.ok) expect(res.value).toBe(`${"a ".repeat(lineCount)}z`);
  });

  test("parses 65 KB space-prefixed multiline quoted scalar in linear time", () => {
    const spaces = " ".repeat(65_000);
    const payload = `"${spaces}a\n"`;
    expect(payload.length).toBeLessThanOrEqual(65_536);
    const res = parseYaml(payload);
    expect(res.ok).toBe(true);
    if (res.ok) expect(res.value).toBe(`${spaces}a `);
  });

  test("parses 65 KB space-separated flow plain scalar in linear time", () => {
    const spaces = " ".repeat(65_000);
    const payload = `[a${spaces}a]`;
    expect(payload.length).toBeLessThanOrEqual(65_536);
    const res = parseYaml(payload);
    expect(res.ok).toBe(true);
    if (res.ok) expect(res.value).toEqual([`a${spaces}a`]);
  });
});
