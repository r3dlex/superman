import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { preCommit } from "../src/gates/preCommit.ts";
import { configTemplate } from "../src/templates/config.ts";
import { nodeHost } from "./support/execHost.ts";

const directories: string[] = [];
const FIXED_NOW = () => new Date("2026-12-06T12:00:00.000Z");

afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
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

function writeFile(root: string, rel: string, content: string): void {
  const full = join(root, rel);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, content, "utf8");
}

function installPassTools(binDir: string): void {
  for (const name of ["archgate", "tsrs", "biome", "vitest", "knip", "jscpd"]) {
    const file = join(binDir, name);
    writeFileSync(file, `#!${process.execPath}\nprocess.exit(0);\n`, "utf8");
    chmodSync(file, 0o755);
  }
}

function createRepo(ticketKind: "behavior" | "knowledge" = "behavior"): { cwd: string; env: Record<string, string> } {
  const cwd = mkdtempSync(join(tmpdir(), "superman-precommit-staged-"));
  const binDir = mkdtempSync(join(tmpdir(), "superman-precommit-bin-"));
  directories.push(cwd, binDir);
  installPassTools(binDir);
  git(cwd, "init", "-b", "main");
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
  writeFile(cwd, "superman.config.json", `${JSON.stringify(config, null, 2)}\n`);
  writeFile(cwd, ".scratch/demo/spec.md", "# Demo spec\n");
  writeFile(
    cwd,
    ".scratch/demo/issues/01-feature.md",
    `# 01: Feature\n\n**Blocked by:** None\n\n**Status:** ready-for-agent\n\n**Kind:** ${ticketKind}\n`,
  );
  writeFile(cwd, "src/a.ts", "export const a = 1;\n");
  git(cwd, "add", ".");
  git(cwd, "commit", "-m", "base");
  const baseSha = git(cwd, "rev-parse", "HEAD");
  git(cwd, "update-ref", "refs/remotes/origin/main", baseSha);
  return { cwd, env: { ...process.env, PATH: `${binDir}:${process.env.PATH ?? ""}` } };
}

describe("preCommit — staged index-commit G4/G8 preflight when origin/<baseBranch> exists", () => {
  test("accepts a valid staged brought ticket and refuses invalid brought tickets before running tools", async () => {
    const { cwd, env } = createRepo();
    git(cwd, "checkout", "-b", "ticket/demo-02");
    writeFile(
      cwd,
      ".scratch/demo/issues/02-bugfix.md",
      "# 02: Bugfix\n\n**Blocked by:** None\n\n**Status:** resolved\n\n**Kind:** behavior\n",
    );
    writeFile(cwd, "src/a.ts", "export const a = 2;\n");
    git(cwd, "add", ".scratch/demo/issues/02-bugfix.md", "src/a.ts");
    const indexBefore = readFileSync(join(cwd, ".git", "index"));

    const ok = await preCommit(cwd, { host: nodeHost(), env, now: FIXED_NOW });
    expect(ok.code, ok.stderr).toBe(0);
    expect(readFileSync(join(cwd, ".git", "index")).equals(indexBefore)).toBe(true);

    // Knowledge kind is forbidden for brought tickets
    writeFile(
      cwd,
      ".scratch/demo/issues/02-bugfix.md",
      "# 02: Bugfix\n\n**Blocked by:** None\n\n**Status:** resolved\n\n**Kind:** knowledge\n",
    );
    git(cwd, "add", ".scratch/demo/issues/02-bugfix.md");
    const badKind = await preCommit(cwd, { host: nodeHost(), env, now: FIXED_NOW });
    expect(badKind.code).toBe(1);
    expect(badKind.stderr).toContain("brought ticket");

    // Spec edit beside a valid brought ticket is forbidden
    writeFile(
      cwd,
      ".scratch/demo/issues/02-bugfix.md",
      "# 02: Bugfix\n\n**Blocked by:** None\n\n**Status:** resolved\n\n**Kind:** behavior\n",
    );
    writeFile(cwd, ".scratch/demo/spec.md", "# Edited spec\n");
    git(cwd, "add", ".scratch/demo/issues/02-bugfix.md", ".scratch/demo/spec.md");
    const specEdit = await preCommit(cwd, { host: nodeHost(), env, now: FIXED_NOW });
    expect(specEdit.code).toBe(1);
  });

  test("refuses non-Status ticket edits, knowledge ticket code edits, and unknown branches before tools", async () => {
    const { cwd, env } = createRepo("behavior");
    git(cwd, "checkout", "-b", "ticket/demo-01");
    writeFile(
      cwd,
      ".scratch/demo/issues/01-feature.md",
      "# 01: Changed title\n\n**Blocked by:** None\n\n**Status:** resolved\n\n**Kind:** behavior\n",
    );
    git(cwd, "add", ".scratch/demo/issues/01-feature.md");
    const bodyEdit = await preCommit(cwd, { host: nodeHost(), env, now: FIXED_NOW });
    expect(bodyEdit.code).toBe(1);

    git(cwd, "checkout", "-b", "weird/branch");
    const unknown = await preCommit(cwd, { host: nodeHost(), env, now: FIXED_NOW });
    expect(unknown.code).toBe(1);
    expect(unknown.stderr).toContain("weird/branch");

    const knowledge = createRepo("knowledge");
    git(knowledge.cwd, "checkout", "-b", "ticket/demo-01");
    writeFile(knowledge.cwd, "src/a.ts", "export const a = 2;\n");
    git(knowledge.cwd, "add", "src/a.ts");
    const kFail = await preCommit(knowledge.cwd, { host: nodeHost(), env: knowledge.env, now: FIXED_NOW });
    expect(kFail.code).toBe(1);
    expect(kFail.stderr).toContain("knowledge");
    const receiptsDir = join(knowledge.cwd, ".git", "superman", "receipts");
    const files = readdirSync(receiptsDir);
    expect(files.length).toBeGreaterThan(0);
    const receipt = JSON.parse(readFileSync(join(receiptsDir, files[0] as string), "utf8"));
    expect(receipt.verdict).toBe("fail");
  });

  test("records MERGE_HEAD parents in the staged index commit during a merge of origin/main", async () => {
    const { cwd, env } = createRepo("behavior");
    git(cwd, "checkout", "-b", "ticket/demo-01");
    writeFile(cwd, "src/a.ts", "export const a = 2;\n");
    git(cwd, "add", "src/a.ts");
    git(cwd, "commit", "-m", "ticket change");

    // Advance origin/main with a protected path change
    git(cwd, "checkout", "main");
    writeFile(cwd, "CODEOWNERS", "* @alice\n");
    git(cwd, "add", "CODEOWNERS");
    git(cwd, "commit", "-m", "main protected update");
    const newMain = git(cwd, "rev-parse", "HEAD");
    git(cwd, "update-ref", "refs/remotes/origin/main", newMain);

    // Start a merge of origin/main into ticket/demo-01 without committing yet
    git(cwd, "checkout", "ticket/demo-01");
    git(cwd, "merge", "--no-commit", "--no-ff", "origin/main");

    const merged = await preCommit(cwd, { host: nodeHost(), env, now: FIXED_NOW });
    expect(merged.code, merged.stderr).toBe(0);
  });
});
