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
import { evaluateCommentSnapshot, evaluatePreCommitComments } from "../src/gates/commentGate.ts";
import { preCommit } from "../src/gates/preCommit.ts";
import { configTemplate } from "../src/templates/config.ts";
import { cleanAffectedEnv, gitIn } from "./support/affectedEnv.ts";
import { nodeHost, responderHost } from "./support/execHost.ts";

vi.setConfig({ testTimeout: 660_000, hookTimeout: 660_000 });

const BASELINE_PATH = ".superman/comment-baselines.json";
const FIXED_NOW = () => new Date("2026-12-16T10:00:00.000Z");
const BUILTIN_SOURCES = {
  typescript: { kind: "builtin" },
  javascript: { kind: "builtin" },
  yaml: { kind: "builtin" },
  json: { kind: "builtin" },
} as const;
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

function baselineJson(overrides?: Record<string, unknown>): string {
  return `${JSON.stringify({ version: 1, exclude: ["pnpm-lock.yaml"], directives: [], counts: {}, ...overrides }, null, 2)}\n`;
}

function installPassTools(binDir: string): void {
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

type SymlinkRepo = {
  cwd: string;
  baseSha: string;
  env: Record<string, string | undefined>;
};

function createSymlinkRepo(options?: {
  baseline?: string;
  files?: Record<string, string>;
  sources?: Record<string, unknown> | null;
  branch?: string;
  withTools?: boolean;
}): SymlinkRepo {
  const cwd = mkdtempSync(join(tmpdir(), "superman-g13-symlinks-"));
  const binDir = mkdtempSync(join(tmpdir(), "superman-g13-symlinks-bin-"));
  tempDirs.push(cwd, binDir);
  if (options?.withTools) installPassTools(binDir);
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
  gates.comments =
    options?.sources === null ? { enabled: true } : { enabled: true, sources: options?.sources ?? BUILTIN_SOURCES };
  writeFiles(cwd, {
    "superman.config.json": `${JSON.stringify(config, null, 2)}\n`,
    ".gitignore": "node_modules/\n.superman-ci/\n",
    ".scratch/demo/spec.md": "# Demo\n",
    ".scratch/demo/issues/01-feature.md":
      "# 01: Feature\n\n**Blocked by:** None\n\n**Status:** ready-for-agent\n\n**Kind:** behavior\n",
    ".superman/ci/tool-assets.json": `${TOOL_ASSETS}\n`,
    [BASELINE_PATH]: options?.baseline ?? baselineJson(),
    ...(options?.files ?? {}),
  });
  gitIn(cwd, "add", "-A");
  gitIn(cwd, "commit", "-m", "base");
  const baseSha = gitIn(cwd, "rev-parse", "HEAD");
  gitIn(cwd, "update-ref", "refs/remotes/origin/main", baseSha);
  if (options?.branch !== "main") {
    gitIn(cwd, "checkout", "-b", options?.branch ?? "ticket/demo-01");
  }
  const env = cleanAffectedEnv(options?.withTools ? { PATH: `${binDir}:${process.env.PATH ?? ""}` } : {});
  return { cwd, baseSha, env };
}

type ReceiptEntry = {
  gate: string;
  status: string;
  kind?: string;
  reason?: string;
  metrics?: Record<string, unknown>;
  evidence?: Record<string, unknown>;
};

type ParsedReceipt = {
  verdict: string;
  results: ReceiptEntry[];
};

async function runG13Stage(
  repo: SymlinkRepo,
  stage: "pre-pr" | "ci" | "nightly",
  options?: { extraArgs?: readonly string[]; env?: Record<string, string | undefined> },
): Promise<{ code: number; stdout: string; stderr: string; receipt: ParsedReceipt }> {
  const receiptPath = `.superman-ci/g13-${stage}.json`;
  const args = [
    "gate",
    stage,
    "--base",
    repo.baseSha,
    "--gate",
    "G13",
    "--receipt",
    receiptPath,
    ...(options?.extraArgs ?? []),
  ];
  const outcome = await run(args, { cwd: repo.cwd, host: nodeHost(), env: options?.env ?? repo.env });
  const fullReceiptPath = join(repo.cwd, receiptPath);
  const receipt: ParsedReceipt = existsSync(fullReceiptPath)
    ? (JSON.parse(readFileSync(fullReceiptPath, "utf8")) as ParsedReceipt)
    : { verdict: "", results: [] };
  return { code: outcome.code, stdout: outcome.stdout, stderr: outcome.stderr, receipt };
}

function readLatestPreCommitReceipt(cwd: string): ParsedReceipt {
  const dir = join(cwd, ".git", "superman", "receipts");
  const files = readdirSync(dir)
    .filter((name) => name.startsWith("gate.pre-commit-"))
    .sort();
  return JSON.parse(readFileSync(join(dir, files[files.length - 1]), "utf8")) as ParsedReceipt;
}

function g13Of(receipt: ParsedReceipt): ReceiptEntry | undefined {
  return receipt.results.find((entry) => entry.gate === "G13");
}

function ciPushEnv(repo: SymlinkRepo, headSha: string): Record<string, string | undefined> {
  const eventPath = join(repo.cwd, ".superman-ci", "event.json");
  writeFiles(repo.cwd, { ".superman-ci/event.json": "{}\n" });
  return {
    ...repo.env,
    GITHUB_ACTIONS: "true",
    GITHUB_EVENT_NAME: "push",
    GITHUB_REF: "refs/heads/main",
    GITHUB_SHA: headSha,
    GITHUB_EVENT_PATH: eventPath,
  };
}

describe("G13 tracked symlink refusal across stages", () => {
  test("gate pre-pr fails G13 and names src/linked.ts as a tracked symlink when it links to a commented regular file", async () => {
    const repo = createSymlinkRepo({
      baseline: baselineJson({ counts: { "src/real.ts": 1 } }),
      files: { "src/real.ts": "// one prose comment\nexport const value = 1;\n" },
    });
    symlinkSync("real.ts", join(repo.cwd, "src/linked.ts"));
    gitIn(repo.cwd, "add", "src/linked.ts");
    gitIn(repo.cwd, "commit", "-m", "track symlink");

    const res = await runG13Stage(repo, "pre-pr");
    expect(res.code).toBe(1);
    expect(res.receipt.verdict).toBe("fail");
    expect(g13Of(res.receipt)).toMatchObject({
      gate: "G13",
      status: "fail",
      kind: "policy-refusal",
      reason: "G13: src/linked.ts: tracked symlink is not allowed inside G13 scope",
      metrics: { scannedFiles: 4, excludedFiles: 0, proseComments: 1, failures: 1 },
      evidence: {
        findings: [
          {
            file: "src/linked.ts",
            message: "G13: src/linked.ts: tracked symlink is not allowed inside G13 scope",
          },
        ],
      },
    });
  });

  test("gate pre-commit fails G13 and names src/linked.ts as a tracked symlink when the symlink is staged", async () => {
    const repo = createSymlinkRepo({
      withTools: true,
      baseline: baselineJson({ counts: { "src/real.ts": 1 } }),
      files: { "src/real.ts": "// one prose comment\nexport const value = 1;\n" },
    });
    symlinkSync("real.ts", join(repo.cwd, "src/linked.ts"));
    gitIn(repo.cwd, "add", "src/linked.ts");

    const outcome = await preCommit(repo.cwd, { host: nodeHost(), env: repo.env, now: FIXED_NOW });
    expect(outcome.code).toBe(1);
    expect(outcome.stderr).toContain("src/linked.ts");
    expect(outcome.stderr).toContain("tracked symlink");
    const receipt = readLatestPreCommitReceipt(repo.cwd);
    expect(g13Of(receipt)).toMatchObject({
      gate: "G13",
      status: "fail",
      kind: "policy-refusal",
      reason: "G13: src/linked.ts: tracked symlink is not allowed inside G13 scope",
      metrics: { scannedFiles: 0, excludedFiles: 0, proseComments: 0, failures: 1 },
    });
  });

  test("gate pre-commit fails G13 when a tracked regular file is replaced with a staged symlink", async () => {
    const repo = createSymlinkRepo({
      withTools: true,
      files: { "src/clean.ts": "export const clean = 1;\n", "src/linked.ts": "export const value = 2;\n" },
    });
    rmSync(join(repo.cwd, "src/linked.ts"));
    symlinkSync("clean.ts", join(repo.cwd, "src/linked.ts"));
    gitIn(repo.cwd, "add", "src/linked.ts");

    const outcome = await preCommit(repo.cwd, { host: nodeHost(), env: repo.env, now: FIXED_NOW });
    expect(outcome.code).toBe(1);
    const receipt = readLatestPreCommitReceipt(repo.cwd);
    expect(g13Of(receipt)).toMatchObject({
      gate: "G13",
      status: "fail",
      kind: "policy-refusal",
      reason: "G13: src/linked.ts: tracked symlink is not allowed inside G13 scope",
    });
  });

  test("gate pre-commit does not fail G13 when a tracked symlink is staged for deletion", async () => {
    const repo = createSymlinkRepo({
      withTools: true,
      files: { "src/clean.ts": "export const clean = 1;\n" },
    });
    symlinkSync("clean.ts", join(repo.cwd, "src/linked.ts"));
    gitIn(repo.cwd, "add", "src/linked.ts");
    gitIn(repo.cwd, "commit", "-m", "track symlink");
    gitIn(repo.cwd, "rm", "src/linked.ts");

    const outcome = await preCommit(repo.cwd, { host: nodeHost(), env: repo.env, now: FIXED_NOW });
    expect(outcome.code, outcome.stderr).toBe(0);
    const receipt = readLatestPreCommitReceipt(repo.cwd);
    expect(g13Of(receipt)?.status).toBe("n/a");
  });

  test("gate ci fails G13 and names src/linked.ts as a tracked symlink through full evaluation", async () => {
    const repo = createSymlinkRepo({
      branch: "main",
      baseline: baselineJson({ counts: { "src/real.ts": 1 } }),
      files: { "src/real.ts": "// one prose comment\nexport const value = 1;\n" },
    });
    symlinkSync("real.ts", join(repo.cwd, "src/linked.ts"));
    gitIn(repo.cwd, "add", "src/linked.ts");
    gitIn(repo.cwd, "commit", "-m", "track symlink");
    const headSha = gitIn(repo.cwd, "rev-parse", "HEAD");

    const res = await runG13Stage(repo, "ci", { env: ciPushEnv(repo, headSha) });
    expect(res.code).toBe(1);
    expect(res.receipt.verdict).toBe("fail");
    expect(g13Of(res.receipt)).toMatchObject({
      gate: "G13",
      status: "fail",
      kind: "policy-refusal",
      reason: "G13: src/linked.ts: tracked symlink is not allowed inside G13 scope",
      metrics: { scannedFiles: 4, excludedFiles: 0, proseComments: 1, failures: 1 },
    });
  });

  test("gate nightly fails G13 and names src/linked.ts as a tracked symlink through full evaluation", async () => {
    const repo = createSymlinkRepo({
      branch: "main",
      baseline: baselineJson({ counts: { "src/real.ts": 1 } }),
      files: { "src/real.ts": "// one prose comment\nexport const value = 1;\n" },
    });
    symlinkSync("real.ts", join(repo.cwd, "src/linked.ts"));
    gitIn(repo.cwd, "add", "src/linked.ts");
    gitIn(repo.cwd, "commit", "-m", "track symlink");

    const res = await runG13Stage(repo, "nightly");
    expect(res.code).toBe(1);
    expect(res.receipt.verdict).toBe("fail");
    expect(g13Of(res.receipt)).toMatchObject({
      gate: "G13",
      status: "fail",
      kind: "policy-refusal",
      reason: "G13: src/linked.ts: tracked symlink is not allowed inside G13 scope",
      metrics: { scannedFiles: 4, excludedFiles: 0, proseComments: 1, failures: 1 },
    });
  });

  test("comments record refuses to write the baseline when an in-scope tracked symlink exists", async () => {
    const original = baselineJson();
    const repo = createSymlinkRepo({
      baseline: original,
      files: { "src/clean.ts": "export const value = 1;\n" },
    });
    symlinkSync("clean.ts", join(repo.cwd, "src/linked.ts"));
    gitIn(repo.cwd, "add", "src/linked.ts");
    gitIn(repo.cwd, "commit", "-m", "track symlink");

    const res = await run(["comments", "record"], { cwd: repo.cwd, host: nodeHost(), env: repo.env });
    expect(res.code).toBe(1);
    expect(res.stderr).toBe("G13: src/linked.ts: tracked symlink is not allowed inside G13 scope\n");
    expect(readFileSync(join(repo.cwd, BASELINE_PATH), "utf8")).toBe(original);
  });
});

describe("G13 tracked symlink target independence and no link following", () => {
  test.each([
    {
      label: "links to a clean file with zero prose comments",
      setup: (cwd: string) => {
        writeFiles(cwd, { "src/clean.ts": "export const clean = 1;\n" });
        symlinkSync("clean.ts", join(cwd, "src/linked.ts"));
      },
    },
    {
      label: "links to a path outside the repository",
      setup: (cwd: string) => {
        const outsideDir = mkdtempSync(join(tmpdir(), "superman-g13-outside-"));
        tempDirs.push(outsideDir);
        const outsideFile = join(outsideDir, "secret.ts");
        writeFileSync(outsideFile, "/* unterminated outside file\n", "utf8");
        mkdirSync(join(cwd, "src"), { recursive: true });
        symlinkSync(outsideFile, join(cwd, "src/linked.ts"));
      },
    },
    {
      label: "is a dangling symlink",
      setup: (cwd: string) => {
        mkdirSync(join(cwd, "src"), { recursive: true });
        symlinkSync("does-not-exist.ts", join(cwd, "src/linked.ts"));
      },
    },
    {
      label: "links to a directory",
      setup: (cwd: string) => {
        writeFiles(cwd, { "src/subdir/nested.ts": "export const nested = 1;\n" });
        symlinkSync("subdir", join(cwd, "src/linked.ts"));
      },
    },
    {
      label: "links to an excluded file with unreconcilable syntax",
      setup: (cwd: string) => {
        writeFiles(cwd, { "fixtures/unreconcilable.ts": "/* unterminated block\n" });
        mkdirSync(join(cwd, "src"), { recursive: true });
        symlinkSync("../fixtures/unreconcilable.ts", join(cwd, "src/linked.ts"));
      },
    },
  ])("gate ci fails G13 with the same finding and reads no target when src/linked.ts $label", async ({ setup }) => {
    const repo = createSymlinkRepo({
      branch: "main",
      baseline: baselineJson({ exclude: ["pnpm-lock.yaml", "fixtures/**"] }),
    });
    setup(repo.cwd);
    gitIn(repo.cwd, "add", "-A");
    gitIn(repo.cwd, "commit", "-m", "track symlink");
    const headSha = gitIn(repo.cwd, "rev-parse", "HEAD");

    const res = await runG13Stage(repo, "ci", { env: ciPushEnv(repo, headSha) });
    expect(res.code).toBe(1);
    expect(g13Of(res.receipt)).toMatchObject({
      gate: "G13",
      status: "fail",
      kind: "policy-refusal",
      reason: "G13: src/linked.ts: tracked symlink is not allowed inside G13 scope",
      metrics: { proseComments: 0, failures: 1 },
    });
  });

  test("evaluatePreCommitComments refuses a staged symlink without reading its blob", async () => {
    const { host, calls } = responderHost([
      [
        (call) => call.program === "git" && call.args[0] === "ls-files" && call.args[4] === BASELINE_PATH,
        () => ({ status: 0, stdout: `100644 deadbeef 0\t${BASELINE_PATH}\0` }),
      ],
      [
        (call) => call.program === "git" && call.args[0] === "show" && call.args[1] === `:${BASELINE_PATH}`,
        () => ({ status: 0, stdout: baselineJson() }),
      ],
      [
        (call) => call.program === "git" && call.args[0] === "ls-files" && call.args[4] === "src/linked.ts",
        () => ({ status: 0, stdout: "120000 deadbeef 0\tsrc/linked.ts\0" }),
      ],
    ]);

    const result = await evaluatePreCommitComments({
      root: process.cwd(),
      commentsConfig: { enabled: true, sources: BUILTIN_SOURCES },
      entries: [{ status: "A", path: "src/linked.ts" }],
      gitTarget: { host },
    });

    expect(result).toMatchObject({
      gate: "G13",
      status: "fail",
      kind: "policy-refusal",
      reason: "G13: src/linked.ts: tracked symlink is not allowed inside G13 scope",
      metrics: { scannedFiles: 0, excludedFiles: 0, proseComments: 0, failures: 1 },
    });
    expect(calls.some((call) => call.args[0] === "show" && call.args[1] === ":src/linked.ts")).toBe(false);
  });

  test("evaluateCommentSnapshot refuses a tracked symlink when comments sources config is omitted", async () => {
    const root = mkdtempSync(join(tmpdir(), "superman-g13-nosrc-"));
    tempDirs.push(root);
    writeFiles(root, { [BASELINE_PATH]: baselineJson() });

    const result = await evaluateCommentSnapshot({
      commentsConfig: { enabled: true },
      scanRoot: root,
      trackedModes: new Map([
        [BASELINE_PATH, "100644"],
        ["src/linked.ts", "120000"],
      ]),
    });

    expect(result).toMatchObject({
      gate: "G13",
      status: "fail",
      kind: "policy-refusal",
      reason: expect.stringContaining("G13: src/linked.ts: tracked symlink is not allowed inside G13 scope"),
    });
  });

  test("gate pre-pr refuses a tracked symlink whose language is declared n/a with a blank reason", async () => {
    const repo = createSymlinkRepo({
      sources: { ...BUILTIN_SOURCES, csharp: { status: "n/a", reason: "   " } },
      files: { "src/clean.ts": "export const value = 1;\n" },
    });
    symlinkSync("clean.ts", join(repo.cwd, "src/linked.cs"));
    gitIn(repo.cwd, "add", "src/linked.cs");
    gitIn(repo.cwd, "commit", "-m", "track cs symlink");

    const res = await runG13Stage(repo, "pre-pr");
    expect(res.code).toBe(1);
    expect(g13Of(res.receipt)).toMatchObject({
      gate: "G13",
      status: "fail",
      kind: "policy-refusal",
      reason: "G13: src/linked.cs: tracked symlink is not allowed inside G13 scope",
    });
  });
});

describe("G13 out-of-scope, unclaimed, and n/a tracked symlinks", () => {
  test("gate pre-pr result is unchanged by a tracked symlink placed outside scope by baseline exclude", async () => {
    const repo = createSymlinkRepo({
      baseline: baselineJson({ exclude: ["pnpm-lock.yaml", "vendor/**"] }),
      files: { "src/clean.ts": "export const value = 1;\n" },
    });
    const before = await runG13Stage(repo, "pre-pr");
    expect(before.code, before.stderr).toBe(0);

    mkdirSync(join(repo.cwd, "vendor"), { recursive: true });
    symlinkSync("../src/clean.ts", join(repo.cwd, "vendor/linked.ts"));
    gitIn(repo.cwd, "add", "vendor/linked.ts");
    gitIn(repo.cwd, "commit", "-m", "track excluded symlink");

    const after = await runG13Stage(repo, "pre-pr");
    expect(after.code, after.stderr).toBe(0);
    expect(g13Of(after.receipt)).toEqual(g13Of(before.receipt));
  });

  test("gate pre-pr result is unchanged by a tracked symlink whose extension no comment source claims", async () => {
    const repo = createSymlinkRepo({
      files: { "src/clean.ts": "export const value = 1;\n", "docs/readme.md": "# Readme\n" },
    });
    const before = await runG13Stage(repo, "pre-pr");
    expect(before.code, before.stderr).toBe(0);

    symlinkSync("readme.md", join(repo.cwd, "docs/linked.md"));
    gitIn(repo.cwd, "add", "docs/linked.md");
    gitIn(repo.cwd, "commit", "-m", "track markdown symlink");

    const after = await runG13Stage(repo, "pre-pr");
    expect(after.code, after.stderr).toBe(0);
    expect(g13Of(after.receipt)).toEqual(g13Of(before.receipt));
  });

  test("gate pre-pr result is unchanged by a tracked symlink whose language protected config declares n/a", async () => {
    const repo = createSymlinkRepo({
      sources: { ...BUILTIN_SOURCES, csharp: { status: "n/a", reason: "no dotnet SDK provisioned" } },
      files: { "src/clean.ts": "export const value = 1;\n" },
    });
    const before = await runG13Stage(repo, "pre-pr");
    expect(before.code, before.stderr).toBe(0);

    symlinkSync("clean.ts", join(repo.cwd, "src/linked.cs"));
    gitIn(repo.cwd, "add", "src/linked.cs");
    gitIn(repo.cwd, "commit", "-m", "track n/a language symlink");

    const after = await runG13Stage(repo, "pre-pr");
    expect(after.code, after.stderr).toBe(0);
    expect(g13Of(after.receipt)).toEqual(g13Of(before.receipt));
  });

  test.each([
    {
      label: "placed outside scope by baseline exclude",
      path: "vendor/linked.ts",
      setup: (cwd: string) => {
        mkdirSync(join(cwd, "vendor"), { recursive: true });
        symlinkSync("../src/clean.ts", join(cwd, "vendor/linked.ts"));
      },
    },
    {
      label: "whose extension no comment source claims",
      path: "docs/linked.md",
      setup: (cwd: string) => {
        symlinkSync("readme.md", join(cwd, "docs/linked.md"));
      },
    },
    {
      label: "whose language protected config declares n/a",
      path: "src/linked.cs",
      setup: (cwd: string) => {
        symlinkSync("clean.ts", join(cwd, "src/linked.cs"));
      },
    },
  ])("gate pre-commit result is unchanged by a staged symlink $label", async ({ path, setup }) => {
    const repo = createSymlinkRepo({
      withTools: true,
      baseline: baselineJson({ exclude: ["pnpm-lock.yaml", "vendor/**"] }),
      sources: { ...BUILTIN_SOURCES, csharp: { status: "n/a", reason: "no dotnet SDK provisioned" } },
      files: { "src/clean.ts": "export const value = 1;\n", "docs/readme.md": "# Readme\n" },
    });
    setup(repo.cwd);
    gitIn(repo.cwd, "add", path);

    const outcome = await preCommit(repo.cwd, { host: nodeHost(), env: repo.env, now: FIXED_NOW });
    expect(outcome.code, outcome.stderr).toBe(0);
    const receipt = readLatestPreCommitReceipt(repo.cwd);
    expect(g13Of(receipt)).toMatchObject({
      gate: "G13",
      status: "n/a",
      reason: "no staged comment-scanned files in scope",
      metrics: { scannedFiles: 0, excludedFiles: 0, proseComments: 0 },
      evidence: { baseline: BASELINE_PATH, sources: [] },
    });
  });

  test("evaluatePreCommitComments ignores staged gitlink entries without treating them as tracked symlinks", async () => {
    const { host } = responderHost([
      [
        (call) => call.program === "git" && call.args[0] === "ls-files" && call.args[4] === BASELINE_PATH,
        () => ({ status: 0, stdout: `100644 deadbeef 0\t${BASELINE_PATH}\0` }),
      ],
      [
        (call) => call.program === "git" && call.args[0] === "show" && call.args[1] === `:${BASELINE_PATH}`,
        () => ({ status: 0, stdout: baselineJson() }),
      ],
      [
        (call) => call.program === "git" && call.args[0] === "ls-files" && call.args[4] === "sub/module.ts",
        () => ({ status: 0, stdout: "160000 deadbeef 0\tsub/module.ts\0" }),
      ],
    ]);

    const result = await evaluatePreCommitComments({
      root: process.cwd(),
      commentsConfig: { enabled: true, sources: BUILTIN_SOURCES },
      entries: [{ status: "A", path: "sub/module.ts" }],
      gitTarget: { host },
    });

    expect(result).toEqual({
      gate: "G13",
      status: "n/a",
      reason: "no staged comment-scanned files in scope",
      metrics: { scannedFiles: 0, excludedFiles: 0, proseComments: 0 },
      evidence: { baseline: BASELINE_PATH, sources: [] },
    });
  });
});

describe("G13 regular tracked files alongside symlink enforcement", () => {
  test("gate pre-pr scans regular 100644 and 100755 tracked files and counts prose comments identically", async () => {
    const repo = createSymlinkRepo({
      baseline: baselineJson({ counts: { "src/script.ts": 1 } }),
      files: {
        "src/regular.ts": "export const regular = 1;\n",
        "src/script.ts": "#!/usr/bin/env node\n// counted prose comment\nexport const script = 2;\n",
      },
    });
    chmodSync(join(repo.cwd, "src/script.ts"), 0o755);
    gitIn(repo.cwd, "add", "src/script.ts");
    gitIn(repo.cwd, "commit", "-m", "mark script executable");

    const res = await runG13Stage(repo, "pre-pr");
    expect(res.code, res.stderr).toBe(0);
    expect(g13Of(res.receipt)).toMatchObject({
      gate: "G13",
      status: "pass",
      metrics: { scannedFiles: 5, excludedFiles: 0, proseComments: 1 },
    });
  });
});
