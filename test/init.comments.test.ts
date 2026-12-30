import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import { run } from "../src/cli.ts";
import { lockTemplate } from "../src/templates/lock.ts";
import { DENO_VERSION } from "../src/templates/runtime.ts";
import { cleanAffectedEnv } from "./support/affectedEnv.ts";
import { nodeHost } from "./support/execHost.ts";
import { git, initRepo } from "./support/git.ts";

vi.setConfig({ testTimeout: 360_000, hookTimeout: 360_000 });

const directories: string[] = [];
afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

function fixture(): string {
  const directory = initRepo("superman-init-comments-");
  directories.push(directory);
  writeFileSync(join(directory, ".gitignore"), "node_modules\n.superman-ci\n");
  mkdirSync(join(directory, "node_modules", ".bin"), { recursive: true });
  writeFileSync(join(directory, "node_modules", ".bin", "superman"), "#!/usr/bin/env node\nprocess.exit(0);\n", {
    mode: 0o755,
  });
  return directory;
}

function profile(): Record<string, unknown> {
  const tools = { ...(JSON.parse(lockTemplate()) as { tools: Record<string, string> }).tools, deno: DENO_VERSION };
  const base = {
    check: "",
    os: "linux",
    arch: "x64",
    runsOn: ["self-hosted", "Linux", "X64", "r3dlex-org"],
    runnerGroup: "r3dlex-org/default",
    access: "public-pr-read-only",
    nativeInventory: { recordedAt: "fixture", host: "runner", tools },
    tools,
  };
  return {
    version: 1,
    repository: "acme/widgets",
    scheduleCron: "17 3 * * *",
    actions: { checkout: "a".repeat(40) },
    profiles: [
      { ...base, id: "macos-arm64", check: "gates (macos-15)", os: "macos", arch: "arm64" },
      { ...base, id: "linux-x64", check: "gates (ubuntu-24.04)" },
      { ...base, id: "linux-arm64", check: "gates (ubuntu-24.04-arm)", arch: "arm64" },
    ],
  };
}

async function init(cwd: string): Promise<{ code: number; stdout: string; stderr: string }> {
  const directory = mkdtempSync(join(tmpdir(), "superman-init-comments-profile-"));
  directories.push(directory);
  const profilePath = join(directory, "profile.json");
  writeFileSync(profilePath, `${JSON.stringify(profile(), null, 2)}\n`);
  const previous = process.env.SUPERMAN_APP_ID;
  process.env.SUPERMAN_APP_ID = "123456";
  try {
    return await run(["init", "--ci-profile", profilePath, "--approver", "octo-approver", "--app-slug", "acme-agent"], {
      cwd,
      host: nodeHost(),
    });
  } finally {
    if (previous === undefined) delete process.env.SUPERMAN_APP_ID;
    else process.env.SUPERMAN_APP_ID = previous;
  }
}

function commitAll(cwd: string, message: string): string {
  git(cwd, "add", "-A");
  git(cwd, "commit", "-qm", message);
  return git(cwd, "rev-parse", "HEAD");
}

type G13Result = {
  gate: string;
  status: string;
  reason?: string;
  metrics?: { scannedFiles?: number; excludedFiles?: number; proseComments?: number };
};

type Receipt = { verdict: string; results: G13Result[] };

async function gateG13(cwd: string, base: string): Promise<{ code: number; stderr: string; receipt: Receipt }> {
  const receiptPath = ".superman-ci/g13.json";
  const outcome = await run(["gate", "pre-pr", "--base", base, "--gate", "G13", "--receipt", receiptPath], {
    cwd,
    host: nodeHost(),
    env: cleanAffectedEnv(),
  });
  const fullPath = join(cwd, receiptPath);
  const receipt: Receipt = existsSync(fullPath)
    ? (JSON.parse(readFileSync(fullPath, "utf8")) as Receipt)
    : { verdict: "", results: [] };
  return { code: outcome.code, stderr: outcome.stderr, receipt };
}

function g13(receipt: Receipt): G13Result | undefined {
  return receipt.results.find((entry) => entry.gate === "G13");
}

test("init writes the comment-policy instruction inside the AGENTS block", async () => {
  const cwd = fixture();
  expect((await init(cwd)).code).toBe(0);
  const agents = readFileSync(join(cwd, "AGENTS.md"), "utf8");
  const start = agents.indexOf("<!-- superman:start -->");
  const end = agents.indexOf("<!-- superman:end -->");
  const block = agents.slice(start, end);
  expect(block).toContain("Write code, tests and configuration without prose comments:");
  expect(block).toContain("a domain term in");
  expect(block).toContain("a decision in a why ADR");
  expect(block).toContain("a tool workaround in a workaround ADR");
  expect(block.split("\n").length).toBeLessThanOrEqual(25);
});

test("init declares the four built-in comment sources and writes a baseline that lists no file", async () => {
  const cwd = fixture();
  expect((await init(cwd)).code).toBe(0);
  const config = JSON.parse(readFileSync(join(cwd, "superman.config.json"), "utf8")) as {
    gates: { comments: Record<string, unknown> };
  };
  expect(config.gates.comments).toEqual({
    enabled: true,
    sources: {
      typescript: { kind: "builtin" },
      javascript: { kind: "builtin" },
      yaml: { kind: "builtin" },
      json: { kind: "builtin" },
    },
  });
  const baseline = JSON.parse(readFileSync(join(cwd, ".superman/comment-baselines.json"), "utf8")) as {
    version: number;
    exclude: string[];
    directives: { language: string; pattern: string; position: string; allowTrailingText: boolean }[];
    counts: Record<string, number>;
  };
  expect(baseline.version).toBe(1);
  expect(baseline.exclude).toEqual([]);
  expect(baseline.counts).toEqual({});
  expect(baseline.directives).toHaveLength(1);
  expect(baseline.directives[0]).toMatchObject({
    language: "typescript",
    position: "top",
    allowTrailingText: false,
  });
  expect(new RegExp(baseline.directives[0].pattern, "u").test('/// <reference path="../rules.d.ts" />')).toBe(true);
});

test("a rendered repository passes G13 with every rendered file in scope", async () => {
  const cwd = fixture();
  expect((await init(cwd)).code).toBe(0);
  const head = commitAll(cwd, "init");
  const outcome = await gateG13(cwd, head);
  const result = g13(outcome.receipt);
  expect(outcome.code, JSON.stringify(result)).toBe(0);
  expect(outcome.receipt.verdict).toBe("pass");
  expect(result?.status).toBe("pass");
  expect(result?.metrics?.excludedFiles).toBe(0);
  expect(result?.metrics?.proseComments).toBe(0);
  expect(result?.metrics?.scannedFiles ?? 0).toBeGreaterThan(0);
});

test("a rendered repository that tracks a Python file fails G13 until Python is declared", async () => {
  const cwd = fixture();
  expect((await init(cwd)).code).toBe(0);
  writeFileSync(join(cwd, "script.py"), "value = 1\n");
  const head = commitAll(cwd, "python");
  const failed = await gateG13(cwd, head);
  expect(failed.code).toBe(1);
  const failure = g13(failed.receipt);
  expect(failure?.status).toBe("fail");
  expect(failure?.reason).toContain('language "python"');
  expect(failure?.reason).toContain("declares no comment source");

  const configPath = join(cwd, "superman.config.json");
  const config = JSON.parse(readFileSync(configPath, "utf8")) as {
    gates: { comments: { sources: Record<string, unknown> } };
  };
  config.gates.comments.sources.python = { status: "n/a", reason: "no Python in this repository yet" };
  writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`);
  const declared = await gateG13(cwd, commitAll(cwd, "declare python"));
  expect(declared.code, `${declared.stderr}\n${JSON.stringify(g13(declared.receipt))}`).toBe(0);
  expect(g13(declared.receipt)?.status).toBe("pass");
});
