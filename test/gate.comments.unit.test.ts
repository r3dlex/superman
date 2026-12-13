import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import {
  isRepoRelativePath,
  matchesAnyExclude,
  matchesExcludePattern,
  parseCommentBaseline,
} from "../src/gates/commentBaselines.ts";
import { evaluateCommentSnapshot, evaluatePreCommitComments } from "../src/gates/commentGate.ts";
import { scanJsonComments, scanYamlComments } from "../src/gates/commentScanner.ts";
import { validateStagePolicy } from "../src/gates/qualityPolicy.ts";
import { gitIn } from "./support/affectedEnv.ts";
import { nodeHost, responderHost } from "./support/execHost.ts";

type ScannedEntry = { line: number; column: number; text: string };

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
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

describe("commentScanner YAML and JSON/JSONC edge cases", () => {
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

  test("rejects unreconcilable YAML constructs", () => {
    const badYamls = [
      'key: "unterminated',
      "key: 'unterminated",
      "key: & ",
      "key: !<unclosed",
      "key: |0\n  text\n",
      "key: |#nospace\n  text\n",
      "key: | unexpected\n  text\n",
      "key: [1, 2\n",
      "key: [1, 2}\n",
      "key: |\n    \n  text\n",
      "key: |\n  \n     \n  text\n",
      "key: |\n    \n  \n  text\n",
    ];
    for (const input of badYamls) {
      expect(() => scanYamlComments(input), input).toThrow();
    }
  });

  test("scans JSON/JSONC comments across all line endings and syntax forms", () => {
    const jsonc = [
      "\uFEFF{",
      "  // line comment on line 2",
      '  "escaped": "a\\"b\\\\c\\/\\b\\f\\n\\r\\t\\u0041",',
      "  /* multi",
      "     block */",
      '  "arr": [true, false, null, -12.5e+2, [], {},],',
      "} // end",
    ].join("\r\n");
    const comments = scanJsonComments(jsonc);
    expect(comments.map((entry: ScannedEntry) => ({ line: entry.line, column: entry.column }))).toEqual([
      { line: 2, column: 3 },
      { line: 4, column: 3 },
      { line: 7, column: 3 },
    ]);

    expect(
      scanJsonComments('{\r// cr line\r/* a\u2028b\u2029c */\r"a":1 // after block\r}').map(
        (entry: ScannedEntry) => entry.line,
      ),
    ).toEqual([2, 3, 6]);
    expect(scanJsonComments("[]")).toEqual([]);
    expect(scanJsonComments("{}")).toEqual([]);
  });

  test("rejects unreconcilable JSON/JSONC constructs", () => {
    const badJsons = [
      "",
      '{"a": "unterminated',
      '{"a": "unterminated\\',
      '{"a": "bad\\q"}',
      '{"a": "bad\\u123x"}',
      '{"a": "raw\nline"}',
      "{ /* unterminated",
      "{'a': 1}",
      '{"a" 1}',
      '{"a": 1 "b": 2}',
      "[1 2]",
      "{} extra",
      "undefined",
    ];
    for (const input of badJsons) {
      expect(() => scanJsonComments(input), input).toThrow();
    }
  });
});

describe("commentGate snapshot and pre-commit error paths and closed gate-id validation", () => {
  test("evaluateCommentSnapshot handles missing tracked file, directory entry, symlink escape, and non-regular files", () => {
    const root = mkdtempSync(join(tmpdir(), "superman-g13-unit-"));
    const outside = mkdtempSync(join(tmpdir(), "superman-g13-out-"));
    tempDirs.push(root, outside);
    writeFileSync(
      join(root, ".superman-baseline.json"),
      JSON.stringify({ version: 1, exclude: [], directives: [], counts: {} }),
    );
    mkdirSync(join(root, "dir.yaml"));
    writeFileSync(join(root, "ok.yaml"), "a: 1\n");
    symlinkSync("ok.yaml", join(root, "link.yaml"));
    writeFileSync(join(outside, "secret.yaml"), "a: 1\n");
    symlinkSync(outside, join(root, "escape"));

    const missingRes = evaluateCommentSnapshot({
      commentsConfig: { enabled: true, baseline: ".superman-baseline.json" },
      scanRoot: root,
      trackedFiles: [
        ".superman-baseline.json",
        "ok.yaml",
        "link.yaml",
        "missing.yaml",
        "dir.yaml",
        "escape/secret.yaml",
      ],
    });
    expect(missingRes.status).toBe("fail");
    expect(missingRes.reason).toContain("missing file missing.yaml");
    expect(missingRes.reason).toContain("non-regular file dir.yaml");
    expect(missingRes.reason).toContain("path escapes scan root: escape/secret.yaml");
    expect(missingRes.reason).not.toContain("link.yaml");

    const untrackedBaseline = evaluateCommentSnapshot({
      commentsConfig: { enabled: true, baseline: ".superman-baseline.json" },
      scanRoot: root,
      trackedFiles: ["ok.yaml"],
    });
    expect(untrackedBaseline.status).toBe("fail");
    expect(untrackedBaseline.reason).toContain("missing or unreadable comment baseline file");

    const symlinkBaseline = evaluateCommentSnapshot({
      commentsConfig: { enabled: true, baseline: ".superman-baseline.json" },
      scanRoot: root,
      trackedFiles: [".superman-baseline.json", "ok.yaml"],
      trackedModes: new Map([
        [".superman-baseline.json", "120000"],
        ["ok.yaml", "100644"],
      ]),
    });
    expect(symlinkBaseline.status).toBe("fail");
    expect(symlinkBaseline.reason).toContain("missing or unreadable comment baseline file");

    writeFileSync(
      join(root, ".superman-empty.json"),
      JSON.stringify({ version: 1, exclude: [".superman-empty.json"], directives: [], counts: {} }),
    );
    const zeroScanned = evaluateCommentSnapshot({
      commentsConfig: { enabled: true, baseline: ".superman-empty.json" },
      scanRoot: root,
      trackedFiles: [".superman-empty.json", "ghost-link.json"],
      trackedModes: new Map([
        [".superman-empty.json", "100644"],
        ["ghost-link.json", "120000"],
      ]),
    });
    expect(zeroScanned).toMatchObject({
      gate: "G13",
      status: "pass",
      metrics: { scannedFiles: 0, excludedFiles: 1, proseComments: 0 },
    });
  });

  test("evaluatePreCommitComments handles invalid baseline path, missing baseline, non-target files, deleted entries, symlinks, and read failures", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "superman-g13-pre-"));
    tempDirs.push(cwd);
    gitIn(cwd, "init", "-b", "main");
    mkdirSync(join(cwd, ".superman"), { recursive: true });
    writeFileSync(
      join(cwd, ".superman/comment-baselines.json"),
      JSON.stringify({ version: 1, exclude: [], directives: [], counts: {} }),
    );
    writeFileSync(join(cwd, "a.yaml"), "ok: true\n");
    writeFileSync(join(cwd, "notes.md"), "# notes\n");
    symlinkSync("a.yaml", join(cwd, "link.yaml"));
    gitIn(cwd, "add", ".superman/comment-baselines.json", "a.yaml", "notes.md", "link.yaml");

    const invalidPath = await evaluatePreCommitComments({
      root: cwd,
      commentsConfig: { enabled: true, baseline: "../bad.json" },
      entries: [],
      gitTarget: { host: nodeHost() },
    });
    expect(invalidPath.status).toBe("fail");
    expect(invalidPath.reason).toContain("invalid comment baseline path");

    const missingBaseline = await evaluatePreCommitComments({
      root: cwd,
      commentsConfig: { enabled: true, baseline: ".superman/missing.json" },
      entries: [{ status: "A", path: "a.yaml" }],
      gitTarget: { host: nodeHost() },
    });
    expect(missingBaseline.status).toBe("fail");
    expect(missingBaseline.reason).toContain("missing or unreadable comment baseline file");

    const nonTargetOnly = await evaluatePreCommitComments({
      root: cwd,
      commentsConfig: { enabled: true },
      entries: [{ status: "A", path: "notes.md" }],
      gitTarget: { host: nodeHost() },
    });
    expect(nonTargetOnly.status).toBe("n/a");

    const skipDeletedAndSymlink = await evaluatePreCommitComments({
      root: cwd,
      commentsConfig: { enabled: true },
      entries: [
        { status: "D", path: "removed.yaml" },
        { status: "A", path: "link.yaml" },
        { status: "A", path: "ghost.yaml" },
      ],
      gitTarget: { host: nodeHost() },
    });
    expect(skipDeletedAndSymlink.status).toBe("fail");
    expect(skipDeletedAndSymlink.reason).toContain("ghost.yaml");

    const { host: unreadableBlobHost } = responderHost([
      [
        (call) =>
          call.program === "git" &&
          call.args[0] === "ls-files" &&
          call.args.includes(".superman/comment-baselines.json"),
        { status: 0, stdout: "100644 deadbeef 0\t.superman/comment-baselines.json\0" },
      ],
      [
        (call) =>
          call.program === "git" && call.args[0] === "show" && call.args[1] === ":.superman/comment-baselines.json",
        { status: 0, stdout: '{"version":1,"exclude":[],"directives":[],"counts":{}}' },
      ],
      [
        (call) => call.program === "git" && call.args[0] === "ls-files" && call.args.includes("a.yaml"),
        { status: 0, stdout: "100644 deadbeef 0\ta.yaml\0" },
      ],
      [
        (call) => call.program === "git" && call.args[0] === "show" && call.args[1] === ":a.yaml",
        { status: 128, stderr: "corrupt object" },
      ],
    ]);
    const corruptBlob = await evaluatePreCommitComments({
      root: cwd,
      commentsConfig: { enabled: true },
      entries: [{ status: "A", path: "a.yaml" }],
      gitTarget: { host: unreadableBlobHost },
    });
    expect(corruptBlob.status).toBe("fail");
    expect(corruptBlob.reason).toContain("cannot read staged blob: a.yaml");
  });

  test("validateStagePolicy accepts G13 and rejects G14", () => {
    const fullGates = ["G1", "G2", "G3", "G4", "G5", "G6", "G7", "G8", "G9", "G10", "G11", "G13"];
    const valid = validateStagePolicy({
      "pre-commit": { feedback: "partial", scope: "staged", gates: ["G1", "G13"] },
      "pre-pr": { feedback: "full", scope: "full", gates: fullGates },
      ci: { feedback: "full", scope: "full", gates: fullGates },
      nightly: { feedback: "full", scope: "full", gates: fullGates },
    });
    expect(valid).toEqual({ ok: true, errors: [] });

    const invalid = validateStagePolicy({
      "pre-commit": { feedback: "partial", scope: "staged", gates: ["G1", "G14"] },
      "pre-pr": { feedback: "full", scope: "full", gates: fullGates },
      ci: { feedback: "full", scope: "full", gates: fullGates },
      nightly: { feedback: "full", scope: "full", gates: fullGates },
    });
    expect(invalid.ok).toBe(false);
    expect(invalid.errors.join("\n")).toContain("invalid gate id G14");
  });
});
