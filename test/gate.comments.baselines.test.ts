import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";
import { run } from "../src/cli.ts";
import { preCommit } from "../src/gates/preCommit.ts";
import { configTemplate } from "../src/templates/config.ts";
import { cleanAffectedEnv, gitIn } from "./support/affectedEnv.ts";
import { nodeHost } from "./support/execHost.ts";

vi.setConfig({ testTimeout: 660_000, hookTimeout: 660_000 });

const BUILTIN_SOURCES = {
  typescript: { kind: "builtin" },
  javascript: { kind: "builtin" },
  yaml: { kind: "builtin" },
  json: { kind: "builtin" },
};

const tempDirs: string[] = [];
const FIXED_NOW = () => new Date("2026-12-13T10:00:00.000Z");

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

function validBaselineFixture(): string {
  return readFileSync(new URL("./fixtures/comment-baselines.valid.json", import.meta.url), "utf8");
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
  const knipPass = JSON.stringify({ files: [], issues: [] });
  const trivyPass = JSON.stringify({ CreatedAt: "2099-01-01T00:00:00Z", Results: [] });
  const scripts: Record<string, string> = {
    archgate: `#!/bin/sh\nif [ "$1" = "--version" ]; then echo 0.61.0; exit 0; fi\nprintf '%s\\n' '${archgatePass}'\n`,
    tsrs: "#!/bin/sh\nexit 0\n",
    biome: `#!/bin/sh\nif [ "$1" = "--version" ]; then echo "Version: 2.6.4"; exit 0; fi\nprintf '%s\\n' '${biomePass}'\n`,
    vitest: `#!/bin/sh\nprintf '%s\\n' '${vitestPass}'\n`,
    knip: `#!/bin/sh\nif [ "$1" = "--version" ]; then echo 6.43.0; exit 0; fi\nprintf '%s\\n' '${knipPass}'\n`,
    jscpd: '#!/bin/sh\nif [ "$1" = "--version" ]; then echo 5.4.2; exit 0; fi\nexit 0\n',
    trivy: `#!/bin/sh\nif [ "$1" = "--version" ]; then echo "Version: 0.76.1"; exit 0; fi\nprintf '%s\\n' '${trivyPass}'\n`,
    pnpm: [
      "#!/bin/sh",
      'if [ "$1" = "--version" ]; then echo 12.16.1; exit 0; fi',
      'case " $* " in',
      `  *" archgate --version "*) echo 0.61.0 ;;`,
      `  *" archgate "*) printf '%s\\n' '${archgatePass}' ;;`,
      `  *" vitest "*) printf '%s\\n' '${vitestPass}' ;;`,
      `  *" biome --version "*) echo "Version: 2.6.4" ;;`,
      `  *" biome "*) printf '%s\\n' '${biomePass}' ;;`,
      `  *" knip --version "*) echo 6.43.0 ;;`,
      `  *" knip "*) printf '%s\\n' '${knipPass}' ;;`,
      `  *" jscpd --version "*) echo 5.4.2 ;;`,
      `  *" trivy --version "*) echo "Version: 0.76.1" ;;`,
      `  *" trivy "*) printf '%s\\n' '${trivyPass}' ;;`,
      "esac",
      "exit 0",
      "",
    ].join("\n"),
  };
  mkdirSync(binDir, { recursive: true });
  for (const [name, content] of Object.entries(scripts)) {
    const file = join(binDir, name);
    writeFileSync(file, content, "utf8");
    chmodSync(file, 0o755);
  }
}

function makeCommentRepo(options?: {
  commentsConfig?: Record<string, unknown> | null;
  baseline?: string | null;
  files?: Record<string, string>;
  branch?: string;
  withTools?: boolean;
}): { cwd: string; baseSha: string; binDir: string; env: Record<string, string | undefined> } {
  const cwd = mkdtempSync(join(tmpdir(), "superman-g13-baselines-"));
  const binDir = mkdtempSync(join(tmpdir(), "superman-g13-baselines-bin-"));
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
  if (options?.commentsConfig !== null) {
    gates.comments = options?.commentsConfig ?? { enabled: true, sources: BUILTIN_SOURCES };
  }
  const initialFiles: Record<string, string> = {
    "superman.config.json": `${JSON.stringify(config, null, 2)}\n`,
    ".gitignore": "node_modules/\n.superman-ci/\n",
    ".scratch/demo/spec.md": "# Demo\n",
    ".scratch/demo/issues/01-feature.md":
      "# 01: Feature\n\n**Blocked by:** None\n\n**Status:** ready-for-agent\n\n**Kind:** behavior\n",
    ...(options?.baseline === null
      ? {}
      : { ".superman/comment-baselines.json": options?.baseline ?? defaultBaseline() }),
    ...(options?.files ?? {}),
  };
  writeFiles(cwd, initialFiles);
  gitIn(cwd, "add", "-A");
  gitIn(cwd, "commit", "-m", "base");
  const baseSha = gitIn(cwd, "rev-parse", "HEAD");
  gitIn(cwd, "update-ref", "refs/remotes/origin/main", baseSha);
  if (options?.branch !== "main") {
    gitIn(cwd, "checkout", "-b", options?.branch ?? "ticket/demo-01");
  }
  const env = cleanAffectedEnv(options?.withTools ? { PATH: `${binDir}:${process.env.PATH ?? ""}` } : {});
  return { cwd, baseSha, binDir, env };
}

type ReceiptEntry = {
  gate: string;
  status: string;
  kind?: string;
  reason?: string;
  durationMs?: number;
  metrics?: Record<string, unknown>;
  evidence?: Record<string, unknown>;
};

type ParsedReceipt = {
  verdict: string;
  results: ReceiptEntry[];
};

async function runG13PrePr(
  repo: { cwd: string; baseSha: string; env: Record<string, string | undefined> },
  gateArg?: string,
): Promise<{ code: number; stdout: string; stderr: string; receipt: ParsedReceipt }> {
  const receiptPath = ".superman-ci/g13-receipt.json";
  const args = ["gate", "pre-pr", "--base", repo.baseSha, "--receipt", receiptPath];
  if (gateArg) args.push("--gate", gateArg);
  const outcome = await run(args, { cwd: repo.cwd, host: nodeHost(), env: repo.env });
  const fullReceiptPath = join(repo.cwd, receiptPath);
  const receipt: ParsedReceipt = existsSync(fullReceiptPath)
    ? (JSON.parse(readFileSync(fullReceiptPath, "utf8")) as ParsedReceipt)
    : { verdict: "", results: [] };
  return { code: outcome.code, stdout: outcome.stdout, stderr: outcome.stderr, receipt };
}

function readLatestPreCommitReceipt(cwd: string): ParsedReceipt {
  const dir = join(cwd, ".git", "superman", "receipts");
  const files = readdirSync(dir)
    .filter((name: string) => name.startsWith("gate.pre-commit-"))
    .sort();
  return JSON.parse(readFileSync(join(dir, files[files.length - 1]), "utf8")) as ParsedReceipt;
}

describe("G13 baseline comparison through superman gate pre-pr", () => {
  test("gate pre-pr passes G13 when a listed file's count equals its baseline and excluded files match the baseline's exclude patterns", async () => {
    const repo = makeCommentRepo({
      baseline: validBaselineFixture(),
      files: {
        "src/legacy.ts": "// one\n// two\nexport const x = 1;\n",
        "pnpm-lock.yaml": "# generated lockfile comment\nlockfileVersion: '9.0'\n",
        "superman.lock.json": '{\n  "x": 1\n}\n',
        "fixtures/ignored.ts": "// excluded fixture comment\nexport const f = 1;\n",
      },
    });
    const res = await runG13PrePr(repo, "G13");
    expect(res.code, res.stderr).toBe(0);
    const g13 = res.receipt.results.find((entry: ReceiptEntry) => entry.gate === "G13");
    expect(g13).toMatchObject({
      gate: "G13",
      status: "pass",
      metrics: { scannedFiles: 3, excludedFiles: 3, proseComments: 2 },
    });
  });

  test("gate pre-pr fails G13 when a listed file exceeds its baseline and names the file, the measured count and the baseline", async () => {
    const repo = makeCommentRepo({
      baseline: defaultBaseline({ counts: { "src/legacy.ts": 2 } }),
      files: { "src/legacy.ts": "// one\n// two\n// three\nexport const x = 1;\n" },
    });
    const res = await runG13PrePr(repo, "G13");
    expect(res.code).toBe(1);
    const g13 = res.receipt.results.find((entry: ReceiptEntry) => entry.gate === "G13");
    expect(g13?.status).toBe("fail");
    expect(g13?.kind).toBe("policy-refusal");
    expect(g13?.reason).toContain("src/legacy.ts");
    expect(g13?.reason).toContain("measured 3");
    expect(g13?.reason).toContain("baseline 2");
    expect(g13?.reason).toContain("docs/adr/");
    expect(g13?.metrics).toMatchObject({ proseComments: 3, failures: 1 });
  });

  test("gate pre-pr fails G13 when a listed file falls below its baseline with the same finding shape", async () => {
    const repo = makeCommentRepo({
      baseline: defaultBaseline({ counts: { "src/legacy.ts": 3 } }),
      files: { "src/legacy.ts": "// only one\nexport const x = 1;\n" },
    });
    const res = await runG13PrePr(repo, "G13");
    expect(res.code).toBe(1);
    const g13 = res.receipt.results.find((entry: ReceiptEntry) => entry.gate === "G13");
    expect(g13?.status).toBe("fail");
    expect(g13?.reason).toContain("src/legacy.ts");
    expect(g13?.reason).toContain("measured 1");
    expect(g13?.reason).toContain("baseline 3");
    expect(g13?.metrics).toMatchObject({ proseComments: 1, failures: 1 });
  });

  test("gate pre-pr fails G13 on an unlisted file's first prose comment and names each prose comment's line", async () => {
    const repo = makeCommentRepo({
      baseline: defaultBaseline({ counts: { "src/listed.ts": 1 } }),
      files: {
        "src/listed.ts": "// listed\nexport const l = 1;\n",
        "src/unlisted.yaml": "a: 1\n# one\n# two\n",
      },
    });
    const res = await runG13PrePr(repo, "G13");
    expect(res.code).toBe(1);
    const g13 = res.receipt.results.find((entry: ReceiptEntry) => entry.gate === "G13");
    expect(g13?.reason).toContain("src/unlisted.yaml:2:");
    expect(g13?.reason).toContain("src/unlisted.yaml:3:");
    expect(g13?.reason).toContain("(baseline 0)");
  });

  test("gate pre-pr fails G13 when the baseline names a file that is no longer tracked", async () => {
    const repo = makeCommentRepo({
      baseline: defaultBaseline({ counts: { "src/gone.ts": 1 } }),
      files: { "config/clean.yaml": "ok: true\n" },
    });
    const res = await runG13PrePr(repo, "G13");
    expect(res.code).toBe(1);
    const g13 = res.receipt.results.find((entry: ReceiptEntry) => entry.gate === "G13");
    expect(g13?.reason).toContain("src/gone.ts");
    expect(g13?.reason).toContain("baseline 1");
    expect(g13?.reason).toContain("no longer tracked");
  });

  test("gate pre-pr fails G13 when the baseline carries a duplicate path or a count that is not a positive integer", async () => {
    const duplicate = makeCommentRepo({
      baseline: '{"version":1,"exclude":[],"directives":[],"counts":{"a.yaml":1,"\\u0061.yaml":2}}\n',
    });
    const dupRes = await runG13PrePr(duplicate, "G13");
    expect(dupRes.code).toBe(1);
    expect(dupRes.receipt.results[0]?.reason).toContain('Duplicate JSON key "a.yaml"');

    for (const count of ["0", "-1", "1.5"]) {
      const bad = makeCommentRepo({
        baseline: `{"version":1,"exclude":[],"directives":[],"counts":{"a.yaml":${count}}}\n`,
      });
      const badRes = await runG13PrePr(bad, "G13");
      expect(badRes.code).toBe(1);
      expect(badRes.receipt.results[0]?.reason).toContain("positive integer");
    }
  });
});

describe("G13 baseline comparison at pre-commit", () => {
  test("gate pre-commit judges staged content against the staged baseline file and ignores unstaged edits", async () => {
    const repo = makeCommentRepo({
      withTools: true,
      baseline: defaultBaseline({ counts: { "config/app.yaml": 1 } }),
      files: { "config/app.yaml": "port: 80\n" },
    });
    writeFiles(repo.cwd, { "config/app.yaml": "port: 443\n# staged comment\n" });
    gitIn(repo.cwd, "add", "config/app.yaml");

    let tick = 1_700_000_000_000;
    const advancingNow = () => {
      tick += 5;
      return new Date(tick);
    };
    const passOutcome = await preCommit(repo.cwd, { host: nodeHost(), env: repo.env, now: advancingNow });
    expect(passOutcome.code, passOutcome.stderr).toBe(0);
    const passReceipt = readLatestPreCommitReceipt(repo.cwd);
    expect(passReceipt.results.find((entry: ReceiptEntry) => entry.gate === "G13")).toMatchObject({
      gate: "G13",
      status: "pass",
      metrics: { scannedFiles: 1, proseComments: 1 },
    });

    writeFiles(repo.cwd, { "config/app.yaml": "port: 443\n# staged comment\n# second staged comment\n" });
    gitIn(repo.cwd, "add", "config/app.yaml");
    writeFiles(repo.cwd, { "config/app.yaml": "port: 443\n# staged comment\n" });
    const failOutcome = await preCommit(repo.cwd, { host: nodeHost(), env: repo.env, now: advancingNow });
    expect(failOutcome.code).toBe(1);
    expect(failOutcome.stderr).toContain("config/app.yaml");
    expect(failOutcome.stderr).toContain("measured 2");
    expect(failOutcome.stderr).toContain("baseline 1");

    writeFiles(repo.cwd, { "config/app.yaml": "port: 443\n# staged comment\n" });
    gitIn(repo.cwd, "add", "config/app.yaml");
    writeFiles(repo.cwd, { "config/app.yaml": "port: 443\n# staged comment\n# unstaged extra\n" });
    const unstagedIgnored = await preCommit(repo.cwd, { host: nodeHost(), env: repo.env, now: advancingNow });
    expect(unstagedIgnored.code, unstagedIgnored.stderr).toBe(0);
  });

  test("gate pre-commit fails G13 when a staged deletion leaves a baseline entry for a file that will no longer be tracked", async () => {
    const repo = makeCommentRepo({
      withTools: true,
      baseline: defaultBaseline({ counts: { "config/gone.yaml": 1 } }),
      files: { "config/gone.yaml": "# one\ngone: true\n", "config/keep.yaml": "keep: true\n" },
    });
    gitIn(repo.cwd, "rm", "config/gone.yaml");
    const outcome = await preCommit(repo.cwd, { host: nodeHost(), env: repo.env, now: FIXED_NOW });
    expect(outcome.code).toBe(1);
    expect(outcome.stderr).toContain("config/gone.yaml");
    expect(outcome.stderr).toContain("no longer be tracked");

    const cleanRepo = makeCommentRepo({
      withTools: true,
      baseline: defaultBaseline(),
      files: { "config/gone.yaml": "# one\ngone: true\n" },
    });
    gitIn(cleanRepo.cwd, "rm", "config/gone.yaml");
    const cleanOutcome = await preCommit(cleanRepo.cwd, { host: nodeHost(), env: cleanRepo.env, now: FIXED_NOW });
    expect(cleanOutcome.code, cleanOutcome.stderr).toBe(0);
  });
});
