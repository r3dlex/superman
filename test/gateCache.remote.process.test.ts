import { spawn, spawnSync } from "node:child_process";
import { createHash, generateKeyPairSync } from "node:crypto";
import { chmodSync, existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, test } from "vitest";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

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

describe("Remote gate cache real pinned Deno transport and writer process fixture", () => {
  test("runs verified writer and read-only PR consumer under pinned Deno with bounded permissions against a loopback HTTP stub", async () => {
    const writerEntry = fileURLToPath(new URL("../src/cache/remoteWriter.ts", import.meta.url));
    const transportEntry = fileURLToPath(new URL("../src/cache/remoteTransport.ts", import.meta.url));
    const executorEntry = fileURLToPath(new URL("../src/cache/executor.ts", import.meta.url));
    expect(existsSync(writerEntry)).toBe(true);
    expect(existsSync(transportEntry)).toBe(true);
    expect(existsSync(executorEntry)).toBe(true);

    const pinned: string = JSON.parse(
      readFileSync(new URL("../.superman/ci/tool-assets.json", import.meta.url), "utf8"),
    ).deno.version;
    const denoBin = process.env.SUPERMAN_DENO_BIN || "deno";
    const owned = realpathSync(mkdtempSync(join(tmpdir(), "superman-remote-deno-")));
    tempDirs.push(owned);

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

    const keyPair = generateKeyPairSync("ed25519");
    const publicKeyPem = keyPair.publicKey.export({ type: "spki", format: "pem" }).toString();
    const privateKeyPem = keyPair.privateKey.export({ type: "pkcs8", format: "pem" }).toString();
    const signingKeyPath = join(owned, "writer-signing.pem");
    writeFileSync(signingKeyPath, privateKeyPem, "utf8");
    chmodSync(signingKeyPath, 0o600);

    const requests: { method: string; path: string; authorization?: string; contentSha256?: string }[] = [];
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
      const driverSource = `
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { publishRemoteCacheEntry } from ${JSON.stringify(new URL("../src/cache/remoteWriter.ts", import.meta.url).href)};
import { createRemoteCacheReader } from ${JSON.stringify(new URL("../src/cache/remoteTransport.ts", import.meta.url).href)};
import { executeCachedGateCheck } from ${JSON.stringify(new URL("../src/cache/executor.ts", import.meta.url).href)};

const denoGlobal = globalThis.Deno;
const execPath = denoGlobal.execPath();
const execDigest = "sha256-" + createHash("sha256").update(readFileSync(execPath)).digest("hex");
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
    headSha: "a".repeat(40),
    evaluatedSha: "a".repeat(40),
    verdict: "pass",
    inputIntegrity: { status: "pass", scope: "whole-tree" },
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
}));
`;
      writeFileSync(driverPath, driverSource, "utf8");

      const denoPaths = resolveDenoBinaryPaths(denoBin, baseEnv.PATH);
      const readRoots = [REPO_ROOT, realpathSync(REPO_ROOT), realpathSync(owned), ...denoPaths];
      const allowRead = `--allow-read=${[...new Set(readRoots)].join(",")}`;
      const allowNet = `--allow-net=127.0.0.1:${address.port}`;
      const allowEnv = "--allow-env=NO_COLOR";
      const result = await runDenoAsync(
        denoBin,
        [
          "run",
          "--no-prompt",
          "--no-config",
          "--no-lock",
          "--no-npm",
          "--no-remote",
          allowNet,
          allowRead,
          allowEnv,
          driverPath,
        ],
        baseEnv,
      );

      expect(result.status, result.stderr).toBe(0);
      const report = JSON.parse(result.stdout.trim()) as {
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
      };

      expect(report.runtime.deno).toBe(pinned);
      expect(report.runtime.v8.length).toBeGreaterThan(0);
      expect(report.runtime.typescript.length).toBeGreaterThan(0);
      expect(report.runtime.execDigest).toMatch(/^sha256-[0-9a-f]{64}$/u);
      expect(report.missHit).toBe(false);
      expect(report.fakeBuildKind).toBe("role-refused");
      expect(report.g6Kind).toBe("eligibility-refused");
      expect(report.verifiedWriteOk, report.verifiedWriteReason).toBe(true);
      expect(report.hitResult).toBe(true);
      expect(report.hitTier).toBe("remote");
      expect(report.freshCountAfterHit).toBe(0);
      expect(report.fiveXxHit).toBe(false);
      expect(report.fiveXxReason).toContain("HTTP 503");
      expect(report.tamperedHit).toBe(false);
      expect(report.tamperedReason).toContain("signature verification failed");

      const puts = requests.filter((r) => r.method === "PUT");
      const gets = requests.filter((r) => r.method === "GET");
      expect(puts).toHaveLength(1);
      expect(puts[0]?.authorization).toContain("AWS4-HMAC-SHA256 Credential=WRITEAK/");
      expect(puts[0]?.contentSha256).toMatch(/^[0-9a-f]{64}$/u);
      expect(gets.length).toBeGreaterThanOrEqual(2);
      expect(gets[0]?.authorization).toContain("AWS4-HMAC-SHA256 Credential=READAK/");
      expect(gets.every((g) => !g.authorization?.includes("PLANTEDWRITEAK"))).toBe(true);
    } finally {
      server.close();
    }
  });
});
