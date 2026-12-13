import { describe, expect, test } from "vitest";
import {
  isRepoRelativePath,
  matchesAnyExclude,
  matchesExcludePattern,
  parseCommentBaseline,
} from "../src/gates/commentBaselines.ts";

function baseline(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({ version: 1, exclude: [], directives: [], counts: {}, ...overrides });
}

describe("parseCommentBaseline", () => {
  test("returns the exclude patterns of a well-formed baseline in their declared order", () => {
    expect(parseCommentBaseline(baseline({ exclude: ["pnpm-lock.yaml", "fixtures/**", "a/*.json"] }))).toEqual({
      exclude: ["pnpm-lock.yaml", "fixtures/**", "a/*.json"],
      directives: [],
    });
  });

  test("accepts a decision, directives and counts in the shape the Archgate rule reads", () => {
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
