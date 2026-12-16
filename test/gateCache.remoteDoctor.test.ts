import { createHash, generateKeyPairSync } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { inspectRemoteCacheDoctor } from "../src/cache/remoteDoctor.ts";
import { run } from "../src/cli.ts";
import type { ExecHost } from "../src/exec.ts";
import type { Http } from "../src/identity.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const VALID_CONFIG = readFileSync(new URL("./fixtures/config.valid.json", import.meta.url), "utf8");
const NOW = 1_700_000_000_000;
const DENO_VERSION = "deno 2.9.8 (stable, release, aarch64-apple-darwin)\nv8 14.2.231.9\ntypescript 5.9.2\n";
const PLATFORM = `${process.platform}-${process.arch}`;
const { privateKey: APP_KEY_PEM } = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  publicKeyEncoding: { type: "spki", format: "pem" },
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
});
const EXPECTED_PERMISSIONS = {
  actions: "read",
  checks: "read",
  contents: "write",
  metadata: "read",
  pull_requests: "write",
  statuses: "read",
  workflows: "write",
};

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

function makeEd25519Keys() {
  const pair = generateKeyPairSync("ed25519");
  return {
    publicKeyPem: pair.publicKey.export({ type: "spki", format: "pem" }).toString(),
    privateKeyPem: pair.privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
  };
}

function makeDoctorRepo(patchConfig: (cfg: Record<string, unknown>) => void) {
  const root = mkdtempSync(join(tmpdir(), "superman-remote-doctor-"));
  dirs.push(root);
  const cfg = JSON.parse(VALID_CONFIG) as Record<string, unknown>;
  patchConfig(cfg);
  writeFileSync(join(root, "superman.config.json"), `${JSON.stringify(cfg, null, 2)}\n`);
  writeFileSync(
    join(root, "superman.lock.json"),
    JSON.stringify({
      version: 1,
      pocock: { repo: "mattpocock/skills", sha: "0".repeat(40), files: {} },
      overlay: { repo: "r3dlex/superman", version: "0.1.0", files: {} },
      tools: { trivy: "0.76.1", node: "26" },
    }),
  );
  mkdirSync(join(root, ".superman", "ci"), { recursive: true });
  mkdirSync(join(root, "src"), { recursive: true });
  writeFileSync(join(root, "src", "main.ts"), "export {};\n");
  writeFileSync(
    join(root, ".superman", "ci", "tool-assets.json"),
    JSON.stringify({
      deno: {
        version: "2.9.8",
        [PLATFORM]: { binarySha256: sha256("deno") },
        digests: [{ name: "entry", path: "src/main.ts", sha256: sha256("export {};\n") }],
      },
    }),
  );
  const denoBin = join(root, "deno");
  writeFileSync(denoBin, "deno");
  const appKeyPath = join(root, "app.pem");
  writeFileSync(appKeyPath, APP_KEY_PEM);
  chmodSync(appKeyPath, 0o600);
  return {
    root,
    denoBin,
    baseEnv: {
      ARCHGATE_TELEMETRY: "0",
      SUPERMAN_APP_KEY_PATH: appKeyPath,
      SUPERMAN_DENO_BIN: denoBin,
      SUPERMAN_NODE_BIN: "node",
      PATH: "/bin",
    },
  };
}

function makeFakeDoctorHost(denoBin: string): ExecHost {
  const routes: { program: string; args?: string[]; stdout?: string; code?: number }[] = [
    {
      program: "git",
      args: ["remote", "get-url", "--push", "--all", "origin"],
      stdout: "https://github.com/r3dlex/superman.git\n",
    },
    { program: "git", args: ["config", "--null", "--get-regexp", "^credential(\\..+)?\\.helper$"], code: 1 },
    {
      program: "gh",
      args: ["auth", "status"],
      stdout: "github.com\n  ✓ Logged in to github.com account r3dlex-superman-bot[bot]\n",
    },
    { program: "trivy", args: ["--version"], stdout: "Version: 0.76.1\n" },
    { program: "deno", args: ["--version"], stdout: DENO_VERSION },
    { program: "node", args: ["--version"], stdout: "v26.0.0\n" },
    { program: "node", args: ["-p", "typeof Deno"], stdout: "undefined\n" },
    { program: "git", args: ["rev-parse", "--git-path", "superman/receipts"], stdout: ".git/superman/receipts\n" },
    { program: "git", args: ["rev-parse", "HEAD"], stdout: `${"a".repeat(40)}\n` },
  ];
  const stream = (value: string) =>
    new ReadableStream<Uint8Array>({
      start(controller) {
        if (value) controller.enqueue(new TextEncoder().encode(value));
        controller.close();
      },
    });
  class FakeCommand {
    private readonly route: (typeof routes)[number];
    constructor(program: string, options: { args: string[] }) {
      const route = routes.findLast(
        (entry) =>
          (entry.program === program || program.endsWith(`/${entry.program}`)) &&
          (entry.args === undefined || entry.args.join("\u0000") === options.args.join("\u0000")),
      );
      if (!route) throw new Error(`unexpected ${program} ${options.args.join(" ")}`);
      this.route = route;
    }
    spawn() {
      return {
        pid: 1,
        stdout: stream(this.route.stdout ?? ""),
        stderr: stream(""),
        status: Promise.resolve({ code: this.route.code ?? 0, signal: null }),
        kill() {},
      };
    }
  }
  return {
    Command: FakeCommand as unknown as ExecHost["Command"],
    kill() {},
    cwd: () => "/fake",
    mainModule: "file:///repo/src/main.ts",
    execPath: () => denoBin,
  } as unknown as ExecHost;
}

const fakeDoctorHttp: Http = async (url: string) => {
  const routes: Record<string, unknown> = {
    "https://api.github.com/app": { id: 123456, slug: "r3dlex-superman-bot" },
    "https://api.github.com/app/installations?per_page=100": [
      {
        id: 99,
        app_id: 123456,
        account: { login: "r3dlex" },
        permissions: EXPECTED_PERMISSIONS,
        repository_selection: "selected",
      },
    ],
    "https://api.github.com/app/installations/99": {
      id: 99,
      app_id: 123456,
      account: { login: "r3dlex" },
      permissions: EXPECTED_PERMISSIONS,
      repository_selection: "selected",
    },
    "https://api.github.com/app/installations/99/access_tokens": {
      token: "ghs_installation_token",
      expires_at: new Date(NOW + 3_600_000).toISOString(),
      permissions: EXPECTED_PERMISSIONS,
      repository_selection: "selected",
    },
    "https://api.github.com/installation/repositories?per_page=100&page=1": {
      total_count: 1,
      repositories: [{ full_name: "r3dlex/superman" }],
    },
  };
  const body = routes[url];
  if (!body) return { status: 404, text: async () => "{}" };
  return { status: 200, text: async () => JSON.stringify(body) };
};

describe("Remote cache doctor mode evaluation", () => {
  test.each([
    {
      label: "missing remote config",
      config: () => undefined,
      env: () => ({}),
      expected: { mode: "off", configured: false, detail: "remote cache is not configured" },
    },
    {
      label: "null url and publicKey",
      config: () => ({ url: null, bucketPrefix: "superman", publicKey: null }),
      env: () => ({}),
      expected: { mode: "off", configured: false, detail: "remote cache is not configured" },
    },
    {
      label: "non-https url",
      config: (pub: string) => ({ url: "http://insecure.example.test", bucketPrefix: "superman", publicKey: pub }),
      env: () => ({}),
      expected: { mode: "off", configured: true, detail: "remote cache url must use https" },
    },
    {
      label: "malformed publicKey",
      config: () => ({ url: "https://r2.example.test/bucket", bucketPrefix: "superman", publicKey: "not-a-key" }),
      env: () => ({}),
      expected: { mode: "off", configured: true, detail: "remote cache public key is not a valid Ed25519 public key" },
    },
    {
      label: "null publicKey with valid url",
      config: () => ({ url: "https://r2.example.test/bucket", bucketPrefix: "superman", publicKey: null }),
      env: () => ({}),
      expected: { mode: "off", configured: true, detail: "remote cache public key is missing" },
    },
    {
      label: "null url with valid publicKey",
      config: (pub: string) => ({ url: null, bucketPrefix: "superman", publicKey: pub }),
      env: () => ({}),
      expected: { mode: "off", configured: true, detail: "remote cache url is not configured" },
    },
    {
      label: "private cache missing read creds on pull_request with planted write creds",
      config: (pub: string) => ({ url: "https://r2.example.test/bucket", bucketPrefix: "superman", publicKey: pub }),
      env: (priv: string) => ({
        GITHUB_EVENT_NAME: "pull_request",
        SUPERMAN_JOB_ROLE: "cache-writer",
        SUPERMAN_REMOTE_CACHE_WRITE_ACCESS_KEY_ID: "PLANTED_WRITE",
        SUPERMAN_REMOTE_CACHE_WRITE_SECRET_ACCESS_KEY: "PLANTED_SECRET",
        SUPERMAN_REMOTE_CACHE_SIGNING_KEY: priv,
      }),
      expected: {
        mode: "off",
        configured: true,
        detail: "private remote cache credentials missing; skipping remote tier",
      },
    },
    {
      label: "non-writer role on push with planted write creds and no read creds",
      config: (pub: string) => ({ url: "https://r2.example.test/bucket", bucketPrefix: "superman", publicKey: pub }),
      env: (priv: string) => ({
        GITHUB_EVENT_NAME: "push",
        SUPERMAN_JOB_ROLE: "build",
        SUPERMAN_REMOTE_CACHE_WRITE_ACCESS_KEY_ID: "PLANTED_WRITE",
        SUPERMAN_REMOTE_CACHE_WRITE_SECRET_ACCESS_KEY: "PLANTED_SECRET",
        SUPERMAN_REMOTE_CACHE_SIGNING_KEY: priv,
      }),
      expected: {
        mode: "off",
        configured: true,
        detail: "private remote cache credentials missing; skipping remote tier",
      },
    },
    {
      label: "writer role missing signing key and no read creds",
      config: (pub: string) => ({ url: "https://r2.example.test/bucket", bucketPrefix: "superman", publicKey: pub }),
      env: () => ({
        GITHUB_EVENT_NAME: "push",
        SUPERMAN_JOB_ROLE: "cache-writer",
        SUPERMAN_REMOTE_CACHE_WRITE_ACCESS_KEY_ID: "WRITE_ONLY",
        SUPERMAN_REMOTE_CACHE_WRITE_SECRET_ACCESS_KEY: "WRITE_SECRET",
      }),
      expected: {
        mode: "off",
        configured: true,
        detail: "private remote cache credentials missing; skipping remote tier",
      },
    },
    {
      label: "writer role missing write credentials and no read creds",
      config: (pub: string) => ({ url: "https://r2.example.test/bucket", bucketPrefix: "superman", publicKey: pub }),
      env: (priv: string) => ({
        GITHUB_EVENT_NAME: "push",
        SUPERMAN_JOB_ROLE: "cache-writer",
        SUPERMAN_REMOTE_CACHE_SIGNING_KEY: priv,
      }),
      expected: {
        mode: "off",
        configured: true,
        detail: "private remote cache credentials missing; skipping remote tier",
      },
    },
  ])("reports off for $label", ({ config, env, expected }) => {
    const keys = makeEd25519Keys();
    expect(inspectRemoteCacheDoctor(config(keys.publicKeyPem), env(keys.privateKeyPem))).toEqual(expected);
  });

  test("reports read-only for public read mode, authenticated read credentials, source-execution runs, and mismatched writer keys", () => {
    const keys = makeEd25519Keys();
    const otherKeys = makeEd25519Keys();
    const cfg = { url: "https://r2.example.test/bucket", bucketPrefix: "superman", publicKey: keys.publicKeyPem };

    expect(inspectRemoteCacheDoctor(cfg, { SUPERMAN_REMOTE_CACHE_PUBLIC_READ: "1" })).toEqual({
      mode: "read-only",
      configured: true,
      detail: "public read-only remote cache enabled",
    });
    expect(
      inspectRemoteCacheDoctor(cfg, {
        SUPERMAN_REMOTE_CACHE_READ_ACCESS_KEY_ID: "READ_KEY",
        SUPERMAN_REMOTE_CACHE_READ_SECRET_ACCESS_KEY: "READ_SECRET",
      }),
    ).toEqual({
      mode: "read-only",
      configured: true,
      detail: "authenticated read-only remote cache enabled",
    });
    expect(
      inspectRemoteCacheDoctor(cfg, {
        GITHUB_EVENT_NAME: "push",
        SUPERMAN_JOB_ROLE: "cache-writer",
        SUPERMAN_SOURCE_EXECUTION: "1",
        SUPERMAN_REMOTE_CACHE_WRITE_ACCESS_KEY_ID: "WRITE_KEY",
        SUPERMAN_REMOTE_CACHE_WRITE_SECRET_ACCESS_KEY: "WRITE_SECRET",
        SUPERMAN_REMOTE_CACHE_SIGNING_KEY: keys.privateKeyPem,
        SUPERMAN_REMOTE_CACHE_PUBLIC_READ: "true",
      }).mode,
    ).toBe("read-only");
    expect(
      inspectRemoteCacheDoctor(cfg, {
        GITHUB_EVENT_NAME: "push",
        SUPERMAN_JOB_ROLE: "cache-writer",
        SUPERMAN_SOURCE_EXECUTION: "true",
        SUPERMAN_REMOTE_CACHE_WRITE_ACCESS_KEY_ID: "WRITE_KEY",
        SUPERMAN_REMOTE_CACHE_WRITE_SECRET_ACCESS_KEY: "WRITE_SECRET",
        SUPERMAN_REMOTE_CACHE_SIGNING_KEY: keys.privateKeyPem,
        SUPERMAN_REMOTE_CACHE_PUBLIC_READ: "1",
      }).mode,
    ).toBe("read-only");
    expect(
      inspectRemoteCacheDoctor(cfg, {
        GITHUB_EVENT_NAME: "push",
        SUPERMAN_JOB_ROLE: "cache-writer",
        SUPERMAN_REMOTE_CACHE_WRITE_ACCESS_KEY_ID: "WRITE_KEY",
        SUPERMAN_REMOTE_CACHE_WRITE_SECRET_ACCESS_KEY: "WRITE_SECRET",
        SUPERMAN_REMOTE_CACHE_SIGNING_KEY: otherKeys.privateKeyPem,
        SUPERMAN_REMOTE_CACHE_PUBLIC_READ: "1",
      }).mode,
    ).toBe("read-only");
  });

  test.each(["push", "schedule"] as const)(
    "reports read-write for verified cache-writer role on %s with write credentials and matching signing key",
    (eventName) => {
      const keys = makeEd25519Keys();
      const cfg = { url: "https://r2.example.test/bucket", bucketPrefix: "superman", publicKey: keys.publicKeyPem };
      expect(
        inspectRemoteCacheDoctor(cfg, {
          GITHUB_EVENT_NAME: eventName,
          SUPERMAN_JOB_ROLE: "cache-writer",
          SUPERMAN_REMOTE_CACHE_WRITE_ACCESS_KEY_ID: "WRITE_KEY",
          SUPERMAN_REMOTE_CACHE_WRITE_SECRET_ACCESS_KEY: "WRITE_SECRET",
          SUPERMAN_REMOTE_CACHE_SIGNING_KEY: keys.privateKeyPem,
        }),
      ).toEqual({
        mode: "read-write",
        configured: true,
        detail: "verified main/nightly writer credentials ready",
      });
    },
  );
});

describe("doctor CLI remote cache reporting", () => {
  test("records remote-cache pass as off when affected or cache sections are absent from config", async () => {
    const noAffected = makeDoctorRepo((cfg) => {
      delete cfg.affected;
    });
    const res1 = await run(["doctor"], {
      cwd: noAffected.root,
      host: makeFakeDoctorHost(noAffected.denoBin),
      env: noAffected.baseEnv,
      http: fakeDoctorHttp,
      now: () => NOW,
    });
    expect(res1.code).toBe(0);
    expect(res1.stdout).toBe("doctor: ok\n");
    const rec1 = JSON.parse(readFileSync(res1.receipt as string, "utf8")) as {
      tools: { remoteCache?: string };
      results: { gate: string; status: string; reason?: string }[];
    };
    expect(rec1.tools.remoteCache).toBe("off");
    expect(rec1.results).toContainEqual(
      expect.objectContaining({ gate: "remote-cache", status: "pass", reason: "remote cache tier: off" }),
    );

    const noCache = makeDoctorRepo((cfg) => {
      delete (cfg.affected as Record<string, unknown>).cache;
    });
    const res2 = await run(["doctor"], {
      cwd: noCache.root,
      host: makeFakeDoctorHost(noCache.denoBin),
      env: noCache.baseEnv,
      http: fakeDoctorHttp,
      now: () => NOW,
    });
    expect(res2.code).toBe(0);
    expect(JSON.parse(readFileSync(res2.receipt as string, "utf8")).tools.remoteCache).toBe("off");
  });

  test("reports configured private remote cache without read credentials as unarmed off", async () => {
    const keys = makeEd25519Keys();
    const repo = makeDoctorRepo((cfg) => {
      ((cfg.affected as Record<string, unknown>).cache as Record<string, unknown>).remote = {
        url: "https://r2.example.test/bucket",
        bucketPrefix: "superman",
        publicKey: keys.publicKeyPem,
      };
    });
    const res = await run(["doctor"], {
      cwd: repo.root,
      host: makeFakeDoctorHost(repo.denoBin),
      env: repo.baseEnv,
      http: fakeDoctorHttp,
      now: () => NOW,
    });
    expect(res.code).toBe(0);
    expect(res.stdout).toContain("doctor: remote cache tier: off");
    const receipt = JSON.parse(readFileSync(res.receipt as string, "utf8")) as {
      tools: { remoteCache?: string };
      results: { gate: string; status: string; reason?: string }[];
    };
    expect(receipt.tools.remoteCache).toBe("off");
    expect(receipt.results).toContainEqual(expect.objectContaining({ gate: "remote-cache", status: "unarmed" }));
  });

  test("reports authenticated remote cache as read-only without leaking read credentials", async () => {
    const keys = makeEd25519Keys();
    const repo = makeDoctorRepo((cfg) => {
      ((cfg.affected as Record<string, unknown>).cache as Record<string, unknown>).remote = {
        url: "https://r2.example.test/bucket",
        bucketPrefix: "superman",
        publicKey: keys.publicKeyPem,
      };
    });
    const res = await run(["doctor"], {
      cwd: repo.root,
      host: makeFakeDoctorHost(repo.denoBin),
      env: {
        ...repo.baseEnv,
        SUPERMAN_REMOTE_CACHE_READ_ACCESS_KEY_ID: "READ_KEY_SECRET_VAL",
        SUPERMAN_REMOTE_CACHE_READ_SECRET_ACCESS_KEY: "READ_SECRET_DO_NOT_LEAK",
      },
      http: fakeDoctorHttp,
      now: () => NOW,
    });
    expect(res.code).toBe(0);
    expect(res.stdout).toContain("doctor: remote cache tier: read-only");
    expect(res.stdout).not.toContain("READ_SECRET_DO_NOT_LEAK");
    const text = readFileSync(res.receipt as string, "utf8");
    expect(text).not.toContain("READ_SECRET_DO_NOT_LEAK");
    const parsed = JSON.parse(text) as {
      tools: { remoteCache?: string };
      results: { gate: string; status: string; reason?: string }[];
    };
    expect(parsed.tools.remoteCache).toBe("read-only");
    expect(parsed.results).toContainEqual(
      expect.objectContaining({ gate: "remote-cache", status: "pass", reason: "remote cache tier: read-only" }),
    );
  });

  test("reports verified cache-writer role as read-write without leaking write or signing credentials", async () => {
    const keys = makeEd25519Keys();
    const repo = makeDoctorRepo((cfg) => {
      ((cfg.affected as Record<string, unknown>).cache as Record<string, unknown>).remote = {
        url: "https://r2.example.test/bucket",
        bucketPrefix: "superman",
        publicKey: keys.publicKeyPem,
      };
    });
    const res = await run(["doctor"], {
      cwd: repo.root,
      host: makeFakeDoctorHost(repo.denoBin),
      env: {
        ...repo.baseEnv,
        GITHUB_EVENT_NAME: "push",
        SUPERMAN_JOB_ROLE: "cache-writer",
        SUPERMAN_REMOTE_CACHE_WRITE_ACCESS_KEY_ID: "WRITE_KEY_VAL",
        SUPERMAN_REMOTE_CACHE_WRITE_SECRET_ACCESS_KEY: "WRITE_SECRET_DO_NOT_LEAK",
        SUPERMAN_REMOTE_CACHE_SIGNING_KEY: keys.privateKeyPem,
      },
      http: fakeDoctorHttp,
      now: () => NOW,
    });
    expect(res.code).toBe(0);
    expect(res.stdout).toContain("doctor: remote cache tier: read-write");
    expect(res.stdout).not.toContain("WRITE_SECRET_DO_NOT_LEAK");
    const text = readFileSync(res.receipt as string, "utf8");
    expect(text).not.toContain("WRITE_SECRET_DO_NOT_LEAK");
    expect(text).not.toContain("BEGIN PRIVATE KEY");
    const parsed = JSON.parse(text) as {
      tools: { remoteCache?: string };
      results: { gate: string; status: string; reason?: string }[];
    };
    expect(parsed.tools.remoteCache).toBe("read-write");
    expect(parsed.results).toContainEqual(
      expect.objectContaining({ gate: "remote-cache", status: "pass", reason: "remote cache tier: read-write" }),
    );
  });
});
