import { describe, expect, test } from "vitest";
import {
  isRepoRelativePath,
  matchesAnyExclude,
  matchesExcludePattern,
  parseCommentBaseline,
  serializeCommentBaseline,
} from "../src/gates/commentBaselines.ts";

function baseline(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({ version: 1, exclude: [], directives: [], counts: {}, ...overrides });
}

describe("parseCommentBaseline", () => {
  test("returns the exclude patterns of a well-formed baseline in their declared order", () => {
    expect(parseCommentBaseline(baseline({ exclude: ["pnpm-lock.yaml", "fixtures/**", "a/*.json"] }))).toEqual({
      version: 1,
      exclude: ["pnpm-lock.yaml", "fixtures/**", "a/*.json"],
      directives: [],
      counts: {},
    });
  });

  test("returns the decision, compiled directive regexes and counts of a well-formed baseline", () => {
    const parsed = parseCommentBaseline(
      baseline({
        decision: "ADR 0021",
        directives: [
          { language: "typescript", pattern: "^///", position: "top", allowTrailingText: false, reason: "r" },
        ],
        counts: { "src/app.ts": 3 },
      }),
    );
    expect(parsed).toEqual({
      version: 1,
      decision: "ADR 0021",
      exclude: [],
      directives: [
        {
          language: "typescript",
          pattern: "^///",
          regex: /^\/\/\//u,
          position: "top",
          allowTrailingText: false,
          reason: "r",
        },
      ],
      counts: { "src/app.ts": 3 },
    });
  });

  test.each([
    ["", "Unexpected end of JSON input"],
    ["[]", "Baseline root must be a JSON object"],
    ["null", "Baseline root must be a JSON object"],
    ['"text"', "Baseline root must be a JSON object"],
    [baseline({ extra: true }), 'Baseline has unknown top-level field "extra"'],
    [baseline({ version: 2 }), "Baseline `version` must be 1"],
    [baseline({ version: "1" }), "Baseline `version` must be 1"],
    [baseline({ decision: "   " }), "Baseline `decision` must be a non-empty string when present"],
    [baseline({ decision: "" }), "Baseline `decision` must be a non-empty string when present"],
    [baseline({ decision: 123 }), "Baseline `decision` must be a non-empty string when present"],
    [baseline({ directives: {} }), "Baseline `directives` must be an array"],
    [baseline({ counts: [] }), "Baseline `counts` must be an object"],
    [baseline({ counts: null }), "Baseline `counts` must be an object"],
    [baseline({ counts: 1 }), "Baseline `counts` must be an object"],
    [baseline({ exclude: "a.yaml" }), "Baseline `exclude` must be an array"],
    [baseline({ exclude: [123] }), 'Baseline exclude entry "123" is invalid'],
    [baseline({ exclude: ["dup.yaml", "dup.yaml"] }), 'Baseline has duplicate exclude entry "dup.yaml"'],
  ])("refuses the malformed baseline %j", (raw, message) => {
    expect(() => parseCommentBaseline(raw)).toThrow(message);
  });

  test("refuses the first unknown top-level field by name", () => {
    expect(() => parseCommentBaseline(baseline({ first: 1, second: 2 }))).toThrow(
      'Baseline has unknown top-level field "first"',
    );
  });

  test.each([
    "",
    "/abs.yaml",
    "dir/",
    "a\\b.yaml",
    "../escape.yaml",
    "a/./b.yaml",
    "a//b.yaml",
    "a/{b,c}.yaml",
    "a/[bc].yaml",
    "a/b].yaml",
    "a/b}.yaml",
    "!keep.yaml",
    "a/(b|c).yaml",
    "a/b(1).yaml",
    "a/b)1.yaml",
    "a/b|c.yaml",
    "a/**b.yaml",
    "a/b**.yaml",
  ])("refuses the exclude pattern %j", (pattern) => {
    expect(() => parseCommentBaseline(baseline({ exclude: [pattern] }))).toThrow(
      `Baseline exclude entry "${pattern}" is invalid`,
    );
  });

  test.each(["**", "**/x.yaml", "a/**/b.yaml", "a/**", "f?o.*l", "a.yaml"])(
    "accepts the exclude pattern %j",
    (pattern) => {
      expect(parseCommentBaseline(baseline({ exclude: [pattern] })).exclude).toEqual([pattern]);
    },
  );

  test("rejects malformed directives and every forbidden inline suppression form", () => {
    const malformed: [Record<string, unknown>, string][] = [
      [{ directives: "bad" }, "Baseline `directives` must be an array"],
      [{ directives: {} }, "Baseline `directives` must be an array"],
      [{ directives: [null] }, "Baseline directive[0] must be an object"],
      [
        {
          directives: [
            { language: "ts", pattern: "^//$", position: "top", allowTrailingText: false, reason: "r", extra: 1 },
          ],
        },
        'Baseline directive[0] has unknown field "extra"',
      ],
      [
        { directives: [{ language: "BAD", pattern: "^//$", position: "top", allowTrailingText: false, reason: "r" }] },
        "Baseline directive[0] has invalid language",
      ],
      [
        {
          directives: [{ language: "BADts", pattern: "^//$", position: "top", allowTrailingText: false, reason: "r" }],
        },
        "Baseline directive[0] has invalid language",
      ],
      [
        { directives: [{ language: "ts!", pattern: "^//$", position: "top", allowTrailingText: false, reason: "r" }] },
        "Baseline directive[0] has invalid language",
      ],
      [
        {
          directives: [{ language: ["ts"], pattern: "^//$", position: "top", allowTrailingText: false, reason: "r" }],
        },
        "Baseline directive[0] has invalid language",
      ],
      [
        { directives: [{ language: "ts", pattern: "", position: "top", allowTrailingText: false, reason: "r" }] },
        "Baseline directive[0] has invalid pattern",
      ],
      [
        { directives: [{ language: "ts", pattern: 123, position: "top", allowTrailingText: false, reason: "r" }] },
        "Baseline directive[0] has invalid pattern",
      ],
      [
        {
          directives: [
            { language: "ts", pattern: "[unclosed", position: "top", allowTrailingText: false, reason: "r" },
          ],
        },
        "Baseline directive[0] has malformed regex pattern",
      ],
      [
        {
          directives: [{ language: "ts", pattern: "^//$", position: "middle", allowTrailingText: false, reason: "r" }],
        },
        'Baseline directive[0] position must be "top" or "any"',
      ],
      [
        {
          directives: [{ language: "ts", pattern: "^//$", position: "top", allowTrailingText: "no", reason: "r" }],
        },
        "Baseline directive[0] allowTrailingText must be boolean",
      ],
      [
        {
          directives: [{ language: "ts", pattern: "^//$", position: "top", allowTrailingText: false, reason: "  " }],
        },
        "Baseline directive[0] must provide a non-empty reason",
      ],
      [
        {
          directives: [{ language: "ts", pattern: "^//$", position: "top", allowTrailingText: false, reason: 123 }],
        },
        "Baseline directive[0] must provide a non-empty reason",
      ],
    ];
    for (const [override, message] of malformed) {
      expect(() => parseCommentBaseline(baseline(override)), message).toThrow(message);
    }

    expect(() =>
      parseCommentBaseline(
        baseline({
          directives: [
            { language: "typescript", pattern: "noqa", position: "any", allowTrailingText: true, reason: "k" },
          ],
        }),
      ),
    ).toThrow("references a forbidden inline suppression keyword");

    expect(() =>
      parseCommentBaseline(
        baseline({
          directives: [
            { language: "typescript", pattern: "\\snoqa", position: "any", allowTrailingText: true, reason: "k" },
          ],
        }),
      ),
    ).toThrow("references a forbidden inline suppression keyword");

    const allowedDirectives = parseCommentBaseline(
      baseline({
        directives: [
          {
            language: "typescript",
            pattern: "^//\\s*@",
            position: "any",
            allowTrailingText: false,
            reason: "exact at",
          },
          { language: "rust", pattern: "SAFETY:", position: "any", allowTrailingText: true, reason: "mid marker" },
          {
            language: "typescript",
            pattern: "no-console",
            position: "any",
            allowTrailingText: true,
            reason: "mid probe text",
          },
        ],
      }),
    );
    const withDirectives = allowedDirectives as typeof allowedDirectives & {
      directives: Array<{ regex: unknown }>;
    };
    expect(withDirectives.directives).toHaveLength(3);
    expect(withDirectives.directives[0]?.regex).toBeInstanceOf(RegExp);

    expect(() =>
      parseCommentBaseline(
        baseline({
          directives: [
            {
              language: "typescript",
              pattern: "^//\\s*@",
              position: "any",
              allowTrailingText: true,
              reason: "trailing text admits ts-ignore",
            },
          ],
        }),
      ),
    ).toThrow("would admit an inline suppression");

    const forbiddenPatterns = [
      "^//\\s*biome-ignore\\b",
      "^//\\s*biome_ignore\\b",
      "^/\\*\\s*biome-ignore-all\\b",
      "^/\\*\\*\\s*biome-ignore\\b",
      "^//\\s*@ts-expect-error",
      "^//\\s*deno-coverage-ignore$",
      "^//\\s*deno-fmt-ignore",
      "^//\\s*prettier-ignore",
      "^/\\*\\s*Stryker\\s+disable\\b",
      "^//\\s*Stryker\\s+restore\\b",
      "^#\\s*trivy:ignore:AVD-1234$",
      "^#\\s*trivy\\:ignore\\:AVD-1234$",
      "^#\\s*biome\\-ignore\\b",
      "^//\\s*[b]iome[-]ignore\\b",
      "^#\\s*credo:disable-for-next-line$",
      "^#\\s*sobelow_skip",
      "^#\\s*coveralls-ignore",
      "^#\\s*noqa:\\s*F401$",
      "^#\\s*[n]oqa\\b",
      "^#\\s*flake8:\\s*noqa$",
      "^#\\s*ruff:\\s*noqa$",
      "^#\\s*ruff:\\s*ignore\\b",
      "^#\\s*ruff:\\s*disable\\b",
      "^#\\s*[r]uff:\\s*ignore\\b",
      "^#\\s*ruff[\\:]\\s*disable\\b",
      "^#\\s*type:\\s*ignore",
      "^#\\s*pyright:\\s*ignore",
      "^#\\s*pylint:\\s*disable",
      "^#\\s*pragma:\\s*no\\s+cover",
      "^#\\s*pragma:[ \\t\\s]*no[\\s]+cover$",
      "^#\\s*pragma:\\s*no\\s+mutate",
      "^#\\s*nosec\\b",
      "^#\\s*fmt:\\s*off$",
      "^#\\s*fmt:\\s*skip$",
      "^#\\s*isort:\\s*skip$",
      "^//\\s*ReSharper\\s+disable",
      "^//\\s*csharpier-ignore$",
      "^//\\s*NOSONAR$",
      "^\\{-\\s*HLINT\\s+ignore",
      "^\\{-#\\s*HLINT\\s+ignore",
      "^\\{-\\s*ORMOLU_DISABLE",
      "^\\{-\\s*FOURMOLU_DISABLE",
      "^//",
      "^/\\*",
      "^#",
      "^\\{-",
    ];
    for (const pattern of forbiddenPatterns) {
      const allowTrailingText = !pattern.endsWith("$");
      expect(
        () =>
          parseCommentBaseline(
            baseline({
              directives: [{ language: "yaml", pattern, position: "any", allowTrailingText, reason: "test" }],
            }),
          ),
        pattern,
      ).toThrow();
    }

    expect(() =>
      parseCommentBaseline(
        baseline({
          directives: [
            {
              language: "typescript",
              pattern: "^//\\s*@\\S+",
              position: "any",
              allowTrailingText: false,
              reason: "overly broad at-tag",
            },
          ],
        }),
      ),
    ).toThrow("would admit an inline suppression");
  });
});

describe("isRepoRelativePath", () => {
  test.each([
    ["a/b.yaml", true],
    [".superman/comment-baselines.json", true],
    ["a..b/c", true],
    ["", false],
    ["/abs.yaml", false],
    ["dir/", false],
    ["a\\b.yaml", false],
    ["a/../b.yaml", false],
    ["..", false],
    ["a/./b.yaml", false],
    [".", false],
    ["a//b.yaml", false],
  ])("judges %j as %s", (path, expected) => {
    expect(isRepoRelativePath(path)).toBe(expected);
  });
});

describe("matchesExcludePattern", () => {
  test.each([
    ["a", "a/**", false],
    ["a/b", "a/**", true],
    ["a/b/c.yaml", "a/**", true],
    ["b/c.yaml", "a/**", false],
    ["x.yaml", "**/x.yaml", true],
    ["d/e/x.yaml", "**/x.yaml", true],
    ["d/e/y.yaml", "**/x.yaml", false],
    ["a/b.yaml", "a/**/b.yaml", true],
    ["a/x/y/b.yaml", "a/**/b.yaml", true],
    ["c/x/b.yaml", "a/**/b.yaml", false],
    ["a/x/c.yaml", "a/**/b.yaml", false],
    ["x/a/b.yaml", "**/a/**", true],
    ["x/a", "**/a/**", false],
    ["foo.yml", "f?o.*l", true],
    ["fo.yml", "f?o.*l", false],
    ["ababa", "*ba", true],
    ["ababx", "*ba", false],
    ["abc", "a*c", true],
    ["ac", "a*c", true],
    ["xa.yaml", "a.yaml", false],
    ["a.b", "a.b", true],
    ["axb", "a.b", false],
    ["a+b", "a+b", true],
    ["aab", "a+b", false],
    ["^a$", "^a$", true],
    ["a", "^a$", false],
    ["a/b", "*", false],
    ["a/b", "a?b", false],
    ["a\nb", "a?b", true],
    ["a/b/c", "a/**/c", true],
    ["a/c", "a/**/c", true],
    ["ac", "a/**/c", false],
    ["abcd", "a*c", false],
    ["a/b", "a/b", true],
    ["a/b", "a/c", false],
    ["a", "a/b", false],
    ["a/b/c", "a/b", false],
    ["a", "**", true],
    ["a/b/c", "**", true],
    ["foo", "foo**", true],
    ["foo", "foo*", true],
    ["foo", "*", true],
    ["ab", "a?", true],
    ["a", "a?", false],
    ["abc", "a?", false],
    ["sub/pnpm-lock.yaml", "pnpm-lock.yaml", false],
    ["pnpm-lock.yaml", "pnpm-lock.yaml", true],
  ])("matches %j against %j as %s", (path, pattern, expected) => {
    expect(matchesExcludePattern(path, pattern)).toBe(expected);
  });

  test("matchesAnyExclude is true when any one pattern matches", () => {
    expect(matchesAnyExclude("gen/a.yaml", ["pnpm-lock.yaml", "gen/**"])).toBe(true);
    expect(matchesAnyExclude("src/a.yaml", ["pnpm-lock.yaml", "gen/**"])).toBe(false);
    expect(matchesAnyExclude("src/a.yaml", [])).toBe(false);
  });
});

describe("commentBaselines strict JSON parser, glob rules, and suppression guard", () => {
  test("parses valid baseline JSON with escapes, unicode, decision, directives, and counts", () => {
    const raw = JSON.stringify({
      version: 1,
      decision: 'ADR 0021 "quoted" \\ / \b \f \n \r \t \u0041',
      exclude: ["pnpm-lock.yaml", "fixtures/**"],
      directives: [
        {
          language: "typescript",
          pattern:
            "^///\\s*<reference(?:\\s+(?:path|types|lib|no-default-lib|resolution-mode)\\s*=\\s*(?:\"[^\"\\r\\n]*\"|'[^'\\r\\n]*'))+\\s*/>\\s*$",
          position: "top",
          allowTrailingText: false,
          reason: "Archgate rule reference",
        },
        {
          language: "rust",
          pattern: "^//\\s*SAFETY:",
          position: "any",
          allowTrailingText: true,
          reason: "Clippy undocumented_unsafe_blocks requires safety explanation",
        },
      ],
      counts: { "src/app.ts": 3 },
    });
    const parsed = parseCommentBaseline(raw);
    expect(parsed.version).toBe(1);
    expect(parsed.decision).toBe('ADR 0021 "quoted" \\ / \b \f \n \r \t A');
    expect(parsed.exclude).toEqual(["pnpm-lock.yaml", "fixtures/**"]);
    expect(parsed.directives).toHaveLength(2);
    expect(parsed.counts["src/app.ts"]).toBe(3);

    const spaced = parseCommentBaseline(
      '\t\r\n{\n  "version": 1,\n  "exclude": [ "a.yaml" , "b.yaml" ],\n  "directives": [],\n  "counts": { "x.yaml": 1e2 }\n}\r\n',
    );
    expect(spaced.exclude).toEqual(["a.yaml", "b.yaml"]);
    expect(spaced.counts["x.yaml"]).toBe(100);
  });

  test("rejects malformed strict JSON inputs including duplicate keys, bad escapes, and trailing tokens", () => {
    const cases: [string, string][] = [
      ["", "Unexpected end of JSON input"],
      ["[]", "Baseline root must be a JSON object"],
      ['{"version":1,"extra":true,"exclude":[],"directives":[],"counts":{}}', "unknown top-level field"],
      ['{"version":2,"exclude":[],"directives":[],"counts":{}}', "must be 1"],
      ['{"version":1,"decision":"   ","exclude":[],"directives":[],"counts":{}}', "non-empty string"],
      [
        '{"version":1,"decision":123,"exclude":[],"directives":[],"counts":{}}',
        "Baseline `decision` must be a non-empty string when present",
      ],
      ['{"version":1,"exclude":[],"directives":[],"counts":{}} trailing', "Unexpected trailing JSON content"],
      ['{"version":1,"version":1,"exclude":[],"directives":[],"counts":{}}', 'Duplicate JSON key "version"'],
      ['{"version":1,"exclude":[],"directives":[],"counts":{"a.ts":1,"\\u0061.ts":2}}', 'Duplicate JSON key "a.ts"'],
      ['{"version":1,"decision":"bad\\x","exclude":[],"directives":[],"counts":{}}', "Invalid escape"],
      ['{"version":1,"decision":"bad\\u123g","exclude":[],"directives":[],"counts":{}}', "Invalid unicode escape"],
      ['{"version":1,"decision":"bad\\', "Unterminated escape"],
      [
        '{"version":1,"decision":"raw\nnewline","exclude":[],"directives":[],"counts":{}}',
        "Unescaped control character",
      ],
      ['{"version":1,"decision":"unterminated', "Unterminated JSON string"],
      ['{"version":1,"exclude":[1,],"directives":[],"counts":{}}', "Invalid JSON token"],
      ['{"version":1,"exclude":["a.yaml" "b.yaml"],"directives":[],"counts":{}}', "Expected ',' or ']'"],
      ["{1:2}", "Expected JSON object key"],
      ['{"version" 1}', "Expected ':'"],
      ['{"version":1 "exclude":[]}', "Expected ',' or '}'"],
      ['{"version":null,"exclude":[],"directives":[],"counts":{}}', "must be 1"],
      ['{"version":false,"exclude":[],"directives":[],"counts":{}}', "must be 1"],
      ['{"version":true,"exclude":[],"directives":[],"counts":{}}', "must be 1"],
    ];
    for (const [input, expected] of cases) {
      expect(() => parseCommentBaseline(input), input).toThrow(expected);
    }
  });

  test("skips whitespace inside empty containers and around separators", () => {
    const spaced = parseCommentBaseline('{ "version" : 1 , "exclude" : [ ] , "directives" : [ ] , "counts" : { } }');
    expect(spaced).toEqual({ version: 1, exclude: [], directives: [], counts: {} });
  });

  test("reports the unterminated container at end of input", () => {
    expect(() => parseCommentBaseline('{"version":1,"exclude":[1')).toThrow("Unterminated JSON array");
    expect(() => parseCommentBaseline('{"version":1')).toThrow("Unterminated JSON object");
  });

  test("keeps the number grammar: anchored start, multi-digit fractions and exponents", () => {
    expect(() => parseCommentBaseline('{"version":1,"exclude":[],"directives":[],"counts":{"a.ts":x1}}')).toThrow(
      "Invalid JSON token",
    );
    expect(() => parseCommentBaseline('{"version":1,"exclude":[],"directives":[],"counts":{"a.ts":1.25}}')).toThrow(
      "must be a positive integer",
    );
    expect(
      parseCommentBaseline('{"version":1,"exclude":[],"directives":[],"counts":{"a.ts":1e+2}}').counts["a.ts"],
    ).toBe(100);
    expect(
      parseCommentBaseline('{"version":1,"exclude":[],"directives":[],"counts":{"a.ts":1e10}}').counts["a.ts"],
    ).toBe(10000000000);
  });

  test("rejects a unicode escape with fewer than four hex digits at end of input", () => {
    expect(() => parseCommentBaseline('{"version":1,"decision":"\\u12')).toThrow(
      "Invalid unicode escape in JSON string",
    );
    expect(
      parseCommentBaseline('{"version":1,"decision":"\\u00E9","exclude":[],"directives":[],"counts":{}}').decision,
    ).toBe("\u00E9");
  });

  test("omits the decision field when the baseline has none", () => {
    expect(Object.keys(parseCommentBaseline(baseline()))).toEqual(["version", "exclude", "directives", "counts"]);
  });

  test("validates exclude patterns, trailing /** semantics, and counts consistency", () => {
    expect(isRepoRelativePath("a/b.yaml")).toBe(true);
    expect(isRepoRelativePath("")).toBe(false);
    expect(isRepoRelativePath("/abs.yaml")).toBe(false);
    expect(isRepoRelativePath("dir/")).toBe(false);
    expect(isRepoRelativePath("a\\b.yaml")).toBe(false);
    expect(isRepoRelativePath("a/../b.yaml")).toBe(false);
    expect(isRepoRelativePath("a/./b.yaml")).toBe(false);
    expect(isRepoRelativePath("a//b.yaml")).toBe(false);

    expect(matchesExcludePattern("a", "a/**")).toBe(false);
    expect(matchesExcludePattern("a/b", "a/**")).toBe(true);
    expect(matchesExcludePattern("a/b/c.yaml", "a/**")).toBe(true);
    expect(matchesExcludePattern("x.yaml", "**/x.yaml")).toBe(true);
    expect(matchesExcludePattern("d/e/x.yaml", "**/x.yaml")).toBe(true);
    expect(matchesExcludePattern("a/b.yaml", "a/**/b.yaml")).toBe(true);
    expect(matchesExcludePattern("a/x/y/b.yaml", "a/**/b.yaml")).toBe(true);
    expect(matchesExcludePattern("foo.yml", "f?o.*l")).toBe(true);
    expect(matchesExcludePattern("ababa", "*ba")).toBe(true);
    expect(matchesExcludePattern("ababx", "*ba")).toBe(false);
    expect(matchesExcludePattern("a/b", "a/b")).toBe(true);
    expect(matchesExcludePattern("a/b", "a/c")).toBe(false);
    expect(matchesExcludePattern("a", "a/b")).toBe(false);
    expect(matchesExcludePattern("a/b/c", "a/b")).toBe(false);
    expect(matchesExcludePattern("a", "**")).toBe(true);
    expect(matchesExcludePattern("a/b/c", "**")).toBe(true);
    expect(matchesExcludePattern("foo", "foo**")).toBe(true);
    expect(matchesExcludePattern("ab", "a?")).toBe(true);
    expect(matchesExcludePattern("a", "a?")).toBe(false);
    expect(matchesAnyExclude("gen/a.yaml", ["pnpm-lock.yaml", "gen/**"])).toBe(true);
    expect(matchesAnyExclude("src/a.yaml", ["pnpm-lock.yaml", "gen/**"])).toBe(false);

    const invalidExcludes: Record<string, unknown>[] = [
      { exclude: "not-array" },
      { exclude: [123] },
      { exclude: ["../escape.yaml"] },
      { exclude: ["a/{b,c}.yaml"] },
      { exclude: ["a/[bc].yaml"] },
      { exclude: ["!keep.yaml"] },
      { exclude: ["a/(b|c).yaml"] },
      { exclude: ["a/b(1).yaml"] },
      { exclude: ["a/b)1.yaml"] },
      { exclude: ["a/b|c.yaml"] },
      { exclude: ["a/**b.yaml"] },
      { exclude: ["a/b**.yaml"] },
      { exclude: ["dup.yaml", "dup.yaml"] },
    ];
    for (const override of invalidExcludes) {
      expect(() =>
        parseCommentBaseline(JSON.stringify({ version: 1, exclude: [], directives: [], counts: {}, ...override })),
      ).toThrow();
    }

    const invalidCounts: Record<string, unknown>[] = [
      { counts: [] },
      { counts: { "../bad.yaml": 1 } },
      { counts: { "a.yaml": 0 } },
      { counts: { "a.yaml": -2 } },
      { counts: { "a.yaml": 1.5 } },
      { counts: { "a.yaml": "1" } },
      { exclude: ["gen/**"], counts: { "gen/a.yaml": 1 } },
    ];
    for (const override of invalidCounts) {
      expect(() =>
        parseCommentBaseline(JSON.stringify({ version: 1, exclude: [], directives: [], counts: {}, ...override })),
      ).toThrow();
    }
  });

  test("rejects malformed directives and every forbidden inline suppression form", () => {
    const malformed: Record<string, unknown>[] = [
      { directives: "bad" },
      { directives: [null] },
      {
        directives: [
          { language: "ts", pattern: "^//$", position: "top", allowTrailingText: false, reason: "r", extra: 1 },
        ],
      },
      { directives: [{ language: "BAD", pattern: "^//$", position: "top", allowTrailingText: false, reason: "r" }] },
      { directives: [{ language: "ts", pattern: "", position: "top", allowTrailingText: false, reason: "r" }] },
      {
        directives: [{ language: "ts", pattern: "[unclosed", position: "top", allowTrailingText: false, reason: "r" }],
      },
      { directives: [{ language: "ts", pattern: "^//$", position: "middle", allowTrailingText: false, reason: "r" }] },
      { directives: [{ language: "ts", pattern: "^//$", position: "top", allowTrailingText: "no", reason: "r" }] },
      { directives: [{ language: "ts", pattern: "^//$", position: "top", allowTrailingText: false, reason: "  " }] },
    ];
    for (const override of malformed) {
      expect(() =>
        parseCommentBaseline(JSON.stringify({ version: 1, exclude: [], directives: [], counts: {}, ...override })),
      ).toThrow();
    }

    expect(() =>
      parseCommentBaseline(
        JSON.stringify({
          version: 1,
          exclude: [],
          directives: [{ language: "ts", pattern: "^//$", position: "top", allowTrailingText: false, reason: 123 }],
          counts: {},
        }),
      ),
    ).toThrow("Baseline directive[0] must provide a non-empty reason");

    const allowedDirectives = parseCommentBaseline(
      JSON.stringify({
        version: 1,
        exclude: [],
        directives: [
          {
            language: "typescript",
            pattern: "^//\\s*@",
            position: "any",
            allowTrailingText: false,
            reason: "exact at",
          },
          { language: "rust", pattern: "SAFETY:", position: "any", allowTrailingText: true, reason: "mid marker" },
          {
            language: "typescript",
            pattern: "no-console",
            position: "any",
            allowTrailingText: true,
            reason: "mid probe text",
          },
        ],
        counts: {},
      }),
    );
    expect(allowedDirectives.directives).toHaveLength(3);

    expect(() =>
      parseCommentBaseline(
        JSON.stringify({
          version: 1,
          exclude: [],
          directives: [
            {
              language: "typescript",
              pattern: "^//\\s*@",
              position: "any",
              allowTrailingText: true,
              reason: "trailing text admits ts-ignore",
            },
          ],
          counts: {},
        }),
      ),
    ).toThrow("would admit an inline suppression");

    const forbiddenPatterns = [
      "^//\\s*biome-ignore\\b",
      "^//\\s*biome_ignore\\b",
      "^/\\*\\s*biome-ignore-all\\b",
      "^/\\*\\*\\s*biome-ignore\\b",
      "^//\\s*@ts-expect-error",
      "^//\\s*deno-coverage-ignore$",
      "^//\\s*deno-fmt-ignore",
      "^//\\s*prettier-ignore",
      "^/\\*\\s*Stryker\\s+disable\\b",
      "^//\\s*Stryker\\s+restore\\b",
      "^#\\s*trivy:ignore:AVD-1234$",
      "^#\\s*trivy\\:ignore\\:AVD-1234$",
      "^#\\s*biome\\-ignore\\b",
      "^//\\s*[b]iome[-]ignore\\b",
      "^#\\s*credo:disable-for-next-line$",
      "^#\\s*sobelow_skip",
      "^#\\s*coveralls-ignore",
      "^#\\s*noqa:\\s*F401$",
      "^#\\s*[n]oqa\\b",
      "^#\\s*flake8:\\s*noqa$",
      "^#\\s*ruff:\\s*noqa$",
      "^#\\s*ruff:\\s*ignore\\b",
      "^#\\s*ruff:\\s*disable\\b",
      "^#\\s*[r]uff:\\s*ignore\\b",
      "^#\\s*ruff[\\:]\\s*disable\\b",
      "^#\\s*type:\\s*ignore",
      "^#\\s*pyright:\\s*ignore",
      "^#\\s*pylint:\\s*disable",
      "^#\\s*pragma:\\s*no\\s+cover",
      "^#\\s*pragma:[ \\t\\s]*no[\\s]+cover$",
      "^#\\s*pragma:\\s*no\\s+mutate",
      "^#\\s*nosec\\b",
      "^#\\s*fmt:\\s*off$",
      "^#\\s*fmt:\\s*skip$",
      "^#\\s*isort:\\s*skip$",
      "^//\\s*ReSharper\\s+disable",
      "^//\\s*csharpier-ignore$",
      "^//\\s*NOSONAR$",
      "^\\{-\\s*HLINT\\s+ignore",
      "^\\{-#\\s*HLINT\\s+ignore",
      "^\\{-\\s*ORMOLU_DISABLE",
      "^\\{-\\s*FOURMOLU_DISABLE",
      "^//",
      "^/\\*",
      "^#",
      "^\\{-",
    ];
    for (const pattern of forbiddenPatterns) {
      const allowTrailingText = !pattern.endsWith("$");
      expect(
        () =>
          parseCommentBaseline(
            JSON.stringify({
              version: 1,
              exclude: [],
              directives: [{ language: "yaml", pattern, position: "any", allowTrailingText, reason: "test" }],
              counts: {},
            }),
          ),
        pattern,
      ).toThrow();
    }

    expect(() =>
      parseCommentBaseline(
        JSON.stringify({
          version: 1,
          exclude: [],
          directives: [
            {
              language: "typescript",
              pattern: "^//\\s*@\\S+",
              position: "any",
              allowTrailingText: false,
              reason: "overly broad at-tag",
            },
          ],
          counts: {},
        }),
      ),
    ).toThrow("would admit an inline suppression");
  });
});

describe("validateCommentBaselineChange", () => {
  type BaselineChange = {
    beforeText: string | undefined;
    afterText: string | undefined;
    prKind: "spec" | "ticket";
    renamedPaths: Map<string, string>;
  };

  async function validate(change: BaselineChange): Promise<{ ok: boolean; errors: string[] }> {
    const { validateCommentBaselineChange } = await import("../src/gates/commentBaselines.ts");
    expect(validateCommentBaselineChange).toBeTypeOf("function");
    return validateCommentBaselineChange(change);
  }

  test("accepts an unchanged ticket baseline as ok", async () => {
    const text = baseline({ counts: { "src/app.ts": 2 } });
    expect(await validate({ beforeText: text, afterText: text, prKind: "ticket", renamedPaths: new Map() })).toEqual({
      ok: true,
      errors: [],
    });
  });

  test("accepts a spec-kind deletion of the baseline file as ok", async () => {
    expect(
      await validate({ beforeText: baseline(), afterText: undefined, prKind: "spec", renamedPaths: new Map() }),
    ).toEqual({ ok: true, errors: [] });
  });

  test("accepts no baseline on either side as ok for a ticket", async () => {
    expect(
      await validate({ beforeText: undefined, afterText: undefined, prKind: "ticket", renamedPaths: new Map() }),
    ).toEqual({ ok: true, errors: [] });
  });

  test("refuses a ticket deletion of the baseline file as not ok, naming the change", async () => {
    const res = await validate({
      beforeText: baseline(),
      afterText: undefined,
      prKind: "ticket",
      renamedPaths: new Map(),
    });
    expect(res.ok).toBe(false);
    expect(res.errors[0]).toContain("deleted");
  });

  test("refuses a malformed base or proposed baseline as not ok", async () => {
    const badBase = await validate({ beforeText: "{", afterText: baseline(), prKind: "spec", renamedPaths: new Map() });
    expect(badBase.ok).toBe(false);
    expect(badBase.errors[0]).toContain("Base comment baseline invalid");
    const badAfter = await validate({
      beforeText: baseline(),
      afterText: "{",
      prKind: "spec",
      renamedPaths: new Map(),
    });
    expect(badAfter.ok).toBe(false);
    expect(badAfter.errors[0]).toContain("Proposed comment baseline invalid");
  });

  test("refuses a ticket creation of the baseline file as not ok", async () => {
    const res = await validate({
      beforeText: undefined,
      afterText: baseline(),
      prKind: "ticket",
      renamedPaths: new Map(),
    });
    expect(res.ok).toBe(false);
    expect(res.errors[0]).toContain("added");
  });

  test("reports a moved baseline as ok when its count holds and not ok when a copy keeps the old path", async () => {
    const renamedPaths = new Map([["src/old.ts", "src/new.ts"]]);
    const moved = await validate({
      beforeText: baseline({ counts: { "src/old.ts": 2 } }),
      afterText: baseline({ counts: { "src/new.ts": 2 } }),
      prKind: "ticket",
      renamedPaths,
    });
    expect(moved).toEqual({ ok: true, errors: [] });
    const copied = await validate({
      beforeText: baseline({ counts: { "src/old.ts": 2 } }),
      afterText: baseline({ counts: { "src/old.ts": 2, "src/new.ts": 2 } }),
      prKind: "ticket",
      renamedPaths,
    });
    expect(copied.ok).toBe(false);
    expect(copied.errors[0]).toContain('"src/new.ts"');
  });

  test("reports a spec-kind add without a decision as not ok and with one as ok", async () => {
    const uncited = await validate({
      beforeText: baseline(),
      afterText: baseline({ counts: { "src/app.ts": 1 } }),
      prKind: "spec",
      renamedPaths: new Map(),
    });
    expect(uncited.ok).toBe(false);
    expect(uncited.errors[0]).toContain("decision citation");
    const cited = await validate({
      beforeText: baseline(),
      afterText: baseline({ decision: "ADR-0021#1", counts: { "src/app.ts": 1 } }),
      prKind: "spec",
      renamedPaths: new Map(),
    });
    expect(cited).toEqual({ ok: true, errors: [] });
  });
});

describe("serializeCommentBaseline", () => {
  test("keeps the decision, inline exclude list and directives and writes positive counts in path order", () => {
    const parsed = parseCommentBaseline(
      baseline({
        decision: "docs/adr/0001-comment-policy.md",
        exclude: ["gen/**"],
        directives: [
          { language: "typescript", pattern: "^///", position: "top", allowTrailingText: false, reason: "r" },
        ],
        counts: { "b.ts": 2 },
      }),
    );
    expect(serializeCommentBaseline(parsed, { "z.yaml": 3, "a.ts": 1, "zero.json": 0 })).toBe(
      [
        "{",
        '  "version": 1,',
        '  "decision": "docs/adr/0001-comment-policy.md",',
        '  "exclude": ["gen/**"],',
        '  "directives": [',
        "    {",
        '      "language": "typescript",',
        '      "pattern": "^///",',
        '      "position": "top",',
        '      "allowTrailingText": false,',
        '      "reason": "r"',
        "    }",
        "  ],",
        '  "counts": {',
        '    "a.ts": 1,',
        '    "z.yaml": 3',
        "  }",
        "}",
        "",
      ].join("\n"),
    );
  });

  test("keeps exclude on one line when the formatted property fits within 120 columns", () => {
    const fitsAt120 = ["a".repeat(50), "b".repeat(48)];
    const inlineOut = serializeCommentBaseline(parseCommentBaseline(baseline({ exclude: fitsAt120 })), {});
    expect(inlineOut).toBe(
      [
        "{",
        '  "version": 1,',
        `  "exclude": ["${"a".repeat(50)}", "${"b".repeat(48)}"],`,
        '  "directives": [],',
        '  "counts": {}',
        "}",
        "",
      ].join("\n"),
    );
  });

  test("wraps exclude across lines when the formatted property exceeds 120 columns", () => {
    const wrapsAt121 = ["a".repeat(50), "b".repeat(49)];
    const wrappedOut = serializeCommentBaseline(parseCommentBaseline(baseline({ exclude: wrapsAt121 })), {});
    expect(wrappedOut).toBe(
      [
        "{",
        '  "version": 1,',
        '  "exclude": [',
        `    "${"a".repeat(50)}",`,
        `    "${"b".repeat(49)}"`,
        "  ],",
        '  "directives": [],',
        '  "counts": {}',
        "}",
        "",
      ].join("\n"),
    );
  });

  test("omits the decision field when the baseline has none", () => {
    const out = serializeCommentBaseline(parseCommentBaseline(baseline()), { "a.ts": 1 });
    expect(Object.hasOwn(JSON.parse(out), "decision")).toBe(false);
    expect(parseCommentBaseline(out).counts).toEqual({ "a.ts": 1 });
  });
});
