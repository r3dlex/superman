import { createHash } from "node:crypto";
import {
  chmodSync,
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, test, vi } from "vitest";
import { evaluateChangeModel } from "../src/affected/model.ts";
import { run as cliRun } from "../src/cli.ts";
import { loadConfig } from "../src/config.ts";
import { configPairPendingMessage } from "../src/configPair.ts";
import type { ExecHost } from "../src/exec.ts";
import { validatePolicyInventories } from "../src/gates/inventories.ts";
import {
  evaluateGateStatus,
  type GateStatusDeclaration,
  type StageInventoryMap,
  validateStagePolicy,
} from "../src/gates/qualityPolicy.ts";
import { evaluateFullStageQuality } from "../src/gates/stageQuality.ts";
import { readWazaStagePolicyInputs, runG15Waza, type WazaGateOptions } from "../src/gates/wazaGate.ts";
import { isWazaGateEnabled, parseWazaCliVersion, resolveWazaConfigPath, stripWazaAnsi } from "../src/policy/waza.ts";
import type { ReceiptResultInput } from "../src/receipt.ts";
import { configTemplate } from "../src/templates/config.ts";
import { hangingChild } from "./helpers/hangingChild.ts";
import { cleanAffectedEnv, gitIn } from "./support/affectedEnv.ts";
import { affectedConfig, memoryDiff } from "./support/changeModel.ts";
import { nodeHost, responderHost } from "./support/execHost.ts";
import { liveRepoFileReader } from "./support/strykerInPlaceOriginals.ts";

vi.setConfig({ testTimeout: 660_000, hookTimeout: 660_000 });

const tempDirs: string[] = [];

function evalStage(
  opts: Parameters<typeof evaluateFullStageQuality>[0] & {
    wazaConfig?: { enabled: boolean; config?: string };
    runG15?: (options: WazaGateOptions) => Promise<ReceiptResultInput>;
  },
) {
  return evaluateFullStageQuality(opts);
}

afterAll(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeFiles(root: string, files: Record<string, string>): void {
  for (const [rel, content] of Object.entries(files)) {
    const full = join(root, rel);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, content, "utf8");
  }
}

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

const WAZA_PIN = "0.42.5";
const FAKE_SHA = "a".repeat(40);

const VALID_WAZA_YAML = [
  "paths:",
  "  skills: skills",
  "  evals: evals",
  "tokens:",
  "  warningThreshold: 2000",
  "  fallbackLimit: 1000",
  "  limits:",
  "    defaults:",
  '      "SKILL.md": 800',
  "",
].join("\n");

const SHIP_SKILL_MD = [
  "---",
  "name: ship",
  'description: "Ship one ticket through deterministic gates. USE FOR: ticket delivery. DO NOT USE FOR: policy waivers."',
  "---",
  "",
  "# Ship",
  "",
  "Run deterministic gates before opening a pull request.",
  "",
].join("\n");

const ADR_RULE_SKILL_MD = [
  "---",
  "name: adr-rule",
  'description: "Author an Archgate rule from an accepted ADR. USE FOR: ADR enforcement. DO NOT USE FOR: ticket branches."',
  "---",
  "",
  "# ADR Rule",
  "",
  "Turn an accepted decision into a deterministic rule.",
  "",
].join("\n");

const SHIP_EVAL_YAML = [
  "name: ship-eval",
  'description: "Offline evaluation suite fixture for ship"',
  "skill: ship",
  "tasks:",
  "  - id: ship-preconditions",
  "    path: tasks/preconditions.yaml",
  "",
].join("\n");

const SHIP_TASK_YAML = ["id: ship-preconditions", 'prompt: "Check preconditions before claiming a ticket"', ""].join(
  "\n",
);

const ADR_RULE_EVAL_YAML = [
  "name: adr-rule-eval",
  'description: "Offline evaluation suite fixture for adr-rule"',
  "skill: adr-rule",
  "tasks:",
  "  - name: adr-rule-guard",
  '    prompt: "Refuse rule edits on a ticket branch"',
  "",
].join("\n");

function validCheckReport(skills = ["adr-rule", "ship"]): Record<string, unknown> {
  return {
    skills: skills.map((name, idx) => ({
      name,
      ready: true,
      compliance: { passed: true, score: "high" },
      tokenBudget: { passed: true, tokens: idx === 0 ? 0 : 800, limit: 800 },
      evalSuite: { found: true, path: `evals/${name}/eval.yaml` },
    })),
  };
}

function validTokensReport(skills = ["adr-rule", "ship"], prefix = "skills/"): Record<string, unknown> {
  return {
    totalFiles: skills.length,
    exceededCount: 0,
    results: skills.map((name, idx) => ({
      file: `${prefix}${name}/SKILL.md`,
      tokens: idx === 0 ? 0 : 1,
      limit: 1,
      pattern: "SKILL.md",
      exceeded: false,
    })),
  };
}

function makeToolAssets(
  wazaStatus: "accepted" | "candidate" = "accepted",
  wazaVersion = WAZA_PIN,
  macKey: "darwin-arm64" | "macos-arm64" = "darwin-arm64",
): Record<string, unknown> {
  return {
    archgate: {
      version: "0.61.0",
      status: "accepted",
      approval: "accepted fixture",
      "darwin-arm64": {
        url: "https://github.com/archgate/cli/releases/download/v0.61.0/archgate-darwin-arm64.tar.gz",
        sha256: "a".repeat(64),
      },
      "linux-x64": {
        url: "https://github.com/archgate/cli/releases/download/v0.61.0/archgate-linux-x64.tar.gz",
        sha256: "b".repeat(64),
      },
      "linux-arm64": {
        url: "https://github.com/archgate/cli/releases/download/v0.61.0/archgate-linux-arm64.tar.gz",
        sha256: "c".repeat(64),
      },
    },
    waza: {
      version: wazaVersion,
      status: wazaStatus,
      approval: "spec/superman-v0-waza-g15 fixture",
      [macKey]: {
        url: `https://github.com/microsoft/waza/releases/download/v${wazaVersion}/waza-darwin-arm64.tar.gz`,
        sha256: "1".repeat(64),
      },
      "linux-x64": {
        url: `https://github.com/microsoft/waza/releases/download/v${wazaVersion}/waza-linux-x64.tar.gz`,
        sha256: "2".repeat(64),
      },
      "linux-arm64": {
        url: `https://github.com/microsoft/waza/releases/download/v${wazaVersion}/waza-linux-arm64.tar.gz`,
        sha256: "3".repeat(64),
      },
    },
  };
}

type FakeWazaBehavior = {
  missingTool?: boolean;
  hangSubcommand?: "--version" | "check" | "tokens";
  wazaProgramMatch?: (program: string) => boolean;
  versionStdout?: string;
  versionExit?: number;
  checkStdout?: string;
  checkExit?: number;
  tokensStdout?: string;
  tokensExit?: number;
  captureFile?: string;
  gitStatusStdout?: string;
  snapshotFiles?: Record<string, string>;
};

function makeFastStageHost(cwd: string, behavior: FakeWazaBehavior = {}) {
  const matchesWaza =
    behavior.wazaProgramMatch ??
    ((program: string) => program === "waza" || program.endsWith("/waza") || program.includes("waza"));
  const snapFiles = behavior.snapshotFiles ?? {};
  const treeList =
    Object.keys(snapFiles).length > 0
      ? `${Object.keys(snapFiles).join("\0")}\0`
      : "superman.config.json\0.waza.yaml\0skills/ship/SKILL.md\0skills/adr-rule/SKILL.md\0";
  const base = responderHost(
    [
      [(c) => c.program === "git" && c.args[0] === "ls-tree", { stdout: treeList }],
      [(c) => c.program === "git" && c.args[0] === "diff", { stdout: "" }],
      [(c) => c.program === "git" && c.args[0] === "status", { stdout: behavior.gitStatusStdout ?? "" }],
      [
        (c) => c.program === "git" && c.args[0] === "show",
        (c) => {
          const spec = c.args[1] ?? "";
          const colon = spec.indexOf(":");
          const relPath = colon >= 0 ? spec.slice(colon + 1) : "";
          const content = snapFiles[relPath];
          return content !== undefined ? { stdout: content } : { status: 128 };
        },
      ],
      [
        (c) => c.program === "pnpm" && c.args[1] === "biome" && c.args[2] === "--version",
        { stdout: "Version: 2.6.4\n" },
      ],
      [(c) => c.program === "pnpm" && c.args[1] === "biome", { stdout: '{"diagnostics":[]}\n' }],
      [
        (c) => matchesWaza(c.program) && c.args[0] === "--version",
        behavior.missingTool
          ? { throwNotFound: true }
          : { stdout: behavior.versionStdout ?? `waza version ${WAZA_PIN}\n`, status: behavior.versionExit ?? 0 },
      ],
      [
        (c) => matchesWaza(c.program) && c.args[0] === "check",
        { stdout: behavior.checkStdout ?? `${JSON.stringify(validCheckReport())}\n`, status: behavior.checkExit ?? 0 },
      ],
      [
        (c) => matchesWaza(c.program) && c.args[0] === "tokens" && c.args[1] === "check",
        {
          stdout: behavior.tokensStdout ?? `${JSON.stringify(validTokensReport())}\n`,
          status: behavior.tokensExit ?? 0,
        },
      ],
    ],
    cwd,
  );
  if (!behavior.hangSubcommand) return base;
  const BaseCommand = base.host.Command;
  class HangingWazaCommand {
    private readonly shouldHang: boolean;
    private readonly inner: InstanceType<typeof BaseCommand>;
    constructor(program: string, options: ConstructorParameters<typeof BaseCommand>[1]) {
      this.shouldHang = matchesWaza(program) && options.args[0] === behavior.hangSubcommand;
      this.inner = new BaseCommand(program, options);
    }
    spawn() {
      return this.shouldHang ? hangingChild() : this.inner.spawn();
    }
  }
  return {
    calls: base.calls,
    host: { ...base.host, Command: HangingWazaCommand as unknown as ExecHost["Command"] },
  };
}

function shSingleQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

function installFakeWazaBin(binDir: string, behavior: FakeWazaBehavior = {}): string {
  mkdirSync(binDir, { recursive: true });
  const versionStdout = behavior.versionStdout ?? `waza version ${WAZA_PIN}`;
  const versionExit = behavior.versionExit ?? 0;
  const checkStdout = behavior.checkStdout ?? JSON.stringify(validCheckReport());
  const checkExit = behavior.checkExit ?? 0;
  const tokensStdout = behavior.tokensStdout ?? JSON.stringify(validTokensReport());
  const tokensExit = behavior.tokensExit ?? 0;

  const wazaPath = join(binDir, "waza");
  if (behavior.captureFile) {
    const spec = {
      versionStdout: `${versionStdout.replace(/\n$/u, "")}\n`,
      versionExit,
      checkStdout: `${checkStdout.replace(/\n$/u, "")}\n`,
      checkExit,
      tokensStdout: `${tokensStdout.replace(/\n$/u, "")}\n`,
      tokensExit,
      captureFile: behavior.captureFile,
    };
    const nodeScript = [
      `#!${process.execPath}`,
      'const fs = require("node:fs");',
      `const spec = ${JSON.stringify(spec)};`,
      "const args = process.argv.slice(2);",
      "const record = { args, cwd: process.cwd(), env: process.env };",
      'fs.appendFileSync(spec.captureFile, JSON.stringify(record) + "\\n");',
      'if (args[0] === "--version" || args[0] === "version") {',
      "  process.stdout.write(spec.versionStdout);",
      "  process.exit(spec.versionExit);",
      "}",
      'if (args[0] === "check") {',
      "  process.stdout.write(spec.checkStdout);",
      "  process.exit(spec.checkExit);",
      "}",
      'if (args[0] === "tokens" && args[1] === "check") {',
      "  process.stdout.write(spec.tokensStdout);",
      "  process.exit(spec.tokensExit);",
      "}",
      "process.exit(2);",
      "",
    ].join("\n");
    writeFileSync(wazaPath, nodeScript, "utf8");
  } else {
    const shScript = [
      "#!/bin/sh",
      'if [ "$1" = "--version" ] || [ "$1" = "version" ]; then',
      `  printf '%s\\n' ${shSingleQuote(versionStdout.replace(/\n$/u, ""))}`,
      `  exit ${versionExit}`,
      "fi",
      'if [ "$1" = "check" ]; then',
      `  printf '%s\\n' ${shSingleQuote(checkStdout.replace(/\n$/u, ""))}`,
      `  exit ${checkExit}`,
      "fi",
      'if [ "$1" = "tokens" ] && [ "$2" = "check" ]; then',
      `  printf '%s\\n' ${shSingleQuote(tokensStdout.replace(/\n$/u, ""))}`,
      `  exit ${tokensExit}`,
      "fi",
      "exit 2",
      "",
    ].join("\n");
    writeFileSync(wazaPath, shScript, "utf8");
  }
  chmodSync(wazaPath, 0o755);

  for (const [name, body] of Object.entries({
    pnpm: '#!/bin/sh\nif [ "$1" = "--version" ]; then printf \'12.29.0\\n\'; exit 0; fi\nif [ "$1" = "exec" ]; then shift; exec "$@"; fi\nexit 0\n',
    biome:
      '#!/bin/sh\nif [ "$1" = "--version" ]; then printf \'Version: 2.6.4\\n\'; exit 0; fi\nprintf \'{"diagnostics":[]}\\n\'\n',
    tsrs: "#!/bin/sh\nexit 0\n",
    vitest:
      '#!/bin/sh\nprintf \'{"success":true,"numTotalTests":1,"numPassedTests":1,"numFailedTests":0,"numPendingTests":0,"numTodoTests":0}\\n\'\n',
    archgate:
      '#!/bin/sh\nif [ "$1" = "--version" ]; then printf \'0.61.0\\n\'; exit 0; fi\nprintf \'{"pass":true,"total":1,"totalViolations":0,"results":[]}\\n\'\n',
  })) {
    const file = join(binDir, name);
    writeFileSync(file, body, "utf8");
    chmodSync(file, 0o755);
  }
  return wazaPath;
}

type RepoSetupOptions = {
  enableWazaInConfig?: boolean | null;
  wazaConfigPath?: string;
  includeG15InStages?: boolean;
  includeBootstrapPin?: boolean;
  includeLockPin?: boolean;
  includeToolAssetsWaza?: boolean;
  bootstrapWazaVersion?: string;
  lockWazaVersion?: string;
  toolAssets?: Record<string, unknown> | null;
  overlaySkills?: string[] | null;
  extraFiles?: Record<string, string>;
  omitDefaultFiles?: string[];
  fakeWaza?: FakeWazaBehavior | null;
};

let templateRepoDir = "";
let templateBaseSha = "";
let defaultBinDir = "";

function buildDefaultFiles(opts: RepoSetupOptions = {}): Record<string, string> {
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
  const affected = config.affected as {
    enabled: boolean;
    providers: unknown;
    cache: { local: boolean; actions: boolean };
  };
  affected.enabled = false;
  affected.providers = ["glob"];
  affected.cache.local = false;
  affected.cache.actions = false;
  const gates = config.gates as Record<string, unknown>;
  gates.typecheck = ["tsrs", "--noEmit"];
  gates.lint = ["biome", "ci"];
  gates.lintStaged = ["biome", "check"];
  gates.test = ["vitest", "run"];
  gates.testRelated = ["vitest", "related", "--run"];
  gates.knip = { enabled: false };
  gates.jscpd = { enabled: false };
  delete gates.comments;
  if (opts.enableWazaInConfig === null) {
    delete gates.waza;
  } else if (opts.enableWazaInConfig ?? true) {
    gates.waza = opts.wazaConfigPath ? { enabled: true, config: opts.wazaConfigPath } : { enabled: true };
  } else {
    gates.waza = { enabled: false };
  }
  if (opts.overlaySkills === null) {
    delete config.skills;
  } else {
    const overlay = opts.overlaySkills ?? ["ship", "adr-rule"];
    config.skills = {
      pocock: ["tdd"],
      overlay,
      delivery: "plugin",
      catalog: { repo: "r3dlex/demo", pocockSha: "a".repeat(40) },
      onDrift: "warn",
    };
  }
  const includeBootstrapPin = opts.includeBootstrapPin ?? true;
  const includeLockPin = opts.includeLockPin ?? true;
  const includeAssetsWaza = opts.includeToolAssetsWaza ?? true;
  const stageGates = opts.includeG15InStages ? ["G10", "G15"] : ["G10"];
  const bootstrap = {
    version: 1,
    policyInputs: [],
    tools: {
      archgate: "0.61.0",
      biome: "2.6.4",
      ...(includeBootstrapPin ? { waza: opts.bootstrapWazaVersion ?? WAZA_PIN } : {}),
    },
    stages: {
      "pre-commit": { feedback: "partial", scope: "staged", gates: ["G1", "G2", "G3", "G4", "G5", "G9", "G10"] },
      "pre-pr": { feedback: "partial", scope: "staged", gates: stageGates },
      ci: { feedback: "partial", scope: "staged", gates: stageGates },
      nightly: { feedback: "partial", scope: "staged", gates: ["G10"] },
    },
  };
  const validBiome = {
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
  };
  const lock = {
    version: 1,
    pocock: { repo: "mattpocock/skills", sha: "a".repeat(40), files: {} },
    overlay: { repo: "r3dlex/demo", version: "0.1.0", files: {} },
    tools: {
      deno: "2.9.9",
      archgate: "0.61.0",
      tsrs: "7.1.0-rc.4",
      biome: "2.6.4",
      trivy: "0.77.0",
      lefthook: "2.3.3",
      node: "26",
      pnpm: "12.29.0",
      ...(includeLockPin ? { waza: opts.lockWazaVersion ?? WAZA_PIN } : {}),
    },
  };
  const files: Record<string, string> = {
    "superman.config.json": `${JSON.stringify(config, null, 2)}\n`,
    "superman.lock.json": `${JSON.stringify(lock, null, 2)}\n`,
    ".gitignore": "node_modules/\n.superman-ci/\n",
    ".superman/ci/bootstrap.json": `${JSON.stringify(bootstrap, null, 2)}\n`,
    "biome.json": `${JSON.stringify(validBiome, null, 2)}\n`,
    ".waza.yaml": VALID_WAZA_YAML,
    "skills/ship/SKILL.md": SHIP_SKILL_MD,
    "skills/adr-rule/SKILL.md": ADR_RULE_SKILL_MD,
    "evals/ship/eval.yaml": SHIP_EVAL_YAML,
    "evals/ship/tasks/preconditions.yaml": SHIP_TASK_YAML,
    "evals/adr-rule/eval.yaml": ADR_RULE_EVAL_YAML,
  };
  if (opts.toolAssets !== null) {
    const assets = opts.toolAssets ?? (includeAssetsWaza ? makeToolAssets() : { archgate: makeToolAssets().archgate });
    files[".superman/ci/tool-assets.json"] = `${JSON.stringify(assets, null, 2)}\n`;
  }
  for (const key of opts.omitDefaultFiles ?? []) delete files[key];
  Object.assign(files, opts.extraFiles ?? {});
  return files;
}

function createDiskOnlyFixtureDir(opts: RepoSetupOptions = {}): string {
  const dir = makeTempDir("superman-g15-disk-");
  writeFiles(dir, buildDefaultFiles(opts));
  return dir;
}

let gitTemplateRepoDir = "";

beforeAll(() => {
  templateRepoDir = makeTempDir("superman-g15-template-");
  writeFiles(templateRepoDir, buildDefaultFiles());
  defaultBinDir = makeTempDir("superman-g15-default-bin-");
  installFakeWazaBin(defaultBinDir);
});

function ensureGitTemplateRepo(): void {
  if (gitTemplateRepoDir) return;
  gitTemplateRepoDir = makeTempDir("superman-g15-git-template-");
  gitIn(gitTemplateRepoDir, "init", "-b", "main");
  writeFiles(gitTemplateRepoDir, buildDefaultFiles());
  gitIn(gitTemplateRepoDir, "add", "-A");
  gitIn(gitTemplateRepoDir, "commit", "-m", "base");
  templateBaseSha = gitIn(gitTemplateRepoDir, "rev-parse", "HEAD");
  gitIn(gitTemplateRepoDir, "update-ref", "refs/remotes/origin/main", templateBaseSha);
}

function createGitFixtureRepo(opts: RepoSetupOptions = {}) {
  ensureGitTemplateRepo();
  const cwd = makeTempDir("superman-g15-repo-");
  cpSync(gitTemplateRepoDir, cwd, { recursive: true });
  let binDir = defaultBinDir;
  if (opts.fakeWaza === null) {
    binDir = makeTempDir("superman-g15-nobin-");
  } else if (opts.fakeWaza !== undefined) {
    binDir = makeTempDir("superman-g15-bin-");
    installFakeWazaBin(binDir, opts.fakeWaza);
  }
  const env = cleanAffectedEnv({ PATH: `${binDir}:${process.env.PATH ?? ""}` });
  return { cwd, binDir, baseSha: templateBaseSha, env };
}

describe("config.v1.json, policy/waza helpers, and stage policy support for Gate G15", () => {
  test("isWazaGateEnabled, resolveWazaConfigPath, stripWazaAnsi, and parseWazaCliVersion enforce strict anchor and token boundaries", () => {
    expect(isWazaGateEnabled(undefined)).toBe(false);
    expect(isWazaGateEnabled({ enabled: false })).toBe(false);
    expect(isWazaGateEnabled({ enabled: true })).toBe(true);

    expect(resolveWazaConfigPath(undefined)).toBe(".waza.yaml");
    expect(resolveWazaConfigPath({ enabled: true })).toBe(".waza.yaml");
    expect(resolveWazaConfigPath({ enabled: true, config: "   " })).toBe(".waza.yaml");
    expect(resolveWazaConfigPath({ enabled: true, config: "config/waza.yaml" })).toBe("config/waza.yaml");

    expect(stripWazaAnsi("\u001b[1;32mwaza\u001b[m 0.42.5\u001b[0m")).toBe("waza 0.42.5");
    expect(parseWazaCliVersion("waza version 0.42.5\n")).toBe("0.42.5");
    expect(parseWazaCliVersion("  waza version 0.42.5  ")).toBe("0.42.5");
    expect(parseWazaCliVersion("waza  version  0.42.5")).toBe("0.42.5");
    expect(parseWazaCliVersion("waza 0.42.5")).toBe("0.42.5");
    expect(parseWazaCliVersion("waza  0.42.5")).toBe("0.42.5");
    expect(parseWazaCliVersion("version: 0.42.5")).toBe("0.42.5");
    expect(parseWazaCliVersion("version:  0.42.5")).toBe("0.42.5");
    expect(parseWazaCliVersion("version:0.42.5")).toBe("0.42.5");
    expect(parseWazaCliVersion("12.34.56")).toBe("12.34.56");
    expect(parseWazaCliVersion("0.42.5-a")).toBe("0.42.5-a");
    expect(parseWazaCliVersion("build header\nWAZA VERSION v0.42.5-rc.1\ncommit: 1234")).toBe("0.42.5-rc.1");
    expect(parseWazaCliVersion("0.42.5")).toBe("0.42.5");
    expect(parseWazaCliVersion("\u001b[1;32mwaza version\u001b[m 0.42.5\u001b[0m\n")).toBe("0.42.5");

    expect(parseWazaCliVersion("banner waza 0.42.5")).toBeUndefined();
    expect(parseWazaCliVersion("0.42.5 extra")).toBeUndefined();
    expect(parseWazaCliVersion("wazaversion 0.42.5")).toBeUndefined();
    expect(parseWazaCliVersion("waza-version 0.42.5")).toBeUndefined();
    expect(parseWazaCliVersion("waza0.42.5")).toBeUndefined();
    expect(parseWazaCliVersion("waza-0.42.5")).toBeUndefined();
    expect(parseWazaCliVersion("version:x0.42.5")).toBeUndefined();
    expect(parseWazaCliVersion("a.42.5")).toBeUndefined();
    expect(parseWazaCliVersion("0.b.5")).toBeUndefined();
    expect(parseWazaCliVersion("0.42.c")).toBeUndefined();
    expect(parseWazaCliVersion("0.42.5-")).toBeUndefined();
    expect(parseWazaCliVersion("0.42.5-$$")).toBeUndefined();
    expect(parseWazaCliVersion("waza version unknown-dev")).toBeUndefined();
    expect(parseWazaCliVersion("")).toBeUndefined();
  });

  test("accepts gates.waza in superman.config.json and rejects invalid shapes", async () => {
    const loaded = loadConfig(templateRepoDir);
    expect(loaded.errors).toEqual([]);
    expect((loaded.config?.gates as Record<string, unknown> | undefined)?.waza).toEqual({ enabled: true });

    const badDir = makeTempDir("superman-g15-badcfg-");
    const badCfg = JSON.parse(readFileSync(join(templateRepoDir, "superman.config.json"), "utf8")) as Record<
      string,
      unknown
    >;
    (badCfg.gates as Record<string, unknown>).waza = { enabled: "yes", extra: true };
    writeFileSync(join(badDir, "superman.config.json"), `${JSON.stringify(badCfg, null, 2)}\n`);
    const badRes = await cliRun(["doctor"], { cwd: badDir });
    expect(badRes.code).toBe(2);
    expect(badRes.stderr).toContain("/gates/waza");
  });

  test("validateStagePolicy and validatePolicyInventories accept G14 and G15 on pre-pr and ci, omit G14 and G15 from pre-commit, and refuse unguarded G0/G16", () => {
    const repoRoot = resolve(import.meta.dirname, "..");
    const baseBootstrapRaw = JSON.parse(readFileSync(join(repoRoot, ".superman/ci/bootstrap.json"), "utf8")) as Record<
      string,
      unknown
    >;
    const readLive = liveRepoFileReader(repoRoot);
    const invReader = (stagesOverride: unknown) => (relPath: string) => {
      if (relPath === ".superman/ci/bootstrap.json") {
        return Buffer.from(JSON.stringify({ ...baseBootstrapRaw, stages: stagesOverride }), "utf8");
      }
      return readLive(relPath);
    };

    const fullBase = ["G1", "G2", "G3", "G4", "G5", "G6", "G7", "G8", "G9", "G10", "G11"];
    const validWithG14AndG15: StageInventoryMap = {
      "pre-commit": { feedback: "partial", scope: "staged", gates: ["G1", "G2", "G3", "G4", "G5", "G9", "G10"] },
      "pre-pr": { feedback: "full", scope: "full", gates: [...fullBase, "G14", "G15"] },
      ci: { feedback: "full", scope: "full", gates: [...fullBase, "G14", "G15"] },
      nightly: { feedback: "full", scope: "full", gates: fullBase },
    };
    expect(validateStagePolicy(validWithG14AndG15)).toEqual({ ok: true, errors: [] });
    expect(
      validatePolicyInventories({
        root: repoRoot,
        readFile: invReader(validWithG14AndG15),
        allowReopenedDispositions: true,
      }),
    ).toEqual({ ok: true, errors: [] });

    const g15OnPreCommit: StageInventoryMap = {
      ...validWithG14AndG15,
      "pre-commit": { feedback: "partial", scope: "staged", gates: ["G1", "G15"] },
    };
    const preCommitRes = validateStagePolicy(g15OnPreCommit);
    expect(preCommitRes.ok).toBe(false);
    expect(preCommitRes.errors).toEqual(["stage pre-commit: gate G15 must be omitted from pre-commit"]);
    const invG15PreCommit = validatePolicyInventories({
      root: repoRoot,
      readFile: invReader(g15OnPreCommit),
      allowReopenedDispositions: true,
    });
    expect(invG15PreCommit.ok).toBe(false);
    expect(invG15PreCommit.errors).toEqual([".superman/ci/bootstrap.json: stage pre-commit must omit G15"]);

    const g14OnPreCommit: StageInventoryMap = {
      ...validWithG14AndG15,
      "pre-commit": { feedback: "partial", scope: "staged", gates: ["G1", "G14"] },
    };
    const invG14PreCommit = validatePolicyInventories({
      root: repoRoot,
      readFile: invReader(g14OnPreCommit),
      allowReopenedDispositions: true,
    });
    expect(invG14PreCommit.ok).toBe(false);
    expect(invG14PreCommit.errors).toEqual([".superman/ci/bootstrap.json: stage pre-commit must omit G14"]);

    const invalidIds: StageInventoryMap = {
      ...validWithG14AndG15,
      nightly: { feedback: "full", scope: "full", gates: [...fullBase, "G0", "G16", "XG1", "G1X", "GA", "G1A"] },
    };
    const invalidRes = validateStagePolicy(invalidIds);
    expect(invalidRes.ok).toBe(false);
    const invalidInvRes = validatePolicyInventories({
      root: repoRoot,
      readFile: invReader(invalidIds),
      allowReopenedDispositions: true,
    });
    expect(invalidInvRes.ok).toBe(false);
    for (const badGate of ["G0", "G16", "XG1", "G1X", "GA", "G1A"]) {
      expect(invalidRes.errors).toContain(`stage nightly: invalid gate id ${badGate}`);
      expect(invalidInvRes.errors).toContain(
        `.superman/ci/bootstrap.json: stage nightly declares invalid gate ID ${badGate}`,
      );
    }
  });

  test("evaluateGateStatus refuses n/a, unarmed, deferred, and non-positive/fractional evaluatedUnits pass while allowing undefined evaluatedUnits for G15", () => {
    const bogusDecls: GateStatusDeclaration[] = [
      { gate: "G15", stage: "ci", leg: "linux-x64", status: "n/a", reason: "attempted skip" },
      { gate: "G15", stage: "pre-pr", leg: "darwin-arm64", status: "unarmed", reason: "attempted unarmed" },
    ];
    expect(
      evaluateGateStatus({ gate: "G15", status: "n/a", reason: "attempted skip" }, bogusDecls, {
        stage: "ci",
        leg: "linux-x64",
      }),
    ).toEqual({
      ok: false,
      status: "fail",
      reason: "G15: non-vacuous offline Waza gate cannot report n/a",
    });
    expect(
      evaluateGateStatus({ gate: "G15", status: "unarmed", reason: "attempted unarmed" }, bogusDecls, {
        stage: "pre-pr",
        leg: "darwin-arm64",
      }),
    ).toEqual({
      ok: false,
      status: "fail",
      reason: "G15: non-vacuous offline Waza gate cannot report unarmed",
    });
    expect(
      evaluateGateStatus({ gate: "G15", status: "deferred", reason: "attempted defer" }, bogusDecls, {
        stage: "ci",
        leg: "linux-x64",
      }),
    ).toEqual({
      ok: false,
      status: "fail",
      reason: "G15: deferred status is not allowed",
    });

    for (const badUnits of [0, -1, Number.NaN, 1.5]) {
      expect(
        evaluateGateStatus({ gate: "G15", status: "pass", evaluatedUnits: badUnits }, bogusDecls, {
          stage: "ci",
          leg: "linux-x64",
        }),
      ).toEqual({
        ok: false,
        status: "fail",
        reason: "G15: zero or invalid skills evaluated cannot report pass",
      });
    }

    expect(
      evaluateGateStatus({ gate: "G15", status: "pass" }, bogusDecls, {
        stage: "ci",
        leg: "linux-x64",
      }),
    ).toEqual({ ok: true, status: "pass" });
    expect(
      evaluateGateStatus({ gate: "G15", status: "pass", evaluatedUnits: 1 }, bogusDecls, {
        stage: "ci",
        leg: "linux-x64",
      }),
    ).toEqual({ ok: true, status: "pass" });
  });
});

describe("Gate G15 stage/runner wiring, owned snapshot isolation, and deterministic receipts", () => {
  test("runs G15 on local pre-pr over an owned snapshot, resolves relative WAZA_BIN against checkout root, strips all provider credentials, and writes deterministic receipts", async () => {
    const captureFile = join(makeTempDir("superman-g15-cap-"), "calls.jsonl");
    const { cwd, baseSha, env } = createGitFixtureRepo({ fakeWaza: null });
    installFakeWazaBin(join(cwd, ".superman-ci", "local-waza-bin"), { captureFile });
    for (const tool of ["pnpm", "biome", "tsrs", "vitest", "archgate"]) {
      cpSync(join(defaultBinDir, tool), join(cwd, ".superman-ci", "local-waza-bin", tool));
    }
    writeFileSync(join(cwd, "UNTRACKED_NOTE.md"), "untracked checkout file\n", "utf8");

    const receiptA = join(cwd, ".superman-ci", "pre-pr-a.json");
    const strippedCredentialEnv: Record<string, string> = {
      OPENAI_API_KEY: "sk-live-secret",
      openai_org_key: "sk-lower-secret",
      AZURE_OPENAI_API_KEY: "az-secret",
      AWS_SECRET_ACCESS_KEY: "aws-secret",
      ANTHROPIC_API_KEY: "sk-ant-secret",
      COPILOT_GITHUB_TOKEN: "ghu_secret",
      GEMINI_API_KEY: "gem-secret",
      GOOGLE_API_KEY: "goog-secret",
      VERTEX_API_KEY: "vx-secret",
      MISTRAL_API_KEY: "mis-secret",
      COHERE_API_KEY: "coh-secret",
      GROQ_API_KEY: "groq-secret",
      OPENROUTER_API_KEY: "or-secret",
      DEEPSEEK_API_KEY: "ds-secret",
      XAI_API_KEY: "xai-secret",
      HUGGINGFACE_HUB_TOKEN: "hf-hub-secret",
      HF_TOKEN: "hf-secret",
      WAZA_API_KEY: "waza-secret",
      GITHUB_TOKEN: "ghs_secret",
      GH_TOKEN: "ghp_secret",
    };
    const runEnv = {
      ...env,
      PATH: `${join(cwd, ".superman-ci", "local-waza-bin")}:${process.env.PATH ?? ""}`,
      WAZA_BIN: ".superman-ci/local-waza-bin/waza",
      SUPERMAN_LEG: "darwin-arm64",
      NO_COLOR: "0",
      SUPERMAN_WAZA_EXECUTION_MODE: "live",
      GIT_CONFIG_GLOBAL: "/caller/gitconfig",
      HF_TOKEN_EXTRA: "preserved-non-credential",
      CUSTOM_WAZA_NOTE: "preserved-mid-waza",
      NOTE_OPENAI_REF: "preserved-mid-openai",
      ...strippedCredentialEnv,
    };

    const resA = await cliRun(["gate", "pre-pr", "--base", baseSha, "--receipt", ".superman-ci/pre-pr-a.json"], {
      cwd,
      host: nodeHost(),
      env: runEnv,
    });
    expect(resA.code, resA.stderr).toBe(0);
    expect(resA.stdout).toContain("G15: pass");

    const resB = await evalStage({
      root: cwd,
      stage: "pre-pr",
      baseSha,
      evaluatedSha: baseSha,
      branch: "main",
      wazaConfig: { enabled: true },
      host: makeFastStageHost(cwd, { snapshotFiles: buildDefaultFiles() }).host,
      env: runEnv,
    });
    expect(resB.code, resB.stderr).toBe(0);

    const parsedA = JSON.parse(readFileSync(receiptA, "utf8")) as Record<string, unknown>;
    expect(parsedA.scope).toEqual(["G10", "G15"]);
    expect((parsedA.tools as Record<string, unknown>).waza).toBe(WAZA_PIN);

    const g15A = (parsedA.results as Record<string, unknown>[]).find((r) => r.gate === "G15") as Record<
      string,
      unknown
    >;
    const g15B = resB.results.find((r) => r.gate === "G15") as Record<string, unknown>;
    expect(g15A).toEqual(g15B);
    expect(g15A.status).toBe("pass");
    expect(g15A.toolVersion).toBe(WAZA_PIN);
    expect(g15A.metrics).toEqual({ skills: 2, evalSuites: 2, tokenCheckedFiles: 2 });

    const evidence = g15A.evidence as Record<string, unknown>;
    expect(evidence.wazaVersion).toBe(WAZA_PIN);
    expect(evidence.evaluatedRoot).toBe(realpathSync(cwd));
    expect(evidence.evaluatedRootMode).toBe("owned-snapshot");
    expect(evidence.scope).toBeUndefined();
    expect((evidence.config as Record<string, unknown>).path).toBe(".waza.yaml");
    expect((evidence.config as Record<string, unknown>).sha256).toMatch(/^[a-f0-9]{64}$/u);
    const skillIds = evidence.skills as Record<string, unknown>[];
    const evalIds = evidence.evals as Record<string, unknown>[];
    expect(skillIds.map((s) => s.name)).toEqual(["adr-rule", "ship"]);
    expect(evalIds.map((e) => e.skill)).toEqual(["adr-rule", "ship"]);
    for (const s of skillIds) expect(s.sha256).toMatch(/^[a-f0-9]{64}$/u);
    for (const e of evalIds) expect(e.sha256).toMatch(/^[a-f0-9]{64}$/u);

    const captured = readFileSync(captureFile, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { args: string[]; cwd: string; env: Record<string, string | undefined> });
    expect(captured.slice(0, 3).map((c) => c.args)).toEqual([
      ["--version"],
      ["check", "--format", "json"],
      ["tokens", "check", "--format", "json", "--strict"],
    ]);
    for (const call of captured) {
      expect(call.cwd).not.toBe(realpathSync(cwd));
      expect(call.cwd).toContain("superman-snap-");
      for (const secretKey of Object.keys(strippedCredentialEnv)) {
        expect(call.env[secretKey], secretKey).toBeUndefined();
      }
      expect(call.env.WAZA_BIN).toBeUndefined();
      expect(call.env.HF_TOKEN_EXTRA).toBeUndefined();
      expect(call.env.CUSTOM_WAZA_NOTE).toBeUndefined();
      expect(call.env.NOTE_OPENAI_REF).toBeUndefined();
      expect(call.env.NO_COLOR).toBe("1");
      expect(call.env.SUPERMAN_WAZA_EXECUTION_MODE).toBe("offline");
      expect(call.env.GIT_CONFIG_GLOBAL).toBe("/dev/null");
      expect(call.env.GIT_CONFIG_SYSTEM).toBe("/dev/null");
      expect(call.env.GIT_CONFIG_NOSYSTEM).toBe("1");
      expect(call.env.GIT_OPTIONAL_LOCKS).toBe("0");
    }
  }, 660_000);

  test("runs G15 on all three native CI legs, omits G15 from pre-commit and nightly, and executes fresh under affected mode", async () => {
    const { cwd, baseSha, env } = createGitFixtureRepo();
    const mergeEventPath = join(makeTempDir("superman-g15-ev-"), "event.json");
    gitIn(cwd, "checkout", "-b", "ticket/demo-01");
    writeFiles(cwd, {
      ".scratch/demo/spec.md": "# Spec\n",
      ".scratch/demo/issues/01-item.md": "# 01\n\n**Blocked by:** None\n\n**Status:** resolved\n\n**Kind:** behavior\n",
    });
    gitIn(cwd, "add", "-A");
    gitIn(cwd, "commit", "-m", "head");
    const headSha = gitIn(cwd, "rev-parse", "HEAD");
    gitIn(cwd, "checkout", "--detach", baseSha);
    gitIn(cwd, "merge", "--no-ff", "-m", "merge", headSha);
    const mergeSha = gitIn(cwd, "rev-parse", "HEAD");
    writeFileSync(
      mergeEventPath,
      JSON.stringify({
        pull_request: {
          body: "## Summary\nx\n## Agent's choices for review\nnone\n## Evidence\nx\n## Merge Danger\nlow\n## Rule conflict\nNone\n",
          head: { sha: headSha, ref: "ticket/demo-01" },
          base: { sha: baseSha },
          merge_commit_sha: mergeSha,
        },
      }),
      "utf8",
    );

    const ciRes = await cliRun(
      ["gate", "ci", "--base", baseSha, "--affected", "--receipt", ".superman-ci/ci-x64.json"],
      {
        cwd,
        host: nodeHost(),
        env: {
          ...env,
          SUPERMAN_LEG: "linux-x64",
          GITHUB_ACTIONS: "true",
          GITHUB_EVENT_NAME: "pull_request",
          GITHUB_EVENT_PATH: mergeEventPath,
          GITHUB_SHA: mergeSha,
          HEAD_REF: "ticket/demo-01",
        },
      },
    );
    expect(ciRes.code, ciRes.stderr).toBe(0);
    const x64Receipt = JSON.parse(readFileSync(join(cwd, ".superman-ci/ci-x64.json"), "utf8")) as Record<
      string,
      unknown
    >;
    expect(x64Receipt.scope).toEqual(["G10", "G15"]);
    const g15X64 = (x64Receipt.results as Record<string, unknown>[]).find((r) => r.gate === "G15") as Record<
      string,
      unknown
    >;
    expect(g15X64.status).toBe("pass");
    const evX64 = g15X64.evidence as Record<string, unknown>;
    expect(evX64.evaluatedRoot).toBe(realpathSync(cwd));
    expect(evX64.evaluatedRootMode).toBe("checkout");
    expect(evX64.scope).toEqual({
      mode: "full",
      cache: "never",
      reason: "Waza offline skill-quality gate runs fresh over every overlay skill and evaluation fixture set",
    });

    for (const leg of ["macos-arm64", "linux-x64", "linux-arm64"] as const) {
      const legRes = await evalStage({
        root: templateRepoDir,
        stage: "ci",
        baseSha: FAKE_SHA,
        evaluatedSha: FAKE_SHA,
        branch: "ticket/demo-01",
        wazaConfig: { enabled: true },
        host: makeFastStageHost(templateRepoDir).host,
        env: { SUPERMAN_LEG: leg },
      });
      expect(legRes.code, leg).toBe(0);
      expect(legRes.selected).toEqual(["G10", "G15"]);
    }

    const nightlyFast = await evalStage({
      root: templateRepoDir,
      stage: "nightly",
      baseSha: FAKE_SHA,
      evaluatedSha: FAKE_SHA,
      branch: "main",
      wazaConfig: { enabled: true },
      host: makeFastStageHost(templateRepoDir).host,
      env: { SUPERMAN_LEG: "linux-x64" },
    });
    expect(nightlyFast.code, nightlyFast.stderr).toBe(0);
    expect(nightlyFast.selected).toEqual(["G10"]);
    expect(nightlyFast.results.some((r) => r.gate === "G15")).toBe(false);

    gitIn(cwd, "checkout", "main");
    const preCommitRes = await cliRun(["gate", "pre-commit"], {
      cwd,
      host: nodeHost(),
      env,
    });
    expect(preCommitRes.code, preCommitRes.stderr).toBe(0);
  }, 660_000);

  test("deduplicates G15 when both gates.waza.enabled and bootstrap stages declare G15, tracks superman.lock.json and custom paths in pre-pr stagePolicyInputs, and handles bare/backslash WAZA_BIN", async () => {
    const bothDeclaredFiles = buildDefaultFiles({
      enableWazaInConfig: true,
      includeG15InStages: true,
    });
    const bothDeclaredDir = makeTempDir("superman-g15-both-");
    writeFiles(bothDeclaredDir, bothDeclaredFiles);
    const bothHost = makeFastStageHost(bothDeclaredDir, { snapshotFiles: bothDeclaredFiles });
    const bothRes = await evalStage({
      root: bothDeclaredDir,
      stage: "pre-pr",
      baseSha: FAKE_SHA,
      evaluatedSha: FAKE_SHA,
      branch: "ticket/demo-01",
      wazaConfig: { enabled: true },
      host: bothHost.host,
      env: { SUPERMAN_LEG: "linux-x64" },
    });
    expect(bothRes.code, bothRes.stderr).toBe(0);
    expect(bothRes.selected).toEqual(["G10", "G15"]);
    const statusCalls = bothHost.calls.filter((c) => c.program === "git" && c.args[0] === "status");
    expect(statusCalls.length).toBeGreaterThanOrEqual(2);
    for (const call of statusCalls) {
      expect(call.args).toContain(".waza.yaml");
      expect(call.args).toContain("superman.lock.json");
      expect(call.args).toContain("skills");
      expect(call.args).toContain("evals");
    }

    const stageOnlyFiles = buildDefaultFiles({ enableWazaInConfig: false, includeG15InStages: true });
    const stageOnlyDir = makeTempDir("superman-g15-stageonly-");
    writeFiles(stageOnlyDir, stageOnlyFiles);
    const stageOnlyHost = makeFastStageHost(stageOnlyDir, { snapshotFiles: stageOnlyFiles });
    const stageOnlyRes = await evalStage({
      root: stageOnlyDir,
      stage: "pre-pr",
      baseSha: FAKE_SHA,
      evaluatedSha: FAKE_SHA,
      branch: "ticket/demo-01",
      host: stageOnlyHost.host,
      env: { SUPERMAN_LEG: "linux-x64" },
    });
    expect(stageOnlyRes.code, stageOnlyRes.stderr).toBe(0);
    expect(stageOnlyRes.selected).toEqual(["G10", "G15"]);
    expect(stageOnlyHost.calls.find((c) => c.program === "git" && c.args[0] === "status")?.args).toContain(
      "superman.lock.json",
    );

    const optWazaOnlyFiles = buildDefaultFiles({ enableWazaInConfig: false, includeG15InStages: false });
    const optWazaOnlyDir = makeTempDir("superman-g15-optwaza-");
    writeFiles(optWazaOnlyDir, optWazaOnlyFiles);
    const optWazaHost = makeFastStageHost(optWazaOnlyDir, {
      snapshotFiles: optWazaOnlyFiles,
      wazaProgramMatch: (p) => p === resolve(optWazaOnlyDir, "tools/waza"),
    });
    const optWazaRes = await evalStage({
      root: optWazaOnlyDir,
      stage: "pre-pr",
      baseSha: FAKE_SHA,
      evaluatedSha: FAKE_SHA,
      branch: "ticket/demo-01",
      wazaConfig: { enabled: true },
      host: optWazaHost.host,
      env: {
        SUPERMAN_LEG: "linux-x64",
        WAZA_BIN: "tools/waza",
        OPENAI_API_KEY: "sk-fast-secret",
        openai_org_key: "sk-lower",
        AZURE_OPENAI_API_KEY: "az",
        AWS_SECRET_ACCESS_KEY: "aws",
        ANTHROPIC_API_KEY: "ant",
        COPILOT_GITHUB_TOKEN: "cop",
        GEMINI_API_KEY: "gem",
        GOOGLE_API_KEY: "goog",
        VERTEX_API_KEY: "vx",
        MISTRAL_API_KEY: "mis",
        COHERE_API_KEY: "coh",
        GROQ_API_KEY: "groq",
        OPENROUTER_API_KEY: "or",
        DEEPSEEK_API_KEY: "ds",
        XAI_API_KEY: "xai",
        HUGGINGFACE_HUB_TOKEN: "hf-hub",
        HF_TOKEN: "hf-tok",
        WAZA_API_KEY: "waza-tok",
        GITHUB_TOKEN: "ghs-fast",
        GH_TOKEN: "ghp-fast",
        HOME: "/tmp/waza-caller-home",
        NO_COLOR: "0",
        SUPERMAN_WAZA_EXECUTION_MODE: "live",
        GIT_CONFIG_GLOBAL: "/caller/gitconfig",
        HF_TOKEN_EXTRA: "keep-hf-extra",
        CUSTOM_WAZA_NOTE: "keep-mid-waza",
        NOTE_OPENAI_REF: "keep-mid-openai",
      },
    });
    expect(optWazaRes.code, optWazaRes.stderr).toBe(0);
    expect(optWazaHost.calls.find((c) => c.program === "git" && c.args[0] === "status")?.args).toContain(".waza.yaml");
    const wazaCalls = optWazaHost.calls.filter((c) => c.program === resolve(optWazaOnlyDir, "tools/waza"));
    expect(wazaCalls).toHaveLength(3);
    for (const wazaCall of wazaCalls) {
      for (const k of [
        "OPENAI_API_KEY",
        "openai_org_key",
        "AZURE_OPENAI_API_KEY",
        "AWS_SECRET_ACCESS_KEY",
        "ANTHROPIC_API_KEY",
        "COPILOT_GITHUB_TOKEN",
        "GEMINI_API_KEY",
        "GOOGLE_API_KEY",
        "VERTEX_API_KEY",
        "MISTRAL_API_KEY",
        "COHERE_API_KEY",
        "GROQ_API_KEY",
        "OPENROUTER_API_KEY",
        "DEEPSEEK_API_KEY",
        "XAI_API_KEY",
        "HUGGINGFACE_HUB_TOKEN",
        "HF_TOKEN",
        "WAZA_API_KEY",
        "GITHUB_TOKEN",
        "GH_TOKEN",
        "WAZA_BIN",
      ]) {
        expect(wazaCall.env?.[k], k).toBeUndefined();
      }
      expect(wazaCall.env?.HF_TOKEN_EXTRA).toBeUndefined();
      expect(wazaCall.env?.CUSTOM_WAZA_NOTE).toBeUndefined();
      expect(wazaCall.env?.NOTE_OPENAI_REF).toBeUndefined();
      expect(wazaCall.env?.HOME).toBe("/tmp/waza-caller-home");
      expect(wazaCall.env?.NO_COLOR).toBe("1");
      expect(wazaCall.env?.SUPERMAN_WAZA_EXECUTION_MODE).toBe("offline");
      expect(wazaCall.env?.GIT_CONFIG_GLOBAL).toBe("/dev/null");
      expect(wazaCall.env?.GIT_CONFIG_SYSTEM).toBe("/dev/null");
      expect(wazaCall.env?.GIT_CONFIG_NOSYSTEM).toBe("1");
      expect(wazaCall.env?.GIT_OPTIONAL_LOCKS).toBe("0");
    }

    const fastSnapEv = optWazaRes.results.find((r) => r.gate === "G15")?.evidence as Record<string, unknown>;
    expect(fastSnapEv.evaluatedRootMode).toBe("owned-snapshot");
    expect((fastSnapEv.config as Record<string, unknown>).sha256).toMatch(/^[a-f0-9]{64}$/u);
    const fastSkills = fastSnapEv.skills as Record<string, unknown>[];
    expect(fastSkills.map((s) => s.name)).toEqual(["adr-rule", "ship"]);
    expect((fastSkills[0].files as Record<string, string>)["skills/adr-rule/SKILL.md"]).toMatch(/^[a-f0-9]{64}$/u);
    const fastEvals = fastSnapEv.evals as Record<string, unknown>[];
    expect(fastEvals.map((e) => e.skill)).toEqual(["adr-rule", "ship"]);
    expect((fastEvals[1].files as Record<string, string>)["evals/ship/eval.yaml"]).toMatch(/^[a-f0-9]{64}$/u);

    const disabledPrePrHost = makeFastStageHost(optWazaOnlyDir, { snapshotFiles: optWazaOnlyFiles });
    const disabledPrePrRes = await evalStage({
      root: optWazaOnlyDir,
      stage: "pre-pr",
      baseSha: FAKE_SHA,
      evaluatedSha: FAKE_SHA,
      branch: "ticket/demo-01",
      wazaConfig: { enabled: false },
      host: disabledPrePrHost.host,
      env: { SUPERMAN_LEG: "linux-x64" },
    });
    expect(disabledPrePrRes.code, disabledPrePrRes.stderr).toBe(0);
    expect(disabledPrePrRes.selected).toEqual(["G10"]);
    expect(disabledPrePrHost.calls.find((c) => c.program === "git" && c.args[0] === "status")?.args).not.toContain(
      ".waza.yaml",
    );

    const ciEnabledRes = await evalStage({
      root: optWazaOnlyDir,
      stage: "ci",
      baseSha: FAKE_SHA,
      evaluatedSha: FAKE_SHA,
      branch: "ticket/demo-01",
      wazaConfig: { enabled: true },
      host: makeFastStageHost(optWazaOnlyDir).host,
      env: { SUPERMAN_LEG: "linux-x64" },
    });
    expect(ciEnabledRes.code, ciEnabledRes.stderr).toBe(0);
    expect(ciEnabledRes.selected).toEqual(["G10", "G15"]);
    expect(
      (ciEnabledRes.results.find((r) => r.gate === "G15")?.evidence as Record<string, unknown> | undefined)
        ?.evaluatedRootMode,
    ).toBe("checkout");

    const macosArm64Res = await evalStage({
      root: optWazaOnlyDir,
      stage: "ci",
      baseSha: FAKE_SHA,
      evaluatedSha: FAKE_SHA,
      branch: "ticket/demo-01",
      gate: "G15",
      host: makeFastStageHost(optWazaOnlyDir).host,
      env: { SUPERMAN_LEG: "macos-arm64" },
    });
    expect(macosArm64Res.code, macosArm64Res.stderr).toBe(0);

    const ciDisabledRes = await evalStage({
      root: optWazaOnlyDir,
      stage: "ci",
      baseSha: FAKE_SHA,
      evaluatedSha: FAKE_SHA,
      branch: "ticket/demo-01",
      wazaConfig: { enabled: false },
      host: makeFastStageHost(optWazaOnlyDir).host,
      env: { SUPERMAN_LEG: "linux-x64" },
    });
    expect(ciDisabledRes.code, ciDisabledRes.stderr).toBe(0);
    expect(ciDisabledRes.selected).toEqual(["G10"]);

    const nightlyEnabledRes = await evalStage({
      root: optWazaOnlyDir,
      stage: "nightly",
      baseSha: FAKE_SHA,
      evaluatedSha: FAKE_SHA,
      branch: "main",
      wazaConfig: { enabled: true },
      host: makeFastStageHost(optWazaOnlyDir).host,
      env: { SUPERMAN_LEG: "linux-x64" },
    });
    expect(nightlyEnabledRes.code, nightlyEnabledRes.stderr).toBe(0);
    expect(nightlyEnabledRes.selected).toEqual(["G10"]);

    const minimalAffectedModel = await evaluateChangeModel({
      root: optWazaOnlyDir,
      config: affectedConfig({}),
      diff: memoryDiff([], {}),
    });
    const affectedCiRes = await evalStage({
      root: optWazaOnlyDir,
      stage: "ci",
      baseSha: FAKE_SHA,
      evaluatedSha: FAKE_SHA,
      branch: "ticket/demo-01",
      gate: "G15",
      affectedModel: minimalAffectedModel,
      host: makeFastStageHost(optWazaOnlyDir).host,
      env: { SUPERMAN_LEG: "linux-x64" },
    });
    expect(affectedCiRes.code, affectedCiRes.stderr).toBe(0);
    expect((affectedCiRes.results[0].evidence as Record<string, unknown>).scope).toEqual({
      mode: "full",
      cache: "never",
      reason: "Waza offline skill-quality gate runs fresh over every overlay skill and evaluation fixture set",
    });

    const gateOnlyHost = makeFastStageHost(optWazaOnlyDir, { snapshotFiles: optWazaOnlyFiles });
    const gateOnlyRes = await evalStage({
      root: optWazaOnlyDir,
      stage: "pre-pr",
      baseSha: FAKE_SHA,
      evaluatedSha: FAKE_SHA,
      branch: "ticket/demo-01",
      gate: "G15",
      host: gateOnlyHost.host,
      env: { SUPERMAN_LEG: "linux-x64" },
    });
    expect(gateOnlyRes.code, gateOnlyRes.stderr).toBe(0);
    expect(gateOnlyHost.calls.find((c) => c.program === "git" && c.args[0] === "status")?.args).toContain(
      "superman.lock.json",
    );

    const bareBinHost = makeFastStageHost(templateRepoDir, {
      wazaProgramMatch: (p) => p === "custom-waza",
    });
    const bareBinRes = await evalStage({
      root: templateRepoDir,
      stage: "ci",
      baseSha: FAKE_SHA,
      evaluatedSha: FAKE_SHA,
      branch: "ticket/demo-01",
      gate: "G15",
      host: bareBinHost.host,
      env: { SUPERMAN_LEG: "linux-x64", WAZA_BIN: "custom-waza" },
    });
    expect(bareBinRes.code, bareBinRes.stderr).toBe(0);
    expect(bareBinHost.calls.some((c) => c.program === "custom-waza")).toBe(true);

    const backslashBinHost = makeFastStageHost(templateRepoDir, {
      wazaProgramMatch: (p) => p === resolve(templateRepoDir, "tools\\waza"),
    });
    const backslashRes = await evalStage({
      root: templateRepoDir,
      stage: "ci",
      baseSha: FAKE_SHA,
      evaluatedSha: FAKE_SHA,
      branch: "ticket/demo-01",
      gate: "G15",
      host: backslashBinHost.host,
      env: { SUPERMAN_LEG: "linux-x64", WAZA_BIN: "tools\\waza" },
    });
    expect(backslashRes.code, backslashRes.stderr).toBe(0);

    for (const [spoofedResult, expectedReason] of [
      [{ gate: "G15", status: "n/a", reason: "spoofed" }, "G15: non-vacuous offline Waza gate cannot report n/a"],
      [
        { gate: "G15", status: "unarmed", reason: "spoofed" },
        "G15: non-vacuous offline Waza gate cannot report unarmed",
      ],
      [{ gate: "G15", status: "deferred", reason: "spoofed" }, "G15: deferred status is not allowed"],
      [
        { gate: "G15", status: "pass", metrics: { skills: 0 } },
        "G15: zero or invalid skills evaluated cannot report pass",
      ],
      [{ gate: "G15", status: "pass" }, "G15: zero or invalid skills evaluated cannot report pass"],
    ] as const) {
      const spoofedStageRes = await evalStage({
        root: templateRepoDir,
        stage: "ci",
        baseSha: FAKE_SHA,
        evaluatedSha: FAKE_SHA,
        branch: "ticket/demo-01",
        gate: "G15",
        runG15: async () => spoofedResult,
        host: makeFastStageHost(templateRepoDir).host,
        env: { SUPERMAN_LEG: "linux-x64" },
      });
      expect(spoofedStageRes.code).toBe(1);
      expect(spoofedStageRes.results[0]).toEqual({
        gate: "G15",
        status: "fail",
        kind: "policy-refusal",
        reason: expectedReason,
      });
    }

    const validRunG15StageRes = await evalStage({
      root: templateRepoDir,
      stage: "ci",
      baseSha: FAKE_SHA,
      evaluatedSha: FAKE_SHA,
      branch: "ticket/demo-01",
      gate: "G15",
      affectedModel: minimalAffectedModel,
      cachedPasses: {
        lookup: () => ({ tier: "local", key: "k".repeat(64), recordedAt: "2026-12-25T00:00:00.000Z" }),
      },
      runG15: async () => ({ gate: "G15", status: "pass", toolVersion: WAZA_PIN, metrics: { skills: 2 } }),
      host: makeFastStageHost(templateRepoDir).host,
      env: { SUPERMAN_LEG: "linux-x64" },
    });
    expect(validRunG15StageRes.code, validRunG15StageRes.stderr).toBe(0);
    expect(validRunG15StageRes.tools.waza).toBe(WAZA_PIN);
    expect(validRunG15StageRes.results[0].cached).toBeUndefined();

    const customPathsDir = createDiskOnlyFixtureDir({
      extraFiles: {
        ".waza.yaml": "paths:\n  skills: a\n  evals: custom/evals\ntokens:\n  budgets:\n    - 800\n",
      },
    });
    expect(readWazaStagePolicyInputs(customPathsDir, { enabled: true })).toEqual([
      ".waza.yaml",
      "superman.lock.json",
      "skills",
      "evals",
      "a",
      "custom/evals",
    ]);
    expect(readWazaStagePolicyInputs(customPathsDir, { enabled: true, config: "../unsafe.yaml" })).toEqual([
      "superman.lock.json",
      "skills",
      "evals",
      "a",
      "custom/evals",
    ]);
    expect(readWazaStagePolicyInputs(join(customPathsDir, "does-not-exist"), { enabled: true })).toEqual([
      ".waza.yaml",
      "superman.lock.json",
      "skills",
      "evals",
    ]);
    const unsafeYamlPathsDir = createDiskOnlyFixtureDir({
      extraFiles: {
        ".waza.yaml": "paths:\n  skills: ../escape\n  evals: ./bad\n",
      },
    });
    expect(readWazaStagePolicyInputs(unsafeYamlPathsDir, { enabled: true })).toEqual([
      ".waza.yaml",
      "superman.lock.json",
      "skills",
      "evals",
    ]);
    const badYamlDir = createDiskOnlyFixtureDir({ extraFiles: { ".waza.yaml": "[\n" } });
    expect(readWazaStagePolicyInputs(badYamlDir, { enabled: true })).toEqual([
      ".waza.yaml",
      "superman.lock.json",
      "skills",
      "evals",
    ]);

    const inlineDir = createDiskOnlyFixtureDir({
      omitDefaultFiles: [
        "superman.config.json",
        "evals/ship/eval.yaml",
        "evals/ship/tasks/preconditions.yaml",
        "evals/adr-rule/eval.yaml",
      ],
      toolAssets: makeToolAssets("accepted", WAZA_PIN, "macos-arm64"),
      extraFiles: {
        ".waza.yaml": "tokens:\n  note: advisory\n  enabled: true\n  budgets:\n    - 800\n",
        "skills/ship/eval/eval.yaml": SHIP_EVAL_YAML,
        "skills/ship/eval/tasks/preconditions.yaml": SHIP_TASK_YAML,
        "skills/adr-rule/evals/eval.yaml": ADR_RULE_EVAL_YAML,
      },
    });
    const inlineHost = makeFastStageHost(inlineDir, {
      checkStdout: `\u001b[32m${JSON.stringify(validCheckReport())}\u001b[0m\n`,
      tokensStdout: JSON.stringify({
        totalFiles: 2,
        exceededCount: 0,
        results: [
          { file: "./skills/adr-rule/SKILL.md", tokens: 0, limit: 1, exceeded: false },
          { file: "skills\\ship\\SKILL.md", tokens: 1, limit: 1, exceeded: false },
        ],
      }),
    });
    const inlineRes = await evalStage({
      root: inlineDir,
      stage: "ci",
      baseSha: FAKE_SHA,
      evaluatedSha: FAKE_SHA,
      branch: "ticket/demo-01",
      gate: "G15",
      wazaConfig: { enabled: true },
      host: inlineHost.host,
      env: { SUPERMAN_LEG: "darwin-arm64" },
    });
    expect(inlineRes.code, inlineRes.stderr).toBe(0);
    const ev = inlineRes.results[0].evidence as Record<string, unknown>;
    expect((ev.evals as Record<string, unknown>[]).map((e) => e.entry)).toEqual([
      "skills/adr-rule/evals/eval.yaml",
      "skills/ship/eval/eval.yaml",
    ]);
  });

  test("fails closed when bootstrap.json, tool-assets.json, or superman.lock.json is absent or omits waza on both ci and pre-pr", async () => {
    const noBootstrapPin = createDiskOnlyFixtureDir({ includeBootstrapPin: false });
    const noBootRes = await evalStage({
      root: noBootstrapPin,
      stage: "ci",
      baseSha: FAKE_SHA,
      evaluatedSha: FAKE_SHA,
      branch: "ticket/demo-01",
      gate: "G15",
      host: makeFastStageHost(noBootstrapPin).host,
      env: { SUPERMAN_LEG: "linux-x64" },
    });
    expect(noBootRes.results[0]).toMatchObject({ gate: "G15", status: "fail", kind: "policy-refusal" });
    expect(noBootRes.results[0].toolVersion).toBeUndefined();
    expect(String(noBootRes.results[0].reason)).toContain("missing reviewed waza tool pin in bootstrap.json");

    const noAssetsEntry = createDiskOnlyFixtureDir({ includeToolAssetsWaza: false });
    const noAssetsEntryRes = await evalStage({
      root: noAssetsEntry,
      stage: "ci",
      baseSha: FAKE_SHA,
      evaluatedSha: FAKE_SHA,
      branch: "ticket/demo-01",
      gate: "G15",
      host: makeFastStageHost(noAssetsEntry).host,
      env: { SUPERMAN_LEG: "linux-x64" },
    });
    expect(noAssetsEntryRes.results[0]).toMatchObject({ gate: "G15", status: "fail", kind: "policy-refusal" });
    expect(noAssetsEntryRes.results[0].toolVersion).toBeUndefined();
    expect(String(noAssetsEntryRes.results[0].reason)).toContain("missing reviewed waza entry in tool-assets.json");

    const noAssetsPrePrFiles = buildDefaultFiles({ toolAssets: null });
    const noAssetsPrePrDir = makeTempDir("superman-g15-noassets-prepr-");
    writeFiles(noAssetsPrePrDir, noAssetsPrePrFiles);
    const noAssetsPrePrRes = await evalStage({
      root: noAssetsPrePrDir,
      stage: "pre-pr",
      baseSha: FAKE_SHA,
      evaluatedSha: FAKE_SHA,
      branch: "ticket/demo-01",
      gate: "G15",
      host: makeFastStageHost(noAssetsPrePrDir, { snapshotFiles: noAssetsPrePrFiles }).host,
      env: { SUPERMAN_LEG: "linux-x64" },
    });
    expect(noAssetsPrePrRes.results[0]).toMatchObject({
      gate: "G15",
      status: "fail",
      kind: "policy-refusal",
      reason: "G15: missing .superman/ci/tool-assets.json",
    });

    const noLockFiles = buildDefaultFiles({ omitDefaultFiles: ["superman.lock.json"] });
    const noLockDir = makeTempDir("superman-g15-nolock-");
    writeFiles(noLockDir, noLockFiles);
    const noLockCiRes = await evalStage({
      root: noLockDir,
      stage: "ci",
      baseSha: FAKE_SHA,
      evaluatedSha: FAKE_SHA,
      branch: "ticket/demo-01",
      gate: "G15",
      host: makeFastStageHost(noLockDir).host,
      env: { SUPERMAN_LEG: "linux-x64" },
    });
    expect(noLockCiRes.results[0]).toMatchObject({
      gate: "G15",
      status: "fail",
      kind: "policy-refusal",
      reason: "G15: missing superman.lock.json",
    });
    const noLockPrePrRes = await evalStage({
      root: noLockDir,
      stage: "pre-pr",
      baseSha: FAKE_SHA,
      evaluatedSha: FAKE_SHA,
      branch: "ticket/demo-01",
      gate: "G15",
      host: makeFastStageHost(noLockDir, { snapshotFiles: noLockFiles }).host,
      env: { SUPERMAN_LEG: "linux-x64" },
    });
    expect(noLockPrePrRes.results[0]).toMatchObject({
      gate: "G15",
      status: "fail",
      kind: "policy-refusal",
      reason: "G15: missing superman.lock.json",
    });

    const noLockPin = createDiskOnlyFixtureDir({ includeLockPin: false });
    const noLockPinRes = await evalStage({
      root: noLockPin,
      stage: "ci",
      baseSha: FAKE_SHA,
      evaluatedSha: FAKE_SHA,
      branch: "ticket/demo-01",
      gate: "G15",
      host: makeFastStageHost(noLockPin).host,
      env: { SUPERMAN_LEG: "linux-x64" },
    });
    expect(noLockPinRes.results[0]).toMatchObject({
      gate: "G15",
      status: "fail",
      kind: "policy-refusal",
      reason: "G15: missing reviewed waza tool pin in superman.lock.json",
    });

    const assetsWithoutArm64 = makeToolAssets();
    delete (assetsWithoutArm64.waza as Record<string, unknown>)["linux-arm64"];
    const missingLegAssets = createDiskOnlyFixtureDir({ toolAssets: assetsWithoutArm64 });
    const missingLegRes = await evalStage({
      root: missingLegAssets,
      stage: "ci",
      baseSha: FAKE_SHA,
      evaluatedSha: FAKE_SHA,
      branch: "ticket/demo-01",
      gate: "G15",
      host: makeFastStageHost(missingLegAssets).host,
      env: { SUPERMAN_LEG: "linux-arm64" },
    });
    expect(missingLegRes.results[0]).toMatchObject({ gate: "G15", status: "fail", kind: "policy-refusal" });
    expect(String(missingLegRes.results[0].reason)).toContain("linux-arm64");
  });
});

describe("Gate G15 negative fixtures (missing/wrong tool, over-budget, non-compliant readiness, missing evals, malformed output)", () => {
  test("fails closed when waza binary is missing, errors on spawn, prints unparseable version, mismatches pin, or reads malformed policy JSON", async () => {
    const dir = createDiskOnlyFixtureDir();

    const noToolRes = await evalStage({
      root: dir,
      stage: "ci",
      baseSha: FAKE_SHA,
      evaluatedSha: FAKE_SHA,
      branch: "ticket/demo-01",
      gate: "G15",
      host: makeFastStageHost(dir, { missingTool: true }).host,
      env: { SUPERMAN_LEG: "linux-x64" },
    });
    expect(noToolRes.code).toBe(1);
    expect(noToolRes.results[0]).toMatchObject({ gate: "G15", status: "fail", kind: "missing-tool" });
    expect(noToolRes.results[0].toolVersion).toBeUndefined();

    for (const [errFlag, expectedVer] of [
      [{ versionExit: 1 }, undefined],
      [{ hangSubcommand: "--version" }, undefined],
      [{ hangSubcommand: "check" }, WAZA_PIN],
      [{ hangSubcommand: "tokens" }, WAZA_PIN],
    ] as [FakeWazaBehavior, string | undefined][]) {
      const errRes = await evalStage({
        root: dir,
        stage: "ci",
        baseSha: FAKE_SHA,
        evaluatedSha: FAKE_SHA,
        branch: "ticket/demo-01",
        gate: "G15",
        timeoutMs: 5,
        host: makeFastStageHost(dir, errFlag).host,
        env: { SUPERMAN_LEG: "linux-x64" },
      });
      expect(errRes.results[0]).toMatchObject({ gate: "G15", status: "fail", kind: "failed-command" });
      expect(errRes.results[0].toolVersion).toBe(expectedVer);
    }

    const garbageRes = await evalStage({
      root: dir,
      stage: "ci",
      baseSha: FAKE_SHA,
      evaluatedSha: FAKE_SHA,
      branch: "ticket/demo-01",
      gate: "G15",
      host: makeFastStageHost(dir, { versionStdout: "waza version unknown-build\n" }).host,
      env: { SUPERMAN_LEG: "linux-x64" },
    });
    expect(garbageRes.results[0]).toMatchObject({ gate: "G15", status: "fail", kind: "incomplete-report" });
    expect(garbageRes.results[0].toolVersion).toBeUndefined();

    const wrongRes = await evalStage({
      root: dir,
      stage: "ci",
      baseSha: FAKE_SHA,
      evaluatedSha: FAKE_SHA,
      branch: "ticket/demo-01",
      gate: "G15",
      host: makeFastStageHost(dir, { versionStdout: "waza version 0.41.0\n" }).host,
      env: { SUPERMAN_LEG: "linux-x64" },
    });
    expect(wrongRes.results[0]).toMatchObject({ gate: "G15", status: "fail", kind: "policy-refusal" });
    expect(wrongRes.results[0].toolVersion).toBeUndefined();
    expect(String(wrongRes.results[0].reason)).toContain(`expected ${WAZA_PIN}, actual 0.41.0`);

    const mismatchedDir = createDiskOnlyFixtureDir({
      bootstrapWazaVersion: "0.42.5",
      lockWazaVersion: "0.42.4",
    });
    const policyMismatchRes = await evalStage({
      root: mismatchedDir,
      stage: "ci",
      baseSha: FAKE_SHA,
      evaluatedSha: FAKE_SHA,
      branch: "ticket/demo-01",
      gate: "G15",
      host: makeFastStageHost(mismatchedDir).host,
      env: { SUPERMAN_LEG: "linux-x64" },
    });
    expect(policyMismatchRes.results[0]).toMatchObject({ gate: "G15", status: "fail", kind: "policy-refusal" });
    expect(String(policyMismatchRes.results[0].reason)).toContain(
      "G15: waza tool pin mismatch across policy (bootstrap.json=0.42.5, tool-assets.json=0.42.5, superman.lock.json=0.42.4)",
    );

    for (const [badPolicyFiles, expectedMsg] of [
      [{ "superman.lock.json": "{not-json" }, "malformed superman.lock.json"],
      [
        { "superman.lock.json": JSON.stringify({ version: 1 }) },
        "missing reviewed waza tool pin in superman.lock.json",
      ],
      [{ "superman.config.json": "{not-json" }, "malformed superman.config.json"],
      [
        { "superman.config.json": JSON.stringify({ gates: { waza: "bad" } }) },
        "invalid gates.waza in superman.config.json",
      ],
      [
        { "superman.config.json": JSON.stringify({ gates: { waza: { enabled: "bad" } } }) },
        "invalid gates.waza in superman.config.json",
      ],
      [
        { "superman.config.json": JSON.stringify({ gates: { waza: { enabled: true, config: 123 } } }) },
        "invalid gates.waza in superman.config.json",
      ],
      [{ "superman.config.json": JSON.stringify({ skills: null }) }, "invalid skills in superman.config.json"],
      [
        { "superman.config.json": JSON.stringify({ skills: { overlay: "not-array" } }) },
        "invalid skills.overlay in superman.config.json",
      ],
      [
        { "superman.config.json": JSON.stringify({ skills: { overlay: [123] } }) },
        "invalid skills.overlay in superman.config.json",
      ],
    ] as [Record<string, string>, string][]) {
      const badDir = createDiskOnlyFixtureDir({ extraFiles: badPolicyFiles });
      const badRes = await evalStage({
        root: badDir,
        stage: "ci",
        baseSha: FAKE_SHA,
        evaluatedSha: FAKE_SHA,
        branch: "ticket/demo-01",
        gate: "G15",
        host: makeFastStageHost(badDir).host,
        env: { SUPERMAN_LEG: "linux-x64" },
      });
      expect(badRes.results[0]).toMatchObject({ gate: "G15", status: "fail", kind: "policy-refusal" });
      expect(String(badRes.results[0].reason)).toContain(expectedMsg);
    }

    const malformedAssetsDir = createDiskOnlyFixtureDir({
      extraFiles: { ".superman/ci/tool-assets.json": "{bad-json" },
    });
    const directMalformedAssets = await runG15Waza({
      root: malformedAssetsDir,
      scanRoot: malformedAssetsDir,
      leg: "linux-x64",
      policyTools: { waza: WAZA_PIN },
      host: makeFastStageHost(malformedAssetsDir).host,
      env: { SUPERMAN_LEG: "linux-x64" },
    });
    expect(directMalformedAssets).toMatchObject({
      gate: "G15",
      status: "fail",
      kind: "policy-refusal",
      reason: "G15: malformed .superman/ci/tool-assets.json",
    });

    for (const pendingTemp of ["superman.lock.json.tmp", "superman.config.json.bak"] as const) {
      const pendingPairDir = createDiskOnlyFixtureDir({ extraFiles: { [pendingTemp]: "{}" } });
      expect(
        await runG15Waza({
          root: pendingPairDir,
          scanRoot: pendingPairDir,
          leg: "linux-x64",
          policyTools: { waza: WAZA_PIN },
          host: makeFastStageHost(pendingPairDir).host,
          env: { SUPERMAN_LEG: "linux-x64" },
        }),
        pendingTemp,
      ).toEqual({
        gate: "G15",
        status: "fail",
        kind: "policy-refusal",
        reason: `G15: ${configPairPendingMessage(pendingTemp)}`,
      });
    }

    const candidateDir = createDiskOnlyFixtureDir({
      toolAssets: makeToolAssets("candidate"),
    });
    const directCandRefused = await runG15Waza({
      root: candidateDir,
      scanRoot: candidateDir,
      leg: "linux-x64",
      policyTools: { waza: WAZA_PIN },
      host: makeFastStageHost(candidateDir).host,
      env: { SUPERMAN_LEG: "linux-x64" },
    });
    expect(directCandRefused).toMatchObject({ gate: "G15", status: "fail", kind: "policy-refusal" });
    expect(String(directCandRefused.reason)).toMatch(/^G15: /u);

    const candRefused = await evalStage({
      root: candidateDir,
      stage: "ci",
      baseSha: FAKE_SHA,
      evaluatedSha: FAKE_SHA,
      branch: "ticket/demo-01",
      gate: "G15",
      host: makeFastStageHost(candidateDir).host,
      env: { SUPERMAN_LEG: "linux-x64" },
    });
    expect(candRefused.code).toBe(1);
    expect(candRefused.results[0]).toMatchObject({ gate: "G15", status: "fail", kind: "policy-refusal" });

    const candAllowed = await evalStage({
      root: candidateDir,
      stage: "ci",
      baseSha: FAKE_SHA,
      evaluatedSha: FAKE_SHA,
      branch: "ticket/demo-01",
      gate: "G15",
      host: makeFastStageHost(candidateDir).host,
      env: { SUPERMAN_LEG: "linux-x64", SUPERMAN_ALLOW_CANDIDATE_ASSETS: "1" },
    });
    expect(candAllowed.code, candAllowed.stderr).toBe(0);
  });

  test("fails closed on missing/unsafe/non-root .waza.yaml, non-finite budgets, overlay traversal, invalid skill trees, non-compliant SKILL.md frontmatter, or missing/invalid evaluation fixtures", async () => {
    const cases: [RepoSetupOptions, string][] = [
      [{ omitDefaultFiles: [".waza.yaml"] }, "G15: missing Waza config .waza.yaml"],
      [{ extraFiles: { ".waza.yaml": "[\n" } }, "G15: malformed Waza config .waza.yaml"],
      [{ extraFiles: { ".waza.yaml": "- list-root\n" } }, "G15: malformed Waza config .waza.yaml"],
      [{ extraFiles: { ".waza.yaml": "paths:\n  skills: skills\n  evals: evals\n" } }, "no positive token budget"],
      [{ extraFiles: { ".waza.yaml": "tokens:\n  fallbackLimit: 0\n" } }, "no positive token budget"],
      [{ extraFiles: { ".waza.yaml": "tokens:\n  fallbackLimit: -5\n" } }, "no positive token budget"],
      [{ extraFiles: { ".waza.yaml": "tokens:\n  fallbackLimit: .inf\n" } }, "no positive token budget"],
      [{ extraFiles: { ".waza.yaml": "tokens:\n  fallbackLimit: .nan\n" } }, "no positive token budget"],
      [{ extraFiles: { ".waza.yaml": "tokens:\n  note: text-only\n" } }, "no positive token budget"],
      [{ extraFiles: { ".waza.yaml": "tokens:\n  budgets:\n    - 800\n    - 0\n" } }, "no positive token budget"],
      [{ extraFiles: { ".waza.yaml": "paths: invalid\ntokens:\n  limit: 800\n" } }, "declares invalid paths"],
      [{ extraFiles: { ".waza.yaml": "paths:\n  - skills\ntokens:\n  limit: 800\n" } }, "declares invalid paths"],
      [{ extraFiles: { ".waza.yaml": 'paths:\n  skills: ""\ntokens:\n  limit: 800\n' } }, "declares invalid paths"],
      [{ extraFiles: { ".waza.yaml": 'paths:\n  evals: ""\ntokens:\n  limit: 800\n' } }, "declares invalid paths"],
      [{ extraFiles: { ".waza.yaml": "paths:\n  skills: ../outside\ntokens:\n  limit: 800\n" } }, "invalid paths"],
      [{ extraFiles: { ".waza.yaml": "paths:\n  evals: ./evals\ntokens:\n  limit: 800\n" } }, "invalid paths"],
      [{ wazaConfigPath: "../outside.yaml" }, "G15: unsafe Waza config path ../outside.yaml"],
      [{ wazaConfigPath: "config/waza.yaml" }, "G15: Waza config path must be .waza.yaml, got config/waza.yaml"],
      [{ overlaySkills: ["../outside-skill"] }, "G15: unsafe overlay skill name ../outside-skill"],
      [{ overlaySkills: ["."] }, "G15: unsafe overlay skill name ."],
      [{ overlaySkills: [".."] }, "G15: unsafe overlay skill name .."],
      [{ overlaySkills: ["$bad"] }, "G15: unsafe overlay skill name $bad"],
      [{ overlaySkills: ["bad$"] }, "G15: unsafe overlay skill name bad$"],
      [{ overlaySkills: ["bad$skill"] }, "G15: unsafe overlay skill name bad$skill"],
      [
        { overlaySkills: null, extraFiles: { "skills/bad$dir/SKILL.md": SHIP_SKILL_MD } },
        "G15: unsafe skill directory name bad$dir",
      ],
      [
        { overlaySkills: [], omitDefaultFiles: ["skills/ship/SKILL.md", "skills/adr-rule/SKILL.md"] },
        "G15: configured overlay skill set is empty",
      ],
      [
        { overlaySkills: null, omitDefaultFiles: ["skills/ship/SKILL.md", "skills/adr-rule/SKILL.md"] },
        "G15: overlay skills directory skills is missing",
      ],
      [{ extraFiles: { "skills/README.md": "stray file\n" } }, "G15: unexpected non-directory in skills/README.md"],
      [
        { extraFiles: { "skills/undeclared/SKILL.md": SHIP_SKILL_MD } },
        "G15: undeclared skill directory skills/undeclared",
      ],
      [{ overlaySkills: ["ship", "adr-rule", "ghost"] }, "G15: missing overlay skill directory skills/ghost"],
      [
        { extraFiles: { "skills/ship/other.txt": "x\n" }, omitDefaultFiles: ["skills/ship/SKILL.md"] },
        "G15: missing skills/ship/SKILL.md",
      ],
      [{ extraFiles: { "skills/ship/SKILL.md": "# No frontmatter\n" } }, "non-compliant SKILL.md frontmatter"],
      [{ extraFiles: { "skills/ship/SKILL.md": "---\n[\n---\n" } }, "non-compliant SKILL.md frontmatter"],
      [
        { extraFiles: { "skills/ship/SKILL.md": "---\nname: wrong-name\ndescription: ok\n---\n" } },
        "non-compliant SKILL.md frontmatter",
      ],
      [
        { extraFiles: { "skills/ship/SKILL.md": '---\nname: ship\ndescription: ""\n---\n' } },
        "non-compliant SKILL.md frontmatter",
      ],
      [
        { omitDefaultFiles: ["evals/adr-rule/eval.yaml"] },
        "G15: missing evaluation fixture for overlay skill adr-rule",
      ],
      [{ extraFiles: { "evals/adr-rule/eval.yaml": "[\n" } }, "must declare a non-empty tasks array"],
      [
        { extraFiles: { "evals/adr-rule/eval.yaml": "name: bad\ntasks: []\n" } },
        "must declare a non-empty tasks array",
      ],
      [{ extraFiles: { "evals/adr-rule/eval.yaml": "name: bad\ntasks:\n  - 123\n" } }, "invalid task entry"],
      [{ extraFiles: { "evals/adr-rule/eval.yaml": "name: bad\ntasks:\n  - prompt: x\n" } }, "invalid task entry"],
      [
        { extraFiles: { "evals/ship/eval.yaml": 'name: bad\ntasks:\n  - id: t1\n    path: ""\n' } },
        "invalid task path",
      ],
      [
        {
          extraFiles: {
            "evals/ship/eval.yaml": "name: bad\ntasks:\n  - id: ok-first\n  - id: t2\n    path: ../escape.yaml\n",
          },
        },
        "invalid task path",
      ],
      [
        { omitDefaultFiles: ["evals/ship/tasks/preconditions.yaml"] },
        "G15: missing evaluation task fixture evals/ship/tasks/preconditions.yaml for skill ship",
      ],
      [
        { extraFiles: { "skills/adr-rule/eval/eval.yaml": ADR_RULE_EVAL_YAML } },
        "G15: ambiguous duplicate evaluation fixtures for overlay skill adr-rule",
      ],
    ];

    for (const [setup, expectedReason] of cases) {
      const dir = createDiskOnlyFixtureDir(setup);
      const res = await evalStage({
        root: dir,
        stage: "ci",
        baseSha: FAKE_SHA,
        evaluatedSha: FAKE_SHA,
        branch: "ticket/demo-01",
        gate: "G15",
        host: makeFastStageHost(dir).host,
        env: { SUPERMAN_LEG: "linux-x64" },
      });
      expect(res.code, expectedReason).toBe(1);
      expect(res.results[0]).toMatchObject({
        gate: "G15",
        status: "fail",
        kind: "policy-refusal",
        toolVersion: WAZA_PIN,
      });
      expect(String(res.results[0].reason)).toContain(expectedReason);
    }

    const emptySkillsOnDisk = createDiskOnlyFixtureDir({
      overlaySkills: null,
      omitDefaultFiles: ["skills/ship/SKILL.md", "skills/adr-rule/SKILL.md"],
    });
    mkdirSync(join(emptySkillsOnDisk, "skills"), { recursive: true });
    const emptySkillsRes = await evalStage({
      root: emptySkillsOnDisk,
      stage: "ci",
      baseSha: FAKE_SHA,
      evaluatedSha: FAKE_SHA,
      branch: "ticket/demo-01",
      gate: "G15",
      host: makeFastStageHost(emptySkillsOnDisk).host,
      env: { SUPERMAN_LEG: "linux-x64" },
    });
    expect(emptySkillsRes.results[0]).toMatchObject({
      gate: "G15",
      status: "fail",
      kind: "policy-refusal",
      reason: "G15: overlay skill set is empty",
      toolVersion: WAZA_PIN,
    });

    const fallbackCfgDir = createDiskOnlyFixtureDir({ enableWazaInConfig: null });
    const fallbackCfgRes = await evalStage({
      root: fallbackCfgDir,
      stage: "ci",
      baseSha: FAKE_SHA,
      evaluatedSha: FAKE_SHA,
      branch: "ticket/demo-01",
      gate: "G15",
      wazaConfig: { enabled: true, config: "custom/waza.yaml" },
      host: makeFastStageHost(fallbackCfgDir).host,
      env: { SUPERMAN_LEG: "linux-x64" },
    });
    expect(fallbackCfgRes.results[0]).toMatchObject({
      gate: "G15",
      status: "fail",
      kind: "policy-refusal",
      reason: "G15: Waza config path must be .waza.yaml, got custom/waza.yaml",
    });
  });

  test.each<[string, FakeWazaBehavior, string, string]>([
    [
      "non-ready skill in waza check",
      {
        checkStdout: JSON.stringify({
          skills: [
            {
              name: "adr-rule",
              ready: true,
              compliance: { passed: true },
              tokenBudget: { passed: true, tokens: 100, limit: 800 },
              evalSuite: { found: true },
            },
            {
              name: "ship",
              ready: false,
              compliance: { passed: true },
              tokenBudget: { passed: true, tokens: 100, limit: 800 },
              evalSuite: { found: true },
            },
          ],
        }),
      },
      "policy-refusal",
      "G15: skill ship is not readiness-compliant",
    ],
    [
      "non-compliant frontmatter in waza check",
      {
        checkStdout: JSON.stringify({
          skills: [
            {
              name: "adr-rule",
              ready: true,
              compliance: { passed: false, score: "low" },
              tokenBudget: { passed: true, tokens: 100, limit: 800 },
              evalSuite: { found: true },
            },
            {
              name: "ship",
              ready: true,
              compliance: { passed: true },
              tokenBudget: { passed: true, tokens: 100, limit: 800 },
              evalSuite: { found: true },
            },
          ],
        }),
      },
      "policy-refusal",
      "G15: skill adr-rule failed readiness compliance",
    ],
    [
      "missing evalSuite in waza check report",
      {
        checkStdout: JSON.stringify({
          skills: [
            {
              name: "adr-rule",
              ready: true,
              compliance: { passed: true },
              tokenBudget: { passed: true, tokens: 100, limit: 800 },
              evalSuite: { found: false },
            },
            {
              name: "ship",
              ready: true,
              compliance: { passed: true },
              tokenBudget: { passed: true, tokens: 100, limit: 800 },
              evalSuite: { found: true },
            },
          ],
        }),
      },
      "policy-refusal",
      "G15: skill adr-rule is missing an evaluation suite",
    ],
    [
      "over-budget tokens > limit in waza check report",
      {
        checkStdout: JSON.stringify({
          skills: [
            {
              name: "adr-rule",
              ready: true,
              compliance: { passed: true },
              tokenBudget: { passed: true, tokens: 801, limit: 800 },
              evalSuite: { found: true },
            },
            {
              name: "ship",
              ready: true,
              compliance: { passed: true },
              tokenBudget: { passed: true, tokens: 100, limit: 800 },
              evalSuite: { found: true },
            },
          ],
        }),
      },
      "policy-refusal",
      "G15: skill adr-rule exceeded token budget (801 > 800)",
    ],
    [
      "tokenBudget.passed false in waza check report",
      {
        checkStdout: JSON.stringify({
          skills: [
            {
              name: "adr-rule",
              ready: true,
              compliance: { passed: true },
              tokenBudget: { passed: false, tokens: 700, limit: 800 },
              evalSuite: { found: true },
            },
            {
              name: "ship",
              ready: true,
              compliance: { passed: true },
              tokenBudget: { passed: true, tokens: 100, limit: 800 },
              evalSuite: { found: true },
            },
          ],
        }),
      },
      "policy-refusal",
      "exceeded token budget",
    ],
    [
      "empty skills array in waza check report",
      { checkStdout: JSON.stringify({ skills: [] }) },
      "incomplete-report",
      "G15: waza check produced malformed or unsupported JSON output",
    ],
    [
      "empty skill name in waza check report",
      {
        checkStdout: JSON.stringify({
          skills: [
            {
              name: "",
              ready: true,
              compliance: { passed: true },
              tokenBudget: { passed: true, tokens: 10, limit: 800 },
              evalSuite: { found: true },
            },
          ],
        }),
      },
      "incomplete-report",
      "malformed or unsupported JSON",
    ],
    [
      "null compliance object in waza check report",
      {
        checkStdout: JSON.stringify({
          skills: [
            {
              name: "ship",
              ready: true,
              compliance: null,
              tokenBudget: { passed: true, tokens: 10, limit: 800 },
              evalSuite: { found: true },
            },
          ],
        }),
      },
      "incomplete-report",
      "malformed or unsupported JSON",
    ],
    [
      "null tokenBudget object in waza check report",
      {
        checkStdout: JSON.stringify({
          skills: [
            {
              name: "ship",
              ready: true,
              compliance: { passed: true },
              tokenBudget: null,
              evalSuite: { found: true },
            },
          ],
        }),
      },
      "incomplete-report",
      "malformed or unsupported JSON",
    ],
    [
      "null evalSuite object in waza check report",
      {
        checkStdout: JSON.stringify({
          skills: [
            {
              name: "ship",
              ready: true,
              compliance: { passed: true },
              tokenBudget: { passed: true, tokens: 10, limit: 800 },
              evalSuite: null,
            },
          ],
        }),
      },
      "incomplete-report",
      "malformed or unsupported JSON",
    ],
    [
      "non-boolean compliance.passed in waza check report",
      {
        checkStdout: JSON.stringify({
          skills: [
            {
              name: "ship",
              ready: true,
              compliance: { passed: "yes" },
              tokenBudget: { passed: true, tokens: 10, limit: 800 },
              evalSuite: { found: true },
            },
          ],
        }),
      },
      "incomplete-report",
      "malformed or unsupported JSON",
    ],
    [
      "non-boolean tokenBudget.passed in waza check report",
      {
        checkStdout: JSON.stringify({
          skills: [
            {
              name: "ship",
              ready: true,
              compliance: { passed: true },
              tokenBudget: { passed: "yes", tokens: 10, limit: 800 },
              evalSuite: { found: true },
            },
          ],
        }),
      },
      "incomplete-report",
      "malformed or unsupported JSON",
    ],
    [
      "negative tokenBudget.tokens in waza check report",
      {
        checkStdout: JSON.stringify({
          skills: [
            {
              name: "ship",
              ready: true,
              compliance: { passed: true },
              tokenBudget: { passed: true, tokens: -1, limit: 800 },
              evalSuite: { found: true },
            },
          ],
        }),
      },
      "incomplete-report",
      "malformed or unsupported JSON",
    ],
    [
      "zero tokenBudget.limit in waza check report",
      {
        checkStdout: JSON.stringify({
          skills: [
            {
              name: "ship",
              ready: true,
              compliance: { passed: true },
              tokenBudget: { passed: true, tokens: 0, limit: 0 },
              evalSuite: { found: true },
            },
          ],
        }),
      },
      "incomplete-report",
      "malformed or unsupported JSON",
    ],
    [
      "non-boolean evalSuite.found in waza check report",
      {
        checkStdout: JSON.stringify({
          skills: [
            {
              name: "ship",
              ready: true,
              compliance: { passed: true },
              tokenBudget: { passed: true, tokens: 10, limit: 800 },
              evalSuite: { found: "yes" },
            },
          ],
        }),
      },
      "incomplete-report",
      "malformed or unsupported JSON",
    ],
    [
      "duplicate skill in waza check report",
      {
        checkStdout: JSON.stringify(validCheckReport(["ship", "ship"])),
      },
      "incomplete-report",
      "G15: waza check reported duplicate skill ship",
    ],
    [
      "unexpected extra skill in waza check report",
      {
        checkStdout: JSON.stringify(validCheckReport(["adr-rule", "ship", "extra"])),
      },
      "incomplete-report",
      "G15: waza check unexpected skill inventory",
    ],
    [
      "wrong skill substituted with equal count in waza check report",
      {
        checkStdout: JSON.stringify(validCheckReport(["ship", "other"])),
      },
      "incomplete-report",
      "G15: waza check omitted overlay skill(s): adr-rule",
    ],
    [
      "skipped overlay skill in waza check report",
      {
        checkStdout: JSON.stringify(validCheckReport(["ship"])),
      },
      "incomplete-report",
      "G15: waza check omitted overlay skill(s): adr-rule",
    ],
    [
      "non-boolean ready field in waza check report",
      {
        checkStdout: JSON.stringify({
          skills: [
            {
              name: "ship",
              ready: "yes",
              compliance: { passed: true },
              tokenBudget: { passed: true, tokens: 10, limit: 800 },
              evalSuite: { found: true },
            },
          ],
        }),
      },
      "incomplete-report",
      "malformed or unsupported JSON",
    ],
    [
      "non-object skill entry in waza check report",
      {
        checkStdout: JSON.stringify({ skills: [null] }),
      },
      "incomplete-report",
      "malformed or unsupported JSON",
    ],
    [
      "malformed waza check JSON output",
      { checkStdout: "not-json-at-all" },
      "incomplete-report",
      "malformed or unsupported JSON",
    ],
    [
      "nonzero exit from waza check despite passing JSON",
      { checkExit: 1 },
      "failed-command",
      "G15: waza check exited 1",
    ],
    [
      "over-budget skill in waza tokens check",
      {
        tokensStdout: JSON.stringify({
          totalFiles: 2,
          exceededCount: 1,
          results: [
            { file: "skills/adr-rule/SKILL.md", tokens: 120, limit: 800, exceeded: false },
            { file: "skills/ship/SKILL.md", tokens: 950, limit: 800, exceeded: true },
          ],
        }),
        tokensExit: 1,
      },
      "policy-refusal",
      "G15: waza tokens check reported over-budget file(s): skills/ship/SKILL.md (950/800)",
    ],
    [
      "tokens > limit with exceeded false in waza tokens check",
      {
        tokensStdout: JSON.stringify({
          totalFiles: 2,
          exceededCount: 0,
          results: [
            { file: "skills/adr-rule/SKILL.md", tokens: 120, limit: 800, exceeded: false },
            { file: "skills/ship/SKILL.md", tokens: 801, limit: 800, exceeded: false },
          ],
        }),
      },
      "policy-refusal",
      "skills/ship/SKILL.md (801/800)",
    ],
    [
      "exceededCount > 0 with non-exceeded entries in waza tokens check",
      {
        tokensStdout: JSON.stringify({
          totalFiles: 2,
          exceededCount: 2,
          results: [
            { file: "skills/adr-rule/SKILL.md", tokens: 120, limit: 800, exceeded: false },
            { file: "skills/ship/SKILL.md", tokens: 120, limit: 800, exceeded: false },
          ],
        }),
      },
      "policy-refusal",
      "exceededCount=2",
    ],
    [
      "duplicate file entry in waza tokens check",
      {
        tokensStdout: JSON.stringify({
          totalFiles: 2,
          exceededCount: 0,
          results: [
            { file: "skills/ship/SKILL.md", tokens: 120, limit: 800, exceeded: false },
            { file: "./skills/ship/SKILL.md", tokens: 120, limit: 800, exceeded: false },
          ],
        }),
      },
      "incomplete-report",
      "G15: waza tokens check reported duplicate file skills/ship/SKILL.md",
    ],
    [
      "totalFiles 0 in waza tokens check",
      {
        tokensStdout: JSON.stringify({ totalFiles: 0, exceededCount: 0, results: [] }),
      },
      "incomplete-report",
      "G15: waza tokens check produced malformed or unsupported JSON output",
    ],
    [
      "negative exceededCount in waza tokens check",
      {
        tokensStdout: JSON.stringify({
          totalFiles: 1,
          exceededCount: -1,
          results: [{ file: "skills/ship/SKILL.md", tokens: 10, limit: 800, exceeded: false }],
        }),
      },
      "incomplete-report",
      "waza tokens check produced malformed or unsupported JSON output",
    ],
    [
      "non-array results in waza tokens check",
      {
        tokensStdout: JSON.stringify({ totalFiles: 1, exceededCount: 0, results: "bad" }),
      },
      "incomplete-report",
      "waza tokens check produced malformed or unsupported JSON output",
    ],
    [
      "results length mismatch with totalFiles in waza tokens check",
      {
        tokensStdout: JSON.stringify({
          totalFiles: 2,
          exceededCount: 0,
          results: [{ file: "skills/ship/SKILL.md", tokens: 10, limit: 800, exceeded: false }],
        }),
      },
      "incomplete-report",
      "waza tokens check produced malformed or unsupported JSON output",
    ],
    [
      "empty file path in waza tokens check result",
      {
        tokensStdout: JSON.stringify({
          totalFiles: 1,
          exceededCount: 0,
          results: [{ file: "", tokens: 10, limit: 800, exceeded: false }],
        }),
      },
      "incomplete-report",
      "G15: waza tokens check contains malformed result entry",
    ],
    [
      "zero limit in waza tokens check result",
      {
        tokensStdout: JSON.stringify({
          totalFiles: 1,
          exceededCount: 0,
          results: [{ file: "skills/ship/SKILL.md", tokens: 0, limit: 0, exceeded: false }],
        }),
      },
      "incomplete-report",
      "malformed result entry",
    ],
    [
      "non-boolean exceeded in waza tokens check result",
      {
        tokensStdout: JSON.stringify({
          totalFiles: 1,
          exceededCount: 0,
          results: [{ file: "skills/ship/SKILL.md", tokens: 10, limit: 800, exceeded: "no" }],
        }),
      },
      "incomplete-report",
      "malformed result entry",
    ],
    [
      "negative tokens in waza tokens check result",
      {
        tokensStdout: JSON.stringify({
          totalFiles: 1,
          exceededCount: 0,
          results: [{ file: "skills/ship/SKILL.md", tokens: -1, limit: 800, exceeded: false }],
        }),
      },
      "incomplete-report",
      "malformed result entry",
    ],
    [
      "non-object result entry in waza tokens check",
      {
        tokensStdout: JSON.stringify({
          totalFiles: 1,
          exceededCount: 0,
          results: [null],
        }),
      },
      "incomplete-report",
      "malformed result entry",
    ],
    [
      "unnormalized mid-path dot segment in waza tokens check",
      {
        tokensStdout: JSON.stringify({
          totalFiles: 2,
          exceededCount: 0,
          results: [
            { file: "skills/adr-rule/SKILL.md", tokens: 120, limit: 800, exceeded: false },
            { file: "skills/./ship/SKILL.md", tokens: 120, limit: 800, exceeded: false },
          ],
        }),
      },
      "incomplete-report",
      "G15: waza tokens check omitted overlay skill file(s): skills/ship/SKILL.md",
    ],
    [
      "skipped overlay skill in waza tokens check",
      {
        tokensStdout: JSON.stringify({
          totalFiles: 1,
          exceededCount: 0,
          results: [{ file: "skills/ship/SKILL.md", tokens: 120, limit: 800, exceeded: false }],
        }),
      },
      "incomplete-report",
      "G15: waza tokens check omitted overlay skill file(s): skills/adr-rule/SKILL.md",
    ],
    [
      "malformed waza tokens check output",
      { tokensStdout: '{"totalFiles": "two"}' },
      "incomplete-report",
      "waza tokens check",
    ],
    [
      "nonzero exit from waza tokens check despite zero exceededCount",
      { tokensExit: 2 },
      "failed-command",
      "G15: waza tokens check exited 2",
    ],
  ])("fails G15 on %s", async (_label, fakeWaza, expectedKind, expectedReason) => {
    const res = await evalStage({
      root: templateRepoDir,
      stage: "ci",
      baseSha: FAKE_SHA,
      evaluatedSha: FAKE_SHA,
      branch: "ticket/demo-01",
      gate: "G15",
      host: makeFastStageHost(templateRepoDir, fakeWaza).host,
      env: { SUPERMAN_LEG: "linux-x64" },
    });
    expect(res.code).toBe(1);
    expect(res.results[0]).toMatchObject({
      gate: "G15",
      status: "fail",
      kind: expectedKind,
      toolVersion: WAZA_PIN,
    });
    expect(String(res.results[0].reason)).toContain(expectedReason);
  });

  test("refuses symlinked policy/config/skill/eval paths, ancestor symlinks, and ENOTDIR non-directory ancestors with exact reasons", async () => {
    const outsideDir = makeTempDir("superman-g15-out-");
    const outsideFile = join(outsideDir, "outside.yaml");
    writeFileSync(outsideFile, VALID_WAZA_YAML, "utf8");

    const checkSymlinkCase = async (mutate: (dir: string) => void, expectedReason: string, expectedVer?: string) => {
      const dir = createDiskOnlyFixtureDir();
      mutate(dir);
      const res = await evalStage({
        root: dir,
        stage: "ci",
        baseSha: FAKE_SHA,
        evaluatedSha: FAKE_SHA,
        branch: "ticket/demo-01",
        gate: "G15",
        host: makeFastStageHost(dir).host,
        env: { SUPERMAN_LEG: "linux-x64" },
      });
      expect(res.results[0]).toMatchObject({
        gate: "G15",
        status: "fail",
        kind: "policy-refusal",
        reason: expectedReason,
      });
      expect(res.results[0].toolVersion).toBe(expectedVer);
    };

    await checkSymlinkCase(
      (dir) => {
        rmSync(join(dir, ".waza.yaml"));
        symlinkSync(outsideFile, join(dir, ".waza.yaml"));
      },
      "G15: symlink is not allowed at .waza.yaml",
      WAZA_PIN,
    );

    await checkSymlinkCase(
      (dir) => {
        rmSync(join(dir, "superman.config.json"));
        symlinkSync(outsideFile, join(dir, "superman.config.json"));
      },
      "G15: symlink is not allowed at superman.config.json",
      WAZA_PIN,
    );

    await checkSymlinkCase((dir) => {
      const validAssetsCopy = join(outsideDir, "tool-assets.json");
      writeFileSync(validAssetsCopy, readFileSync(join(dir, ".superman/ci/tool-assets.json"), "utf8"), "utf8");
      rmSync(join(dir, ".superman/ci/tool-assets.json"));
      symlinkSync(validAssetsCopy, join(dir, ".superman/ci/tool-assets.json"));
    }, "G15: symlink is not allowed at .superman/ci/tool-assets.json");

    await checkSymlinkCase((dir) => {
      rmSync(join(dir, "superman.lock.json"));
      symlinkSync(outsideFile, join(dir, "superman.lock.json"));
    }, "G15: symlink is not allowed at superman.lock.json");

    await checkSymlinkCase(
      (dir) => {
        rmSync(join(dir, "skills"), { recursive: true, force: true });
        symlinkSync(outsideDir, join(dir, "skills"));
      },
      "G15: symlink is not allowed at skills",
      WAZA_PIN,
    );

    await checkSymlinkCase(
      (dir) => {
        symlinkSync(outsideDir, join(dir, "skills", "linked-skill"));
      },
      "G15: symlink is not allowed in skills/linked-skill",
      WAZA_PIN,
    );

    await checkSymlinkCase(
      (dir) => {
        rmSync(join(dir, "skills", "ship", "SKILL.md"));
        symlinkSync(outsideFile, join(dir, "skills", "ship", "SKILL.md"));
      },
      "G15: symlink is not allowed at skills/ship/SKILL.md",
      WAZA_PIN,
    );

    await checkSymlinkCase(
      (dir) => {
        symlinkSync(outsideFile, join(dir, "skills", "ship", "linked.md"));
      },
      "G15: symlink is not allowed in overlay skill tree: skills/ship/linked.md",
      WAZA_PIN,
    );

    await checkSymlinkCase(
      (dir) => {
        rmSync(join(dir, "evals", "ship"), { recursive: true, force: true });
        symlinkSync(outsideDir, join(dir, "evals", "ship"));
      },
      "G15: symlink is not allowed at evals/ship",
      WAZA_PIN,
    );

    await checkSymlinkCase(
      (dir) => {
        rmSync(join(dir, "evals", "ship", "eval.yaml"));
        symlinkSync(outsideFile, join(dir, "evals", "ship", "eval.yaml"));
      },
      "G15: symlink is not allowed at evals/ship/eval.yaml",
      WAZA_PIN,
    );

    await checkSymlinkCase(
      (dir) => {
        symlinkSync(outsideFile, join(dir, "evals", "ship", "extra-linked.yaml"));
      },
      "G15: symlink is not allowed in evaluation fixture tree: evals/ship/extra-linked.yaml",
      WAZA_PIN,
    );

    await checkSymlinkCase(
      (dir) => {
        rmSync(join(dir, "evals", "ship", "tasks"), { recursive: true, force: true });
        symlinkSync(outsideDir, join(dir, "evals", "ship", "tasks"));
      },
      "G15: symlink is not allowed at evals/ship/tasks",
      WAZA_PIN,
    );

    await checkSymlinkCase(
      (dir) => {
        rmSync(join(dir, "evals", "ship", "tasks"), { recursive: true, force: true });
        writeFileSync(join(dir, "evals", "ship", "tasks"), "regular-file-blocking-dir\n", "utf8");
      },
      "G15: evals/ship/tasks is not a directory",
      WAZA_PIN,
    );
  });
});

describe("doctor Waza pin verification", () => {
  test("doctor verifies pinned waza version, suppresses pins pass when waza is omitted despite other passing pins, and emits no spurious pins failure when superman.lock.json is absent", async () => {
    const platform = `${process.platform}-${process.arch}`;
    const validFixtureCfg = JSON.parse(
      readFileSync(new URL("./fixtures/config.valid.json", import.meta.url), "utf8"),
    ) as Record<string, unknown>;
    (validFixtureCfg.identity as Record<string, unknown>).agent = {
      mode: "machine-user",
      login: "superman-bot",
    };
    (validFixtureCfg.affected as { enabled: boolean; cache: { local: boolean; actions: boolean } }).enabled = false;
    (validFixtureCfg.affected as { cache: { local: boolean; actions: boolean } }).cache.local = false;
    (validFixtureCfg.affected as { cache: { local: boolean; actions: boolean } }).cache.actions = false;
    (validFixtureCfg.gates as Record<string, unknown>).waza = { enabled: true };

    const setupDoctorDir = (lockState: "with-waza" | "without-waza" | "missing-file") => {
      const dir = makeTempDir("superman-g15-doc-");
      mkdirSync(join(dir, ".git"), { recursive: true });
      mkdirSync(join(dir, ".superman", "ci"), { recursive: true });
      mkdirSync(join(dir, "src"), { recursive: true });
      writeFileSync(join(dir, "src", "main.ts"), "export {};\n");
      const denoBin = join(dir, "deno");
      writeFileSync(denoBin, "deno");
      writeFileSync(join(dir, "superman.config.json"), JSON.stringify(validFixtureCfg));
      if (lockState !== "missing-file") {
        writeFileSync(
          join(dir, "superman.lock.json"),
          JSON.stringify({
            version: 1,
            pocock: { repo: "mattpocock/skills", sha: "0".repeat(40), files: {} },
            overlay: { repo: "r3dlex/superman", version: "0.1.0", files: {} },
            tools: {
              deno: "2.9.8",
              pnpm: "12.29.0",
              trivy: "0.76.1",
              node: "26",
              ...(lockState === "with-waza" ? { waza: WAZA_PIN } : {}),
            },
          }),
        );
      }
      writeFileSync(
        join(dir, ".superman", "ci", "tool-assets.json"),
        JSON.stringify({
          deno: {
            version: "2.9.8",
            [platform]: { binarySha256: sha256("deno") },
            digests: [{ name: "entry", path: "src/main.ts", sha256: sha256("export {};\n") }],
          },
        }),
      );
      return { dir, denoBin };
    };

    const makeDoctorHost = (targetDir: string, targetDenoBin: string, wazaVerOut: string, throwMissing = false) => {
      const responder = responderHost(
        [
          [
            (c) => c.program === "gh" && c.args[0] === "auth",
            {
              stdout:
                "github.com\n  Logged in to github.com account superman-bot\n  - Token scopes: 'repo', 'workflow'\n",
            },
          ],
          [
            (c) => c.program === "gh" && c.args[0] === "api" && c.args[1] === "/user",
            { stdout: '{"login":"superman-bot"}\n' },
          ],
          [(c) => c.program === "gh" && c.args[0] === "api", { stdout: '{"permission":"read"}\n' }],
          [
            (c) => c.program === "git" && c.args[0] === "remote",
            { stdout: "https://github.com/superman-bot/superman.git\n" },
          ],
          [(c) => c.program === "git" && c.args[0] === "config", { stdout: "", status: 1 }],
          [(c) => c.program === "pnpm", { stdout: "12.29.0\n" }],
          [(c) => c.program.endsWith("waza"), throwMissing ? { throwNotFound: true } : { stdout: wazaVerOut }],
          [(c) => c.program === "trivy", { stdout: "Version: 0.76.1\n" }],
          [
            (c) => c.program.endsWith("deno") && c.args[0] === "--version",
            { stdout: "deno 2.9.8 (stable, release, aarch64-apple-darwin)\nv8 14.2.231.9\ntypescript 5.9.2\n" },
          ],
          [
            (c) => c.program.endsWith("deno") && c.args[0] === "eval",
            { stdout: `{"main":"file:///tmp/$deno$eval.mts","exec":${JSON.stringify(targetDenoBin)}}\n` },
          ],
          [(c) => c.program === "node" && c.args[0] === "--version", { stdout: "v26.1.0\n" }],
          [(c) => c.program === "node" && c.args[0] === "-p", { stdout: "undefined\n" }],
          [
            (c) => c.program === "git" && c.args[0] === "rev-parse" && c.args[1] === "--git-path",
            { stdout: ".git/superman/receipts\n" },
          ],
          [
            (c) => c.program === "git" && c.args[0] === "rev-parse" && c.args[1] === "--path-format=absolute",
            { stdout: `${join(targetDir, ".git")}\n` },
          ],
          [(c) => c.program === "git" && c.args[0] === "rev-parse", { stdout: `${"a".repeat(40)}\n` }],
        ],
        targetDir,
      );
      return Object.assign(responder.host, {
        mainModule: `file://${join(targetDir, "src", "main.ts")}`,
        execPath: () => targetDenoBin,
      });
    };

    const { dir, denoBin } = setupDoctorDir("with-waza");
    const docEnv = { ARCHGATE_TELEMETRY: "0", SUPERMAN_DENO_BIN: denoBin, PATH: "/bin" };

    const okRes = await cliRun(["doctor"], {
      cwd: dir,
      host: makeDoctorHost(dir, denoBin, `waza version ${WAZA_PIN}\n`),
      env: docEnv,
    });
    expect(okRes.code, okRes.stderr).toBe(0);
    const okReceipt = JSON.parse(readFileSync(okRes.receipt as string, "utf8")) as {
      results: { gate: string; status: string }[];
    };
    expect(okReceipt.results.filter((r) => r.gate === "pins")).toEqual([{ gate: "pins", status: "pass" }]);

    const wrongRes = await cliRun(["doctor"], {
      cwd: dir,
      host: makeDoctorHost(dir, denoBin, "waza version 0.40.0\n"),
      env: docEnv,
    });
    expect(wrongRes.code).toBe(1);
    expect(wrongRes.stderr).toContain(`waza 0.40.0 does not match the lock pin ${WAZA_PIN}`);
    const wrongReceipt = JSON.parse(readFileSync(wrongRes.receipt as string, "utf8")) as {
      results: { gate: string; status: string }[];
    };
    expect(wrongReceipt.results.some((r) => r.gate === "pins" && r.status === "pass")).toBe(false);

    const missingBinRes = await cliRun(["doctor"], {
      cwd: dir,
      host: makeDoctorHost(dir, denoBin, "", true),
      env: docEnv,
    });
    expect(missingBinRes.code).toBe(2);
    expect(missingBinRes.stderr).toContain("waza is not installed");

    const withoutWaza = setupDoctorDir("without-waza");
    const noPinRes = await cliRun(["doctor"], {
      cwd: withoutWaza.dir,
      host: makeDoctorHost(withoutWaza.dir, withoutWaza.denoBin, `waza version ${WAZA_PIN}\n`),
      env: { ARCHGATE_TELEMETRY: "0", SUPERMAN_DENO_BIN: withoutWaza.denoBin, PATH: "/bin" },
    });
    expect(noPinRes.code).toBe(1);
    expect(noPinRes.stderr).toContain("waza pin is missing from superman.lock.json");
    const noPinReceipt = JSON.parse(readFileSync(noPinRes.receipt as string, "utf8")) as {
      results: { gate: string; status: string; reason?: string }[];
    };
    expect(noPinReceipt.results.filter((r) => r.gate === "pins")).toEqual([
      {
        gate: "pins",
        status: "fail",
        reason: "waza pin is missing from superman.lock.json",
      },
    ]);

    const absentLock = setupDoctorDir("missing-file");
    const absentLockRes = await cliRun(["doctor"], {
      cwd: absentLock.dir,
      host: makeDoctorHost(absentLock.dir, absentLock.denoBin, `waza version ${WAZA_PIN}\n`),
      env: { ARCHGATE_TELEMETRY: "0", SUPERMAN_DENO_BIN: absentLock.denoBin, PATH: "/bin" },
    });
    expect(absentLockRes.code).toBe(1);
    expect(absentLockRes.stderr).not.toContain("waza pin is missing from superman.lock.json");
    const absentLockReceipt = JSON.parse(readFileSync(absentLockRes.receipt as string, "utf8")) as {
      results: { gate: string; status: string }[];
    };
    expect(absentLockReceipt.results.some((r) => r.gate === "pins")).toBe(false);
  });
});
