import {
  chmodSync,
  cpSync,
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
import { afterAll, afterEach, describe, expect, test, vi } from "vitest";
import { run } from "../src/cli.ts";
import { runStageGate } from "../src/gates/gateRunner.ts";
import { preCommit } from "../src/gates/preCommit.ts";
import { evaluateQualityAccounting } from "../src/mergeReady/qualityAccounting.ts";
import type { NativePlatformId, PairedJobReceipt } from "../src/mergeReady/types.ts";
import { configTemplate } from "../src/templates/config.ts";
import { cleanAffectedEnv, gitIn } from "./support/affectedEnv.ts";
import { affectedConfig } from "./support/changeModel.ts";
import { nodeHost } from "./support/execHost.ts";
import { commitChange, createGateRepo, type GateRepo, runAffectedEntry } from "./support/gateRepo.ts";

vi.setConfig({ testTimeout: 660_000, hookTimeout: 660_000 });

const BUILTIN_SOURCES = {
  typescript: { kind: "builtin" },
  javascript: { kind: "builtin" },
  yaml: { kind: "builtin" },
  json: { kind: "builtin" },
};

const tempDirs: string[] = [];
const suiteTempDirs: string[] = [];
const gateRepos: GateRepo[] = [];
let sharedPassToolsDir: string | undefined;
let sharedGitInitTemplate: string | undefined;
let defaultCommentRepoTemplate: { cwd: string; baseSha: string } | undefined;
const FIXED_NOW = () => new Date("2026-12-13T10:00:00.000Z");
const STRICT_TRIPLE_SLASH_PATTERN =
  "^///\\s*<reference(?:\\s+(?:path|types|lib|no-default-lib|resolution-mode)\\s*=\\s*(?:\"[^\"\\r\\n]*\"|'[^'\\r\\n]*'))+\\s*/>\\s*$";

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  for (const repo of gateRepos.splice(0)) repo.dispose();
});

afterAll(() => {
  for (const dir of suiteTempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  sharedPassToolsDir = undefined;
  sharedGitInitTemplate = undefined;
  defaultCommentRepoTemplate = undefined;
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

function requirePassToolsDir(): string {
  if (!sharedPassToolsDir) {
    sharedPassToolsDir = mkdtempSync(join(tmpdir(), "superman-g13-tools-"));
    suiteTempDirs.push(sharedPassToolsDir);
    installPassTools(sharedPassToolsDir);
  }
  return sharedPassToolsDir;
}

function requireGitInitTemplate(): string {
  if (!sharedGitInitTemplate) {
    sharedGitInitTemplate = mkdtempSync(join(tmpdir(), "superman-g13-init-"));
    suiteTempDirs.push(sharedGitInitTemplate);
    gitIn(sharedGitInitTemplate, "init", "-b", "main");
  }
  return sharedGitInitTemplate;
}

function buildCommentRepoFiles(options?: {
  commentsConfig?: Record<string, unknown> | null;
  baseline?: string | null;
  files?: Record<string, string>;
}): Record<string, string> {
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
  if (options?.commentsConfig === null) delete gates.comments;
  else gates.comments = options?.commentsConfig ?? { enabled: true, sources: BUILTIN_SOURCES };
  return {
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
}

function makeCommentRepo(options?: {
  commentsConfig?: Record<string, unknown> | null;
  baseline?: string | null;
  files?: Record<string, string>;
  branch?: string;
  withTools?: boolean;
}): { cwd: string; baseSha: string; binDir: string; env: Record<string, string | undefined> } {
  const cwd = mkdtempSync(join(tmpdir(), "superman-g13-"));
  tempDirs.push(cwd);
  const binDir = options?.withTools ? requirePassToolsDir() : mkdtempSync(join(tmpdir(), "superman-g13-bin-"));
  if (!options?.withTools) tempDirs.push(binDir);
  const isDefaultTemplate =
    options?.commentsConfig === undefined &&
    options?.baseline === undefined &&
    options?.files === undefined &&
    (options?.branch === undefined || options.branch === "ticket/demo-01");
  let baseSha: string;
  if (isDefaultTemplate) {
    if (!defaultCommentRepoTemplate) {
      const templateDir = mkdtempSync(join(tmpdir(), "superman-g13-tpl-"));
      suiteTempDirs.push(templateDir);
      cpSync(requireGitInitTemplate(), templateDir, { recursive: true, verbatimSymlinks: true });
      writeFiles(templateDir, buildCommentRepoFiles());
      gitIn(templateDir, "add", "-A");
      gitIn(templateDir, "commit", "-m", "base");
      const sha = gitIn(templateDir, "rev-parse", "HEAD");
      gitIn(templateDir, "update-ref", "refs/remotes/origin/main", sha);
      gitIn(templateDir, "checkout", "-b", "ticket/demo-01");
      defaultCommentRepoTemplate = { cwd: templateDir, baseSha: sha };
    }
    cpSync(defaultCommentRepoTemplate.cwd, cwd, { recursive: true, verbatimSymlinks: true });
    baseSha = defaultCommentRepoTemplate.baseSha;
  } else {
    cpSync(requireGitInitTemplate(), cwd, { recursive: true, verbatimSymlinks: true });
    writeFiles(cwd, buildCommentRepoFiles(options));
    gitIn(cwd, "add", "-A");
    gitIn(cwd, "commit", "-m", "base");
    baseSha = gitIn(cwd, "rev-parse", "HEAD");
    gitIn(cwd, "update-ref", "refs/remotes/origin/main", baseSha);
    if (options?.branch !== "main") {
      gitIn(cwd, "checkout", "-b", options?.branch ?? "ticket/demo-01");
    }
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
  scope?: string[];
  inputIntegrity?: { status: string; scope?: string; reason?: string };
};

async function runG13PrePr(
  repo: { cwd: string; baseSha: string; env: Record<string, string | undefined> },
  gateArg?: string,
  extraArgs: readonly string[] = [],
): Promise<{ code: number; stdout: string; stderr: string; receipt: ParsedReceipt }> {
  const receiptPath = ".superman-ci/g13-receipt.json";
  const args = ["gate", "pre-pr", "--base", repo.baseSha, "--receipt", receiptPath, ...extraArgs];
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
    .filter((name) => name.startsWith("gate.pre-commit-"))
    .sort();
  return JSON.parse(readFileSync(join(dir, files[files.length - 1]), "utf8")) as ParsedReceipt;
}

describe("G13 prose-comment gate through superman gate pre-pr", () => {
  test("gate pre-pr fails G13 when a tracked YAML file contains a prose comment", async () => {
    const repo = makeCommentRepo({
      files: {
        "config/settings.yaml": "name: demo\n# explains the port\nport: 8080\n",
      },
    });
    const res = await runG13PrePr(repo, "G13");
    expect(res.code).toBe(1);
    expect(res.receipt.verdict).toBe("fail");
    const g13 = res.receipt.results.find((entry) => entry.gate === "G13");
    expect(g13?.status).toBe("fail");
    expect(g13?.kind).toBe("policy-refusal");
    expect(g13?.reason).toContain("config/settings.yaml:2:");
    expect(g13?.reason).toContain("GLOSSARY.md");
    expect(g13?.reason).toContain("docs/adr/");
    expect(g13?.reason).toContain(".archgate/adrs/WRK-*.md");
  });

  test("gate pre-pr names every prose comment line across YAML, JSON, and JSONC files", async () => {
    const repo = makeCommentRepo({
      files: {
        "config/app.yml": "a: 1 # inline note\nb: 2\n# trailing note\n",
        "config/data.json": '{\n  // line note\n  "x": 1\n}\n',
        "config/settings.jsonc": '{\n  "a": 1,\n  /* block\n     note */\n  "b": 2\n}\n',
      },
    });
    const res = await runG13PrePr(repo, "G13");
    expect(res.code).toBe(1);
    const g13 = res.receipt.results.find((entry) => entry.gate === "G13");
    expect(g13?.reason).toContain("config/app.yml:1:");
    expect(g13?.reason).toContain("config/app.yml:3:");
    expect(g13?.reason).toContain("config/data.json:2:");
    expect(g13?.reason).toContain("config/settings.jsonc:3:");
    expect(g13?.metrics).toMatchObject({ proseComments: 4, failures: 4 });
  });

  test("gate pre-pr passes G13 when # appears inside YAML quoted and block scalars and // or /* appears inside JSON strings", async () => {
    const repo = makeCommentRepo({
      files: {
        "config/safe.yaml": [
          "single: 'not # a comment'",
          'double: "also # not a comment"',
          "plain: https://example.com/a#fragment",
          "script: |",
          "  # bash comment inside block scalar",
          "  echo ok",
          "folded: >-",
          "  # folded scalar text",
          "",
        ].join("\n"),
        "config/safe.json": '{"url":"https://example.com//path","block":"/* literal */"}\n',
        "config/safe.jsonc": '{"url":"https://example.com//path","block":"/* literal */",}\n',
        "config/foo.yaml.bak": "# ignored backup extension\n",
        "config/foo.json.txt": "// ignored text extension\n",
        "config/fooyaml": "# ignored missing dot\n",
      },
    });
    const res = await runG13PrePr(repo, "G13");
    expect(res.code, res.stderr).toBe(0);
    expect(res.receipt.verdict).toBe("pass");
    const g13 = res.receipt.results.find((entry) => entry.gate === "G13");
    expect(g13).toMatchObject({ gate: "G13", status: "pass", metrics: { proseComments: 0, scannedFiles: 5 } });
  });

  test("gate pre-pr fails G13 and names the file when YAML cannot be reconciled", async () => {
    const repo = makeCommentRepo({
      files: {
        "config/broken.yaml": 'key: "unterminated scalar\n',
      },
    });
    const res = await runG13PrePr(repo, "G13");
    expect(res.code).toBe(1);
    const g13 = res.receipt.results.find((entry) => entry.gate === "G13");
    expect(g13?.status).toBe("fail");
    expect(g13?.reason).toContain("config/broken.yaml");
    expect(g13?.reason).toContain("cannot reconcile YAML");
  });

  test("gate pre-pr fails G13 and names the file when JSON or JSONC cannot be reconciled", async () => {
    const repo = makeCommentRepo({
      files: {
        "config/broken.json": '{"a": "unterminated\n',
        "config/broken.jsonc": "{ /* unterminated block\n",
      },
    });
    const res = await runG13PrePr(repo, "G13");
    expect(res.code).toBe(1);
    const g13 = res.receipt.results.find((entry) => entry.gate === "G13");
    expect(g13?.status).toBe("fail");
    expect(g13?.reason).toContain("config/broken.json");
    expect(g13?.reason).toContain("config/broken.jsonc");
  });
});

describe("G13 hardened YAML block-scalar and node-property handling", () => {
  test("gate pre-pr fails G13 when - run: | is followed by sibling env and a prose comment", async () => {
    const repo = makeCommentRepo({
      files: {
        ".github/workflows/ci.yml": [
          "steps:",
          "  - run: |",
          "      # shell comment inside script",
          "      echo ok",
          "    env:",
          "      FOO: bar",
          "    # prose comment after env",
          "",
        ].join("\n"),
      },
    });
    const res = await runG13PrePr(repo, "G13");
    expect(res.code).toBe(1);
    const g13 = res.receipt.results.find((entry) => entry.gate === "G13");
    expect(g13?.reason).toContain(".github/workflows/ci.yml:7:");
    expect(g13?.metrics).toMatchObject({ proseComments: 1 });
  });

  test("gate pre-pr fails G13 when - run: | is immediately followed by a prose comment at the mapping key column", async () => {
    const repo = makeCommentRepo({
      files: {
        ".github/workflows/ci.yml": [
          "steps:",
          "  - run: |",
          "      # shell comment inside script",
          "    # prose comment directly after run",
          "    env:",
          "      FOO: bar",
          "",
        ].join("\n"),
      },
    });
    const res = await runG13PrePr(repo, "G13");
    expect(res.code).toBe(1);
    const g13 = res.receipt.results.find((entry) => entry.gate === "G13");
    expect(g13?.reason).toContain(".github/workflows/ci.yml:4:");
    expect(g13?.metrics).toMatchObject({ proseComments: 1 });
  });

  test("gate pre-pr fails G13 when a block scalar dedents below its content indentation into a prose comment", async () => {
    const repo = makeCommentRepo({
      files: {
        "config/items.yaml": [
          "items:",
          "  - |",
          "      # inside block scalar at col 6",
          "    # prose comment dedented to col 4",
          "",
        ].join("\n"),
      },
    });
    const res = await runG13PrePr(repo, "G13");
    expect(res.code).toBe(1);
    const g13 = res.receipt.results.find((entry) => entry.gate === "G13");
    expect(g13?.reason).toContain("config/items.yaml:4:");
    expect(g13?.metrics).toMatchObject({ proseComments: 1 });
  });

  test("gate pre-pr respects explicit block scalar indent indicator and fails on dedented prose comments", async () => {
    const cleanRepo = makeCommentRepo({
      files: {
        "config/explicit.yaml": [
          "steps:",
          "  - run: |2",
          "        # inside at col 8",
          "      # still inside at col 6",
          "",
        ].join("\n"),
      },
    });
    const clean = await runG13PrePr(cleanRepo, "G13");
    expect(clean.code, clean.stderr).toBe(0);

    const dirtyRepo = makeCommentRepo({
      files: {
        "config/explicit.yaml": [
          "steps:",
          "  - run: |2",
          "        # inside at col 8",
          "      # still inside at col 6",
          "     # prose comment dedented to col 5",
          "",
        ].join("\n"),
      },
    });
    const dirty = await runG13PrePr(dirtyRepo, "G13");
    expect(dirty.code).toBe(1);
    const g13 = dirty.receipt.results.find((entry) => entry.gate === "G13");
    expect(g13?.reason).toContain("config/explicit.yaml:5:");
  });

  test("gate pre-pr does not let mid-value - | open a block scalar before a prose comment", async () => {
    const repo = makeCommentRepo({
      files: {
        "config/plain.yaml": "title: foo - |\n  # prose comment on line 2\n",
      },
    });
    const res = await runG13PrePr(repo, "G13");
    expect(res.code).toBe(1);
    const g13 = res.receipt.results.find((entry) => entry.gate === "G13");
    expect(g13?.reason).toContain("config/plain.yaml:2:");
  });

  test("gate pre-pr skips !tag, !!str, verbatim tag, and &anchor node properties before block and quoted scalars", async () => {
    const cleanRepo = makeCommentRepo({
      files: {
        "config/tagged.yaml": [
          "a: !!str |",
          "  # inside tagged block scalar",
          'b: !custom &ref "quoted # value"',
          "c: !<tag:yaml.org,2002:str> 'single # value'",
          "",
        ].join("\n"),
      },
    });
    const clean = await runG13PrePr(cleanRepo, "G13");
    expect(clean.code, clean.stderr).toBe(0);

    const dirtyRepo = makeCommentRepo({
      files: {
        "config/tagged.yaml": [
          "a: !!str |",
          "  # inside tagged block scalar",
          "# prose comment after tagged block scalar",
          "",
        ].join("\n"),
      },
    });
    const dirty = await runG13PrePr(dirtyRepo, "G13");
    expect(dirty.code).toBe(1);
    const g13 = dirty.receipt.results.find((entry) => entry.gate === "G13");
    expect(g13?.reason).toContain("config/tagged.yaml:3:");
  });
});

describe("G13 baseline exclusion and validation", () => {
  test("gate pre-pr skips files excluded by baseline patterns without reading them", async () => {
    const repo = makeCommentRepo({
      baseline: defaultBaseline({ exclude: ["pnpm-lock.yaml", "generated/**"] }),
      files: {
        "pnpm-lock.yaml": '# generated lockfile comment\nbroken: "unterminated\n',
        "generated/out.json": "{ /* unterminated excluded file\n",
        "config/ok.yaml": "ok: true\n",
      },
    });
    const res = await runG13PrePr(repo, "G13");
    expect(res.code, res.stderr).toBe(0);
    const g13 = res.receipt.results.find((entry) => entry.gate === "G13");
    expect(g13?.status).toBe("pass");
    expect(g13?.metrics).toMatchObject({ excludedFiles: 2, proseComments: 0 });
  });

  test("gate pre-pr fails G13 when the baseline file is missing, malformed or holds an invalid exclude pattern", async () => {
    const missingRepo = makeCommentRepo({ baseline: null });
    const missing = await runG13PrePr(missingRepo, "G13");
    expect(missing.code).toBe(1);
    expect(missing.receipt.results[0]?.reason).toContain("missing or unreadable comment baseline file");

    const malformedRepo = makeCommentRepo({ baseline: "{ not valid json\n" });
    const malformed = await runG13PrePr(malformedRepo, "G13");
    expect(malformed.code).toBe(1);
    expect(malformed.receipt.results[0]?.reason).toContain("malformed comment baseline file");

    const badGlobRepo = makeCommentRepo({ baseline: defaultBaseline({ exclude: ["generated/{a,b}.yaml"] }) });
    const badGlob = await runG13PrePr(badGlobRepo, "G13");
    expect(badGlob.code).toBe(1);
    expect(badGlob.receipt.results[0]?.reason).toContain("exclude entry");
  });

  test("gate pre-pr accepts a valid baseline carrying the strict triple-slash reference directive", async () => {
    const repo = makeCommentRepo({
      baseline: defaultBaseline({
        decision: "ADR 0021",
        directives: [
          {
            language: "typescript",
            pattern: STRICT_TRIPLE_SLASH_PATTERN,
            position: "top",
            allowTrailingText: false,
            reason: "Archgate rule file type reference",
          },
        ],
        counts: { "src/legacy.ts": 2 },
      }),
      files: {
        "config/clean.yaml": "mode: strict\n",
        "src/legacy.ts": "// one\n// two\nexport const legacy = 1;\n",
      },
    });
    const res = await runG13PrePr(repo, "G13");
    expect(res.code, res.stderr).toBe(0);
    expect(res.receipt.results[0]?.status).toBe("pass");
  });

  test("gate pre-pr fails G13 when the baseline file is only untracked on disk or uses an unsafe path", async () => {
    const untrackedRepo = makeCommentRepo({ baseline: null });
    writeFiles(untrackedRepo.cwd, { ".superman/comment-baselines.json": defaultBaseline() });
    const untracked = await runG13PrePr(untrackedRepo, "G13");
    expect(untracked.code).toBe(1);
    expect(untracked.receipt.results[0]?.reason).toContain("missing or unreadable comment baseline file");

    const unsafeRepo = makeCommentRepo({ commentsConfig: { enabled: true, baseline: "../escape.json" } });
    const unsafe = await runG13PrePr(unsafeRepo, "G13");
    expect(unsafe.code).toBe(1);
    expect(unsafe.receipt.results[0]?.reason).toContain("invalid comment baseline path");
    expect(unsafe.receipt.inputIntegrity?.status).toBe("pass");

    const dirtyRepo = makeCommentRepo({ files: { "config/clean.yaml": "ok: true\n" } });
    writeFiles(dirtyRepo.cwd, {
      ".superman/comment-baselines.json": defaultBaseline({ exclude: ["dirty-unstaged.yaml"] }),
    });
    const dirty = await runG13PrePr(dirtyRepo, "G13");
    expect(dirty.code).toBe(1);
    expect(dirty.receipt.inputIntegrity?.status).toBe("fail");
  });
});

describe("G13 staged pre-commit judging", () => {
  test("gate pre-commit judges staged YAML content and ignores unstaged working-tree edits", async () => {
    const repo = makeCommentRepo({ withTools: true, files: { "config/app.yaml": "port: 80\n" } });
    writeFiles(repo.cwd, { "config/app.yaml": "port: 443\n" });
    gitIn(repo.cwd, "add", "config/app.yaml");
    writeFiles(repo.cwd, {
      "config/app.yaml": "port: 443\n# unstaged prose comment\n",
      "config/unstaged.yaml": "# unstaged file comment\nkey: 1\n",
    });

    let tick = 1_700_000_000_000;
    const advancingNow = () => {
      tick += 5;
      return new Date(tick);
    };
    const outcome = await preCommit(repo.cwd, { host: nodeHost(), env: repo.env, now: advancingNow });
    expect(outcome.code, outcome.stderr).toBe(0);
    const receipt = readLatestPreCommitReceipt(repo.cwd);
    const g13 = receipt.results.find((entry) => entry.gate === "G13");
    expect(g13).toMatchObject({
      gate: "G13",
      status: "pass",
      metrics: { scannedFiles: 1, proseComments: 0 },
      evidence: { baseline: ".superman/comment-baselines.json" },
    });
    expect(g13?.durationMs).toBeGreaterThanOrEqual(5);
    expect(g13?.durationMs).toBeLessThan(60_000);
  });

  test("gate pre-commit fails G13 on staged prose comments even when working tree is clean", async () => {
    const repo = makeCommentRepo({ withTools: true, files: { "config/app.yaml": "port: 80\n" } });
    writeFiles(repo.cwd, { "config/app.yaml": "port: 443\n# staged prose comment\n" });
    gitIn(repo.cwd, "add", "config/app.yaml");
    writeFiles(repo.cwd, { "config/app.yaml": "port: 443\n" });

    const outcome = await preCommit(repo.cwd, { host: nodeHost(), env: repo.env, now: FIXED_NOW });
    expect(outcome.code).toBe(1);
    expect(outcome.stderr).toContain("config/app.yaml:2:");
    const receipt = readLatestPreCommitReceipt(repo.cwd);
    expect(receipt.results.find((entry) => entry.gate === "G13")).toMatchObject({
      gate: "G13",
      status: "fail",
      kind: "policy-refusal",
      evidence: {
        baseline: ".superman/comment-baselines.json",
        findings: [expect.objectContaining({ file: "config/app.yaml", line: 2 })],
      },
    });
  });

  test("gate pre-commit compares staged files against the staged baseline file", async () => {
    const repo = makeCommentRepo({
      withTools: true,
      baseline: defaultBaseline({ exclude: ["generated/**"] }),
    });
    writeFiles(repo.cwd, { "generated/out.yaml": "# excluded by staged baseline\n" });
    gitIn(repo.cwd, "add", "generated/out.yaml");
    writeFiles(repo.cwd, { ".superman/comment-baselines.json": "{ broken unstaged baseline\n" });

    const passOutcome = await preCommit(repo.cwd, { host: nodeHost(), env: repo.env, now: FIXED_NOW });
    expect(passOutcome.code, passOutcome.stderr).toBe(0);
    const passReceipt = readLatestPreCommitReceipt(repo.cwd);
    expect(passReceipt.results.find((entry) => entry.gate === "G13")).toMatchObject({
      gate: "G13",
      status: "n/a",
      reason: "no staged comment-scanned files in scope",
      metrics: { scannedFiles: 0, excludedFiles: 1 },
    });

    const specRepo = makeCommentRepo({ withTools: true, branch: "spec/demo" });
    writeFiles(specRepo.cwd, { ".superman/comment-baselines.json": "{ broken staged baseline\n" });
    gitIn(specRepo.cwd, "add", ".superman/comment-baselines.json");
    const failOutcome = await preCommit(specRepo.cwd, { host: nodeHost(), env: specRepo.env, now: FIXED_NOW });
    expect(failOutcome.code).toBe(1);
    expect(failOutcome.stderr).toContain(".superman/comment-baselines.json");
    expect(failOutcome.stderr).toContain("G4: Proposed comment baseline invalid");
  });

  test("gate pre-commit omits G13 when gates.comments is not declared and marks G13 skipped on G4 refusal when declared", async () => {
    const undeclared = makeCommentRepo({ withTools: true, commentsConfig: null, baseline: null });
    writeFiles(undeclared.cwd, { "config/app.yaml": "# allowed while undeclared\nport: 80\n" });
    gitIn(undeclared.cwd, "add", "config/app.yaml");
    const undeclaredOutcome = await preCommit(undeclared.cwd, {
      host: nodeHost(),
      env: undeclared.env,
      now: FIXED_NOW,
    });
    expect(undeclaredOutcome.code, undeclaredOutcome.stderr).toBe(0);
    const undeclaredReceipt = readLatestPreCommitReceipt(undeclared.cwd);
    expect(undeclaredReceipt.results.some((entry) => entry.gate === "G13")).toBe(false);

    const declared = makeCommentRepo({ withTools: true });
    writeFiles(declared.cwd, { "biome.json": '{"linter":{"enabled":true}}\n' });
    gitIn(declared.cwd, "add", "biome.json");
    const refusedOutcome = await preCommit(declared.cwd, {
      host: nodeHost(),
      env: declared.env,
      now: FIXED_NOW,
    });
    expect(refusedOutcome.code).toBe(1);
    const refusedReceipt = readLatestPreCommitReceipt(declared.cwd);
    expect(refusedReceipt.results.find((entry) => entry.gate === "G13")?.status).toBe("n/a");
  });
});

describe("G13 stage integration across pre-pr, ci, nightly, affected, undeclared repos, and accounting", () => {
  test("gate pre-pr, ci, and nightly carry G13 as its own receipt gate line when declared", async () => {
    const toolAssets = JSON.stringify({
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
    const repo = makeCommentRepo({
      withTools: true,
      branch: "main",
      files: {
        ".superman/ci/tool-assets.json": `${toolAssets}\n`,
        "config/clean.yaml": "ok: true\n",
      },
    });
    const ciEventPath = join(repo.cwd, ".superman-ci", "event.json");
    writeFiles(repo.cwd, { ".superman-ci/event.json": "{}\n" });
    const ciOutcome = await run(
      ["gate", "ci", "--base", repo.baseSha, "--gate", "G13", "--receipt", ".superman-ci/ci-g13.json"],
      {
        cwd: repo.cwd,
        host: nodeHost(),
        env: {
          ...repo.env,
          GITHUB_ACTIONS: "true",
          GITHUB_EVENT_NAME: "push",
          GITHUB_REF: "refs/heads/main",
          GITHUB_SHA: repo.baseSha,
          GITHUB_EVENT_PATH: ciEventPath,
        },
      },
    );
    expect(ciOutcome.code, ciOutcome.stderr).toBe(0);
    const ciReceipt = JSON.parse(readFileSync(join(repo.cwd, ".superman-ci/ci-g13.json"), "utf8")) as ParsedReceipt;
    expect(ciReceipt.results).toEqual([expect.objectContaining({ gate: "G13", status: "pass" })]);

    const nightlyOutcome = await run(
      ["gate", "nightly", "--base", repo.baseSha, "--gate", "G13", "--receipt", ".superman-ci/nightly-g13.json"],
      { cwd: repo.cwd, host: nodeHost(), env: repo.env },
    );
    expect(nightlyOutcome.code, nightlyOutcome.stderr).toBe(0);
    const nightlyReceipt = JSON.parse(
      readFileSync(join(repo.cwd, ".superman-ci/nightly-g13.json"), "utf8"),
    ) as ParsedReceipt;
    expect(nightlyReceipt.results).toEqual([expect.objectContaining({ gate: "G13", status: "pass" })]);
  });

  test("gate pre-pr includes G13 in a full-stage run when declared and omits G13 when undeclared or disabled", async () => {
    const makeBootstrap = (stageGates: string[] = ["G10"]) =>
      JSON.stringify({
        version: 1,
        tools: { archgate: "0.61.0", biome: "2.6.4", knip: "6.43.0", jscpd: "5.4.2", trivy: "0.76.1" },
        stages: {
          "pre-commit": { feedback: "partial", scope: "staged", gates: ["G1", "G2", "G3", "G4", "G5", "G9", "G10"] },
          "pre-pr": { feedback: "partial", scope: "staged", gates: stageGates },
          ci: { feedback: "partial", scope: "staged", gates: stageGates },
          nightly: { feedback: "partial", scope: "staged", gates: stageGates },
        },
      });
    const validBiome = JSON.stringify({
      linter: {
        enabled: true,
        rules: {
          suspicious: { noExplicitAny: "error", noTsIgnore: "error", noImportCycles: "error" },
          complexity: {
            noExcessiveCognitiveComplexity: { level: "info", options: { maxAllowedComplexity: 15 } },
            noExcessiveLinesPerFunction: {
              level: "info",
              options: { maxLines: 50, skipBlankLines: false, skipIifes: false },
            },
            useMaxParams: { level: "info", options: { max: 4 } },
          },
        },
      },
    });
    const declaredRepo = makeCommentRepo({
      withTools: true,
      files: {
        ".superman/ci/bootstrap.json": `${makeBootstrap()}\n`,
        "biome.json": `${validBiome}\n`,
        "config/clean.yaml": "ok: true\n",
      },
    });
    const declaredRes = await runG13PrePr(declaredRepo);
    expect(declaredRes.code, declaredRes.stderr).toBe(0);
    expect(declaredRes.receipt.results.map((entry) => entry.gate)).toEqual(["G10", "G13"]);
    expect(declaredRes.receipt.results.find((entry) => entry.gate === "G13")?.status).toBe("pass");

    const explicitStageRepo = makeCommentRepo({
      withTools: true,
      files: {
        ".superman/ci/bootstrap.json": `${makeBootstrap(["G10", "G13"])}\n`,
        "biome.json": `${validBiome}\n`,
        "config/clean.yaml": "ok: true\n",
      },
    });
    const explicitStageRes = await runG13PrePr(explicitStageRepo);
    expect(explicitStageRes.code, explicitStageRes.stderr).toBe(0);
    expect(explicitStageRes.receipt.results.map((entry) => entry.gate)).toEqual(["G10", "G13"]);

    const disabledRepo = makeCommentRepo({
      withTools: true,
      commentsConfig: { enabled: false },
      baseline: null,
      files: {
        ".superman/ci/bootstrap.json": `${makeBootstrap()}\n`,
        "biome.json": `${validBiome}\n`,
        "config/commented.yaml": "# ignored when disabled\nok: true\n",
      },
    });
    const disabledRes = await runG13PrePr(disabledRepo);
    expect(disabledRes.code, disabledRes.stderr).toBe(0);
    expect(disabledRes.receipt.results.map((entry) => entry.gate)).toEqual(["G10"]);
    expect(disabledRes.receipt.results.some((entry) => entry.gate === "G13")).toBe(false);

    const explicitOnUndeclared = await runG13PrePr(disabledRepo, "G13");
    expect(explicitOnUndeclared.code).toBe(1);
    expect(explicitOnUndeclared.receipt.results[0]).toMatchObject({
      gate: "G13",
      status: "fail",
      kind: "policy-refusal",
    });
    expect(explicitOnUndeclared.receipt.results[0]?.reason).toContain(
      "prose-comment gate is not declared in superman.config.json",
    );
  });

  test("gate pre-pr --affected executes G13 fresh and ignores planted cached passes", async () => {
    const config = affectedConfig({
      globs: [{ match: "packages/a/**", target: "a-tests", test: ["pnpm", "exec", "vitest", "run", "packages/a"] }],
    });
    (config.gates as Record<string, unknown>).comments = { enabled: true };
    const singleG13Bootstrap = JSON.stringify({
      version: 1,
      tools: { archgate: "0.61.0", biome: "2.6.4", knip: "6.43.0", jscpd: "5.4.2", trivy: "0.76.1" },
      stages: {
        "pre-commit": { feedback: "partial", scope: "staged", gates: ["G13"] },
        "pre-pr": { feedback: "partial", scope: "staged", gates: ["G13"] },
        ci: { feedback: "partial", scope: "staged", gates: ["G13"] },
        nightly: { feedback: "partial", scope: "staged", gates: ["G13"] },
      },
    });
    const repo = createGateRepo(config, {
      ".superman/ci/bootstrap.json": `${singleG13Bootstrap}\n`,
      ".superman/comment-baselines.json": defaultBaseline(),
      "packages/a/x.ts": "export const x = 1;\n",
      "config/app.yaml": "ok: true\n",
    });
    gateRepos.push(repo);
    commitChange(repo.cwd, { "config/app.yaml": "# fresh prose comment\nok: true\n" });

    const planted = {
      lookup: () => ({
        key: "sha256-0b7c3f0a9e2d4c6b8a1f3e5d7c9b0a2f4e6d8c0b1a3f5e7d9c2b4a6f8e0d1c3b",
        tier: "local" as const,
        producerSha: "5f0c1e2d3b4a5968778695a4b3c2d1e0f9a8b7c6",
      }),
    };
    const affectedRun = await runAffectedEntry(repo, undefined, { cachedPasses: planted });
    expect(affectedRun.code).toBe(1);
    expect(affectedRun.receipt.results[0]).toMatchObject({
      gate: "G13",
      status: "fail",
      evidence: {
        scope: {
          mode: "full",
          cache: "never",
          reason: "prose-comment gate runs fresh over every tracked in-scope file",
        },
      },
    });
    expect(affectedRun.receipt.results[0]?.cached).toBeUndefined();

    const disabledConfig = affectedConfig({
      globs: [{ match: "packages/a/**", target: "a-tests", test: ["pnpm", "exec", "vitest", "run", "packages/a"] }],
    });
    (disabledConfig.gates as Record<string, unknown>).comments = { enabled: false };
    const disabledRepo = createGateRepo(disabledConfig, {
      "packages/a/x.ts": "export const x = 1;\n",
    });
    gateRepos.push(disabledRepo);
    commitChange(disabledRepo.cwd, { "packages/a/x.ts": "export const x = 2;\n" });
    const disabledAffected = await runAffectedEntry(disabledRepo, "G13", { cachedPasses: planted });
    expect(disabledAffected.code).toBe(1);
    expect(disabledAffected.receipt.results[0]).toMatchObject({
      gate: "G13",
      status: "fail",
      kind: "policy-refusal",
      evidence: {
        scope: {
          mode: "full",
          cache: "never",
          reason: "prose-comment gate runs fresh over every tracked in-scope file",
        },
      },
    });
  });

  test("gate pre-pr and ci refuse tracked YAML and JSON symlinks consistently and fail closed on missing regular files", async () => {
    const toolAssets = JSON.stringify({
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
    const repo = makeCommentRepo({
      branch: "main",
      files: {
        ".superman/ci/tool-assets.json": `${toolAssets}\n`,
        "config/clean.yaml": "ok: true\n",
        "config/clean.json": '{"ok":true}\n',
      },
    });
    symlinkSync("clean.yaml", join(repo.cwd, "config/link.yaml"));
    symlinkSync("clean.json", join(repo.cwd, "config/link.json"));
    gitIn(repo.cwd, "add", "config/link.yaml", "config/link.json");
    gitIn(repo.cwd, "commit", "-m", "add yaml and json symlinks");
    const headSha = gitIn(repo.cwd, "rev-parse", "HEAD").trim();

    const prePrRes = await runStageGate({
      cwd: repo.cwd,
      stage: "pre-pr",
      base: repo.baseSha,
      gate: "G13",
      receipt: ".superman-ci/symlink-prepr.json",
      host: nodeHost(),
      env: repo.env,
      now: FIXED_NOW,
    });
    expect(prePrRes.code).toBe(1);
    const prePrReceipt = JSON.parse(
      readFileSync(join(repo.cwd, ".superman-ci/symlink-prepr.json"), "utf8"),
    ) as ParsedReceipt;
    expect(prePrReceipt.results[0]).toMatchObject({
      gate: "G13",
      status: "fail",
      kind: "policy-refusal",
      metrics: { scannedFiles: 5, proseComments: 0, failures: 2 },
    });
    expect(prePrReceipt.results[0]?.reason).toContain("config/link.yaml");
    expect(prePrReceipt.results[0]?.reason).toContain("config/link.json");
    expect(prePrReceipt.results[0]?.reason).toContain("tracked symlink");

    const ciEventPath = join(repo.cwd, ".superman-ci/symlink-event.json");
    writeFiles(repo.cwd, { ".superman-ci/symlink-event.json": "{}\n" });
    const ciEnv = {
      ...repo.env,
      GITHUB_ACTIONS: "true",
      GITHUB_EVENT_NAME: "push",
      GITHUB_REF: "refs/heads/main",
      GITHUB_SHA: headSha,
      GITHUB_EVENT_PATH: ciEventPath,
    };
    const ciRes = await runStageGate({
      cwd: repo.cwd,
      stage: "ci",
      base: repo.baseSha,
      gate: "G13",
      receipt: ".superman-ci/symlink-ci.json",
      host: nodeHost(),
      env: ciEnv,
      now: FIXED_NOW,
    });
    expect(ciRes.code).toBe(1);
    const ciReceipt = JSON.parse(readFileSync(join(repo.cwd, ".superman-ci/symlink-ci.json"), "utf8")) as ParsedReceipt;
    expect(ciReceipt.results[0]).toMatchObject({
      gate: "G13",
      status: "fail",
      kind: "policy-refusal",
      metrics: { scannedFiles: 5, proseComments: 0, failures: 2 },
    });
    expect(ciReceipt.results[0]?.reason).toContain("config/link.yaml");
    expect(ciReceipt.results[0]?.reason).toContain("config/link.json");
    expect(ciReceipt.results[0]?.reason).toContain("tracked symlink");

    rmSync(join(repo.cwd, "config/clean.yaml"));
    const missingRes = await runStageGate({
      cwd: repo.cwd,
      stage: "ci",
      base: repo.baseSha,
      gate: "G13",
      receipt: ".superman-ci/missing-ci.json",
      host: nodeHost(),
      env: ciEnv,
      now: FIXED_NOW,
    });
    expect(missingRes.code).toBe(1);
    const missingReceipt = JSON.parse(
      readFileSync(join(repo.cwd, ".superman-ci/missing-ci.json"), "utf8"),
    ) as ParsedReceipt;
    expect(missingReceipt.results[0]?.reason).toContain("missing file config/clean.yaml");
  });

  test("superman doctor validates gates.comments config schema shapes and rejects invalid ones", async () => {
    const baseValid = JSON.parse(
      readFileSync(new URL("./fixtures/config.valid.json", import.meta.url), "utf8"),
    ) as Record<string, unknown>;
    const validDir = mkdtempSync(join(tmpdir(), "superman-g13-cfg-ok-"));
    const invalidDir = mkdtempSync(join(tmpdir(), "superman-g13-cfg-bad-"));
    tempDirs.push(validDir, invalidDir);
    writeFiles(validDir, {
      "superman.config.json": `${JSON.stringify(
        {
          ...baseValid,
          gates: {
            ...(baseValid.gates as Record<string, unknown>),
            comments: {
              enabled: true,
              baseline: ".superman/comment-baselines.json",
              sources: {
                yaml: { kind: "builtin" },
                elixir: {
                  kind: "external",
                  command: ["elixir", "-e", "IO.puts(:ok)"],
                  canary: {
                    path: "canary.ex",
                    content: "# canary\n",
                    comments: [{ line: 1, column: 1, text: "# canary" }],
                  },
                },
                rust: { status: "n/a", reason: "no rust files" },
              },
            },
          },
        },
        null,
        2,
      )}\n`,
    });
    const ok = await run(["doctor"], { cwd: validDir });
    expect(ok).toEqual({ code: 0, stdout: "doctor: ok\n", stderr: "" });

    writeFiles(invalidDir, {
      "superman.config.json": `${JSON.stringify(
        {
          ...baseValid,
          gates: {
            ...(baseValid.gates as Record<string, unknown>),
            comments: { enabled: true, unknownField: 1 },
          },
        },
        null,
        2,
      )}\n`,
    });
    const bad = await run(["doctor"], { cwd: invalidDir });
    expect(bad.code).toBe(2);
    expect(bad.stderr).toContain("/gates/comments/unknownField: unknown key");
  });

  test("mergeReady qualityAccounting accepts G13 as optional or declared gate and rejects duplicate G13", () => {
    const baseGates = ["G1", "G2", "G3", "G4", "G5", "G6", "G7", "G8", "G9", "G10", "G11"];
    const makeBootstrap = (gates: string[]) => ({
      stages: {
        "pre-commit": { feedback: "partial", scope: "staged", gates: ["G1", "G2", "G3", "G4", "G5", "G9", "G10"] },
        "pre-pr": { feedback: "full", scope: "full", gates },
        ci: { feedback: "full", scope: "full", gates },
        nightly: { feedback: "full", scope: "full", gates },
      },
      declarations: [],
    });
    const makePaired = (extra: Record<string, unknown>[]): PairedJobReceipt[] => [
      {
        workflow: ".github/workflows/ci.yml",
        check: { workflow: ".github/workflows/ci.yml", job: "ci-x64", app: "github-actions" },
        run: { id: 1, path: ".github/workflows/ci.yml", head_branch: "ticket/demo-01", run_number: 1, run_attempt: 1 },
        job: {
          id: 1,
          name: "ci-x64",
          conclusion: "success",
          started_at: "2026-12-13T10:00:00Z",
          completed_at: "2026-12-13T10:01:00Z",
        },
        artifact: "superman-receipt-1-1",
        receipt: {
          feedback: "full",
          satisfiesFullBar: true,
          verdict: "pass",
          results: [...baseGates.map((gate) => ({ gate, status: "pass" })), ...extra],
        },
      },
    ];
    const legs = new Map<string, NativePlatformId>([["ci-x64", "linux-x64"]]);
    const covPolicy = { status: "absent" as const };

    expect(
      evaluateQualityAccounting({
        bootstrap: makeBootstrap([...baseGates, "G13"]),
        coveragePolicy: covPolicy,
        paired: makePaired([{ gate: "G13", status: "pass" }]),
        legPlatforms: legs,
      }),
    ).toEqual([]);

    expect(
      evaluateQualityAccounting({
        bootstrap: makeBootstrap(baseGates),
        coveragePolicy: covPolicy,
        paired: makePaired([{ gate: "G13", status: "pass" }]),
        legPlatforms: legs,
      }),
    ).toEqual([]);

    const dupReasons = evaluateQualityAccounting({
      bootstrap: makeBootstrap(baseGates),
      coveragePolicy: covPolicy,
      paired: makePaired([
        { gate: "G13", status: "pass" },
        { gate: "G13", status: "pass" },
      ]),
      legPlatforms: legs,
    });
    expect(dupReasons.join("\n")).toContain("duplicate gate result recorded: G13");

    const dupDeclaredReasons = evaluateQualityAccounting({
      bootstrap: makeBootstrap([...baseGates, "G13"]),
      coveragePolicy: covPolicy,
      paired: makePaired([
        { gate: "G13", status: "pass" },
        { gate: "G13", status: "pass" },
      ]),
      legPlatforms: legs,
    });
    expect(dupDeclaredReasons).toHaveLength(1);
    expect(dupDeclaredReasons[0]).toContain("duplicate gate result recorded: G13");
  });
});

describe("G13 recording through superman comments record", () => {
  const BASELINE = ".superman/comment-baselines.json";

  function readBaseline(cwd: string): Record<string, unknown> {
    return JSON.parse(readFileSync(join(cwd, BASELINE), "utf8")) as Record<string, unknown>;
  }

  function runCommentsRecordCli(repo: { cwd: string; env: Record<string, string | undefined> }) {
    return run(["comments", "record"], { cwd: repo.cwd, host: nodeHost(), env: repo.env });
  }

  test("writes each tracked file's measured count, then G13 passes on the recorded baseline", async () => {
    const repo = makeCommentRepo({
      files: {
        "src/legacy.ts": "// one\n// two\nexport const legacy = 1;\n",
        "config/app.yaml": "port: 80\n# explains the port\n",
        "config/clean.json": '{"port": 80}\n',
      },
    });
    const recorded = await runCommentsRecordCli(repo);
    expect(recorded.code, recorded.stderr).toBe(0);
    expect(recorded.stderr).toBe("");
    expect(readBaseline(repo.cwd).counts).toEqual({ "config/app.yaml": 1, "src/legacy.ts": 2 });

    gitIn(repo.cwd, "add", "-A");
    gitIn(repo.cwd, "commit", "-m", "record the baselines");
    const checked = await runG13PrePr(repo, "G13");
    expect(checked.code, checked.stderr).toBe(0);
    expect(checked.receipt.results.find((entry) => entry.gate === "G13")?.status).toBe("pass");
  });

  test("keeps the scope patterns, the directive list and the existing decision unchanged", async () => {
    const repo = makeCommentRepo({
      baseline: defaultBaseline({
        decision: "docs/adr/0001-comment-policy.md",
        exclude: ["pnpm-lock.yaml", "generated/**"],
        directives: [
          {
            language: "typescript",
            pattern: STRICT_TRIPLE_SLASH_PATTERN,
            position: "top",
            allowTrailingText: false,
            reason: "Archgate rule file type reference",
          },
        ],
        counts: { "src/legacy.ts": 1 },
      }),
      files: {
        "src/legacy.ts": '/// <reference path="./x.d.ts" />\n// one\n// two\nexport const x = 1;\n',
        "generated/out.yaml": "# excluded\nkey: 1\n",
      },
    });
    const res = await runCommentsRecordCli(repo);
    expect(res.code, res.stderr).toBe(0);
    const recorded = readBaseline(repo.cwd);
    expect(recorded.decision).toBe("docs/adr/0001-comment-policy.md");
    expect(recorded.exclude).toEqual(["pnpm-lock.yaml", "generated/**"]);
    expect(recorded.directives).toEqual([
      {
        language: "typescript",
        pattern: STRICT_TRIPLE_SLASH_PATTERN,
        position: "top",
        allowTrailingText: false,
        reason: "Archgate rule file type reference",
      },
    ]);
    expect(recorded.counts).toEqual({ "src/legacy.ts": 2 });
  });

  test("writes no decision field when the baseline carries none", async () => {
    const repo = makeCommentRepo({ files: { "config/notes.yaml": "a: 1 # one\n" } });
    const res = await runCommentsRecordCli(repo);
    expect(res.code, res.stderr).toBe(0);
    expect(Object.hasOwn(readBaseline(repo.cwd), "decision")).toBe(false);
  });

  test("drops the entry of a file no longer tracked and of a file whose count is zero", async () => {
    const repo = makeCommentRepo({
      baseline: defaultBaseline({ counts: { "src/gone.ts": 2, "config/clean.json": 1, "src/legacy.ts": 2 } }),
      files: {
        "config/clean.json": '{"a": 1}\n',
        "src/legacy.ts": "// one\n// two\nexport const legacy = 1;\n",
      },
    });
    const res = await runCommentsRecordCli(repo);
    expect(res.code, res.stderr).toBe(0);
    expect(readBaseline(repo.cwd).counts).toEqual({ "src/legacy.ts": 2 });
  });

  test("exits 1 without writing the baseline when a file cannot be reconciled", async () => {
    const original = defaultBaseline();
    const repo = makeCommentRepo({
      baseline: original,
      files: { "config/broken.yaml": "a: 'open\n", "config/ok.yaml": "ok: true\n" },
    });
    const res = await runCommentsRecordCli(repo);
    expect(res.code).toBe(1);
    expect(res.stderr).toContain("config/broken.yaml");
    expect(readFileSync(join(repo.cwd, BASELINE), "utf8")).toBe(original);
  });

  test("writes the same bytes when run twice without a change in between", async () => {
    const repo = makeCommentRepo({ files: { "src/b.ts": "// b\n", "src/a.ts": "// a\n// a2\n" } });
    const first = await runCommentsRecordCli(repo);
    expect(first.code, first.stderr).toBe(0);
    const firstBytes = readFileSync(join(repo.cwd, BASELINE), "utf8");
    const second = await runCommentsRecordCli(repo);
    expect(second.code, second.stderr).toBe(0);
    expect(readFileSync(join(repo.cwd, BASELINE), "utf8")).toBe(firstBytes);
  });
});
