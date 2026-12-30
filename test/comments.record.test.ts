import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";
import { run } from "../src/cli.ts";
import { configTemplate } from "../src/templates/config.ts";
import { cleanAffectedEnv, gitIn } from "./support/affectedEnv.ts";
import { nodeHost, responderHost } from "./support/execHost.ts";

vi.setConfig({ testTimeout: 660_000, hookTimeout: 660_000 });

const BASELINE = ".superman/comment-baselines.json";
const BUILTIN_SOURCES = {
  typescript: { kind: "builtin" },
  javascript: { kind: "builtin" },
  yaml: { kind: "builtin" },
  json: { kind: "builtin" },
};
const PY_CANARY = {
  path: "canary.py",
  content: "# canary\n",
  comments: [{ line: 1, column: 1, text: "# canary" }],
};
const TOOL_ASSETS = JSON.stringify({
  archgate: {
    version: "0.61.0",
    status: "accepted",
    approval: "accepted fixture",
    sourceCommit: "f65d99f56d02757cca94d53f6d717333770e0170",
    "darwin-arm64": {
      url: "https://github.com/archgate/cli/releases/download/v0.61.0/archgate-darwin-arm64.tar.gz",
      sha256: "44c645602313bc6be7ef99ebc34c5e08f3169695b631bd9ab09bda0d3b699cf3",
    },
    "linux-x64": {
      url: "https://github.com/archgate/cli/releases/download/v0.61.0/archgate-linux-x64.tar.gz",
      sha256: "82037281f74617323715703db492d7284d75531cf8032bcf7af41148a9f416b3",
    },
    "linux-arm64": {
      url: "https://github.com/archgate/cli/releases/download/v0.61.0/archgate-linux-arm64.tar.gz",
      sha256: "a8b860aeb06df957e2128a4cb4ca4b1ce389c4390429bbffb4f7e6fe62674df1",
    },
  },
});

const tempDirs: string[] = [];
const restoreModes: string[] = [];

afterEach(() => {
  for (const target of restoreModes.splice(0)) {
    if (existsSync(target)) chmodSync(target, 0o755);
  }
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function writeFiles(root: string, files: Record<string, string>): void {
  for (const [rel, content] of Object.entries(files)) {
    const full = join(root, rel);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, content, "utf8");
  }
}

function defaultBaseline(overrides?: Record<string, unknown>): string {
  return `${JSON.stringify({ version: 1, exclude: ["pnpm-lock.yaml"], directives: [], counts: {}, ...overrides }, null, 2)}\n`;
}

function installFakePythonSource(binDir: string, mode: "ok" | "fail"): string[] {
  const script = join(binDir, "fake-python-source.mjs");
  const body =
    mode === "fail"
      ? '#!/usr/bin/env node\nprocess.stderr.write("python source crashed\\n");\nprocess.exit(4);\n'
      : [
          "#!/usr/bin/env node",
          'import { readFileSync } from "node:fs";',
          "const args = process.argv.slice(2);",
          'const files = args.slice(args.indexOf("--") + 1);',
          "const comments = [];",
          "for (const file of files) {",
          '  const lines = readFileSync(file, "utf8").split("\\n");',
          "  for (const [index, text] of lines.entries()) {",
          '    const col = text.indexOf("#");',
          "    if (col >= 0) comments.push({ path: file, line: index + 1, column: col + 1, text: text.slice(col) });",
          "  }",
          "}",
          "process.stdout.write(JSON.stringify({ version: 1, files, comments }));",
          "",
        ].join("\n");
  mkdirSync(binDir, { recursive: true });
  writeFileSync(script, body, "utf8");
  chmodSync(script, 0o755);
  return [process.execPath, script];
}

function installPreCommitPassTools(binDir: string): void {
  const vitestPass = JSON.stringify({
    success: true,
    numTotalTests: 1,
    numPassedTests: 1,
    numFailedTests: 0,
    numPendingTests: 0,
    numTodoTests: 0,
  });
  const archgatePass = JSON.stringify({
    passed: true,
    summary: { totalRules: 1, passedRules: 1, failedRules: 0, errors: 0, warnings: 0, info: 0 },
    results: [{ ruleId: "GEN-001", passed: true, violations: [] }],
  });
  const biomePass = JSON.stringify({ diagnostics: [] });
  const scripts: Record<string, string> = {
    archgate: `#!/bin/sh\nif [ "$1" = "--version" ]; then echo 0.61.0; exit 0; fi\nprintf '%s\\n' '${archgatePass}'\n`,
    tsrs: "#!/bin/sh\nexit 0\n",
    biome: `#!/bin/sh\nif [ "$1" = "--version" ]; then echo "Version: 2.6.4"; exit 0; fi\nprintf '%s\\n' '${biomePass}'\n`,
    vitest: `#!/bin/sh\nprintf '%s\\n' '${vitestPass}'\n`,
  };
  mkdirSync(binDir, { recursive: true });
  for (const [name, content] of Object.entries(scripts)) {
    const file = join(binDir, name);
    writeFileSync(file, content, "utf8");
    chmodSync(file, 0o755);
  }
}

function makeRepo(options?: {
  commentsConfig?: Record<string, unknown> | null;
  baseline?: string | null;
  baselinePath?: string;
  files?: Record<string, string>;
  branch?: string;
  commit?: boolean;
  withTools?: boolean;
}): { cwd: string; baseSha: string; binDir: string; env: Record<string, string | undefined> } {
  const cwd = mkdtempSync(join(tmpdir(), "superman-comments-record-"));
  const binDir = mkdtempSync(join(tmpdir(), "superman-comments-bin-"));
  tempDirs.push(cwd, binDir);
  if (options?.withTools) installPreCommitPassTools(binDir);
  gitIn(cwd, "init", "-b", "main");
  const config = JSON.parse(
    configTemplate({
      repoKind: "ts",
      repo: "r3dlex/demo",
      approver: "alice",
      appId: 12345,
      appSlug: "demo-bot",
      requiredChecks: [{ workflow: ".github/workflows/ci.yml", job: "ci", app: "github-actions" }],
    }),
  ) as Record<string, unknown>;
  const gates = config.gates as Record<string, unknown>;
  if (options?.withTools) {
    gates.typecheck = ["tsrs", "--noEmit"];
    gates.lint = ["biome", "ci"];
    gates.lintStaged = ["biome", "check"];
    gates.test = ["vitest", "run"];
    gates.testRelated = ["vitest", "related", "--run"];
  }
  gates.knip = { enabled: false };
  gates.jscpd = { enabled: false };
  if (options?.commentsConfig === null) delete gates.comments;
  else gates.comments = options?.commentsConfig ?? { enabled: true, sources: BUILTIN_SOURCES };
  const baselinePath = options?.baselinePath ?? BASELINE;
  const initialFiles: Record<string, string> = {
    "superman.config.json": `${JSON.stringify(config, null, 2)}\n`,
    ".gitignore": "node_modules/\n.superman-ci/\n",
    ...(options?.baseline === null ? {} : { [baselinePath]: options?.baseline ?? defaultBaseline() }),
    ...(options?.files ?? {}),
  };
  writeFiles(cwd, initialFiles);
  let baseSha = "";
  if (options?.commit !== false) {
    gitIn(cwd, "add", "-A");
    gitIn(cwd, "commit", "-m", "base");
    baseSha = gitIn(cwd, "rev-parse", "HEAD");
    gitIn(cwd, "update-ref", "refs/remotes/origin/main", baseSha);
    if (options?.branch && options.branch !== "main") {
      gitIn(cwd, "checkout", "-b", options.branch);
    }
  }
  const env = cleanAffectedEnv(options?.withTools ? { PATH: `${binDir}:${process.env.PATH ?? ""}` } : {});
  return { cwd, baseSha, binDir, env };
}

describe("superman comments record", () => {
  test("records a tracked file holding two prose comments and no baseline, then gate pre-pr passes G13", async () => {
    const repo = makeRepo({
      files: {
        "src/legacy.ts": "// first prose comment\n// second prose comment\nexport const legacy = 1;\n",
      },
    });
    const recorded = await run(["comments", "record"], { cwd: repo.cwd, host: nodeHost(), env: repo.env });
    expect(recorded).toEqual({ code: 0, stdout: "comments record: ok\n", stderr: "" });
    const parsed = JSON.parse(readFileSync(join(repo.cwd, BASELINE), "utf8")) as { counts: Record<string, number> };
    expect(parsed.counts).toEqual({ "src/legacy.ts": 2 });
    expect(existsSync(join(repo.cwd, ".git", "superman", "receipts"))).toBe(false);

    gitIn(repo.cwd, "add", BASELINE);
    gitIn(repo.cwd, "commit", "-m", "commit recorded baseline");
    const receiptPath = ".superman-ci/g13.json";
    const checked = await run(["gate", "pre-pr", "--base", repo.baseSha, "--gate", "G13", "--receipt", receiptPath], {
      cwd: repo.cwd,
      host: nodeHost(),
      env: repo.env,
    });
    expect(checked.code, checked.stderr).toBe(0);
    const receipt = JSON.parse(readFileSync(join(repo.cwd, receiptPath), "utf8")) as {
      results: { gate: string; status: string }[];
    };
    expect(receipt.results.find((entry) => entry.gate === "G13")?.status).toBe("pass");
  });

  test("changes no file other than the baseline file and writes no receipt", async () => {
    const repo = makeRepo({
      files: {
        "src/a.ts": "// one\nexport const a = 1;\n",
        "README.md": "# Demo\n",
      },
    });
    const res = await run(["comments", "record"], { cwd: repo.cwd, host: nodeHost(), env: repo.env });
    expect(res).toEqual({ code: 0, stdout: "comments record: ok\n", stderr: "" });
    expect(res.receipt).toBeUndefined();
    expect(gitIn(repo.cwd, "status", "--porcelain")).toBe(`M ${BASELINE}`);
    expect(existsSync(join(repo.cwd, ".git", "superman", "receipts"))).toBe(false);
    expect(existsSync(join(repo.cwd, ".superman-ci"))).toBe(false);
  });

  test("measures HEAD bytes and HEAD baseline metadata while ignoring working-tree edits and untracked files", async () => {
    const repo = makeRepo({
      baseline: defaultBaseline({
        decision: "docs/adr/0001-comment-policy.md",
        exclude: ["gen/**"],
        counts: {},
      }),
      files: {
        "src/a.ts": "// one\n// two\nexport const a = 1;\n",
        "gen/ignored.ts": "// excluded\n",
      },
    });
    writeFiles(repo.cwd, {
      "src/a.ts": "export const a = 1;\n",
      [BASELINE]: defaultBaseline({ exclude: [], counts: { "src/a.ts": 99 } }),
      "src/untracked.ts": "// untracked comment\nexport const u = 1;\n",
    });

    const res = await run(["comments", "record"], { cwd: repo.cwd, host: nodeHost(), env: repo.env });
    expect(res).toEqual({ code: 0, stdout: "comments record: ok\n", stderr: "" });
    expect(JSON.parse(readFileSync(join(repo.cwd, BASELINE), "utf8"))).toEqual({
      version: 1,
      decision: "docs/adr/0001-comment-policy.md",
      exclude: ["gen/**"],
      directives: [],
      counts: { "src/a.ts": 2 },
    });
    expect(readFileSync(join(repo.cwd, "src/a.ts"), "utf8")).toBe("export const a = 1;\n");
    expect(readFileSync(join(repo.cwd, "src/untracked.ts"), "utf8")).toBe(
      "// untracked comment\nexport const u = 1;\n",
    );
  });

  test("measures HEAD bytes and ignores staged modifications, staged baseline edits, and staged new files", async () => {
    const repo = makeRepo({
      baseline: defaultBaseline({
        decision: "docs/adr/0001-comment-policy.md",
        exclude: ["gen/**"],
        counts: {},
      }),
      files: {
        "src/a.ts": "// one\n// two\nexport const a = 1;\n",
        "gen/ignored.ts": "// excluded\n",
      },
    });
    writeFiles(repo.cwd, {
      "src/a.ts": "export const a = 1;\n",
      [BASELINE]: defaultBaseline({ exclude: [], counts: { "src/a.ts": 99 } }),
      "src/staged.ts": "// staged comment\nexport const s = 1;\n",
    });
    gitIn(repo.cwd, "add", "-A");

    const res = await run(["comments", "record"], { cwd: repo.cwd, host: nodeHost(), env: repo.env });
    expect(res).toEqual({ code: 0, stdout: "comments record: ok\n", stderr: "" });
    expect(JSON.parse(readFileSync(join(repo.cwd, BASELINE), "utf8"))).toEqual({
      version: 1,
      decision: "docs/adr/0001-comment-policy.md",
      exclude: ["gen/**"],
      directives: [],
      counts: { "src/a.ts": 2 },
    });
    expect(readFileSync(join(repo.cwd, "src/a.ts"), "utf8")).toBe("export const a = 1;\n");
    expect(readFileSync(join(repo.cwd, "src/staged.ts"), "utf8")).toBe("// staged comment\nexport const s = 1;\n");
  });

  test("writes the baseline at repository root when invoked from a subdirectory", async () => {
    const repo = makeRepo({
      files: { "src/nested/item.ts": "// nested\nexport const item = 1;\n" },
    });
    const res = await run(["comments", "record"], {
      cwd: join(repo.cwd, "src", "nested"),
      host: nodeHost(),
      env: repo.env,
    });
    expect(res).toEqual({ code: 0, stdout: "comments record: ok\n", stderr: "" });
    expect(JSON.parse(readFileSync(join(repo.cwd, BASELINE), "utf8")).counts).toEqual({ "src/nested/item.ts": 1 });
  });

  test("records external comment source counts alongside built-in scanners", async () => {
    const binDir = mkdtempSync(join(tmpdir(), "superman-comments-py-"));
    tempDirs.push(binDir);
    const pyCommand = installFakePythonSource(binDir, "ok");
    const repo = makeRepo({
      commentsConfig: {
        enabled: true,
        sources: { ...BUILTIN_SOURCES, python: { kind: "external", command: pyCommand, canary: PY_CANARY } },
      },
      files: {
        "src/a.ts": "// ts comment\nexport const a = 1;\n",
        "scripts/check.py": "# py one\n# py two\nx = 1\n",
      },
    });
    const res = await run(["comments", "record"], { cwd: repo.cwd, host: nodeHost(), env: repo.env });
    expect(res).toEqual({ code: 0, stdout: "comments record: ok\n", stderr: "" });
    expect(JSON.parse(readFileSync(join(repo.cwd, BASELINE), "utf8")).counts).toEqual({
      "scripts/check.py": 2,
      "src/a.ts": 1,
    });
  });

  test("materializes and cleans up its owned snapshot inside a configured TMPDIR", async () => {
    const customTmp = mkdtempSync(join(tmpdir(), "superman-comments-custom-tmp-"));
    tempDirs.push(customTmp);
    const repo = makeRepo({
      files: { "src/a.ts": "// one\nexport const a = 1;\n" },
    });
    const res = await run(["comments", "record"], {
      cwd: repo.cwd,
      host: nodeHost(),
      env: { ...repo.env, TMPDIR: ` ${customTmp} ` },
    });
    expect(res).toEqual({ code: 0, stdout: "comments record: ok\n", stderr: "" });
    expect(readdirSync(customTmp)).toEqual([]);
  });

  test("records a configured baseline file whose extension is outside comment languages", async () => {
    const customPath = ".superman/comment-baselines.txt";
    const repo = makeRepo({
      commentsConfig: { enabled: true, baseline: customPath, sources: BUILTIN_SOURCES },
      baselinePath: customPath,
      files: { "src/a.ts": "// one\nexport const a = 1;\n" },
    });
    const res = await run(["comments", "record"], { cwd: repo.cwd, host: nodeHost(), env: repo.env });
    expect(res).toEqual({ code: 0, stdout: "comments record: ok\n", stderr: "" });
    expect(JSON.parse(readFileSync(join(repo.cwd, customPath), "utf8")).counts).toEqual({ "src/a.ts": 1 });
  });

  test("records a configured baseline file located at repository root without parent directories", async () => {
    const rootBaseline = "comment-baselines.json";
    const repo = makeRepo({
      commentsConfig: { enabled: true, baseline: rootBaseline, sources: BUILTIN_SOURCES },
      baselinePath: rootBaseline,
      files: { "src/a.ts": "// one\nexport const a = 1;\n" },
    });
    const res = await run(["comments", "record"], { cwd: repo.cwd, host: nodeHost(), env: repo.env });
    expect(res).toEqual({ code: 0, stdout: "comments record: ok\n", stderr: "" });
    expect(JSON.parse(readFileSync(join(repo.cwd, rootBaseline), "utf8")).counts).toEqual({ "src/a.ts": 1 });
  });

  test("falls back to the OS temp directory when TMPDIR is undefined", async () => {
    const repo = makeRepo({ files: { "src/a.ts": "// one\nexport const a = 1;\n" } });
    const res = await run(["comments", "record"], {
      cwd: repo.cwd,
      host: nodeHost(),
      env: { ...repo.env, TMPDIR: undefined },
    });
    expect(res).toEqual({ code: 0, stdout: "comments record: ok\n", stderr: "" });
    expect(JSON.parse(readFileSync(join(repo.cwd, BASELINE), "utf8")).counts).toEqual({ "src/a.ts": 1 });
  });

  test("skips materializing non-comment tracked files and non-regular entries during snapshot creation", async () => {
    const original = defaultBaseline();
    const repo = makeRepo({ baseline: original, files: { "src/a.ts": "// one\nexport const a = 1;\n" } });
    const { host, calls } = responderHost([
      [({ program, args }) => program === "git" && args[1] === "--show-toplevel", { stdout: `${repo.cwd}\n` }],
      [
        ({ program, args }) => program === "git" && args[0] === "rev-parse" && args[1] === "HEAD",
        { stdout: `${repo.baseSha}\n` },
      ],
      [
        ({ program, args }) => program === "git" && args[0] === "ls-tree",
        {
          stdout: [
            `100644 blob ${"1".repeat(40)}\t${BASELINE}`,
            `100644 blob ${"2".repeat(40)}\tsrc/a.ts`,
            `100644 blob ${"3".repeat(40)}\tassets/logo.png`,
            `160000 commit ${"4".repeat(40)}\tvendor/submod`,
            `120000 blob ${"5".repeat(40)}\tdocs/link.md`,
            "",
          ].join("\0"),
        },
      ],
      [
        ({ program, args }) => program === "git" && args[0] === "show" && args[1]?.endsWith(BASELINE),
        { stdout: original },
      ],
      [
        ({ program, args }) => program === "git" && args[0] === "show" && args[1]?.endsWith("src/a.ts"),
        { stdout: "// one\nexport const a = 1;\n" },
      ],
    ]);
    const res = await run(["comments", "record"], { cwd: repo.cwd, host, env: repo.env });
    expect(res).toEqual({ code: 0, stdout: "comments record: ok\n", stderr: "" });
    expect(JSON.parse(readFileSync(join(repo.cwd, BASELINE), "utf8")).counts).toEqual({ "src/a.ts": 1 });
    const shown = calls.filter((call) => call.args[0] === "show").map((call) => call.args[1]);
    expect(shown).toEqual([`${repo.baseSha}:${BASELINE}`, `${repo.baseSha}:src/a.ts`]);
  });

  test("refuses an in-scope tracked symlink without reading its blob from HEAD", async () => {
    const original = defaultBaseline();
    const repo = makeRepo({ baseline: original, files: { "src/a.ts": "export const a = 1;\n" } });
    const { host, calls } = responderHost([
      [({ program, args }) => program === "git" && args[1] === "--show-toplevel", { stdout: `${repo.cwd}\n` }],
      [
        ({ program, args }) => program === "git" && args[0] === "rev-parse" && args[1] === "HEAD",
        { stdout: `${repo.baseSha}\n` },
      ],
      [
        ({ program, args }) => program === "git" && args[0] === "ls-tree",
        {
          stdout: [
            `100644 blob ${"1".repeat(40)}\t${BASELINE}`,
            `120000 blob ${"2".repeat(40)}\tsrc/linked.ts`,
            "",
          ].join("\0"),
        },
      ],
      [
        ({ program, args }) => program === "git" && args[0] === "show" && args[1]?.endsWith(BASELINE),
        { stdout: original },
      ],
    ]);
    const res = await run(["comments", "record"], { cwd: repo.cwd, host, env: repo.env });
    expect(res.code).toBe(1);
    expect(res.stderr).toContain("src/linked.ts");
    const shown = calls.filter((call) => call.args[0] === "show").map((call) => call.args[1]);
    expect(shown).toEqual([`${repo.baseSha}:${BASELINE}`]);
    expect(readFileSync(join(repo.cwd, BASELINE), "utf8")).toBe(original);
  });

  test("uses process env by default when invoked without an explicit environment", async () => {
    const repo = makeRepo({ files: { "src/a.ts": "// one\nexport const a = 1;\n" } });
    const res = await run(["comments", "record"], { cwd: repo.cwd, host: nodeHost() });
    expect(res).toEqual({ code: 0, stdout: "comments record: ok\n", stderr: "" });
    expect(JSON.parse(readFileSync(join(repo.cwd, BASELINE), "utf8")).counts).toEqual({ "src/a.ts": 1 });
  });
});

describe("superman comments record exit codes", () => {
  test("exits 1 and names the file without writing when a tracked file cannot be reconciled", async () => {
    const original = defaultBaseline();
    const repo = makeRepo({
      baseline: original,
      files: { "config/broken.yaml": "a: 'open\n" },
    });
    const res = await run(["comments", "record"], { cwd: repo.cwd, host: nodeHost(), env: repo.env });
    expect(res.code).toBe(1);
    expect(res.stdout).toBe("");
    expect(res.stderr).toContain("config/broken.yaml");
    expect(readFileSync(join(repo.cwd, BASELINE), "utf8")).toBe(original);
  });

  test("exits 1 and names the baseline file without writing when the baseline is missing from HEAD", async () => {
    const repo = makeRepo({
      baseline: null,
      files: { "src/a.ts": "// one\nexport const a = 1;\n" },
    });
    const res = await run(["comments", "record"], { cwd: repo.cwd, host: nodeHost(), env: repo.env });
    expect(res.code).toBe(1);
    expect(res.stdout).toBe("");
    expect(res.stderr).toContain(BASELINE);
    expect(existsSync(join(repo.cwd, BASELINE))).toBe(false);
  });

  test("exits 1 and names the baseline file without writing when HEAD holds a malformed baseline", async () => {
    const original = '{"version": 2}\n';
    const repo = makeRepo({ baseline: original, files: { "src/a.ts": "// one\n" } });
    const res = await run(["comments", "record"], { cwd: repo.cwd, host: nodeHost(), env: repo.env });
    expect(res.code).toBe(1);
    expect(res.stdout).toBe("");
    expect(res.stderr).toContain(BASELINE);
    expect(readFileSync(join(repo.cwd, BASELINE), "utf8")).toBe(original);
  });

  test("exits 1 and names the baseline file without writing when HEAD holds a suppression-form directive", async () => {
    const original = defaultBaseline({
      directives: [
        {
          language: "typescript",
          pattern: "^//\\s*biome-ignore\\b",
          position: "any",
          allowTrailingText: true,
          reason: "forbidden suppression",
        },
      ],
    });
    const repo = makeRepo({ baseline: original, files: { "src/a.ts": "// one\n" } });
    const res = await run(["comments", "record"], { cwd: repo.cwd, host: nodeHost(), env: repo.env });
    expect(res.code).toBe(1);
    expect(res.stdout).toBe("");
    expect(res.stderr).toContain(BASELINE);
    expect(readFileSync(join(repo.cwd, BASELINE), "utf8")).toBe(original);
  });

  test("exits 1 and names the baseline file without writing when the checkout baseline path is a symlink", async () => {
    const repo = makeRepo({ files: { "src/a.ts": "// one\n" } });
    const targetFile = join(repo.cwd, "outside-target.json");
    writeFileSync(targetFile, "untouched\n", "utf8");
    rmSync(join(repo.cwd, BASELINE));
    symlinkSync(targetFile, join(repo.cwd, BASELINE));

    const res = await run(["comments", "record"], { cwd: repo.cwd, host: nodeHost(), env: repo.env });
    expect(res.code).toBe(1);
    expect(res.stdout).toBe("");
    expect(res.stderr).toContain(BASELINE);
    expect(readFileSync(targetFile, "utf8")).toBe("untouched\n");
  });

  test("exits 1 and names the baseline file without writing when the checkout baseline path is a directory", async () => {
    const repo = makeRepo({ files: { "src/a.ts": "// one\n" } });
    rmSync(join(repo.cwd, BASELINE));
    mkdirSync(join(repo.cwd, BASELINE), { recursive: true });

    const res = await run(["comments", "record"], { cwd: repo.cwd, host: nodeHost(), env: repo.env });
    expect(res.code).toBe(1);
    expect(res.stdout).toBe("");
    expect(res.stderr).toContain(BASELINE);
    expect(readdirSync(join(repo.cwd, BASELINE))).toEqual([]);
  });

  test("exits 1 and writes nothing when a parent directory of the baseline path is a symlink outside the repository", async () => {
    const repo = makeRepo({ files: { "src/a.ts": "// one\n" } });
    const outsideDir = mkdtempSync(join(tmpdir(), "superman-comments-outside-"));
    tempDirs.push(outsideDir);
    rmSync(join(repo.cwd, ".superman"), { recursive: true, force: true });
    symlinkSync(outsideDir, join(repo.cwd, ".superman"));

    const res = await run(["comments", "record"], { cwd: repo.cwd, host: nodeHost(), env: repo.env });
    expect(res.code).toBe(1);
    expect(res.stdout).toBe("");
    expect(res.stderr).toContain(BASELINE);
    expect(res.stderr).toContain("not a regular file");
    expect(readdirSync(outsideDir)).toEqual([]);
  });

  test("exits 1 and writes nothing when a nested parent directory of the baseline path is a symlink outside the repository", async () => {
    const nestedBaseline = "nested/sub/comment-baselines.json";
    const repo = makeRepo({
      commentsConfig: { enabled: true, baseline: nestedBaseline, sources: BUILTIN_SOURCES },
      baselinePath: nestedBaseline,
      files: { "src/a.ts": "// one\n" },
    });
    const outsideDir = mkdtempSync(join(tmpdir(), "superman-comments-nested-outside-"));
    tempDirs.push(outsideDir);
    rmSync(join(repo.cwd, "nested", "sub"), { recursive: true, force: true });
    symlinkSync(outsideDir, join(repo.cwd, "nested", "sub"));

    const res = await run(["comments", "record"], { cwd: repo.cwd, host: nodeHost(), env: repo.env });
    expect(res.code).toBe(1);
    expect(res.stdout).toBe("");
    expect(res.stderr).toContain(nestedBaseline);
    expect(res.stderr).toContain("not a regular file");
    expect(readdirSync(outsideDir)).toEqual([]);
  });

  test("exits 1 and names the baseline file when a parent directory of the baseline path is a dangling symlink", async () => {
    const repo = makeRepo({ files: { "src/a.ts": "// one\n" } });
    const missingTarget = join(repo.cwd, "missing-target-dir");
    rmSync(join(repo.cwd, ".superman"), { recursive: true, force: true });
    symlinkSync(missingTarget, join(repo.cwd, ".superman"));

    const res = await run(["comments", "record"], { cwd: repo.cwd, host: nodeHost(), env: repo.env });
    expect(res.code).toBe(1);
    expect(res.stdout).toBe("");
    expect(res.stderr).toContain(BASELINE);
    expect(res.stderr).toContain("not a regular file");
    expect(existsSync(missingTarget)).toBe(false);
  });

  test("exits 1 and writes nothing when a parent directory of the baseline path symlinks inside the repository", async () => {
    const repo = makeRepo({ files: { "src/a.ts": "// one\n" } });
    const inRepoTarget = join(repo.cwd, "alt-dir");
    mkdirSync(inRepoTarget, { recursive: true });
    rmSync(join(repo.cwd, ".superman"), { recursive: true, force: true });
    symlinkSync(inRepoTarget, join(repo.cwd, ".superman"));

    const res = await run(["comments", "record"], { cwd: repo.cwd, host: nodeHost(), env: repo.env });
    expect(res.code).toBe(1);
    expect(res.stdout).toBe("");
    expect(res.stderr).toContain(BASELINE);
    expect(res.stderr).toContain("not a regular file");
    expect(readdirSync(inRepoTarget)).toEqual([]);
  });

  test("exits 1 and names the baseline file when a regular file occupies a parent directory of the baseline path", async () => {
    const repo = makeRepo({ files: { "src/a.ts": "// one\n" } });
    rmSync(join(repo.cwd, ".superman"), { recursive: true, force: true });
    writeFileSync(join(repo.cwd, ".superman"), "blocking file\n", "utf8");

    const res = await run(["comments", "record"], { cwd: repo.cwd, host: nodeHost(), env: repo.env });
    expect(res.code).toBe(1);
    expect(res.stdout).toBe("");
    expect(res.stderr).toContain(BASELINE);
    expect(res.stderr).toContain("not a regular file");
    expect(readFileSync(join(repo.cwd, ".superman"), "utf8")).toBe("blocking file\n");
  });

  test("exits 2 and names the comment source without writing when an external comment source fails", async () => {
    const binDir = mkdtempSync(join(tmpdir(), "superman-comments-py-fail-"));
    tempDirs.push(binDir);
    const pyCommand = installFakePythonSource(binDir, "fail");
    const original = defaultBaseline();
    const repo = makeRepo({
      baseline: original,
      commentsConfig: {
        enabled: true,
        sources: { ...BUILTIN_SOURCES, python: { kind: "external", command: pyCommand, canary: PY_CANARY } },
      },
      files: { "scripts/check.py": "# one\nx = 1\n" },
    });
    const res = await run(["comments", "record"], { cwd: repo.cwd, host: nodeHost(), env: repo.env });
    expect(res.code).toBe(2);
    expect(res.stdout).toBe("");
    expect(res.stderr).toContain("comment source");
    expect(readFileSync(join(repo.cwd, BASELINE), "utf8")).toBe(original);
  });

  test("exits 2 and names superman.config.json without writing when G13 is not declared", async () => {
    const original = defaultBaseline();
    const repo = makeRepo({
      baseline: original,
      commentsConfig: null,
      files: { "src/a.ts": "// one\n" },
    });
    const res = await run(["comments", "record"], { cwd: repo.cwd, host: nodeHost(), env: repo.env });
    expect(res).toEqual({
      code: 2,
      stdout: "",
      stderr: "comments record: prose-comment gate is not declared in superman.config.json\n",
    });
    expect(readFileSync(join(repo.cwd, BASELINE), "utf8")).toBe(original);
  });

  test("exits 2 and names superman.config.json without writing when a held language has no declared source", async () => {
    const original = defaultBaseline();
    const repo = makeRepo({
      baseline: original,
      files: { "scripts/check.py": "# one\nx = 1\n" },
    });
    const res = await run(["comments", "record"], { cwd: repo.cwd, host: nodeHost(), env: repo.env });
    expect(res.code).toBe(2);
    expect(res.stdout).toBe("");
    expect(res.stderr).toContain("superman.config.json");
    expect(res.stderr).toContain("python");
    expect(readFileSync(join(repo.cwd, BASELINE), "utf8")).toBe(original);
  });

  test("exits 2 and names superman.config.json without writing when the baseline path escapes the repository", async () => {
    const original = defaultBaseline();
    const repo = makeRepo({
      baseline: original,
      commentsConfig: { enabled: true, baseline: "../escape.json", sources: BUILTIN_SOURCES },
      files: { "src/a.ts": "// one\n" },
    });
    const res = await run(["comments", "record"], { cwd: repo.cwd, host: nodeHost(), env: repo.env });
    expect(res).toEqual({
      code: 2,
      stdout: "",
      stderr:
        "comments record: superman.config.json (gates.comments.baseline): invalid comment baseline path: ../escape.json\n",
    });
    expect(readFileSync(join(repo.cwd, BASELINE), "utf8")).toBe(original);
  });

  test("exits 2 and names superman.config.json without writing when superman.config.json cannot be loaded", async () => {
    const original = defaultBaseline();
    const repo = makeRepo({ baseline: original, files: { "src/a.ts": "// one\n" } });
    writeFileSync(join(repo.cwd, "superman.config.json"), "{ invalid json\n", "utf8");

    const res = await run(["comments", "record"], { cwd: repo.cwd, host: nodeHost(), env: repo.env });
    expect(res.code).toBe(2);
    expect(res.stdout).toBe("");
    expect(res.stderr).toContain("superman.config.json");
    expect(readFileSync(join(repo.cwd, BASELINE), "utf8")).toBe(original);
  });

  test("exits 2 and names HEAD when invoked outside a Git repository", async () => {
    const nonRepo = mkdtempSync(join(tmpdir(), "superman-comments-norepo-"));
    tempDirs.push(nonRepo);
    const res = await run(["comments", "record"], { cwd: nonRepo, host: nodeHost(), env: cleanAffectedEnv({}) });
    expect(res.code).toBe(2);
    expect(res.stdout).toBe("");
    expect(res.stderr).toContain("HEAD");
  });

  test("exits 2 and names HEAD without writing when the repository has no commits", async () => {
    const original = defaultBaseline();
    const repo = makeRepo({ baseline: original, commit: false, files: { "src/a.ts": "// one\n" } });
    const res = await run(["comments", "record"], { cwd: repo.cwd, host: nodeHost(), env: repo.env });
    expect(res.code).toBe(2);
    expect(res.stdout).toBe("");
    expect(res.stderr).toContain("HEAD");
    expect(readFileSync(join(repo.cwd, BASELINE), "utf8")).toBe(original);
  });

  test("exits 2 and names HEAD without writing when Git cannot list tracked files of HEAD", async () => {
    const original = defaultBaseline();
    const repo = makeRepo({ baseline: original, files: { "src/a.ts": "// one\n" } });
    const { host } = responderHost([
      [({ program, args }) => program === "git" && args[1] === "--show-toplevel", { stdout: `${repo.cwd}\n` }],
      [
        ({ program, args }) => program === "git" && args[0] === "rev-parse" && args[1] === "HEAD",
        { stdout: `${repo.baseSha}\n` },
      ],
      [({ program, args }) => program === "git" && args[0] === "ls-tree", { status: 128, stderr: "fatal: bad tree\n" }],
    ]);
    const res = await run(["comments", "record"], { cwd: repo.cwd, host, env: repo.env });
    expect(res.code).toBe(2);
    expect(res.stdout).toBe("");
    expect(res.stderr).toContain("HEAD");
    expect(readFileSync(join(repo.cwd, BASELINE), "utf8")).toBe(original);
  });

  test("exits 2 and names the snapshot and HEAD without writing when the snapshot directory cannot be created", async () => {
    const original = defaultBaseline();
    const repo = makeRepo({ baseline: original, files: { "src/a.ts": "// one\n" } });
    const blockingFile = join(repo.cwd, "not-a-dir");
    writeFileSync(blockingFile, "file\n", "utf8");

    const res = await run(["comments", "record"], {
      cwd: repo.cwd,
      host: nodeHost(),
      env: { ...repo.env, TMPDIR: blockingFile },
    });
    expect(res.code).toBe(2);
    expect(res.stdout).toBe("");
    expect(res.stderr).toContain("snapshot");
    expect(res.stderr).toContain("HEAD");
    expect(readFileSync(join(repo.cwd, BASELINE), "utf8")).toBe(original);
  });

  test("exits 2 and names the file and HEAD without writing when tracked file bytes cannot be read from HEAD", async () => {
    const original = defaultBaseline();
    const repo = makeRepo({ baseline: original, files: { "src/a.ts": "// one\n" } });
    const customTmp = mkdtempSync(join(tmpdir(), "superman-comments-show-fail-"));
    tempDirs.push(customTmp);
    const { host } = responderHost([
      [({ program, args }) => program === "git" && args[1] === "--show-toplevel", { stdout: `${repo.cwd}\n` }],
      [
        ({ program, args }) => program === "git" && args[0] === "rev-parse" && args[1] === "HEAD",
        { stdout: `${repo.baseSha}\n` },
      ],
      [
        ({ program, args }) => program === "git" && args[0] === "ls-tree",
        {
          stdout: [`100644 blob ${"1".repeat(40)}\t${BASELINE}`, `100644 blob ${"2".repeat(40)}\tsrc/a.ts`, ""].join(
            "\0",
          ),
        },
      ],
      [
        ({ program, args }) => program === "git" && args[0] === "show" && args[1]?.endsWith(BASELINE),
        { stdout: original },
      ],
      [
        ({ program, args }) => program === "git" && args[0] === "show" && args[1]?.endsWith("src/a.ts"),
        { status: 128, stderr: "missing blob" },
      ],
    ]);
    const res = await run(["comments", "record"], {
      cwd: repo.cwd,
      host,
      env: { ...repo.env, TMPDIR: customTmp },
    });
    expect(res.code).toBe(2);
    expect(res.stdout).toBe("");
    expect(res.stderr).toContain("src/a.ts");
    expect(res.stderr).toContain("HEAD");
    expect(readdirSync(customTmp)).toEqual([]);
    expect(readFileSync(join(repo.cwd, BASELINE), "utf8")).toBe(original);
  });

  test("exits 2 without writing when a file cannot be reconciled and a comment source fails together", async () => {
    const binDir = mkdtempSync(join(tmpdir(), "superman-comments-both-"));
    tempDirs.push(binDir);
    const pyCommand = installFakePythonSource(binDir, "fail");
    const original = defaultBaseline();
    const repo = makeRepo({
      baseline: original,
      commentsConfig: {
        enabled: true,
        sources: { ...BUILTIN_SOURCES, python: { kind: "external", command: pyCommand, canary: PY_CANARY } },
      },
      files: {
        "config/broken.yaml": "a: 'open\n",
        "scripts/check.py": "# one\nx = 1\n",
      },
    });
    const res = await run(["comments", "record"], { cwd: repo.cwd, host: nodeHost(), env: repo.env });
    expect(res.code).toBe(2);
    expect(res.stdout).toBe("");
    expect(res.stderr).toContain("config/broken.yaml");
    expect(res.stderr).toContain("comment source");
    expect(readFileSync(join(repo.cwd, BASELINE), "utf8")).toBe(original);
  });

  test("exits 2 with tool failure on stderr and cleans up the snapshot when writing the baseline throws", async () => {
    const original = defaultBaseline();
    const repo = makeRepo({ baseline: original, files: { "src/a.ts": "// one\n" } });
    const customTmp = mkdtempSync(join(tmpdir(), "superman-comments-write-throw-"));
    tempDirs.push(customTmp);
    const baselineFile = join(repo.cwd, BASELINE);
    chmodSync(baselineFile, 0o444);
    restoreModes.push(baselineFile);

    const res = await run(["comments", "record"], {
      cwd: repo.cwd,
      host: nodeHost(),
      env: { ...repo.env, TMPDIR: customTmp },
    });
    expect(res).toEqual({ code: 2, stdout: "", stderr: "comments record: tool failure\n" });
    expect(readdirSync(customTmp)).toEqual([]);
  });

  test("exits 2 with tool failure and cleans up the snapshot when snapshot file creation throws", async () => {
    const original = defaultBaseline();
    const repo = makeRepo({ baseline: original, files: { "src/a.ts": "// one\n" } });
    const customTmp = mkdtempSync(join(tmpdir(), "superman-comments-snap-throw-"));
    tempDirs.push(customTmp);
    const { host } = responderHost([
      [({ program, args }) => program === "git" && args[1] === "--show-toplevel", { stdout: `${repo.cwd}\n` }],
      [
        ({ program, args }) => program === "git" && args[0] === "rev-parse" && args[1] === "HEAD",
        { stdout: `${repo.baseSha}\n` },
      ],
      [
        ({ program, args }) => program === "git" && args[0] === "ls-tree",
        {
          stdout: [
            `100644 blob ${"1".repeat(40)}\tcollide.ts`,
            `100644 blob ${"2".repeat(40)}\tcollide.ts/child.ts`,
            "",
          ].join("\0"),
        },
      ],
      [({ program, args }) => program === "git" && args[0] === "show", { stdout: "export const x = 1;\n" }],
    ]);

    const res = await run(["comments", "record"], {
      cwd: repo.cwd,
      host,
      env: { ...repo.env, TMPDIR: customTmp },
    });
    expect(res).toEqual({ code: 2, stdout: "", stderr: "comments record: tool failure\n" });
    expect(readdirSync(customTmp)).toEqual([]);
  });
});

describe("superman comments record usage and gate flag refusal", () => {
  test.each([
    { label: "comments without subcommand", args: ["comments"] },
    { label: "comments with unknown subcommand", args: ["comments", "check"] },
    { label: "comments record with flag", args: ["comments", "record", "--force"] },
    { label: "comments record with argument", args: ["comments", "record", "extra"] },
    { label: "gate pre-commit with --record-comments", args: ["gate", "pre-commit", "--record-comments"] },
    { label: "gate pre-pr with --record-comments", args: ["gate", "pre-pr", "--record-comments"] },
    { label: "gate ci with --record-comments", args: ["gate", "ci", "--record-comments"] },
    { label: "gate nightly with --record-comments", args: ["gate", "nightly", "--record-comments"] },
  ])("exits 2 with the usage line and leaves the baseline unchanged for $label", async ({ args }) => {
    const original = defaultBaseline();
    const repo = makeRepo({ baseline: original, files: { "src/a.ts": "// one\n" } });
    const res = await run(args, { cwd: repo.cwd, host: nodeHost(), env: repo.env });
    expect(res.code).toBe(2);
    expect(res.stdout).toBe("");
    expect(res.stderr).toMatch(/^usage: superman /u);
    expect(res.stderr).toContain("comments record");
    expect(res.stderr).not.toContain("--record-comments");
    expect(readFileSync(join(repo.cwd, BASELINE), "utf8")).toBe(original);
  });
});

describe("superman gate stages leave the comment baseline file unchanged", () => {
  type StageReceipt = { results: { gate: string; status: string; reason?: string }[] };

  test("gate pre-commit runs G13 and leaves the baseline file bytes unchanged", async () => {
    const original = defaultBaseline({ counts: { "src/a.ts": 1 } });
    const repo = makeRepo({
      branch: "main",
      withTools: true,
      baseline: original,
      files: { "src/a.ts": "// one\nexport const a = 1;\n" },
    });
    writeFiles(repo.cwd, { "src/a.ts": "// one\n// two\nexport const a = 1;\n" });
    gitIn(repo.cwd, "add", "src/a.ts");

    const res = await run(["gate", "pre-commit"], { cwd: repo.cwd, host: nodeHost(), env: repo.env });
    expect(res.code).toBe(1);
    const receiptDir = join(repo.cwd, ".git", "superman", "receipts");
    const files = readdirSync(receiptDir)
      .filter((name) => name.startsWith("gate.pre-commit-"))
      .sort();
    const receipt = JSON.parse(readFileSync(join(receiptDir, files[files.length - 1]), "utf8")) as StageReceipt;
    const g13 = receipt.results.find((entry) => entry.gate === "G13");
    expect(g13?.status).toBe("fail");
    expect(g13?.reason).toContain("G13: src/a.ts");
    expect(readFileSync(join(repo.cwd, BASELINE), "utf8")).toBe(original);
  });

  test.each([
    { label: "pre-pr", stage: "pre-pr", branch: "ticket/demo-01", ciPush: false },
    { label: "ci", stage: "ci", branch: "main", ciPush: true },
    { label: "nightly", stage: "nightly", branch: "main", ciPush: false },
  ] as const)(
    "gate $label runs G13 and leaves the baseline file bytes unchanged",
    async ({ stage, branch, ciPush }) => {
      const original = defaultBaseline();
      const repo = makeRepo({
        branch,
        baseline: original,
        files: {
          ".superman/ci/tool-assets.json": `${TOOL_ASSETS}\n`,
          "src/a.ts": "// one\nexport const a = 1;\n",
        },
      });
      const receiptPath = `.superman-ci/${stage}-immutability.json`;
      let env = repo.env;
      if (ciPush) {
        const eventPath = join(repo.cwd, ".superman-ci/push-event.json");
        writeFiles(repo.cwd, { ".superman-ci/push-event.json": "{}\n" });
        env = {
          ...repo.env,
          GITHUB_ACTIONS: "true",
          GITHUB_EVENT_NAME: "push",
          GITHUB_REF: "refs/heads/main",
          GITHUB_SHA: repo.baseSha,
          GITHUB_EVENT_PATH: eventPath,
        };
      }
      const res = await run(["gate", stage, "--base", repo.baseSha, "--gate", "G13", "--receipt", receiptPath], {
        cwd: repo.cwd,
        host: nodeHost(),
        env,
      });
      expect(res.code).toBe(1);
      const receipt = JSON.parse(readFileSync(join(repo.cwd, receiptPath), "utf8")) as StageReceipt;
      const g13 = receipt.results.find((entry) => entry.gate === "G13");
      expect(g13?.status).toBe("fail");
      expect(g13?.reason).toContain("G13: src/a.ts");
      expect(readFileSync(join(repo.cwd, BASELINE), "utf8")).toBe(original);
    },
  );
});
