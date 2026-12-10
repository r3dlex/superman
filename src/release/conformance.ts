// Shared public CLI and canonical on-disk asset conformance suite for both
// extracted source releases (provisioned deno + env -i neutralization) and
// extracted compiled platform binaries (no deno on PATH), invoked from an
// unrelated temporary cwd.
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { type ExecHost, type ExecResult, runOwned } from "../exec.ts";
import { resolveOnDiskSkillsDir, resolveReleaseRoot } from "../harness.ts";
import { embeddedSchemaDigests } from "../schema.ts";
import { inspectOptionalRegularFile } from "../skills-policy.ts";
import { hookTemplate } from "../templates/runtime.ts";
import { verifyExtractedBundleTree } from "./assemble.ts";
import {
  type ConformanceCheckOutcome,
  type ConformanceInvoke,
  type ConformanceInvokeWithTimeout,
  hasStatus,
  makeFixtureConfig,
  recordCheck,
  runAllThreeHarnessesSyncCheck,
  runGitChecked,
  runLinkedWorktreeCheck,
  runNoninteractivePermissionCheck,
  runTimeoutSignalCleanupCheck,
  validateWrittenReceiptDir,
} from "./conformance-checks.ts";
import {
  assertNoForbiddenFlags,
  buildEnvILaunchArgv,
  buildNeutralizedEnv,
  type LoadedReleasePolicy,
  type ReleasePlatform,
} from "./manifest.ts";
import { currentHostPlatform, inspectPlatformBinary, type PlatformBinaryInspection } from "./platform-inspect.ts";

export type { ConformanceCheckOutcome } from "./conformance-checks.ts";
export { inspectPlatformBinary } from "./platform-inspect.ts";

const SHARED_CONFORMANCE_CHECKS = [
  "extracted-tree-and-schema-parity",
  "harness-on-disk-canonical-assets",
  "argv-version-exit-0",
  "argv-usage-exit-2",
  "fixed-capability-ceiling",
  "noninteractive-permission-denial",
  "cwd-independent-schema-validation",
  "argv-policy-refusal-exit-1",
  "controlled-hook-requires-deno",
  "doctor-receipt-and-tools",
  "linked-worktree-behavior",
  "all-three-harnesses-cli-sync",
  "timeout-signal-cleanup",
] as const;

export const REQUIRED_SOURCE_CONFORMANCE_CHECKS: readonly string[] = [
  "runtime-provisioned",
  ...SHARED_CONFORMANCE_CHECKS,
];

export const REQUIRED_BINARY_CONFORMANCE_CHECKS: readonly string[] = [
  "binary-present",
  ...SHARED_CONFORMANCE_CHECKS,
  "platform-binary-metadata",
];

const CONFORMANCE_TIMEOUT_MS = 30_000;
const DEFAULT_TIMEOUT_PROBE_MS = 3_000;
const EXPECTED_VERSION_LINE = "superman 0.0.0\n";

type ConformanceRoute =
  | {
      kind: "source";
      extractedRoot: string;
      denoBin: string;
      expectedDenoVersion: string;
      platform: ReleasePlatform;
      expectedEmbeddedSchemaDigests?: Record<string, string>;
    }
  | {
      kind: "binary";
      extractedRoot: string;
      binaryPath: string;
      platform: ReleasePlatform;
      expectedEmbeddedSchemaDigests?: Record<string, string>;
    };

export type PublicConformanceOptions = {
  policy: LoadedReleasePolicy;
  route: ConformanceRoute;
  overlaySkills: readonly string[];
  expectedOverlayHashes?: Record<string, string>;
  callerEnv?: Record<string, string | undefined>;
  host?: ExecHost;
  hostPlatform?: string;
  timeoutMs?: number;
  timeoutProbeMs?: number;
};

export type ConformanceReport = {
  routeKind: "source" | "binary";
  platform: ReleasePlatform;
  nativeHostVerified: boolean;
  ok: boolean;
  toolFailure: boolean;
  checks: ConformanceCheckOutcome[];
  embeddedSchemaDigests: Record<string, string>;
  onDiskOverlayHashes: Record<string, string>;
  binaryInspection?: PlatformBinaryInspection;
  failures: string[];
  unknowns: string[];
};

function stripDenoDirsFromPath(rawPath: string | undefined): string {
  if (!rawPath) return "/usr/bin:/bin";
  const kept = rawPath.split(delimiter).filter((dir) => dir.length > 0 && !existsSync(join(dir, "deno")));
  return kept.length ? kept.join(delimiter) : "/usr/bin:/bin";
}

function buildRouteInvocation(
  policy: LoadedReleasePolicy,
  route: ConformanceRoute,
  cliArgs: readonly string[],
  callerEnv: Record<string, string | undefined>,
  extraEnv: Record<string, string | undefined>,
): { argv: string[]; env: Record<string, string> } {
  const launch = policy.manifest.sourceLaunch;
  if (route.kind === "source") {
    assertNoForbiddenFlags(launch.launchFlags, policy.manifest.compileRecipe.capabilities.forbiddenFlags);
    assertNoForbiddenFlags(launch.permissionFlags, policy.manifest.compileRecipe.capabilities.forbiddenFlags);
    const env = buildNeutralizedEnv(launch.startupNeutralization, callerEnv, extraEnv);
    const entryPath = join(resolve(route.extractedRoot), launch.entrypoint);
    const denoArgv = [route.denoBin, "run", ...launch.launchFlags, ...launch.permissionFlags, entryPath, ...cliArgs];
    return { argv: buildEnvILaunchArgv(launch.startupNeutralization, env, denoArgv), env };
  }
  const cleanedCaller: Record<string, string | undefined> = {
    ...callerEnv,
    PATH: stripDenoDirsFromPath(callerEnv.PATH),
    SUPERMAN_DENO_BIN: undefined,
  };
  const env = buildNeutralizedEnv(launch.startupNeutralization, cleanedCaller, extraEnv);
  return { argv: buildEnvILaunchArgv(launch.startupNeutralization, env, [resolve(route.binaryPath), ...cliArgs]), env };
}

async function preflightRoute(
  options: PublicConformanceOptions,
  callerEnv: Record<string, string | undefined>,
  timeoutMs: number,
  checks: ConformanceCheckOutcome[],
  failures: string[],
): Promise<boolean> {
  const { policy, route } = options;
  if (route.kind === "source") {
    const env = buildNeutralizedEnv(policy.manifest.sourceLaunch.startupNeutralization, callerEnv);
    const probeArgv = buildEnvILaunchArgv(policy.manifest.sourceLaunch.startupNeutralization, env, [
      route.denoBin,
      "--version",
    ]);
    const probe = await runOwned(probeArgv, { env, timeoutMs }, options.host);
    const observedVersion = /^deno\s+(\S+)/mu.exec(probe.stdout)?.[1];
    const ok = hasStatus(probe, [0]) && observedVersion === route.expectedDenoVersion;
    return recordCheck(
      checks,
      failures,
      "runtime-provisioned",
      ok,
      ok
        ? `provisioned deno ${observedVersion}`
        : `missing or mismatched deno runtime (${probe.error?.message ?? observedVersion ?? `exit ${String(probe.status)}`})`,
      true,
    );
  }
  const binState = inspectOptionalRegularFile(route.binaryPath, route.binaryPath);
  return recordCheck(
    checks,
    failures,
    "binary-present",
    binState.state === "file",
    binState.state === "file"
      ? `standalone binary at ${route.binaryPath}`
      : `standalone binary unavailable: ${route.binaryPath}`,
    true,
  );
}

export async function runPublicCliConformance(options: PublicConformanceOptions): Promise<ConformanceReport> {
  const {
    policy,
    route,
    overlaySkills,
    timeoutMs = CONFORMANCE_TIMEOUT_MS,
    timeoutProbeMs = DEFAULT_TIMEOUT_PROBE_MS,
    hostPlatform: hostPlat = currentHostPlatform(),
  } = options;
  const callerEnv = options.callerEnv ?? process.env;
  const nativeHostVerified = hostPlat === route.platform;
  const checks: ConformanceCheckOutcome[] = [];
  const failures: string[] = [];
  const unknowns: string[] = [];
  let toolFailure = false;

  const verifiedTree = verifyExtractedBundleTree(route.extractedRoot, {
    policy,
    kind: route.kind === "binary" ? "platform" : "source",
    overlaySkills,
    expectedOverlayHashes: options.expectedOverlayHashes,
    expectedEmbeddedSchemaDigests: route.expectedEmbeddedSchemaDigests ?? embeddedSchemaDigests(),
  });
  recordCheck(
    checks,
    failures,
    "extracted-tree-and-schema-parity",
    verifiedTree.ok,
    verifiedTree.ok
      ? "allowlist, manifests, overlay hashes, and embedded/on-disk schema parity ok"
      : verifiedTree.issues.join("; "),
  );

  let harnessOk = true;
  let harnessDetail = "";
  try {
    let resolvedRoot: string;
    if (route.kind === "binary") {
      const expectedBin = join(resolve(route.extractedRoot), policy.manifest.allowlist.platformArchive.binaryPath);
      if (resolve(route.binaryPath) !== expectedBin) {
        throw new Error(`standalone binary ${route.binaryPath} must live at ${expectedBin}`);
      }
      resolvedRoot = resolveReleaseRoot({ runtime: { standalone: true, execPath: resolve(route.binaryPath) } });
    } else {
      resolvedRoot = resolveReleaseRoot({ releaseRoot: route.extractedRoot });
    }
    const skillsDir = resolveOnDiskSkillsDir({ releaseRoot: resolvedRoot, requiredSkills: overlaySkills });
    harnessDetail = `canonical on-disk skills resolved at ${skillsDir}`;
  } catch (error) {
    harnessOk = false;
    harnessDetail = (error as Error).message;
  }
  recordCheck(checks, failures, "harness-on-disk-canonical-assets", harnessOk, harnessDetail);

  if (await preflightRoute(options, callerEnv, timeoutMs, checks, failures)) {
    return {
      routeKind: route.kind,
      platform: route.platform,
      nativeHostVerified,
      ok: false,
      toolFailure: true,
      checks,
      embeddedSchemaDigests: verifiedTree.schemaDigests,
      onDiskOverlayHashes: verifiedTree.overlayHashes,
      failures,
      unknowns,
    };
  }

  const unrelatedCwd = mkdtempSync(join(tmpdir(), "superman-conformance-cwd-"));
  const routeBasePath =
    route.kind === "binary" ? stripDenoDirsFromPath(callerEnv.PATH) : (callerEnv.PATH ?? "/usr/bin:/bin");
  const invokeWithTimeout: ConformanceInvokeWithTimeout = async (
    cliArgs,
    cwd,
    extraEnv,
    overrideTimeoutMs,
  ): Promise<ExecResult> => {
    const built = buildRouteInvocation(policy, route, cliArgs, callerEnv, extraEnv);
    return runOwned(built.argv, { cwd, env: built.env, timeoutMs: overrideTimeoutMs }, options.host);
  };
  const invoke: ConformanceInvoke = async (cliArgs, cwd, extraEnv = {}): Promise<ExecResult> => {
    const res = await invokeWithTimeout(cliArgs, cwd, extraEnv, timeoutMs);
    if (res.error) toolFailure = true;
    return res;
  };

  try {
    const ver = await invoke(["--version"], unrelatedCwd);
    recordCheck(
      checks,
      failures,
      "argv-version-exit-0",
      hasStatus(ver, [0]) && ver.stdout === EXPECTED_VERSION_LINE && ver.stderr === "",
      ver.error
        ? ver.error.message
        : `exit=${String(ver.status)} stdout=${JSON.stringify(ver.stdout)} stderr=${JSON.stringify(ver.stderr)}`,
      Boolean(ver.error),
    );

    const usage = await invoke(["no-such-command"], unrelatedCwd);
    recordCheck(
      checks,
      failures,
      "argv-usage-exit-2",
      hasStatus(usage, [2]) && usage.stdout === "" && usage.stderr.startsWith("usage: superman "),
      `exit=${String(usage.status)} stderr=${JSON.stringify(usage.stderr.trim())}`,
    );

    const ceiling = await invoke(["--allow-ffi", "--version"], unrelatedCwd);
    recordCheck(
      checks,
      failures,
      "fixed-capability-ceiling",
      hasStatus(ceiling, [2]) && ceiling.stdout === "" && ceiling.stderr.startsWith("usage: superman "),
      `exit=${String(ceiling.status)}`,
    );

    mkdirSync(join(unrelatedCwd, "schema"));
    writeFileSync(join(unrelatedCwd, "schema", "config.v1.json"), '{"type":"null"}\n');
    writeFileSync(join(unrelatedCwd, "superman.config.json"), '{"version":999}\n');
    const badCfg = await invoke(["doctor"], unrelatedCwd);
    recordCheck(
      checks,
      failures,
      "cwd-independent-schema-validation",
      hasStatus(badCfg, [2]) &&
        badCfg.stdout === "" &&
        badCfg.stderr.includes("superman.config.json") &&
        badCfg.stderr.includes("/version") &&
        badCfg.stderr.includes("expected 1") &&
        !badCfg.stderr.includes("expected null"),
      `exit=${String(badCfg.status)} stderr=${JSON.stringify(badCfg.stderr.trim())}`,
    );

    const repoDir = join(unrelatedCwd, "repo");
    mkdirSync(repoDir);
    writeFileSync(join(repoDir, "superman.config.json"), makeFixtureConfig());
    const policyRefusal = await invoke(["skills", "verify", "--ci"], repoDir);
    recordCheck(
      checks,
      failures,
      "argv-policy-refusal-exit-1",
      hasStatus(policyRefusal, [1]) &&
        policyRefusal.stdout === "" &&
        policyRefusal.stderr.includes("superman.lock.json not found"),
      `exit=${String(policyRefusal.status)} stderr=${JSON.stringify(policyRefusal.stderr.trim())}`,
    );

    const hookOk = hookTemplate().startsWith("#!/usr/bin/env -S deno run ");
    const hookRun = await invoke(["hook", "pre-commit"], repoDir);
    recordCheck(
      checks,
      failures,
      "controlled-hook-requires-deno",
      hookOk &&
        hasStatus(hookRun, [1, 2]) &&
        hookRun.stdout === "" &&
        hookRun.stderr.trim().length > 0 &&
        !hookRun.stderr.startsWith("usage: superman "),
      hookOk
        ? `portable deno hook verified; adapter exit=${String(hookRun.status)}`
        : "hook template missing deno shebang",
    );

    const gitEnv = { PATH: callerEnv.PATH ?? "/usr/bin:/bin", HOME: unrelatedCwd, TMPDIR: unrelatedCwd };
    const gitInit = await runGitChecked(["init", "-q", "-b", "main"], repoDir, gitEnv, timeoutMs, options.host);
    const gitCommit =
      gitInit.status === 0
        ? await runGitChecked(
            [
              "-c",
              "user.name=Conformance",
              "-c",
              "user.email=c@example.invalid",
              "-c",
              "commit.gpgsign=false",
              "commit",
              "-q",
              "--allow-empty",
              "-m",
              "base",
            ],
            repoDir,
            gitEnv,
            timeoutMs,
            options.host,
          )
        : gitInit;
    const controlledTrivyBin = join(unrelatedCwd, "absent-trivy");
    await runNoninteractivePermissionCheck({
      policy,
      route:
        route.kind === "source"
          ? { kind: "source", denoBin: route.denoBin }
          : { kind: "binary", binaryPath: resolve(route.binaryPath), routeBasePath },
      unrelatedCwd,
      repoDir,
      callerEnv,
      timeoutMs,
      host: options.host,
      checks,
      failures,
    });
    const doctorRes = await invoke(["doctor"], repoDir, { ARCHGATE_TELEMETRY: "0", TRIVY_BIN: controlledTrivyBin });
    const receipt = validateWrittenReceiptDir(join(repoDir, ".git", "superman", "receipts"), gitCommit.status);
    const doctorHandled =
      hasStatus(doctorRes, [1, 2]) &&
      doctorRes.stderr.includes("doctor:") &&
      doctorRes.stderr.includes("trivy") &&
      receipt.valid;
    recordCheck(
      checks,
      failures,
      "doctor-receipt-and-tools",
      doctorHandled,
      `exit=${String(doctorRes.status)} receipts=${receipt.count} receipt=${receipt.note}`,
    );

    await runLinkedWorktreeCheck({
      repoDir,
      unrelatedCwd,
      gitEnv,
      gitCommitStatus: gitCommit.status,
      timeoutMs,
      host: options.host,
      invoke,
      checks,
      failures,
    });

    await runAllThreeHarnessesSyncCheck({
      unrelatedCwd,
      extractedRoot: route.extractedRoot,
      gitEnv,
      timeoutMs,
      host: options.host,
      invoke,
      checks,
      failures,
    });

    await runTimeoutSignalCleanupCheck({
      unrelatedCwd,
      routeBasePath,
      timeoutProbeMs,
      invokeWithTimeout,
      checks,
      failures,
    });
  } finally {
    rmSync(unrelatedCwd, { recursive: true });
  }

  let binaryInspection: PlatformBinaryInspection | undefined;
  if (route.kind === "binary") {
    binaryInspection = await inspectPlatformBinary({
      policy,
      platform: route.platform,
      binaryPath: route.binaryPath,
      host: options.host,
      hostPlatform: hostPlat,
      timeoutMs,
    });
    failures.push(...binaryInspection.failures);
    unknowns.push(...binaryInspection.unknowns);
    const metaOk =
      binaryInspection.failures.length === 0 &&
      binaryInspection.minimumOsVerified &&
      binaryInspection.signingChecked &&
      binaryInspection.quarantineChecked;
    recordCheck(
      checks,
      failures,
      "platform-binary-metadata",
      metaOk,
      binaryInspection.failures.length
        ? binaryInspection.failures.join("; ")
        : binaryInspection.unknowns.length
          ? binaryInspection.unknowns.join("; ")
          : `verified native ${route.platform} metadata`,
    );
  } else if (!nativeHostVerified) {
    unknowns.push(`source conformance ran on ${hostPlat}, not native ${route.platform}`);
  }

  return {
    routeKind: route.kind,
    platform: route.platform,
    nativeHostVerified,
    ok: failures.length === 0 && !toolFailure,
    toolFailure,
    checks,
    embeddedSchemaDigests: verifiedTree.schemaDigests,
    onDiskOverlayHashes: verifiedTree.overlayHashes,
    ...(binaryInspection ? { binaryInspection } : {}),
    failures,
    unknowns,
  };
}
