import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, describe, expect, test } from "vitest";
import type { DiffCollection } from "../src/affected/gitDiff.ts";
import { evaluateChangeModel } from "../src/affected/model.ts";
import { selectMutationFromChangeModel } from "../src/affected/mutationConsumer.ts";
import type { AffectedReceiptBlock } from "../src/affected/types.ts";
import { canonicalJson } from "../src/canonicalJson.ts";
import { run } from "../src/cli.ts";
import type { SupermanConfig } from "../src/config.ts";
import { preCommit } from "../src/gates/preCommit.ts";
import { evaluateFullStageQuality, type StageQualityOptions } from "../src/gates/stageQuality.ts";
import { configTemplate } from "../src/templates/config.ts";
import { cleanAffectedEnv, gitIn } from "./support/affectedEnv.ts";
import { nodeHost, responderHost } from "./support/execHost.ts";

const dirs: string[] = [];

afterAll(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function writeRepoFile(root: string, rel: string, content: string): void {
  const full = join(root, rel);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, content, "utf8");
}

function makeAffectedConfig(affectedConfig: Record<string, unknown>): SupermanConfig {
  const baseConfig = JSON.parse(
    configTemplate({
      appId: 42,
      appSlug: "acme-agent",
      approver: "octo",
      repo: "acme/widgets",
      requiredChecks: [{ workflow: ".github/workflows/superman.yml", job: "gates", app: "github-actions" }],
    }),
  ) as Record<string, unknown>;
  baseConfig.affected = {
    enabled: true,
    providers: "auto",
    typecheck: { mode: "verified-projects" },
    global: [],
    links: [],
    globs: [],
    ignore: ["docs/**", ".scratch/**"],
    forceFull: [],
    missWindowPrs: 50,
    missResetAt: null,
    safetyLedgerMaxAgeHours: 48,
    cache: {
      local: true,
      actions: true,
      resetAt: null,
      remote: { url: null, bucketPrefix: "superman", publicKey: null },
    },
    deploy: {},
    ...affectedConfig,
  };
  return baseConfig as unknown as SupermanConfig;
}

function makeInMemoryDiff(
  changedFiles: DiffCollection["changedFiles"],
  baseFiles: readonly string[],
  candidateFiles: readonly string[] = baseFiles,
): DiffCollection {
  return {
    base: "1".repeat(40),
    head: "2".repeat(40),
    testedMergeSha: "2".repeat(40),
    evaluatedSha: "2".repeat(40),
    branch: "ticket/demo-inval",
    baseBranchPush: false,
    staged: false,
    changedFiles,
    baseFiles: [...baseFiles],
    candidateFiles: [...candidateFiles],
    evaluatedFiles: [...candidateFiles],
    snapshotHash: `sha256-${"a".repeat(64)}`,
    readContent: async () => undefined,
    readBlob: async () => undefined,
  };
}

function createGateRepo(
  affectedConfig: Record<string, unknown>,
  initialFiles: Record<string, string>,
): { cwd: string; baseSha: string } {
  const cwd = mkdtempSync(join(tmpdir(), "superman-affected-gate-"));
  dirs.push(cwd);
  gitIn(cwd, "init", "-b", "main");
  const baseConfig = makeAffectedConfig(affectedConfig);
  writeRepoFile(cwd, "superman.config.json", `${JSON.stringify(baseConfig, null, 2)}\n`);
  for (const [rel, content] of Object.entries(initialFiles)) writeRepoFile(cwd, rel, content);
  gitIn(cwd, "add", "-A");
  gitIn(cwd, "commit", "-m", "initial");
  const baseSha = gitIn(cwd, "rev-parse", "HEAD");
  return { cwd, baseSha };
}

function installFakePnpm(cwd: string): void {
  const binDir = join(cwd, "node_modules", ".bin");
  mkdirSync(binDir, { recursive: true });
  const vitestJson = JSON.stringify({
    success: true,
    numTotalTests: 1,
    numPassedTests: 1,
    numFailedTests: 0,
    numPendingTests: 0,
    numTodoTests: 0,
  });
  const script =
    process.platform === "win32"
      ? [
          "#!/usr/bin/env node",
          `if (process.argv.includes('vitest')) process.stdout.write(${JSON.stringify(`${vitestJson}\n`)});`,
          "process.exit(0);",
          "",
        ].join("\n")
      : ["#!/bin/sh", 'case " $* " in', `  *" vitest "*) printf '%s\\n' '${vitestJson}' ;;`, "esac", "exit 0", ""].join(
          "\n",
        );
  writeFileSync(join(binDir, "pnpm"), script, { mode: 0o755 });
}

function installNoopTools(cwd: string, tools: readonly string[]): void {
  const binDir = join(cwd, "node_modules", ".bin");
  mkdirSync(binDir, { recursive: true });
  const script = process.platform === "win32" ? "#!/usr/bin/env node\nprocess.exit(0);\n" : "#!/bin/sh\nexit 0\n";
  for (const tool of tools) writeFileSync(join(binDir, tool), script, { mode: 0o755 });
}

function makeMockGateHost(dir: string, files: Record<string, string>, diffOut: string, branch = "ticket/demo-01") {
  const base = "1".repeat(40);
  const head = "2".repeat(40);
  const vitestOk = `${JSON.stringify({
    success: true,
    numTotalTests: 1,
    numPassedTests: 1,
    numFailedTests: 0,
    numPendingTests: 0,
    numTodoTests: 0,
  })}\n`;
  const host = responderHost(
    [
      [({ args }: { args: string[] }) => args[1] === "--show-toplevel", { stdout: `${dir}\n` }],
      [
        ({ args }: { args: string[] }) => args[0] === "rev-parse" && args.includes("--git-common-dir"),
        { stdout: `${join(dir, ".git")}\n${join(dir, ".git")}\n${dir}\n` },
      ],
      [
        ({ args }: { args: string[] }) => args[0] === "rev-parse" && args.includes("HEAD^{commit}"),
        { stdout: `${head}\n` },
      ],
      [({ args }: { args: string[] }) => args[0] === "rev-parse", { stdout: `${base}\n` }],
      [({ args }: { args: string[] }) => args[0] === "symbolic-ref", { stdout: branch ? `${branch}\n` : "" }],
      [({ args }: { args: string[] }) => args[0] === "merge-base", { stdout: `${base}\n` }],
      [
        ({ args }: { args: string[] }) =>
          args[0] === "diff" && args.includes("--name-only") && args.includes(".scratch"),
        { stdout: "" },
      ],
      [
        ({ args }: { args: string[] }) => args[0] === "diff" && args.includes("--name-only"),
        {
          stdout: `${diffOut
            .split("\0")
            .filter((_, index) => index % 2 === 1)
            .join("\0")}\0`,
        },
      ],
      [({ args }: { args: string[] }) => args[0] === "diff", { stdout: diffOut }],
      [
        ({ args }: { args: string[] }) => args[0] === "ls-tree" && args.includes("--name-only"),
        { stdout: `${Object.keys(files).join("\0")}\0` },
      ],
      [
        ({ args }: { args: string[] }) => args[0] === "ls-tree",
        {
          stdout: `${Object.keys(files)
            .map((p) => `100644 blob ${head}\t${p}`)
            .join("\0")}\0`,
        },
      ],
      [
        ({ args }: { args: string[] }) => args[0] === "show",
        ({ args }: { args: string[] }) => {
          const spec = args[1] ?? "";
          const p = spec.slice(spec.indexOf(":") + 1);
          return p in files ? { stdout: files[p] } : { status: 128, stderr: "missing" };
        },
      ],
      [({ args }: { args: string[] }) => args[0] === "status", { stdout: "" }],
      [
        ({ program, args }: { program: string; args: string[] }) => program === "pnpm" && args.includes("vitest"),
        { stdout: vitestOk },
      ],
      [({ args }: { args: string[] }) => args[0] === "--version", { stdout: "deno 2.9.8\n" }],
      [({ program }: { program: string }) => program === "pnpm" || program === "node", { stdout: "" }],
      [() => true, { stdout: "" }],
    ],
    dir,
  );
  return { base, head, host };
}

describe("gate ci --affected push-on-base, H/B/M diff separation, nightly refusal, critical acceptance, fail-closed errors, and CLI-receipt parity (AC 7, AC 8)", () => {
  test("gate nightly --affected exits 2 with a usage error", async () => {
    const res = await run(["gate", "nightly", "--affected"], { cwd: process.cwd(), env: cleanAffectedEnv() });
    expect(res.code).toBe(2);
    expect(res.stderr).toContain("--affected");
    expect(res.stderr).toContain("nightly");
  });

  test("gate ci --affected with GITHUB_EVENT_NAME=push on base branch (detached HEAD) runs full mode and matches affected --json", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "superman-affected-push-"));
    dirs.push(cwd);
    mkdirSync(join(cwd, ".git"), { recursive: true });
    const cfg = makeAffectedConfig({
      providers: ["glob"],
      globs: [{ match: "src/**", target: "src-unit", test: ["pnpm", "exec", "vitest", "run", "test/a.test.ts"] }],
    });
    const files = { "superman.config.json": `${JSON.stringify(cfg, null, 2)}\n`, "src/a.ts": "export const a = 2;\n" };
    writeRepoFile(cwd, "superman.config.json", files["superman.config.json"]);

    const mock = makeMockGateHost(cwd, files, "M\0src/a.ts\0", "");
    const pushEnv = cleanAffectedEnv({
      GITHUB_ACTIONS: "true",
      GITHUB_EVENT_NAME: "push",
      GITHUB_REF: "refs/heads/main",
      GITHUB_REF_NAME: "main",
      GITHUB_HEAD_REF: "",
      GITHUB_SHA: mock.head,
    });
    const ciRes = await run(
      ["gate", "ci", "--affected", "--base", mock.base, "--gate", "G4", "--receipt", ".superman-ci/push-ci.json"],
      { cwd, host: mock.host.host, env: pushEnv },
    );
    expect(ciRes.receipt).toBeDefined();
    const receipt = JSON.parse(readFileSync(ciRes.receipt as string, "utf8")) as {
      branch?: string;
      affected?: AffectedReceiptBlock;
    };
    expect(receipt.branch).toBe("main");
    expect(receipt.affected?.mode).toBe("full");
    expect(receipt.affected?.forceFull?.group).toBe("base-branch-push");
    expect(receipt.affected?.execution.selectionMode).toBe("full");
    expect(receipt.affected?.execution.cacheReuseAllowed).toBe(true);
    expect(receipt.affected?.execution.uncachedFullRequired).toBe(false);

    const affectedRes = await run(["affected", "--base", mock.base, "--json"], {
      cwd,
      host: mock.host.host,
      env: pushEnv,
    });
    expect(affectedRes.code, affectedRes.stderr).toBe(0);
    expect(JSON.parse(affectedRes.stdout)).toEqual(receipt.affected);
  });

  test("PR H/B/M separation (real git): branch diffs use PR head H, NOT GITHUB_SHA=M, and affected --json equals receipt.affected", async () => {
    const { cwd } = createGateRepo(
      {
        providers: ["glob"],
        globs: [
          { match: "apps/pr/**", target: "pr-target", test: ["pnpm", "exec", "vitest", "run", "apps/pr"] },
          {
            match: "apps/main-only/**",
            target: "main-only",
            test: ["pnpm", "exec", "vitest", "run", "apps/main-only"],
          },
        ],
      },
      {
        "apps/pr/feature.ts": "export const f = 1;\n",
        "apps/main-only/other.ts": "export const o = 1;\n",
        ".scratch/demo/spec.md": "# demo\n",
        ".scratch/demo/issues/01-demo.md":
          "# 01\n**Blocked by:** None\n**Status:** ready-for-agent\n**Kind:** behavior\n",
      },
    );

    gitIn(cwd, "checkout", "-b", "ticket/demo-01");
    writeRepoFile(cwd, "apps/pr/feature.ts", "export const f = 2;\n");
    gitIn(cwd, "add", "apps/pr/feature.ts");
    gitIn(cwd, "commit", "-m", "pr feature change");
    const headH = gitIn(cwd, "rev-parse", "HEAD");

    gitIn(cwd, "checkout", "main");
    writeRepoFile(cwd, "apps/main-only/other.ts", "export const o = 2;\n");
    gitIn(cwd, "add", "apps/main-only/other.ts");
    gitIn(cwd, "commit", "-m", "unrelated main commit");
    const baseB = gitIn(cwd, "rev-parse", "HEAD");

    gitIn(cwd, "checkout", "--detach", baseB);
    gitIn(cwd, "merge", "--no-ff", headH, "-m", "synthetic PR merge M");
    const mergeM = gitIn(cwd, "rev-parse", "HEAD");

    const eventDir = mkdtempSync(join(tmpdir(), "superman-event-"));
    dirs.push(eventDir);
    const eventPath = join(eventDir, "event.json");
    writeFileSync(
      eventPath,
      JSON.stringify({
        pull_request: {
          head: { sha: headH, ref: "ticket/demo-01" },
          base: { sha: baseB, ref: "main" },
          merge_commit_sha: mergeM,
        },
      }),
    );

    const env = cleanAffectedEnv({
      GITHUB_ACTIONS: "true",
      GITHUB_EVENT_NAME: "pull_request",
      GITHUB_EVENT_PATH: eventPath,
      GITHUB_SHA: mergeM,
      GITHUB_HEAD_REF: "ticket/demo-01",
    });

    const receiptPath = ".superman-ci/pr-hbm.json";
    const ciRes = await run(["gate", "ci", "--affected", "--base", baseB, "--gate", "G4", "--receipt", receiptPath], {
      cwd,
      host: nodeHost(),
      env,
    });
    expect(ciRes.code, ciRes.stderr).toBe(0);
    const receipt = JSON.parse(readFileSync(ciRes.receipt as string, "utf8")) as {
      baseSha: string;
      headSha: string;
      testedMergeSha: string;
      evaluatedSha: string;
      affected: AffectedReceiptBlock;
    };

    expect(receipt.baseSha).toBe(baseB);
    expect(receipt.headSha).toBe(headH);
    expect(receipt.testedMergeSha).toBe(mergeM);
    expect(receipt.evaluatedSha).toBe(mergeM);
    expect(receipt.affected.head).toBe(headH);
    expect(receipt.affected.base).toBe(baseB);
    expect(receipt.affected.testedMergeSha).toBe(mergeM);
    expect(receipt.affected.evaluatedSha).toBe(mergeM);
    expect(receipt.affected.changedFiles).toEqual([{ path: "apps/pr/feature.ts", status: "M" }]);
    expect(receipt.affected.targets.map((t: { id: string }) => t.id)).toEqual(["glob:pr-target"]);

    const affectedRes = await run(["affected", "--base", baseB, "--json"], { cwd, host: nodeHost(), env });
    expect(affectedRes.code, affectedRes.stderr).toBe(0);
    expect(JSON.parse(affectedRes.stdout)).toEqual(receipt.affected);
    expect(canonicalJson(JSON.parse(affectedRes.stdout))).toBe(canonicalJson(receipt.affected));
  });

  test("superman affected --json equals gate pre-pr --affected receipt affected block, and --staged matches gate pre-commit receipt", async () => {
    const { cwd } = createGateRepo(
      {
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
        globs: [
          {
            match: "apps/widget/**",
            target: "widget-tests",
            test: ["pnpm", "exec", "vitest", "run", "apps/widget"],
          },
        ],
      },
      {
        "apps/widget/index.ts": "export const w = 1;\n",
        ".scratch/demo/spec.md": "# demo\n",
        ".scratch/demo/issues/01-demo.md":
          "# 01\n**Blocked by:** None\n**Status:** ready-for-agent\n**Kind:** behavior\n",
      },
    );
    gitIn(cwd, "checkout", "-b", "ticket/demo-01");
    const env = cleanAffectedEnv();

    // 1. pre-pr --affected receipt parity with affected --json
    const prePrFiles: Record<string, string> = {
      "superman.config.json": readFileSync(join(cwd, "superman.config.json"), "utf8"),
      "apps/widget/index.ts": "export const w = 2;\n",
      "apps/widget/tsconfig.json": '{"compilerOptions":{"composite":true}}\n',
      ".scratch/demo/spec.md": "# demo\n",
      ".scratch/demo/issues/01-demo.md":
        "# 01\n**Blocked by:** None\n**Status:** ready-for-agent\n**Kind:** behavior\n",
    };
    const prePrMock = makeMockGateHost(cwd, prePrFiles, "M\0apps/widget/index.ts\0", "ticket/demo-01");
    const prePr = await run(
      [
        "gate",
        "pre-pr",
        "--affected",
        "--base",
        prePrMock.base,
        "--gate",
        "G4",
        "--receipt",
        ".superman-ci/prepr-affected.json",
      ],
      { cwd, host: prePrMock.host.host, env },
    );
    expect(prePr.code, prePr.stderr).toBe(0);
    const receipt = JSON.parse(readFileSync(prePr.receipt as string, "utf8")) as { affected: AffectedReceiptBlock };

    const affectedCli = await run(["affected", "--base", prePrMock.base, "--json"], {
      cwd,
      host: prePrMock.host.host,
      env,
    });
    expect(affectedCli.code, affectedCli.stderr).toBe(0);
    expect(JSON.parse(affectedCli.stdout)).toEqual(receipt.affected);
    expect(receipt.affected.targets.map((t: { id: string }) => t.id)).toEqual(["glob:widget-tests", "projects:widget"]);
    expect(receipt.affected.typecheckFallback).toBeNull();

    // 2. Real-git staged --staged parity with gate pre-commit receipt
    writeRepoFile(cwd, "apps/widget/index.ts", "export const w = 3;\n");
    gitIn(cwd, "add", "apps/widget/index.ts");
    const stagedCli = await run(["affected", "--staged", "--json"], { cwd, host: nodeHost(), env });
    expect(stagedCli.code, stagedCli.stderr).toBe(0);

    installNoopTools(cwd, ["archgate", "pnpm", "knip", "jscpd"]);
    const preCommitRes = await run(["gate", "pre-commit"], { cwd, host: nodeHost(), env });
    expect(preCommitRes.code, preCommitRes.stderr).toBe(0);
    const receiptsDir = join(cwd, gitIn(cwd, "rev-parse", "--git-path", "superman/receipts"));
    const pcFile = readdirSync(receiptsDir).find((name: string) => name.startsWith("gate.pre-commit-"));
    expect(pcFile).toBeDefined();
    const pcReceipt = JSON.parse(readFileSync(join(receiptsDir, pcFile as string), "utf8")) as {
      affected?: AffectedReceiptBlock;
    };
    expect(pcReceipt.affected).toEqual(JSON.parse(stagedCli.stdout));
  });

  test("gate pre-pr --affected --gate G2 executes critical acceptance fresh, runs verified compiler targets without recomputing git diff, and forces full tests on single-file and 2-file mixed typecheck-only ownership (B2)", async () => {
    const bootstrapCritical = JSON.stringify({
      quality: {
        mutation: {
          critical: [
            {
              id: "crit-bootstrap",
              module: ".superman/deno-bootstrap/raw-gates.ts",
              case: ".superman/deno-bootstrap/critical/policy-selection-and-result-completeness.critical.test.ts",
              runner: "vitest",
            },
            {
              id: "crit-vitest",
              module: "src/gates/pathPolicy.ts",
              case: "test/crit-vitest.test.ts",
              runner: "vitest",
            },
            {
              id: "crit-node",
              module: "src/gates/directGates.ts",
              case: "test/crit-node.mjs",
              runner: "node-test",
            },
          ],
        },
      },
    });
    const { cwd, baseSha } = createGateRepo(
      {
        providers: "auto",
        typecheck: {
          mode: "verified-projects",
          projects: [
            {
              id: "core",
              root: "packages/core",
              match: ["packages/core/**"],
              command: ["pnpm", "exec", "tsrs", "--noEmit", "-p", "packages/core/tsconfig.json"],
            },
            {
              id: "app",
              root: "packages/app",
              match: ["packages/app/**"],
              references: ["core"],
              command: ["pnpm", "exec", "tsrs", "--noEmit", "-p", "packages/app/tsconfig.json"],
            },
          ],
        },
        globs: [
          {
            match: "packages/core/**",
            target: "core-tests",
            test: ["pnpm", "exec", "vitest", "run", "packages/core"],
          },
        ],
      },
      {
        "packages/core/a.ts": "export const a = 1;\n",
        "packages/core/tsconfig.json": '{"compilerOptions":{"composite":true}}\n',
        "packages/app/b.ts": "export const b = 1;\n",
        "packages/app/tsconfig.json": '{"compilerOptions":{"composite":true},"references":[{"path":"../core"}]}\n',
        "docs/readme.md": "# docs\n",
        "test/core.test.ts": "export const ok = true;\n",
      },
    );
    gitIn(cwd, "checkout", "-b", "ticket/demo-02");
    writeRepoFile(cwd, "packages/core/a.ts", "export const a = 2;\n");
    writeRepoFile(cwd, "packages/app/b.ts", "export const b = 2;\n");
    gitIn(cwd, "add", "packages/core/a.ts", "packages/app/b.ts");
    gitIn(cwd, "commit", "-m", "edit core and app (mixed ownership)");
    installFakePnpm(cwd);

    const env = cleanAffectedEnv();

    // 1. Real-git B2 regression — 2-file mixed ownership (packages/core/a.ts + packages/app/b.ts):
    //    projects claims both, glob claims ONLY packages/core/a.ts -> MUST run FULL tests, NEVER only core-tests!
    const mixedRecorded: string[] = [];
    const mixedRes = await run(
      ["gate", "pre-pr", "--affected", "--base", baseSha, "--gate", "G2", "--receipt", ".superman-ci/mixed-b2.json"],
      { cwd, host: nodeHost(mixedRecorded), env },
    );
    expect(mixedRes.code, mixedRes.stderr).toBe(0);
    const mixedReceipt = JSON.parse(readFileSync(mixedRes.receipt as string, "utf8")) as {
      affected?: AffectedReceiptBlock;
    };
    expect(mixedReceipt.affected?.mode).toBe("full");
    expect(mixedReceipt.affected?.forceFull?.group).toBe("unknown-ownership");
    expect(mixedReceipt.affected?.forceFull?.file).toBe("packages/app/b.ts");
    const ranFullOrdinary = (recorded: string[]): boolean =>
      recorded.some((cmd: string) => cmd.startsWith("pnpm exec vitest run") && !cmd.includes(".test."));
    expect(ranFullOrdinary(mixedRecorded)).toBe(true);
    expect(mixedRecorded.some((cmd: string) => cmd.includes("vitest run packages/core"))).toBe(false);

    const mockFiles: Record<string, string> = {
      "superman.config.json": readFileSync(join(cwd, "superman.config.json"), "utf8"),
      "packages/core/a.ts": "export const a = 2;\n",
      "packages/core/tsconfig.json": '{"compilerOptions":{"composite":true}}\n',
      "packages/app/b.ts": "export const b = 2;\n",
      "packages/app/tsconfig.json": '{"compilerOptions":{"composite":true},"references":[{"path":"../core"}]}\n',
      "docs/readme.md": "# docs v2\n",
      "tsconfig.json": '{"compilerOptions":{"composite":true}}\n',
      "test/core.test.ts": "export const ok = true;\n",
      "test/crit-vitest.test.ts": "export const ok = true;\n",
      "test/crit-node.mjs": "import test from 'node:test'; test('ok', () => {});\n",
      ".superman/deno-bootstrap/critical/vitest.config.mjs": "export default {};\n",
      ".superman/deno-bootstrap/critical/policy-selection-and-result-completeness.critical.test.ts":
        "export const ok = true;\n",
      ".superman/ci/bootstrap.json": bootstrapCritical,
    };

    const critBootstrapPrefix =
      "pnpm exec vitest run --config .superman/deno-bootstrap/critical/vitest.config.mjs --no-cache --reporter=json";
    const critOrdinaryPrefix = "pnpm exec vitest run --config vitest.config.ts --no-cache --reporter=json";
    const critNodeCmd = "node --test --test-concurrency=1 test/crit-node.mjs";
    const critBootstrapCase =
      ".superman/deno-bootstrap/critical/policy-selection-and-result-completeness.critical.test.ts";
    const critOrdinaryCase = "test/crit-vitest.test.ts";
    const ranCritical = (recorded: string[], prefix: string, testCase: string): boolean =>
      recorded.some((cmd: string) => cmd.startsWith(prefix) && cmd.endsWith(` ${testCase}`));

    // 2. Narrow affected G2 with verified projects + critical acceptance fresh (including .superman/deno-bootstrap/critical config) + single git diff
    const coreMock = makeMockGateHost(cwd, mockFiles, "M\0packages/core/a.ts\0", "ticket/demo-02");
    const coreRes = await run(
      [
        "gate",
        "pre-pr",
        "--affected",
        "--base",
        coreMock.base,
        "--gate",
        "G2",
        "--receipt",
        ".superman-ci/g2-affected.json",
      ],
      { cwd, host: coreMock.host.host, env },
    );
    expect(coreRes.code, coreRes.stderr).toBe(0);
    const coreRecorded = coreMock.host.calls.map((c) => [c.program, ...c.args].join(" "));
    expect(coreRecorded.filter((cmd: string) => cmd.startsWith("git diff "))).toHaveLength(1);
    expect(coreRecorded.some((cmd: string) => cmd.includes("tsrs --noEmit -p packages/core/tsconfig.json"))).toBe(true);
    expect(coreRecorded.some((cmd: string) => cmd.includes("tsrs --noEmit -p packages/app/tsconfig.json"))).toBe(true);
    expect(coreRecorded.some((cmd: string) => cmd.includes("vitest run packages/core"))).toBe(true);
    expect(ranCritical(coreRecorded, critBootstrapPrefix, critBootstrapCase)).toBe(true);
    expect(ranCritical(coreRecorded, critOrdinaryPrefix, critOrdinaryCase)).toBe(true);
    expect(coreRecorded.includes(critNodeCmd)).toBe(true);

    // 3. Docs-only: ordinary targets = [], yet critical acceptance STILL runs fresh!
    const docsMock = makeMockGateHost(cwd, mockFiles, "M\0docs/readme.md\0", "ticket/demo-02");
    const docsRes = await run(
      [
        "gate",
        "pre-pr",
        "--affected",
        "--base",
        docsMock.base,
        "--gate",
        "G2",
        "--receipt",
        ".superman-ci/g2-docs.json",
      ],
      { cwd, host: docsMock.host.host, env },
    );
    expect(docsRes.code, docsRes.stderr).toBe(0);
    const docsRecorded = docsMock.host.calls.map((c) => [c.program, ...c.args].join(" "));
    expect(ranCritical(docsRecorded, critBootstrapPrefix, critBootstrapCase)).toBe(true);
    expect(ranCritical(docsRecorded, critOrdinaryPrefix, critOrdinaryCase)).toBe(true);
    expect(docsRecorded.includes(critNodeCmd)).toBe(true);
    expect(docsRecorded.some((cmd: string) => cmd.includes("vitest run packages/core"))).toBe(false);
    expect(ranFullOrdinary(docsRecorded)).toBe(false);

    // 3b. Force-full (mode: "full") STILL runs full tests AND fresh critical acceptance cases!
    const fullMock = makeMockGateHost(cwd, mockFiles, "M\0tsconfig.json\0", "ticket/demo-02");
    const fullRes = await run(
      [
        "gate",
        "pre-pr",
        "--affected",
        "--base",
        fullMock.base,
        "--gate",
        "G2",
        "--receipt",
        ".superman-ci/g2-full.json",
      ],
      { cwd, host: fullMock.host.host, env },
    );
    expect(fullRes.code, fullRes.stderr).toBe(0);
    const fullRecorded = fullMock.host.calls.map((c) => [c.program, ...c.args].join(" "));
    expect(ranFullOrdinary(fullRecorded)).toBe(true);
    expect(ranCritical(fullRecorded, critBootstrapPrefix, critBootstrapCase)).toBe(true);
    expect(ranCritical(fullRecorded, critOrdinaryPrefix, critOrdinaryCase)).toBe(true);
    expect(fullRecorded.includes(critNodeCmd)).toBe(true);
    expect(fullRecorded.some((cmd: string) => cmd.includes("vitest run packages/core"))).toBe(false);

    // 4. Single-file typecheck-only change (packages/app/b.ts has NO test target): forces full tests!
    const tcOnlyMock = makeMockGateHost(cwd, mockFiles, "M\0packages/app/b.ts\0", "ticket/demo-02");
    const tcOnlyRes = await run(
      [
        "gate",
        "pre-pr",
        "--affected",
        "--base",
        tcOnlyMock.base,
        "--gate",
        "G2",
        "--receipt",
        ".superman-ci/tconly.json",
      ],
      { cwd, host: tcOnlyMock.host.host, env },
    );
    expect(tcOnlyRes.code, tcOnlyRes.stderr).toBe(0);
    const tcOnlyRecorded = tcOnlyMock.host.calls.map((c) => [c.program, ...c.args].join(" "));
    expect(ranFullOrdinary(tcOnlyRecorded)).toBe(true);
    expect(tcOnlyRecorded.some((cmd: string) => cmd.includes("vitest run packages/core"))).toBe(false);

    // 5. Glob-only (no verified compiler graph) falls back to full gates.typecheck without guessed file args
    const fbDir = mkdtempSync(join(tmpdir(), "superman-affected-fb-"));
    dirs.push(fbDir);
    mkdirSync(join(fbDir, ".git"), { recursive: true });
    const fbCfg = makeAffectedConfig({
      providers: ["glob"],
      globs: [
        {
          match: "apps/widget/**",
          target: "widget-tests",
          test: ["pnpm", "exec", "vitest", "run", "apps/widget"],
        },
      ],
    });
    const fbFiles: Record<string, string> = {
      "superman.config.json": `${JSON.stringify(fbCfg, null, 2)}\n`,
      "apps/widget/index.ts": "export const w = 2;\n",
      "test/widget.test.ts": "export const ok = true;\n",
    };
    writeRepoFile(fbDir, "superman.config.json", fbFiles["superman.config.json"] as string);
    const fbMock = makeMockGateHost(fbDir, fbFiles, "M\0apps/widget/index.ts\0", "ticket/demo-03");
    const fbRes = await run(
      ["gate", "pre-pr", "--affected", "--base", fbMock.base, "--gate", "G2", "--receipt", ".superman-ci/fb.json"],
      { cwd: fbDir, host: fbMock.host.host, env },
    );
    expect(fbRes.code, fbRes.stderr).toBe(0);
    const fbRecorded = fbMock.host.calls.map((c) => [c.program, ...c.args].join(" "));
    expect(fbRecorded.filter((cmd: string) => cmd.startsWith("git diff "))).toHaveLength(1);
    expect(fbRecorded.some((cmd: string) => cmd === "pnpm exec tsrs --noEmit")).toBe(true);
    expect(fbRecorded.some((cmd: string) => cmd.includes("tsrs") && cmd.includes("apps/widget/index.ts"))).toBe(false);
  });

  test("gate pre-pr --affected and gate pre-commit fail closed (exit 2) when change-model computation fails", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "superman-affected-failclosed-"));
    dirs.push(cwd);
    mkdirSync(join(cwd, ".git"), { recursive: true });
    const cfg = makeAffectedConfig({
      providers: ["glob"],
      globs: [{ match: "apps/**", target: "apps", test: ["pnpm", "exec", "vitest", "run", "apps"] }],
    });
    writeRepoFile(cwd, "superman.config.json", `${JSON.stringify(cfg, null, 2)}\n`);
    const baseSha = "1".repeat(40);
    const headSha = "2".repeat(40);
    const env = cleanAffectedEnv();

    // 1. gate pre-pr --affected fails closed when ls-tree fails during affected collection
    const prePrHost = responderHost(
      [
        [({ args }: { args: string[] }) => args[1] === "--show-toplevel", { stdout: `${cwd}\n` }],
        [
          ({ args }: { args: string[] }) => args[0] === "rev-parse" && args.includes("--git-common-dir"),
          { stdout: `${join(cwd, ".git")}\n${join(cwd, ".git")}\n${cwd}\n` },
        ],
        [
          ({ args }: { args: string[] }) => args[0] === "rev-parse" && args.includes("HEAD^{commit}"),
          { stdout: `${headSha}\n` },
        ],
        [
          ({ args }: { args: string[] }) => args[0] === "rev-parse" && args.includes(`${baseSha}^{commit}`),
          { stdout: `${baseSha}\n` },
        ],
        [
          ({ args }: { args: string[] }) => args[0] === "rev-parse" && args[1] === "--git-path",
          { stdout: ".git/superman/receipts\n" },
        ],
        [({ args }: { args: string[] }) => args[0] === "symbolic-ref", { stdout: "ticket/demo-failclosed\n" }],
        [({ args }: { args: string[] }) => args[0] === "merge-base", { stdout: `${baseSha}\n` }],
        [({ args }: { args: string[] }) => args[0] === "diff", { stdout: "" }],
        [({ args }: { args: string[] }) => args[0] === "ls-tree", { status: 128, stderr: "broken tree" }],
        [({ args }: { args: string[] }) => args[0] === "--literal-pathspecs", { stdout: "" }],
      ],
      cwd,
    );
    const prePrFail = await run(
      ["gate", "pre-pr", "--affected", "--base", baseSha, "--gate", "G4", "--receipt", ".superman-ci/fail.json"],
      { cwd, host: prePrHost.host, env },
    );
    expect(prePrFail.code).toBe(2);
    expect(prePrFail.stderr).toContain("cannot list tree objects");

    // 2. gate pre-commit fails closed when git diff --cached -M fails during affected collection (fallback preflight passes)
    const preCommitHost = responderHost(
      [
        [({ args }: { args: string[] }) => args[1] === "--show-toplevel", { stdout: `${cwd}\n` }],
        [({ args }: { args: string[] }) => args[0] === "diff" && args.includes("--no-renames"), { stdout: "" }],
        [
          ({ args }: { args: string[] }) => args[0] === "diff" && args.includes("-M"),
          { status: 128, stderr: "index damaged" },
        ],
        [({ args }: { args: string[] }) => args[0] === "symbolic-ref", { stdout: "ticket/demo-failclosed\n" }],
        [
          ({ args }: { args: string[] }) => args[0] === "rev-parse" && args.includes("origin/main^{commit}"),
          { status: 128, stderr: "unknown rev" },
        ],
        [({ args }: { args: string[] }) => args[0] === "rev-parse", { stdout: `${headSha}\n` }],
        [({ args }: { args: string[] }) => args[0] === "ls-files", { stdout: `100644 ${headSha} 0\tapps/a.ts\0` }],
      ],
      cwd,
    );
    const preCommitFail = await run(["gate", "pre-commit"], { cwd, host: preCommitHost.host, env });
    expect(preCommitFail.code).toBe(2);
    expect(preCommitFail.stderr).toContain("index damaged");

    // 3. NB3: gate pre-commit runs staged policy preflight BEFORE computeAffectedForRepo (refuses protected path without running affected)
    const refusedDir = mkdtempSync(join(tmpdir(), "superman-precommit-nb3-"));
    dirs.push(refusedDir);
    mkdirSync(join(refusedDir, ".git", "objects"), { recursive: true });
    writeFileSync(join(refusedDir, ".git", "index"), "FAKE-INDEX", "utf8");
    writeRepoFile(refusedDir, "superman.config.json", `${JSON.stringify(cfg, null, 2)}\n`);
    const snapSha = "3".repeat(40);
    const treeSha = "4".repeat(40);
    const baseFiles: Record<string, string> = {
      ".scratch/demo/spec.md": "# Demo\n",
      ".scratch/demo/issues/01-demo.md":
        "# 01\n**Blocked by:** None\n**Status:** ready-for-agent\n**Kind:** behavior\n",
      "src/a.ts": "export const a = 1;\n",
    };
    const snapFiles: Record<string, string> = { ...baseFiles, CODEOWNERS: "* @octo\n" };
    const lsTreeOut = (map: Record<string, string>) =>
      Object.keys(map)
        .sort()
        .map((p) => `100644 blob ${"a".repeat(40)}\t${p}\0`)
        .join("");
    const snapshotRefusalHost = responderHost(
      [
        [({ args }: { args: string[] }) => args[1] === "--show-toplevel", { stdout: `${refusedDir}\n` }],
        [
          ({ args }: { args: string[] }) => args[0] === "diff" && args.includes("--no-renames"),
          { stdout: "A\0CODEOWNERS\0" },
        ],
        [({ args }: { args: string[] }) => args[0] === "symbolic-ref", { stdout: "ticket/demo-01\n" }],
        [
          ({ args }: { args: string[] }) => args[0] === "rev-parse" && args.includes("HEAD"),
          { stdout: `${headSha}\n` },
        ],
        [
          ({ args }: { args: string[] }) => args[0] === "rev-parse" && args.includes("origin/main^{commit}"),
          { stdout: `${baseSha}\n` },
        ],
        [
          ({ args }: { args: string[] }) => args[0] === "rev-parse" && args.includes("objects"),
          { stdout: ".git/objects\n.git/index\n" },
        ],
        [({ args }: { args: string[] }) => args[0] === "write-tree", { stdout: `${treeSha}\n` }],
        [
          ({ args }: { args: string[] }) => args[0] === "rev-parse" && args.includes("MERGE_HEAD"),
          { stdout: ".git/MERGE_HEAD\n" },
        ],
        [({ args }: { args: string[] }) => args.includes("commit-tree"), { stdout: `${snapSha}\n` }],
        [
          ({ args }: { args: string[] }) => args[0] === "ls-tree" && args.at(-1) === baseSha,
          { stdout: lsTreeOut(baseFiles) },
        ],
        [
          ({ args }: { args: string[] }) => args[0] === "ls-tree" && args.at(-1) === snapSha,
          { stdout: lsTreeOut(snapFiles) },
        ],
        [
          ({ args }: { args: string[] }) => args[0] === "diff" && args.includes("--name-only"),
          { stdout: "CODEOWNERS\0" },
        ],
        [
          ({ args }: { args: string[] }) => args[0] === "show",
          ({ args }: { args: string[] }) => {
            const spec = args[1] ?? "";
            const idx = spec.indexOf(":");
            const rev = spec.slice(0, idx);
            const path = spec.slice(idx + 1);
            const map = rev === baseSha ? baseFiles : snapFiles;
            return path in map ? { stdout: map[path] } : { status: 128, stderr: "missing" };
          },
        ],
        [
          ({ args }: { args: string[] }) => args[0] === "rev-parse" && args.includes("superman/receipts"),
          { stdout: ".git/superman/receipts\n" },
        ],
      ],
      refusedDir,
    );
    const snapRefusal = await preCommit(refusedDir, { host: snapshotRefusalHost.host, env });
    expect(snapRefusal.code).toBe(1);
    expect(snapRefusal.stderr).toContain("CODEOWNERS");
    expect(snapshotRefusalHost.calls.some((c) => c.args[0] === "diff" && c.args.includes("-M"))).toBe(false);
    expect(snapshotRefusalHost.calls.some((c) => c.args[0] === "ls-files")).toBe(false);

    // Fallback refusal (no origin/main) also refuses protected path BEFORE computeAffectedForRepo
    const fallbackRefusalHost = responderHost(
      [
        [({ args }: { args: string[] }) => args[1] === "--show-toplevel", { stdout: `${refusedDir}\n` }],
        [
          ({ args }: { args: string[] }) => args[0] === "diff" && args.includes("--no-renames"),
          { stdout: "A\0CODEOWNERS\0" },
        ],
        [({ args }: { args: string[] }) => args[0] === "symbolic-ref", { stdout: "ticket/demo-01\n" }],
        [
          ({ args }: { args: string[] }) => args[0] === "rev-parse" && args.includes("origin/main^{commit}"),
          { status: 128, stderr: "unknown rev" },
        ],
        [
          ({ args }: { args: string[] }) => args[0] === "rev-parse" && args.includes("superman/receipts"),
          { stdout: ".git/superman/receipts\n" },
        ],
        [({ args }: { args: string[] }) => args[0] === "rev-parse", { stdout: `${headSha}\n` }],
        [({ args }: { args: string[] }) => args[0] === "show", { status: 128, stderr: "missing" }],
      ],
      refusedDir,
    );
    const fbRefusal = await preCommit(refusedDir, { host: fallbackRefusalHost.host, env });
    expect(fbRefusal.code).toBe(1);
    expect(fbRefusal.stderr).toContain("protected path on ticket branch: CODEOWNERS");
    expect(fallbackRefusalHost.calls.some((c) => c.args[0] === "diff" && c.args.includes("-M"))).toBe(false);
    expect(fallbackRefusalHost.calls.some((c) => c.args[0] === "ls-files" && c.args.includes("--stage"))).toBe(false);
  });

  test("B4: loadGitTreesAndDiff does NOT reuse affectedModel.changedFiles when evaluatedSha = M !== H and diffs baseSha..evaluatedSha instead", async () => {
    const root = mkdtempSync(join(tmpdir(), "superman-b4-hbm-"));
    dirs.push(root);
    const shaB = "1".repeat(40);
    const shaH = "2".repeat(40);
    const shaM = "3".repeat(40);
    const files: Record<string, string> = {
      "src/a.ts": "export const a = 1;\n",
      "test/a.test.ts": "export const ok = true;\n",
      "docs/notes.md": "# notes\n",
      "pnpm-lock.yaml": "lockfileVersion: 9\n",
      "stryker.config.json": JSON.stringify({
        testRunner: "vitest",
        incremental: false,
        mutator: { excludedMutations: ["StringLiteral"] },
      }),
    };
    const host = responderHost(
      [
        [({ args }: { args: string[] }) => args[0] === "ls-tree", { stdout: `${Object.keys(files).join("\0")}\0` }],
        [({ args }: { args: string[] }) => args[0] === "diff", { stdout: "pnpm-lock.yaml\0" }],
        [({ args }: { args: string[] }) => args[0] === "status", { stdout: "" }],
        [
          ({ args }: { args: string[] }) => args[0] === "show",
          ({ args }: { args: string[] }) => {
            const spec = args[1] ?? "";
            const p = spec.slice(spec.indexOf(":") + 1);
            return p in files ? { stdout: files[p] } : { status: 128, stderr: "missing" };
          },
        ],
        [({ program }: { program: string }) => program === "pnpm" || program === "node", { stdout: "" }],
      ],
      root,
    );
    const affectedModel: AffectedReceiptBlock = {
      mode: "affected",
      base: shaB,
      head: shaH,
      testedMergeSha: shaM,
      evaluatedSha: shaM,
      snapshotHash: `sha256-${"a".repeat(64)}`,
      modelHash: `sha256-${"b".repeat(64)}`,
      changedFiles: [{ path: "docs/notes.md", status: "M" }],
      providers: [],
      targets: [],
      forceFull: null,
      typecheckFallback: null,
      safetyLedger: { state: "on", selectionMissRate: 0, cacheQuarantines: [] },
      execution: {
        selectionMode: "affected",
        cacheReuseAllowed: true,
        uncachedFullRequired: false,
        completeScopeGates: ["G5", "G2-coverage"],
        freshOnlyGates: ["G1", "G4", "G6", "G7", "G8", "G9", "G11", "G12", "critical-acceptance"],
      },
      runtimeIdentity: { engine: "node", version: "26.0.0", channel: "stable", form: "source", inputHashes: {} },
      criticalAcceptance: {
        outsideOrdinarySelection: true,
        cacheReuseAllowed: false,
        policyProtected: true,
        cases: [],
      },
    };
    const g6 = await evaluateFullStageQuality({
      root,
      stage: "pre-pr",
      baseSha: shaB,
      headSha: shaH,
      testedMergeSha: shaM,
      evaluatedSha: shaM,
      branch: "ticket/demo-01",
      gate: "G6",
      affectedModel,
      host: host.host,
      env: cleanAffectedEnv(),
    } as unknown as StageQualityOptions);
    // Ticket 13 AC 4: under --affected G6 keeps the scope of the lane that ran; B..M's lockfile broadened it
    expect(g6.results[0]?.evidence).toMatchObject({
      scope: {
        mode: "full",
        cache: "never",
        reason: "the whole mutation scope: a broad audit, a ratchet refresh or a change model that broadened the lane",
        files: ["src/a.ts"],
      },
    });
    const diffCalls = host.calls.filter((c) => c.program === "git" && c.args[0] === "diff");
    expect(diffCalls).toHaveLength(1);
    expect(diffCalls[0]?.args).toContain(shaB);
    expect(diffCalls[0]?.args).toContain(shaM);
    // Because B..M changed pnpm-lock.yaml (not just H's docs/notes.md), G6 MUST invoke stryker!
    expect(host.calls.some((c) => c.args.includes("stryker"))).toBe(true);
  });
});

describe("G6 mutation consumer on the shared change model (AC 13)", () => {
  test("retains product and operational enforcement inputs, preserves base/candidate vs new populations, requires proof for function narrowing, and stays fresh", async () => {
    const sourceText = [
      "export function keepA(x: number): number {",
      "  return x + 1;",
      "}",
      "export function keepB(y: number): number {",
      "  return y * 2;",
      "}",
      "",
    ].join("\n");

    const config = makeAffectedConfig({
      providers: ["glob"],
      globs: [
        { match: "src/**", target: "src-tests", test: ["pnpm", "exec", "vitest", "run", "test"] },
        {
          match: "enforcement/**",
          target: "enforcement",
          kind: "bootstrap-process",
          test: ["node", "--test"],
        },
      ],
    });
    const baseFiles = ["src/a.ts", "src/b.ts", "enforcement/guard.ts"];
    const candidateFiles = ["src/a.ts", "src/b.ts", "src/brandNew.ts", "enforcement/guard.ts"];
    const model = await evaluateChangeModel({
      root: "/repo",
      config,
      diff: makeInMemoryDiff(
        [
          { path: "src/a.ts", status: "M" },
          { path: "src/brandNew.ts", status: "A" },
          { path: "enforcement/guard.ts", status: "M" },
        ],
        baseFiles,
        candidateFiles,
      ),
    });

    const unproved = selectMutationFromChangeModel(model, {
      lane: "normal",
      baseFiles,
      candidateFiles,
      productScope: ["src/**/*.ts"],
      operationalEnforcementScope: ["enforcement/**/*.ts", ".superman/deno-bootstrap/**/*.ts"],
      addedLinesByFile: { "src/a.ts": [2] },
      sourceByFile: { "src/a.ts": sourceText.replace("x + 1", "x + 2") },
    });
    expect(unproved.freshExecutionRequired).toBe(true);
    expect(unproved.cacheReuseAllowed).toBe(false);
    expect(unproved.functionNarrowingApplied).toBe(false);
    expect(unproved.existingFiles).toEqual(["enforcement/guard.ts", "src/a.ts"]);
    expect(unproved.productExistingFiles).toEqual(["src/a.ts"]);
    expect(unproved.operationalExistingFiles).toEqual(["enforcement/guard.ts"]);
    expect(unproved.newFiles).toEqual(["src/brandNew.ts"]);
    expect(unproved.productNewFiles).toEqual(["src/brandNew.ts"]);
    expect(unproved.selectors).toEqual(["enforcement/guard.ts", "src/a.ts"]);
    expect(unproved.enclosingUnits).toEqual([]);
    expect(unproved.selectionReasons.some((r: string) => r.includes("src/a.ts"))).toBe(true);
    expect(unproved.selectionReasons.some((r: string) => r.includes("enforcement/guard.ts"))).toBe(true);

    const proved = selectMutationFromChangeModel(model, {
      lane: "normal",
      baseFiles,
      candidateFiles,
      productScope: ["src/**/*.ts"],
      operationalEnforcementScope: ["enforcement/**/*.ts"],
      addedLinesByFile: { "src/a.ts": [2] },
      sourceByFile: { "src/a.ts": sourceText.replace("x + 1", "x + 2") },
      functionNarrowingProof: { proved: true, reason: "verified pure function edit with no top-level impact" },
    });
    expect(proved.functionNarrowingApplied).toBe(true);
    expect(proved.selectors).toContain("src/a.ts:1:1-3:2");
    expect(proved.enclosingUnits).toEqual([{ file: "src/a.ts", kind: "function", startLine: 1, endLine: 3 }]);

    const topLevelSource = "export const TOP = 1;\nexport function f(): number { return 1; }\n";
    const topLevelFallback = selectMutationFromChangeModel(model, {
      lane: "normal",
      baseFiles,
      candidateFiles,
      productScope: ["src/**/*.ts"],
      operationalEnforcementScope: ["enforcement/**/*.ts"],
      addedLinesByFile: { "src/a.ts": [1] },
      sourceByFile: { "src/a.ts": topLevelSource },
      functionNarrowingProof: { proved: true, reason: "attempted narrowing" },
    });
    expect(topLevelFallback.functionNarrowingApplied).toBe(false);
    expect(topLevelFallback.selectors).toEqual(["enforcement/guard.ts", "src/a.ts"]);
    expect(topLevelFallback.enclosingUnits).toEqual([]);

    // Editing protected operational enforcement (.superman/deno-bootstrap/guard.ts) broadens honestly under policy-change
    const protectedModel = await evaluateChangeModel({
      root: "/repo",
      config,
      diff: makeInMemoryDiff(
        [{ path: ".superman/deno-bootstrap/guard.ts", status: "M" }],
        ["src/a.ts", "src/b.ts", ".superman/deno-bootstrap/guard.ts"],
      ),
    });
    const protectedPlan = selectMutationFromChangeModel(protectedModel, {
      lane: "normal",
      baseFiles: ["src/a.ts", "src/b.ts", ".superman/deno-bootstrap/guard.ts"],
      candidateFiles: ["src/a.ts", "src/b.ts", ".superman/deno-bootstrap/guard.ts"],
      productScope: ["src/**/*.ts"],
      operationalEnforcementScope: [".superman/deno-bootstrap/**/*.ts"],
    });
    expect(protectedPlan.broadened).toBe(true);
    expect(protectedPlan.broadenedReasons).toContain("policy-change");
    expect(protectedPlan.operationalExistingFiles).toEqual([".superman/deno-bootstrap/guard.ts"]);
    expect(protectedPlan.existingFiles).toEqual([".superman/deno-bootstrap/guard.ts", "src/a.ts", "src/b.ts"]);
  });

  test("handles test, fixture, dependency, runtime, policy, shared-contract, and unknown invalidations with NO source diff", async () => {
    const baseFiles = ["src/a.ts", "src/b.ts", ".archgate/adrs/SUP-001.rules.ts"];
    const candidateFiles = [...baseFiles];
    const commonScope = {
      lane: "normal" as const,
      baseFiles,
      candidateFiles,
      productScope: ["src/**/*.ts"],
      operationalEnforcementScope: [".archgate/adrs/*.rules.ts"],
    };

    const cases: { label: string; changedFile: string; expectedBroadened: boolean; expectedReason: string }[] = [
      {
        label: "unmapped test",
        changedFile: "test/orphan.test.ts",
        expectedBroadened: true,
        expectedReason: "unknown-test-impact",
      },
      {
        label: "unmapped fixture",
        changedFile: "test/fixtures/sample.json",
        expectedBroadened: true,
        expectedReason: "unknown-fixture-impact",
      },
      {
        label: "dependency lockfile",
        changedFile: "pnpm-lock.yaml",
        expectedBroadened: true,
        expectedReason: "dependency-change",
      },
      {
        label: "Deno runtime input",
        changedFile: ".deno-version",
        expectedBroadened: true,
        expectedReason: "runtime-change",
      },
      {
        label: "policy config",
        changedFile: "stryker.config.json",
        expectedBroadened: true,
        expectedReason: "policy-change",
      },
      {
        label: "shared contract schema",
        changedFile: "schema/receipt.v1.json",
        expectedBroadened: true,
        expectedReason: "shared-contract-change",
      },
      {
        label: "unknown file",
        changedFile: "tools/unknown-script.cfg",
        expectedBroadened: true,
        expectedReason: "unknown-impact",
      },
    ];

    const invalConfig = makeAffectedConfig({
      providers: ["glob"],
      globs: [{ match: "test/**", target: "tests", test: ["pnpm", "exec", "vitest", "run", "test"] }],
    });
    for (const c of cases) {
      const model = await evaluateChangeModel({
        root: "/repo",
        config: invalConfig,
        diff: makeInMemoryDiff([{ path: c.changedFile, status: "M" }], [c.changedFile, "src/a.ts"]),
      });
      const plan = selectMutationFromChangeModel(model, commonScope);
      expect(plan.broadened, c.label).toBe(c.expectedBroadened);
      expect(plan.broadenedReasons, c.label).toContain(c.expectedReason);
      expect(plan.existingFiles, c.label).toEqual([".archgate/adrs/SUP-001.rules.ts", "src/a.ts", "src/b.ts"]);
      expect(
        plan.selectionReasons.some((r: string) => r.includes(c.changedFile) && r.includes(c.expectedReason)),
        c.label,
      ).toBe(true);
      expect(plan.freshExecutionRequired).toBe(true);
      expect(plan.cacheReuseAllowed).toBe(false);
    }

    const mappedModel = await evaluateChangeModel({
      root: "/repo",
      config: invalConfig,
      diff: makeInMemoryDiff([{ path: "test/a.test.ts", status: "M" }], ["test/a.test.ts", "src/a.ts"]),
    });
    const mappedPlan = selectMutationFromChangeModel(mappedModel, {
      ...commonScope,
      testToSourceMap: { "test/a.test.ts": ["src/a.ts"] },
    });
    expect(mappedPlan.broadened).toBe(false);
    expect(mappedPlan.existingFiles).toEqual(["src/a.ts"]);
    expect(
      mappedPlan.selectionReasons.some((r: string) => r.includes("test/a.test.ts") && r.includes("src/a.ts")),
    ).toBe(true);
  });
});
