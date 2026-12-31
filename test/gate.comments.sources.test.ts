import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";
import { run } from "../src/cli.ts";
import { pythonCommentSource } from "../src/gates/commentSourcePython.ts";
import { rustCommentSource } from "../src/gates/commentSourceRust.ts";
import { configTemplate } from "../src/templates/config.ts";
import { cleanAffectedEnv, gitIn } from "./support/affectedEnv.ts";
import { nodeHost } from "./support/execHost.ts";

vi.setConfig({ testTimeout: 360_000, hookTimeout: 360_000 });

const tempDirs: string[] = [];

afterEach(() => {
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

const BUILTIN_SOURCES = {
  typescript: { kind: "builtin" },
  javascript: { kind: "builtin" },
  yaml: { kind: "builtin" },
  json: { kind: "builtin" },
};

const PY_CANARY = {
  path: "canary.py",
  content: "# canary\nx = 1\n",
  comments: [{ line: 1, column: 1, text: "# canary" }],
};

function fakeSourceScript(mode: string): string {
  return [
    "#!/usr/bin/env node",
    'const fs = require("node:fs");',
    "const args = process.argv.slice(2);",
    'const paths = args.slice(args.indexOf("--") + 1);',
    `const mode = ${JSON.stringify(mode)};`,
    "let files = paths.slice();",
    'if (mode === "drop-canary" && paths.length === 1) files = [];',
    'if (mode === "missing-file" && files.length > 1) files = files.slice(0, -1);',
    "const comments = [];",
    "for (const path of files) {",
    '  const lines = fs.readFileSync(path, "utf8").split("\\n");',
    "  lines.forEach((line, index) => {",
    '    const column = line.indexOf("#");',
    "    if (column >= 0) {",
    '      const text = mode === "wrong-canary" && paths.length === 1 ? "# wrong" : line.slice(column);',
    "      comments.push({ path, line: index + 1, column: column + 1, text });",
    "    }",
    "  });",
    "}",
    "process.stdout.write(JSON.stringify({ version: 1, files, comments }));",
    "",
  ].join("\n");
}

function installFakeSource(binDir: string, name: string, mode: string): void {
  const file = join(binDir, name);
  writeFileSync(file, fakeSourceScript(mode), "utf8");
  chmodSync(file, 0o755);
}

function executableOnPath(name: string): string {
  for (const directory of (process.env.PATH ?? "").split(":")) {
    const candidate = join(directory, name);
    if (existsSync(candidate)) return candidate;
  }
  throw new Error(`missing ${name} on PATH`);
}

function makeCommentRepo(options?: {
  commentsSources?: Record<string, unknown> | null;
  baseline?: string | null;
  files?: Record<string, string>;
  fakeSources?: Record<string, string>;
}): { cwd: string; baseSha: string; binDir: string; env: Record<string, string | undefined> } {
  const cwd = mkdtempSync(join(tmpdir(), "superman-g13-sources-"));
  const binDir = mkdtempSync(join(tmpdir(), "superman-g13-sources-bin-"));
  tempDirs.push(cwd, binDir);
  for (const [name, mode] of Object.entries(options?.fakeSources ?? {})) installFakeSource(binDir, name, mode);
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
  gates.typecheck = ["tsrs", "--noEmit"];
  gates.lint = ["biome", "ci"];
  gates.lintStaged = ["biome", "check"];
  gates.test = ["vitest", "run"];
  gates.testRelated = ["vitest", "related", "--run"];
  gates.knip = { enabled: false };
  gates.jscpd = { enabled: false };
  if (options?.commentsSources !== null) {
    gates.comments = { enabled: true, sources: options?.commentsSources ?? BUILTIN_SOURCES };
  }
  writeFiles(cwd, {
    "superman.config.json": `${JSON.stringify(config, null, 2)}\n`,
    ".gitignore": "node_modules/\n.superman-ci/\n",
    ".scratch/demo/spec.md": "# Demo\n",
    ".scratch/demo/issues/01-feature.md":
      "# 01: Feature\n\n**Blocked by:** None\n\n**Status:** ready-for-agent\n\n**Kind:** behavior\n",
    ...(options?.baseline === null
      ? {}
      : { ".superman/comment-baselines.json": options?.baseline ?? defaultBaseline() }),
    ...(options?.files ?? {}),
  });
  gitIn(cwd, "add", "-A");
  gitIn(cwd, "commit", "-m", "base");
  const baseSha = gitIn(cwd, "rev-parse", "HEAD");
  gitIn(cwd, "update-ref", "refs/remotes/origin/main", baseSha);
  gitIn(cwd, "checkout", "-b", "ticket/demo-01");
  const env = cleanAffectedEnv({ PATH: `${binDir}:${process.env.PATH ?? ""}` });
  return { cwd, baseSha, binDir, env };
}

type ReceiptEntry = {
  gate: string;
  status: string;
  kind?: string;
  reason?: string;
  metrics?: Record<string, unknown>;
  evidence?: Record<string, unknown>;
};

type ParsedReceipt = { verdict: string; results: ReceiptEntry[] };

async function runG13PrePr(repo: {
  cwd: string;
  baseSha: string;
  env: Record<string, string | undefined>;
}): Promise<{ code: number; stdout: string; stderr: string; receipt: ParsedReceipt }> {
  const receiptPath = ".superman-ci/g13-receipt.json";
  const outcome = await run(["gate", "pre-pr", "--base", repo.baseSha, "--gate", "G13", "--receipt", receiptPath], {
    cwd: repo.cwd,
    host: nodeHost(),
    env: repo.env,
  });
  const fullReceiptPath = join(repo.cwd, receiptPath);
  const receipt: ParsedReceipt = existsSync(fullReceiptPath)
    ? (JSON.parse(readFileSync(fullReceiptPath, "utf8")) as ParsedReceipt)
    : { verdict: "", results: [] };
  return { code: outcome.code, stdout: outcome.stdout, stderr: outcome.stderr, receipt };
}

function g13Of(receipt: ParsedReceipt): ReceiptEntry | undefined {
  return receipt.results.find((entry) => entry.gate === "G13");
}

describe("G13 declared comment sources", () => {
  test("gate pre-pr fails G13 naming a held language with no declaration, and accepts a source or n/a with a reason", async () => {
    const undeclared = makeCommentRepo({ files: { "lib/app.py": "# one\nx = 1  # two\n" } });
    const refused = await runG13PrePr(undeclared);
    expect(refused.code).toBe(1);
    const entry = g13Of(refused.receipt);
    expect(entry?.status).toBe("fail");
    expect(entry?.reason).toContain('language "python"');
    expect(entry?.reason).toContain("n/a");

    const declared = makeCommentRepo({
      files: { "lib/app.py": "# one\nx = 1  # two\n", "config/app.yaml": "ok: true\n" },
      commentsSources: {
        ...BUILTIN_SOURCES,
        python: { status: "n/a", reason: "python comments are reviewed elsewhere" },
      },
    });
    const accepted = await runG13PrePr(declared);
    expect(accepted.code, accepted.stderr).toBe(0);
    expect(g13Of(accepted.receipt)?.evidence?.sources).toEqual([
      { language: "json", source: "builtin" },
      { language: "python", source: "n/a", reason: "python comments are reviewed elsewhere" },
      { language: "yaml", source: "builtin" },
    ]);

    const blank = makeCommentRepo({
      files: { "lib/app.py": "# one\n" },
      commentsSources: { ...BUILTIN_SOURCES, python: { status: "n/a", reason: "   " } },
    });
    const blankRefused = await runG13PrePr(blank);
    expect(blankRefused.code).toBe(1);
    expect(g13Of(blankRefused.receipt)?.reason).toContain('language "python"');
    expect(g13Of(blankRefused.receipt)?.reason).toContain("empty reason");
  });

  test("a language whose every tracked file is outside the scope needs no declaration", async () => {
    const repo = makeCommentRepo({
      baseline: defaultBaseline({ exclude: ["vendor/**"] }),
      files: { "vendor/lib.py": "# vendor prose comment\n" },
    });
    const res = await runG13PrePr(repo);
    expect(res.code, res.stderr).toBe(0);
    expect(g13Of(res.receipt)?.evidence?.sources).not.toEqual(
      expect.arrayContaining([expect.objectContaining({ language: "python" })]),
    );
  });

  test("gate pre-pr counts a declared external source's comments against the baseline and names it in the receipt", async () => {
    const repo = makeCommentRepo({
      commentsSources: {
        ...BUILTIN_SOURCES,
        python: { kind: "external", command: ["comment-source"], canary: PY_CANARY },
      },
      fakeSources: { "comment-source": "ok" },
      baseline: defaultBaseline({ counts: { "lib/a.py": 2 } }),
      files: { "lib/a.py": "# one\nx = 1  # two\n" },
    });
    const res = await runG13PrePr(repo);
    expect(res.code, res.stderr).toBe(0);
    expect(g13Of(res.receipt)).toMatchObject({
      gate: "G13",
      status: "pass",
      metrics: { scannedFiles: 3, proseComments: 2 },
      evidence: {
        sources: [
          { language: "json", source: "builtin" },
          { language: "python", source: "external", command: ["comment-source"] },
        ],
      },
    });
  });

  test("gate pre-pr fails G13 when a declared external source reports anything but the canary's known set", async () => {
    for (const mode of ["wrong-canary", "drop-canary"]) {
      const repo = makeCommentRepo({
        commentsSources: {
          ...BUILTIN_SOURCES,
          python: { kind: "external", command: ["comment-source"], canary: PY_CANARY },
        },
        fakeSources: { "comment-source": mode },
        files: { "lib/a.py": "# one\n" },
      });
      const res = await runG13PrePr(repo);
      expect(res.code, mode).toBe(1);
      expect(g13Of(res.receipt)?.status).toBe("fail");
      expect(g13Of(res.receipt)?.reason).toContain("python canary");
    }
  });

  test("gate pre-pr fails G13 when a declared external source gives no result for a handed file", async () => {
    const repo = makeCommentRepo({
      commentsSources: {
        ...BUILTIN_SOURCES,
        python: { kind: "external", command: ["comment-source"], canary: PY_CANARY },
      },
      fakeSources: { "comment-source": "missing-file" },
      files: { "lib/a.py": "# one\n", "lib/b.py": "# two\n" },
    });
    const res = await runG13PrePr(repo);
    expect(res.code).toBe(1);
    expect(g13Of(res.receipt)?.status).toBe("fail");
    expect(g13Of(res.receipt)?.reason).toContain("gave no result for lib/b.py");
  });

  test("gate pre-pr matches an external source's comments against the directive list for its language and counts inline suppressions as prose", async () => {
    const safetyDirective = {
      language: "python",
      pattern: "^#\\s*SAFETY:",
      position: "any",
      allowTrailingText: true,
      reason: "safety note a pinned tool reads",
    };
    const directiveBaseline = defaultBaseline({ directives: [safetyDirective], counts: { "lib/a.py": 1 } });
    const repo = makeCommentRepo({
      commentsSources: {
        ...BUILTIN_SOURCES,
        python: { kind: "external", command: ["comment-source"], canary: PY_CANARY },
      },
      fakeSources: { "comment-source": "ok" },
      baseline: directiveBaseline,
      files: { "lib/a.py": "# SAFETY: reviewed\nx = 1  # two\n" },
    });
    const res = await runG13PrePr(repo);
    expect(res.code, res.stderr).toBe(0);
    expect(g13Of(res.receipt)).toMatchObject({ status: "pass", metrics: { proseComments: 1 } });

    const suppressed = makeCommentRepo({
      commentsSources: {
        ...BUILTIN_SOURCES,
        python: { kind: "external", command: ["comment-source"], canary: PY_CANARY },
      },
      fakeSources: { "comment-source": "ok" },
      baseline: defaultBaseline({ directives: [safetyDirective] }),
      files: { "lib/a.py": "# SAFETY: noqa\n" },
    });
    const suppressedRes = await runG13PrePr(suppressed);
    expect(suppressedRes.code).toBe(1);
    expect(g13Of(suppressedRes.receipt)?.reason).toContain("lib/a.py:1:");

    const inlineDirective = makeCommentRepo({
      commentsSources: {
        ...BUILTIN_SOURCES,
        python: { kind: "external", command: ["comment-source"], canary: PY_CANARY },
      },
      fakeSources: { "comment-source": "ok" },
      baseline: defaultBaseline({
        directives: [
          {
            language: "python",
            pattern: "^#\\s*noqa",
            position: "any",
            allowTrailingText: true,
            reason: "not a real directive",
          },
        ],
      }),
      files: { "lib/a.py": "# noqa\n" },
    });
    const inlineRes = await runG13PrePr(inlineDirective);
    expect(inlineRes.code).toBe(1);
    expect(g13Of(inlineRes.receipt)?.reason).toContain("forbidden inline suppression keyword");
  });

  test("gate pre-pr fails G13 as a missing tool when a declared external source is not on PATH", async () => {
    const repo = makeCommentRepo({
      commentsSources: {
        ...BUILTIN_SOURCES,
        python: { kind: "external", command: ["no-such-comment-source-xyz"], canary: PY_CANARY },
      },
      files: { "lib/a.py": "# one\n" },
    });
    const res = await runG13PrePr(repo);
    expect(res.code).toBe(1);
    const entry = g13Of(res.receipt);
    expect(entry?.status).toBe("fail");
    expect(entry?.kind).toBe("missing-tool");
    expect(entry?.reason).toContain("no-such-comment-source-xyz");
    expect(entry?.reason).not.toContain("n/a");
  });

  test("gate pre-pr fails G13 as a missing tool when the Python source's executable is absent", async () => {
    const repo = makeCommentRepo({
      commentsSources: { ...BUILTIN_SOURCES, python: pythonCommentSource() },
      files: { "lib/a.py": "# one\n" },
    });
    symlinkSync(executableOnPath("git"), join(repo.binDir, "git"));
    repo.env.PATH = repo.binDir;
    const res = await runG13PrePr(repo);
    expect(res.code).toBe(1);
    const entry = g13Of(res.receipt);
    expect(entry?.status).toBe("fail");
    expect(entry?.kind).toBe("missing-tool");
    expect(entry?.reason).toContain("python3");
  });

  test("gate pre-pr fails G13 as a missing tool when the Rust toolchain is absent", async () => {
    const repo = makeCommentRepo({
      commentsSources: { ...BUILTIN_SOURCES, rust: rustCommentSource() },
      files: { "lib/a.rs": "// one\n" },
    });
    symlinkSync(executableOnPath("git"), join(repo.binDir, "git"));
    symlinkSync(process.execPath, join(repo.binDir, "node"));
    repo.env.PATH = repo.binDir;
    const res = await runG13PrePr(repo);
    expect(res.code).toBe(1);
    const entry = g13Of(res.receipt);
    expect(entry?.status).toBe("fail");
    expect(entry?.kind).toBe("missing-tool");
    expect(entry?.reason).toContain("rustc");
  });

  test("gate pre-pr keeps the first external source failure's kind when several sources fail", async () => {
    const repo = makeCommentRepo({
      commentsSources: {
        ...BUILTIN_SOURCES,
        python: { kind: "external", command: ["no-such-comment-source-xyz"], canary: PY_CANARY },
        rust: { kind: "external", command: ["comment-source"], canary: PY_CANARY },
      },
      fakeSources: { "comment-source": "wrong-canary" },
      files: { "lib/a.py": "# one\n", "lib/b.rs": "// two\n" },
    });
    const res = await runG13PrePr(repo);
    expect(res.code).toBe(1);
    expect(g13Of(res.receipt)?.kind).toBe("missing-tool");
    expect(g13Of(res.receipt)?.reason).toContain("no-such-comment-source-xyz");
  });
});
