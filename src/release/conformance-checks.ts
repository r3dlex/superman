import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { delimiter, join, resolve } from "node:path";
import { inspectOptionalRegularFile } from "../core/fsSafe.ts";
import { asObject } from "../core/json.ts";
import { type ExecHost, type ExecResult, runOwned } from "../exec.ts";
import { readSchema, validateSchema } from "../schema.ts";
import { buildEnvILaunchArgv, buildNeutralizedEnv, type LoadedReleasePolicy } from "./manifest.ts";

export type ConformanceCheckOutcome = {
  id: string;
  status: "pass" | "fail" | "tool-failure" | "unverified";
  detail: string;
};

export type ConformanceInvoke = (
  cliArgs: readonly string[],
  cwd: string,
  extraEnv?: Record<string, string | undefined>,
) => Promise<ExecResult>;

export type ConformanceInvokeWithTimeout = (
  cliArgs: readonly string[],
  cwd: string,
  extraEnv: Record<string, string | undefined>,
  timeoutMs: number,
) => Promise<ExecResult>;

export function hasStatus(result: ExecResult, allowedStatuses: readonly number[]): boolean {
  return !result.error && allowedStatuses.includes(result.status as number);
}

export function recordCheck(
  checks: ConformanceCheckOutcome[],
  failures: string[],
  id: string,
  ok: boolean,
  detail: string,
  isToolFailure = false,
): boolean {
  const status = ok ? "pass" : isToolFailure ? "tool-failure" : "fail";
  checks.push({ id, status, detail });
  if (!ok) failures.push(`${id}: ${detail}`);
  return !ok && isToolFailure;
}

export function makeFixtureConfig(
  repo = "acme/conformance",
  pocockSha = "59db609eb1e18aaf59b63284d0e52255aff0c63c",
): string {
  return `${JSON.stringify(
    {
      $schema: "file:./schema/config.v1.json",
      version: 1,
      forge: {
        kind: "github",
        repo,
        baseBranch: "main",
        requiredChecks: [
          { workflow: ".github/workflows/superman.yml", job: "gates (linux-x64)", app: "github-actions" },
        ],
      },
      identity: {
        approvers: ["human-approver"],
        agent: {
          mode: "app",
          app: {
            appId: 123456,
            slug: "acme-agent-bot",
            botLogin: "acme-agent-bot[bot]",
            installationOwner: "acme",
            repos: [repo],
          },
        },
      },
      paths: {
        whyAdrs: "docs/adr",
        glossary: "GLOSSARY.md",
        rules: ".archgate/adrs",
        tests: ["test/**/*.test.ts"],
        testSupport: ["test/**"],
        protected: ["superman.config.json"],
        protectedFields: [{ file: "package.json", pointers: ["/packageManager"] }],
      },
      gates: {
        archgate: { strict: true },
        jscpd: { enabled: true, minTokens: 50 },
        knip: { enabled: true, workspaces: ["."] },
        lint: ["biome", "ci"],
        lintStaged: ["biome", "check", "--staged"],
        mutation: { enabled: true, tool: "stryker" },
        test: ["vitest", "run"],
        testRelated: ["vitest", "related", "--run"],
        trivy: ["trivy", "fs", "."],
        typecheck: ["tsrs", "--noEmit"],
      },
      skills: {
        pocock: ["tdd"],
        overlay: ["ship", "adr-rule"],
        delivery: "plugin",
        catalog: { repo: "r3dlex/superman", pocockSha },
        onDrift: "warn",
      },
    },
    null,
    2,
  )}\n`;
}

function listReceiptFiles(receiptsDir: string): string[] {
  return existsSync(receiptsDir) ? readdirSync(receiptsDir).filter((f) => f.endsWith(".json")) : [];
}

export function validateWrittenReceiptDir(
  receiptsDir: string,
  gitCommitStatus: number | null,
  priorFiles?: ReadonlySet<string>,
): { valid: boolean; count: number; note: string } {
  const files = listReceiptFiles(receiptsDir);
  if (gitCommitStatus !== 0 || !files.length) {
    return { valid: false, count: files.length, note: `gitCommit=${String(gitCommitStatus)}` };
  }
  const targetFiles = priorFiles ? files.filter((file) => !priorFiles.has(file)) : files;
  if (priorFiles && !targetFiles.length) {
    return { valid: false, count: files.length, note: "no new receipt written" };
  }
  const receiptSchema = readSchema("receipt");
  for (const file of targetFiles) {
    const full = join(receiptsDir, file);
    const state = inspectOptionalRegularFile(full, file);
    if (state.state !== "file") {
      return { valid: false, count: files.length, note: "receipt is not a regular file" };
    }
    try {
      const parsed = JSON.parse(readFileSync(full, "utf8")) as unknown;
      const errors = validateSchema(parsed, receiptSchema);
      if (errors.length) {
        return {
          valid: false,
          count: files.length,
          note: errors.map((e) => `${e.pointer}:${e.message}`).join(","),
        };
      }
      const kind = (parsed as { kind?: unknown }).kind;
      if (kind !== "doctor") {
        return { valid: false, count: files.length, note: `unexpected receipt kind: ${String(kind)}` };
      }
    } catch (err) {
      return { valid: false, count: files.length, note: (err as Error).message };
    }
  }
  return { valid: true, count: files.length, note: "valid" };
}

export async function runGitChecked(
  args: readonly string[],
  cwd: string,
  env: Record<string, string>,
  timeoutMs: number,
  host: ExecHost | undefined,
): Promise<ExecResult> {
  return runOwned(["git", ...args], { cwd, env, timeoutMs }, host);
}

export async function runNoninteractivePermissionCheck(options: {
  policy: LoadedReleasePolicy;
  route: { kind: "source"; denoBin: string } | { kind: "binary"; binaryPath: string; routeBasePath: string };
  unrelatedCwd: string;
  repoDir: string;
  callerEnv: Record<string, string | undefined>;
  timeoutMs: number;
  host: ExecHost | undefined;
  checks: ConformanceCheckOutcome[];
  failures: string[];
}): Promise<void> {
  const launch = options.policy.manifest.sourceLaunch;
  if (options.route.kind === "source") {
    const probePath = join(options.unrelatedCwd, "net-probe.ts");
    writeFileSync(probePath, 'await fetch("https://example.invalid/");\n');
    const env = buildNeutralizedEnv(launch.startupNeutralization, { ...options.callerEnv, DENO_NO_PROMPT: "0" });
    const argv = buildEnvILaunchArgv(launch.startupNeutralization, env, [
      options.route.denoBin,
      "run",
      ...launch.launchFlags,
      ...launch.permissionFlags,
      probePath,
    ]);
    const res = await runOwned(argv, { cwd: options.unrelatedCwd, env, timeoutMs: options.timeoutMs }, options.host);
    const denied =
      !res.error &&
      res.status !== 0 &&
      (/NotCapable|Requires net access|PermissionDenied/iu.test(res.stderr) ||
        /NotCapable|Requires net access|PermissionDenied/iu.test(res.stdout));
    recordCheck(
      options.checks,
      options.failures,
      "noninteractive-permission-denial",
      denied,
      `exit=${String(res.status)} stderr=${JSON.stringify(res.stderr.trim())}`,
    );
    return;
  }
  const claimsDir = join(options.repoDir, ".git", "superman", "claims");
  const lockPath = join(claimsDir, "99.json.reclaim.lock");
  const holderPid = process.pid;
  mkdirSync(claimsDir, { recursive: true });
  writeFileSync(
    lockPath,
    `${JSON.stringify({ pid: holderPid, hostname: "local", createdAt: "2026-01-01T00:00:00.000Z" })}\n`,
  );
  const cleanedCaller: Record<string, string | undefined> = {
    ...options.callerEnv,
    PATH: options.route.routeBasePath,
    SUPERMAN_DENO_BIN: undefined,
  };
  const env: Record<string, string> = {
    ...buildNeutralizedEnv(launch.startupNeutralization, cleanedCaller),
    DENO_NO_PROMPT: "0",
  };
  const argv = buildEnvILaunchArgv(launch.startupNeutralization, env, [
    options.route.binaryPath,
    "claim",
    "99",
    "--release",
  ]);
  let res: ExecResult;
  try {
    res = await runOwned(argv, { cwd: options.repoDir, env, timeoutMs: options.timeoutMs }, options.host);
  } finally {
    rmSync(lockPath, { force: true });
  }
  const expectedStderr = `claim: ticket 99 is already being reclaimed or released by another worker (pid ${holderPid} on local)`;
  const ok = hasStatus(res, [1]) && res.stdout === "" && res.stderr.trim() === expectedStderr;
  recordCheck(
    options.checks,
    options.failures,
    "noninteractive-permission-denial",
    ok,
    `exit=${String(res.status)} stderr=${JSON.stringify(res.stderr.trim())}`,
  );
}

export async function runLinkedWorktreeCheck(options: {
  repoDir: string;
  unrelatedCwd: string;
  gitEnv: Record<string, string>;
  gitCommitStatus: number | null;
  timeoutMs: number;
  host: ExecHost | undefined;
  invoke: ConformanceInvoke;
  checks: ConformanceCheckOutcome[];
  failures: string[];
}): Promise<void> {
  const wtDir = join(options.unrelatedCwd, "linked-wt");
  const addRes =
    options.gitCommitStatus === 0
      ? await runGitChecked(
          ["worktree", "add", "-q", "-b", "wt-conformance", wtDir, "HEAD"],
          options.repoDir,
          options.gitEnv,
          options.timeoutMs,
          options.host,
        )
      : { status: 1, signal: null, stdout: "", stderr: "base commit unavailable" };
  if (addRes.status !== 0) {
    recordCheck(
      options.checks,
      options.failures,
      "linked-worktree-behavior",
      false,
      `git worktree add failed: ${addRes.stderr.trim()}`,
    );
    return;
  }
  if (!existsSync(wtDir)) mkdirSync(wtDir);
  writeFileSync(join(wtDir, "superman.config.json"), makeFixtureConfig());
  const gitPathRes = await runGitChecked(
    ["rev-parse", "--git-path", "superman/receipts"],
    wtDir,
    options.gitEnv,
    options.timeoutMs,
    options.host,
  );
  const trimmedGitPath = gitPathRes.stdout.trim();
  const receiptsDir =
    gitPathRes.status === 0 && trimmedGitPath
      ? resolve(wtDir, trimmedGitPath)
      : join(options.repoDir, ".git", "superman", "receipts");
  const priorReceipts = new Set(listReceiptFiles(receiptsDir));
  const wtDoctor = await options.invoke(["doctor"], wtDir, { ARCHGATE_TELEMETRY: "0" });
  const receipt = validateWrittenReceiptDir(receiptsDir, addRes.status, priorReceipts);
  const ok = hasStatus(wtDoctor, [1, 2]) && wtDoctor.stderr.includes("doctor:") && receipt.valid;
  recordCheck(
    options.checks,
    options.failures,
    "linked-worktree-behavior",
    ok,
    `exit=${String(wtDoctor.status)} receipts=${receipt.count} receipt=${receipt.note}`,
  );
}

export async function runAllThreeHarnessesSyncCheck(options: {
  unrelatedCwd: string;
  extractedRoot: string;
  gitEnv: Record<string, string>;
  timeoutMs: number;
  host: ExecHost | undefined;
  invoke: ConformanceInvoke;
  checks: ConformanceCheckOutcome[];
  failures: string[];
}): Promise<void> {
  const pocockRepo = join(options.unrelatedCwd, "pocock-fixture");
  mkdirSync(join(pocockRepo, "skills", "tdd"), { recursive: true });
  writeFileSync(join(pocockRepo, "skills", "tdd", "SKILL.md"), "---\nname: tdd\n---\n# TDD\n");
  const initRes = await runGitChecked(
    ["init", "-q", "-b", "main"],
    pocockRepo,
    options.gitEnv,
    options.timeoutMs,
    options.host,
  );
  const addRes =
    initRes.status === 0
      ? await runGitChecked(["add", "."], pocockRepo, options.gitEnv, options.timeoutMs, options.host)
      : initRes;
  const commitRes =
    addRes.status === 0
      ? await runGitChecked(
          [
            "-c",
            "user.name=Fixture",
            "-c",
            "user.email=f@example.invalid",
            "-c",
            "commit.gpgsign=false",
            "commit",
            "-q",
            "-m",
            "pocock",
          ],
          pocockRepo,
          options.gitEnv,
          options.timeoutMs,
          options.host,
        )
      : addRes;
  const revRes =
    commitRes.status === 0
      ? await runGitChecked(["rev-parse", "HEAD"], pocockRepo, options.gitEnv, options.timeoutMs, options.host)
      : commitRes;
  const pocockSha = revRes.status === 0 ? revRes.stdout.trim() : "";
  if (!/^[a-f0-9]{40}$/u.test(pocockSha)) {
    recordCheck(
      options.checks,
      options.failures,
      "all-three-harnesses-cli-sync",
      false,
      `offline pocock fixture git error: exit=${String(revRes.status)}`,
    );
    return;
  }

  const syncHome = join(options.unrelatedCwd, "sync-home");
  mkdirSync(syncHome);
  writeFileSync(
    join(syncHome, ".gitconfig"),
    `[url "file://${pocockRepo}"]\n\tinsteadOf = https://github.com/mattpocock/skills.git\n`,
  );
  const syncRepo = join(options.unrelatedCwd, "sync-repo");
  mkdirSync(syncRepo);
  writeFileSync(join(syncRepo, "superman.config.json"), makeFixtureConfig("acme/conformance", pocockSha));

  const claude = await options.invoke(["skills", "sync", "--harness", "claude"], syncRepo, { HOME: syncHome });
  const codex = await options.invoke(["skills", "sync", "--harness", "codex"], syncRepo, { HOME: syncHome });
  const opencode = await options.invoke(["skills", "sync", "--harness", "opencode"], syncRepo, { HOME: syncHome });
  const verify = await options.invoke(["skills", "verify", "--ci"], syncRepo, { HOME: syncHome });

  const claudePath = join(syncRepo, ".claude", "settings.json");
  let parsedClaude: unknown;
  if (inspectOptionalRegularFile(claudePath, ".claude/settings.json").state === "file") {
    try {
      parsedClaude = JSON.parse(readFileSync(claudePath, "utf8"));
    } catch {}
  }
  const enabled = asObject(asObject(parsedClaude)?.enabledPlugins);
  const hasClaude = Boolean(
    enabled && Object.entries(enabled).some(([key, val]) => key.startsWith("superman@") && val === true),
  );
  const codexPath = join(syncRepo, ".codex", "config.toml");
  let hasCodex = false;
  if (inspectOptionalRegularFile(codexPath, ".codex/config.toml").state === "file") {
    const rawCodex = readFileSync(codexPath, "utf8");
    hasCodex =
      /\[marketplaces\.[^\]]+\]/u.test(rawCodex) &&
      /\[plugins\."superman@[^"]+"\]/u.test(rawCodex) &&
      /\benabled\s*=\s*true\b/u.test(rawCodex);
  }
  const opencodePath = join(syncRepo, "opencode.json");
  let parsedOpenCode: unknown;
  if (inspectOptionalRegularFile(opencodePath, "opencode.json").state === "file") {
    const rawOpenCode = readFileSync(opencodePath, "utf8");
    try {
      parsedOpenCode = JSON.parse(rawOpenCode);
    } catch {}
  }
  const rawSkills = asObject(parsedOpenCode)?.skills;
  const skillObj = asObject(rawSkills);
  const paths = Array.isArray(rawSkills) ? rawSkills : skillObj && Array.isArray(skillObj.paths) ? skillObj.paths : [];
  const expectedSkillsDir = realpathSync(join(options.extractedRoot, "skills"));
  const openCodeResolvesReleaseSkills = paths.some((p) => {
    if (typeof p !== "string") return false;
    const candidate = resolve(syncRepo, p);
    return existsSync(candidate) && realpathSync(candidate) === expectedSkillsDir;
  });
  const ok =
    hasStatus(claude, [0]) &&
    hasStatus(codex, [0]) &&
    hasStatus(opencode, [0]) &&
    hasStatus(verify, [0]) &&
    hasClaude &&
    hasCodex &&
    openCodeResolvesReleaseSkills;
  recordCheck(
    options.checks,
    options.failures,
    "all-three-harnesses-cli-sync",
    ok,
    `claude=${String(claude.status)}/${String(hasClaude)} codex=${String(codex.status)}/${String(hasCodex)} opencode=${String(opencode.status)}/${String(openCodeResolvesReleaseSkills)} verify=${String(verify.status)}`,
  );
}

function isPidGone(pid: number, probePid: (target: number) => void): boolean {
  try {
    probePid(pid);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ESRCH";
  }
}

function verifyDescendantCleanup(
  pidPath: string,
  probePid: (target: number) => void = (pid) => process.kill(pid, 0),
  killDescendant: (target: number) => void = (pid) => process.kill(pid, "SIGKILL"),
): "cleaned" | "missing" | "invalid" | "alive" {
  const state = inspectOptionalRegularFile(pidPath, "child.pid");
  if (state.state !== "file") return "missing";
  const raw = readFileSync(pidPath, "utf8").trim();
  if (!/^[1-9]\d*$/u.test(raw)) return "invalid";
  const childPid = Number(raw);
  let gone = isPidGone(childPid, probePid);
  const pauseBuf = new Int32Array(new SharedArrayBuffer(4));
  for (const delayMs of [10, 25, 50, 100]) {
    if (gone) break;
    Atomics.wait(pauseBuf, 0, 0, delayMs);
    gone = isPidGone(childPid, probePid);
  }
  if (gone) return "cleaned";
  try {
    killDescendant(childPid);
  } catch {}
  return "alive";
}

function makeDoctorProbe(
  directory: string,
  routeBasePath: string,
  gh: readonly string[],
): Record<string, string | undefined> {
  const binDir = join(directory, "bin");
  mkdirSync(binDir, { recursive: true });
  writeFileSync(join(directory, "superman.config.json"), makeFixtureConfig());
  writeFileSync(join(binDir, "gh"), `${["#!/bin/sh", ...gh].join("\n")}\n`, { mode: 0o755 });
  return { ARCHGATE_TELEMETRY: "0", PATH: `${binDir}${delimiter}${routeBasePath}` };
}

export async function runStopSignalCleanupCheck(options: {
  unrelatedCwd: string;
  routeBasePath: string;
  invoke: ConformanceInvoke;
  checks: ConformanceCheckOutcome[];
  failures: string[];
}): Promise<void> {
  const stopDir = join(options.unrelatedCwd, "stop-probe");
  const env = makeDoctorProbe(stopDir, options.routeBasePath, [
    "printf '%s\\n' \"$$\" > child.pid",
    'kill -TERM "$PPID"',
    "exec sleep 30",
  ]);
  const res = await options.invoke(["doctor"], stopDir, env);
  const descendant = verifyDescendantCleanup(join(stopDir, "child.pid"));
  recordCheck(
    options.checks,
    options.failures,
    "stop-signal-cleanup",
    hasStatus(res, [143]) && descendant === "cleaned",
    `error=${String(res.error?.code)} status=${String(res.status)} descendant=${descendant}`,
  );
}

export async function runTimeoutSignalCleanupCheck(options: {
  unrelatedCwd: string;
  routeBasePath: string;
  timeoutProbeMs: number;
  invokeWithTimeout: ConformanceInvokeWithTimeout;
  checks: ConformanceCheckOutcome[];
  failures: string[];
  probePid?: (pid: number) => void;
  killDescendant?: (pid: number) => void;
}): Promise<void> {
  const timeoutDir = join(options.unrelatedCwd, "timeout-probe");
  const env = makeDoctorProbe(timeoutDir, options.routeBasePath, [
    "printf '%s\\n' \"$$\" > child.pid",
    "exec sleep 30",
  ]);
  const res = await options.invokeWithTimeout(["doctor"], timeoutDir, env, options.timeoutProbeMs);
  const descendant = verifyDescendantCleanup(join(timeoutDir, "child.pid"), options.probePid, options.killDescendant);
  const ok =
    res.error?.code === "ETIMEDOUT" && res.signal === "SIGKILL" && res.status === null && descendant === "cleaned";
  recordCheck(
    options.checks,
    options.failures,
    "timeout-signal-cleanup",
    ok,
    `error=${String(res.error?.code)} signal=${String(res.signal)} status=${String(res.status)} descendant=${descendant}`,
  );
}
