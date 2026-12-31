import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, test, vi } from "vitest";
import {
  evaluateCoverageReport,
  validateCoverageInventory,
  validateDenoSourceMapBinding,
} from "../src/gates/coverage.ts";
import { configTemplate } from "../src/templates/config.ts";
import { cleanAffectedEnv, POISONED_AMBIENT_ENV, withAmbientProcessEnv } from "./support/affectedEnv.ts";
import { readBiomeConfigForFixture } from "./support/biomeConfig.ts";

vi.setConfig({ testTimeout: 360_000, hookTimeout: 360_000 });

const REPO_ROOT = resolve(import.meta.dirname, "..");
const DENO_BIN =
  process.env.SUPERMAN_DENO_BIN ?? (existsSync("/opt/homebrew/bin/deno") ? "/opt/homebrew/bin/deno" : "deno");
const BIOME_BIN = join(REPO_ROOT, "node_modules", ".bin", "biome");
const DENO_MAIN_FLAGS = [
  "run",
  "--no-prompt",
  "--no-config",
  "--no-lock",
  "--no-npm",
  "--no-remote",
  "--allow-read",
  "--allow-write",
  "--allow-env",
  "--allow-run",
  join(REPO_ROOT, "src", "main.ts"),
] as const;
const COVERAGE_POLICY = {
  version: 1 as const,
  target: 100 as const,
  minimum: { lines: 90, statements: 90, branches: 90, functions: 90 },
  inventories: { deno: ["src/**/*.ts"] },
  exclude: ["**/*.test.ts"],
};
const directories: string[] = [];

afterAll(() => {
  for (const dir of directories.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function writeFile(root: string, rel: string, content: string): void {
  const full = join(root, rel);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, content, "utf8");
}

function runCmd(bin: string, args: string[], cwd: string, env?: Record<string, string | undefined>) {
  try {
    const stdout = execFileSync(bin, args, {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      env: cleanAffectedEnv(env),
      timeout: 300_000,
      killSignal: "SIGKILL",
    });
    return { status: 0, stdout, stderr: "" };
  } catch (err) {
    const e = err as { status?: number; stdout?: string; stderr?: string };
    return { status: e.status ?? 1, stdout: String(e.stdout ?? ""), stderr: String(e.stderr ?? "") };
  }
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 300_000,
    killSignal: "SIGKILL",
    env: {
      PATH: process.env.PATH,
      GIT_AUTHOR_NAME: "tester",
      GIT_AUTHOR_EMAIL: "tester@example.com",
      GIT_COMMITTER_NAME: "tester",
      GIT_COMMITTER_EMAIL: "tester@example.com",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_SYSTEM: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
    },
  }).trim();
}

function createDenoHbmRepo(): { repoDir: string; baseSha: string; headSha: string; mergeSha: string } {
  const repoDir = mkdtempSync(join(tmpdir(), "superman-deno-hbm-"));
  directories.push(repoDir);
  git(repoDir, "init", "-b", "main");
  const cfg = JSON.parse(
    configTemplate({
      repoKind: "ts",
      repo: "r3dlex/demo",
      approver: "alice",
      appId: 12345,
      appSlug: "demo-bot",
      requiredChecks: [{ workflow: ".github/workflows/ci.yml", job: "ci", app: "github-actions" }],
    }),
  );
  writeFile(repoDir, "superman.config.json", `${JSON.stringify(cfg, null, 2)}\n`);
  writeFile(repoDir, ".scratch/demo/spec.md", "# Spec\n");
  writeFile(
    repoDir,
    ".scratch/demo/issues/01-item.md",
    "# 01: Item\n\n**Blocked by:** None\n\n**Status:** ready-for-agent\n\n**Kind:** behavior\n",
  );
  writeFile(repoDir, "src/item.ts", "export const x = 1;\n");
  git(repoDir, "add", ".");
  git(repoDir, "commit", "-m", "base");
  const baseSha = git(repoDir, "rev-parse", "HEAD");
  git(repoDir, "update-ref", "refs/remotes/origin/main", baseSha);

  git(repoDir, "checkout", "-b", "ticket/demo-01");
  writeFile(repoDir, "src/item.ts", "export const x = 2;\n");
  git(repoDir, "add", ".");
  git(repoDir, "commit", "-m", "head");
  const headSha = git(repoDir, "rev-parse", "HEAD");

  git(repoDir, "checkout", "--detach", baseSha);
  git(repoDir, "merge", "--no-ff", "--no-edit", headSha);
  const mergeSha = git(repoDir, "rev-parse", "HEAD");
  return { repoDir, baseSha, headSha, mergeSha };
}

function createBiomeDenoDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "superman-biome-deno-"));
  directories.push(dir);
  writeFile(dir, "biome.json", readBiomeConfigForFixture(REPO_ROOT));
  writeFile(dir, ".gitignore", "\n");
  return dir;
}

describe("actual-Deno operational parity", () => {
  test("pinned deno check accepts valid Deno module graphs and rejects type errors under --no-config --no-remote", () => {
    const ver = runCmd(DENO_BIN, ["--version"], REPO_ROOT);
    expect(ver.status).toBe(0);
    expect(ver.stdout).toContain("deno 2.9.9");

    const graphDir = mkdtempSync(join(tmpdir(), "superman-deno-graph-"));
    directories.push(graphDir);
    writeFile(graphDir, "dep.ts", "export function add(a: number, b: number): number { return a + b; }\n");
    writeFile(graphDir, "ok.ts", 'import { add } from "./dep.ts";\nexport const sum: number = add(1, 2);\n');
    writeFile(graphDir, "bad.ts", 'import { add } from "./dep.ts";\nexport const broken: string = add(1, 2);\n');

    const okCheck = runCmd(
      DENO_BIN,
      ["check", "--no-config", "--no-lock", "--no-npm", "--no-remote", "ok.ts"],
      graphDir,
    );
    expect(okCheck.status, okCheck.stderr).toBe(0);
    const badCheck = runCmd(
      DENO_BIN,
      ["check", "--no-config", "--no-lock", "--no-npm", "--no-remote", "bad.ts"],
      graphDir,
    );
    expect(badCheck.status).not.toBe(0);
  });

  test("src/main.ts under real Deno refuses nightly --affected with exit 2", () => {
    const { repoDir } = createDenoHbmRepo();
    const refusedAffected = runCmd(DENO_BIN, [...DENO_MAIN_FLAGS, "gate", "nightly", "--affected"], repoDir);
    expect(refusedAffected.status).toBe(2);
    expect(refusedAffected.stderr).toContain("--affected");
  });

  test("src/main.ts under real Deno writes a scoped CI G4 receipt that binds base, head, and tested merge under poisoned ambient env", async () => {
    const { repoDir, baseSha, headSha, mergeSha } = createDenoHbmRepo();
    const eventPath = join(repoDir, "..", `event-${Date.now()}.json`);
    writeFileSync(
      eventPath,
      JSON.stringify({
        pull_request: {
          head: { sha: headSha, ref: "ticket/demo-01" },
          base: { sha: baseSha },
          merge_commit_sha: mergeSha,
        },
      }),
    );
    try {
      const receiptPath = join(repoDir, ".superman-ci", "deno-hbm.json");
      const ciRun = await withAmbientProcessEnv(POISONED_AMBIENT_ENV, () =>
        runCmd(DENO_BIN, [...DENO_MAIN_FLAGS, "gate", "ci", "--gate", "G4", "--receipt", receiptPath], repoDir, {
          GITHUB_ACTIONS: "true",
          GITHUB_EVENT_NAME: "pull_request",
          GITHUB_EVENT_PATH: eventPath,
          GITHUB_SHA: mergeSha,
          HEAD_REF: "ticket/demo-01",
        }),
      );
      expect(ciRun.status, ciRun.stderr).toBe(0);
      const receipt = JSON.parse(readFileSync(receiptPath, "utf8"));
      expect(receipt).toMatchObject({
        kind: "gate.ci",
        stage: "ci",
        feedback: "scoped",
        baseSha,
        headSha,
        testedMergeSha: mergeSha,
        evaluatedSha: mergeSha,
        verdict: "partial-feedback",
      });
    } finally {
      rmSync(eventPath, { force: true });
    }
  });

  test("src/main.ts under real Deno stamps authentic Deno runtimeIdentity on a pre-pr G12 receipt", async () => {
    const { repoDir } = createDenoHbmRepo();
    writeFile(repoDir, "biome.json", readBiomeConfigForFixture(REPO_ROOT));
    writeFile(repoDir, ".gitignore", "\n");
    const g12ReceiptPath = join(repoDir, ".superman-ci", "deno-runtime.json");
    await withAmbientProcessEnv(POISONED_AMBIENT_ENV, () =>
      runCmd(DENO_BIN, [...DENO_MAIN_FLAGS, "gate", "pre-pr", "--gate", "G12", "--receipt", g12ReceiptPath], repoDir),
    );
    const rtReceipt = JSON.parse(readFileSync(g12ReceiptPath, "utf8"));
    expect(rtReceipt.runtimeIdentity).toMatchObject({ host: "deno", version: "2.9.9" });
  });

  describe("Deno coverage profile and source-map binding", () => {
    let dir = "";
    let covDir = "";
    let run: { status: number; stdout: string; stderr: string } = { status: 1, stdout: "", stderr: "" };

    beforeAll(() => {
      dir = mkdtempSync(join(tmpdir(), "superman-deno-cov-"));
      directories.push(dir);
      writeFile(dir, "src/loaded.ts", "export function loaded(x: number): number { return x > 0 ? x : 0; }\n");
      writeFile(dir, "src/unloaded.ts", "export function neverImported(x: number): number { return x + 1; }\n");
      writeFile(
        dir,
        "test/loaded.test.ts",
        'import { loaded } from "../src/loaded.ts";\nDeno.test("loaded", () => { if (loaded(2) !== 2 || loaded(-1) !== 0) throw new Error("fail"); });\n',
      );
      covDir = join(dir, "cov-profile");
      run = runCmd(
        DENO_BIN,
        [
          "test",
          "--no-prompt",
          "--no-config",
          "--no-lock",
          "--no-npm",
          "--no-remote",
          `--coverage=${covDir}`,
          "test/loaded.test.ts",
        ],
        dir,
      );
    }, 360_000);

    test("deno test --coverage writes a fresh owned profile and validateCoverageInventory tracks both loaded and unloaded sources", () => {
      expect(run.status, run.stderr).toBe(0);
      expect(existsSync(covDir)).toBe(true);

      const inv = validateCoverageInventory({
        policy: COVERAGE_POLICY,
        trackedFiles: ["src/loaded.ts", "src/unloaded.ts"],
        readFile: (p: string) => readFileSync(join(dir, p), "utf8"),
      });
      expect(inv.ok).toBe(true);
      expect(inv.inventories.deno).toEqual(["src/loaded.ts", "src/unloaded.ts"]);
    });

    test("evaluateCoverageReport refuses a symlinked coverage directory, cached reuse on nightly, and omitted unloaded files", () => {
      const scratch = mkdtempSync(join(tmpdir(), "superman-deno-cov-link-"));
      directories.push(scratch);
      const linkDir = join(scratch, "cov-link");
      symlinkSync(covDir, linkDir);
      const report = evaluateCoverageReport({
        policy: COVERAGE_POLICY,
        mode: "nightly",
        outputDir: linkDir,
        reusedFiles: 1,
        inventories: [
          {
            name: "deno",
            expectedFiles: ["src/loaded.ts", "src/unloaded.ts"],
            reportedFiles: ["src/loaded.ts"],
            totals: {
              lines: { total: 2, covered: 1, skipped: 0, pct: 50 },
              statements: { total: 2, covered: 1, skipped: 0, pct: 50 },
              branches: { total: 2, covered: 1, skipped: 0, pct: 50 },
              functions: { total: 2, covered: 1, skipped: 0, pct: 50 },
            },
          },
        ],
      });
      expect(report.ok).toBe(false);
      expect(report.actualMode).toBe("uncached-full");
      expect(report.errors.some((e: string) => e.includes("src/unloaded.ts"))).toBe(true);
      expect(report.errors.some((e: string) => e.includes("alias"))).toBe(true);
      expect(report.errors.some((e: string) => e.includes("uncached full"))).toBe(true);
    });

    test("validateDenoSourceMapBinding rejects emitted content whose bytes and counts diverge from original source", () => {
      const loadedText = readFileSync(join(dir, "src/loaded.ts"), "utf8");
      const smCheck = validateDenoSourceMapBinding({
        file: "src/loaded.ts",
        originalBytes: Buffer.from(loadedText, "utf8"),
        emittedContent: "// different source bytes\n",
        unmappedCounts: { statements: 2, functions: 1, branches: 2 },
        mappedCounts: { statements: 1, functions: 1, branches: 1 },
      });
      expect(smCheck.ok).toBe(false);
    });
  });

  test("executes instrumented snapshot with active-mutant isolation, test attribution, and snapshot restoration under actual Deno", () => {
    const dir = mkdtempSync(join(tmpdir(), "superman-deno-mut-"));
    directories.push(dir);
    const originalSource = "export function allow(ok: boolean): boolean {\n  return ok === true;\n}\n";
    const instrumented = [
      'const active = Deno.env.get("SUPERMAN_ACTIVE_MUTANT") ?? "";',
      "export function allow(ok: boolean): boolean {",
      '  if (active === "m1") return true;',
      "  return ok === true;",
      "}",
      "",
    ].join("\n");
    writeFile(dir, "target.ts", instrumented);
    writeFile(
      dir,
      "target.test.ts",
      'import { allow } from "./target.ts";\nDeno.test("refuses false", () => { if (allow(false) !== false) throw new Error("fail-open"); if (allow(true) !== true) throw new Error("fail-closed"); });\n',
    );
    const baseRun = runCmd(
      DENO_BIN,
      [
        "test",
        "--no-prompt",
        "--no-config",
        "--no-lock",
        "--no-npm",
        "--no-remote",
        "--allow-env=SUPERMAN_ACTIVE_MUTANT",
        "target.test.ts",
      ],
      dir,
      { SUPERMAN_ACTIVE_MUTANT: "" },
    );
    expect(baseRun.status, baseRun.stderr).toBe(0);

    const mutantRun = runCmd(
      DENO_BIN,
      [
        "test",
        "--no-prompt",
        "--no-config",
        "--no-lock",
        "--no-npm",
        "--no-remote",
        "--allow-env=SUPERMAN_ACTIVE_MUTANT",
        "target.test.ts",
      ],
      dir,
      { SUPERMAN_ACTIVE_MUTANT: "m1" },
    );
    expect(mutantRun.status).not.toBe(0);
    expect(mutantRun.stdout + mutantRun.stderr).toContain("refuses false");

    writeFile(dir, "target.ts", originalSource);
    expect(readFileSync(join(dir, "target.ts"), "utf8")).toBe(originalSource);
  });

  test("Biome ci passes on structural max-params advisories while biome check reports useMaxParams", () => {
    const dir = createBiomeDenoDir();
    writeFile(
      dir,
      "advisory.ts",
      "export function manyParams(a: number, b: number, c: number, d: number, e: number): number {\n  return a + b + c + d + e;\n}\n",
    );
    const advRes = runCmd(BIOME_BIN, ["ci", "--diagnostic-level=error", "--reporter=json", "advisory.ts"], dir);
    expect(advRes.status, advRes.stderr).toBe(0);
    const advCheck = runCmd(BIOME_BIN, ["check", "--reporter=json", "advisory.ts"], dir);
    expect(advCheck.stdout).toContain("useMaxParams");
  });

  test("Biome ci accepts type-only import cycles and fails on runtime import cycles", () => {
    const dir = createBiomeDenoDir();
    writeFile(
      dir,
      "cycleA.ts",
      'import type { B } from "./cycleB.ts";\nexport type A = { b?: B };\nexport const a = 1;\n',
    );
    writeFile(
      dir,
      "cycleB.ts",
      'import type { A } from "./cycleA.ts";\nexport type B = { a?: A };\nexport const b = 2;\n',
    );
    const typeCycle = runCmd(
      BIOME_BIN,
      ["ci", "--diagnostic-level=error", "--reporter=json", "cycleA.ts", "cycleB.ts"],
      dir,
    );
    expect(typeCycle.status, typeCycle.stderr).toBe(0);

    writeFile(dir, "rtA.ts", 'import { b } from "./rtB.ts";\nexport const a = b + 1;\n');
    writeFile(dir, "rtB.ts", 'import { a } from "./rtA.ts";\nexport const b = a + 1;\n');
    const rtCycle = runCmd(BIOME_BIN, ["ci", "--diagnostic-level=error", "--reporter=json", "rtA.ts", "rtB.ts"], dir);
    expect(rtCycle.status).not.toBe(0);
    expect(rtCycle.stdout).toContain("noImportCycles");
  });

  test("Biome ci fails on an explicit any below a @ts-ignore and reports noExplicitAny", () => {
    const dir = createBiomeDenoDir();
    writeFile(dir, "error.ts", "// @ts-ignore\nexport const bad: any = 1;\n");
    const errRes = runCmd(BIOME_BIN, ["ci", "--diagnostic-level=error", "--reporter=json", "error.ts"], dir);
    expect(errRes.status).not.toBe(0);
    expect(errRes.stdout).toContain("noExplicitAny");
  });
});
