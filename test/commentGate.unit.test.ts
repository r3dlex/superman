import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";
import type { CommentsGateConfig } from "../src/config.ts";
import {
  evaluateCommentSnapshot,
  evaluateCommentTree,
  evaluatePreCommitComments,
  isCommentGateEnabled,
  recordCommentSnapshot,
  resolveCommentBaselinePath,
} from "../src/gates/commentGate.ts";
import { type StageInventoryMap, validateStagePolicy } from "../src/gates/qualityPolicy.ts";
import type { StagedEntry } from "../src/git.ts";
import { responderHost } from "./support/execHost.ts";

vi.setConfig({ testTimeout: 180_000, hookTimeout: 180_000 });

const BASELINE = ".superman/comment-baselines.json";
const PY_CANARY = {
  path: "canary.py",
  content: "# canary\n",
  comments: [{ line: 1, column: 1, text: "# canary" }],
};
const BUILTIN_SOURCES = {
  typescript: { kind: "builtin" },
  javascript: { kind: "builtin" },
  yaml: { kind: "builtin" },
  json: { kind: "builtin" },
} as const;
const DESTINATIONS =
  "Move meaning to a name or type, a behavior test, GLOSSARY.md, a why ADR (docs/adr/), or a workaround ADR (.archgate/adrs/WRK-*.md)";
const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function baselineText(exclude: string[] = []): string {
  return JSON.stringify({ version: 1, exclude, directives: [], counts: {} });
}

function snapshotRoot(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), "superman-g13-snap-"));
  tempDirs.push(root);
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  }
  return root;
}

function regular(...paths: string[]): Map<string, string> {
  return new Map(paths.map((path) => [path, "100644"]));
}

async function snapshot(files: Record<string, string>, options: { exclude?: string[]; baseline?: string } = {}) {
  const all = { [BASELINE]: options.baseline ?? baselineText(options.exclude), ...files };
  return evaluateCommentSnapshot({
    commentsConfig: { enabled: true, sources: BUILTIN_SOURCES },
    scanRoot: snapshotRoot(all),
    trackedModes: regular(...Object.keys(all)),
  });
}

type StagedBlob = { mode: string; content?: string };

function stagedIndex(blobs: Record<string, StagedBlob>) {
  return responderHost([
    [
      (call) => call.program === "git" && call.args[0] === "ls-files" && blobs[call.args[4]] !== undefined,
      (call) => ({ status: 0, stdout: `${blobs[call.args[4]].mode} deadbeef 0\t${call.args[4]}\0` }),
    ],
    [
      (call) =>
        call.program === "git" && call.args[0] === "show" && blobs[call.args[1].slice(1)]?.content !== undefined,
      (call) => ({ status: 0, stdout: blobs[call.args[1].slice(1)].content as string }),
    ],
  ]).host;
}

function preCommit(blobs: Record<string, StagedBlob>, entries: StagedEntry[], baseline?: string) {
  return evaluatePreCommitComments({
    root: process.cwd(),
    commentsConfig: { enabled: true, sources: BUILTIN_SOURCES, ...(baseline ? { baseline } : {}) },
    entries,
    gitTarget: { host: stagedIndex(blobs) },
  });
}

describe("comment gate configuration", () => {
  test("is enabled only by an explicit enabled: true", () => {
    expect(isCommentGateEnabled(undefined)).toBe(false);
    expect(isCommentGateEnabled({ enabled: false })).toBe(false);
    expect(isCommentGateEnabled({ enabled: true })).toBe(true);
  });

  test("reads the baseline from the declared path or the default path", () => {
    expect(resolveCommentBaselinePath(undefined)).toBe(BASELINE);
    expect(resolveCommentBaselinePath({ enabled: true })).toBe(BASELINE);
    expect(resolveCommentBaselinePath({ enabled: true, baseline: "policy/b.json" })).toBe("policy/b.json");
  });

  test("validateStagePolicy accepts G13–G15, omits G14 and G15 from pre-commit, and rejects G16", () => {
    const fullGates = ["G1", "G2", "G3", "G4", "G5", "G6", "G7", "G8", "G9", "G10", "G11", "G13", "G14", "G15"];
    const stages = (preCommitGates: string[]): StageInventoryMap => ({
      "pre-commit": { feedback: "partial", scope: "staged", gates: preCommitGates },
      "pre-pr": { feedback: "full", scope: "full", gates: fullGates },
      ci: { feedback: "full", scope: "full", gates: fullGates },
      nightly: { feedback: "full", scope: "full", gates: fullGates },
    });
    expect(validateStagePolicy(stages(["G1", "G13"]))).toEqual({ ok: true, errors: [] });
    const g14OnPreCommit = validateStagePolicy(stages(["G1", "G14"]));
    expect(g14OnPreCommit.ok).toBe(false);
    expect(g14OnPreCommit.errors.join("\n")).toContain("G14 must be omitted from pre-commit");
    const g15OnPreCommit = validateStagePolicy(stages(["G1", "G15"]));
    expect(g15OnPreCommit.ok).toBe(false);
    expect(g15OnPreCommit.errors.join("\n")).toContain("G15 must be omitted from pre-commit");
    const invalid = validateStagePolicy(stages(["G1", "G16"]));
    expect(invalid.ok).toBe(false);
    expect(invalid.errors.join("\n")).toContain("invalid gate id G16");
  });
});

const commentsConfigWithSources = (sources: Record<string, unknown>): CommentsGateConfig =>
  ({ enabled: true, sources }) as unknown as CommentsGateConfig;

describe("evaluateCommentSnapshot", () => {
  test("refuses to run when the gate is not declared", async () => {
    expect(
      await evaluateCommentSnapshot({
        commentsConfig: { enabled: false },
        scanRoot: process.cwd(),
        trackedModes: new Map(),
      }),
    ).toEqual({
      gate: "G13",
      status: "fail",
      kind: "policy-refusal",
      reason: "G13: prose-comment gate is not declared in superman.config.json",
    });
  });

  test("refuses a baseline path outside the repository", async () => {
    expect(
      await evaluateCommentSnapshot({
        commentsConfig: { enabled: true, sources: BUILTIN_SOURCES, baseline: "../b.json" },
        scanRoot: process.cwd(),
        trackedModes: new Map(),
      }),
    ).toEqual({
      gate: "G13",
      status: "fail",
      kind: "policy-refusal",
      reason: "G13: invalid comment baseline path: ../b.json",
      evidence: { baseline: "../b.json" },
    });
  });

  test("names each prose comment with its file, line, column and destinations", async () => {
    const result = await snapshot({
      "a.yaml": "a: 1 # one\nb: 2\n# two\n",
      "B.YML": "# upper\n",
      "c.json": '{\n  "a": 1 // three\n}\n',
      "d.jsonc": "/* four */ {}\n",
      "notes.md": "# heading\n",
      "e.yaml.md": "# heading\n",
      "f.json.bak": "// x\n",
    });
    expect(result).toEqual({
      gate: "G13",
      status: "fail",
      kind: "policy-refusal",
      reason: [
        `G13: a.yaml:1: prose comment (baseline 0). ${DESTINATIONS}`,
        `G13: a.yaml:3: prose comment (baseline 0). ${DESTINATIONS}`,
        `G13: B.YML:1: prose comment (baseline 0). ${DESTINATIONS}`,
        `G13: c.json:2: prose comment (baseline 0). ${DESTINATIONS}`,
        `G13: d.jsonc:1: prose comment (baseline 0). ${DESTINATIONS}`,
      ].join("\n"),
      metrics: { scannedFiles: 5, excludedFiles: 0, proseComments: 5, failures: 5 },
      evidence: {
        baseline: BASELINE,
        sources: [
          { language: "json", source: "builtin" },
          { language: "yaml", source: "builtin" },
        ],
        findings: [
          { file: "a.yaml", line: 1, column: 6, message: `G13: a.yaml:1: prose comment (baseline 0). ${DESTINATIONS}` },
          { file: "a.yaml", line: 3, column: 1, message: `G13: a.yaml:3: prose comment (baseline 0). ${DESTINATIONS}` },
          { file: "B.YML", line: 1, column: 1, message: `G13: B.YML:1: prose comment (baseline 0). ${DESTINATIONS}` },
          {
            file: "c.json",
            line: 2,
            column: 10,
            message: `G13: c.json:2: prose comment (baseline 0). ${DESTINATIONS}`,
          },
          {
            file: "d.jsonc",
            line: 1,
            column: 1,
            message: `G13: d.jsonc:1: prose comment (baseline 0). ${DESTINATIONS}`,
          },
        ],
      },
    });
  });

  test("scans YAML as YAML and JSON as JSON", async () => {
    expect((await snapshot({ "a.yaml": "a: 'x' # c\n", "b.json": '{"a": "# not yaml"}\n' })).metrics).toEqual({
      scannedFiles: 3,
      excludedFiles: 0,
      proseComments: 1,
      failures: 1,
    });
  });

  test("fails and names a file the scanner cannot reconcile, counting no prose comment for it", async () => {
    const result = await snapshot({ "a.yaml": "a: 'open\n", "b.json": "{ /* open\n", "c.yaml": "c: 1 # c\n" });
    expect(result.reason).toBe(
      [
        "G13: a.yaml: cannot reconcile YAML source: Unterminated YAML quoted scalar",
        "G13: b.json: cannot reconcile JSON source: Invalid JSON syntax",
        `G13: c.yaml:1: prose comment (baseline 0). ${DESTINATIONS}`,
      ].join("\n"),
    );
    expect(result.metrics).toEqual({ scannedFiles: 4, excludedFiles: 0, proseComments: 1, failures: 3 });
  });

  test("passes with zero prose comments and counts excluded files without reading them", async () => {
    expect(await snapshot({ "gen/a.yaml": "a: 'open\n", "ok.yaml": "a: 1\n" }, { exclude: ["gen/**"] })).toEqual({
      gate: "G13",
      status: "pass",
      metrics: { scannedFiles: 2, excludedFiles: 1, proseComments: 0 },
      evidence: {
        baseline: BASELINE,
        sources: [
          { language: "json", source: "builtin" },
          { language: "yaml", source: "builtin" },
        ],
      },
    });
  });

  test("passes when every in-scope file is excluded", async () => {
    expect(await snapshot({}, { exclude: [BASELINE] })).toEqual({
      gate: "G13",
      status: "pass",
      metrics: { scannedFiles: 0, excludedFiles: 1, proseComments: 0 },
      evidence: { baseline: BASELINE, sources: [] },
    });
  });

  test("fails on a malformed baseline and on a baseline that is not tracked as a regular file", async () => {
    expect(await snapshot({ "a.yaml": "a: 1\n" }, { baseline: '{"version":2}' })).toEqual({
      gate: "G13",
      status: "fail",
      kind: "policy-refusal",
      reason: `G13: malformed comment baseline file ${BASELINE}: Baseline \`version\` must be 1`,
      evidence: { baseline: BASELINE },
    });
    const root = snapshotRoot({ [BASELINE]: baselineText() });
    const missing = {
      gate: "G13",
      status: "fail",
      kind: "policy-refusal",
      reason: `G13: missing or unreadable comment baseline file: ${BASELINE}`,
      evidence: { baseline: BASELINE },
    };
    expect(
      await evaluateCommentSnapshot({
        commentsConfig: { enabled: true, sources: BUILTIN_SOURCES },
        scanRoot: root,
        trackedModes: new Map(),
      }),
    ).toEqual(missing);
    expect(
      await evaluateCommentSnapshot({
        commentsConfig: { enabled: true, sources: BUILTIN_SOURCES },
        scanRoot: root,
        trackedModes: new Map([[BASELINE, "120000"]]),
      }),
    ).toEqual(missing);
    rmSync(join(root, BASELINE));
    expect(
      await evaluateCommentSnapshot({
        commentsConfig: { enabled: true, sources: BUILTIN_SOURCES },
        scanRoot: root,
        trackedModes: regular(BASELINE),
      }),
    ).toEqual(missing);
  });

  test("evaluateCommentSnapshot refuses an in-scope tracked symlink without marking its language held", async () => {
    const root = snapshotRoot({ [BASELINE]: baselineText() });
    symlinkSync("dangling.py", join(root, "link.py"));
    expect(
      await evaluateCommentSnapshot({
        commentsConfig: { enabled: true, sources: BUILTIN_SOURCES },
        scanRoot: root,
        trackedModes: new Map([
          [BASELINE, "100644"],
          ["link.py", "120000"],
        ]),
      }),
    ).toMatchObject({
      status: "fail",
      kind: "policy-refusal",
      reason: "G13: link.py: tracked symlink is not allowed inside G13 scope",
      evidence: { sources: [{ language: "json", source: "builtin" }] },
    });
  });

  test("a JSONC directive matches only JSONC files", async () => {
    const baseline = JSON.stringify({
      version: 1,
      exclude: [],
      directives: [
        {
          language: "jsonc",
          pattern: "^//\\s*SCHEMA$",
          position: "top",
          allowTrailingText: false,
          reason: "schema header",
        },
      ],
      counts: {},
    });
    expect(await snapshot({ "a.jsonc": '// SCHEMA\n{"a": 1}\n' }, { baseline })).toMatchObject({
      status: "pass",
      metrics: { proseComments: 0 },
    });
    expect(await snapshot({ "b.json": '// SCHEMA\n{"a": 1}\n' }, { baseline })).toMatchObject({
      status: "fail",
      metrics: { proseComments: 1 },
    });
  });

  test("a builtin language declared n/a is not scanned and is named with its reason", async () => {
    const root = snapshotRoot({ [BASELINE]: baselineText(), "a.yaml": "# prose\n" });
    expect(
      await evaluateCommentSnapshot({
        commentsConfig: {
          enabled: true,
          sources: { json: { kind: "builtin" }, yaml: { status: "n/a", reason: "yaml policy is owned elsewhere" } },
        },
        scanRoot: root,
        trackedModes: regular(BASELINE, "a.yaml"),
      }),
    ).toMatchObject({
      status: "pass",
      metrics: { scannedFiles: 1, proseComments: 0 },
      evidence: {
        sources: [
          { language: "json", source: "builtin" },
          { language: "yaml", source: "n/a", reason: "yaml policy is owned elsewhere" },
        ],
      },
    });
  });

  test("refuses a builtin source for a language with no builtin scanner and an external source for a builtin language", async () => {
    const externalLanguageRoot = snapshotRoot({ [BASELINE]: baselineText(), "a.py": "# x\n" });
    expect(
      await evaluateCommentSnapshot({
        commentsConfig: { enabled: true, sources: { python: { kind: "builtin" } } },
        scanRoot: externalLanguageRoot,
        trackedModes: regular(BASELINE, "a.py"),
      }),
    ).toMatchObject({
      status: "fail",
      reason: expect.stringContaining('language "python" declares the builtin source'),
    });
    const builtinLanguageRoot = snapshotRoot({ [BASELINE]: baselineText(), "a.yaml": "ok: true\n" });
    expect(
      await evaluateCommentSnapshot({
        commentsConfig: commentsConfigWithSources({
          yaml: {
            kind: "external",
            command: ["comment-source"],
            canary: {
              path: "canary.yaml",
              content: "# canary\n",
              comments: [{ line: 1, column: 1, text: "# canary" }],
            },
          },
        }),
        scanRoot: builtinLanguageRoot,
        trackedModes: regular(BASELINE, "a.yaml"),
      }),
    ).toMatchObject({
      status: "fail",
      reason: expect.stringContaining("cannot declare an external source"),
    });
  });

  test("evaluateCommentSnapshot refuses tracked symlinks, skips gitlinks, and fails closed on missing, non-regular or escaping files", async () => {
    const outside = snapshotRoot({ "secret.yaml": "a: 1 # outside\n" });
    const root = snapshotRoot({ [BASELINE]: baselineText(), "ok.yaml": "a: 1\n", "sub.yaml": "a: 1 # c\n" });
    mkdirSync(join(root, "dir.yaml"));
    symlinkSync("ok.yaml", join(root, "link.yaml"));
    symlinkSync(outside, join(root, "escape"));
    symlinkSync("ok.yaml", join(root, "swapped.yaml"));
    const result = await evaluateCommentSnapshot({
      commentsConfig: { enabled: true, sources: BUILTIN_SOURCES },
      scanRoot: root,
      trackedModes: new Map([
        [BASELINE, "100644"],
        ["ok.yaml", "100755"],
        ["link.yaml", "120000"],
        ["missing.yaml", "100644"],
        ["dir.yaml", "100644"],
        ["escape/secret.yaml", "100644"],
        ["swapped.yaml", "100644"],
        ["sub.yaml", "160000"],
      ]),
    });
    expect(result.reason).toBe(
      [
        "G13: link.yaml: tracked symlink is not allowed inside G13 scope",
        "G13: missing.yaml: cannot read tracked file (missing file missing.yaml)",
        "G13: dir.yaml: cannot read tracked file (non-regular file dir.yaml)",
        "G13: escape/secret.yaml: cannot read tracked file (path escapes scan root: escape/secret.yaml)",
        "G13: swapped.yaml: cannot read tracked file (non-regular file swapped.yaml)",
      ].join("\n"),
    );
    expect(result.metrics).toEqual({ scannedFiles: 2, excludedFiles: 0, proseComments: 0, failures: 5 });
  });
});

describe("evaluateCommentTree", () => {
  function treeHost(stdout: string | undefined) {
    return responderHost([
      [
        (call) => call.program === "git" && call.args.join(" ") === "ls-tree -r -z abc123",
        stdout === undefined ? { status: 128, stderr: "bad revision" } : { status: 0, stdout },
      ],
    ]).host;
  }

  test("evaluateCommentTree judges regular files and refuses tracked symlinks", async () => {
    const scanRoot = snapshotRoot({ [BASELINE]: baselineText(), "a.yaml": "a: 1 # c\n", "link.yaml": "# link text\n" });
    const result = await evaluateCommentTree({
      commentsConfig: { enabled: true, sources: BUILTIN_SOURCES },
      root: scanRoot,
      scanRoot,
      sha: "abc123",
      gitTarget: {
        host: treeHost(
          [`100644 blob aa\t${BASELINE}`, "100644 blob bb\ta.yaml", "120000 blob cc\tlink.yaml", ""].join("\0"),
        ),
      },
    });
    expect(result.reason).toBe(
      [
        `G13: a.yaml:1: prose comment (baseline 0). ${DESTINATIONS}`,
        "G13: link.yaml: tracked symlink is not allowed inside G13 scope",
      ].join("\n"),
    );
    expect(result.metrics).toEqual({ scannedFiles: 2, excludedFiles: 0, proseComments: 1, failures: 2 });
  });

  test("fails closed when a declared external language's tracked file is missing from the scan root", async () => {
    const scanRoot = snapshotRoot({ [BASELINE]: baselineText() });
    const result = await evaluateCommentTree({
      commentsConfig: commentsConfigWithSources({
        json: { kind: "builtin" },
        python: {
          kind: "external",
          command: ["comment-source"],
          canary: { path: "canary.py", content: "# canary\n", comments: [{ line: 1, column: 1, text: "# canary" }] },
        },
      }),
      root: scanRoot,
      scanRoot,
      sha: "abc123",
      gitTarget: {
        host: treeHost([`100644 blob aa\t${BASELINE}`, "100644 blob bb\ta.py", ""].join("\0")),
      },
    });
    expect(result).toMatchObject({
      status: "fail",
      reason: expect.stringContaining("cannot read tracked file (missing file a.py)"),
      evidence: {
        sources: [
          { language: "json", source: "builtin" },
          { language: "python", source: "external", command: ["comment-source"] },
        ],
      },
    });
  });

  test("fails when the evaluated tree cannot be listed", async () => {
    expect(
      await evaluateCommentTree({
        commentsConfig: { enabled: true, sources: BUILTIN_SOURCES },
        root: process.cwd(),
        scanRoot: process.cwd(),
        sha: "abc123",
        gitTarget: { host: treeHost(undefined) },
      }),
    ).toEqual({
      gate: "G13",
      status: "fail",
      kind: "failed-command",
      reason: "G13: cannot list the tracked files of abc123",
    });
  });
});

describe("evaluatePreCommitComments", () => {
  const baseline = { mode: "100644", content: baselineText(["gen/**"]) };

  test("judges staged blobs and names their prose comments", async () => {
    const result = await preCommit(
      {
        [BASELINE]: baseline,
        "a.yaml": { mode: "100644", content: "a: 1 # c\n" },
        "b.json": { mode: "100755", content: "{}\n" },
        "gen/x.yaml": { mode: "100644", content: "# excluded\n" },
      },
      [
        { status: "M", path: "a.yaml" },
        { status: "A", path: "b.json" },
        { status: "A", path: "gen/x.yaml" },
        { status: "A", path: "notes.md" },
        { status: "D", path: "gone.yaml" },
      ],
    );
    expect(result).toEqual({
      gate: "G13",
      status: "fail",
      kind: "policy-refusal",
      reason: `G13: a.yaml:1: prose comment (baseline 0). ${DESTINATIONS}`,
      metrics: { scannedFiles: 2, excludedFiles: 1, proseComments: 1, failures: 1 },
      evidence: {
        baseline: BASELINE,
        sources: [
          { language: "json", source: "builtin" },
          { language: "yaml", source: "builtin" },
        ],
        findings: [
          { file: "a.yaml", line: 1, column: 6, message: `G13: a.yaml:1: prose comment (baseline 0). ${DESTINATIONS}` },
        ],
      },
    });
  });

  test("passes clean staged files and is n/a when no staged file is in scope", async () => {
    expect(
      await preCommit({ [BASELINE]: baseline, "a.yaml": { mode: "100644", content: "a: 1\n" } }, [
        { status: "A", path: "a.yaml" },
      ]),
    ).toEqual({
      gate: "G13",
      status: "pass",
      metrics: { scannedFiles: 1, excludedFiles: 0, proseComments: 0 },
      evidence: { baseline: BASELINE, sources: [{ language: "yaml", source: "builtin" }] },
    });
    expect(
      await preCommit({ [BASELINE]: baseline, "gen/a.yaml": { mode: "100644", content: "# c\n" } }, [
        { status: "A", path: "gen/a.yaml" },
        { status: "A", path: "link.yaml" },
        { status: "D", path: "gone.yaml" },
      ]),
    ).toMatchObject({ status: "fail", metrics: { scannedFiles: 0, excludedFiles: 1, failures: 1 } });
    expect(
      await preCommit({ [BASELINE]: baseline, "gen/a.yaml": { mode: "100644", content: "# c\n" } }, [
        { status: "A", path: "gen/a.yaml" },
        { status: "D", path: "gone.yaml" },
      ]),
    ).toEqual({
      gate: "G13",
      status: "n/a",
      reason: "no staged comment-scanned files in scope",
      metrics: { scannedFiles: 0, excludedFiles: 1, proseComments: 0 },
      evidence: { baseline: BASELINE, sources: [] },
    });
  });

  test("evaluatePreCommitComments refuses staged symlinks and fails closed on unstaged or unreadable blobs", async () => {
    const result = await preCommit(
      {
        [BASELINE]: baseline,
        "link.yaml": { mode: "120000", content: "# not read\n" },
        "broken.yaml": { mode: "100644" },
      },
      [
        { status: "A", path: "link.yaml" },
        { status: "A", path: "ghost.yaml" },
        { status: "A", path: "broken.yaml" },
      ],
    );
    expect(result.reason).toBe(
      [
        "G13: link.yaml: tracked symlink is not allowed inside G13 scope",
        "G13: ghost.yaml: cannot read staged file (not staged in index: ghost.yaml)",
        "G13: broken.yaml: cannot read staged file (cannot read staged blob: broken.yaml)",
      ].join("\n"),
    );
    expect(result.metrics).toEqual({ scannedFiles: 0, excludedFiles: 0, proseComments: 0, failures: 3 });
  });

  test("runs a declared external source over staged content and fails closed on a missing or symlinked staged file", async () => {
    const external = {
      python: { kind: "external" as const, command: ["comment-source"], canary: PY_CANARY },
    };
    const countsBaseline = JSON.stringify({ version: 1, exclude: [], directives: [], counts: { "a.py": 1 } });
    const sourceHost = responderHost([
      [
        () => true,
        (call) => {
          const paths = call.args.slice(call.args.indexOf("--") + 1);
          const comments = paths.flatMap((path) =>
            path === PY_CANARY.path
              ? PY_CANARY.comments.map((comment) => ({ path, ...comment }))
              : [{ path, line: 1, column: 1, text: "# one" }],
          );
          return { stdout: JSON.stringify({ version: 1, files: paths, comments }) };
        },
      ],
    ]).host;
    const runPreCommit = (blobs: Record<string, StagedBlob>) => {
      const options = {
        root: process.cwd(),
        commentsConfig: { enabled: true, sources: external },
        entries: [{ status: "A" as const, path: "a.py" }],
        gitTarget: { host: stagedIndex(blobs) },
        host: sourceHost,
      };
      return evaluatePreCommitComments(options);
    };

    expect(
      await runPreCommit({
        [BASELINE]: { mode: "100644", content: countsBaseline },
        "a.py": { mode: "100644", content: "# one\n" },
      }),
    ).toMatchObject({
      status: "pass",
      metrics: { scannedFiles: 1, proseComments: 1 },
      evidence: { sources: [{ language: "python", source: "external", command: ["comment-source"] }] },
    });
    expect(await runPreCommit({ [BASELINE]: { mode: "100644", content: countsBaseline } })).toMatchObject({
      status: "fail",
      reason: expect.stringContaining("cannot read staged file (not staged in index: a.py)"),
    });
    expect(
      await runPreCommit({
        [BASELINE]: { mode: "100644", content: countsBaseline },
        "a.py": { mode: "120000", content: "# one\n" },
      }),
    ).toMatchObject({
      status: "fail",
      kind: "policy-refusal",
      reason: "G13: a.py: tracked symlink is not allowed inside G13 scope",
      metrics: { scannedFiles: 0, proseComments: 0, failures: 1 },
    });
  });

  test("fails a staged file of a declared or undeclared external language and skips a builtin language declared n/a", async () => {
    const countsBaseline = JSON.stringify({ version: 1, exclude: [], directives: [], counts: {} });
    const blobs = {
      [BASELINE]: { mode: "100644", content: countsBaseline },
      "a.py": { mode: "100644", content: "# one\n" },
      "b.yaml": { mode: "100644", content: "# two\n" },
    };
    expect(
      await evaluatePreCommitComments({
        root: process.cwd(),
        commentsConfig: { enabled: true, sources: BUILTIN_SOURCES },
        entries: [
          { status: "A", path: "a.py" },
          { status: "A", path: "b.yaml" },
        ],
        gitTarget: { host: stagedIndex(blobs) },
      }),
    ).toMatchObject({
      status: "fail",
      reason: expect.stringContaining('language "python"'),
    });
    expect(
      await evaluatePreCommitComments({
        root: process.cwd(),
        commentsConfig: {
          enabled: true,
          sources: { ...BUILTIN_SOURCES, yaml: { status: "n/a", reason: "yaml policy is owned elsewhere" } },
        },
        entries: [{ status: "A", path: "b.yaml" }],
        gitTarget: { host: stagedIndex(blobs) },
      }),
    ).toMatchObject({
      status: "n/a",
      metrics: { scannedFiles: 0, proseComments: 0 },
      evidence: { sources: [{ language: "yaml", source: "n/a", reason: "yaml policy is owned elsewhere" }] },
    });
  });

  test("reads the staged baseline from the declared path and refuses a missing, symlinked or unsafe one", async () => {
    expect(
      await preCommit({ "p/b.json": baseline, "a.yaml": { mode: "100644", content: "a: 1\n" } }, [], "p/b.json"),
    ).toMatchObject({ status: "n/a", evidence: { baseline: "p/b.json" } });
    const missing = (path: string) => ({
      gate: "G13",
      status: "fail",
      kind: "policy-refusal",
      reason: `G13: missing or unreadable comment baseline file: ${path}`,
      evidence: { baseline: path },
    });
    expect(await preCommit({}, [{ status: "A", path: "a.yaml" }])).toEqual(missing(BASELINE));
    expect(await preCommit({ [BASELINE]: { mode: "120000", content: baselineText() } }, [])).toEqual(missing(BASELINE));
    expect(await preCommit({ [BASELINE]: { mode: "100644", content: "{" } }, [])).toMatchObject({
      status: "fail",
      reason: expect.stringContaining(`G13: malformed comment baseline file ${BASELINE}: `),
    });
    expect(await preCommit({}, [], "/abs.json")).toEqual({
      gate: "G13",
      status: "fail",
      kind: "policy-refusal",
      reason: "G13: invalid comment baseline path: /abs.json",
      evidence: { baseline: "/abs.json" },
    });
  });
});

type SnapshotRecordOptions = Parameters<typeof recordCommentSnapshot>[0];

function recordOptions(
  scanRoot: string,
  recordRoot: string,
  tracked: string[],
  overrides?: Partial<SnapshotRecordOptions>,
): SnapshotRecordOptions {
  return {
    commentsConfig: {
      enabled: true,
      sources: {
        typescript: { kind: "builtin" },
        javascript: { kind: "builtin" },
        yaml: { kind: "builtin" },
        json: { kind: "builtin" },
      },
    },
    scanRoot,
    recordRoot,
    trackedModes: regular(...tracked),
    ...overrides,
  };
}

describe("recordCommentSnapshot", () => {
  async function record(
    files: Record<string, string>,
    tracked: string[],
    baseline = baselineText(),
    overrides?: Partial<SnapshotRecordOptions>,
  ) {
    const root = snapshotRoot({ [BASELINE]: baseline, ...files });
    const result = await recordCommentSnapshot(recordOptions(root, root, tracked, overrides));
    return { root, result };
  }

  test("writes each in-scope file's measured count, dropping zero counts and entries no longer tracked", async () => {
    const { root, result } = await record(
      {
        "a.yaml": "a: 1 # one\n# two\n",
        "clean.json": '{"a": 1}\n',
        "gen/x.yaml": "# excluded\n",
      },
      [BASELINE, "a.yaml", "clean.json", "gen/x.yaml"],
      JSON.stringify({
        version: 1,
        decision: "docs/adr/0001-comment-policy.md",
        exclude: ["gen/**"],
        directives: [
          { language: "typescript", pattern: "^///", position: "top", allowTrailingText: false, reason: "r" },
        ],
        counts: { "gone.ts": 9 },
      }),
    );
    expect(result).toEqual({ code: 0 });
    expect(JSON.parse(readFileSync(join(root, BASELINE), "utf8"))).toEqual({
      version: 1,
      decision: "docs/adr/0001-comment-policy.md",
      exclude: ["gen/**"],
      directives: [{ language: "typescript", pattern: "^///", position: "top", allowTrailingText: false, reason: "r" }],
      counts: { "a.yaml": 2 },
    });
  });

  test("writes identical bytes for the same measurement", async () => {
    const root = snapshotRoot({ [BASELINE]: baselineText(), "b.ts": "// b\n", "a.ts": "// a\n" });
    const options = recordOptions(root, root, [BASELINE, "a.ts", "b.ts"]);
    expect(await recordCommentSnapshot(options)).toEqual({ code: 0 });
    const first = readFileSync(join(root, BASELINE), "utf8");
    expect(await recordCommentSnapshot(options)).toEqual({ code: 0 });
    expect(readFileSync(join(root, BASELINE), "utf8")).toBe(first);
  });

  test("exits 1 without writing when a source cannot be reconciled", async () => {
    const original = baselineText();
    const { root, result } = await record({ "broken.yaml": "a: 'open\n" }, [BASELINE, "broken.yaml"], original);
    expect(result.code).toBe(1);
    expect(result.code !== 0 && result.reason).toContain("broken.yaml");
    expect(readFileSync(join(root, BASELINE), "utf8")).toBe(original);
  });

  test("exits 2 without writing when a tracked file cannot be read from the snapshot", async () => {
    const original = baselineText();
    const { root, result } = await record({}, [BASELINE, "missing.yaml"], original);
    expect(result.code).toBe(2);
    expect(result.code !== 0 && result.reason).toContain("missing.yaml");
    expect(readFileSync(join(root, BASELINE), "utf8")).toBe(original);
  });

  test("exits 2 without writing when a tracked external-language file cannot be read from the snapshot", async () => {
    const original = baselineText();
    const { root, result } = await record({}, [BASELINE, "missing.py"], original, {
      commentsConfig: {
        enabled: true,
        sources: { ...BUILTIN_SOURCES, python: { kind: "external", command: ["py-src"], canary: PY_CANARY } },
      },
      host: responderHost([]).host,
    });
    expect(result.code).toBe(2);
    expect(result.code !== 0 && result.reason).toContain("missing.py");
    expect(readFileSync(join(root, BASELINE), "utf8")).toBe(original);
  });

  test("exits 2 when the prose-comment gate is not declared", async () => {
    const root = snapshotRoot({ [BASELINE]: baselineText() });
    const result = await recordCommentSnapshot(recordOptions(root, root, [BASELINE], { commentsConfig: undefined }));
    expect(result).toEqual({
      code: 2,
      reason: "G13: prose-comment gate is not declared in superman.config.json",
    });
  });

  test("exits 2 when the baseline path setting is not repository-relative", async () => {
    const root = snapshotRoot({ [BASELINE]: baselineText() });
    const result = await recordCommentSnapshot(
      recordOptions(root, root, [BASELINE], {
        commentsConfig: { enabled: true, baseline: "../escape.json", sources: BUILTIN_SOURCES },
      }),
    );
    expect(result.code).toBe(2);
    expect(result.code !== 0 && result.reason).toContain("superman.config.json");
    expect(result.code !== 0 && result.reason).toContain("../escape.json");
  });

  test("exits 1 when the baseline file is absent from the evaluated tree", async () => {
    const root = snapshotRoot({});
    const result = await recordCommentSnapshot(recordOptions(root, root, []));
    expect(result.code).toBe(1);
    expect(result.code !== 0 && result.reason).toContain(BASELINE);
  });

  test("exits 2 when a tracked baseline file cannot be read from the snapshot", async () => {
    const root = snapshotRoot({});
    const result = await recordCommentSnapshot(recordOptions(root, root, [BASELINE]));
    expect(result.code).toBe(2);
    expect(result.code !== 0 && result.reason).toContain(BASELINE);
  });

  test("exits 1 when the baseline file in the evaluated tree is malformed", async () => {
    const root = snapshotRoot({ [BASELINE]: '{"version": 2}\n' });
    const result = await recordCommentSnapshot(recordOptions(root, root, [BASELINE]));
    expect(result.code).toBe(1);
    expect(result.code !== 0 && result.reason).toContain(BASELINE);
  });

  test("records an empty baseline and exits 0 when every tracked file is out of scope", async () => {
    const baseline = JSON.stringify({ version: 1, exclude: [".superman/**"], directives: [], counts: {} });
    const { root, result } = await record({}, [BASELINE], baseline);
    expect(result).toEqual({ code: 0 });
    expect(JSON.parse(readFileSync(join(root, BASELINE), "utf8")).counts).toEqual({});
  });

  test("exits 1 without writing when the baseline path in the checkout is not a regular file", async () => {
    const scanRoot = snapshotRoot({ [BASELINE]: baselineText(), "a.ts": "// a\n" });
    const recordRoot = snapshotRoot({});
    mkdirSync(dirname(join(recordRoot, BASELINE)), { recursive: true });
    symlinkSync("/nonexistent/target.json", join(recordRoot, BASELINE));
    const result = await recordCommentSnapshot(recordOptions(scanRoot, recordRoot, [BASELINE, "a.ts"]));
    expect(result.code).toBe(1);
    expect(result.code !== 0 && result.reason).toContain("not a regular file");
  });

  test("exits 1 without writing outside when a parent directory of the baseline path is a symlink", async () => {
    const scanRoot = snapshotRoot({ [BASELINE]: baselineText(), "a.ts": "// a\n" });
    const recordRoot = snapshotRoot({});
    const outsideDir = snapshotRoot({});
    symlinkSync(outsideDir, join(recordRoot, ".superman"));
    const result = await recordCommentSnapshot(recordOptions(scanRoot, recordRoot, [BASELINE, "a.ts"]));
    expect(result.code).toBe(1);
    expect(result.code !== 0 && result.reason).toContain(BASELINE);
    expect(result.code !== 0 && result.reason).toContain("not a regular file");
    expect(readFileSync(join(scanRoot, BASELINE), "utf8")).toBe(baselineText());
    expect(() => readFileSync(join(outsideDir, "comment-baselines.json"), "utf8")).toThrow();
  });

  test("exits 1 without writing when a nested parent directory of the baseline path is a symlink", async () => {
    const nestedBaseline = "nested/sub/comment-baselines.json";
    const scanRoot = snapshotRoot({ [nestedBaseline]: baselineText(), "a.ts": "// a\n" });
    const recordRoot = snapshotRoot({});
    const outsideDir = snapshotRoot({});
    mkdirSync(join(recordRoot, "nested"), { recursive: true });
    symlinkSync(outsideDir, join(recordRoot, "nested", "sub"));
    const result = await recordCommentSnapshot(
      recordOptions(scanRoot, recordRoot, [nestedBaseline, "a.ts"], {
        commentsConfig: { enabled: true, baseline: nestedBaseline, sources: BUILTIN_SOURCES },
      }),
    );
    expect(result.code).toBe(1);
    expect(result.code !== 0 && result.reason).toContain(nestedBaseline);
    expect(result.code !== 0 && result.reason).toContain("not a regular file");
    expect(() => readFileSync(join(outsideDir, "comment-baselines.json"), "utf8")).toThrow();
  });

  test("exits 1 without throwing when a parent directory of the baseline path is a dangling symlink", async () => {
    const scanRoot = snapshotRoot({ [BASELINE]: baselineText(), "a.ts": "// a\n" });
    const recordRoot = snapshotRoot({});
    const missingTarget = join(recordRoot, "nonexistent-dir");
    symlinkSync(missingTarget, join(recordRoot, ".superman"));
    const result = await recordCommentSnapshot(recordOptions(scanRoot, recordRoot, [BASELINE, "a.ts"]));
    expect(result.code).toBe(1);
    expect(result.code !== 0 && result.reason).toContain(BASELINE);
    expect(result.code !== 0 && result.reason).toContain("not a regular file");
    expect(existsSync(missingTarget)).toBe(false);
  });

  test("exits 1 without writing when a parent directory of the baseline path symlinks inside the checkout", async () => {
    const scanRoot = snapshotRoot({ [BASELINE]: baselineText(), "a.ts": "// a\n" });
    const recordRoot = snapshotRoot({});
    const inRepoDir = join(recordRoot, "alt-dir");
    mkdirSync(inRepoDir, { recursive: true });
    symlinkSync(inRepoDir, join(recordRoot, ".superman"));
    const result = await recordCommentSnapshot(recordOptions(scanRoot, recordRoot, [BASELINE, "a.ts"]));
    expect(result.code).toBe(1);
    expect(result.code !== 0 && result.reason).toContain(BASELINE);
    expect(result.code !== 0 && result.reason).toContain("not a regular file");
    expect(existsSync(join(inRepoDir, "comment-baselines.json"))).toBe(false);
  });

  test("writes a root-level baseline file without parent directory segments", async () => {
    const rootBaseline = "comment-baselines.json";
    const scanRoot = snapshotRoot({ [rootBaseline]: baselineText(), "a.ts": "// a\n" });
    const recordRoot = snapshotRoot({});
    const result = await recordCommentSnapshot(
      recordOptions(scanRoot, recordRoot, [rootBaseline, "a.ts"], {
        commentsConfig: { enabled: true, baseline: rootBaseline, sources: BUILTIN_SOURCES },
      }),
    );
    expect(result).toEqual({ code: 0 });
    expect(JSON.parse(readFileSync(join(recordRoot, rootBaseline), "utf8")).counts).toEqual({ "a.ts": 1 });
  });

  test("exits 1 without throwing when a regular file occupies a parent directory of the baseline path", async () => {
    const scanRoot = snapshotRoot({ [BASELINE]: baselineText(), "a.ts": "// a\n" });
    const recordRoot = snapshotRoot({});
    writeFileSync(join(recordRoot, ".superman"), "blocking\n", "utf8");
    const result = await recordCommentSnapshot(recordOptions(scanRoot, recordRoot, [BASELINE, "a.ts"]));
    expect(result.code).toBe(1);
    expect(result.code !== 0 && result.reason).toContain(BASELINE);
    expect(result.code !== 0 && result.reason).toContain("not a regular file");
    expect(readFileSync(join(recordRoot, ".superman"), "utf8")).toBe("blocking\n");
  });

  test("creates the baseline in the working tree when the evaluated tree holds one but the working tree does not", async () => {
    const scanRoot = snapshotRoot({ [BASELINE]: baselineText(), "a.ts": "// a\n" });
    const recordRoot = snapshotRoot({});
    const result = await recordCommentSnapshot(recordOptions(scanRoot, recordRoot, [BASELINE, "a.ts"]));
    expect(result).toEqual({ code: 0 });
    expect(JSON.parse(readFileSync(join(recordRoot, BASELINE), "utf8")).counts).toEqual({
      "a.ts": 1,
    });
  });
});
