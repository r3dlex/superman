import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, expect, test, vi } from "vitest";
import type { ExecHost } from "../src/exec.ts";
import {
  assemblePlatformBundle,
  assembleSourceBundle,
  embeddedSchemaDigests,
  extractVerifiedTarGz,
  verifyEmbeddedSchemaParity,
} from "../src/release/assemble.ts";
import { inspectPlatformBinary, runPublicCliConformance } from "../src/release/conformance.ts";
import {
  type ConformanceCheckOutcome,
  runNoninteractivePermissionCheck,
  runTimeoutSignalCleanupCheck,
} from "../src/release/conformance-checks.ts";
import { loadReleasePolicy } from "../src/release/manifest.ts";
import { currentHostPlatform } from "../src/release/platform-inspect.ts";
import { RELEASE_VERSION, RELEASE_VERSION_LINE } from "../src/version.ts";
import { hangingChild } from "./helpers/hangingChild.ts";
import { type Call, type Reply, responderHost } from "./support/execHost.ts";
import { prepareOnce } from "./support/prepareOnce.ts";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const FAKE_POCOCK_SHA = "a".repeat(40);
const tempDirs: string[] = [];
const suiteTempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

afterAll(() => {
  for (const dir of suiteTempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeSuiteTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  suiteTempDirs.push(dir);
  return dir;
}

function sha256Hex(value: Buffer | string): string {
  return createHash("sha256").update(value).digest("hex");
}

function makeValidReceiptJson(): string {
  return `${JSON.stringify({
    schema: "superman.receipt/1",
    kind: "doctor",
    results: [{ gate: "config", status: "pass" }],
    verdict: "fail",
    startedAt: "2026-12-08T00:00:00.000Z",
    durationMs: 1,
  })}\n`;
}

function withHangingTimeoutProbe(baseHost: ExecHost, hangTimeout = true, childPid = "9999999\n"): ExecHost {
  if (!hangTimeout) return baseHost;
  class WrappedCommand {
    private readonly inner: InstanceType<ExecHost["Command"]>;
    private readonly timeoutCwd: string | undefined;
    constructor(program: string, options: ConstructorParameters<ExecHost["Command"]>[1]) {
      this.inner = new baseHost.Command(program, options);
      const isTimeoutDoctor =
        program === "/usr/bin/env" &&
        options.args.includes("doctor") &&
        Boolean(options.cwd?.endsWith("timeout-probe"));
      this.timeoutCwd = isTimeoutDoctor ? options.cwd : undefined;
    }
    spawn() {
      if (this.timeoutCwd) {
        if (childPid) writeFileSync(join(this.timeoutCwd, "child.pid"), childPid);
        return hangingChild();
      }
      return this.inner.spawn();
    }
  }
  return {
    Command: WrappedCommand as unknown as ExecHost["Command"],
    kill: baseHost.kill,
    cwd: baseHost.cwd,
  };
}

type ConformingHostOpts = {
  platform: "darwin-arm64" | "linux-x64" | "linux-arm64";
  extractedRoot?: string;
  doctorReceipt?: string;
  omitReceipt?: boolean;
  symlinkReceipt?: boolean;
  omitWtReceipt?: boolean;
  hangSleep?: boolean;
  timeoutChildPid?: string;
  stopChildPid?: string;
  omitHarnessFiles?: boolean;
  omitOpenCode?: boolean;
  claudePayload?: string;
  claudeSymlink?: boolean;
  codexPayload?: string;
  codexSymlink?: boolean;
  openCodeV1?: boolean;
  openCodePayload?: string;
  corruptOpenCode?: boolean;
  overrides?: Partial<{
    denoProbe: Reply;
    ver: Reply;
    usage: Reply;
    ceiling: Reply;
    netProbe: Reply;
    deniedSys: Reply;
    badCfg: Reply;
    policyRefusal: Reply;
    skillsVerifyOk: Reply;
    skillsSyncClaude: Reply;
    skillsSyncCodex: Reply;
    skillsSyncOpenCode: Reply;
    hook: Reply;
    doctor: Reply;
    wtDoctor: Reply;
    stoppedDoctor: Reply;
    gitInit: Reply;
    gitAdd: Reply;
    gitCommit: Reply;
    gitWorktreeAdd: Reply;
    gitRevParseHead: Reply;
    gitRevParsePath: Reply;
    otoolHv: Reply;
    otool: Reply;
    otoolL: Reply;
    codesignDv: Reply;
    codesignVerify: Reply;
    xattr: Reply;
    readelf: Reply;
    sleep: Reply;
  }>;
};

const DARWIN_OTOOL_L_OK =
  "/tmp/superman:\n\t/System/Library/Frameworks/CoreFoundation.framework/Versions/A/CoreFoundation (compatibility version 150.0.0)\n\t/usr/lib/libSystem.B.dylib (compatibility version 1.0.0)\n";
const LINUX_X64_READELF_OK = [
  "ELF Header:",
  "  Class:                             ELF64",
  "  Data:                              2's complement, little endian",
  "  Type:                              DYN (Position-Independent Executable file)",
  "  Machine:                           Advanced Micro Devices X86-64",
  "      [Requesting program interpreter: /lib64/ld-linux-x86-64.so.2]",
  "  GLIBC_2.17 GLIBC_2.27",
].join("\n");
const LINUX_ARM64_READELF_OK = [
  "ELF Header:",
  "  Class:                             ELF64",
  "  Data:                              2's complement, little endian",
  "  Type:                              DYN (Position-Independent Executable file)",
  "  Machine:                           AArch64",
  "      [Requesting program interpreter: /lib/ld-linux-aarch64.so.1]",
  "  GLIBC_2.17 GLIBC_2.27",
].join("\n");

function makeConformingResponderHost(options: ConformingHostOpts): { host: ExecHost; calls: Call[] } {
  const receiptPayload = options.doctorReceipt ?? makeValidReceiptJson();
  const ov = options.overrides ?? {};
  const skillsDir = options.extractedRoot ? join(options.extractedRoot, "skills") : join(REPO_ROOT, "skills");
  const expectedClaimDeny = `claim: ticket 99 is already being reclaimed or released by another worker (pid ${process.pid} on local)\n`;
  const resp = responderHost([
    [
      (c: Call) => c.program === "/usr/bin/env" && c.args.some((a: string) => a.endsWith("net-probe.ts")),
      ov.netProbe ?? { status: 1, stderr: 'error: NotCapable: Requires net access to "example.invalid"\n' },
    ],
    [
      (c: Call) => c.program === "/usr/bin/env" && c.args.includes("claim") && c.args.includes("--release"),
      ov.deniedSys ?? { status: 1, stderr: expectedClaimDeny },
    ],
    [
      (c: Call) => c.program === "/usr/bin/env" && c.args.includes("--version") && c.args.includes("--allow-ffi"),
      ov.ceiling ?? { status: 2, stderr: "usage: superman ...\n" },
    ],
    [
      (c: Call) =>
        c.program === "/usr/bin/env" &&
        c.args.includes("--version") &&
        !c.args.includes("run") &&
        c.args.some((a: string) => !a.includes("=") && a.endsWith("deno")),
      ov.denoProbe ?? { status: 0, stdout: "deno  2.9.9 (stable, release, aarch64-apple-darwin)\n" },
    ],
    [
      (c: Call) => c.program === "/usr/bin/env" && c.args.includes("--version") && !c.args.includes("run"),
      ov.ver ?? { status: 0, stdout: RELEASE_VERSION_LINE },
    ],
    [
      (c: Call) => c.program === "/usr/bin/env" && c.args.includes("--version") && c.args.includes("run"),
      ov.ver ?? { status: 0, stdout: RELEASE_VERSION_LINE },
    ],
    [
      (c: Call) => c.program === "/usr/bin/env" && c.args.includes("no-such-command"),
      ov.usage ?? { status: 2, stderr: "usage: superman ...\n" },
    ],
    [
      (c: Call) => c.program === "/usr/bin/env" && c.args.includes("doctor"),
      (c: Call) => {
        const cwd = c.cwd ?? "";
        if (existsSync(join(cwd, "schema", "config.v1.json"))) {
          if (!existsSync(join(cwd, "superman.config.json"))) return { status: 0, stdout: "missing cfg" };
          return ov.badCfg ?? { status: 2, stderr: "superman.config.json: /version: expected 1\n" };
        }
        if (cwd.endsWith("linked-wt")) {
          if (!options.omitReceipt && !options.omitWtReceipt) {
            const wtRec = join(cwd, ".wt-receipts");
            mkdirSync(wtRec, { recursive: true });
            writeFileSync(join(wtRec, "doctor-wt.json"), receiptPayload);
          }
          return ov.wtDoctor ?? { status: 1, stderr: "doctor: superman.lock.json: not found\n" };
        }
        if (cwd.endsWith("stop-probe")) {
          expect(readFileSync(join(cwd, "bin", "gh"), "utf8")).toContain('kill -TERM "$PPID"');
          expect(c.args).toContainEqual(expect.stringMatching(`^PATH=${join(cwd, "bin")}:.`));
          const { stopChildPid = "9999999\n" } = options;
          if (stopChildPid) writeFileSync(join(cwd, "child.pid"), stopChildPid);
          return ov.stoppedDoctor ?? { status: 143, stderr: "superman: stopped by SIGTERM\n" };
        }
        if (!options.omitReceipt) {
          const recDir = join(cwd, ".git", "superman", "receipts");
          mkdirSync(recDir, { recursive: true });
          writeFileSync(join(recDir, "a-ignore.txt"), "not json\n");
          if (options.symlinkReceipt) {
            const target = join(recDir, "real-target.txt");
            writeFileSync(target, receiptPayload);
            symlinkSync(target, join(recDir, "doctor-test.json"));
          } else {
            writeFileSync(join(recDir, "doctor-test.json"), receiptPayload);
          }
        }
        return ov.doctor ?? { status: 1, stderr: "doctor: trivy not found\ndoctor: superman.lock.json: not found\n" };
      },
    ],
    [
      (c: Call) => c.program === "/usr/bin/env" && c.args.includes("skills") && c.args.includes("sync"),
      (c: Call) => {
        const cwd = c.cwd ?? "";
        const harness = c.args[c.args.indexOf("--harness") + 1];
        if (!options.omitHarnessFiles) {
          if (harness === "claude") {
            mkdirSync(join(cwd, ".claude"), { recursive: true });
            const claudeFile = join(cwd, ".claude", "settings.json");
            if (options.claudeSymlink) {
              const target = join(cwd, ".claude", "target.json");
              writeFileSync(target, '{"enabledPlugins":{"superman@superman":true}}\n');
              symlinkSync(target, claudeFile);
            } else {
              writeFileSync(claudeFile, options.claudePayload ?? '{"enabledPlugins":{"superman@superman":true}}\n');
            }
          } else if (harness === "codex") {
            mkdirSync(join(cwd, ".codex"), { recursive: true });
            const codexFile = join(cwd, ".codex", "config.toml");
            if (options.codexSymlink) {
              const target = join(cwd, ".codex", "target.toml");
              writeFileSync(target, '[marketplaces.superman]\n[plugins."superman@superman"]\nenabled = true\n');
              symlinkSync(target, codexFile);
            } else {
              writeFileSync(
                codexFile,
                options.codexPayload ??
                  '[marketplaces.superman]\nsource_type = "git"\n\n[plugins."superman@superman"]\nenabled = true\n',
              );
            }
          } else if (harness === "opencode" && !options.omitOpenCode) {
            if (options.openCodePayload !== undefined) {
              writeFileSync(join(cwd, "opencode.json"), options.openCodePayload);
            } else if (options.corruptOpenCode) {
              writeFileSync(join(cwd, "opencode.json"), "{bad");
            } else if (options.openCodeV1) {
              writeFileSync(
                join(cwd, "opencode.json"),
                JSON.stringify({ skills: { paths: [join(cwd, "absent-dir"), skillsDir] } }),
              );
            } else {
              writeFileSync(join(cwd, "opencode.json"), JSON.stringify({ skills: [123, skillsDir] }));
            }
          }
        }
        if (harness === "claude") return ov.skillsSyncClaude ?? { status: 0, stdout: "skills sync: ok\n" };
        if (harness === "codex") return ov.skillsSyncCodex ?? { status: 0, stdout: "skills sync: ok\n" };
        return ov.skillsSyncOpenCode ?? { status: 0, stdout: "skills sync: ok\n" };
      },
    ],
    [
      (c: Call) => c.program === "/usr/bin/env" && c.args.includes("skills") && c.args.includes("verify"),
      (c: Call) => {
        const cwd = c.cwd ?? "";
        if (cwd.endsWith("sync-repo")) {
          return ov.skillsVerifyOk ?? { status: 0, stdout: "skills verify: ok (ci)\n" };
        }
        const cfgPath = join(cwd, "superman.config.json");
        if (existsSync(cfgPath)) {
          const cfg = JSON.parse(readFileSync(cfgPath, "utf8")) as {
            gates: {
              archgate: { strict: boolean };
              jscpd: { enabled: boolean };
              knip: { enabled: boolean };
              mutation: { enabled: boolean };
            };
          };
          expect(cfg.gates.archgate.strict).toBe(true);
          expect(cfg.gates.jscpd.enabled).toBe(true);
          expect(cfg.gates.knip.enabled).toBe(true);
          expect(cfg.gates.mutation.enabled).toBe(true);
        }
        return ov.policyRefusal ?? { status: 1, stderr: "skills verify: superman.lock.json not found\n" };
      },
    ],
    [
      (c: Call) => c.program === "/usr/bin/env" && c.args.includes("hook"),
      ov.hook ?? { status: 2, stderr: "hook pre-commit: missing runtime\n" },
    ],
    [(c: Call) => c.program === "git" && c.args.includes("worktree"), ov.gitWorktreeAdd ?? { status: 0, stdout: "" }],
    [
      (c: Call) => c.program === "git" && c.args.includes("--git-path"),
      ov.gitRevParsePath ?? { status: 0, stdout: ".wt-receipts\n" },
    ],
    [
      (c: Call) => c.program === "git" && c.args.includes("rev-parse") && c.args.includes("HEAD"),
      ov.gitRevParseHead ?? { status: 0, stdout: `${FAKE_POCOCK_SHA}\n` },
    ],
    [(c: Call) => c.program === "git" && c.args.includes("init"), ov.gitInit ?? { status: 0, stdout: "" }],
    [(c: Call) => c.program === "git" && c.args.includes("add"), ov.gitAdd ?? { status: 0, stdout: "" }],
    [(c: Call) => c.program === "git" && c.args.includes("commit"), ov.gitCommit ?? { status: 0, stdout: "" }],
    [
      (c: Call) => c.program === "otool" && c.args.includes("-hv"),
      ov.otoolHv ?? { status: 0, stdout: "Mach header\n  MH_MAGIC_64 ARM64 ALL 0x00 EXECUTE\n" },
    ],
    [
      (c: Call) => c.program === "otool" && c.args.includes("-L"),
      ov.otoolL ?? { status: 0, stdout: DARWIN_OTOOL_L_OK },
    ],
    [
      (c: Call) => c.program === "otool",
      ov.otool ?? { status: 0, stdout: "      cmd LC_BUILD_VERSION\n    minos 12.0\n      sdk 14.5\n" },
    ],
    [
      (c: Call) => c.program === "codesign" && c.args.includes("--verify"),
      ov.codesignVerify ?? { status: 0, stderr: "" },
    ],
    [(c: Call) => c.program === "codesign", ov.codesignDv ?? { status: 0, stderr: "Signature=adhoc\n" }],
    [(c: Call) => c.program === "xattr", ov.xattr ?? { status: 1, stderr: "No such xattr" }],
    [
      (c: Call) => c.program === "readelf",
      ov.readelf ?? {
        status: 0,
        stdout: options.platform === "linux-x64" ? LINUX_X64_READELF_OK : LINUX_ARM64_READELF_OK,
      },
    ],
  ]);
  return {
    host: withHangingTimeoutProbe(resp.host, options.hangSleep ?? true, options.timeoutChildPid),
    calls: resp.calls,
  };
}

type SharedConformanceFixtures = {
  policy: ReturnType<typeof loadReleasePolicy>;
  fakeBinaryPath: string;
  sourceBundleShipAdrRule: ReturnType<typeof assembleSourceBundle>;
  extractedSourceShipAdrRule: string;
  darwinPlatformBundleShipAdrRule: ReturnType<typeof assemblePlatformBundle>;
  extractedDarwinPlatformShipAdrRule: string;
  sourceBundleShip: ReturnType<typeof assembleSourceBundle>;
  extractedSourceShip: string;
  linuxPlatformBundleShip: ReturnType<typeof assemblePlatformBundle>;
  extractedLinuxPlatformShip: string;
  extractedDarwinPlatformShip: string;
};

let sharedFixtures: SharedConformanceFixtures | undefined;

function getSharedFixtures(): SharedConformanceFixtures {
  if (!sharedFixtures) throw new Error("shared conformance fixtures not initialized");
  return sharedFixtures;
}

prepareOnce(() => {
  const policy = loadReleasePolicy(REPO_ROOT);
  const fakeBinaryPath = join(makeSuiteTempDir("superman-shared-bin-"), "superman");
  writeFileSync(fakeBinaryPath, Buffer.from("fake-compiled-superman-binary\n"), { mode: 0o755 });

  const sourceBundleShipAdrRule = assembleSourceBundle({
    policy,
    version: RELEASE_VERSION,
    sourceRoot: REPO_ROOT,
    overlaySkills: ["ship", "adr-rule"],
  });
  const extractedSourceShipAdrRule = makeSuiteTempDir("superman-shared-src-ship-adr-");
  extractVerifiedTarGz(sourceBundleShipAdrRule.tarGz, extractedSourceShipAdrRule, {
    policy,
    kind: "source",
    overlaySkills: ["ship", "adr-rule"],
    expectedOverlayHashes: sourceBundleShipAdrRule.overlayHashes,
    expectedEmbeddedSchemaDigests: embeddedSchemaDigests(),
  });

  const darwinPlatformBundleShipAdrRule = assemblePlatformBundle({
    policy,
    version: RELEASE_VERSION,
    platform: "darwin-arm64",
    sourceRoot: REPO_ROOT,
    binaryPath: fakeBinaryPath,
    overlaySkills: ["ship", "adr-rule"],
    expectedEmbeddedSchemaDigests: embeddedSchemaDigests(),
  });
  const extractedDarwinPlatformShipAdrRule = makeSuiteTempDir("superman-shared-darwin-ship-adr-");
  extractVerifiedTarGz(darwinPlatformBundleShipAdrRule.tarGz, extractedDarwinPlatformShipAdrRule, {
    policy,
    kind: "platform",
    overlaySkills: ["ship", "adr-rule"],
    expectedOverlayHashes: darwinPlatformBundleShipAdrRule.overlayHashes,
    expectedEmbeddedSchemaDigests: embeddedSchemaDigests(),
  });

  const sourceBundleShip = assembleSourceBundle({
    policy,
    version: RELEASE_VERSION,
    sourceRoot: REPO_ROOT,
    overlaySkills: ["ship"],
  });
  const extractedSourceShip = makeSuiteTempDir("superman-shared-src-ship-");
  extractVerifiedTarGz(sourceBundleShip.tarGz, extractedSourceShip, {
    policy,
    kind: "source",
    overlaySkills: ["ship"],
  });

  const linuxPlatformBundleShip = assemblePlatformBundle({
    policy,
    version: RELEASE_VERSION,
    platform: "linux-x64",
    sourceRoot: REPO_ROOT,
    binaryPath: fakeBinaryPath,
    overlaySkills: ["ship"],
    expectedEmbeddedSchemaDigests: embeddedSchemaDigests(),
  });
  const extractedLinuxPlatformShip = makeSuiteTempDir("superman-shared-linux-ship-");
  extractVerifiedTarGz(linuxPlatformBundleShip.tarGz, extractedLinuxPlatformShip, {
    policy,
    kind: "platform",
    overlaySkills: ["ship"],
  });

  const darwinPlatformBundleShip = assemblePlatformBundle({
    policy,
    version: RELEASE_VERSION,
    platform: "darwin-arm64",
    sourceRoot: REPO_ROOT,
    binaryPath: fakeBinaryPath,
    overlaySkills: ["ship"],
    expectedEmbeddedSchemaDigests: embeddedSchemaDigests(),
  });
  const extractedDarwinPlatformShip = makeSuiteTempDir("superman-shared-darwin-ship-");
  extractVerifiedTarGz(darwinPlatformBundleShip.tarGz, extractedDarwinPlatformShip, {
    policy,
    kind: "platform",
    overlaySkills: ["ship"],
  });

  sharedFixtures = {
    policy,
    fakeBinaryPath,
    sourceBundleShipAdrRule,
    extractedSourceShipAdrRule,
    darwinPlatformBundleShipAdrRule,
    extractedDarwinPlatformShipAdrRule,
    sourceBundleShip,
    extractedSourceShip,
    linuxPlatformBundleShip,
    extractedLinuxPlatformShip,
    extractedDarwinPlatformShip,
  };
});

async function runDarwinShipConformance(opts: Partial<ConformingHostOpts> & { hostPlatform?: string } = {}) {
  const { policy, extractedDarwinPlatformShip: extracted } = getSharedFixtures();
  return runPublicCliConformance({
    policy,
    route: {
      kind: "binary",
      extractedRoot: extracted,
      binaryPath: join(extracted, "superman"),
      platform: "darwin-arm64",
    },
    overlaySkills: ["ship"],
    host: makeConformingResponderHost({ platform: "darwin-arm64", extractedRoot: extracted, ...opts }).host,
    hostPlatform: opts.hostPlatform ?? "darwin-arm64",
    timeoutProbeMs: 10,
  });
}

async function runControlledTimeoutCleanupCase(opts: {
  pidContent?: string | "symlink";
  result?: {
    status: number | null;
    signal: string | null;
    stdout: string;
    stderr: string;
    error?: { code: "ENOENT" | "ENOBUFS" | "ETIMEDOUT"; message: string };
  };
  probePid?: (pid: number) => void;
  killDescendant?: (pid: number) => void;
}) {
  const cwd = makeTempDir("superman-timeout-unit-");
  const checks: ConformanceCheckOutcome[] = [];
  const failures: string[] = [];
  let observedMode = 0;
  let observedPathEnv = "";
  const timeoutErr = await runTimeoutSignalCleanupCheck({
    unrelatedCwd: cwd,
    routeBasePath: "/custom/bin",
    timeoutProbeMs: 25,
    invokeWithTimeout: async (cliArgs, timeoutDir, extraEnv, timeoutMs) => {
      expect(cliArgs).toEqual(["doctor"]);
      expect(timeoutMs).toBe(25);
      expect(extraEnv.ARCHGATE_TELEMETRY).toBe("0");
      observedPathEnv = extraEnv.PATH ?? "";
      const ghPath = join(timeoutDir, "bin", "gh");
      observedMode = statSync(ghPath).mode & 0o777;
      const pidPath = join(timeoutDir, "child.pid");
      if (opts.pidContent === "symlink") {
        const target = join(timeoutDir, "real-pid");
        writeFileSync(target, "9999999\n");
        symlinkSync(target, pidPath);
      } else if (opts.pidContent !== undefined) {
        writeFileSync(pidPath, opts.pidContent);
      }
      return (
        opts.result ?? {
          status: null,
          signal: "SIGKILL",
          stdout: "",
          stderr: "",
          error: { code: "ETIMEDOUT", message: "spawn ETIMEDOUT" },
        }
      );
    },
    checks,
    failures,
    probePid: opts.probePid,
    killDescendant: opts.killDescendant,
  }).then(
    () => undefined,
    (error: unknown) => error,
  );
  expect(timeoutErr).toBeUndefined();
  return { check: checks[0], failures, observedMode, observedPathEnv, cwd };
}

test("runPublicCliConformance passes against an extracted source release from an unrelated cwd via neutralized env -i", async () => {
  const { policy, sourceBundleShipAdrRule: assembled } = getSharedFixtures();
  const extractedDir = makeTempDir("superman-extracted-source-");
  const verified = extractVerifiedTarGz(assembled.tarGz, extractedDir, {
    policy,
    kind: "source",
    overlaySkills: ["ship", "adr-rule"],
    expectedOverlayHashes: assembled.overlayHashes,
    expectedEmbeddedSchemaDigests: embeddedSchemaDigests(),
  });
  expect(verified.ok).toBe(true);
  expect(existsSync(join(extractedDir, "src", "main.ts"))).toBe(true);

  const responder = makeConformingResponderHost({
    platform: "darwin-arm64",
    extractedRoot: extractedDir,
    overrides: { hook: { status: 1, stderr: "hook failed\n" } },
  });
  const report = await runPublicCliConformance({
    policy,
    route: {
      kind: "source",
      extractedRoot: extractedDir,
      denoBin: "/opt/deno",
      expectedDenoVersion: policy.manifest.toolchain.deno.version,
      platform: "darwin-arm64",
      expectedEmbeddedSchemaDigests: embeddedSchemaDigests(),
    },
    overlaySkills: ["ship", "adr-rule"],
    expectedOverlayHashes: assembled.overlayHashes,
    host: responder.host,
    hostPlatform: "darwin-arm64",
    timeoutProbeMs: 10,
    callerEnv: {
      PATH: "/usr/bin:/bin",
      HOME: makeTempDir("superman-home-"),
      TMPDIR: makeTempDir("superman-tmp-"),
      DENO_V8_FLAGS: "--not-a-valid-v8-flag-must-be-neutralized",
      DENO_PERMISSION_BROKER_PATH: "/nonexistent/broker",
      NODE_OPTIONS: "--not-a-valid-node-option",
      DENORT_BIN: "/nonexistent/denort",
    },
  });

  expect(report.toolFailure, report.failures.join("\n")).toBe(false);
  expect(report.failures).toEqual([]);
  expect(report.unknowns).toEqual([]);
  expect(report.ok).toBe(true);
  expect(report.routeKind).toBe("source");
  expect(report.embeddedSchemaDigests).toEqual(embeddedSchemaDigests());
  expect(report.onDiskOverlayHashes).toEqual(assembled.overlayHashes);
  expect(report.checks.every((check: { status: string }) => check.status === "pass")).toBe(true);
  expect(report.checks.find((c: { id: string }) => c.id === "doctor-receipt-and-tools")?.detail).toContain(
    "receipt=valid",
  );
  const seenCwd = responder.calls.find((c: Call) => c.cwd)?.cwd;
  expect(seenCwd).toBeTruthy();
  expect(existsSync(seenCwd as string)).toBe(false);
  for (const call of responder.calls.filter((c: Call) => c.program === "/usr/bin/env")) {
    expect(call.args[0]).toBe("-i");
    expect(call.args.some((a: string) => a.startsWith("DENO_V8_FLAGS="))).toBe(false);
    expect(call.args.some((a: string) => a.startsWith("DENO_PERMISSION_BROKER_PATH="))).toBe(false);
    expect(call.args.some((a: string) => a.startsWith("NODE_OPTIONS="))).toBe(false);
    expect(call.args.some((a: string) => a.startsWith("DENORT_BIN="))).toBe(false);
  }
});

test("runPublicCliConformance rejects forbidden flags injected into sourceLaunch launchFlags or permissionFlags", async () => {
  const { policy, extractedSourceShipAdrRule: extractedDir } = getSharedFixtures();
  const responder = makeConformingResponderHost({
    platform: "darwin-arm64",
    extractedRoot: extractedDir,
    overrides: { hook: { status: 1, stderr: "hook failed\n" } },
  });
  const badLaunchFlagsPolicy = structuredClone(policy);
  badLaunchFlagsPolicy.manifest.sourceLaunch.launchFlags.push("--allow-ffi");
  await expect(
    runPublicCliConformance({
      policy: badLaunchFlagsPolicy,
      route: {
        kind: "source",
        extractedRoot: extractedDir,
        denoBin: "/opt/deno",
        expectedDenoVersion: "2.9.9",
        platform: "darwin-arm64",
      },
      overlaySkills: ["ship", "adr-rule"],
      host: responder.host,
      hostPlatform: "darwin-arm64",
    }),
  ).rejects.toThrow("forbidden flag rejected");

  const badPermFlagsPolicy = structuredClone(policy);
  badPermFlagsPolicy.manifest.sourceLaunch.permissionFlags.push("--allow-sys");
  await expect(
    runPublicCliConformance({
      policy: badPermFlagsPolicy,
      route: {
        kind: "source",
        extractedRoot: extractedDir,
        denoBin: "/opt/deno",
        expectedDenoVersion: "2.9.9",
        platform: "darwin-arm64",
      },
      overlaySkills: ["ship", "adr-rule"],
      host: responder.host,
      hostPlatform: "darwin-arm64",
    }),
  ).rejects.toThrow("forbidden flag rejected");
});

test("verifyEmbeddedSchemaParity and assemblePlatformBundle fail on mismatched embedded-vs-on-disk schema digests", () => {
  const { policy, fakeBinaryPath: fakeBinary, darwinPlatformBundleShipAdrRule: assembled } = getSharedFixtures();
  const extractedDir = makeTempDir("superman-extracted-platform-");
  extractVerifiedTarGz(assembled.tarGz, extractedDir, {
    policy,
    kind: "platform",
    overlaySkills: ["ship", "adr-rule"],
    expectedOverlayHashes: assembled.overlayHashes,
    expectedEmbeddedSchemaDigests: embeddedSchemaDigests(),
  });

  const configSchemaPath = join(extractedDir, "schema", "config.v1.json");
  const originalBytes = readFileSync(configSchemaPath);
  const tamperedBytes = Buffer.concat([originalBytes, Buffer.from(" ")]);
  writeFileSync(configSchemaPath, tamperedBytes);

  const parity = verifyEmbeddedSchemaParity(extractedDir, embeddedSchemaDigests());
  expect(parity.ok).toBe(false);
  expect(parity.issues.some((issue: string) => issue.includes("schema/config.v1.json"))).toBe(true);
  expect(parity.onDisk["schema/config.v1.json"]).toBe(sha256Hex(tamperedBytes));
  expect(parity.embedded["schema/config.v1.json"]).toBe(sha256Hex(originalBytes));

  expect(() =>
    assemblePlatformBundle({
      policy,
      version: RELEASE_VERSION,
      platform: "darwin-arm64",
      sourceRoot: REPO_ROOT,
      binaryPath: fakeBinary,
      overlaySkills: ["ship", "adr-rule"],
      expectedEmbeddedSchemaDigests: {
        ...embeddedSchemaDigests(),
        "schema/config.v1.json": "0".repeat(64),
      },
    }),
  ).toThrow(/embedded schema mismatch.*schema\/config\.v1\.json/iu);
});

test("runPublicCliConformance defaults omitted expectedEmbeddedSchemaDigests to embeddedSchemaDigests and fails on schema tampering", async () => {
  const { policy, darwinPlatformBundleShipAdrRule: assembled } = getSharedFixtures();
  const extractedDir = makeTempDir("superman-extracted-platform-");
  extractVerifiedTarGz(assembled.tarGz, extractedDir, {
    policy,
    kind: "platform",
    overlaySkills: ["ship", "adr-rule"],
    expectedOverlayHashes: assembled.overlayHashes,
    expectedEmbeddedSchemaDigests: embeddedSchemaDigests(),
  });

  const configSchemaPath = join(extractedDir, "schema", "config.v1.json");
  const originalBytes = readFileSync(configSchemaPath);
  writeFileSync(configSchemaPath, Buffer.concat([originalBytes, Buffer.from(" ")]));

  const omittedDigestReport = await runPublicCliConformance({
    policy,
    route: {
      kind: "binary",
      extractedRoot: extractedDir,
      binaryPath: join(extractedDir, "superman"),
      platform: "darwin-arm64",
    },
    overlaySkills: ["ship", "adr-rule"],
    host: makeConformingResponderHost({ platform: "darwin-arm64", extractedRoot: extractedDir }).host,
    hostPlatform: "darwin-arm64",
    timeoutProbeMs: 10,
  });
  expect(omittedDigestReport.ok).toBe(false);
  expect(omittedDigestReport.failures.some((f: string) => f.includes("extracted-tree-and-schema-parity"))).toBe(true);
});

test("runPublicCliConformance passes against an extracted compiled platform binary while filtering deno directories and SUPERMAN_DENO_BIN from PATH", async () => {
  const {
    policy,
    darwinPlatformBundleShipAdrRule: assembled,
    extractedDarwinPlatformShipAdrRule: extracted,
  } = getSharedFixtures();
  const denoDir = makeTempDir("superman-fake-deno-dir-");
  writeFileSync(join(denoDir, "deno"), "fake");
  const responder = makeConformingResponderHost({
    platform: "darwin-arm64",
    extractedRoot: extracted,
    openCodeV1: true,
  });
  const report = await runPublicCliConformance({
    policy,
    route: {
      kind: "binary",
      extractedRoot: extracted,
      binaryPath: join(extracted, "superman"),
      platform: "darwin-arm64",
      expectedEmbeddedSchemaDigests: embeddedSchemaDigests(),
    },
    overlaySkills: ["ship", "adr-rule"],
    expectedOverlayHashes: assembled.overlayHashes,
    host: responder.host,
    hostPlatform: "darwin-arm64",
    timeoutProbeMs: 10,
    callerEnv: {
      PATH: `${denoDir}::/custom/safe-bin`,
      SUPERMAN_DENO_BIN: join(denoDir, "deno"),
      HOME: makeTempDir("superman-h-"),
      TMPDIR: makeTempDir("superman-t-"),
    },
  });

  expect(report.ok, report.failures.join("\n")).toBe(true);
  expect(report.toolFailure).toBe(false);
  expect(report.nativeHostVerified).toBe(true);
  expect(report.binaryInspection?.minimumOsVerified).toBe(true);
  expect(report.checks.find((c: { id: string }) => c.id === "binary-present")?.detail).toContain(
    "standalone binary at",
  );
  expect(report.checks.find((c: { id: string }) => c.id === "harness-on-disk-canonical-assets")?.detail).toContain(
    resolve(extracted),
  );
  const envCalls = responder.calls.filter((c: Call) => c.program === "/usr/bin/env");
  expect(envCalls.length).toBeGreaterThanOrEqual(11);
  for (const call of envCalls) {
    const pathArg = call.args.find((arg: string) => arg.startsWith("PATH="));
    if (call.cwd?.endsWith("timeout-probe") || call.cwd?.endsWith("stop-probe")) {
      expect(pathArg).toBe(`PATH=${join(call.cwd, "bin")}:/custom/safe-bin`);
    } else {
      expect(pathArg).toBe("PATH=/custom/safe-bin");
    }
    expect(pathArg).not.toContain(denoDir);
    expect(call.args.some((arg: string) => arg.startsWith("SUPERMAN_DENO_BIN="))).toBe(false);
  }
  const gitCall = responder.calls.find((c: Call) => c.program === "git");
  expect(gitCall?.env?.PATH).toBe(`${denoDir}::/custom/safe-bin`);
});

test("runPublicCliConformance fails harness-on-disk-canonical-assets when the standalone binary is relocated outside extractedRoot", async () => {
  const { policy, extractedDarwinPlatformShipAdrRule: extracted } = getSharedFixtures();
  const lonelyDir = makeTempDir("superman-lonely-bin-");
  const lonelyBin = join(lonelyDir, "superman");
  writeFileSync(lonelyBin, "bin", { mode: 0o755 });
  mkdirSync(join(lonelyDir, "skills", "ship"), { recursive: true });
  mkdirSync(join(lonelyDir, "skills", "adr-rule"), { recursive: true });
  writeFileSync(join(lonelyDir, "skills", "ship", "SKILL.md"), "# ship\n");
  writeFileSync(join(lonelyDir, "skills", "adr-rule", "SKILL.md"), "# adr-rule\n");
  const lonelyReport = await runPublicCliConformance({
    policy,
    route: {
      kind: "binary",
      extractedRoot: extracted,
      binaryPath: lonelyBin,
      platform: "darwin-arm64",
    },
    overlaySkills: ["ship", "adr-rule"],
    host: makeConformingResponderHost({ platform: "darwin-arm64", extractedRoot: extracted }).host,
    hostPlatform: "darwin-arm64",
    timeoutProbeMs: 10,
  });
  expect(lonelyReport.ok).toBe(false);
  expect(lonelyReport.failures.some((f: string) => f.includes("harness-on-disk-canonical-assets"))).toBe(true);
});

test("runPublicCliConformance classifies a missing Deno binary as runtime-provisioned tool-failure", async () => {
  const { policy, extractedSourceShip: extractedSrc } = getSharedFixtures();
  const missingDeno = responderHost([[(c: Call) => c.args.includes("--version"), { throwNotFound: true }]]);
  const missingSrcReport = await runPublicCliConformance({
    policy,
    route: {
      kind: "source",
      extractedRoot: extractedSrc,
      denoBin: "/absent/deno",
      expectedDenoVersion: "2.9.9",
      platform: "linux-x64",
    },
    overlaySkills: ["ship"],
    host: missingDeno.host,
    hostPlatform: "darwin-arm64",
  });
  expect(missingSrcReport.ok).toBe(false);
  expect(missingSrcReport.toolFailure).toBe(true);
  const missingRuntimeCheck = missingSrcReport.checks.find((c: { id: string }) => c.id === "runtime-provisioned");
  expect(missingRuntimeCheck?.status).toBe("tool-failure");
  expect(missingRuntimeCheck?.detail).toContain("ENOENT");
});

test("runPublicCliConformance classifies Deno version probe non-zero exit, prefixed output, and wrong version as tool-failure", async () => {
  const { policy, extractedSourceShip: extractedSrc } = getSharedFixtures();
  for (const [label, reply, expectedDetail] of [
    ["non-zero", { status: 1, stdout: "deno 2.9.9\n" }, "(2.9.9)"],
    ["prefixed", { status: 0, stdout: "prefix deno 2.9.9\n" }, "(exit 0)"],
    ["wrong version", { status: 0, stdout: "deno 2.9.7\n" }, "(2.9.7)"],
  ] as const) {
    const r = await runPublicCliConformance({
      policy,
      route: {
        kind: "source",
        extractedRoot: extractedSrc,
        denoBin: "/opt/deno",
        expectedDenoVersion: "2.9.9",
        platform: "darwin-arm64",
      },
      overlaySkills: ["ship"],
      host: responderHost([[(c: Call) => c.args.includes("--version"), reply]]).host,
      hostPlatform: "darwin-arm64",
    });
    expect(r.toolFailure, label).toBe(true);
    expect(r.checks.find((c: { id: string }) => c.id === "runtime-provisioned")?.detail, label).toContain(
      expectedDetail,
    );
  }
});

test("runPublicCliConformance accepts source net-probe PermissionDenied on stdout and fails on exit 0, other errors, or spawn errors", async () => {
  const { policy, extractedSourceShip: extractedSrc } = getSharedFixtures();
  const srcStdoutDenied = await runPublicCliConformance({
    policy,
    route: {
      kind: "source",
      extractedRoot: extractedSrc,
      denoBin: "/opt/deno",
      expectedDenoVersion: "2.9.9",
      platform: "darwin-arm64",
    },
    overlaySkills: ["ship"],
    host: makeConformingResponderHost({
      platform: "darwin-arm64",
      extractedRoot: extractedSrc,
      overrides: { netProbe: { status: 1, stdout: "PermissionDenied\n" } },
    }).host,
    hostPlatform: "darwin-arm64",
    timeoutProbeMs: 10,
  });
  expect(srcStdoutDenied.ok, srcStdoutDenied.failures.join("\n")).toBe(true);

  const srcNetNotDenied = await runPublicCliConformance({
    policy,
    route: {
      kind: "source",
      extractedRoot: extractedSrc,
      denoBin: "/opt/deno",
      expectedDenoVersion: "2.9.9",
      platform: "darwin-arm64",
    },
    overlaySkills: ["ship"],
    host: makeConformingResponderHost({
      platform: "darwin-arm64",
      extractedRoot: extractedSrc,
      overrides: { netProbe: { status: 0, stderr: "NotCapable" } },
    }).host,
    hostPlatform: "darwin-arm64",
    timeoutProbeMs: 10,
  });
  expect(srcNetNotDenied.ok).toBe(false);
  expect(srcNetNotDenied.failures.some((f: string) => f.includes("noninteractive-permission-denial"))).toBe(true);

  const srcNetOtherErr = await runPublicCliConformance({
    policy,
    route: {
      kind: "source",
      extractedRoot: extractedSrc,
      denoBin: "/opt/deno",
      expectedDenoVersion: "2.9.9",
      platform: "darwin-arm64",
    },
    overlaySkills: ["ship"],
    host: makeConformingResponderHost({
      platform: "darwin-arm64",
      extractedRoot: extractedSrc,
      overrides: { netProbe: { status: 1, stderr: "  other failure  \n" } },
    }).host,
    hostPlatform: "darwin-arm64",
    timeoutProbeMs: 10,
  });
  expect(srcNetOtherErr.ok).toBe(false);
  expect(srcNetOtherErr.checks.find((c: { id: string }) => c.id === "noninteractive-permission-denial")?.detail).toBe(
    'exit=1 stderr="other failure"',
  );

  const srcNetSpawnErr = await runPublicCliConformance({
    policy,
    route: {
      kind: "source",
      extractedRoot: extractedSrc,
      denoBin: "/opt/deno",
      expectedDenoVersion: "2.9.9",
      platform: "darwin-arm64",
    },
    overlaySkills: ["ship"],
    host: makeConformingResponderHost({
      platform: "darwin-arm64",
      extractedRoot: extractedSrc,
      overrides: { netProbe: { throwNotFound: true } },
    }).host,
    hostPlatform: "darwin-arm64",
    timeoutProbeMs: 10,
  });
  expect(srcNetSpawnErr.ok).toBe(false);
  expect(srcNetSpawnErr.failures.some((f: string) => f.includes("noninteractive-permission-denial"))).toBe(true);
});

test("runPublicCliConformance classifies a missing compiled platform binary as binary-present tool-failure", async () => {
  const { policy, linuxPlatformBundleShip: platBundle } = getSharedFixtures();
  const extractedPlat = makeTempDir("superman-ext-plat-miss-");
  extractVerifiedTarGz(platBundle.tarGz, extractedPlat, { policy, kind: "platform", overlaySkills: ["ship"] });
  rmSync(join(extractedPlat, "superman"));
  const missingBinReport = await runPublicCliConformance({
    policy,
    route: {
      kind: "binary",
      extractedRoot: extractedPlat,
      binaryPath: join(extractedPlat, "superman"),
      platform: "linux-x64",
    },
    overlaySkills: ["ship"],
    host: responderHost([]).host,
    hostPlatform: "linux-x64",
  });
  expect(missingBinReport.toolFailure).toBe(true);
  expect(missingBinReport.ok).toBe(false);
  expect(missingBinReport.checks.find((c: { id: string }) => c.id === "binary-present")?.detail).toContain(
    "standalone binary unavailable:",
  );
});

test("runPublicCliConformance reports missing on-disk skills, non-native source host unknowns, git init failure, and default fallback PATH", async () => {
  const { policy, sourceBundleShip: srcBundle } = getSharedFixtures();
  const extractedSrc = makeTempDir("superman-ext-src-fail-");
  extractVerifiedTarGz(srcBundle.tarGz, extractedSrc, { policy, kind: "source", overlaySkills: ["ship"] });
  rmSync(join(extractedSrc, "skills"), { recursive: true, force: true });
  const nonNativeHost = responderHost([
    [(c: Call) => c.args.includes("--version") && !c.args.includes("run"), { status: 0, stdout: "deno 2.9.9\n" }],
    [(c: Call) => c.args.includes("--version") && c.args.includes("run"), { throwNotFound: true }],
    [(c: Call) => c.program === "git", { status: 1, stderr: "git failed" }],
    [(c: Call) => c.program === "/usr/bin/env", { status: 0, stdout: "" }],
  ]);
  const brokenSrc = await runPublicCliConformance({
    policy,
    route: {
      kind: "source",
      extractedRoot: extractedSrc,
      denoBin: "deno",
      expectedDenoVersion: "2.9.9",
      platform: "linux-arm64",
    },
    overlaySkills: ["ship"],
    host: nonNativeHost.host,
    hostPlatform: "darwin-arm64",
    timeoutProbeMs: 10,
    callerEnv: { PATH: undefined },
  });
  expect(brokenSrc.ok).toBe(false);
  expect(brokenSrc.toolFailure).toBe(true);
  expect(brokenSrc.unknowns.some((u: string) => u.includes("not native linux-arm64"))).toBe(true);
  expect(brokenSrc.failures.some((f: string) => f.includes("harness-on-disk-canonical-assets"))).toBe(true);
  expect(brokenSrc.failures.some((f: string) => f.includes("linked-worktree-behavior"))).toBe(true);
  expect(brokenSrc.failures.some((f: string) => f.includes("all-three-harnesses-cli-sync"))).toBe(true);
  expect(brokenSrc.failures.some((f: string) => f.includes("timeout-signal-cleanup"))).toBe(true);
  expect(nonNativeHost.calls.find((c: Call) => c.program === "git")?.env?.PATH).toBe("/usr/bin:/bin");
  const brokenTimeoutCall = nonNativeHost.calls.find(
    (c: Call) => c.program === "/usr/bin/env" && c.args.includes("doctor") && Boolean(c.cwd?.endsWith("timeout-probe")),
  );
  expect(brokenTimeoutCall?.args.find((a: string) => a.startsWith("PATH="))).toBe(
    `PATH=${join(brokenTimeoutCall?.cwd ?? "", "bin")}:/usr/bin:/bin`,
  );
});

test("runPublicCliConformance fails doctor-receipt-and-tools on corrupt or schema-invalid receipt JSON", async () => {
  const { policy, extractedLinuxPlatformShip: extractedPlat2 } = getSharedFixtures();
  const badJsonReport = await runPublicCliConformance({
    policy,
    route: {
      kind: "binary",
      extractedRoot: extractedPlat2,
      binaryPath: join(extractedPlat2, "superman"),
      platform: "linux-x64",
    },
    overlaySkills: ["ship"],
    host: makeConformingResponderHost({
      platform: "linux-x64",
      extractedRoot: extractedPlat2,
      doctorReceipt: "{invalid",
    }).host,
    hostPlatform: "linux-x64",
    timeoutProbeMs: 10,
    callerEnv: {},
  });
  expect(badJsonReport.ok).toBe(false);
  expect(badJsonReport.checks.find((c: { id: string }) => c.id === "doctor-receipt-and-tools")?.status).toBe("fail");

  const badSchemaReport = await runPublicCliConformance({
    policy,
    route: {
      kind: "binary",
      extractedRoot: extractedPlat2,
      binaryPath: join(extractedPlat2, "superman"),
      platform: "linux-x64",
    },
    overlaySkills: ["ship"],
    host: makeConformingResponderHost({
      platform: "linux-x64",
      extractedRoot: extractedPlat2,
      doctorReceipt: '{"schema":"wrong"}\n',
    }).host,
    hostPlatform: "linux-x64",
    timeoutProbeMs: 10,
    callerEnv: { PATH: "/only-deno-dir" },
  });
  expect(badSchemaReport.ok).toBe(false);
  expect(badSchemaReport.checks.find((c: { id: string }) => c.id === "doctor-receipt-and-tools")?.detail).toContain(
    "/schema:expected",
  );
});

test("runPublicCliConformance passes with doctor exit 2, padded git --git-path output, and compact codex enabled=true", async () => {
  expect(
    (
      await runDarwinShipConformance({
        codexPayload: '[marketplaces.superman]\n[plugins."superman@superman"]\nenabled=true\n',
        overrides: {
          doctor: { status: 2, stderr: "doctor: trivy missing\n" },
          gitRevParsePath: { status: 0, stdout: "  .wt-receipts  \n" },
        },
      })
    ).ok,
  ).toBe(true);
});

test("runPublicCliConformance fails linked-worktree-behavior when the worktree omits its own receipt even if git-path falls back", async () => {
  const staleWtWhitespace = await runDarwinShipConformance({
    omitWtReceipt: true,
    overrides: { gitRevParsePath: { status: 0, stdout: "   \n" } },
  });
  expect(staleWtWhitespace.ok).toBe(false);
  expect(staleWtWhitespace.checks.find((c: { id: string }) => c.id === "linked-worktree-behavior")?.detail).toContain(
    "no new receipt written",
  );
  const staleWtNonZero = await runDarwinShipConformance({
    omitWtReceipt: true,
    overrides: { gitRevParsePath: { status: 1, stdout: ".wt-receipts\n" } },
  });
  expect(staleWtNonZero.ok).toBe(false);
  expect(staleWtNonZero.checks.find((c: { id: string }) => c.id === "linked-worktree-behavior")?.detail).toContain(
    "no new receipt written",
  );
});

test("runPublicCliConformance short-circuits downstream git subcommands when git init, add, or commit fails", async () => {
  const { policy, extractedDarwinPlatformShip: extracted } = getSharedFixtures();
  const gitInitFailHost = makeConformingResponderHost({
    platform: "darwin-arm64",
    extractedRoot: extracted,
    overrides: { gitInit: { status: 1, stderr: "init err" } },
  });
  await runPublicCliConformance({
    policy,
    route: {
      kind: "binary",
      extractedRoot: extracted,
      binaryPath: join(extracted, "superman"),
      platform: "darwin-arm64",
    },
    overlaySkills: ["ship"],
    host: gitInitFailHost.host,
    hostPlatform: "darwin-arm64",
    timeoutProbeMs: 10,
  });
  expect(gitInitFailHost.calls.some((c: Call) => c.program === "git" && c.args.includes("add"))).toBe(false);
  expect(gitInitFailHost.calls.some((c: Call) => c.program === "git" && c.args.includes("commit"))).toBe(false);
  expect(gitInitFailHost.calls.some((c: Call) => c.program === "git" && c.args.includes("worktree"))).toBe(false);

  const gitAddFailHost = makeConformingResponderHost({
    platform: "darwin-arm64",
    extractedRoot: extracted,
    overrides: { gitAdd: { status: 1, stderr: "add err" } },
  });
  await runPublicCliConformance({
    policy,
    route: {
      kind: "binary",
      extractedRoot: extracted,
      binaryPath: join(extracted, "superman"),
      platform: "darwin-arm64",
    },
    overlaySkills: ["ship"],
    host: gitAddFailHost.host,
    hostPlatform: "darwin-arm64",
    timeoutProbeMs: 10,
  });
  expect(
    gitAddFailHost.calls.some(
      (c: Call) => c.program === "git" && c.args.includes("commit") && c.args.includes("pocock"),
    ),
  ).toBe(false);

  const gitCommitFailHost = makeConformingResponderHost({
    platform: "darwin-arm64",
    extractedRoot: extracted,
    overrides: { gitCommit: { status: 1, stderr: "commit err" } },
  });
  await runPublicCliConformance({
    policy,
    route: {
      kind: "binary",
      extractedRoot: extracted,
      binaryPath: join(extracted, "superman"),
      platform: "darwin-arm64",
    },
    overlaySkills: ["ship"],
    host: gitCommitFailHost.host,
    hostPlatform: "darwin-arm64",
    timeoutProbeMs: 10,
  });
  expect(gitCommitFailHost.calls.some((c: Call) => c.program === "git" && c.args.includes("worktree"))).toBe(false);
  expect(
    gitCommitFailHost.calls.some(
      (c: Call) => c.program === "git" && c.args.includes("rev-parse") && c.args.includes("HEAD"),
    ),
  ).toBe(false);
});

test("runPublicCliConformance catches every individual CLI check, worktree, harness, timeout, and binary metadata violation", async () => {
  const { extractedDarwinPlatformShip: extracted } = getSharedFixtures();
  const negativeCases: Array<[string, Partial<ConformingHostOpts>, string, string?]> = [
    ["ver status 1", { overrides: { ver: { status: 1, stdout: RELEASE_VERSION_LINE } } }, "argv-version-exit-0"],
    ["ver bad stdout", { overrides: { ver: { status: 0, stdout: "wrong\n" } } }, "argv-version-exit-0"],
    [
      "ver non-empty stderr",
      { overrides: { ver: { status: 0, stdout: RELEASE_VERSION_LINE, stderr: "warn" } } },
      "argv-version-exit-0",
    ],
    ["usage status 0", { overrides: { usage: { status: 0, stderr: "usage: superman \n" } } }, "argv-usage-exit-2"],
    [
      "usage stdout non-empty",
      { overrides: { usage: { status: 2, stdout: "noise", stderr: "usage: superman \n" } } },
      "argv-usage-exit-2",
    ],
    [
      "usage bad stderr trimmed",
      { overrides: { usage: { status: 2, stderr: "  bad usage  \n" } } },
      "argv-usage-exit-2",
      'stderr="bad usage"',
    ],
    [
      "ceiling status 0",
      { overrides: { ceiling: { status: 0, stderr: "usage: superman \n" } } },
      "fixed-capability-ceiling",
    ],
    ["ceiling bad stderr", { overrides: { ceiling: { status: 2, stderr: "allowed" } } }, "fixed-capability-ceiling"],
    [
      "ceiling non-empty stdout",
      { overrides: { ceiling: { status: 2, stdout: "noise", stderr: "usage: superman \n" } } },
      "fixed-capability-ceiling",
    ],
    [
      "deniedSys status 0",
      {
        overrides: {
          deniedSys: {
            status: 0,
            stderr: `claim: ticket 99 is already being reclaimed or released by another worker (pid ${process.pid} on local)\n`,
          },
        },
      },
      "noninteractive-permission-denial",
    ],
    [
      "deniedSys non-empty stdout",
      {
        overrides: {
          deniedSys: {
            status: 1,
            stdout: "noise",
            stderr: `claim: ticket 99 is already being reclaimed or released by another worker (pid ${process.pid} on local)\n`,
          },
        },
      },
      "noninteractive-permission-denial",
    ],
    [
      "deniedSys leaked allow-sys cannot prove stale",
      {
        overrides: {
          deniedSys: {
            status: 1,
            stderr:
              "  claim: ticket 99 reclaim lock cannot be proven stale (pid 1 on local since 2026-01-01T00:00:00.000Z)  \n",
          },
        },
      },
      "noninteractive-permission-denial",
      'stderr="claim: ticket 99 reclaim lock cannot be proven stale',
    ],
    [
      "badCfg status 0",
      { overrides: { badCfg: { status: 0, stderr: "superman.config.json: /version: expected 1\n" } } },
      "cwd-independent-schema-validation",
    ],
    [
      "badCfg non-empty stdout",
      { overrides: { badCfg: { status: 2, stdout: "noise", stderr: "superman.config.json: /version: expected 1\n" } } },
      "cwd-independent-schema-validation",
    ],
    [
      "badCfg generic error without schema diagnostic",
      { overrides: { badCfg: { status: 2, stderr: "superman.config.json: unreadable\n" } } },
      "cwd-independent-schema-validation",
    ],
    [
      "badCfg missing filename trimmed",
      { overrides: { badCfg: { status: 2, stderr: "  other error  \n" } } },
      "cwd-independent-schema-validation",
      'stderr="other error"',
    ],
    [
      "badCfg poisoned cwd schema",
      { overrides: { badCfg: { status: 2, stderr: "superman.config.json: /version: expected 1 expected null" } } },
      "cwd-independent-schema-validation",
    ],
    [
      "policyRefusal status 0",
      { overrides: { policyRefusal: { status: 0, stderr: "superman.lock.json not found" } } },
      "argv-policy-refusal-exit-1",
    ],
    [
      "policyRefusal non-empty stdout",
      { overrides: { policyRefusal: { status: 1, stdout: "noise", stderr: "superman.lock.json not found" } } },
      "argv-policy-refusal-exit-1",
    ],
    [
      "policyRefusal wrong stderr trimmed",
      { overrides: { policyRefusal: { status: 1, stderr: "  different msg  \n" } } },
      "argv-policy-refusal-exit-1",
      'stderr="different msg"',
    ],
    ["hook exit 0", { overrides: { hook: { status: 0 } } }, "controlled-hook-requires-deno"],
    [
      "hook usage error rejected",
      { overrides: { hook: { status: 2, stderr: "usage: superman --version\n" } } },
      "controlled-hook-requires-deno",
    ],
    [
      "hook empty stderr rejected",
      { overrides: { hook: { status: 1, stderr: "   \n" } } },
      "controlled-hook-requires-deno",
    ],
    [
      "hook non-empty stdout rejected",
      { overrides: { hook: { status: 1, stdout: "noise", stderr: "hook failed\n" } } },
      "controlled-hook-requires-deno",
    ],
    [
      "hook ENOBUFS with exit 1",
      { overrides: { hook: { status: 1, stdout: "x".repeat(1024 * 1024 + 64) } } },
      "controlled-hook-requires-deno",
    ],
    [
      "hook exit 0 with non-empty stderr fails status check",
      { overrides: { hook: { status: 0, stdout: "", stderr: "unexpected ok\n" } } },
      "controlled-hook-requires-deno",
    ],
    [
      "doctor receipt wrong kind",
      {
        doctorReceipt: JSON.stringify({
          schema: "superman.receipt/1",
          kind: "merge-ready",
          results: [{ gate: "config", status: "pass" }],
          verdict: "pass",
          startedAt: "2026-12-08T00:00:00.000Z",
          durationMs: 1,
        }),
      },
      "doctor-receipt-and-tools",
      "unexpected receipt kind: merge-ready",
    ],
    [
      "doctor receipt symlink rejected",
      { symlinkReceipt: true },
      "doctor-receipt-and-tools",
      "receipt is not a regular file",
    ],
    [
      "harnesses sync claude missing superman plugin",
      { claudePayload: '{"enabledPlugins":{}}\n' },
      "all-three-harnesses-cli-sync",
    ],
    ["harnesses sync claude non-object JSON", { claudePayload: "null\n" }, "all-three-harnesses-cli-sync"],
    [
      "harnesses sync claude superman plugin disabled",
      { claudePayload: '{"enabledPlugins":{"superman@superman":false}}\n' },
      "all-three-harnesses-cli-sync",
    ],
    [
      "harnesses sync claude unrelated plugin enabled",
      { claudePayload: '{"enabledPlugins":{"other@other":true}}\n' },
      "all-three-harnesses-cli-sync",
    ],
    ["harnesses sync claude symlink rejected", { claudeSymlink: true }, "all-three-harnesses-cli-sync"],
    ["harnesses sync claude corrupt JSON", { claudePayload: "{bad" }, "all-three-harnesses-cli-sync"],
    [
      "harnesses sync codex missing superman plugin section",
      { codexPayload: "[marketplaces.superman]\nenabled = true\n" },
      "all-three-harnesses-cli-sync",
    ],
    [
      "harnesses sync codex missing marketplaces section",
      { codexPayload: '[plugins."superman@superman"]\nenabled = true\n' },
      "all-three-harnesses-cli-sync",
    ],
    [
      "harnesses sync codex missing enabled=true",
      { codexPayload: '[marketplaces.superman]\n[plugins."superman@superman"]\nenabled = false\n' },
      "all-three-harnesses-cli-sync",
    ],
    ["harnesses sync codex symlink rejected", { codexSymlink: true }, "all-three-harnesses-cli-sync"],
    [
      "darwin otool -L host homebrew linkage fails",
      {
        overrides: {
          otoolL: {
            status: 0,
            stdout: "/tmp/superman:\n\t/opt/homebrew/opt/sqlite/lib/libsqlite3.dylib (compatibility version 9.0.0)\n",
          },
        },
      },
      "platform-binary-metadata",
      "non-system dynamic library",
    ],
    ["doctor exit 0", { overrides: { doctor: { status: 0, stderr: "doctor: trivy ok" } } }, "doctor-receipt-and-tools"],
    [
      "doctor missing prefix",
      { overrides: { doctor: { status: 1, stderr: "trivy failure" } } },
      "doctor-receipt-and-tools",
    ],
    [
      "doctor missing trivy evidence",
      { overrides: { doctor: { status: 1, stderr: "doctor: other" } } },
      "doctor-receipt-and-tools",
    ],
    ["doctor missing receipt file", { omitReceipt: true }, "doctor-receipt-and-tools", "receipts=0"],
    [
      "doctor git commit failed",
      { overrides: { gitCommit: { status: 1 } } },
      "doctor-receipt-and-tools",
      "gitCommit=1",
    ],
    [
      "worktree add fails trimmed",
      { overrides: { gitWorktreeAdd: { status: 1, stderr: "  wt err  \n" } } },
      "linked-worktree-behavior",
      "git worktree add failed: wt err",
    ],
    [
      "worktree missing receipt in --git-path dir fails",
      { omitWtReceipt: true, overrides: { gitRevParsePath: { status: 0, stdout: ".wt-receipts\n" } } },
      "linked-worktree-behavior",
    ],
    [
      "worktree doctor exit 0",
      { overrides: { wtDoctor: { status: 0, stderr: "doctor: ok" } } },
      "linked-worktree-behavior",
    ],
    [
      "worktree doctor missing prefix",
      { overrides: { wtDoctor: { status: 1, stderr: "no prefix" } } },
      "linked-worktree-behavior",
    ],
    [
      "harnesses sync bad pocock sha",
      { overrides: { gitRevParseHead: { status: 0, stdout: "short\n" } } },
      "all-three-harnesses-cli-sync",
    ],
    [
      "harnesses sync pocock rev-parse non-zero with valid sha",
      { overrides: { gitRevParseHead: { status: 1, stdout: `${FAKE_POCOCK_SHA}\n` } } },
      "all-three-harnesses-cli-sync",
    ],
    [
      "harnesses sync pocock sha with prefix",
      { overrides: { gitRevParseHead: { status: 0, stdout: `x${FAKE_POCOCK_SHA}\n` } } },
      "all-three-harnesses-cli-sync",
    ],
    [
      "harnesses sync pocock sha with suffix",
      { overrides: { gitRevParseHead: { status: 0, stdout: `${FAKE_POCOCK_SHA}x\n` } } },
      "all-three-harnesses-cli-sync",
    ],
    ["harnesses sync missing files", { omitHarnessFiles: true }, "all-three-harnesses-cli-sync"],
    ["harnesses sync missing opencode.json only", { omitOpenCode: true }, "all-three-harnesses-cli-sync"],
    ["harnesses sync corrupt opencode.json", { corruptOpenCode: true }, "all-three-harnesses-cli-sync"],
    [
      "harnesses sync opencode.json non-string skills entry only",
      { openCodePayload: JSON.stringify({ skills: [123] }) },
      "all-three-harnesses-cli-sync",
    ],
    [
      "harnesses sync opencode.json skills null",
      { openCodePayload: JSON.stringify({ skills: null }) },
      "all-three-harnesses-cli-sync",
    ],
    [
      "harnesses sync opencode.json skills string",
      { openCodePayload: JSON.stringify({ skills: "bad" }) },
      "all-three-harnesses-cli-sync",
    ],
    [
      "harnesses sync opencode.json skills paths non-array",
      { openCodePayload: JSON.stringify({ skills: { paths: "bad" } }) },
      "all-three-harnesses-cli-sync",
    ],
    [
      "harnesses sync opencode.json wrong existing skills dir",
      { openCodePayload: JSON.stringify({ skills: [extracted] }) },
      "all-three-harnesses-cli-sync",
    ],
    [
      "harnesses sync opencode.json nonexistent skills dir",
      { openCodePayload: JSON.stringify({ skills: [join(extracted, "does-not-exist")] }) },
      "all-three-harnesses-cli-sync",
    ],
    ["harnesses sync claude fail", { overrides: { skillsSyncClaude: { status: 1 } } }, "all-three-harnesses-cli-sync"],
    ["harnesses sync codex fail", { overrides: { skillsSyncCodex: { status: 1 } } }, "all-three-harnesses-cli-sync"],
    [
      "harnesses sync opencode fail",
      { overrides: { skillsSyncOpenCode: { status: 1 } } },
      "all-three-harnesses-cli-sync",
    ],
    ["harnesses verify fail", { overrides: { skillsVerifyOk: { status: 1 } } }, "all-three-harnesses-cli-sync"],
    ["timeout probe does not time out", { hangSleep: false }, "timeout-signal-cleanup", "error=undefined"],
    ["timeout probe missing child.pid", { timeoutChildPid: "" }, "timeout-signal-cleanup", "descendant=missing"],
    [
      "timeout probe invalid child.pid",
      { timeoutChildPid: "not-a-pid\n" },
      "timeout-signal-cleanup",
      "descendant=invalid",
    ],
    [
      "stop probe that exits with doctor's own code",
      { overrides: { stoppedDoctor: { status: 1 } } },
      "stop-signal-cleanup",
      "error=undefined status=1 descendant=cleaned",
    ],
    [
      "stop probe whose gh never ran",
      { stopChildPid: "" },
      "stop-signal-cleanup",
      "error=undefined status=143 descendant=missing",
    ],
    [
      "quarantined macOS binary fails",
      { overrides: { xattr: { status: 0, stdout: "0081;..." } } },
      "platform-binary-metadata",
      "com.apple.quarantine",
    ],
    [
      "missing xattr fails platform-binary-metadata",
      { overrides: { xattr: { throwNotFound: true } } },
      "platform-binary-metadata",
      "xattr",
    ],
    [
      "missing codesign fails platform-binary-metadata",
      { overrides: { codesignDv: { throwNotFound: true } } },
      "platform-binary-metadata",
      "codesign",
    ],
    [
      "otool unknown fails platform-binary-metadata",
      { overrides: { otool: { status: 1, stderr: "otool missing" } } },
      "platform-binary-metadata",
      "otool unavailable",
    ],
    [
      "otool minos failure fails",
      { overrides: { otool: { status: 0, stdout: "      cmd LC_BUILD_VERSION\n    minos 15.0\n      sdk 15.0\n" } } },
      "platform-binary-metadata",
      "macOS minos 15.0 differs",
    ],
    [
      "codesign verify failure fails trimmed",
      { overrides: { codesignVerify: { status: 1, stderr: "  invalid sig  \n" } } },
      "platform-binary-metadata",
      "codesign --verify failed: invalid sig",
    ],
    [
      "codesign verify spawn error fails",
      { overrides: { codesignVerify: { throwNotFound: true } } },
      "platform-binary-metadata",
      "codesign --verify failed: spawn",
    ],
  ];

  for (const [label, opts, checkId, detailSubstr] of negativeCases) {
    const res = await runDarwinShipConformance(opts);
    expect(res.ok, label).toBe(false);
    const check = res.checks.find((c: { id: string }) => c.id === checkId);
    expect(check?.status, label).not.toBe("pass");
    if (detailSubstr) expect(check?.detail, label).toContain(detailSubstr);
  }
  const otoolUnknownReport = await runDarwinShipConformance({ overrides: { otool: { status: 1, stderr: "missing" } } });
  expect(otoolUnknownReport.unknowns.some((u: string) => u.includes("otool unavailable"))).toBe(true);
  const otoolFailReport = await runDarwinShipConformance({
    overrides: { otool: { status: 0, stdout: "      cmd LC_BUILD_VERSION\n    minos 15.0\n      sdk 15.0\n" } },
  });
  expect(otoolFailReport.failures).toContain("macOS minos 15.0 differs from manifest 12.0");
});

test("inspectPlatformBinary rejects cross-host inspection and records non-native evidence", async () => {
  const { policy } = getSharedFixtures();
  expect(currentHostPlatform()).toBe(`${process.platform}-${process.arch}`);

  const cross = await inspectPlatformBinary({
    policy,
    platform: "linux-x64",
    binaryPath: "/tmp/superman",
    hostPlatform: "darwin-arm64",
    host: responderHost([]).host,
  });
  expect(cross.nativeHostVerified).toBe(false);
  expect(cross.minimumOsVerified).toBe(false);
  expect(cross.signingChecked).toBe(false);
  expect(cross.quarantineChecked).toBe(false);
  expect(cross.failures[0]).toContain("cross-host inspection");
  expect(cross.unknowns[0]).toContain("not been verified");
});

test("inspectPlatformBinary accepts a clean non-quarantined ad-hoc signed darwin-arm64 binary", async () => {
  const { policy } = getSharedFixtures();
  const darwinOkHost = responderHost([
    [
      (c: Call) => c.program === "otool" && c.args.includes("-hv"),
      { status: 0, stdout: "MH_MAGIC_64 ARM64 ALL EXECUTE\n" },
    ],
    [(c: Call) => c.program === "otool" && c.args.includes("-L"), { status: 0, stdout: DARWIN_OTOOL_L_OK }],
    [
      (c: Call) => c.program === "otool",
      { status: 0, stdout: "      cmd LC_BUILD_VERSION\n  minos   12.0\n  sdk  14.5\n" },
    ],
    [(c: Call) => c.program === "codesign" && c.args.includes("--verify"), { status: 0, stderr: "" }],
    [(c: Call) => c.program === "codesign", { status: 0, stderr: "OtherSignature=ignored\nSignature= adhoc \n" }],
    [(c: Call) => c.program === "xattr", { status: 1, stderr: "No such xattr" }],
  ]);
  const darwinOk = await inspectPlatformBinary({
    policy,
    platform: "darwin-arm64",
    binaryPath: "/tmp/superman",
    hostPlatform: "darwin-arm64",
    env: { PATH: "/custom/inspect-bin" },
    host: darwinOkHost.host,
  });
  expect(darwinOk.nativeHostVerified).toBe(true);
  expect(darwinOk.minimumOsVerified).toBe(true);
  expect(darwinOk.signingChecked).toBe(true);
  expect(darwinOk.quarantineChecked).toBe(true);
  expect(darwinOk.failures).toEqual([]);
  expect(darwinOk.unknowns).toEqual([]);
  expect(darwinOk.details).toEqual({
    cpuType: "ARM64",
    minos: "12.0",
    sdk: "14.5",
    linkedLibraries: [
      "/System/Library/Frameworks/CoreFoundation.framework/Versions/A/CoreFoundation",
      "/usr/lib/libSystem.B.dylib",
    ],
    signature: "adhoc",
    codesignVerified: true,
    quarantined: false,
  });
  expect(darwinOkHost.calls[0]?.env).toEqual({ PATH: "/custom/inspect-bin" });
});

test("inspectPlatformBinary rejects a quarantined, non-ARM64, non-EXECUTE, or non-system-linked darwin-arm64 binary", async () => {
  const { policy } = getSharedFixtures();
  const darwinQuarantinedAndX64 = await inspectPlatformBinary({
    policy,
    platform: "darwin-arm64",
    binaryPath: "-flag-injection-name",
    hostPlatform: "darwin-arm64",
    host: responderHost([
      [
        (c: Call) => c.program === "otool" && c.args.includes("-hv"),
        { status: 0, stdout: "MH_MAGIC_64 X86_64 ALL DYLIB\n" },
      ],
      [
        (c: Call) => c.program === "otool" && c.args.includes("-L"),
        { status: 0, stdout: "/tmp/superman:\n\t/opt/homebrew/opt/sqlite/lib/libsqlite3.dylib (compatibility 9.0)\n" },
      ],
      [(c: Call) => c.program === "otool", { status: 0, stdout: "minos 12.0\nsdk 14.5\n" }],
      [(c: Call) => c.program === "codesign" && c.args.includes("--verify"), { throwNotFound: true }],
      [(c: Call) => c.program === "codesign", { status: 0, stderr: "Signature=adhoc\n" }],
      [(c: Call) => c.program === "xattr", { status: 0, stdout: "0081;..." }],
    ]).host,
  });
  expect(darwinQuarantinedAndX64.minimumOsVerified).toBe(false);
  expect(darwinQuarantinedAndX64.quarantineChecked).toBe(true);
  expect(darwinQuarantinedAndX64.details.cpuType).toBe("other");
  expect(darwinQuarantinedAndX64.details.quarantined).toBe(true);
  expect(darwinQuarantinedAndX64.details.codesignVerified).toBe(false);
  expect(darwinQuarantinedAndX64.failures).toContain("macOS Mach-O binary is not ARM64 64-bit executable");
  expect(darwinQuarantinedAndX64.failures).toContain("macOS Mach-O LC_BUILD_VERSION minos is missing");
  expect(darwinQuarantinedAndX64.failures.some((f: string) => f.includes("non-system dynamic library"))).toBe(true);
  expect(darwinQuarantinedAndX64.failures).toContain("macOS binary carries com.apple.quarantine extended attribute");
  expect(darwinQuarantinedAndX64.failures.some((f: string) => f.includes("codesign --verify failed"))).toBe(true);
});

test("inspectPlatformBinary verifies certificate-signed and Developer ID darwin-arm64 binaries with codesign --verify --strict", async () => {
  const { policy } = getSharedFixtures();
  const certSignedHost = responderHost([
    [
      (c: Call) => c.program === "otool" && c.args.includes("-hv"),
      { status: 0, stdout: "MH_MAGIC_64 ARM64 ALL EXECUTE\n" },
    ],
    [(c: Call) => c.program === "otool" && c.args.includes("-L"), { status: 0, stdout: DARWIN_OTOOL_L_OK }],
    [
      (c: Call) => c.program === "otool",
      { status: 0, stdout: "      cmd LC_BUILD_VERSION\n    minos 12.0\n    sdk 14.5\n" },
    ],
    [(c: Call) => c.program === "codesign" && c.args.includes("--verify"), { status: 0, stderr: "" }],
    [
      (c: Call) => c.program === "codesign",
      {
        status: 0,
        stderr: "Executable=/bin/ls\nIdentifier=com.apple.ls\nSignature size=4202\nTeamIdentifier=not set\n",
      },
    ],
    [(c: Call) => c.program === "xattr", { status: 1, stderr: "No such xattr: com.apple.quarantine\n" }],
  ]);
  const certSigned = await inspectPlatformBinary({
    policy,
    platform: "darwin-arm64",
    binaryPath: "/tmp/superman",
    hostPlatform: "darwin-arm64",
    host: certSignedHost.host,
  });
  expect(certSigned.details.signature).toBe("signed");
  expect(certSigned.details.codesignVerified).toBe(true);
  expect(certSigned.failures).toEqual([]);
  expect(certSignedHost.calls.some((c: Call) => c.program === "codesign" && c.args.includes("--verify"))).toBe(true);

  const devIdHost = responderHost([
    [
      (c: Call) => c.program === "otool" && c.args.includes("-hv"),
      { status: 0, stdout: "MH_MAGIC_64 ARM64 EXECUTE\n" },
    ],
    [(c: Call) => c.program === "otool" && c.args.includes("-L"), { status: 0, stdout: DARWIN_OTOOL_L_OK }],
    [
      (c: Call) => c.program === "otool",
      { status: 0, stdout: "      cmd LC_BUILD_VERSION\n    minos 12.0\n    sdk 14.5\n" },
    ],
    [(c: Call) => c.program === "codesign" && c.args.includes("--verify"), { status: 0, stderr: "" }],
    [
      (c: Call) => c.program === "codesign",
      {
        status: 0,
        stderr:
          "Authority=  \nAuthority=Developer ID Application: Acme\nAuthority=Apple Root CA\nSignature size=8940\n",
      },
    ],
    [(c: Call) => c.program === "xattr", { status: 1, stderr: "No such xattr\n" }],
  ]);
  const devId = await inspectPlatformBinary({
    policy,
    platform: "darwin-arm64",
    binaryPath: "/tmp/superman",
    hostPlatform: "darwin-arm64",
    host: devIdHost.host,
  });
  expect(devId.details.signature).toBe("Developer ID Application: Acme");
  expect(devId.details.codesignVerified).toBe(true);
});

test("inspectPlatformBinary reports quarantineChecked false on xattr permission denied or empty stderr", async () => {
  const { policy } = getSharedFixtures();
  const xattrPermDenied = await inspectPlatformBinary({
    policy,
    platform: "darwin-arm64",
    binaryPath: "/tmp/superman",
    hostPlatform: "darwin-arm64",
    host: responderHost([
      [
        (c: Call) => c.program === "otool" && c.args.includes("-hv"),
        { status: 0, stdout: "MH_MAGIC_64 ARM64 EXECUTE\n" },
      ],
      [(c: Call) => c.program === "otool" && c.args.includes("-L"), { status: 0, stdout: DARWIN_OTOOL_L_OK }],
      [
        (c: Call) => c.program === "otool",
        { status: 0, stdout: "      cmd LC_BUILD_VERSION\n    minos 12.0\n    sdk 14.5\n" },
      ],
      [(c: Call) => c.program === "codesign" && c.args.includes("--verify"), { status: 0, stderr: "" }],
      [(c: Call) => c.program === "codesign", { status: 0, stderr: "Signature=adhoc\n" }],
      [(c: Call) => c.program === "xattr", { status: 1, stderr: "  Permission denied  \n" }],
    ]).host,
  });
  expect(xattrPermDenied.quarantineChecked).toBe(false);
  expect(xattrPermDenied.details.quarantined).toBeUndefined();
  expect(xattrPermDenied.unknowns).toContain("xattr quarantine inspection failed: Permission denied");

  const xattrEmptyErr = await inspectPlatformBinary({
    policy,
    platform: "darwin-arm64",
    binaryPath: "/tmp/superman",
    hostPlatform: "darwin-arm64",
    host: responderHost([
      [
        (c: Call) => c.program === "otool" && c.args.includes("-hv"),
        { status: 0, stdout: "MH_MAGIC_64 ARM64 EXECUTE\n" },
      ],
      [(c: Call) => c.program === "otool" && c.args.includes("-L"), { status: 0, stdout: DARWIN_OTOOL_L_OK }],
      [
        (c: Call) => c.program === "otool",
        { status: 0, stdout: "      cmd LC_BUILD_VERSION\n    minos 12.0\n    sdk 14.5\n" },
      ],
      [(c: Call) => c.program === "codesign" && c.args.includes("--verify"), { status: 0, stderr: "" }],
      [(c: Call) => c.program === "codesign", { status: 0, stderr: "Signature=adhoc\n" }],
      [(c: Call) => c.program === "xattr", { status: 1, stderr: "" }],
    ]).host,
  });
  expect(xattrEmptyErr.quarantineChecked).toBe(false);
  expect(xattrEmptyErr.unknowns).toContain("xattr quarantine inspection failed: exit 1");
});

test("inspectPlatformBinary falls back to default PATH when env is omitted and records trimmed otool failure stderr", async () => {
  const { policy } = getSharedFixtures();
  const origPath = process.env.PATH;
  delete process.env.PATH;
  const otoolFailHost = responderHost([
    [(c: Call) => c.program === "otool" && c.args.includes("-hv"), { status: 1, stderr: "  bad hv  \n" }],
    [(c: Call) => c.program === "otool" && c.args.includes("-L"), { status: 1, stderr: "  bad libs  \n" }],
    [(c: Call) => c.program === "otool", { status: 1, stderr: "  bad mach-o  \n" }],
    [(c: Call) => c.program === "codesign" && c.args.includes("--verify"), { status: 0, stderr: "" }],
    [
      (c: Call) => c.program === "codesign",
      { status: 0, stderr: "Signature=  \nSignature size=0\nSignature size=1.5\n" },
    ],
    [(c: Call) => c.program === "xattr", { status: 1, stderr: "No such xattr" }],
  ]);
  let otoolFail: Awaited<ReturnType<typeof inspectPlatformBinary>>;
  try {
    otoolFail = await inspectPlatformBinary({
      policy,
      platform: "darwin-arm64",
      binaryPath: "/tmp/superman",
      hostPlatform: "darwin-arm64",
      host: otoolFailHost.host,
    });
  } finally {
    if (origPath !== undefined) process.env.PATH = origPath;
  }
  expect(otoolFailHost.calls[0]?.env).toEqual({ PATH: "/usr/bin:/bin" });
  expect(otoolFail.unknowns).toContain("otool -hv unavailable or failed: bad hv");
  expect(otoolFail.unknowns).toContain("otool unavailable or failed: bad mach-o");
  expect(otoolFail.unknowns).toContain("otool -L unavailable or failed: bad libs");
  expect(otoolFail.details.signature).toBe("signed");
  expect(otoolFail.details.codesignVerified).toBe(true);
  expect(otoolFail.failures).toEqual([]);
});

test("inspectPlatformBinary fails closed on non-zero codesign -dv exits and distinguishes zero, fractional, and positive Signature size", async () => {
  const { policy } = getSharedFixtures();
  const signedNonZero = await inspectPlatformBinary({
    policy,
    platform: "darwin-arm64",
    binaryPath: "/tmp/superman",
    hostPlatform: "darwin-arm64",
    host: responderHost([
      [
        (c: Call) => c.program === "otool" && c.args.includes("-hv"),
        { status: 0, stdout: "MH_MAGIC_64 ARM64 EXECUTE\n" },
      ],
      [(c: Call) => c.program === "otool" && c.args.includes("-L"), { status: 0, stdout: DARWIN_OTOOL_L_OK }],
      [
        (c: Call) => c.program === "otool",
        { status: 0, stdout: "      cmd LC_BUILD_VERSION\n    minos 12.0\n    sdk 14.5\n" },
      ],
      [(c: Call) => c.program === "codesign", { status: 1, stderr: "Signature=adhoc\nerror  \n" }],
      [(c: Call) => c.program === "xattr", { status: 1, stderr: "No such xattr" }],
    ]).host,
  });
  expect(signedNonZero.details.signature).toBe("adhoc");
  expect(signedNonZero.details.codesignVerified).toBe(false);
  expect(signedNonZero.failures).toEqual(["codesign inspection failed: Signature=adhoc\nerror"]);

  const nonZeroZeroSig = await inspectPlatformBinary({
    policy,
    platform: "darwin-arm64",
    binaryPath: "/tmp/superman",
    hostPlatform: "darwin-arm64",
    host: responderHost([
      [
        (c: Call) => c.program === "otool" && c.args.includes("-hv"),
        { status: 0, stdout: "MH_MAGIC_64 ARM64 EXECUTE\n" },
      ],
      [(c: Call) => c.program === "otool" && c.args.includes("-L"), { status: 0, stdout: DARWIN_OTOOL_L_OK }],
      [
        (c: Call) => c.program === "otool",
        { status: 0, stdout: "      cmd LC_BUILD_VERSION\n    minos 12.0\n    sdk 14.5\n" },
      ],
      [
        (c: Call) => c.program === "codesign",
        { status: 1, stderr: "OtherHeaderPad=4202\nSignature size=0\nSignature size=1.5\n" },
      ],
      [(c: Call) => c.program === "xattr", { status: 1, stderr: "No such xattr" }],
    ]).host,
  });
  expect(nonZeroZeroSig.details.signature).toBe("unsigned");
  const nonZeroPosSig = await inspectPlatformBinary({
    policy,
    platform: "darwin-arm64",
    binaryPath: "/tmp/superman",
    hostPlatform: "darwin-arm64",
    host: responderHost([
      [
        (c: Call) => c.program === "otool" && c.args.includes("-hv"),
        { status: 0, stdout: "MH_MAGIC_64 ARM64 EXECUTE\n" },
      ],
      [(c: Call) => c.program === "otool" && c.args.includes("-L"), { status: 0, stdout: DARWIN_OTOOL_L_OK }],
      [
        (c: Call) => c.program === "otool",
        { status: 0, stdout: "      cmd LC_BUILD_VERSION\n    minos 12.0\n    sdk 14.5\n" },
      ],
      [(c: Call) => c.program === "codesign", { status: 1, stderr: "Signature size=4202\nerror\n" }],
      [(c: Call) => c.program === "xattr", { status: 1, stderr: "No such xattr" }],
    ]).host,
  });
  expect(nonZeroPosSig.details.signature).toBe("signed");
});

test("inspectPlatformBinary rejects unsigned, mismatched-minos, missing-minos, and missing-tool darwin-arm64 binaries", async () => {
  const { policy } = getSharedFixtures();
  const darwinBadMinos = await inspectPlatformBinary({
    policy,
    platform: "darwin-arm64",
    binaryPath: "/tmp/superman",
    hostPlatform: "darwin-arm64",
    host: responderHost([
      [
        (c: Call) => c.program === "otool" && c.args.includes("-hv"),
        { status: 0, stdout: "MH_MAGIC_64 ARM64 EXECUTE\n" },
      ],
      [(c: Call) => c.program === "otool" && c.args.includes("-L"), { status: 0, stdout: DARWIN_OTOOL_L_OK }],
      [
        (c: Call) => c.program === "otool",
        { status: 0, stdout: "      cmd LC_BUILD_VERSION\n    minos 14.0\n    sdk 14.5\n" },
      ],
      [(c: Call) => c.program === "codesign", { status: 1, stderr: "code object is not signed at all\n" }],
      [(c: Call) => c.program === "xattr", { throwNotFound: true }],
    ]).host,
  });
  expect(darwinBadMinos.minimumOsVerified).toBe(false);
  expect(darwinBadMinos.details.signature).toBe("unsigned");
  expect(darwinBadMinos.failures).toEqual([
    "macOS minos 14.0 differs from manifest 12.0",
    "macOS ARM64 binary is unsigned (at least adhoc signature is required)",
  ]);
  expect(darwinBadMinos.unknowns.some((u: string) => u.includes("xattr quarantine inspection unavailable"))).toBe(true);

  const darwinMissingMinos = await inspectPlatformBinary({
    policy,
    platform: "darwin-arm64",
    binaryPath: "/tmp/superman",
    hostPlatform: "darwin-arm64",
    host: responderHost([
      [
        (c: Call) => c.program === "otool" && c.args.includes("-hv"),
        { status: 0, stdout: "MH_MAGIC_64 ARM64 EXECUTE\n" },
      ],
      [(c: Call) => c.program === "otool" && c.args.includes("-L"), { status: 0, stdout: DARWIN_OTOOL_L_OK }],
      [(c: Call) => c.program === "otool", { status: 0, stdout: "no version info\n" }],
      [(c: Call) => c.program === "codesign", { status: 1, stderr: "  corrupted signature  \n" }],
      [(c: Call) => c.program === "xattr", { status: 1, stderr: "No such xattr" }],
    ]).host,
  });
  expect(darwinMissingMinos.details).toEqual({
    cpuType: "ARM64",
    minos: null,
    sdk: null,
    linkedLibraries: [
      "/System/Library/Frameworks/CoreFoundation.framework/Versions/A/CoreFoundation",
      "/usr/lib/libSystem.B.dylib",
    ],
    signature: "unsigned",
    codesignVerified: false,
    quarantined: false,
  });
  expect(darwinMissingMinos.failures).toContain("macOS Mach-O LC_BUILD_VERSION minos is missing");
  expect(darwinMissingMinos.failures).toContain("codesign inspection failed: corrupted signature");

  const darwinNoTools = await inspectPlatformBinary({
    policy,
    platform: "darwin-arm64",
    binaryPath: "/tmp/superman",
    hostPlatform: "darwin-arm64",
    host: responderHost([
      [(c: Call) => c.program === "otool", { throwNotFound: true }],
      [(c: Call) => c.program === "codesign", { throwNotFound: true }],
      [(c: Call) => c.program === "xattr", { throwNotFound: true }],
    ]).host,
  });
  expect(darwinNoTools.signingChecked).toBe(false);
  expect(darwinNoTools.quarantineChecked).toBe(false);
  expect(darwinNoTools.unknowns).toHaveLength(5);
});

test("inspectPlatformBinary accepts valid linux-arm64 ELF64 PIE binaries with matching interpreter and GLIBC versions", async () => {
  const { policy } = getSharedFixtures();
  const linuxOk = await inspectPlatformBinary({
    policy,
    platform: "linux-arm64",
    binaryPath: "/tmp/superman",
    hostPlatform: "linux-arm64",
    host: responderHost([
      [
        (c: Call) => c.program === "readelf",
        {
          status: 0,
          stdout: [
            "ELF Header:",
            "  Class:                             ELF64",
            "  Data:                              2's complement, little endian",
            "  Type:                              DYN (Position-Independent Executable file)",
            "  Machine:                           AArch64",
            "[earlier] [Requesting program interpreter:  /lib/ld-linux-aarch64.so.1 ]",
            "GLIBC_2.27 GLIBC_2.2.5 GLIBC_02.17",
          ].join("\n"),
        },
      ],
    ]).host,
  });
  expect(linuxOk.nativeHostVerified).toBe(true);
  expect(linuxOk.minimumOsVerified).toBe(true);
  expect(linuxOk.signingChecked).toBe(true);
  expect(linuxOk.quarantineChecked).toBe(true);
  expect(linuxOk.details).toEqual({
    elfClass: "ELF64",
    elfEndianness: "LSB",
    elfType: "DYN",
    elfMachine: "AArch64",
    interpreter: "/lib/ld-linux-aarch64.so.1",
    glibcVersions: ["02.17", "2.2.5", "2.27"],
  });
  expect(linuxOk.failures).toEqual([]);

  const linuxStartZero = await inspectPlatformBinary({
    policy,
    platform: "linux-arm64",
    binaryPath: "/tmp/superman",
    hostPlatform: "linux-arm64",
    host: responderHost([
      [
        (c: Call) => c.program === "readelf",
        {
          status: 0,
          stdout: [
            "  Class: ELF64",
            "  Data: 2's complement, little endian",
            "  Type: DYN (PIE)",
            "  Machine: AArch64",
            "program interpreter: /lib/ld-linux-aarch64.so.1]",
            "GLIBC_2.17",
          ].join("\n"),
        },
      ],
    ]).host,
  });
  expect(linuxStartZero.minimumOsVerified).toBe(true);
  expect(linuxStartZero.details.interpreter).toBe("/lib/ld-linux-aarch64.so.1");
});

test("inspectPlatformBinary rejects wrong-arch, ELF32, non-PIE, musl-linked, malformed-GLIBC, missing-interpreter, and exceeding-GLIBC Linux binaries", async () => {
  const { policy } = getSharedFixtures();
  const linuxWrongArchAndMusl = await inspectPlatformBinary({
    policy,
    platform: "linux-arm64",
    binaryPath: "/tmp/superman",
    hostPlatform: "linux-arm64",
    host: responderHost([
      [
        (c: Call) => c.program === "readelf",
        {
          status: 0,
          stdout: [
            "ELF Header:",
            "  Class:                             ELF32",
            "  Data:                              2's complement, big endian",
            "  Type:                              EXEC (Executable file)",
            "  Machine:                           Advanced Micro Devices X86-64",
            "  0x0000000000000001 (NEEDED)        Shared library: [libc.musl-aarch64.so.1]",
            "[Requesting program interpreter: /lib/ld-linux-aarch64.so.1]",
            "GLIBC_2.27",
          ].join("\n"),
        },
      ],
    ]).host,
  });
  expect(linuxWrongArchAndMusl.minimumOsVerified).toBe(false);
  expect(linuxWrongArchAndMusl.failures).toContain("ELF binary is not ELF64 little-endian PIE");
  expect(linuxWrongArchAndMusl.failures).toContain("ELF machine does not match linux-arm64 (AArch64)");
  expect(linuxWrongArchAndMusl.failures).toContain("ELF links unsupported musl runtime (muslSupported is false)");

  const linuxNoGlibcAndMalformed = await inspectPlatformBinary({
    policy,
    platform: "linux-x64",
    binaryPath: "/tmp/superman",
    hostPlatform: "linux-x64",
    host: responderHost([
      [
        (c: Call) => c.program === "readelf",
        {
          status: 0,
          stdout:
            "[Requesting program interpreter: /lib64/ld-linux-x86-64.so.2]\nGLIBC_.. GLIBC_foo2.17 GLIBC_2.17beta\n",
        },
      ],
    ]).host,
  });
  expect(linuxNoGlibcAndMalformed.minimumOsVerified).toBe(false);
  expect(linuxNoGlibcAndMalformed.failures).toContain(
    "ELF contains malformed GLIBC version token(s): .., foo2.17, 2.17beta",
  );
  expect(linuxNoGlibcAndMalformed.failures).toContain("ELF is missing required GLIBC version symbols");

  const linuxBad = await inspectPlatformBinary({
    policy,
    platform: "linux-x64",
    binaryPath: "/tmp/superman",
    hostPlatform: "linux-x64",
    host: responderHost([
      [
        (c: Call) => c.program === "readelf",
        { status: 0, stdout: "[Requesting program interpreter: /lib/ld-musl-x86_64.so.1]\nGLIBC_2.27.1 GLIBC_2.34\n" },
      ],
    ]).host,
  });
  expect(linuxBad.minimumOsVerified).toBe(false);
  expect(linuxBad.failures.some((f: string) => f.includes("ELF interpreter"))).toBe(true);
  expect(linuxBad.failures.some((f: string) => f.includes("2.27.1"))).toBe(true);

  const linuxNoMarker = await inspectPlatformBinary({
    policy,
    platform: "linux-x64",
    binaryPath: "/tmp/superman",
    hostPlatform: "linux-x64",
    host: responderHost([
      [
        (c: Call) => c.program === "readelf",
        { status: 0, stdout: "no interpreter line here [bracketed text after index 20]\nGLIBC_2.17\n" },
      ],
    ]).host,
  });
  expect(linuxNoMarker.details.interpreter).toBeNull();

  const linuxNoInterp = await inspectPlatformBinary({
    policy,
    platform: "linux-x64",
    binaryPath: "/tmp/superman",
    hostPlatform: "linux-x64",
    host: responderHost([
      [(c: Call) => c.program === "readelf", { status: 0, stdout: "program interpreter: unclosed\nGLIBC_2.17\n" }],
    ]).host,
  });
  expect(linuxNoInterp.details.interpreter).toBeNull();

  const linuxEmptyInterp = await inspectPlatformBinary({
    policy,
    platform: "linux-x64",
    binaryPath: "/tmp/superman",
    hostPlatform: "linux-x64",
    host: responderHost([
      [(c: Call) => c.program === "readelf", { status: 0, stdout: "[program interpreter:   ]\nGLIBC_2.17\n" }],
    ]).host,
  });
  expect(linuxEmptyInterp.details.interpreter).toBeNull();
});

test("inspectPlatformBinary rejects a non-numeric GLIBC ceiling in mutated policy", async () => {
  const { policy } = getSharedFixtures();
  const badCeilingPolicy = structuredClone(policy);
  badCeilingPolicy.targetsByPlatform["linux-x64"].minimumOs.highestGlibcSymbol = "GLIBC_2.bad";
  const badCeilingRes = await inspectPlatformBinary({
    policy: badCeilingPolicy,
    platform: "linux-x64",
    binaryPath: "/tmp/superman",
    hostPlatform: "linux-x64",
    host: responderHost([[(c: Call) => c.program === "readelf", { status: 0, stdout: LINUX_X64_READELF_OK }]]).host,
  });
  expect(badCeilingRes.minimumOsVerified).toBe(false);
  expect(badCeilingRes.failures.some((f: string) => f.includes("ELF requires GLIBC higher than"))).toBe(true);
});

test("inspectPlatformBinary rejects single-field Mach-O header defects and otool -hv or -L failures", async () => {
  const { policy } = getSharedFixtures();
  for (const [label, hvStdout] of [
    ["missing MH_MAGIC_64", "ARM64 EXECUTE\n"],
    ["missing ARM64", "MH_MAGIC_64 X86_64 EXECUTE\n"],
    ["missing EXECUTE", "MH_MAGIC_64 ARM64 DYLIB\n"],
  ] as const) {
    const res = await inspectPlatformBinary({
      policy,
      platform: "darwin-arm64",
      binaryPath: "/tmp/superman",
      hostPlatform: "darwin-arm64",
      host: responderHost([
        [(c: Call) => c.program === "otool" && c.args.includes("-hv"), { status: 0, stdout: hvStdout }],
        [(c: Call) => c.program === "otool" && c.args.includes("-L"), { status: 0, stdout: DARWIN_OTOOL_L_OK }],
        [(c: Call) => c.program === "otool", { status: 0, stdout: "cmd LC_BUILD_VERSION\n  minos 12.0\n  sdk 14.5\n" }],
        [(c: Call) => c.program === "codesign", { status: 0, stderr: "Signature=adhoc\n" }],
        [(c: Call) => c.program === "xattr", { status: 1, stderr: "No such xattr" }],
      ]).host,
    });
    expect(res.minimumOsVerified, label).toBe(false);
    expect(res.failures, label).toContain("macOS Mach-O binary is not ARM64 64-bit executable");
  }

  for (const [label, failHv, failL] of [
    ["otool -hv unavailable blocks minimumOsVerified", true, false],
    ["otool -L unavailable blocks minimumOsVerified", false, true],
  ] as const) {
    const res = await inspectPlatformBinary({
      policy,
      platform: "darwin-arm64",
      binaryPath: "/tmp/superman",
      hostPlatform: "darwin-arm64",
      host: responderHost([
        [
          (c: Call) => c.program === "otool" && c.args.includes("-hv"),
          failHv ? { status: 1, stderr: "hv fail" } : { status: 0, stdout: "MH_MAGIC_64 ARM64 EXECUTE\n" },
        ],
        [
          (c: Call) => c.program === "otool" && c.args.includes("-L"),
          failL ? { status: 1, stderr: "L fail" } : { status: 0, stdout: DARWIN_OTOOL_L_OK },
        ],
        [(c: Call) => c.program === "otool", { status: 0, stdout: "cmd LC_BUILD_VERSION\n  minos 12.0\n  sdk 14.5\n" }],
        [(c: Call) => c.program === "codesign", { status: 0, stderr: "Signature=adhoc\n" }],
        [(c: Call) => c.program === "xattr", { status: 1, stderr: "No such xattr" }],
      ]).host,
    });
    expect(res.minimumOsVerified, label).toBe(false);
  }
});

test("inspectPlatformBinary ignores decoy non-LC_BUILD_VERSION commands and blank or indented otool -L lines", async () => {
  const { policy } = getSharedFixtures();
  const darwinDecoyLc = await inspectPlatformBinary({
    policy,
    platform: "darwin-arm64",
    binaryPath: "/tmp/superman",
    hostPlatform: "darwin-arm64",
    host: responderHost([
      [
        (c: Call) => c.program === "otool" && c.args.includes("-hv"),
        { status: 0, stdout: "MH_MAGIC_64 ARM64 EXECUTE\n" },
      ],
      [
        (c: Call) => c.program === "otool" && c.args.includes("-L"),
        { status: 0, stdout: "/tmp/superman:\n\n  /usr/lib/libSystem.B.dylib (compatibility version 1.0.0)\n   \n" },
      ],
      [
        (c: Call) => c.program === "otool",
        {
          status: 0,
          stdout: [
            "cmd LC_SEGMENT_64",
            "  minos 10.0",
            "  sdk 10.0",
            "cmd LC_BUILD_VERSION",
            "  cmdsize 32",
            "  platform 1",
            "  minos",
            "  minos 12.0",
            "  minos 15.0",
            "  sdk",
            "  sdk 14.5",
            "  sdk 15.0",
            "cmd LC_MAIN",
            "  minos 99.0",
          ].join("\n"),
        },
      ],
      [(c: Call) => c.program === "codesign", { status: 0, stderr: "Signature=adhoc\n" }],
      [(c: Call) => c.program === "xattr", { status: 1, stderr: "No such xattr" }],
    ]).host,
  });
  expect(darwinDecoyLc.minimumOsVerified).toBe(true);
  expect(darwinDecoyLc.details.minos).toBe("12.0");
  expect(darwinDecoyLc.details.sdk).toBe("14.5");
  expect(darwinDecoyLc.details.linkedLibraries).toEqual(["/usr/lib/libSystem.B.dylib"]);
});

test("inspectPlatformBinary validates linux-x64 ELF headers, rejects single-field defects and decoys, and reports readelf failures as unknowns", async () => {
  const { policy } = getSharedFixtures();
  const linuxX64Ok = await inspectPlatformBinary({
    policy,
    platform: "linux-x64",
    binaryPath: "/tmp/superman",
    hostPlatform: "linux-x64",
    host: responderHost([[(c: Call) => c.program === "readelf", { status: 0, stdout: LINUX_X64_READELF_OK }]]).host,
  });
  expect(linuxX64Ok.minimumOsVerified).toBe(true);

  const linuxX64WrongMachine = await inspectPlatformBinary({
    policy,
    platform: "linux-x64",
    binaryPath: "/tmp/superman",
    hostPlatform: "linux-x64",
    host: responderHost([
      [
        (c: Call) => c.program === "readelf",
        { status: 0, stdout: LINUX_X64_READELF_OK.replace("Advanced Micro Devices X86-64", "AArch64") },
      ],
    ]).host,
  });
  expect(linuxX64WrongMachine.failures).toContain("ELF machine does not match linux-x64 (X86-64)");

  for (const [label, mutatedStdout] of [
    ["ELF32 only", LINUX_X64_READELF_OK.replace("ELF64", "ELF32")],
    ["big endian only", LINUX_X64_READELF_OK.replace("little endian", "big endian")],
    ["EXEC non-PIE only", LINUX_X64_READELF_OK.replace("DYN", "EXEC")],
  ] as const) {
    const res = await inspectPlatformBinary({
      policy,
      platform: "linux-x64",
      binaryPath: "/tmp/superman",
      hostPlatform: "linux-x64",
      host: responderHost([[(c: Call) => c.program === "readelf", { status: 0, stdout: mutatedStdout }]]).host,
    });
    expect(res.failures, label).toContain("ELF binary is not ELF64 little-endian PIE");
  }

  const linuxNonAnchoredDecoy = await inspectPlatformBinary({
    policy,
    platform: "linux-x64",
    binaryPath: "/tmp/superman",
    hostPlatform: "linux-x64",
    host: responderHost([
      [
        (c: Call) => c.program === "readelf",
        {
          status: 0,
          stdout: [
            "Note Class: ELF64",
            "Note Data: little endian",
            "Note Type: DYN",
            "Note Machine: X86-64",
            "[Requesting program interpreter: /lib64/ld-linux-x86-64.so.2]",
            "GLIBC_2.17",
          ].join("\n"),
        },
      ],
    ]).host,
  });
  expect(linuxNonAnchoredDecoy.details.elfClass).toBeNull();
  expect(linuxNonAnchoredDecoy.details.elfEndianness).toBeNull();
  expect(linuxNonAnchoredDecoy.details.elfType).toBeNull();
  expect(linuxNonAnchoredDecoy.details.elfMachine).toBeNull();

  const linuxReadelfFail = await inspectPlatformBinary({
    policy,
    platform: "linux-x64",
    binaryPath: "/tmp/superman",
    hostPlatform: "linux-x64",
    host: responderHost([[(c: Call) => c.program === "readelf", { status: 1, stderr: "  not an ELF  \n" }]]).host,
  });
  expect(linuxReadelfFail.unknowns[0]).toContain("readelf/llvm-readelf unavailable or failed: readelf: not an ELF");

  const linuxNoReadelf = await inspectPlatformBinary({
    policy,
    platform: "linux-x64",
    binaryPath: "/tmp/superman",
    hostPlatform: "linux-x64",
    host: responderHost([[(c: Call) => c.program === "readelf", { throwNotFound: true }]]).host,
  });
  expect(linuxNoReadelf.minimumOsVerified).toBe(false);
  expect(linuxNoReadelf.unknowns[0]).toContain("readelf");
});

test("a Linux host without readelf inspects the binary with llvm-readelf", async () => {
  const policy = loadReleasePolicy(REPO_ROOT);
  const llvmReadelfOutput = readFileSync(
    join(REPO_ROOT, "test", "fixtures", "llvm-readelf-23.1.7-denort-2.9.9-linux-x64.txt"),
    "utf8",
  );
  const inspection = await inspectPlatformBinary({
    policy,
    platform: "linux-x64",
    binaryPath: "/tmp/superman",
    hostPlatform: "linux-x64",
    host: responderHost([
      [(c: Call) => c.program === "readelf", { throwNotFound: true }],
      [(c: Call) => c.program === "llvm-readelf", { status: 0, stdout: llvmReadelfOutput }],
    ]).host,
  });
  expect(inspection.minimumOsVerified).toBe(true);
  expect(inspection.unknowns).toEqual([]);
});

test("runPublicCliConformance binary route runs timeout cleanup via the extracted binary and probes sys denial under DENO_NO_PROMPT=0", async () => {
  const { policy, extractedDarwinPlatformShip: extractedPlat } = getSharedFixtures();
  const seenClaimLocks: string[] = [];
  const seenTimeoutBins: boolean[] = [];
  const baseHost = makeConformingResponderHost({
    platform: "darwin-arm64",
    extractedRoot: extractedPlat,
    hangSleep: false,
  });
  const calls: Call[] = [];
  const binPath = resolve(join(extractedPlat, "superman"));

  class TimeoutAndPermissionProbeCommand {
    private readonly call: Call;
    private readonly inner: InstanceType<ExecHost["Command"]>;
    constructor(program: string, options: ConstructorParameters<ExecHost["Command"]>[1]) {
      this.call = { program, args: options.args, cwd: options.cwd, env: options.env };
      calls.push(this.call);
      this.inner = new baseHost.host.Command(program, options);
    }
    spawn() {
      const { program, args, cwd } = this.call;
      if (
        program === "/usr/bin/env" &&
        args.includes(binPath) &&
        args.includes("doctor") &&
        cwd?.endsWith("timeout-probe")
      ) {
        seenTimeoutBins.push(existsSync(join(cwd, "bin", "gh")));
        writeFileSync(join(cwd, "child.pid"), "9999999\n");
        return hangingChild();
      }
      if (
        program === "/usr/bin/env" &&
        args.includes(binPath) &&
        args.includes("claim") &&
        args.includes("--release")
      ) {
        const lockPath = join(cwd ?? "", ".git", "superman", "claims", "99.json.reclaim.lock");
        if (existsSync(lockPath)) seenClaimLocks.push(readFileSync(lockPath, "utf8"));
        const text = `claim: ticket 99 is already being reclaimed or released by another worker (pid ${process.pid} on local)\n`;
        const stream = (value: string) =>
          new ReadableStream<Uint8Array>({
            start(controller) {
              if (value) controller.enqueue(new TextEncoder().encode(value));
              controller.close();
            },
          });
        return {
          pid: 1,
          stdout: stream(""),
          stderr: stream(text),
          status: Promise.resolve({ code: 1, signal: null }),
          kill() {},
        };
      }
      return this.inner.spawn();
    }
  }

  const probeHost: ExecHost = {
    Command: TimeoutAndPermissionProbeCommand as unknown as ExecHost["Command"],
    kill: baseHost.host.kill,
    cwd: baseHost.host.cwd,
  };

  const report = await runPublicCliConformance({
    policy,
    route: {
      kind: "binary",
      extractedRoot: extractedPlat,
      binaryPath: binPath,
      platform: "darwin-arm64",
    },
    overlaySkills: ["ship"],
    host: probeHost,
    hostPlatform: "darwin-arm64",
    timeoutProbeMs: 10,
    callerEnv: { PATH: "/usr/bin:/bin", HOME: makeTempDir("superman-b3-h-"), TMPDIR: makeTempDir("superman-b3-t-") },
  });

  expect(report.ok, report.failures.join("\n")).toBe(true);
  expect(calls.some((c: Call) => c.args.includes("sleep"))).toBe(false);
  expect(calls.some((c: Call) => c.args.includes("--allow-sys"))).toBe(false);
  expect(seenTimeoutBins).toEqual([true]);
  expect(seenClaimLocks).toHaveLength(1);
  expect(JSON.parse(seenClaimLocks[0] as string)).toMatchObject({ pid: process.pid, hostname: "local" });
  const claimCall = calls.find((c: Call) => c.args.includes("claim") && c.args.includes("--release"));
  expect(claimCall?.args).toContain("DENO_NO_PROMPT=0");
  expect(claimCall?.args.some((a: string) => a.startsWith("HOSTNAME="))).toBe(false);
});

test("runPublicCliConformance source route runs timeout cleanup via the extracted source CLI and preserves caller PATH entries", async () => {
  const { policy, extractedSourceShip: extractedSrc } = getSharedFixtures();
  const srcDenoDir = makeTempDir("superman-b3-src-deno-");
  writeFileSync(join(srcDenoDir, "deno"), "fake");
  const srcResponder = makeConformingResponderHost({
    platform: "darwin-arm64",
    extractedRoot: extractedSrc,
  });
  const srcReport = await runPublicCliConformance({
    policy,
    route: {
      kind: "source",
      extractedRoot: extractedSrc,
      denoBin: "/opt/deno",
      expectedDenoVersion: policy.manifest.toolchain.deno.version,
      platform: "darwin-arm64",
    },
    overlaySkills: ["ship"],
    host: srcResponder.host,
    hostPlatform: "darwin-arm64",
    timeoutProbeMs: 10,
    callerEnv: {
      PATH: `${srcDenoDir}:/custom/source-bin`,
      HOME: makeTempDir("superman-b3-sh-"),
      TMPDIR: makeTempDir("superman-b3-st-"),
    },
  });
  expect(srcReport.ok, srcReport.failures.join("\n")).toBe(true);
  expect(srcResponder.calls.some((c: Call) => c.args.includes("sleep"))).toBe(false);
  const srcTimeoutCall = srcResponder.calls.find(
    (c: Call) => c.program === "/usr/bin/env" && c.args.includes("doctor") && Boolean(c.cwd?.endsWith("timeout-probe")),
  );
  expect(srcTimeoutCall?.args).toContain("/opt/deno");
  expect(srcTimeoutCall?.args).toContain(join(resolve(extractedSrc), "src/main.ts"));
  expect(srcTimeoutCall?.args.find((a: string) => a.startsWith("PATH="))).toBe(
    `PATH=${join(srcTimeoutCall?.cwd ?? "", "bin")}:${srcDenoDir}:/custom/source-bin`,
  );
});

test("runNoninteractivePermissionCheck removes the reclaim lock in finally on spawn error or when the child already removed it", async () => {
  const { policy } = getSharedFixtures();
  const permRoot = makeTempDir("superman-b3-perm-");
  const permRepo = join(permRoot, "repo");
  mkdirSync(join(permRepo, ".git"), { recursive: true });
  const permChecks: ConformanceCheckOutcome[] = [];
  const permFailures: string[] = [];
  const throwingHost = responderHost([[(c: Call) => c.args.includes("claim"), { throwNotFound: true }]]);
  const permErr = await runNoninteractivePermissionCheck({
    policy,
    route: { kind: "binary", binaryPath: "/opt/superman", routeBasePath: "/usr/bin:/bin" },
    unrelatedCwd: permRoot,
    repoDir: permRepo,
    callerEnv: { PATH: "/opt/deno:/usr/bin:/bin", HOSTNAME: "must-be-scrubbed", SUPERMAN_DENO_BIN: "/opt/deno/deno" },
    timeoutMs: 1000,
    host: throwingHost.host,
    checks: permChecks,
    failures: permFailures,
  }).then(
    () => undefined,
    (error: unknown) => error,
  );
  expect(permErr).toBeUndefined();
  expect(permChecks[0]?.status).toBe("fail");
  expect(existsSync(join(permRepo, ".git", "superman", "claims", "99.json.reclaim.lock"))).toBe(false);
  expect(throwingHost.calls[0]?.args).toContain("DENO_NO_PROMPT=0");
  expect(throwingHost.calls[0]?.args.some((a: string) => a.startsWith("HOSTNAME="))).toBe(false);
  expect(throwingHost.calls[0]?.args.some((a: string) => a.startsWith("SUPERMAN_DENO_BIN="))).toBe(false);

  const alreadyRemovedHost = responderHost([
    [
      (c: Call) => c.args.includes("claim"),
      (c: Call) => {
        rmSync(join(c.cwd ?? "", ".git", "superman", "claims", "99.json.reclaim.lock"));
        return {
          status: 1,
          stderr: `claim: ticket 99 is already being reclaimed or released by another worker (pid ${process.pid} on local)\n`,
        };
      },
    ],
  ]);
  const removedChecks: ConformanceCheckOutcome[] = [];
  const removedErr = await runNoninteractivePermissionCheck({
    policy,
    route: { kind: "binary", binaryPath: "/opt/superman", routeBasePath: "/usr/bin:/bin" },
    unrelatedCwd: permRoot,
    repoDir: permRepo,
    callerEnv: { PATH: "/usr/bin:/bin" },
    timeoutMs: 1000,
    host: alreadyRemovedHost.host,
    checks: removedChecks,
    failures: [],
  }).then(
    () => undefined,
    (error: unknown) => error,
  );
  expect(removedErr).toBeUndefined();
  expect(removedChecks[0]?.status).toBe("pass");
});

test("runTimeoutSignalCleanupCheck trims padded child.pid, marks stub gh executable, and preserves routeBasePath", async () => {
  const paddedOk = await runControlledTimeoutCleanupCase({ pidContent: "  9999999  \n" });
  expect(paddedOk.check?.status).toBe("pass");
  expect(paddedOk.check?.detail).toContain("descendant=cleaned");
  expect(paddedOk.observedMode & 0o111).not.toBe(0);
  expect(paddedOk.observedPathEnv).toBe(`${join(paddedOk.cwd, "timeout-probe", "bin")}:/custom/bin`);
});

test("runTimeoutSignalCleanupCheck polls via Atomics.wait until ESRCH and skips killDescendant when reaped", async () => {
  let probeCalls = 0;
  let killCalls = 0;
  const waitSpy = vi.spyOn(Atomics, "wait");
  try {
    const reapedOnRetry = await runControlledTimeoutCleanupCase({
      pidContent: "9999999\n",
      probePid: () => {
        probeCalls += 1;
        if (probeCalls >= 2) throw Object.assign(new Error("no such process"), { code: "ESRCH" });
      },
      killDescendant: () => {
        killCalls += 1;
      },
    });
    expect(reapedOnRetry.check?.status).toBe("pass");
    expect(probeCalls).toBe(2);
    expect(killCalls).toBe(0);
    expect(waitSpy).toHaveBeenCalledTimes(1);
    expect(waitSpy).toHaveBeenCalledWith(expect.any(Int32Array), 0, 0, 10);
  } finally {
    waitSpy.mockRestore();
  }
});

test("runTimeoutSignalCleanupCheck fails and calls killDescendant when the descendant stays alive, tolerating ESRCH on default kill", async () => {
  const killedPids: number[] = [];
  const aliveProbeSpy = vi.spyOn(process, "kill").mockImplementation((pid, signal) => {
    if (pid === 9999999 && signal === 0) return true;
    throw new Error(`unexpected process.kill(${String(pid)}, ${String(signal)})`);
  });
  try {
    const aliveWithSpy = await runControlledTimeoutCleanupCase({
      pidContent: "9999999\n",
      killDescendant: (pid) => killedPids.push(pid),
    });
    expect(aliveWithSpy.check?.status).toBe("fail");
    expect(aliveWithSpy.check?.detail).toContain("descendant=alive");
    expect(killedPids).toEqual([9999999]);
    expect(aliveProbeSpy).toHaveBeenCalledWith(9999999, 0);
  } finally {
    aliveProbeSpy.mockRestore();
  }

  const killSpy = vi.spyOn(process, "kill").mockImplementation(() => {
    throw Object.assign(new Error("ESRCH"), { code: "ESRCH" });
  });
  try {
    const aliveDefaultKill = await runControlledTimeoutCleanupCase({
      pidContent: "9999999\n",
      probePid: () => {},
    });
    expect(aliveDefaultKill.check?.status).toBe("fail");
    expect(aliveDefaultKill.check?.detail).toContain("descendant=alive");
    expect(killSpy).toHaveBeenCalledWith(9999999, "SIGKILL");
  } finally {
    killSpy.mockRestore();
  }
});

test("runTimeoutSignalCleanupCheck treats EPERM on PID probe as an alive descendant and invokes killDescendant", async () => {
  const epermKilled: number[] = [];
  const epermAlive = await runControlledTimeoutCleanupCase({
    pidContent: "9999999\n",
    probePid: () => {
      throw Object.assign(new Error("operation not permitted"), { code: "EPERM" });
    },
    killDescendant: (pid) => epermKilled.push(pid),
  });
  expect(epermAlive.check?.status).toBe("fail");
  expect(epermAlive.check?.detail).toContain("descendant=alive");
  expect(epermKilled).toEqual([9999999]);
});

test("runTimeoutSignalCleanupCheck rejects symlinked, missing, or malformed child.pid without signaling process.kill", async () => {
  expect((await runControlledTimeoutCleanupCase({ pidContent: "symlink" })).check?.detail).toContain(
    "descendant=missing",
  );
  expect((await runControlledTimeoutCleanupCase({ pidContent: undefined })).check?.detail).toContain(
    "descendant=missing",
  );
  const badPidKillSpy = vi.spyOn(process, "kill").mockImplementation((pid, signal) => {
    throw new Error(`unexpected process.kill(${String(pid)}, ${String(signal)})`);
  });
  try {
    for (const badPid of ["0\n", "-5\n", "abc\n", "12x\n", "x12\n"]) {
      const bad = await runControlledTimeoutCleanupCase({ pidContent: badPid });
      expect(bad.check?.status, badPid).toBe("fail");
      expect(bad.check?.detail, badPid).toContain("descendant=invalid");
    }
    expect(badPidKillSpy).not.toHaveBeenCalled();
  } finally {
    badPidKillSpy.mockRestore();
  }
});

test("runTimeoutSignalCleanupCheck rejects wrong kill signal, non-null exit status, or missing ETIMEDOUT error", async () => {
  const wrongSignal = await runControlledTimeoutCleanupCase({
    pidContent: "9999999\n",
    result: { status: null, signal: "SIGTERM", stdout: "", stderr: "", error: { code: "ETIMEDOUT", message: "t" } },
  });
  expect(wrongSignal.check?.status).toBe("fail");

  const nonNullStatus = await runControlledTimeoutCleanupCase({
    pidContent: "9999999\n",
    result: { status: 0, signal: "SIGKILL", stdout: "", stderr: "", error: { code: "ETIMEDOUT", message: "t" } },
  });
  expect(nonNullStatus.check?.status).toBe("fail");

  const nonTimeoutKill = await runControlledTimeoutCleanupCase({
    pidContent: "9999999\n",
    result: { status: null, signal: "SIGKILL", stdout: "", stderr: "" },
  });
  expect(nonTimeoutKill.check?.status).toBe("fail");
});
