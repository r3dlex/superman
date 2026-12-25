import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { StopHost } from "../../src/exec.ts";
import { configTemplate } from "../../src/templates/config.ts";
import { lockTemplate } from "../../src/templates/lock.ts";
import { DENO_VERSION } from "../../src/templates/runtime.ts";
import { cleanAffectedEnv } from "./affectedEnv.ts";
import { nodeHost } from "./execHost.ts";
import { git, initRepo } from "./git.ts";

const TOOL_LIFETIME_MS = 30_000;
const POLL_MS = 20;

export const SUPERMAN: readonly string[] = [
  process.env.SUPERMAN_DENO_BIN ?? "deno",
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
  fileURLToPath(new URL("../../src/main.ts", import.meta.url)),
];

export type ToolManner =
  "ends with 0" | "ignores SIGTERM" | "puts a file back" | "leaves a process that holds its output";

function toolSource(pidFile: string, manner: ToolManner): string {
  return `import { spawn } from "node:child_process";
import { appendFileSync, writeFileSync } from "node:fs";
if (process.argv[2] !== "typecheck") process.exit(0);
const manner = ${JSON.stringify(manner)};
const holder = manner === "leaves a process that holds its output";
const child = spawn("/bin/sleep", ["30"], { stdio: holder ? "inherit" : "ignore", detached: holder });
process.on("SIGTERM", () => {
  if (manner === "ignores SIGTERM") return;
  if (manner !== "puts a file back") process.exit(0);
  setTimeout(() => {
    writeFileSync("changed-by-tool.txt", "as before\\n");
    process.exit(0);
  }, 300);
});
if (manner === "puts a file back") writeFileSync("changed-by-tool.txt", "changed\\n");
appendFileSync(${JSON.stringify(pidFile)}, process.pid + "\\n" + child.pid + "\\n");
setTimeout(() => process.exit(0), ${String(TOOL_LIFETIME_MS)});
`;
}

export type StopFixture = { cwd: string; pidFile: string };

export function stopFixture(manner: ToolManner, launcher: readonly string[] = []): StopFixture {
  const cwd = initRepo("superman-stop-");
  const pidFile = join(cwd, "tool.pids");
  const tool = (...args: string[]) => [...launcher, "node", "tool.mjs", ...args];
  const config = JSON.parse(
    configTemplate({
      appId: 123456,
      appSlug: "acme-agent",
      approver: "octo-approver",
      repo: "acme/widgets",
      requiredChecks: [{ workflow: ".github/workflows/superman.yml", job: "gates (linux)", app: "github-actions" }],
    }),
  ) as Record<string, unknown>;
  config.gates = {
    typecheck: tool("typecheck"),
    lint: tool("lint"),
    lintStaged: tool("lint"),
    test: tool("test"),
    testRelated: tool("test"),
    knip: { enabled: false },
    jscpd: { enabled: false },
    archgate: { strict: false },
  };
  const bin = join(cwd, "node_modules", ".bin");
  mkdirSync(bin, { recursive: true });
  mkdirSync(join(cwd, "src"));
  writeFileSync(join(bin, "archgate"), "#!/usr/bin/env node\nprocess.exit(0);\n", { mode: 0o755 });
  writeFileSync(join(cwd, ".gitignore"), "node_modules\ntool.pids\nchanged-by-tool.txt\n");
  writeFileSync(join(cwd, "tool.mjs"), toolSource(pidFile, manner));
  writeFileSync(join(cwd, "package.json"), '{"name":"fixture","packageManager":"pnpm@12.29.0"}\n');
  writeFileSync(join(cwd, "superman.config.json"), `${JSON.stringify(config, null, 2)}\n`);
  writeFileSync(join(cwd, "src", "a.ts"), "export const a = 1;\n");
  mkdirSync(join(cwd, ".scratch", "demo", "issues"), { recursive: true });
  writeFileSync(join(cwd, ".scratch", "demo", "spec.md"), "# Demo spec\n");
  writeFileSync(
    join(cwd, ".scratch", "demo", "issues", "01-stop.md"),
    "# 01: Stop\n\n**Blocked by:** None\n\n**Status:** ready-for-agent\n\n**Kind:** behavior\n",
  );
  git(cwd, "add", "-A");
  git(cwd, "commit", "-qm", "init");
  git(cwd, "checkout", "-qb", "ticket/demo-01");
  writeFileSync(join(cwd, "src", "a.ts"), "export const a = 2;\n");
  git(cwd, "add", "--", "src/a.ts");
  return { cwd, pidFile };
}

export function ciProfile(): string {
  const { tools } = JSON.parse(lockTemplate()) as { tools: Record<string, string> };
  const pinned = { ...tools, deno: DENO_VERSION };
  const platforms = [
    ["macos", "arm64", "macos-15"],
    ["linux", "x64", "ubuntu-24.04"],
    ["linux", "arm64", "ubuntu-24.04-arm"],
  ].map(([os, arch, image]) => ({
    id: `${os}-${arch}`,
    check: `gates (${image})`,
    os,
    arch,
    runsOn: ["self-hosted", os === "macos" ? "macOS" : "Linux", String(arch).toUpperCase(), "acme-runners"],
    runnerGroup: "acme/default",
    access: "public-pr-read-only",
    nativeInventory: { recordedAt: "2026-12-23", host: `runner-${arch}`, tools: pinned },
    tools: pinned,
  }));
  return JSON.stringify({
    version: 1,
    repository: "acme/widgets",
    scheduleCron: "17 3 * * *",
    actions: { checkout: "a".repeat(40) },
    profiles: platforms,
  });
}

export function pathWithHangingGit(directory: string, question: string, pidFile: string): string {
  const git = execFileSync("/bin/sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
  const bin = join(directory, "hanging-bin");
  mkdirSync(bin);
  const script = [
    "#!/bin/sh",
    `case " $* " in *${JSON.stringify(question)}*) echo $$ >> ${JSON.stringify(pidFile)}; exec sleep 30 ;; esac`,
    `exec ${JSON.stringify(git)} "$@"`,
    "",
  ].join("\n");
  writeFileSync(join(bin, "git"), script, { mode: 0o755 });
  return `${bin}:${process.env.PATH ?? ""}`;
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function pause(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitUntil(condition: () => boolean, limitMs: number): Promise<boolean> {
  const deadline = Date.now() + limitMs;
  while (!condition()) {
    if (Date.now() > deadline) return false;
    await pause(POLL_MS);
  }
  return true;
}

function readPids(pidFile: string): number[] {
  if (!existsSync(pidFile)) return [];
  return readFileSync(pidFile, "utf8").split("\n").filter(Boolean).map(Number);
}

export type StoppedRun = {
  code: number | null;
  signal: string | null;
  stdout: string;
  stderr: string;
  tookMs: number;
  started: number;
  survivors: number;
};

export type StopPlan = {
  argv: readonly string[];
  cwd: string;
  env?: Record<string, string | undefined>;
  pidFile: string;
  processes: number;
  isReady?: () => boolean;
  signals: readonly (readonly [afterMs: number, signal: NodeJS.Signals])[];
};

export async function stopRun(plan: StopPlan): Promise<StoppedRun> {
  const superman = spawn(plan.argv[0], plan.argv.slice(1), {
    cwd: plan.cwd,
    env: cleanAffectedEnv(plan.env) as NodeJS.ProcessEnv,
    stdio: ["ignore", "pipe", "pipe"],
  });
  const output = { stdout: "", stderr: "" };
  superman.stdout.on("data", (chunk) => {
    output.stdout += String(chunk);
  });
  superman.stderr.on("data", (chunk) => {
    output.stderr += String(chunk);
  });
  let ended: { code: number | null; signal: string | null; at: number } | undefined;
  superman.on("exit", (code, signal) => {
    ended = { code, signal, at: Date.now() };
  });
  const closed = new Promise<void>((resolve) => superman.on("close", () => resolve()));
  const isReady = plan.isReady ?? (() => readPids(plan.pidFile).length >= plan.processes);
  await waitUntil(() => ended !== undefined || isReady(), TOOL_LIFETIME_MS);
  const began = Date.now();
  for (const [afterMs, signal] of plan.signals) {
    await pause(afterMs);
    superman.kill(signal);
  }
  await waitUntil(() => ended !== undefined, TOOL_LIFETIME_MS / 2);
  superman.kill("SIGKILL");
  await closed;
  const pids = readPids(plan.pidFile);
  await waitUntil(() => !pids.some(isAlive), 1_000);
  const survivors = pids.filter(isAlive);
  for (const pid of survivors) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {}
  }
  return {
    code: ended?.code ?? null,
    signal: ended?.signal ?? null,
    ...output,
    tookMs: (ended?.at ?? Date.now()) - began,
    started: pids.length,
    survivors: survivors.length,
  };
}

export function hostStoppedDuring(question: string): StopHost {
  const real = nodeHost();
  const listeners = new Map<string, () => void>();
  class Command extends real.Command {
    private readonly words: string;

    constructor(program: string, options: ConstructorParameters<typeof real.Command>[1]) {
      super(program, options);
      this.words = [program, ...options.args].join(" ");
    }

    override spawn() {
      const child = super.spawn();
      if (this.words.includes(question)) queueMicrotask(() => listeners.get("SIGINT")?.());
      return child;
    }
  }
  return {
    ...real,
    Command,
    addSignalListener(signal, listener) {
      listeners.set(signal, listener);
    },
  };
}
