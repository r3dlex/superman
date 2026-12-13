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
    expect(parsed).toEqual({ exclude: [] });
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
