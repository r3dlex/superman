import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { makeEd25519Keys } from "./support/gateCacheFixtures.ts";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const WRITER_ENTRY = fileURLToPath(new URL("../src/cache/remoteWriter.ts", import.meta.url));
const TRANSPORT_ENTRY = fileURLToPath(new URL("../src/cache/remoteTransport.ts", import.meta.url));
const EXECUTOR_ENTRY = fileURLToPath(new URL("../src/cache/executor.ts", import.meta.url));

type StubRequest = {
  method: string;
  path: string;
  authorization?: string;
  contentSha256?: string;
};

type DenoProcessReport = {
  runtime: { deno: string; v8: string; typescript: string; execPath: string; execDigest: string };
  missHit: boolean;
  fakeBuildKind: string;
  g6Kind: string;
  verifiedWriteOk: boolean;
  verifiedWriteReason?: string;
  hitResult: boolean;
  hitTier: string;
  freshCountAfterHit: number;
  fiveXxHit: boolean;
  fiveXxReason: string;
  tamperedHit: boolean;
  tamperedReason: string;
  redirectHit: boolean;
  redirectReason: string;
};

type ProcessFixtureState = {
  pinned: string;
  exitStatus: number | null;
  stderr: string;
  report: DenoProcessReport;
  requests: StubRequest[];
};

function resolveDenoBinaryPaths(denoBin: string, pathEnv: string | undefined): string[] {
  const candidates: string[] = [];
  if (denoBin.includes("/") || denoBin.includes("\\")) {
    candidates.push(denoBin);
  } else if (pathEnv) {
    for (const dir of pathEnv.split(delimiter)) {
      if (!dir) continue;
      const cand = join(dir, denoBin);
      if (existsSync(cand)) {
        candidates.push(cand);
        break;
      }
    }
  }
  const out = new Set<string>();
  for (const cand of candidates) {
    if (!existsSync(cand)) continue;
    out.add(cand);
    out.add(realpathSync(cand));
  }
  return [...out];
}

function probePinnedDeno(denoBin: string, pinned: string, env: NodeJS.ProcessEnv): void {
  const probe = spawnSync(denoBin, ["--version"], { encoding: "utf8", env, timeout: 15_000 });
  if (probe.error || /^deno (\S+) /u.exec(probe.stdout)?.[1] !== pinned) {
    const ended = probe.signal ? `killed by ${probe.signal}` : `exit ${probe.status}`;
    const reported = probe.error?.message ?? (probe.stdout.split("\n")[0] || ended);
    throw new Error(`tool error: ${denoBin} is not Deno ${pinned} (${reported})`);
  }
}

function runDenoAsync(
  denoBin: string,
  args: string[],
  env: NodeJS.ProcessEnv,
  timeoutMs = 30_000,
): Promise<{ status: number | null; signal: NodeJS.Signals | null; stdout: string; stderr: string }> {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(denoBin, args, { env, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
    }, timeoutMs);
    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on("close", (status, signal) => {
      clearTimeout(timer);
      resolvePromise({ status, signal, stdout, stderr });
    });
  });
}

function buildDriverSource(publicKeyPem: string, baseUrl: string, signingKeyPath: string): string {
  return `
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { publishRemoteCacheEntry } from ${JSON.stringify(new URL("../src/cache/remoteWriter.ts", import.meta.url).href)};
import { createRemoteCacheReader } from ${JSON.stringify(new URL("../src/cache/remoteTransport.ts", import.meta.url).href)};
import { executeCachedGateCheck } from ${JSON.stringify(new URL("../src/cache/executor.ts", import.meta.url).href)};

const denoGlobal = globalThis.Deno;
const execPath = denoGlobal.execPath();
const execHex = createHash("sha256").update(readFileSync(execPath)).digest("hex");
const execDigest = "sha256-" + execHex;
const sha = (ch: string) => "sha256-" + ch.repeat(64);
const publicKey = ${JSON.stringify(publicKeyPem)};
const baseUrl = ${JSON.stringify(baseUrl)};
const signingKeyPath = ${JSON.stringify(signingKeyPath)};
const artifactDigest = sha("a");
const keyInput = {
  gate: "G3",
  target: "repo:knip",
  argv: ["pnpm", "exec", "knip"],
  checkerIdentity: { name: "knip", version: "6.43.0", contentDigest: sha("1") },
  tools: { knip: { name: "knip", version: "6.43.0", contentDigest: sha("1") } },
  policyHash: sha("2"),
  executionIdentity: {
    os: "linux",
    arch: "x64",
    platform: "linux-x64",
    provider: "self-hosted",
    profilePolicyHash: sha("b"),
    runnerSoftware: "actions-runner-2.338.2",
    hostCharacteristics: { kernel: "6.8.0", libc: "glibc-2.39", cpu: "x86_64", virtualization: "none" },
  },
  runtimeIdentity: {
    engine: "deno" as const,
    version: denoGlobal.version.deno,
    channel: "stable",
    launchForm: "source" as const,
    hostExecutableDigest: execDigest,
    nodeToolHostVersion: "v26.15.0",
    nodeToolHostDigest: sha("c"),
    realNodeHostVerified: true,
    v8Version: denoGlobal.version.v8,
    bundledCheckerVersion: denoGlobal.version.typescript,
    declarationsDigest: sha("3"),
    effectiveConfigDigest: sha("4"),
    capabilityPolicyDigest: sha("5"),
    envPolicyDigest: sha("6"),
    assetsDigest: sha("7"),
    profileApproved: true,
  },
  os: "linux",
  arch: "x64",
  env: {},
  inputs: {
    sources: { "src/index.ts": sha("8") },
    tests: {},
    fixtures: {},
    dependencies: {},
    configFiles: {},
    runtimeAssets: {},
    complete: true,
  },
  comparisonInputs: { corpusScope: "full-corpus" as const },
};

const ledger = {
  state: "on" as const,
  repo: "r3dlex/superman",
  verifiedRunId: "1",
  verifiedAttempt: 1,
  verifiedAt: "2026-12-16T11:00:00.000Z",
  ageHours: 1,
  maxAgeHours: 48,
  providerQuarantines: [],
  cacheQuarantines: [],
};

const missOutcome = await executeCachedGateCheck({
  gate: "G3",
  target: "repo:knip",
  stage: "ci",
  keyInput,
  attempt: { runId: "pr-1", attempt: 1, branch: "ticket/demo", refKind: "pr", sha: "b".repeat(40), repo: "r3dlex/superman" },
  safetyLedger: ledger,
  config: {
    local: false,
    actions: false,
    baseBranch: "main",
    eventName: "pull_request",
    prNumber: "7",
    remoteReader: createRemoteCacheReader({
      config: { url: baseUrl, bucketPrefix: "superman", publicKey },
      env: {
        SUPERMAN_REMOTE_CACHE_READ_ACCESS_KEY_ID: "READAK",
        SUPERMAN_REMOTE_CACHE_READ_SECRET_ACCESS_KEY: "READSK",
        SUPERMAN_REMOTE_CACHE_WRITE_ACCESS_KEY_ID: "PLANTEDWRITEAK",
        SUPERMAN_REMOTE_CACHE_WRITE_SECRET_ACCESS_KEY: "PLANTEDWRITESK",
        SUPERMAN_REMOTE_CACHE_SIGNING_KEY_PATH: signingKeyPath,
      },
      allowInsecureLoopback: true,
      now: () => new Date("2026-12-16T12:00:00.000Z"),
    }),
  },
  executeFresh: async () => ({ gate: "G3", status: "pass", toolVersion: "6.43.0" }),
});

const entry = {
  schema: "superman.gate-cache-entry/1" as const,
  key: missOutcome.key!,
  innerKeyDigest: missOutcome.key!,
  gate: "G3" as const,
  target: "repo:knip",
  tier: "remote" as const,
  namespace: "main",
  producerRefKind: "main" as const,
  producerBranch: "main",
  producerSha: "a".repeat(40),
  producerRunId: "main-run-1",
  producerAttempt: 1,
  corpusScope: "full-corpus" as const,
  repo: "r3dlex/superman",
  recordedAt: "2026-12-16T12:00:00.000Z",
  result: { status: "pass" as const, toolVersion: "6.43.0" },
};

const baseWrite = {
  config: { url: baseUrl, bucketPrefix: "superman", publicKey },
  entry,
  safetyLedger: ledger,
  expectedRun: {
    repo: "r3dlex/superman",
    baseBranch: "main",
    runId: "main-run-1",
    attempt: 1,
    commitSha: "a".repeat(40),
    ref: "refs/heads/main",
    eventName: "push" as const,
    artifactDigest,
  },
  actualArtifactDigest: artifactDigest,
  producerReceipt: {
    schema: "superman.receipt/1",
    kind: "gate.ci",
    repo: "r3dlex/superman",
    branch: "main",
    headSha: "a".repeat(40),
    testedMergeSha: "a".repeat(40),
    evaluatedSha: "a".repeat(40),
    verdict: "pass",
    inputIntegrity: { status: "pass", scope: "whole-tree" },
    executionIdentity: {
      runId: "main-run-1",
      attempt: 1,
      ref: "refs/heads/main",
      eventName: "push",
      repository: "r3dlex/superman",
      platform: "linux-x64",
      profileId: "linux-x64-ci",
      profileHash: sha("b"),
      environmentKind: "existing-native",
    },
    runtimeIdentity: {
      host: "deno",
      version: denoGlobal.version.deno,
      channel: "stable",
      form: "source",
      executableSha256: execHex,
      nodeHost: { version: "v26.15.0", nodeDenoGlobal: "undefined" },
    },
    results: [{ gate: "G3", target: "repo:knip", status: "pass" }],
  },
  producerExecutionIdentity: keyInput.executionIdentity,
  producerRuntimeIdentity: keyInput.runtimeIdentity,
  approvedProfiles: [{ profileId: "linux-x64-ci", profilePolicyHash: sha("b"), platform: "linux-x64", environmentKind: "existing-native" as const }],
  approvedRuntimes: [{ engine: "deno" as const, version: denoGlobal.version.deno, channel: "stable", launchForm: "source" as const, hostExecutableDigest: execDigest }],
  operatorSeparation: { credentialSeparationVerified: true, protectedWriterStorageVerified: true, persistentHostLimitsRecorded: true },
  allowInsecureLoopback: true,
  now: () => new Date("2026-12-16T12:01:00.000Z"),
};

const fakeBuildWrite = await publishRemoteCacheEntry({
  ...baseWrite,
  writerContext: { role: "build", executionClass: "project-execution", environmentName: "main-build", eventName: "push", projectHooksDisabled: false, sourceExecutionDisabled: false },
  env: {
    GITHUB_EVENT_NAME: "push",
    GITHUB_REF: "refs/heads/main",
    SUPERMAN_JOB_ROLE: "build",
    SUPERMAN_SOURCE_EXECUTION: "1",
    SUPERMAN_REMOTE_CACHE_WRITE_ACCESS_KEY_ID: "WRITEAK",
    SUPERMAN_REMOTE_CACHE_WRITE_SECRET_ACCESS_KEY: "WRITESK",
    SUPERMAN_REMOTE_CACHE_SIGNING_KEY_PATH: signingKeyPath,
  },
});

const g6Write = await publishRemoteCacheEntry({
  ...baseWrite,
  entry: { ...entry, gate: "G6" as unknown as "G3" },
  writerContext: { role: "cache-writer", executionClass: "data-only-writer", environmentName: "superman-cache-write", eventName: "push", projectHooksDisabled: true, sourceExecutionDisabled: true },
  env: {
    GITHUB_EVENT_NAME: "push",
    GITHUB_REF: "refs/heads/main",
    SUPERMAN_JOB_ROLE: "cache-writer",
    SUPERMAN_REMOTE_CACHE_WRITE_ACCESS_KEY_ID: "WRITEAK",
    SUPERMAN_REMOTE_CACHE_WRITE_SECRET_ACCESS_KEY: "WRITESK",
    SUPERMAN_REMOTE_CACHE_SIGNING_KEY_PATH: signingKeyPath,
  },
});

const verifiedWrite = await publishRemoteCacheEntry({
  ...baseWrite,
  writerContext: { role: "cache-writer", executionClass: "data-only-writer", environmentName: "superman-cache-write", eventName: "push", projectHooksDisabled: true, sourceExecutionDisabled: true },
  env: {
    GITHUB_EVENT_NAME: "push",
    GITHUB_REF: "refs/heads/main",
    SUPERMAN_JOB_ROLE: "cache-writer",
    SUPERMAN_REMOTE_CACHE_WRITE_ACCESS_KEY_ID: "WRITEAK",
    SUPERMAN_REMOTE_CACHE_WRITE_SECRET_ACCESS_KEY: "WRITESK",
    SUPERMAN_REMOTE_CACHE_SIGNING_KEY_PATH: signingKeyPath,
  },
});

let freshCount = 0;
const hitOutcome = await executeCachedGateCheck({
  gate: "G3",
  target: "repo:knip",
  stage: "ci",
  keyInput,
  attempt: { runId: "pr-2", attempt: 1, branch: "ticket/demo", refKind: "pr", sha: "b".repeat(40), repo: "r3dlex/superman" },
  safetyLedger: ledger,
  config: {
    local: false,
    actions: false,
    baseBranch: "main",
    eventName: "pull_request",
    prNumber: "7",
    remoteReader: createRemoteCacheReader({
      config: { url: baseUrl, bucketPrefix: "superman", publicKey },
      env: {
        SUPERMAN_REMOTE_CACHE_READ_ACCESS_KEY_ID: "READAK",
        SUPERMAN_REMOTE_CACHE_READ_SECRET_ACCESS_KEY: "READSK",
        SUPERMAN_REMOTE_CACHE_WRITE_ACCESS_KEY_ID: "PLANTEDWRITEAK",
        SUPERMAN_REMOTE_CACHE_WRITE_SECRET_ACCESS_KEY: "PLANTEDWRITESK",
        SUPERMAN_REMOTE_CACHE_SIGNING_KEY_PATH: signingKeyPath,
      },
      allowInsecureLoopback: true,
      now: () => new Date("2026-12-16T12:02:00.000Z"),
    }),
  },
  executeFresh: async () => {
    freshCount += 1;
    return { gate: "G3", status: "pass", toolVersion: "6.43.0" };
  },
});

const fiveXxMiss = await createRemoteCacheReader({
  config: { url: baseUrl + "/fail-500", bucketPrefix: "superman", publicKey },
  publicRead: true,
  allowInsecureLoopback: true,
})({
  key: missOutcome.key!,
  gate: "G3",
  target: "repo:knip",
  repo: "r3dlex/superman",
  consumerRefKind: "pr",
  corpusScope: "full-corpus",
});

const tamperedMiss = await createRemoteCacheReader({
  config: { url: baseUrl + "/tampered", bucketPrefix: "superman", publicKey },
  publicRead: true,
  allowInsecureLoopback: true,
})({
  key: missOutcome.key!,
  gate: "G3",
  target: "repo:knip",
  repo: "r3dlex/superman",
  consumerRefKind: "pr",
  corpusScope: "full-corpus",
});

const redirectMiss = await createRemoteCacheReader({
  config: { url: baseUrl + "/redirect", bucketPrefix: "superman", publicKey },
  publicRead: true,
  allowInsecureLoopback: true,
})({
  key: missOutcome.key!,
  gate: "G3",
  target: "repo:knip",
  repo: "r3dlex/superman",
  consumerRefKind: "pr",
  corpusScope: "full-corpus",
});

console.log(JSON.stringify({
  runtime: {
    deno: denoGlobal.version.deno,
    v8: denoGlobal.version.v8,
    typescript: denoGlobal.version.typescript,
    execPath,
    execDigest,
  },
  missHit: missOutcome.hit,
  fakeBuildKind: fakeBuildWrite.ok ? "ok" : fakeBuildWrite.kind,
  g6Kind: g6Write.ok ? "ok" : g6Write.kind,
  verifiedWriteOk: verifiedWrite.ok,
  verifiedWriteReason: verifiedWrite.ok ? undefined : verifiedWrite.kind + ": " + verifiedWrite.reason,
  hitResult: hitOutcome.hit,
  hitTier: hitOutcome.result.cached?.tier,
  freshCountAfterHit: freshCount,
  fiveXxHit: fiveXxMiss.hit,
  fiveXxReason: fiveXxMiss.hit ? undefined : fiveXxMiss.rejectionReason,
  tamperedHit: tamperedMiss.hit,
  tamperedReason: tamperedMiss.hit ? undefined : tamperedMiss.rejectionReason,
  redirectHit: redirectMiss.hit,
  redirectReason: redirectMiss.hit ? undefined : redirectMiss.rejectionReason,
}));
`;
}

describe("Remote gate cache real pinned Deno transport and writer process fixture", () => {
  let state: ProcessFixtureState | undefined;
  let ownedDir: string | undefined;

  beforeAll(async () => {
    if (!existsSync(WRITER_ENTRY) || !existsSync(TRANSPORT_ENTRY) || !existsSync(EXECUTOR_ENTRY)) return;
    const pinned: string = JSON.parse(
      readFileSync(new URL("../.superman/ci/tool-assets.json", import.meta.url), "utf8"),
    ).deno.version;
    const denoBin = process.env.SUPERMAN_DENO_BIN || "deno";
    const owned = realpathSync(mkdtempSync(join(tmpdir(), "superman-remote-deno-")));
    ownedDir = owned;

    const baseEnv: NodeJS.ProcessEnv = {
      PATH: process.env.PATH,
      HOME: owned,
      TMPDIR: owned,
      DENO_DIR: join(owned, "deno-dir"),
      NO_COLOR: "1",
      DENO_NO_UPDATE_CHECK: "1",
      DENO_NO_PACKAGE_JSON: "1",
    };
    probePinnedDeno(denoBin, pinned, baseEnv);

    const keys = makeEd25519Keys();
    const signingKeyPath = join(owned, "writer-signing.pem");
    writeFileSync(signingKeyPath, keys.privateKeyPem, "utf8");
    chmodSync(signingKeyPath, 0o600);

    const requests: StubRequest[] = [];
    const objects = new Map<string, string>();
    const server = createServer((req: IncomingMessage, res: ServerResponse) => {
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => {
        const body = Buffer.concat(chunks).toString("utf8");
        const method = req.method ?? "GET";
        const path = req.url ?? "/";
        requests.push({
          method,
          path,
          authorization: typeof req.headers.authorization === "string" ? req.headers.authorization : undefined,
          contentSha256:
            typeof req.headers["x-amz-content-sha256"] === "string" ? req.headers["x-amz-content-sha256"] : undefined,
        });
        if (path.includes("/fail-500/")) {
          res.writeHead(503, { "content-type": "text/plain" });
          res.end("service unavailable");
          return;
        }
        if (path.includes("/redirect/")) {
          res.writeHead(302, { location: "http://127.0.0.1/redirected" });
          res.end();
          return;
        }
        if (path.includes("/tampered/")) {
          const cleanPath = path.replace("/tampered/", "/");
          const stored = objects.get(cleanPath);
          if (!stored) {
            res.writeHead(404);
            res.end();
            return;
          }
          const parsed = JSON.parse(stored) as { entry: { result: { toolVersion?: string } } };
          parsed.entry.result.toolVersion = "tampered-9.9.9";
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify(parsed));
          return;
        }
        if (method === "PUT") {
          const expectedHash = createHash("sha256").update(body).digest("hex");
          if (req.headers["x-amz-content-sha256"] !== expectedHash) {
            res.writeHead(400, { "content-type": "text/plain" });
            res.end("payload hash mismatch");
            return;
          }
          objects.set(path, body);
          res.writeHead(200, { "content-type": "application/json" });
          res.end("{}");
          return;
        }
        if (method === "GET") {
          const found = objects.get(path);
          if (!found) {
            res.writeHead(404);
            res.end();
            return;
          }
          res.writeHead(200, { "content-type": "application/json" });
          res.end(found);
          return;
        }
        res.writeHead(405);
        res.end();
      });
    });

    await new Promise<void>((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
    const address = server.address();
    if (!address || typeof address === "string") {
      server.close();
      throw new Error("failed to bind loopback stub port");
    }
    const baseUrl = `http://127.0.0.1:${address.port}/bucket`;

    try {
      const driverPath = join(owned, "driver.ts");
      writeFileSync(driverPath, buildDriverSource(keys.publicKeyPem, baseUrl, signingKeyPath), "utf8");
      const denoPaths = resolveDenoBinaryPaths(denoBin, baseEnv.PATH);
      const readRoots = [REPO_ROOT, realpathSync(REPO_ROOT), realpathSync(owned), ...denoPaths];
      const result = await runDenoAsync(
        denoBin,
        [
          "run",
          "--no-prompt",
          "--no-config",
          "--no-lock",
          "--no-npm",
          "--no-remote",
          `--allow-net=127.0.0.1:${address.port}`,
          `--allow-read=${[...new Set(readRoots)].join(",")}`,
          "--allow-env=NO_COLOR",
          driverPath,
        ],
        baseEnv,
      );
      state = {
        pinned,
        exitStatus: result.status,
        stderr: result.stderr,
        report:
          result.status === 0 ? (JSON.parse(result.stdout.trim()) as DenoProcessReport) : ({} as DenoProcessReport),
        requests,
      };
    } finally {
      server.close();
    }
  });

  afterAll(() => {
    if (ownedDir) rmSync(ownedDir, { recursive: true, force: true });
  });

  function requireState(): ProcessFixtureState {
    expect(existsSync(WRITER_ENTRY)).toBe(true);
    expect(existsSync(TRANSPORT_ENTRY)).toBe(true);
    expect(existsSync(EXECUTOR_ENTRY)).toBe(true);
    expect(state).toBeDefined();
    const resolved = state as ProcessFixtureState;
    expect(resolved.exitStatus, resolved.stderr).toBe(0);
    return resolved;
  }

  test("records real pinned Deno runtime version, v8, bundled typescript, and executable digest under bounded permissions", () => {
    const { pinned, report } = requireState();
    expect(report.runtime.deno).toBe(pinned);
    expect(report.runtime.v8.length).toBeGreaterThan(0);
    expect(report.runtime.typescript.length).toBeGreaterThan(0);
    expect(report.runtime.execDigest).toMatch(/^sha256-[0-9a-f]{64}$/u);
  });

  test("blocks a fake main build job carrying write credentials from issuing PUT under pinned Deno", () => {
    const { report } = requireState();
    expect(report.fakeBuildKind).toBe("role-refused");
  });

  test("blocks publishing G6 entries even with verified writer credentials under pinned Deno", () => {
    const { report } = requireState();
    expect(report.g6Kind).toBe("eligibility-refused");
  });

  test("publishes exactly one SigV4-signed Ed25519 envelope from the verified main writer under pinned Deno", () => {
    const { report, requests } = requireState();
    expect(report.verifiedWriteOk, report.verifiedWriteReason).toBe(true);
    const puts = requests.filter((req) => req.method === "PUT");
    expect(puts).toHaveLength(1);
    expect(puts[0]?.authorization).toContain("AWS4-HMAC-SHA256 Credential=WRITEAK/");
    expect(puts[0]?.contentSha256).toMatch(/^[0-9a-f]{64}$/u);
  });

  test("reuses the signed remote entry on pull_request via read-only SigV4 GET without using planted write credentials", () => {
    const { report, requests } = requireState();
    expect(report.missHit).toBe(false);
    expect(report.hitResult).toBe(true);
    expect(report.hitTier).toBe("remote");
    expect(report.freshCountAfterHit).toBe(0);
    const gets = requests.filter((req) => req.method === "GET");
    expect(gets.length).toBeGreaterThanOrEqual(2);
    expect(gets[0]?.authorization).toContain("AWS4-HMAC-SHA256 Credential=READAK/");
    expect(gets.every((req) => !req.authorization?.includes("PLANTEDWRITEAK"))).toBe(true);
  });

  test("treats HTTP 503 responses as lookup misses under pinned Deno", () => {
    const { report } = requireState();
    expect(report.fiveXxHit).toBe(false);
    expect(report.fiveXxReason).toContain("HTTP 503");
  });

  test("rejects a tampered signed remote cache envelope as a lookup miss under pinned Deno", () => {
    const { report } = requireState();
    expect(report.tamperedHit).toBe(false);
    expect(report.tamperedReason).toContain("signature verification failed");
  });

  test("refuses HTTP 302 redirects as lookup misses under pinned Deno", () => {
    const { report } = requireState();
    expect(report.redirectHit).toBe(false);
    expect(report.redirectReason).toContain("remote cache network failure:");
  });
});
