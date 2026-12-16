import { existsSync, mkdirSync, mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { loadConfig, type SupermanConfig } from "../../src/config.ts";
import { evaluateFullStageQuality } from "../../src/gates/stageQuality.ts";
import { configTemplate } from "../../src/templates/config.ts";
import { gitIn, writeValidSafetyLedger } from "./affectedEnv.ts";
import { type Call, nodeHost, type Row, responderHost } from "./execHost.ts";

export const FIXED_STAGE_NOW = () => new Date("2026-12-08T12:00:00.000Z");

export const VITEST_PASS_JSON = JSON.stringify({
  success: true,
  numTotalTests: 1,
  numPassedTests: 1,
  numFailedTests: 0,
  numPendingTests: 0,
  numTodoTests: 0,
});

const VALID_BIOME = JSON.stringify({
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

const VALID_KNIP = JSON.stringify({ entry: ["src/index.ts"], project: ["src/**/*.ts"] });
const VALID_JSCPD = JSON.stringify({ minTokens: 50, minLines: 5 });

export const runStageQuality = (value: Record<string, unknown>) =>
  evaluateFullStageQuality(value as unknown as Parameters<typeof evaluateFullStageQuality>[0]);

export function writeRepoFile(root: string, rel: string, content: string): void {
  const full = join(root, rel);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, content, "utf8");
}

export function installCheckerBins(root: string, contents: Record<string, string>): void {
  writeRepoFile(root, "node_modules/.bin/deno", "#!/usr/bin/env node\nconsole.log('deno');\n");
  for (const [name, body] of Object.entries(contents)) {
    writeRepoFile(root, `node_modules/.bin/${name}`, body);
  }
}

export function makeHybridHost(
  cwd: string,
  rows: readonly Row[],
): { host: ReturnType<typeof nodeHost>; calls: Call[] } {
  const realGit = nodeHost();
  const denoRow: Row = [
    ({ program, args }: { program: string; args: string[] }) => program.endsWith("deno") && args[0] === "--version",
    { status: 0, stdout: "deno 2.9.8\n" },
  ];
  const { host: fakeTools, calls } = responderHost([denoRow, ...rows], cwd);
  const host = {
    Command: class HybridCommand {
      private readonly inner: { spawn: () => unknown };
      constructor(
        program: string,
        options: { args: string[]; cwd?: string; env?: Record<string, string>; clearEnv?: boolean },
      ) {
        this.inner =
          program === "git"
            ? new (realGit.Command as unknown as new (p: string, o: unknown) => { spawn: () => unknown })(
                program,
                options,
              )
            : new (fakeTools.Command as unknown as new (p: string, o: unknown) => { spawn: () => unknown })(
                program,
                options,
              );
      }
      spawn() {
        return this.inner.spawn();
      }
    } as unknown as ReturnType<typeof nodeHost>["Command"],
    kill() {},
    cwd: () => cwd,
  };
  return { host, calls };
}

export function createStageCacheRepo(
  dirs: string[],
  affectedPatch: Record<string, unknown>,
  extraFiles: Record<string, string>,
): { cwd: string; baseSha: string; cfg: SupermanConfig } {
  const cwd = mkdtempSync(join(tmpdir(), "superman-cache-stage-"));
  dirs.push(cwd);
  gitIn(cwd, "init", "-b", "main");
  const cfg = JSON.parse(
    configTemplate({
      appId: 42,
      appSlug: "acme-agent",
      approver: "octo",
      repo: "acme/widgets",
      requiredChecks: [{ workflow: ".github/workflows/superman.yml", job: "gates", app: "github-actions" }],
    }),
  ) as Record<string, unknown>;
  cfg.affected = {
    enabled: true,
    providers: "auto",
    typecheck: {
      mode: "verified-projects",
      projects: [
        {
          id: "widget",
          root: "apps/widget",
          match: ["apps/widget/**"],
          command: ["pnpm", "exec", "tsrs", "--noEmit", "-p", "apps/widget/tsconfig.json"],
        },
      ],
    },
    global: [],
    links: [],
    globs: [
      {
        match: "apps/widget/**",
        target: "projects:widget",
        test: ["pnpm", "exec", "vitest", "run", "test/widget.test.ts"],
      },
    ],
    ignore: ["docs/**", ".scratch/**"],
    forceFull: [],
    missWindowPrs: 50,
    missResetAt: null,
    safetyLedgerMaxAgeHours: 48,
    cache: {
      local: true,
      actions: false,
      resetAt: null,
      remote: { url: null, bucketPrefix: "superman", publicKey: null },
    },
    deploy: {},
    ...affectedPatch,
  };
  writeRepoFile(cwd, ".gitignore", "node_modules/\n.superman-ci/\n");
  writeRepoFile(cwd, "superman.config.json", `${JSON.stringify(cfg, null, 2)}\n`);
  writeRepoFile(cwd, "package.json", '{"name":"widgets","version":"1.0.0"}\n');
  writeRepoFile(cwd, "pnpm-lock.yaml", "lockfileVersion: '9.0'\n");
  writeRepoFile(cwd, "vitest.config.ts", "export default {};\n");
  writeRepoFile(cwd, "biome.json", `${VALID_BIOME}\n`);
  writeRepoFile(cwd, "knip.json", `${VALID_KNIP}\n`);
  writeRepoFile(cwd, ".jscpd.json", `${VALID_JSCPD}\n`);
  writeRepoFile(cwd, "src/index.ts", "export const root = 1;\n");
  writeRepoFile(cwd, "apps/widget/tsconfig.json", '{"compilerOptions":{}}\n');
  writeRepoFile(cwd, "apps/widget/index.ts", "export const w = 1;\n");
  writeRepoFile(cwd, "test/widget.test.ts", "export const ok = true;\n");
  writeRepoFile(cwd, "test/fixtures/data.json", '{"v":1}\n');
  writeRepoFile(cwd, "skills/ship/SKILL.md", "# ship v1\n");
  writeRepoFile(cwd, "schema/config.v1.json", '{"type":"object","title":"v1"}\n');
  writeRepoFile(
    cwd,
    ".superman/ci/tool-assets.json",
    JSON.stringify({
      deno: {
        version: "2.9.8",
        status: "accepted",
        approval: "gate1#1",
        "darwin-arm64": {
          url: "https://github.com/denoland/deno/releases/download/v2.9.8/deno-aarch64-apple-darwin.zip",
          sha256: "a".repeat(64),
          binarySha256: "b".repeat(64),
        },
        "linux-x64": {
          url: "https://github.com/denoland/deno/releases/download/v2.9.8/deno-x86_64-unknown-linux-gnu.zip",
          sha256: "c".repeat(64),
          binarySha256: "d".repeat(64),
        },
      },
    }),
  );
  writeRepoFile(
    cwd,
    ".superman/ci/bootstrap.json",
    JSON.stringify({
      tools: {
        archgate: "0.61.0",
        tsrs: "0.20.1-ts7.1.0-beta",
        vitest: "5.0.5",
        knip: "6.43.0",
        jscpd: "5.4.2",
        biome: "2.6.4",
        stryker: "10.1.1",
        typescript: "7.1.0-beta",
        trivy: "0.76.1",
      },
      quality: {
        duplication: { corpus: "src/**/*.ts", minTokens: 50, minLines: 5 },
        mutation: { scope: ["src/**/*.ts", "!**/*.test.ts"], budget: 40, critical: [] },
      },
    }),
  );
  for (const [rel, body] of Object.entries(extraFiles)) writeRepoFile(cwd, rel, body);
  gitIn(cwd, "add", "-A");
  gitIn(cwd, "commit", "-m", "base");
  const loaded = loadConfig(cwd).config as SupermanConfig;
  writeValidSafetyLedger(cwd, loaded, "2026-12-08T00:00:00.000Z");
  return { cwd, baseSha: gitIn(cwd, "rev-parse", "HEAD"), cfg: loaded };
}

function makeJscpdReport(nowIso: string, pct: number): string {
  const lines = 10;
  const dupLines = Math.round((lines * pct) / 100);
  const tokens = 100;
  const dupTokens = Math.round((tokens * pct) / 100);
  const total = {
    clones: 0,
    duplicatedLines: dupLines,
    duplicatedTokens: dupTokens,
    lines,
    newClones: 0,
    newDuplicatedLines: 0,
    percentage: pct,
    percentageTokens: pct,
    sources: 1,
    tokens,
  };
  return JSON.stringify({
    duplicates: [],
    statistics: { detectionDate: nowIso, formats: { typescript: total }, total },
  });
}

export function makeStandardToolRows(cwd: string, jscpdFail = false): Row[] {
  return [
    [
      ({ args }: { args: string[] }) => args.includes("knip") && args.includes("--version"),
      { status: 0, stdout: "6.43.0\n" },
    ],
    [
      ({ args }: { args: string[] }) => args.includes("knip"),
      { status: 0, stdout: JSON.stringify({ files: [], issues: [] }) },
    ],
    [
      ({ args }: { args: string[] }) => args.includes("biome") && args.includes("--version"),
      { status: 0, stdout: "Version: 2.6.4\n" },
    ],
    [
      ({ args }: { args: string[] }) => args.includes("biome"),
      { status: 0, stdout: JSON.stringify({ diagnostics: [] }) },
    ],
    [
      ({ args }: { args: string[] }) => args.includes("jscpd") && args.includes("--version"),
      { status: 0, stdout: "jscpd 5.4.2\n" },
    ],
    [
      ({ args }: { args: string[] }) => args.includes("jscpd"),
      ({ args, cwd: toolCwd }: { args: string[]; cwd?: string }) => {
        if (jscpdFail) return { status: 1, stderr: "jscpd error" };
        const outIdx = args.indexOf("--output");
        const outDir = outIdx >= 0 ? (args[outIdx + 1] as string) : join(toolCwd ?? cwd, ".superman-ci", "duplication");
        mkdirSync(outDir, { recursive: true });
        writeFileSync(join(outDir, "jscpd-report.json"), makeJscpdReport(FIXED_STAGE_NOW().toISOString(), 0), "utf8");
        return { status: 0, stdout: "" };
      },
    ],
    [({ args }: { args: string[] }) => args.includes("vitest"), { status: 0, stdout: `${VITEST_PASS_JSON}\n` }],
    [() => true, { status: 0, stdout: "" }],
  ];
}

export function countJsonFiles(rootDir: string): number {
  if (!existsSync(rootDir)) return 0;
  let count = 0;
  const stack = [rootDir];
  while (stack.length > 0) {
    const cur = stack.pop() as string;
    for (const ent of readdirSync(cur, { withFileTypes: true })) {
      const full = join(cur, ent.name);
      if (ent.isDirectory()) stack.push(full);
      else if (ent.name.endsWith(".json")) count += 1;
    }
  }
  return count;
}
