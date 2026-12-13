import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import {
  evaluateCommentSnapshot,
  evaluateCommentTree,
  evaluatePreCommitComments,
  isCommentGateEnabled,
  resolveCommentBaselinePath,
} from "../src/gates/commentGate.ts";
import { type StageInventoryMap, validateStagePolicy } from "../src/gates/qualityPolicy.ts";
import type { StagedEntry } from "../src/git.ts";
import { responderHost } from "./support/execHost.ts";

const BASELINE = ".superman/comment-baselines.json";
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

function snapshot(files: Record<string, string>, options: { exclude?: string[]; baseline?: string } = {}) {
  const all = { [BASELINE]: options.baseline ?? baselineText(options.exclude), ...files };
  return evaluateCommentSnapshot({
    commentsConfig: { enabled: true },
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
    commentsConfig: { enabled: true, ...(baseline ? { baseline } : {}) },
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

  test("validateStagePolicy accepts G13 and rejects G14", () => {
    const fullGates = ["G1", "G2", "G3", "G4", "G5", "G6", "G7", "G8", "G9", "G10", "G11", "G13"];
    const stages = (preCommitGates: string[]): StageInventoryMap => ({
      "pre-commit": { feedback: "partial", scope: "staged", gates: preCommitGates },
      "pre-pr": { feedback: "full", scope: "full", gates: fullGates },
      ci: { feedback: "full", scope: "full", gates: fullGates },
      nightly: { feedback: "full", scope: "full", gates: fullGates },
    });
    expect(validateStagePolicy(stages(["G1", "G13"]))).toEqual({ ok: true, errors: [] });
    const invalid = validateStagePolicy(stages(["G1", "G14"]));
    expect(invalid.ok).toBe(false);
    expect(invalid.errors.join("\n")).toContain("invalid gate id G14");
  });
});

describe("evaluateCommentSnapshot", () => {
  test("refuses to run when the gate is not declared", () => {
    expect(
      evaluateCommentSnapshot({ commentsConfig: { enabled: false }, scanRoot: process.cwd(), trackedModes: new Map() }),
    ).toEqual({
      gate: "G13",
      status: "fail",
      kind: "policy-refusal",
      reason: "G13: prose-comment gate is not declared in superman.config.json",
    });
  });

  test("refuses a baseline path outside the repository", () => {
    expect(
      evaluateCommentSnapshot({
        commentsConfig: { enabled: true, baseline: "../b.json" },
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

  test("names each prose comment with its file, line, column and destinations", () => {
    const result = snapshot({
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

  test("scans YAML as YAML and JSON as JSON", () => {
    expect(snapshot({ "a.yaml": "a: 'x' # c\n", "b.json": '{"a": "# not yaml"}\n' }).metrics).toEqual({
      scannedFiles: 3,
      excludedFiles: 0,
      proseComments: 1,
      failures: 1,
    });
  });

  test("fails and names a file the scanner cannot reconcile, counting no prose comment for it", () => {
    const result = snapshot({ "a.yaml": "a: 'open\n", "b.json": "{ /* open\n", "c.yaml": "c: 1 # c\n" });
    expect(result.reason).toBe(
      [
        "G13: a.yaml: cannot reconcile YAML source: Unterminated YAML quoted scalar",
        "G13: b.json: cannot reconcile JSON source: Invalid JSON syntax",
        `G13: c.yaml:1: prose comment (baseline 0). ${DESTINATIONS}`,
      ].join("\n"),
    );
    expect(result.metrics).toEqual({ scannedFiles: 4, excludedFiles: 0, proseComments: 1, failures: 3 });
  });

  test("passes with zero prose comments and counts excluded files without reading them", () => {
    expect(snapshot({ "gen/a.yaml": "a: 'open\n", "ok.yaml": "a: 1\n" }, { exclude: ["gen/**"] })).toEqual({
      gate: "G13",
      status: "pass",
      metrics: { scannedFiles: 2, excludedFiles: 1, proseComments: 0 },
      evidence: { baseline: BASELINE },
    });
  });

  test("passes when every in-scope file is excluded", () => {
    expect(snapshot({}, { exclude: [BASELINE] })).toEqual({
      gate: "G13",
      status: "pass",
      metrics: { scannedFiles: 0, excludedFiles: 1, proseComments: 0 },
      evidence: { baseline: BASELINE },
    });
  });

  test("fails on a malformed baseline and on a baseline that is not tracked as a regular file", () => {
    expect(snapshot({ "a.yaml": "a: 1\n" }, { baseline: '{"version":2}' })).toEqual({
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
      evaluateCommentSnapshot({ commentsConfig: { enabled: true }, scanRoot: root, trackedModes: new Map() }),
    ).toEqual(missing);
    expect(
      evaluateCommentSnapshot({
        commentsConfig: { enabled: true },
        scanRoot: root,
        trackedModes: new Map([[BASELINE, "120000"]]),
      }),
    ).toEqual(missing);
    rmSync(join(root, BASELINE));
    expect(
      evaluateCommentSnapshot({ commentsConfig: { enabled: true }, scanRoot: root, trackedModes: regular(BASELINE) }),
    ).toEqual(missing);
  });

  test("skips symlinks and non-regular tracked modes and fails closed on missing, non-regular or escaping files", () => {
    const outside = snapshotRoot({ "secret.yaml": "a: 1 # outside\n" });
    const root = snapshotRoot({ [BASELINE]: baselineText(), "ok.yaml": "a: 1\n", "sub.yaml": "a: 1 # c\n" });
    mkdirSync(join(root, "dir.yaml"));
    symlinkSync("ok.yaml", join(root, "link.yaml"));
    symlinkSync(outside, join(root, "escape"));
    symlinkSync("ok.yaml", join(root, "swapped.yaml"));
    const result = evaluateCommentSnapshot({
      commentsConfig: { enabled: true },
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
        "G13: missing.yaml: cannot read tracked file (missing file missing.yaml)",
        "G13: dir.yaml: cannot read tracked file (non-regular file dir.yaml)",
        "G13: escape/secret.yaml: cannot read tracked file (path escapes scan root: escape/secret.yaml)",
        "G13: swapped.yaml: cannot read tracked file (non-regular file swapped.yaml)",
      ].join("\n"),
    );
    expect(result.metrics).toEqual({ scannedFiles: 2, excludedFiles: 0, proseComments: 0, failures: 4 });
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

  test("judges the regular files of the evaluated tree and skips its symlinks", async () => {
    const scanRoot = snapshotRoot({ [BASELINE]: baselineText(), "a.yaml": "a: 1 # c\n", "link.yaml": "# link text\n" });
    const result = await evaluateCommentTree({
      commentsConfig: { enabled: true },
      root: scanRoot,
      scanRoot,
      sha: "abc123",
      gitTarget: {
        host: treeHost(
          [`100644 blob aa\t${BASELINE}`, "100644 blob bb\ta.yaml", "120000 blob cc\tlink.yaml", ""].join("\0"),
        ),
      },
    });
    expect(result.reason).toBe(`G13: a.yaml:1: prose comment (baseline 0). ${DESTINATIONS}`);
    expect(result.metrics).toEqual({ scannedFiles: 2, excludedFiles: 0, proseComments: 1, failures: 1 });
  });

  test("fails when the evaluated tree cannot be listed", async () => {
    expect(
      await evaluateCommentTree({
        commentsConfig: { enabled: true },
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
      evidence: { baseline: BASELINE },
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
      evidence: { baseline: BASELINE },
    });
  });

  test("skips staged symlinks and fails closed on unstaged or unreadable blobs", async () => {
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
        "G13: ghost.yaml: cannot read staged file (not staged in index: ghost.yaml)",
        "G13: broken.yaml: cannot read staged file (cannot read staged blob: broken.yaml)",
      ].join("\n"),
    );
    expect(result.metrics).toEqual({ scannedFiles: 0, excludedFiles: 0, proseComments: 0, failures: 2 });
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
